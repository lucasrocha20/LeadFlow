import { UnrecoverableError, type Job } from 'bullmq';
import { asJson, isUniqueViolation, type Db } from '../db.js';
import { enrollLead } from '../followup/enrollment.js';
import type { Lead, LeadTier, Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;
import type { FollowUpStepJob, JobQueue, SendMessageJob } from '../queue.js';
import type { MessageAdapters } from './adapters/index.js';
import { PermanentSendError } from './adapters/types.js';
import { channelAddress, ineligibleReason } from './eligibility.js';
import { leadTemplateVars, type TemplateVars } from './templates.js';

export type SendOutcome =
  | {
      status: 'sent';
      eventId: string;
      externalId: string;
      provider: string;
      /** Set when this first contact enrolled the lead in a follow-up sequence. */
      enrolled?: FollowUpStepJob;
    }
  | { status: 'skipped'; reason: string }
  | { status: 'duplicate' };

export type SendMessage = (
  job: SendMessageJob,
  attempt: { final: boolean },
) => Promise<SendOutcome>;

export interface SendDeps {
  db: Db;
  adapters: MessageAdapters;
  /** Sequence name per tier, from the contact config. */
  followUpSequences?: Partial<Record<LeadTier, string>>;
  /** Builds the lead's `{{unsubscribeUrl}}`; unset when unsubscribe links aren't configured. */
  unsubscribeUrl?: (leadId: string) => string;
  now?: () => Date;
}

export type PreparedSend =
  | { status: 'skipped'; reason: string }
  | { status: 'duplicate' }
  | { status: 'ready'; lead: Lead; to: string | null | undefined; vars: TemplateVars };

/**
 * Everything a send decides before calling the provider: already sent? lead still there and
 * eligible (things may have changed while the job waited out quiet hours)? follow-up
 * enrollment still active? Reads only.
 */
export async function prepareSend(
  { db, unsubscribeUrl }: Pick<SendDeps, 'db' | 'unsubscribeUrl'>,
  job: SendMessageJob,
): Promise<PreparedSend> {
  const already = await db.leadEvent.findUnique({ where: { dedupeKey: job.dedupeKey } });
  if (already) return { status: 'duplicate' };

  const lead = await db.lead.findUnique({ where: { id: job.leadId } });
  if (!lead) return { status: 'skipped', reason: 'lead not found' };

  let to: string | null | undefined = job.to;
  if (job.kind !== 'rep_alert') {
    const reason = ineligibleReason(lead, job.channel);
    if (reason) return { status: 'skipped', reason };
    to = channelAddress(lead, job.channel);
  }
  if (job.kind === 'follow_up') {
    const enrollment = job.enrollmentId
      ? await db.enrollment.findUnique({ where: { id: job.enrollmentId } })
      : null;
    if (enrollment?.status !== 'active') {
      return { status: 'skipped', reason: `enrollment is ${enrollment?.status ?? 'missing'}` };
    }
  }

  const vars = { ...leadTemplateVars(lead), ...job.vars };
  // Rep alerts go to our own team: never hand them the lead's unsubscribe link.
  if (unsubscribeUrl && job.kind !== 'rep_alert') vars['unsubscribeUrl'] = unsubscribeUrl(lead.id);
  return { status: 'ready', lead, to, vars };
}

/**
 * Renders the template and calls the channel's provider, with the dedupe key as the
 * idempotency key. Throws `PermanentSendError` for failures a retry won't fix.
 */
export async function deliverMessage(
  { db, adapters }: Pick<SendDeps, 'db' | 'adapters'>,
  job: SendMessageJob,
  { to, vars }: { to: string | null | undefined; vars: TemplateVars },
): Promise<{ externalId: string; provider: string }> {
  const adapter = adapters[job.channel];
  if (!adapter) throw new PermanentSendError(`No provider for ${job.channel}`);
  if (!to) throw new PermanentSendError('No recipient');
  const template = await db.template.findUnique({ where: { name: job.template } });
  if (!template) throw new PermanentSendError(`Template "${job.template}" not found`);
  if (template.channel !== job.channel) {
    throw new PermanentSendError(
      `Template "${job.template}" is for ${template.channel}, not ${job.channel}`,
    );
  }
  const { externalId } = await adapter.send({ to, template, vars, idempotencyKey: job.dedupeKey });
  return { externalId, provider: adapter.provider };
}

/**
 * Records a delivered message in `tx`: the first successful first contact moves the lead to
 * `contacted` and enrolls it in its tier's follow-up sequence (returning the first step), and
 * the `message_sent` (or `rep_notified`) event is written under the job's dedupe key.
 */
export async function recordSentInTx(
  tx: Tx,
  job: SendMessageJob,
  { lead, to, sent }: { lead: Lead; to: string | null | undefined; sent: SentMessage },
  { followUpSequences = {}, now = () => new Date() }: Pick<SendDeps, 'followUpSequences' | 'now'>,
): Promise<{ eventId: string; enrolled: FollowUpStepJob | null }> {
  let enrolled: FollowUpStepJob | null = null;
  if (job.kind === 'first_contact') {
    // Only one transaction can make this transition, so the lead is enrolled once.
    const { count } = await tx.lead.updateMany({
      where: { id: lead.id, status: 'qualified' },
      data: { status: 'contacted' },
    });
    if (count === 1) enrolled = await enrollLead(tx, lead, followUpSequences, now());
  }
  const event = await tx.leadEvent.create({
    data: {
      leadId: lead.id,
      type: job.kind === 'rep_alert' ? 'rep_notified' : 'message_sent',
      channel: job.channel,
      dedupeKey: job.dedupeKey,
      payload: asJson({
        kind: job.kind,
        template: job.template,
        to,
        ...sent,
        ...(job.enrollmentId && { enrollmentId: job.enrollmentId }),
      }),
    },
  });
  return { eventId: event.id, enrolled };
}

/** Records a failed message once (`<dedupe key>:failed`); a repeat is a no-op. */
export async function recordSendFailure(
  db: Pick<Db, 'leadEvent'> | Tx,
  job: SendMessageJob,
  err: unknown,
  /** Defaults to whether `err` is a PermanentSendError. */
  permanent = err instanceof PermanentSendError,
) {
  const data = {
    leadId: job.leadId,
    type: 'message_failed' as const,
    channel: job.channel,
    dedupeKey: `${job.dedupeKey}:failed`,
    payload: asJson({
      kind: job.kind,
      template: job.template,
      error: err instanceof Error ? err.message : String(err),
      permanent,
    }),
  };
  // createMany skips the duplicate without raising, so this is also safe inside a transaction.
  await db.leadEvent.createMany({ data: [data], skipDuplicates: true });
}

export interface SentMessage {
  externalId: string;
  provider: string;
}

/**
 * Handles `message.send`: `prepareSend`, `deliverMessage`, then `recordSentInTx`. A failure is
 * recorded as `message_failed` once it's permanent or on the last attempt, then rethrown so
 * BullMQ retries or gives up.
 */
export function createSendMessage({
  db,
  adapters,
  queue,
  followUpSequences = {},
  unsubscribeUrl,
  now = () => new Date(),
}: SendDeps & { queue: Pick<JobQueue, 'enqueueFollowUpStep'> }): SendMessage {
  return async function sendMessage(job, attempt) {
    const prepared = await prepareSend({ db, unsubscribeUrl }, job);
    if (prepared.status !== 'ready') return prepared;
    const { lead, to, vars } = prepared;

    let sent: SentMessage;
    try {
      sent = await deliverMessage({ db, adapters }, job, { to, vars });
    } catch (err) {
      if (err instanceof PermanentSendError || attempt.final) await recordSendFailure(db, job, err);
      throw err;
    }

    let result: { eventId: string; enrolled: FollowUpStepJob | null };
    try {
      result = await db.$transaction((tx) =>
        recordSentInTx(tx, job, { lead, to, sent }, { followUpSequences, now }),
      );
    } catch (err) {
      // Another run of the same message recorded it first.
      if (isUniqueViolation(err)) return { status: 'duplicate' };
      throw err;
    }

    // If this fails, the enrollment's nextRunAt is saved and the reconcile sweep queues it.
    if (result.enrolled) await queue.enqueueFollowUpStep(result.enrolled);
    return {
      status: 'sent',
      eventId: result.eventId,
      ...sent,
      ...(result.enrolled && { enrolled: result.enrolled }),
    };
  };
}

/** Runs a `message.send` job: permanent failures skip BullMQ's remaining attempts. */
export async function runSendMessageJob(
  sendMessage: SendMessage,
  job: Pick<Job<SendMessageJob>, 'data' | 'attemptsMade' | 'opts'>,
): Promise<SendOutcome> {
  // attemptsMade counts the attempts that already failed.
  const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
  try {
    return await sendMessage(job.data, { final });
  } catch (err) {
    if (err instanceof PermanentSendError) throw new UnrecoverableError(err.message);
    throw err;
  }
}
