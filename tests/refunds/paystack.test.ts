import assert from "node:assert/strict";
import test from "node:test";
import { createPaystackRefund, fetchPaystackRefundByReference, listPaystackNigerianBanks, resolvePaystackBankAccount, retryPaystackRefundWithCustomerDetails, PaystackRefundRejectedError, verifyOriginalTransaction } from "../../lib/paystack/refunds";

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

test("bank list returns Paystack bank IDs and codes for the server form", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/bank\?/);
    assert.match(String(input), /country=nigeria/);
    assert.match(String(input), /currency=NGN/);
    return Response.json({ status: true, data: [{ id: 23, name: "Example Bank", code: "001", currency: "NGN" }] });
  };
  assert.deepEqual(await listPaystackNigerianBanks(), [{ id: "23", name: "Example Bank", code: "001", currency: "NGN" }]);
});

test("account resolution uses the selected bank code and returns only the resolved name", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async (input) => {
    assert.match(String(input), /\/bank\/resolve\?/);
    assert.match(String(input), /account_number=0123456789/);
    assert.match(String(input), /bank_code=001/);
    return Response.json({ status: true, data: { account_number: "0123456789", account_name: "TEST CUSTOMER" } });
  };
  assert.deepEqual(await resolvePaystackBankAccount("0123456789", "001"), { accountName: "TEST CUSTOMER" });
});

test("customer-details retry uses Paystack refund ID and never treats acceptance as completion", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://api.paystack.co/refund/retry_with_customer_details/78123");
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body, { refund_account_details: { currency: "NGN", account_number: "0123456789", bank_id: "23" } });
    return Response.json({ status: true, data: { id: 78123, reference: "GB_REFUND_001", status: "processing", amount: 50_000, currency: "NGN" } });
  };
  const result = await retryPaystackRefundWithCustomerDetails({ refundId: "78123", accountNumber: "0123456789", bankId: "23" });
  assert.equal(result.status, "PROCESSING");
});

test("customer-details retry rejects a non-processing API response", async () => {
  process.env.PAYSTACK_SECRET_KEY = "test-only-not-a-real-key";
  globalThis.fetch = async () => Response.json({ status: true, data: { id: 78123, reference: "GB_REFUND_001", status: "processed", amount: 50_000, currency: "NGN" } });
  await assert.rejects(retryPaystackRefundWithCustomerDetails({ refundId: "78123", accountNumber: "0123456789", bankId: "23" }), /did not confirm a processing status/);
});

test.after(() => {
  globalThis.fetch = originalFetch;
  if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
  else process.env.PAYSTACK_SECRET_KEY = originalSecret;
});
