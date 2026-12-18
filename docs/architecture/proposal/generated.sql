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
    "maxAttempts" INTEGER NOT NULL,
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

-- CreateTable
CREATE TABLE "OutboxMessage" (
    "id" BIGSERIAL NOT NULL,
    "runId" TEXT,
    "topic" TEXT NOT NULL,
    "messageKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "dispatchedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutboxMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowWorker" (
    "id" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "pid" INTEGER NOT NULL,
    "queues" TEXT[],
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeatAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stoppedAt" TIMESTAMPTZ(3),

    CONSTRAINT "WorkflowWorker_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WorkflowRun_subjectType_subjectId_idx" ON "WorkflowRun"("subjectType", "subjectId");

-- CreateIndex
CREATE INDEX "WorkflowRun_state_updatedAt_idx" ON "WorkflowRun"("state", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_type_idempotencyKey_key" ON "WorkflowRun"("type", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowStep_runId_key_key" ON "WorkflowStep"("runId", "key");

-- CreateIndex
CREATE INDEX "StepAttempt_runId_idx" ON "StepAttempt"("runId");

-- CreateIndex
CREATE INDEX "StepAttempt_outcome_startedAt_idx" ON "StepAttempt"("outcome", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "StepAttempt_stepId_number_key" ON "StepAttempt"("stepId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxMessage_messageKey_key" ON "OutboxMessage"("messageKey");

-- CreateIndex
CREATE INDEX "WorkflowWorker_heartbeatAt_idx" ON "WorkflowWorker"("heartbeatAt");

-- AddForeignKey
ALTER TABLE "WorkflowStep" ADD CONSTRAINT "WorkflowStep_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StepAttempt" ADD CONSTRAINT "StepAttempt_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "WorkflowStep"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutboxMessage" ADD CONSTRAINT "OutboxMessage_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
