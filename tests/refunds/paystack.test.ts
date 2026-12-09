import assert from "node:assert/strict";
import test from "node:test";
import { createPaystackRefund, fetchPaystackRefundByReference, PaystackRefundRejectedError, verifyOriginalTransaction } from "../../lib/paystack/refunds";

const originalFetch = globalThis.fetch;
const originalSecret = process.env.PAYSTACK_SECRET_KEY;

test("refund request sends an explicit amount and maps pending as not completed", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.amount, 3_250_000);
    assert.equal(body.transaction, "tx-reference");
    assert.equal(body.reference, "GB_REFUND_test_001");
    return Response.json({ status: true, data: { id: 99, reference: body.reference, status: "pending", amount: body.amount, currency: "NGN", transaction: { reference: body.transaction } } });
  };
  const result = await createPaystackRefund({ transactionReference: "tx-reference", amountKobo: 3_250_000, reference: "GB_REFUND_test_001", reason: "Customer request" });
  assert.equal(result.kind, "created");
  if (result.kind === "created") {
    assert.equal(result.refund.status, "PROCESSING");
    assert.equal(result.refund.amountKobo, 3_250_000);
  }
});

test("duplicate Paystack references are surfaced for reconciliation, not resubmitted", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async () => new Response(JSON.stringify({ status: false, message: "duplicate" }), { status: 409 });
  const result = await createPaystackRefund({ transactionReference: "tx-reference", amountKobo: 1, reference: "GB_REFUND_test_002", reason: "Reason" });
  assert.deepEqual(result, { kind: "duplicate" });
});

test("a by-reference lookup uses the existing refund endpoint and returns normalized data", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/refund\?reference=GB_REFUND_test_003/);
    return Response.json({ status: true, data: [{ id: 100, reference: "GB_REFUND_test_003", transaction: 50203, amount: 500, currency: "NGN", status: "processed" }] });
  };
  const result = await fetchPaystackRefundByReference("GB_REFUND_test_003");
  assert.equal(result?.transactionReference, null);
  assert.equal(result?.transactionId, "50203");
  assert.equal(result?.status, "PROCESSED");
});

test("payment verification accepts a higher actual charge but requires the saved transaction ID", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async () => Response.json({ status: true, data: { id: 50203, reference: "tx-reference", status: "success", amount: 3_400_000, currency: "NGN" } });
  const verified = await verifyOriginalTransaction("tx-reference", 3_250_000);
  assert.deepEqual(verified, { id: "50203", amountKobo: 3_400_000, currency: "NGN" });
});

test("an explicit Paystack rejection is distinct from an uncertain network outcome", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async () => new Response(JSON.stringify({ status: false }), { status: 401 });
  await assert.rejects(
    createPaystackRefund({ transactionReference: "tx-reference", amountKobo: 500, reference: "GB_REFUND_test_004", reason: "Reason" }),
    PaystackRefundRejectedError,
  );
});

test.after(() => {
  globalThis.fetch = originalFetch;
  if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
  else process.env.PAYSTACK_SECRET_KEY = originalSecret;
});
