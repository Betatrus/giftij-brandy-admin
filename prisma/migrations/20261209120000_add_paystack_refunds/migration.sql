CREATE TYPE "RefundType" AS ENUM ('FULL', 'PARTIAL');
CREATE TYPE "RefundStatus" AS ENUM (
  'PENDING_APPROVAL',
  'APPROVED',
  'PROCESSING',
  'PROCESSED',
  'FAILED',
  'REQUIRES_RECONCILIATION',
  'NEEDS_ATTENTION',
  'REJECTED'
);

CREATE TABLE "Refund" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "transactionReference" TEXT NOT NULL,
  "verifiedTransactionId" TEXT NOT NULL,
  "requestKey" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "paystackRefundId" TEXT,
  "amountKobo" INTEGER NOT NULL,
  "orderAmountKobo" INTEGER NOT NULL,
  "verifiedTransactionAmountKobo" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "reason" TEXT NOT NULL,
  "type" "RefundType" NOT NULL,
  "status" "RefundStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
  "initiatedById" TEXT NOT NULL,
  "approvedById" TEXT,
  "responseMetadata" JSONB,
  "failureReason" TEXT,
  "initiatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "approvedAt" TIMESTAMP(3),
  "submittedAt" TIMESTAMP(3),
  "lastReconciledAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Refund_requestKey_key" ON "Refund"("requestKey");
CREATE UNIQUE INDEX "Refund_reference_key" ON "Refund"("reference");
CREATE UNIQUE INDEX "Refund_paystackRefundId_key" ON "Refund"("paystackRefundId");
CREATE UNIQUE INDEX "Refund_reference_case_insensitive_key" ON "Refund"(lower("reference"));
CREATE INDEX "Refund_orderId_status_idx" ON "Refund"("orderId", "status");
CREATE INDEX "Refund_transactionReference_idx" ON "Refund"("transactionReference");
CREATE INDEX "Refund_status_updatedAt_idx" ON "Refund"("status", "updatedAt");

ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_initiatedById_fkey"
  FOREIGN KEY ("initiatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_approvedById_fkey"
  FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
