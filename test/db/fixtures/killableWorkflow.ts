import { appendFileSync } from 'node:fs';
import { defineWorkflow } from '../../../src/workflow/types.js';

/**
 * A two-step workflow for process-kill tests, shared by the child worker and the test that
 * recovers its work. `perform` appends to `callsFile` (the "external system": it survives the
 * process) and then takes `performMs`; `commit` writes one LeadEvent per step on `leadId`.
 */
export function killableWorkflow(type: string, opts: { callsFile: string; performMs: number }) {
  return defineWorkflow<{ leadId: string }>({
    type,
    version: 1,
    start: (input) => [{ key: 'a', handler: 'work', input }],
    handlers: {
      work: {
        retry: { initialDelayMs: 0 },
        perform: async (ctx) => {
          appendFileSync(opts.callsFile, `${ctx.runId}/${ctx.stepKey} ${ctx.idempotencyKey}\n`);
          await new Promise((r) => setTimeout(r, opts.performMs));
        },
        commit: async (tx, ctx) => {
          const { leadId } = ctx.input as { leadId: string };
          await tx.leadEvent.create({
            data: {
              leadId,
              type: 'message_sent',
              payload: { step: `${ctx.runId}/${ctx.stepKey}` },
            },
          });
          return ctx.stepKey === 'a'
            ? { next: [{ key: 'b', handler: 'work', input: ctx.input as never }] }
            : {};
        },
      },
    },
  });
}
