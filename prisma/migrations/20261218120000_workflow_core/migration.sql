-- CreateEnum
CREATE TYPE "WorkflowRunState" AS ENUM ('running', 'paused', 'completed', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "WorkflowStepState" AS ENUM ('pending', 'leased', 'completed', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "StepAttemptOutcome" AS ENUM ('running', 'succeeded', 'retryable_error', 'permanent_error', 'timed_out', 'rate_limited', 'lease_expired', 'released');

-- CreateTable
CREATE TABLE "WorkflowRun" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "singletonKey" TEXT,
    "state" "WorkflowRunState" NOT NULL DEFAULT 'running',
    "subjectType" TEXT,
    "subjectId" TEXT,
    "correlationId" TEXT,
    "input" JSONB NOT NULL,
    "result" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "WorkflowRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowStep" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "handler" TEXT NOT NULL,
    "state" "WorkflowStepState" NOT NULL DEFAULT 'pending',
    "input" JSONB NOT NULL,
    "output" JSONB,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 1,
    "leaseVersion" INTEGER NOT NULL DEFAULT 0,
    "leaseOwner" TEXT,
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "WorkflowStep_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StepAttempt" (
    "id" TEXT NOT NULL,
    "stepId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "workerId" TEXT NOT NULL,
    "leaseVersion" INTEGER NOT NULL,
    "outcome" "StepAttemptOutcome" NOT NULL DEFAULT 'running',
    "error" TEXT,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "StepAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WorkflowRun_subjectType_subjectId_idx" ON "WorkflowRun"("subjectType", "subjectId");

-- CreateIndex
CREATE INDEX "WorkflowRun_state_updatedAt_idx" ON "WorkflowRun"("state", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_type_idempotencyKey_key" ON "WorkflowRun"("type", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_singleton_active" ON "WorkflowRun"("type", "singletonKey") WHERE (("singletonKey" IS NOT NULL) AND (state = ANY (ARRAY['running'::"WorkflowRunState", 'paused'::"WorkflowRunState"])));

-- CreateIndex
CREATE INDEX "WorkflowStep_runId_state_idx" ON "WorkflowStep"("runId", "state");

-- CreateIndex
CREATE INDEX "WorkflowStep_due" ON "WorkflowStep"("availableAt") WHERE (state = 'pending');

-- CreateIndex
CREATE INDEX "WorkflowStep_lease" ON "WorkflowStep"("leaseExpiresAt") WHERE (state = 'leased');

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowStep_runId_key_key" ON "WorkflowStep"("runId", "key");

-- CreateIndex
CREATE INDEX "StepAttempt_runId_idx" ON "StepAttempt"("runId");

-- CreateIndex
CREATE INDEX "StepAttempt_outcome_startedAt_idx" ON "StepAttempt"("outcome", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "StepAttempt_stepId_number_key" ON "StepAttempt"("stepId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "StepAttempt_one_running" ON "StepAttempt"("stepId") WHERE (outcome = 'running');

-- AddForeignKey
ALTER TABLE "WorkflowStep" ADD CONSTRAINT "WorkflowStep_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StepAttempt" ADD CONSTRAINT "StepAttempt_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "WorkflowStep"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------
-- Hand-written (not expressible in schema.prisma). Design: docs/architecture/state-machine.md §4.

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

-- The database rejects transitions the state machine doesn't allow, even from buggy code or
-- manual SQL. Keep these lists equal to RUN_TRANSITIONS / STEP_TRANSITIONS in
-- src/workflow/transitions.ts (test/db/workflow-transitions.test.ts compares them).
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
