import type { Logger } from 'pino';
import type { IntakeOrchestration } from '../capture/captureLead.js';
import type { ContactConfig } from '../contact/config.js';
import type { MessageAdapters } from '../contact/adapters/index.js';
import { PermanentSendError } from '../contact/adapters/types.js';
import { planFirstContactMessages } from '../contact/planFirstContact.js';
import {
  deliverMessage,
  prepareSend,
  recordSendFailure,
  recordSentInTx,
  type SentMessage,
} from '../contact/sendMessage.js';
import type { SyncLead, SyncOutcome } from '../crm/syncLead.js';
import { CrmPermanentError, CrmRateLimitError } from '../crm/types.js';
import { asJson, type Db } from '../db.js';
import { advanceFollowUpInTx, followUpDelayMs } from '../followup/runStep.js';
import type { Lead, LeadTier } from '../generated/prisma/client.js';
import { findScoredInTx, scoreInTx } from '../qualification/qualifyLead.js';
import type { ScoringRules } from '../qualification/rules.js';
import { followUpJobId, type FollowUpStepJob, type SendMessageJob } from '../queue.js';
import {
  createWorkflowEngine,
  type WorkflowEngine,
  type WorkflowEngineOptions,
} from '../workflow/engine.js';
import type { ErrorClass } from '../workflow/retry.js';
import { defineWorkflow, type StepHandler, type Tx } from '../workflow/types.js';
import {
  CRM_SYNC_FLOW,
  FOLLOW_UP_FLOW,
  LEAD_INTAKE,
  LEAD_SUBJECT,
  SEND_MESSAGE_FLOW,
} from './names.js';

export * from './names.js';

// LeadFlow's processes as durable workflows (docs/architecture/adr/0010-leadflow-workflow-mapping.md).
// One run per legacy job type, keyed like the job was, and created inside the transaction that
// decided it. Inputs carry ids and configuration names only (ADR 0008): addresses, message
// bodies and the sales alert address are read when a step runs.

const subject = (leadId: string) => ({ type: LEAD_SUBJECT, id: leadId });

/** What the step handlers need; only the worker has it. */
export interface FlowRuntime {
  db: Db;
  engine: WorkflowEngine;
  rules: ScoringRules;
  contactConfig: ContactConfig;
  adapters: MessageAdapters;
  salesAlertEmail?: string;
  followUpSequences: Partial<Record<LeadTier, string>>;
  unsubscribeUrl?: (leadId: string) => string;
  syncLead: SyncLead;
  now?: () => Date;
}

/** A send's job as stored in a run: no recipient, no template variables. */
export type StoredSendJob = Omit<SendMessageJob, 'to' | 'vars'>;

interface IntakeInput {
  leadId: string;
  capturedEventId: string;
}
interface SendInput {
  job: StoredSendJob;
  /** Not before (ISO): the quiet-hours delay. */
  notBefore: string;
}
interface FollowUpInput {
  leadId: string;
  job: FollowUpStepJob;
}
interface CrmSyncInput {
  leadId: string;
}

// ---------------------------------------------------------------------------------------------
// Starting runs (any process: the API starts intakes, the worker the rest).

