import { mapPaystackRefundStatus } from "@/lib/refunds/calculations";
import type { RefundStatus } from "@prisma/client";

const PAYSTACK_API = "https://api.paystack.co";

type PaystackRefundData = {
  id?: number | string;
  reference?: string;
  status?: string;
  amount?: number;
  currency?: string;
  transaction?: string | number | { reference?: string; id?: number };
  transaction_reference?: string;
};

type PaystackRefundPayload = {
  status?: boolean;
  message?: string;
  data?: PaystackRefundData | PaystackRefundData[] | Record<string, unknown>;
};

export type PaystackBank = { id: string; name: string; code: string; currency: string };

export class PaystackRefundRejectedError extends Error {
  constructor(message: string) { super(message); this.name = "PaystackRefundRejectedError"; }
}

export type NormalizedPaystackRefund = {
  paystackRefundId: string | null;
  reference: string | null;
  transactionReference: string | null;
  transactionId: string | null;
  amountKobo: number | null;
  currency: string | null;
  status: RefundStatus;
};

function secretKey(): string {
  const value = process.env.PAYSTACK_SECRET_KEY;
  if (!value) throw new Error("Paystack refunds are not configured. Set PAYSTACK_SECRET_KEY in the production environment.");
  return value;
}

async function paystackRequest(path: string, init: RequestInit): Promise<{ response: Response; payload: PaystackRefundPayload | null }> {
  const response = await fetch(`${PAYSTACK_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
      ...init.headers,
    },
    cache: "no-store",
    signal: init.signal ?? AbortSignal.timeout(12_000),
  });
  const payload = (await response.json().catch(() => null)) as PaystackRefundPayload | null;
  return { response, payload };
}

export async function verifyOriginalTransaction(reference: string, expectedAmountKobo: number) {
  const { response, payload } = await paystackRequest(`/transaction/verify/${encodeURIComponent(reference)}`, { method: "GET" });
  const data = payload?.data as { id?: number; reference?: string; status?: string; amount?: number; currency?: string } | undefined;
  if (!response.ok || payload?.status !== true || data?.status !== "success" || data.reference !== reference ||
      !Number.isSafeInteger(data.id) || !Number.isSafeInteger(data.amount) || (data.amount ?? 0) < expectedAmountKobo || data.currency !== "NGN") {
    throw new Error("We could not confirm a successful Paystack payment for this order. No refund was sent.");
  }
  return { id: String(data.id), amountKobo: data.amount as number, currency: data.currency };
}

function normalize(record: PaystackRefundData): NormalizedPaystackRefund {
  const transaction = record.transaction;
  const transactionReference = typeof transaction === "object" && transaction !== null
    ? transaction.reference ?? record.transaction_reference ?? null
    : record.transaction_reference ?? (typeof transaction === "string" ? transaction : null);
  const transactionId = typeof transaction === "object" && transaction !== null && transaction.id !== undefined
    ? String(transaction.id)
    : typeof transaction === "number"
      ? String(transaction)
      : null;
  return {
    paystackRefundId: record.id === undefined ? null : String(record.id),
    reference: record.reference ?? null,
    transactionReference,
    transactionId,
    amountKobo: Number.isSafeInteger(record.amount) ? record.amount! : null,
    currency: record.currency ?? null,
    status: mapPaystackRefundStatus(record.status ?? "unknown"),
  };
}

export async function createPaystackRefund(input: { transactionReference: string; amountKobo: number; reference: string; reason: string }) {
  const { response, payload } = await paystackRequest("/refund", {
    method: "POST",
    body: JSON.stringify({
      transaction: input.transactionReference,
      amount: input.amountKobo,
      currency: "NGN",
      reference: input.reference,
      customer_note: input.reason.slice(0, 200),
      merchant_note: `Giftij Brandy order refund: ${input.reason.slice(0, 200)}`,
    }),
  });
  if (response.status === 409) return { kind: "duplicate" as const };
  if (!response.ok) {
    if (response.status >= 500) return { kind: "uncertain" as const };
    if (response.status === 408 || response.status === 429) return { kind: "uncertain" as const };
    throw new PaystackRefundRejectedError(`Paystack rejected the refund request (HTTP ${response.status}). Check the refund details and try again.`);
  }
  if (payload?.status !== true || !payload.data || Array.isArray(payload.data)) return { kind: "uncertain" as const };
  const refund = normalize(payload.data);
  if (refund.reference !== input.reference || refund.amountKobo !== input.amountKobo || refund.currency !== "NGN") {
    return { kind: "uncertain" as const };
  }
  return { kind: "created" as const, refund };
}

export async function fetchPaystackRefundByReference(reference: string): Promise<NormalizedPaystackRefund | null> {
  const params = new URLSearchParams({ reference, perPage: "10", page: "1" });
  const { response, payload } = await paystackRequest(`/refund?${params}`, { method: "GET" });
  if (!response.ok || payload?.status !== true || !Array.isArray(payload.data)) {
    throw new Error(`Paystack refund status could not be checked (HTTP ${response.status}).`);
  }
  const match = payload.data.find((item) => item.reference?.toLowerCase() === reference.toLowerCase());
  return match ? normalize(match) : null;
}

export async function listPaystackNigerianBanks(): Promise<PaystackBank[]> {
  const params = new URLSearchParams({ country: "nigeria", currency: "NGN", perPage: "100", page: "1" });
  const { response, payload } = await paystackRequest(`/bank?${params}`, { method: "GET" });
  const rows = payload?.data;
  if (!response.ok || payload?.status !== true || !Array.isArray(rows)) {
    throw new Error("Paystack bank list is temporarily unavailable. Please try again.");
  }
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const bank = row as Record<string, unknown>;
    const id = bank.id === undefined ? "" : String(bank.id);
    if (!/^\d{1,20}$/.test(id) || typeof bank.name !== "string" || typeof bank.code !== "string") return [];
    return [{ id, name: bank.name, code: bank.code, currency: typeof bank.currency === "string" ? bank.currency : "NGN" }];
  });
}

export async function resolvePaystackBankAccount(accountNumber: string, bankCode: string): Promise<{ accountName: string }> {
  const params = new URLSearchParams({ account_number: accountNumber, bank_code: bankCode });
  const { response, payload } = await paystackRequest(`/bank/resolve?${params}`, { method: "GET" });
  const data = payload?.data && !Array.isArray(payload.data) ? payload.data as Record<string, unknown> : undefined;
  if (!response.ok || payload?.status !== true || !data || typeof data.account_name !== "string" || !data.account_name.trim()) {
    throw new Error("Paystack could not resolve that account. Check the bank and account number.");
  }
  return { accountName: data.account_name.trim() };
}

export async function retryPaystackRefundWithCustomerDetails(input: { refundId: string; accountNumber: string; bankId: string }) {
  if (!/^\d{1,20}$/.test(input.refundId)) throw new Error("Paystack refund ID is invalid.");
  const { response, payload } = await paystackRequest(`/refund/retry_with_customer_details/${encodeURIComponent(input.refundId)}`, {
    method: "POST",
    body: JSON.stringify({ refund_account_details: { currency: "NGN", account_number: input.accountNumber, bank_id: input.bankId } }),
  });
  if (!response.ok || payload?.status !== true || !payload.data || Array.isArray(payload.data) || typeof payload.data !== "object") {
    throw new PaystackRefundRejectedError(`Paystack could not retry the refund (HTTP ${response.status}). Check the account details or reconcile the refund.`);
  }
  const data = payload.data as PaystackRefundData;
  const normalized = normalize(data);
  if (normalized.paystackRefundId !== input.refundId || normalized.status !== "PROCESSING") {
    throw new Error("Paystack accepted the request but did not confirm a processing status. Reconcile this refund before retrying.");
  }
  return normalized;
}

