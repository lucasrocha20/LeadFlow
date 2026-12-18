-- AlterTable
ALTER TABLE "StepAttempt" ADD COLUMN     "outcomeUnknown" BOOLEAN NOT NULL DEFAULT false;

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

-- CreateIndex
CREATE UNIQUE INDEX "OutboxMessage_messageKey_key" ON "OutboxMessage"("messageKey");

-- CreateIndex
CREATE INDEX "OutboxMessage_pending" ON "OutboxMessage"("availableAt", "id") WHERE ("dispatchedAt" IS NULL);

-- CreateIndex
CREATE INDEX "OutboxMessage_dispatchedAt_idx" ON "OutboxMessage"("dispatchedAt");

-- CreateIndex
CREATE INDEX "OutboxMessage_runId_idx" ON "OutboxMessage"("runId");

-- AddForeignKey
ALTER TABLE "OutboxMessage" ADD CONSTRAINT "OutboxMessage_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