export function leadflowStarters(engine: Pick<WorkflowEngine, 'start'>) {
  return {
    /** A captured submission's processing. Call it in the capture transaction. */
    startIntake(
      tx: Tx | undefined,
      { leadId, eventId }: { leadId: string; eventId: string },
      correlationId?: string,
    ) {
      return engine.start<IntakeInput>(
        LEAD_INTAKE,
        {
          idempotencyKey: `captured:${eventId}`,
          subject: subject(leadId),
          input: { leadId, capturedEventId: eventId },
          ...(correlationId && { correlationId }),
        },
        tx,
      );
    },

    /**
     * One message. At most one active run per dedupe key (the singleton); `origin` lets a
     * later, legitimate attempt exist (e.g. after the lead gave consent).
     */
    startSend(
      tx: Tx | undefined,
      job: SendMessageJob,
      origin: string,
      notBefore: Date,
      correlationId?: string,
    ) {
      const stored: StoredSendJob = {
        leadId: job.leadId,
        kind: job.kind,
        channel: job.channel,
        template: job.template,
        dedupeKey: job.dedupeKey,
        ...(job.enrollmentId && { enrollmentId: job.enrollmentId }),
      };
      return engine.start<SendInput>(
        SEND_MESSAGE_FLOW,
        {
          idempotencyKey: `${job.dedupeKey}/${origin}`,
          singletonKey: job.dedupeKey,
          subject: subject(job.leadId),
          input: { job: stored, notBefore: notBefore.toISOString() },
          ...(correlationId && { correlationId }),
        },
        tx,
      );
    },

    /** One follow-up step, keyed like the legacy job (a resume's new `runAt` is a new run). */
    startFollowUp(
      tx: Tx | undefined,
      job: FollowUpStepJob,
      leadId: string,
      correlationId?: string,
    ) {
      return engine.start<FollowUpInput>(
        FOLLOW_UP_FLOW,
        {
          idempotencyKey: followUpJobId(job),
          subject: subject(leadId),
          input: { leadId, job },
          ...(correlationId && { correlationId }),
        },
        tx,
      );
    },

    /** One CRM sync of the lead; never two at once. */
    startCrmSync(leadId: string, at = new Date()) {
      return engine.start<CrmSyncInput>(CRM_SYNC_FLOW, {
        idempotencyKey: `crm-sync:${leadId}:${at.getTime()}`,
        singletonKey: leadId,
        subject: subject(leadId),
        input: { leadId },
      });
    },
  };
}

export type LeadflowStarters = ReturnType<typeof leadflowStarters>;

export { isEngineEnrollment } from './ownership.js';

// ---------------------------------------------------------------------------------------------
// Definitions. Without a runtime (the API), they can start runs but not execute steps.

/** Database-only steps: about 18.5 min of retries (reliability.md §1). */
const DB_STEP_RETRY = { maxAttempts: 12, initialDelayMs: 1_000, maxDelayMs: 5 * 60_000 };
/** Provider sends, as legacy: 6 attempts from 5 s. */
const SEND_RETRY = { maxAttempts: 6, initialDelayMs: 5_000, maxDelayMs: 2 * 60_000 };
/** CRM, as legacy: 8 attempts from 30 s. */
const CRM_RETRY = { maxAttempts: 8, initialDelayMs: 30_000, maxDelayMs: 60 * 60_000 };

const classifySend = (err: unknown): ErrorClass =>
  err instanceof PermanentSendError ? 'permanent' : 'retryable';

const classifyCrm = (err: unknown): ErrorClass =>
  err instanceof CrmPermanentError
    ? 'permanent'
    : err instanceof CrmRateLimitError
      ? { retryAfterMs: err.retryAfterMs }
      : 'retryable';

type Performed =
  | { status: 'skipped'; reason: string }
  | { status: 'duplicate' }
  | { status: 'sent'; lead: Lead; to: string | null | undefined; sent: SentMessage };

