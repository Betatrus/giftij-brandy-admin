export type ProcessedRefundAllocation = {
  id: string;
  customerReturnId: string;
  quantity: number;
  amountKobo: number;
  restoredAt: Date | null;
  restockOnRefund: boolean;
  restockQuantity: number;
};

export type ProcessedRefundAccountingInput = {
  status: string;
  currentStatus: string;
  confirmedByWebhook: boolean;
  refundId: string;
  orderId: string;
  reference: string;
  amountKobo: number;
  reason: string;
  actorId: string;
  allocations: ProcessedRefundAllocation[];
};

/** Apply append-only refund accounting and stock effects inside the caller's DB transaction. */
export async function applyProcessedRefundAccounting(
  input: ProcessedRefundAccountingInput,
  operations: {
    createRevenueAdjustment: () => Promise<void>;
    restoreInventory: (allocation: ProcessedRefundAllocation) => Promise<void>;
    markRestored: (allocationId: string) => Promise<void>;
  },
): Promise<boolean> {
  if (!input.confirmedByWebhook || input.status !== "PROCESSED" || input.currentStatus === "PROCESSED") return false;
  if (!input.allocations.length || input.allocations.reduce((sum, allocation) => sum + allocation.amountKobo, 0) !== input.amountKobo) {
    throw new Error("Refund has no complete inspected-return allocation; financial and inventory adjustments were rolled back.");
  }
  if (input.allocations.some((allocation) => !allocation.restockOnRefund || allocation.quantity <= 0 || allocation.quantity > allocation.restockQuantity)) {
    throw new Error("Refund return allocation is invalid; inventory restoration was rolled back.");
  }
  await operations.createRevenueAdjustment();
  for (const allocation of input.allocations) {
    if (allocation.restoredAt) continue;
    await operations.restoreInventory(allocation);
    await operations.markRestored(allocation.id);
  }
  return true;
}
