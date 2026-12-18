// Workflow type names of LeadFlow's processes (ADR 0010). Kept apart from the definitions so
// the legacy modules (reconcile sweeps, erasure) can refer to them without importing the steps.
export const LEAD_INTAKE = 'lead-intake';
export const SEND_MESSAGE_FLOW = 'send-message';
export const FOLLOW_UP_FLOW = 'follow-up-step';
export const CRM_SYNC_FLOW = 'crm-sync';
export const LEADFLOW_WORKFLOWS = [LEAD_INTAKE, SEND_MESSAGE_FLOW, FOLLOW_UP_FLOW, CRM_SYNC_FLOW];
/** Every LeadFlow run's subject type; the subject id is the lead's id. */
export const LEAD_SUBJECT = 'lead';
