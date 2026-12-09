import assert from "node:assert/strict";
import test from "node:test";
import { renderTransactionalEmail } from "../../lib/email/templates";

test("refund admin alert contains case details and never renders banking fields", () => {
  const result = renderTransactionalEmail("REFUND_ADMIN_ALERT", {
    eventLabel: "NEEDS_ATTENTION",
    orderNumber: "GB-1001",
    customerName: "Ada Customer",
    refundAmount: 12500,
    refundReference: "GB_REFUND_12345678",
    eventDate: "2026-12-09T12:00:00.000Z",
    detailsUrl: "https://admin.example.com/admin/orders/order-1",
    accountNumber: "0123456789",
    bankName: "Example Bank",
  });
  assert.match(result.subject, /Bank details required/);
  assert.match(result.text, /GB-1001/);
  assert.match(result.text, /Ada Customer/);
  assert.match(result.text, /12,500\.00/);
  assert.match(result.text, /https:\/\/admin\.example\.com\/admin\/orders\/order-1/);
  assert.doesNotMatch(result.html + result.text, /0123456789|Example Bank/);
  assert.match(result.text, /bank details are provided/i);
});
