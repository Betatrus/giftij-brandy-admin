import type { RefundStatus } from "@prisma/client";

export const REFUND_RESERVING_STATUSES: RefundStatus[] = [
  "PENDING_APPROVAL",
  "APPROVED",
  "PROCESSING",
  "REQUIRES_RECONCILIATION",
  "NEEDS_ATTENTION",
  "PROCESSED",
];

export function getRemainingRefundableKobo(
  orderAmountKobo: number,
  refunds: Array<{ amountKobo: number; status: RefundStatus }>,
): number {
  const committed = refunds.reduce(
    (sum, refund) => sum + (REFUND_RESERVING_STATUSES.includes(refund.status) ? refund.amountKobo : 0),
    0,
  );
  return Math.max(0, orderAmountKobo - committed);
}

export function validateRefundAmount(amountKobo: number, remainingKobo: number): void {
  if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
    throw new Error("Enter a refund amount greater than ₦0.00.");
  }
  if (amountKobo > remainingKobo) {
    throw new Error("The refund amount cannot exceed the remaining refundable balance.");
  }
}

export function mapPaystackRefundStatus(status: string): RefundStatus {
  switch (status.toLowerCase()) {
    case "pending":
    case "processing":
      return "PROCESSING";
    case "needs-attention":
      return "NEEDS_ATTENTION";
    case "processed":
      return "PROCESSED";
    case "failed":
      return "FAILED";
    default:
      return "REQUIRES_RECONCILIATION";
  }
}

