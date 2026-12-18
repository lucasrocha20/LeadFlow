-- Hand-written part of the engine migration (not expressible in schema.prisma).

-- At most one non-terminal run per (type, singletonKey).
CREATE UNIQUE INDEX "WorkflowRun_singleton_active" ON "WorkflowRun" ("type", "singletonKey")
  WHERE "singletonKey" IS NOT NULL AND "state" IN ('running', 'paused');

-- Due-step discovery and lease expiry scans touch only the rows they need.
CREATE INDEX "WorkflowStep_due" ON "WorkflowStep" ("availableAt") WHERE "state" = 'pending';
CREATE INDEX "WorkflowStep_lease" ON "WorkflowStep" ("leaseExpiresAt") WHERE "state" = 'leased';
CREATE INDEX "WorkflowStep_run" ON "WorkflowStep" ("runId", "state");
CREATE INDEX "OutboxMessage_pending" ON "OutboxMessage" ("availableAt", "id")
  WHERE "dispatchedAt" IS NULL;

-- At most one attempt in progress per step.
CREATE UNIQUE INDEX "StepAttempt_one_running" ON "StepAttempt" ("stepId") WHERE "outcome" = 'running';

-- Row invariants.
ALTER TABLE "WorkflowStep"
  ADD CONSTRAINT "WorkflowStep_lease_iff_leased"
    CHECK (("state" = 'leased') = ("leaseOwner" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)),
  ADD CONSTRAINT "WorkflowStep_finished_iff_terminal"
    CHECK (("state" IN ('completed', 'failed', 'cancelled')) = ("finishedAt" IS NOT NULL)),
  ADD CONSTRAINT "WorkflowStep_budget"
    CHECK ("maxAttempts" >= 1 AND "failures" >= 0 AND "failures" <= "attempts");
ALTER TABLE "WorkflowRun"
  ADD CONSTRAINT "WorkflowRun_finished_iff_terminal"
    CHECK (("state" IN ('completed', 'failed', 'cancelled')) = ("finishedAt" IS NOT NULL));

-- Defense in depth: the database rejects transitions the state machine doesn't allow, even
-- from buggy code. The engine's own updates are conditional on the expected from-state.
CREATE FUNCTION workflow_run_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."state" = NEW."state" AND OLD."state" IN ('running', 'paused') THEN RETURN NEW; END IF;
  IF (OLD."state", NEW."state") IN (
    ('running', 'paused'), ('paused', 'running'),
    ('running', 'completed'), ('running', 'failed'), ('paused', 'failed'),
    ('running', 'cancelled'), ('paused', 'cancelled'),
    ('failed', 'running')
  ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'invalid workflow run transition % -> % (run %)', OLD."state", NEW."state", OLD."id"
    USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER "WorkflowRun_transition" BEFORE UPDATE ON "WorkflowRun"
  FOR EACH ROW EXECUTE FUNCTION workflow_run_transition();

CREATE FUNCTION workflow_step_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."state" = NEW."state" AND OLD."state" IN ('pending', 'leased') THEN RETURN NEW; END IF;
  IF (OLD."state", NEW."state") IN (
    ('pending', 'leased'), ('pending', 'cancelled'),
    ('leased', 'completed'), ('leased', 'pending'), ('leased', 'failed'), ('leased', 'cancelled'),
    ('failed', 'pending')
  ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'invalid workflow step transition % -> % (step %)', OLD."state", NEW."state", OLD."id"
    USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER "WorkflowStep_transition" BEFORE UPDATE ON "WorkflowStep"
  FOR EACH ROW EXECUTE FUNCTION workflow_step_transition();

-- Attempt history is append-only once an attempt has finished.
CREATE FUNCTION step_attempt_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."outcome" <> 'running' THEN
    RAISE EXCEPTION 'step attempt % is finished and immutable', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "StepAttempt_immutable" BEFORE UPDATE ON "StepAttempt"
  FOR EACH ROW EXECUTE FUNCTION step_attempt_immutable();
