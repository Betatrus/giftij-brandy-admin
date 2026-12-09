/** Duplicate provider events for an already-current state must not create new side effects. */
export function shouldApplyRefundStatusTransition(currentStatus: string, nextStatus: string): boolean {
  return currentStatus !== "PROCESSED" && currentStatus !== nextStatus;
}
