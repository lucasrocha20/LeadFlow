import type { CountryCode } from 'libphonenumber-js';
import { normalizeEmail, normalizePhone } from '../capture/normalize.js';
import { requeueDeadLetters } from '../crm/syncLead.js';
import type { CrmAdapter } from '../crm/types.js';
import type { Db } from '../db.js';
import type { LeadflowStarters } from '../flows/leadflow.js';
import type { WorkflowEngine } from '../workflow/engine.js';
import { getRunDetail, listRuns, type RunFilters } from '../workflow/inspect.js';
import { workflowMetrics, type WorkflowMetrics } from '../workflow/metrics.js';
import { recoveryStatus, type RecoveryStatus } from '../workflow/recovery.js';
import { InvalidTransitionError } from '../workflow/transitions.js';

export type WorkflowAction = 'cancel' | 'pause' | 'resume' | 'retry';
import { pauseEnrollment, resumeEnrollment, type PauseOutcome } from '../followup/enrollment.js';
import {
  eraseLeads,
  exportSubject,
  findSubjectLeadIds,
  type ErasureResult,
  type Subject,
} from '../privacy/erasure.js';
import type { JobQueue, QueueMonitor, QueueStats } from '../queue.js';
import { evaluateAlerts, type Alert, type AlertThresholds } from './alerts.js';
import { getLead, getLeadWorkflows, listLeads, type LeadFilters } from './leads.js';
import { computeMetrics, type Metrics, type MetricsRange } from './metrics.js';

/** What the admin routes need. Tests pass a fake. */
export interface AdminService {
  listLeads(filters: LeadFilters): ReturnType<typeof listLeads>;
  getLead(leadId: string): ReturnType<typeof getLead>;
  /** The lead's workflow runs, steps and attempts; null when the lead doesn't exist. */
  leadWorkflows(leadId: string): ReturnType<typeof getLeadWorkflows>;
  /** Workflow runs, newest first (ADR 0011). Throws InvalidRunCursorError. */
  listWorkflowRuns(filters: RunFilters): ReturnType<typeof listRuns>;
  /** One run with its steps, attempts, pending wake-ups and correlated runs; null if unknown. */
  workflowRun(runId: string): ReturnType<typeof getRunDetail>;
  workflowMetrics(windowMs: number): Promise<WorkflowMetrics>;
  workflowRecovery(): Promise<RecoveryStatus>;
  /** Operator control of a run: cancel, pause, resume, or retry a failed one. */
  controlWorkflowRun(
    runId: string,
    action: WorkflowAction,
    reason?: string,
  ): Promise<
    | { status: 'not_found' }
    | { status: 'conflict'; current: string }
    | { status: 'ok'; changed: boolean; state: string }
  >;
  pauseEnrollment(enrollmentId: string, reason?: string): Promise<PauseOutcome>;
  /** `queued: false` when the step job couldn't be enqueued; the reconcile sweep will. */
  resumeEnrollment(enrollmentId: string): Promise<PauseOutcome & { queued?: boolean }>;
  queueStats(): Promise<QueueStats[]>;
  retryFailed(queue: string): Promise<number | null>;
  requeueCrmDeadLetters(leadIds?: string[]): Promise<number>;
  metrics(range: MetricsRange): Promise<Metrics>;
  alerts(): Promise<Alert[]>;
  exportSubject(subject: RawSubject): ReturnType<typeof exportSubject>;
  /** Erases the subject's leads (and/or the given leads) and suppresses their addresses. */
  eraseSubject(request: {
    subject?: RawSubject;
    leadIds?: string[];
    deleteFromCrm: boolean;
  }): Promise<ErasureResult>;
}

/** Email and/or phone as the requester gave them; normalized like form submissions. */
export interface RawSubject {
  email?: string;
  phone?: string;
}

/** An email or phone that doesn't parse, so it could never match a lead. */
export class InvalidSubjectError extends Error {}

