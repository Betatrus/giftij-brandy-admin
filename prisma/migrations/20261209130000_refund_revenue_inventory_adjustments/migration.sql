ALTER TYPE "EmailEventType" ADD VALUE 'REFUND_ADMIN_ALERT';
ALTER TABLE "Refund" ADD COLUMN "customerDetailsRetryAt" TIMESTAMP(3), ADD COLUMN "needsAttentionCount" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "CustomerReturn"
ADD COLUMN "restockOnRefund" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "InventoryLog" ADD COLUMN "refundId" TEXT, ADD COLUMN "orderId" TEXT;
ALTER TABLE "VariantInventoryLog" ADD COLUMN "refundId" TEXT, ADD COLUMN "orderId" TEXT;

CREATE TABLE "RefundReturnAllocation" (
  "id" TEXT NOT NULL,
  "refundId" TEXT NOT NULL,
  "customerReturnId" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL,
  "amountKobo" INTEGER NOT NULL,
  "restoredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RefundReturnAllocation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RefundReturnAllocation_refundId_customerReturnId_key"
ON "RefundReturnAllocation"("refundId", "customerReturnId");
CREATE INDEX "RefundReturnAllocation_customerReturnId_idx"
ON "RefundReturnAllocation"("customerReturnId");

CREATE TABLE "RevenueAdjustment" (
  "id" TEXT NOT NULL,
  "refundId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "amountKobo" INTEGER NOT NULL,
  "reference" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RevenueAdjustment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RevenueAdjustment_refundId_key" ON "RevenueAdjustment"("refundId");
CREATE INDEX "RevenueAdjustment_orderId_createdAt_idx" ON "RevenueAdjustment"("orderId", "createdAt");

ALTER TABLE "RefundReturnAllocation" ADD CONSTRAINT "RefundReturnAllocation_refundId_fkey"
FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RefundReturnAllocation" ADD CONSTRAINT "RefundReturnAllocation_customerReturnId_fkey"
FOREIGN KEY ("customerReturnId") REFERENCES "CustomerReturn"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RevenueAdjustment" ADD CONSTRAINT "RevenueAdjustment_refundId_fkey"
FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RevenueAdjustment" ADD CONSTRAINT "RevenueAdjustment_orderId_fkey"
FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RevenueAdjustment" ADD CONSTRAINT "RevenueAdjustment_actorId_fkey"
FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InventoryLog" ADD CONSTRAINT "InventoryLog_refundId_fkey"
FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InventoryLog" ADD CONSTRAINT "InventoryLog_orderId_fkey"
FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VariantInventoryLog" ADD CONSTRAINT "VariantInventoryLog_refundId_fkey"
FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VariantInventoryLog" ADD CONSTRAINT "VariantInventoryLog_orderId_fkey"
FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
