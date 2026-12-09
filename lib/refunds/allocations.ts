export type ReturnForRefundAllocation = {
  id: string;
  restockQuantity: number;
  unitPrice: number;
  allocatedQuantity: number;
};

export type RefundReturnAllocationPlan = {
  customerReturnId: string;
  quantity: number;
  amountKobo: number;
};

/** Allocate an exact refund to previously recorded, inspected, restockable units. */
export function allocateRefundToReturnedUnits(amountKobo: number, returns: ReturnForRefundAllocation[]): RefundReturnAllocationPlan[] {
  if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) throw new Error("Refund amount must be positive whole kobo.");
  let remaining = amountKobo;
  const plan: RefundReturnAllocationPlan[] = [];
  for (const entry of returns) {
    const available = entry.restockQuantity - entry.allocatedQuantity;
    const unitPriceKobo = Math.round(entry.unitPrice * 100);
    if (available <= 0 || unitPriceKobo <= 0) continue;
    const quantity = Math.min(available, Math.floor(remaining / unitPriceKobo));
    if (quantity > 0) {
      const allocation = quantity * unitPriceKobo;
      plan.push({ customerReturnId: entry.id, quantity, amountKobo: allocation });
      remaining -= allocation;
    }
  }
  if (remaining !== 0) {
    throw new Error("Refund amount must match inspected, restockable returned product quantities. Record and inspect the return before requesting its refund.");
  }
  return plan;
}
