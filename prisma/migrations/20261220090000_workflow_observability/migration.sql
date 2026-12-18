-- Phase 7 observability (ADR 0011): attempt retry time and handler metadata; indexes for
-- listing runs by type/state and by correlation id.

-- AlterTable
ALTER TABLE "StepAttempt" ADD COLUMN     "metadata" JSONB,
ADD COLUMN     "retryAt" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "WorkflowRun_type_state_createdAt_idx" ON "WorkflowRun"("type", "state", "createdAt");

-- CreateIndex
CREATE INDEX "WorkflowRun_correlationId_idx" ON "WorkflowRun"("correlationId");
