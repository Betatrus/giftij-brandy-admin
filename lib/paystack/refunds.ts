import { mapPaystackRefundStatus } from "@/lib/refunds/calculations";
import type { RefundStatus } from "@prisma/client";

const PAYSTACK_API = "https://api.paystack.co";

type PaystackRefundData = {
  id?: number;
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
  data?: PaystackRefundData | PaystackRefundData[];
};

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

