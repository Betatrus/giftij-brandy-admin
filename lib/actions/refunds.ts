"use server";

import { randomBytes, randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import type { Prisma, RefundStatus } from "@prisma/client";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { getRemainingRefundableKobo, validateRefundAmount } from "@/lib/refunds/calculations";
import { createPaystackRefund, fetchPaystackRefundByReference, PaystackRefundRejectedError, verifyOriginalTransaction } from "@/lib/paystack/refunds";

const REFUNDABLE_STATUSES: RefundStatus[] = [
  "PENDING_APPROVAL", "APPROVED", "PROCESSING", "REQUIRES_RECONCILIATION", "NEEDS_ATTENTION", "PROCESSED",
];

function hasActiveCancellationConflict(order: { status: string; cancellationReviewStatus: string }) {
  return order.cancellationReviewStatus === "REQUESTED" ||
    (order.cancellationReviewStatus === "APPROVED" && order.status !== "CANCELLED");
}

async function requireRefundPermission(permission: "refunds:request" | "refunds:approve") {
  const session = await auth();
  if (!session?.user?.id) throw new Error("Please sign in again to continue.");
  if (!hasPermission(session.user.role, permission)) throw new Error("You do not have permission to manage refunds.");
  return session.user;
}

function parseNairaAmount(value: string): number {
  const normalized = value.trim().replaceAll(",", "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) throw new Error("Enter a valid amount in naira.");
  const [naira, kobo = ""] = normalized.split(".");
  const amount = Number(naira) * 100 + Number(kobo.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount)) throw new Error("The amount is too large.");
  return amount;
}

function refundReference() {
  return `GB_REFUND_${Date.now()}_${randomBytes(5).toString("hex")}`;
}

async function writeAudit(tx: Prisma.TransactionClient, input: { actorId?: string; systemSource?: string; action: string; refundId: string; orderId: string; reference: string; amountKobo: number; status: string; reason?: string }) {
  await tx.activityLog.create({
    data: {
      userId: input.actorId ?? null,
      systemSource: input.systemSource ?? null,
      action: input.action,
      resource: `Refund:${input.refundId}`,
      metadata: {
        orderId: input.orderId,
        refundId: input.refundId,
        reference: input.reference,
        amountKobo: input.amountKobo,
        status: input.status,
        ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
      },
    },
  });
}

export async function requestRefund(input: {
  orderId: string;
  type: "FULL" | "PARTIAL";
  amountNaira: string;
  reason: string;
  requestKey: string;
}) {
  const user = await requireRefundPermission("refunds:request");
  const reason = input.reason.trim();
  if (reason.length < 5 || reason.length > 500) throw new Error("Please enter a refund reason between 5 and 500 characters.");
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(input.requestKey)) throw new Error("Refresh the refund form and try again.");

  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: { id: true, subtotal: true, paymentReference: true, status: true, cancellationReviewStatus: true },
  });
  if (!order || !order.paymentReference || order.status === "REFUNDED") {
    throw new Error("This order is not eligible for a payment refund.");
  }
  if (hasActiveCancellationConflict(order)) {
    throw new Error("Resolve the cancellation review before requesting a refund.");
  }

  const orderAmountKobo = Math.round(Number(order.subtotal) * 100);
  const verified = await verifyOriginalTransaction(order.paymentReference, orderAmountKobo);
  const requestedAmountKobo = input.type === "FULL" ? undefined : parseNairaAmount(input.amountNaira);

  const refund = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${input.orderId} FOR UPDATE`;
    const duplicate = await tx.refund.findUnique({ where: { requestKey: input.requestKey } });
    if (duplicate) return duplicate;
    const current = await tx.order.findUniqueOrThrow({ where: { id: input.orderId }, select: { subtotal: true, paymentReference: true, status: true, cancellationReviewStatus: true } });
    if (current.paymentReference !== order.paymentReference || current.status === "REFUNDED" || hasActiveCancellationConflict(current)) {
      throw new Error("The order changed while the refund was being requested. Refresh and review it again.");
    }
    const latestOrderAmountKobo = Math.round(Number(current.subtotal) * 100);
    if (latestOrderAmountKobo !== orderAmountKobo || verified.amountKobo < latestOrderAmountKobo) {
      throw new Error("The order amount changed or could not be verified. No refund was requested.");
    }
    const existing = await tx.refund.findMany({
      where: { orderId: input.orderId, status: { in: REFUNDABLE_STATUSES } },
      select: { amountKobo: true, status: true },
    });
    const completedExternal = await tx.customerReturn.aggregate({
      where: { orderId: input.orderId, refundStatus: "COMPLETED", refundAmount: { not: null } },
      _sum: { refundAmount: true },
    });
    const externalRefundKobo = Math.round(Number(completedExternal._sum.refundAmount ?? 0) * 100);
    const remaining = Math.max(0, getRemainingRefundableKobo(latestOrderAmountKobo, existing) - externalRefundKobo);
    const amountKobo = requestedAmountKobo ?? remaining;
    validateRefundAmount(amountKobo, remaining);
    const created = await tx.refund.create({
      data: {
        orderId: input.orderId,
        transactionReference: order.paymentReference!,
        verifiedTransactionId: verified.id,
        requestKey: input.requestKey,
        reference: refundReference(),
        amountKobo,
        orderAmountKobo: latestOrderAmountKobo,
        verifiedTransactionAmountKobo: verified.amountKobo,
        reason,
        type: amountKobo === remaining ? "FULL" : "PARTIAL",
        initiatedById: user.id,
      },
    });
    await writeAudit(tx, {
      actorId: user.id, action: "REFUND_REQUESTED", refundId: created.id, orderId: input.orderId,
      reference: created.reference, amountKobo, status: created.status, reason,
    });
    return created;
  });

  revalidatePath(`/admin/orders/${input.orderId}`);
  return { id: refund.id };
}

export async function rejectRefund(refundId: string, reason: string) {
  const user = await requireRefundPermission("refunds:approve");
  const cleanReason = reason.trim();
  if (cleanReason.length < 5 || cleanReason.length > 500) throw new Error("Enter a rejection reason between 5 and 500 characters.");
  const refund = await prisma.refund.findUnique({ where: { id: refundId } });
  if (!refund || refund.status !== "PENDING_APPROVAL") throw new Error("This refund is no longer awaiting approval.");
  const updated = await prisma.refund.updateMany({ where: { id: refundId, status: "PENDING_APPROVAL" }, data: { status: "REJECTED", approvedById: user.id, approvedAt: new Date(), failureReason: cleanReason } });
  if (updated.count !== 1) throw new Error("This refund was already reviewed. Refresh the order.");
  await prisma.$transaction(async (tx) => writeAudit(tx, { actorId: user.id, action: "REFUND_REJECTED", refundId: refund.id, orderId: refund.orderId, reference: refund.reference, amountKobo: refund.amountKobo, status: "REJECTED", reason: cleanReason }));
  revalidatePath(`/admin/orders/${refund.orderId}`);
}

async function applyProviderResult(refundId: string, result: {
  status: RefundStatus; paystackRefundId?: string | null; responseMetadata?: Record<string, unknown>;
  failureReason?: string | null; lastReconciledAt?: Date;
}, actorId?: string, systemSource?: string) {
  await prisma.$transaction(async (tx) => {
    const current = await tx.refund.findUnique({ where: { id: refundId } });
    if (!current) throw new Error("Refund record not found.");
    if (current.status === "PROCESSED" && result.status !== "PROCESSED") return;
    if (["FAILED", "REJECTED"].includes(current.status) && result.status !== "PROCESSED") return;
    const updated = await tx.refund.update({
      where: { id: refundId },
      data: {
        status: result.status,
        paystackRefundId: result.paystackRefundId ?? undefined,
        responseMetadata: (result.responseMetadata ?? undefined) as Prisma.InputJsonValue | undefined,
        failureReason: result.failureReason === undefined ? undefined : result.failureReason,
        lastReconciledAt: result.lastReconciledAt ?? new Date(),
        completedAt: result.status === "PROCESSED" ? (current.completedAt ?? new Date()) : null,
      },
    });
    const action = result.status === "PROCESSED" ? "REFUND_COMPLETED" : result.status === "FAILED" ? "REFUND_FAILED" : "REFUND_STATUS_CHANGED";
    await writeAudit(tx, { actorId, systemSource, action, refundId, orderId: updated.orderId, reference: updated.reference, amountKobo: updated.amountKobo, status: updated.status, reason: result.failureReason ?? undefined });
    if (result.status === "PROCESSED") {
      const completed = await tx.refund.aggregate({ where: { orderId: updated.orderId, status: "PROCESSED" }, _sum: { amountKobo: true } });
      const completedExternal = await tx.customerReturn.aggregate({ where: { orderId: updated.orderId, refundStatus: "COMPLETED", refundAmount: { not: null } }, _sum: { refundAmount: true } });
      const externalRefundKobo = Math.round(Number(completedExternal._sum.refundAmount ?? 0) * 100);
      if ((completed._sum.amountKobo ?? 0) + externalRefundKobo >= updated.orderAmountKobo) {
        const orderChanged = await tx.order.updateMany({ where: { id: updated.orderId, status: { notIn: ["CANCELLED", "RETURNED", "REFUNDED"] } }, data: { status: "REFUNDED" } });
        if (orderChanged.count === 1) await tx.orderEvent.create({ data: { orderId: updated.orderId, label: "Full refund processed by Paystack" } });
      }
    }
  });
}

function matchesProviderRefund(provider: Awaited<ReturnType<typeof fetchPaystackRefundByReference>>, refund: { reference: string; transactionReference: string; verifiedTransactionId: string; amountKobo: number }) {
  return !!provider && provider.reference?.toLowerCase() === refund.reference.toLowerCase() &&
    (provider.transactionReference === refund.transactionReference || provider.transactionId === refund.verifiedTransactionId) &&
    provider.amountKobo === refund.amountKobo && provider.currency === "NGN";
}

export async function approveRefund(refundId: string) {
  const user = await requireRefundPermission("refunds:approve");
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: {
      order: {
        select: { id: true, paymentReference: true, subtotal: true, status: true, cancellationReviewStatus: true },
      },
    },
  });
  if (!refund || refund.status !== "PENDING_APPROVAL") throw new Error("This refund is no longer awaiting approval.");
  if (refund.initiatedById === user.id) throw new Error("A Super Admin cannot approve a refund they requested. Ask another Super Admin to review it.");
  if (!refund.order.paymentReference || refund.order.paymentReference !== refund.transactionReference) throw new Error("The original payment reference no longer matches this order.");
  if (refund.order.status === "REFUNDED" || hasActiveCancellationConflict(refund.order)) {
    throw new Error("This order has a cancellation or refund conflict. Resolve it before approving.");
  }
  const verified = await verifyOriginalTransaction(refund.transactionReference, refund.orderAmountKobo);
  if (verified.id !== refund.verifiedTransactionId || verified.amountKobo !== refund.verifiedTransactionAmountKobo || Math.round(Number(refund.order.subtotal) * 100) !== refund.orderAmountKobo) {
    throw new Error("The verified payment or order amount has changed. No refund was submitted.");
  }

  const locked = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${refund.orderId} FOR UPDATE`;
    const current = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    if (current.status !== "PENDING_APPROVAL") throw new Error("This refund was already reviewed. Refresh the order.");
    if (current.initiatedById === user.id) throw new Error("You cannot approve a refund you requested.");
    const existing = await tx.refund.findMany({ where: { orderId: refund.orderId, status: { in: REFUNDABLE_STATUSES } }, select: { amountKobo: true, status: true } });
    const reserved = existing.reduce((sum, item) => sum + item.amountKobo, 0);
    const completedExternal = await tx.customerReturn.aggregate({ where: { orderId: refund.orderId, refundStatus: "COMPLETED", refundAmount: { not: null } }, _sum: { refundAmount: true } });
    const externalRefundKobo = Math.round(Number(completedExternal._sum.refundAmount ?? 0) * 100);
    if (reserved + externalRefundKobo > refund.orderAmountKobo) throw new Error("Refund balance is over-reserved. Reconcile this order before approval.");
    const changed = await tx.refund.updateMany({ where: { id: refundId, status: "PENDING_APPROVAL" }, data: { status: "PROCESSING", approvedById: user.id, approvedAt: new Date(), submittedAt: new Date() } });
    if (changed.count !== 1) throw new Error("This refund was already reviewed.");
    await writeAudit(tx, { actorId: user.id, action: "REFUND_APPROVED_AND_SUBMITTED", refundId, orderId: refund.orderId, reference: current.reference, amountKobo: current.amountKobo, status: "PROCESSING" });
    return current;
  });

  let resultingStatus: RefundStatus = "PROCESSING";
  try {
    const result = await createPaystackRefund({ transactionReference: locked.transactionReference, amountKobo: locked.amountKobo, reference: locked.reference, reason: locked.reason });
    if (result.kind === "duplicate") {
      const existing = await fetchPaystackRefundByReference(locked.reference);
      if (!matchesProviderRefund(existing, locked)) {
        await applyProviderResult(locked.id, { status: "REQUIRES_RECONCILIATION", failureReason: "Paystack reports this reference already exists, but its transaction or amount did not match the local record." }, user.id);
        throw new Error("Paystack found an existing refund with this reference that could not be safely matched. It needs Super Admin reconciliation.");
      }
      resultingStatus = existing!.status;
      await applyProviderResult(locked.id, { status: existing!.status, paystackRefundId: existing!.paystackRefundId, responseMetadata: { providerStatus: existing!.status }, lastReconciledAt: new Date() }, user.id);
    } else if (result.kind === "uncertain") {
      resultingStatus = "REQUIRES_RECONCILIATION";
      await applyProviderResult(locked.id, { status: "REQUIRES_RECONCILIATION", failureReason: "Paystack accepted or may have received the request, but its response could not be verified." }, user.id);
    } else {
      resultingStatus = result.refund.status;
      await applyProviderResult(locked.id, { status: result.refund.status, paystackRefundId: result.refund.paystackRefundId, responseMetadata: { providerStatus: result.refund.status }, failureReason: result.refund.status === "FAILED" ? "Paystack marked this refund as failed." : null }, user.id);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Paystack found an existing refund")) throw error;
    if (error instanceof PaystackRefundRejectedError) {
      await applyProviderResult(locked.id, { status: "FAILED", failureReason: error.message }, user.id);
      throw error;
    }
    let recovered = false;
    try {
      const existing = await fetchPaystackRefundByReference(locked.reference);
      if (existing && matchesProviderRefund(existing, locked)) {
        resultingStatus = existing.status;
        await applyProviderResult(locked.id, { status: existing.status, paystackRefundId: existing.paystackRefundId, responseMetadata: { providerStatus: existing.status }, lastReconciledAt: new Date() }, user.id);
        recovered = true;
      }
    } catch {
      // Preserve the existing reference and wait for an explicit reconciliation.
    }
    if (!recovered) {
      resultingStatus = "REQUIRES_RECONCILIATION";
      await applyProviderResult(locked.id, { status: "REQUIRES_RECONCILIATION", failureReason: "Paystack's response was uncertain. Check its status before retrying." }, user.id);
    }
  }
  revalidatePath(`/admin/orders/${refund.orderId}`);
  return { status: resultingStatus };
}

