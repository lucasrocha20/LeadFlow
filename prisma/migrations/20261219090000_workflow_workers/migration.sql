-- CreateTable
CREATE TABLE "WorkflowWorker" (
    "id" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "pid" INTEGER NOT NULL,
    "workflows" TEXT[],
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeatAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stoppedAt" TIMESTAMPTZ(3),

    CONSTRAINT "WorkflowWorker_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WorkflowWorker_heartbeatAt_idx" ON "WorkflowWorker"("heartbeatAt");