export function createAdminService({
  db,
  queue,
  monitor,
  thresholds,
  crm,
  defaultCountry,
  onEnqueueError = () => {},
  workflows,
}: {
  db: Db;
  crm: CrmAdapter;
  defaultCountry: CountryCode;
  queue: Pick<JobQueue, 'enqueueFollowUpStep' | 'enqueueCrmSync' | 'clearCrmDeadLetters'>;
  monitor: Pick<QueueMonitor, 'stats' | 'retryFailed'>;
  thresholds: AlertThresholds;
  onEnqueueError?: (err: unknown) => void;
  /**
   * The workflow engine (run control) and its starters; `engineMode` routes CRM requeues to it
   * (ADR 0010).
   */
  workflows?: {
    engineMode: boolean;
    starters: LeadflowStarters;
    engine?: Pick<WorkflowEngine, 'cancel' | 'pause' | 'resume' | 'retry'>;
  };
}): AdminService {
  function normalizeSubject(raw: RawSubject): Subject {
    const email = raw.email === undefined ? null : normalizeEmail(raw.email);
    const phone = raw.phone === undefined ? null : normalizePhone(raw.phone, defaultCountry);
    if (raw.email !== undefined && !email) throw new InvalidSubjectError('Invalid email');
    if (raw.phone !== undefined && !phone) throw new InvalidSubjectError('Invalid phone');
    return { email, phone };
  }

  return {
    listLeads: (filters) => listLeads(db, filters),
    getLead: (leadId) => getLead(db, leadId),
    leadWorkflows: (leadId) => getLeadWorkflows(db, leadId),
    listWorkflowRuns: (filters) => listRuns(db, filters),
    workflowRun: (runId) => getRunDetail(db, runId),
    workflowMetrics: (windowMs) => workflowMetrics(db, { windowMs }),
    workflowRecovery: () => recoveryStatus(db),
    async controlWorkflowRun(runId, action, reason) {
      const engine = workflows?.engine;
      if (!engine) throw new Error('workflow run control needs the workflow engine');
      const run = await db.workflowRun.findUnique({ where: { id: runId }, select: { id: true } });
      if (!run) return { status: 'not_found' };
      try {
        const change =
          action === 'cancel'
            ? await engine.cancel(runId, reason ?? 'cancelled by an operator')
            : await engine[action](runId);
        return { status: 'ok', ...change };
      } catch (err) {
        if (err instanceof InvalidTransitionError) return { status: 'conflict', current: err.from };
        throw err;
      }
    },
    pauseEnrollment: (id, reason) => pauseEnrollment(db, id, reason),
    async resumeEnrollment(id) {
      // An engine enrollment resumes on the engine (in the same transaction), whatever the mode.
      const { job, engine, ...outcome } = await resumeEnrollment(db, id, new Date(), {
        startEngineStep: workflows
          ? (tx, step, leadId) => workflows.starters.startFollowUp(tx, step, leadId)
          : undefined,
      });
      if (!job) return outcome;
      if (engine) return { ...outcome, queued: true };
      try {
        await queue.enqueueFollowUpStep(job);
        return { ...outcome, queued: true };
      } catch (err) {
        onEnqueueError(err);
        return { ...outcome, queued: false };
      }
    },
    queueStats: () => monitor.stats(),
    retryFailed: (name) => monitor.retryFailed(name),
    requeueCrmDeadLetters: (leadIds) =>
      requeueDeadLetters(
        db,
        queue,
        leadIds,
        workflows?.engineMode ? (leadId) => workflows.starters.startCrmSync(leadId) : undefined,
      ),
    metrics: (range) => computeMetrics(db, range),
    alerts: () => evaluateAlerts({ db, monitor, thresholds }),
    exportSubject: (raw) => exportSubject(db, normalizeSubject(raw)),
    async eraseSubject({ subject: raw, leadIds = [], deleteFromCrm }) {
      const subject = raw ? normalizeSubject(raw) : undefined;
      const ids = [
        ...new Set([...leadIds, ...(subject ? await findSubjectLeadIds(db, subject) : [])]),
      ];
      return eraseLeads(db, ids, {
        reason: 'request',
        crm: deleteFromCrm ? crm : undefined,
        extraSubject: subject,
      });
    },
  };
}