export async function reconcileRefund(refundId: string) {
  const user = await requireRefundPermission("refunds:approve");
  const refund = await prisma.refund.findUnique({ where: { id: refundId } });
  if (!refund || !["PROCESSING", "REQUIRES_RECONCILIATION", "NEEDS_ATTENTION"].includes(refund.status)) {
    throw new Error("Only submitted refunds can be reconciled.");
  }
  const provider = await fetchPaystackRefundByReference(refund.reference);
  if (!matchesProviderRefund(provider, refund)) {
    await applyProviderResult(refund.id, { status: "REQUIRES_RECONCILIATION", failureReason: "No matching Paystack refund was found. The system did not submit another refund." }, user.id);
    revalidatePath(`/admin/orders/${refund.orderId}`);
    return { status: "REQUIRES_RECONCILIATION" as const, found: false };
  }
  await applyProviderResult(refund.id, { status: provider!.status, paystackRefundId: provider!.paystackRefundId, responseMetadata: { providerStatus: provider!.status }, failureReason: provider!.status === "FAILED" ? "Paystack marked this refund as failed." : null, lastReconciledAt: new Date() }, user.id);
  revalidatePath(`/admin/orders/${refund.orderId}`);
  return { status: provider!.status, found: true };
}

export async function retryUnconfirmedRefund(refundId: string) {
  const user = await requireRefundPermission("refunds:approve");
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: { order: { select: { subtotal: true, paymentReference: true, status: true, cancellationReviewStatus: true } } },
  });
  if (!refund || !["REQUIRES_RECONCILIATION", "PROCESSING"].includes(refund.status)) throw new Error("Only an unconfirmed refund can be safely retried.");
  if (refund.order.paymentReference !== refund.transactionReference || refund.order.status === "REFUNDED" || hasActiveCancellationConflict(refund.order) || Math.round(Number(refund.order.subtotal) * 100) !== refund.orderAmountKobo) {
    throw new Error("The original payment or order no longer matches. No retry was sent.");
  }
  const existing = await fetchPaystackRefundByReference(refund.reference);
  if (existing) {
    if (!matchesProviderRefund(existing, refund)) throw new Error("Paystack has a refund under this reference, but its details do not match. No retry was sent.");
    await applyProviderResult(refund.id, { status: existing.status, paystackRefundId: existing.paystackRefundId, responseMetadata: { providerStatus: existing.status }, failureReason: existing.status === "FAILED" ? "Paystack marked this refund as failed." : null, lastReconciledAt: new Date() }, user.id);
    revalidatePath(`/admin/orders/${refund.orderId}`);
    return { status: existing.status, sent: false };
  }

  const verified = await verifyOriginalTransaction(refund.transactionReference, refund.orderAmountKobo);
  if (verified.id !== refund.verifiedTransactionId || verified.amountKobo !== refund.verifiedTransactionAmountKobo) throw new Error("The verified payment has changed. No retry was sent.");
  try {
    const result = await createPaystackRefund({ transactionReference: refund.transactionReference, amountKobo: refund.amountKobo, reference: refund.reference, reason: refund.reason });
    if (result.kind === "duplicate") {
      const duplicate = await fetchPaystackRefundByReference(refund.reference);
      if (!matchesProviderRefund(duplicate, refund)) throw new Error("Paystack already used this reference, but the refund could not be safely matched.");
      await applyProviderResult(refund.id, { status: duplicate!.status, paystackRefundId: duplicate!.paystackRefundId, responseMetadata: { providerStatus: duplicate!.status }, lastReconciledAt: new Date() }, user.id);
      revalidatePath(`/admin/orders/${refund.orderId}`);
      return { status: duplicate!.status, sent: false };
    }
    if (result.kind === "uncertain") {
      await applyProviderResult(refund.id, { status: "REQUIRES_RECONCILIATION", failureReason: "The retry response was uncertain. Reconcile this same refund reference before any further action." }, user.id);
      revalidatePath(`/admin/orders/${refund.orderId}`);
      return { status: "REQUIRES_RECONCILIATION" as const, sent: true };
    }
    await applyProviderResult(refund.id, { status: result.refund.status, paystackRefundId: result.refund.paystackRefundId, responseMetadata: { providerStatus: result.refund.status }, failureReason: result.refund.status === "FAILED" ? "Paystack marked this refund as failed." : null }, user.id);
    revalidatePath(`/admin/orders/${refund.orderId}`);
    return { status: result.refund.status, sent: true };
  } catch (error) {
    if (error instanceof PaystackRefundRejectedError) {
      await applyProviderResult(refund.id, { status: "FAILED", failureReason: error.message }, user.id);
      throw error;
    }
    await applyProviderResult(refund.id, { status: "REQUIRES_RECONCILIATION", failureReason: "The retry response was uncertain. Reconcile this same refund reference before any further action." }, user.id);
    revalidatePath(`/admin/orders/${refund.orderId}`);
    throw new Error("The retry response is uncertain. Check the existing refund reference before taking another action.");
  }
}