export function leadflowWorkflows(getRuntime?: () => FlowRuntime) {
  const rt = (): FlowRuntime => {
    const runtime = getRuntime?.();
    if (!runtime) throw new Error('LeadFlow workflow steps run in the worker only');
    return runtime;
  };
  const now = () => (rt().now ?? (() => new Date()))();
  const starters = () => leadflowStarters(rt().engine);

  /** The stored job plus what it may not store: the sales alert address. */
  const sendJob = (stored: StoredSendJob): SendMessageJob =>
    stored.kind === 'rep_alert' ? { ...stored, to: rt().salesAlertEmail } : stored;

  const qualify: StepHandler<IntakeInput> = {
    retry: DB_STEP_RETRY,
    async commit(tx, { input }) {
      const result =
        (await findScoredInTx(tx, input.capturedEventId)) ??
        (await scoreInTx(tx, rt().rules, input));
      if (!result) return { output: { skipped: 'lead not found' } };
      const output = { scoredEventId: result.eventId, score: result.score, tier: result.tier };
      if (result.tier === 'disqualified') return { output };
      return {
        output,
        next: [
          {
            key: 'plan-contact',
            handler: 'planContact',
            input: { leadId: input.leadId, scoredEventId: result.eventId },
          },
        ],
      };
    },
  };

  const planContact: StepHandler<IntakeInput> = {
    retry: DB_STEP_RETRY,
    async commit(tx, ctx) {
      const { leadId, scoredEventId } = ctx.input as unknown as {
        leadId: string;
        scoredEventId: string;
      };
      const r = rt();
      const planned = await planFirstContactMessages(tx, leadId, {
        config: r.contactConfig,
        adapters: r.adapters,
        salesAlertEmail: r.salesAlertEmail,
        now: r.now,
      });
      if (!planned) return { output: { skipped: 'lead not found' } };
      const at = now().getTime();
      for (const { job, delayMs } of planned.messages) {
        await starters().startSend(
          tx,
          job,
          scoredEventId,
          new Date(at + delayMs),
          ctx.correlationId,
        );
      }
      return { output: asJson(planned.result) as never };
    },
  };

  const send: StepHandler<SendInput, Performed> = {
    retry: SEND_RETRY,
    classify: classifySend,
    async perform(ctx) {
      const r = rt();
      const job = sendJob(ctx.input.job);
      ctx.annotate({ kind: job.kind, channel: job.channel, template: job.template });
      const prepared = await prepareSend({ db: r.db, unsubscribeUrl: r.unsubscribeUrl }, job);
      if (prepared.status !== 'ready') {
        ctx.annotate({ result: prepared.status });
        return prepared;
      }
      const sent = await deliverMessage({ db: r.db, adapters: r.adapters }, job, prepared);
      ctx.annotate({ result: 'sent', provider: sent.provider, externalId: sent.externalId });
      return { status: 'sent', lead: prepared.lead, to: prepared.to, sent };
    },
    async commit(tx, ctx, performed) {
      if (!performed || performed.status !== 'sent') {
        return { output: performed ?? { status: 'skipped', reason: 'nothing performed' } };
      }
      const job = sendJob(ctx.input.job);
      // Recorded meanwhile by the other orchestrator (a lead started under legacy): keep that
      // record; the duplicate send is logged, and can only happen across orchestrators.
      if (await tx.leadEvent.findUnique({ where: { dedupeKey: job.dedupeKey } })) {
        ctx.log.warn({ dedupeKey: job.dedupeKey }, 'message already recorded by another run');
        return { output: { status: 'duplicate' } };
      }
      const r = rt();
      const { eventId, enrolled } = await recordSentInTx(tx, job, performed, {
        followUpSequences: r.followUpSequences,
        now: r.now,
      });
      if (enrolled) {
        await starters().startFollowUp(tx, enrolled, job.leadId, ctx.correlationId);
      }
      const { externalId, provider } = performed.sent;
      return {
        output: { status: 'sent', eventId, provider, externalId, enrolled: Boolean(enrolled) },
      };
    },
    async onFailed(tx, { input }, error) {
      await recordSendFailure(
        tx,
        sendJob(input.job),
        new Error(error.message),
        error.outcome === 'permanent_error',
      );
    },
  };

  const advance: StepHandler<FollowUpInput> = {
    retry: DB_STEP_RETRY,
    async commit(tx, { input, correlationId }) {
      const at = now();
      const result = await advanceFollowUpInTx(tx, input.job, at);
      if (result.status !== 'scheduled') return { output: asJson(result) };
      const { message, timezone, next } = result.scheduled;
      const delayMs = followUpDelayMs(rt().contactConfig.quietHours, at, message, timezone);
      await starters().startSend(
        tx,
        message,
        String(input.job.runAt),
        new Date(at.getTime() + delayMs),
        correlationId,
      );
      await starters().startFollowUp(tx, next, input.leadId, correlationId);
      return {
        output: asJson({ status: 'queued', step: input.job.step, channel: message.channel, next }),
      };
    },
  };

  const sync: StepHandler<CrmSyncInput, SyncOutcome> = {
    retry: CRM_RETRY,
    classify: classifyCrm,
    async perform(ctx) {
      const outcome = await rt().syncLead(ctx.input.leadId);
      ctx.annotate({
        result: outcome.status,
        ...(outcome.status === 'synced' && { events: outcome.events }),
      });
      return outcome;
    },
    commit: async (_tx, _ctx, outcome) => ({ output: outcome as never }),
    // The dead letter: park the lead so the sweep skips it until an operator requeues it.
    async onFailed(tx, { input }, error) {
      const message = error.message.slice(0, 2000);
      const { count } = await tx.lead.updateMany({
        where: { id: input.leadId },
        data: { crmSyncFailedAt: new Date(), crmSyncError: message },
      });
      if (count === 1) {
        await tx.leadEvent.create({
          data: {
            leadId: input.leadId,
            type: 'crm_sync_failed',
            payload: asJson({ error: message }),
          },
        });
      }
    },
  };

  return [
    defineWorkflow<IntakeInput>({
      type: LEAD_INTAKE,
      version: 1,
      start: (input) => [{ key: 'qualify', handler: 'qualify', input: asJson(input) as never }],
      handlers: { qualify, planContact: planContact as StepHandler },
    }),
    defineWorkflow<SendInput>({
      type: SEND_MESSAGE_FLOW,
      version: 1,
      start: (input) => [
        {
          key: 'send',
          handler: 'send',
          input: asJson(input) as never,
          availableAt: new Date(input.notBefore),
        },
      ],
      handlers: { send: send as StepHandler },
    }),
    defineWorkflow<FollowUpInput>({
      type: FOLLOW_UP_FLOW,
      version: 1,
      start: (input) => [
        {
          key: 'advance',
          handler: 'advance',
          input: asJson(input) as never,
          availableAt: new Date(input.job.runAt),
        },
      ],
      handlers: { advance: advance as StepHandler },
    }),
    defineWorkflow<CrmSyncInput>({
      type: CRM_SYNC_FLOW,
      version: 1,
      start: (input) => [{ key: 'sync', handler: 'sync', input: asJson(input) as never }],
      handlers: { sync: sync as StepHandler },
    }),
  ];
}

/**
 * The engine for LeadFlow's workflows. Without `runtime` (the API), it starts runs but can't
 * execute steps; the worker passes a getter for its runtime (which itself needs the engine).
 */
export function createLeadflowEngine({
  db,
  log,
  runtime,
  ...options
}: {
  db: Db;
  log: Logger;
  runtime?: () => FlowRuntime | undefined;
} & Partial<Omit<WorkflowEngineOptions, 'db' | 'log' | 'definitions'>>) {
  return createWorkflowEngine({
    db,
    log,
    definitions: leadflowWorkflows(runtime as () => FlowRuntime) as never,
    ...options,
  });
}

/** Capture's view of the engine: start intakes when `enabled`, recognize engine captures. */
export function intakeOrchestration(
  engine: Pick<WorkflowEngine, 'start' | 'findRun'>,
  enabled: boolean,
): IntakeOrchestration {
  const starters = leadflowStarters(engine);
  return {
    enabled,
    start: (tx, captured, correlationId) => starters.startIntake(tx, captured, correlationId),
    owns: async (eventId) => Boolean(await engine.findRun(LEAD_INTAKE, `captured:${eventId}`)),
  };
}
