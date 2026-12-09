import assert from "node:assert/strict";
import test from "node:test";
import { shouldApplyRefundStatusTransition } from "../../lib/refunds/status-transition";

test("duplicate needs-attention webhooks do not repeat notification side effects", () => {
  assert.equal(shouldApplyRefundStatusTransition("PROCESSING", "NEEDS_ATTENTION"), true);
  assert.equal(shouldApplyRefundStatusTransition("NEEDS_ATTENTION", "NEEDS_ATTENTION"), false);
  assert.equal(shouldApplyRefundStatusTransition("PROCESSED", "PROCESSED"), false);
});

test("refund status can recover from failed to processed only on a new provider transition", () => {
  assert.equal(shouldApplyRefundStatusTransition("FAILED", "PROCESSED"), true);
  assert.equal(shouldApplyRefundStatusTransition("FAILED", "FAILED"), false);
});