export async function processRefundWebhook(input: { event: string; data: { refund_reference?: string | null; transaction_reference?: string; amount?: string | number; currency?: string; status?: string; id?: string | number } }) {
  const statusFromEvent: Record<string, RefundStatus> = {
    "refund.pending": "PROCESSING",
    "refund.processing": "PROCESSING",
    "refund.needs-attention": "NEEDS_ATTENTION",
    "refund.failed": "FAILED",
    "refund.processed": "PROCESSED",
  };
  const status = statusFromEvent[input.event];
  if (!status) return;
  const amountKobo = Number(input.data.amount);
  let refund = input.data.refund_reference
    ? await prisma.refund.findFirst({ where: { reference: { equals: input.data.refund_reference, mode: "insensitive" } } })
    : null;
  if (!refund && input.data.transaction_reference && Number.isSafeInteger(amountKobo)) {
    const candidates = await prisma.refund.findMany({
      where: { transactionReference: input.data.transaction_reference, amountKobo, status: { in: ["PROCESSING", "REQUIRES_RECONCILIATION", "NEEDS_ATTENTION"] } },
      take: 11,
    });
    if (candidates.length > 0 && candidates.length <= 10) {
      const matched = (await Promise.all(candidates.map(async (candidate) => {
        const provider = await fetchPaystackRefundByReference(candidate.reference).catch(() => null);
        return matchesProviderRefund(provider, candidate) && provider?.status === status ? candidate : null;
      }))).filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
      if (matched.length === 1) refund = matched[0];
    }
  }
  if (!refund || refund.transactionReference !== input.data.transaction_reference || refund.amountKobo !== amountKobo || input.data.currency !== "NGN") return;
  await applyProviderResult(refund.id, {
    status,
    paystackRefundId: input.data.id ? String(input.data.id) : undefined,
    responseMetadata: { providerEvent: input.event, providerStatus: input.data.status ?? status.toLowerCase() },
    failureReason: status === "FAILED" ? "Paystack marked this refund as failed." : status === "NEEDS_ATTENTION" ? "Paystack needs additional customer bank details to continue." : null,
  }, undefined, "paystack_webhook");
}
