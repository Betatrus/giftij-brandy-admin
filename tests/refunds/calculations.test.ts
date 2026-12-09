import assert from "node:assert/strict";
import test from "node:test";
import { getRemainingRefundableKobo, mapPaystackRefundStatus, validateRefundAmount } from "../../lib/refunds/calculations";

test("a full refund uses the order amount in kobo, not the provider's extra fee", () => {
  const remaining = getRemainingRefundableKobo(3_250_000, []);
  assert.equal(remaining, 3_250_000);
  assert.doesNotThrow(() => validateRefundAmount(remaining, remaining));
});

test("partial refunds reserve pending amounts and leave the correct balance", () => {
  assert.equal(getRemainingRefundableKobo(3_250_000, [
    { amountKobo: 1_000_000, status: "PROCESSED" },
    { amountKobo: 500_000, status: "PENDING_APPROVAL" },
    { amountKobo: 250_000, status: "PROCESSING" },
  ]), 1_500_000);
});

test("failed and rejected requests do not reduce the refundable balance", () => {
  assert.equal(getRemainingRefundableKobo(3_250_000, [
    { amountKobo: 1_000_000, status: "FAILED" },
    { amountKobo: 500_000, status: "REJECTED" },
  ]), 3_250_000);
});

test("zero, negative, fractional-kobo, and over-balance amounts are rejected", () => {
  for (const amount of [0, -1, 100.5, Number.NaN]) {
    assert.throws(() => validateRefundAmount(amount, 3_250_000));
  }
  assert.throws(() => validateRefundAmount(3_250_001, 3_250_000), /remaining refundable balance/);
});

test("Paystack statuses remain pending until confirmed processed", () => {
  assert.equal(mapPaystackRefundStatus("pending"), "PROCESSING");
  assert.equal(mapPaystackRefundStatus("processing"), "PROCESSING");
  assert.equal(mapPaystackRefundStatus("needs-attention"), "NEEDS_ATTENTION");
  assert.equal(mapPaystackRefundStatus("failed"), "FAILED");
  assert.equal(mapPaystackRefundStatus("processed"), "PROCESSED");
  assert.equal(mapPaystackRefundStatus("new-provider-state"), "REQUIRES_RECONCILIATION");
});
