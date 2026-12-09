"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { approveRefund, getRefundBanks, reconcileRefund, rejectRefund, requestRefund, resolveRefundBankAccount, retryRefundWithCustomerDetails, retryUnconfirmedRefund } from "@/lib/actions/refunds";

type RefundStatus = "PENDING_APPROVAL" | "APPROVED" | "PROCESSING" | "PROCESSED" | "FAILED" | "REQUIRES_RECONCILIATION" | "NEEDS_ATTENTION" | "REJECTED";
type RefundItem = {
  id: string;
  paystackRefundId: string | null;
  reference: string;
  amountKobo: number;
  type: "FULL" | "PARTIAL";
  status: RefundStatus;
  reason: string;
  failureReason: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
  initiatedBy: { id: string; name: string };
  approvedBy: { id: string; name: string } | null;
};

const ACTIVE_STATUSES: RefundStatus[] = ["PENDING_APPROVAL", "APPROVED", "PROCESSING", "REQUIRES_RECONCILIATION", "NEEDS_ATTENTION"];
const STATUS_LABEL: Record<RefundStatus, string> = {
  PENDING_APPROVAL: "Awaiting approval",
  APPROVED: "Approved",
  PROCESSING: "Processing with Paystack",
  PROCESSED: "Refund processed",
  FAILED: "Failed",
  REQUIRES_RECONCILIATION: "Needs reconciliation",
  NEEDS_ATTENTION: "Needs Attention – Bank Details Required",
  REJECTED: "Request rejected",
};
const STATUS_STYLE: Record<RefundStatus, string> = {
  PENDING_APPROVAL: "bg-amber-100 text-amber-800",
  APPROVED: "bg-blue-100 text-blue-800",
  PROCESSING: "bg-blue-100 text-blue-800",
  PROCESSED: "bg-green-100 text-green-800",
  FAILED: "bg-red-100 text-red-800",
  REQUIRES_RECONCILIATION: "bg-orange-100 text-orange-900",
  NEEDS_ATTENTION: "bg-orange-100 text-orange-900",
  REJECTED: "bg-gray-100 text-gray-700",
};

function naira(kobo: number) {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function RefundManagementPanel({
  orderId,
  orderAmountKobo,
  paymentReference,
  refunds,
  completedReturnAmounts,
  currentUserId,
  canRequest,
  canApprove,
}: {
  orderId: string;
  orderAmountKobo: number;
  paymentReference: string | null;
  refunds: RefundItem[];
  completedReturnAmounts: number[];
  currentUserId: string;
  canRequest: boolean;
  canApprove: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<"FULL" | "PARTIAL">("FULL");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [requestKey, setRequestKey] = useState("");
  const [showConfirm, setShowConfirm] = useState(false);
  const [confirmApproval, setConfirmApproval] = useState<RefundItem | null>(null);
  const [confirmRetry, setConfirmRetry] = useState<RefundItem | null>(null);
  const [bankDetailsRefund, setBankDetailsRefund] = useState<RefundItem | null>(null);
  const [banks, setBanks] = useState<Array<{ id: string; name: string }>>([]);
  const [bankId, setBankId] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [resolvedAccountName, setResolvedAccountName] = useState("");
  const [bankBusy, setBankBusy] = useState(false);
  const [bankConfirmed, setBankConfirmed] = useState(false);
  const [rejecting, setRejecting] = useState<RefundItem | null>(null);
  const [rejectionReason, setRejectionReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [requestBusy, setRequestBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [paystackSuccess, setPaystackSuccess] = useState<RefundItem | null>(null);

  async function openBankDetails(refund: RefundItem) {
    setError(null); setMessage(null); setBankDetailsRefund(refund); setBanks([]);
    setBankId(""); setAccountNumber(""); setResolvedAccountName(""); setBankConfirmed(false); setBankBusy(true);
    try { setBanks(await getRefundBanks()); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load the Paystack bank list."); }
    finally { setBankBusy(false); }
  }

  async function resolveBankAccount() {
    if (!bankDetailsRefund || !bankId || accountNumber.length !== 10) return;
    setBankBusy(true); setError(null); setResolvedAccountName(""); setBankConfirmed(false);
    try {
      const result = await resolveRefundBankAccount({ refundId: bankDetailsRefund.id, bankId, accountNumber });
      setResolvedAccountName(result.accountName);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not resolve that bank account."); }
    finally { setBankBusy(false); }
  }

  async function submitBankDetailsRetry() {
    if (!bankDetailsRefund || !resolvedAccountName || !bankConfirmed) return;
    setBankBusy(true); setError(null);
    try {
      await retryRefundWithCustomerDetails({ refundId: bankDetailsRefund.id, bankId, accountNumber, resolvedAccountName, confirmed: bankConfirmed });
      setBankDetailsRefund(null); setAccountNumber(""); setResolvedAccountName(""); setBankId(""); setBankConfirmed(false);
      setMessage("Paystack accepted the retry and is processing the refund. Revenue and stock will change only after refund.processed.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not retry the refund with these details."); }
    finally { setBankBusy(false); router.refresh(); }
  }

  const summary = useMemo(() => {
    const processedByPaystack = refunds.filter((refund) => refund.status === "PROCESSED").reduce((sum, refund) => sum + refund.amountKobo, 0);
    const externalRefundKobo = completedReturnAmounts.reduce((sum, amountNaira) => sum + Math.round(amountNaira * 100), 0);
    const pending = refunds.filter((refund) => ACTIVE_STATUSES.includes(refund.status)).reduce((sum, refund) => sum + refund.amountKobo, 0);
    const refunded = processedByPaystack + externalRefundKobo;
    return { refunded, pending, remaining: Math.max(0, orderAmountKobo - refunded - pending) };
  }, [completedReturnAmounts, orderAmountKobo, refunds]);

  const hasReconciliationBlock = refunds.some((refund) => refund.status === "REQUIRES_RECONCILIATION" || refund.status === "NEEDS_ATTENTION");
  const partialKobo = useMemo(() => {
    const value = Number(amount.trim().replaceAll(",", ""));
    return Number.isFinite(value) ? Math.round(value * 100) : 0;
  }, [amount]);
  const requestedKobo = mode === "FULL" ? summary.remaining : partialKobo;
  const formValid = !!paymentReference && !hasReconciliationBlock && summary.remaining > 0 &&
    (mode === "FULL" || (partialKobo > 0 && partialKobo <= summary.remaining)) && reason.trim().length >= 5 && reason.trim().length <= 500;

  function openRequest() {
    setError(null);
    setMessage(null);
    setRequestKey(crypto.randomUUID().replaceAll("-", ""));
    setMode("FULL");
    setAmount("");
    setReason("");
  }

  function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!formValid) {
      setError("Check the payment reference, remaining balance, amount, and reason before continuing.");
      return;
    }
    setShowConfirm(true);
  }

  async function sendRequest() {
    setRequestBusy(true);
    setError(null);
    try {
      const result = await requestRefund({ orderId, type: mode, amountNaira: amount, reason, requestKey });
      setShowConfirm(false);
      setRequestKey("");
      setMessage(result.status === "PROCESSING"
        ? "Refund successfully submitted to Paystack and is processing. Inventory and revenue will update only after Paystack confirms refund.processed."
        : result.status === "REQUIRES_RECONCILIATION"
          ? "The refund was created, but Paystack's response needs reconciliation. Check the refund status before retrying."
          : `Refund submitted. Current Paystack status: ${result.status}.`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not submit the refund request.");
      router.refresh();
    } finally {
      setRequestBusy(false);
    }
  }

  async function sendApproval() {
    if (!confirmApproval) return;
    setBusyId(confirmApproval.id);
    setError(null);
    try {
      const result = await approveRefund(confirmApproval.id);
      if (result.status === "PROCESSING") {
        setPaystackSuccess(confirmApproval);
      } else {
        setMessage(result.status === "REQUIRES_RECONCILIATION"
          ? "Paystack’s response could not be confirmed. Check the existing refund reference before any retry."
          : `Paystack reports this refund as ${STATUS_LABEL[result.status]}.`);
      }
      setConfirmApproval(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not submit the refund to Paystack.");
    } finally {
      setBusyId(null);
      router.refresh();
    }
  }

  async function sendRejection() {
    if (!rejecting) return;
    setBusyId(rejecting.id);
    setError(null);
    try {
      await rejectRefund(rejecting.id, rejectionReason);
      setMessage("Refund request rejected.");
      setRejecting(null);
      setRejectionReason("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reject the refund request.");
    } finally {
      setBusyId(null);
      router.refresh();
    }
  }

  async function reconcile(item: RefundItem) {
    setBusyId(item.id);
    setError(null);
    try {
      const result = await reconcileRefund(item.id);
      setMessage(result.found
        ? `Paystack status checked: ${STATUS_LABEL[result.status] ?? result.status}.`
        : "No matching Paystack refund was found yet. The same reference is saved for safe reconciliation.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reconcile the refund.");
    } finally {
      setBusyId(null);
      router.refresh();
    }
  }

  async function retrySameReference() {
    if (!confirmRetry) return;
    setBusyId(confirmRetry.id);
    setError(null);
    try {
      const result = await retryUnconfirmedRefund(confirmRetry.id);
      setMessage(result.sent
        ? "The same refund reference was safely retried after checking Paystack. Watch its status below."
        : `Paystack already has this refund. Status: ${STATUS_LABEL[result.status] ?? result.status}.`);
      setConfirmRetry(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not safely retry this refund.");
    } finally {
      setBusyId(null);
      router.refresh();
    }
  }

  if (paystackSuccess) {
    return (
      <section className="rounded-2xl bg-white p-6 shadow-soft md:p-10" aria-labelledby="paystack-refund-success">
        <div className="mx-auto max-w-xl text-center">
          <div className="mx-auto grid h-16 w-16 place-items-center rounded-full bg-green-100 text-3xl text-green-700" aria-hidden="true">✓</div>
          <p className="mt-5 text-xs font-semibold uppercase tracking-[0.16em] text-green-700">Paystack submission accepted</p>
          <h2 id="paystack-refund-success" className="mt-2 font-display text-2xl text-ink">Refund successfully submitted to Paystack</h2>
          <p className="mt-3 text-sm leading-6 text-ink/65">Paystack has accepted the refund request and is processing it. This does not mean the money has reached the customer yet. Inventory and recognised revenue will update only after Paystack confirms <span className="font-semibold">refund.processed</span>.</p>
          <div className="mt-6 rounded-xl bg-cream/45 p-4 text-left text-sm">
            <p className="flex justify-between gap-4"><span className="text-ink/55">Refund amount</span><strong>{naira(paystackSuccess.amountKobo)}</strong></p>
            <p className="mt-3 break-all"><span className="text-ink/55">Giftij Brandy refund reference</span><br /><span className="font-mono text-xs">{paystackSuccess.reference}</span></p>
            <p className="mt-3 break-all"><span className="text-ink/55">Original Paystack transaction reference</span><br /><span className="font-mono text-xs">{paymentReference ?? "Unavailable"}</span></p>
            <p className="mt-3"><span className="text-ink/55">Current status</span><br /><strong>Processing with Paystack</strong></p>
          </div>
          <button type="button" onClick={() => { setPaystackSuccess(null); router.refresh(); }} className="mt-6 rounded-xl bg-gold px-5 py-3 text-sm font-semibold text-white">Return to order and refund history</button>
        </div>
      </section>
    );
  }

  return (
    <section className="rounded-2xl bg-white p-5 shadow-soft md:p-6" aria-labelledby="refund-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="refund-heading" className="font-display text-lg text-ink">Refunds</h2>
          <p className="mt-1 max-w-xl text-sm text-ink/55">Refunds are submitted against this order’s original Paystack transaction. The refund request records the returned, inspected products; stock is restored only after Paystack confirms the refund is processed.</p>
        </div>
        {canRequest && (
          <button type="button" onClick={openRequest} disabled={!paymentReference || summary.remaining <= 0 || hasReconciliationBlock}
            className="rounded-xl bg-gold px-4 py-2 text-sm font-medium text-white transition hover:bg-gold/90 disabled:cursor-not-allowed disabled:opacity-50">
            Request refund
          </button>
        )}
      </div>

      {!paymentReference && <p className="mt-4 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">This order has no Paystack payment reference, so it cannot be refunded here.</p>}
      {hasReconciliationBlock && <p className="mt-4 rounded-xl bg-orange-50 px-4 py-3 text-sm text-orange-900">A refund needs reconciliation before a new request can be made. This prevents sending the same refund twice.</p>}
      {error && <p className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">{error}</p>}
      {message && <p className="mt-4 rounded-xl bg-green-50 px-4 py-3 text-sm text-green-800" role="status">{message}</p>}

      <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Summary label="Order amount" value={naira(orderAmountKobo)} />
        <Summary label="Refunded" value={naira(summary.refunded)} tone="green" />
        <Summary label="In progress" value={naira(summary.pending)} tone="amber" />
        <Summary label="Available to refund" value={naira(summary.remaining)} tone={summary.remaining > 0 ? "gold" : "gray"} />
      </div>

      <div className="mt-6">
        <h3 className="mb-3 text-sm font-semibold text-ink">Refund history</h3>
        {refunds.length === 0 ? <p className="rounded-xl border border-dashed border-cream px-4 py-5 text-sm text-ink/50">No Paystack refund requests have been recorded for this order.</p> : (
          <ul className="space-y-3">
            {refunds.map((refund) => (
              <li key={refund.id} className="rounded-xl border border-cream p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="font-semibold text-ink">{naira(refund.amountKobo)} <span className="font-normal text-ink/45">· {refund.type === "FULL" ? "Full remaining balance" : "Partial refund"}</span></p>
                    <p className="mt-1 break-all font-mono text-xs text-ink/50">{refund.reference}</p>
                  </div>
                  <span className={`rounded-full px-3 py-1 text-xs font-semibold ${STATUS_STYLE[refund.status]}`}>{STATUS_LABEL[refund.status]}</span>
                </div>
                <p className="mt-3 text-sm text-ink/75">{refund.reason}</p>
                <div className="mt-3 grid gap-x-5 gap-y-1 text-xs text-ink/50 sm:grid-cols-2">
                  <p>Requested by {refund.initiatedBy.name}</p>
                  <p>Reviewed by {refund.approvedBy?.name ?? "—"}</p>
                  <p>Requested {new Date(refund.createdAt).toLocaleString("en-NG")}</p>
                  <p>Last updated {new Date(refund.updatedAt).toLocaleString("en-NG")}</p>
                </div>
                {refund.failureReason && <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">{refund.failureReason}</p>}
                <div className="mt-3 flex flex-wrap gap-2">
                  {canApprove && refund.status === "PENDING_APPROVAL" && <>
                    <button type="button" onClick={() => setConfirmApproval(refund)} disabled={!!busyId} className="rounded-lg bg-green-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Approve and send to Paystack</button>
                    <button type="button" onClick={() => { setRejecting(refund); setRejectionReason(""); }} disabled={!!busyId} className="rounded-lg border border-red-200 px-3 py-2 text-xs font-semibold text-red-700 disabled:opacity-50">Reject request</button>
                  </>}
                  {canApprove && ["PROCESSING", "REQUIRES_RECONCILIATION", "NEEDS_ATTENTION"].includes(refund.status) && <button type="button" onClick={() => void reconcile(refund)} disabled={!!busyId || bankBusy} className="rounded-lg border border-cream px-3 py-2 text-xs font-semibold text-ink disabled:opacity-50">{busyId === refund.id ? "Checking Paystack…" : "Check Paystack status"}</button>}
                  {canApprove && refund.status === "NEEDS_ATTENTION" && <button type="button" onClick={() => void openBankDetails(refund)} disabled={bankBusy || !refund.paystackRefundId} className="rounded-lg border border-orange-200 bg-orange-50 px-3 py-2 text-xs font-semibold text-orange-900 disabled:opacity-50">Provide Bank Details</button>}
                  {canApprove && refund.status === "REQUIRES_RECONCILIATION" && <button type="button" onClick={() => setConfirmRetry(refund)} disabled={!!busyId} className="rounded-lg border border-orange-200 bg-orange-50 px-3 py-2 text-xs font-semibold text-orange-900 disabled:opacity-50">Retry same reference safely</button>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {canRequest && requestKey && !showConfirm && <Modal title="Request a refund" onClose={() => setRequestKey("")}>
        <form onSubmit={submitForm} className="space-y-4">
          <p className="text-sm text-ink/60">The request is checked against the order total, including any previous refunds. Paystack payment verification happens before the request is saved.</p>
          <fieldset>
            <legend className="mb-2 text-sm font-medium text-ink">Refund amount</legend>
            <div className="grid grid-cols-2 gap-2">
              <ChoiceButton active={mode === "FULL"} onClick={() => setMode("FULL")}>Full remaining · {naira(summary.remaining)}</ChoiceButton>
              <ChoiceButton active={mode === "PARTIAL"} onClick={() => setMode("PARTIAL")}>Partial amount</ChoiceButton>
            </div>
          </fieldset>
          {mode === "PARTIAL" && <label className="block text-sm font-medium text-ink">Amount in naira
            <div className="mt-1 flex rounded-xl border border-cream focus-within:ring-2 focus-within:ring-gold/50"><span className="grid place-items-center border-r border-cream px-3 text-ink/55">₦</span><input autoFocus inputMode="decimal" type="number" min="0.01" max={(summary.remaining / 100).toFixed(2)} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="min-w-0 flex-1 rounded-r-xl px-3 py-2 outline-none" placeholder="0.00" aria-describedby="refund-amount-help" /></div>
            <span id="refund-amount-help" className="mt-1 block text-xs font-normal text-ink/50">Up to {naira(summary.remaining)} remaining.</span>
          </label>}
          <label className="block text-sm font-medium text-ink">Reason <span className="font-normal text-ink/45">(required)</span>
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={500} className="mt-1 w-full rounded-xl border border-cream px-3 py-2 font-normal outline-none focus:ring-2 focus:ring-gold/50" placeholder="Briefly explain why this refund is requested." />
            <span className="mt-1 block text-right text-xs font-normal text-ink/45">{reason.length}/500</span>
          </label>
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900">Confirming this refund sends it to Paystack immediately. No second Super Admin approval is required. The refund is associated with the products on this order. Stock is not changed until Paystack confirms the refund is processed.</p>
          <div className="flex justify-end gap-2 pt-1"><button type="button" onClick={() => setRequestKey("")} className="rounded-xl px-4 py-2 text-sm text-ink/65 hover:bg-cream/50">Cancel</button><button type="submit" disabled={!formValid} className="rounded-xl bg-gold px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50">Review request</button></div>
        </form>
      </Modal>}

      {showConfirm && <Modal title="Confirm refund request" onClose={() => setShowConfirm(false)}>
        <p className="text-sm leading-relaxed text-ink/70">Request {naira(requestedKobo)} for {mode === "FULL" ? "the full remaining order amount" : "a partial refund"}?</p>
        <div className="mt-3 rounded-xl bg-cream/40 p-3 text-sm"><p><span className="text-ink/55">Order:</span> {naira(orderAmountKobo)}</p><p className="mt-1"><span className="text-ink/55">Reason:</span> {reason}</p></div>
        <p className="mt-3 text-xs text-ink/50">Your confirmation submits this refund to Paystack immediately.</p>
        <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => setShowConfirm(false)} disabled={requestBusy} className="rounded-xl px-4 py-2 text-sm text-ink/65 hover:bg-cream/50">Back</button><button type="button" onClick={() => void sendRequest()} disabled={requestBusy} className="rounded-xl bg-gold px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{requestBusy ? "Submitting…" : "Submit request"}</button></div>
      </Modal>}

      {confirmApproval && <Modal title="Send this refund to Paystack?" onClose={() => setConfirmApproval(null)}>
        <p className="text-sm leading-relaxed text-ink/70">You are approving {naira(confirmApproval.amountKobo)} for order refund. This sends an actual refund request to Paystack and cannot be automatically recalled.</p>
        <div className="mt-3 rounded-xl bg-cream/40 p-3 text-sm"><p>Reference: <span className="break-all font-mono text-xs">{confirmApproval.reference}</span></p><p className="mt-2">Requested by {confirmApproval.initiatedBy.name}</p><p className="mt-1">Reason: {confirmApproval.reason}</p></div>
        <p className="mt-3 text-xs text-ink/50">Stock and recognised revenue change together only after a verified Paystack refund.processed event.</p>
        <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => setConfirmApproval(null)} disabled={!!busyId} className="rounded-xl px-4 py-2 text-sm text-ink/65 hover:bg-cream/50">Cancel</button><button type="button" onClick={() => void sendApproval()} disabled={!!busyId} className="rounded-xl bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{busyId === confirmApproval.id ? "Submitting…" : "Approve and submit"}</button></div>
      </Modal>}

      {confirmRetry && <Modal title="Retry this refund safely?" onClose={() => setConfirmRetry(null)}>
        <p className="text-sm leading-relaxed text-ink/70">Paystack will be checked first. If it has no matching refund, this uses the same saved refund reference. Paystack rejects reuse of that reference, which helps prevent a duplicate.</p>
        <div className="mt-3 rounded-xl bg-cream/40 p-3 text-sm"><p>Amount: {naira(confirmRetry.amountKobo)}</p><p className="mt-1 break-all font-mono text-xs">{confirmRetry.reference}</p></div>
        <p className="mt-3 text-xs text-ink/50">This can submit an actual refund to Paystack if the earlier request was not received.</p>
        <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => setConfirmRetry(null)} disabled={!!busyId} className="rounded-xl px-4 py-2 text-sm text-ink/65 hover:bg-cream/50">Cancel</button><button type="button" onClick={() => void retrySameReference()} disabled={!!busyId} className="rounded-xl bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{busyId === confirmRetry.id ? "Checking and retrying…" : "Confirm safe retry"}</button></div>
      </Modal>}

      {bankDetailsRefund && <Modal title="Provide Bank Details" onClose={() => { if (!bankBusy) { setBankDetailsRefund(null); setAccountNumber(""); setResolvedAccountName(""); setBankId(""); setBankConfirmed(false); } }}>
        <div className="space-y-4">
          <p className="text-sm text-ink/65">Paystack needs the customer’s bank account to continue refund {bankDetailsRefund.reference} for {naira(bankDetailsRefund.amountKobo)}. Details are sent securely to Paystack and are not saved in Giftij Brandy.</p>
          <label className="block text-sm font-medium text-ink">Bank<select value={bankId} onChange={(event) => { setBankId(event.target.value); setResolvedAccountName(""); setBankConfirmed(false); }} disabled={bankBusy || banks.length === 0} className="mt-1 w-full rounded-xl border border-cream px-3 py-2"><option value="">{bankBusy && banks.length === 0 ? "Loading banks…" : "Select a bank"}</option>{banks.map((bank) => <option key={bank.id} value={bank.id}>{bank.name}</option>)}</select></label>
          <label className="block text-sm font-medium text-ink">Account number<input type="password" inputMode="numeric" autoComplete="off" maxLength={10} value={accountNumber} onChange={(event) => { const value = event.target.value.replace(/\D/g, "").slice(0, 10); setAccountNumber(value); setResolvedAccountName(""); setBankConfirmed(false); }} className="mt-1 w-full rounded-xl border border-cream px-3 py-2" placeholder="10 digits" aria-describedby="refund-account-privacy" /><span id="refund-account-privacy" className="mt-1 block text-xs font-normal text-ink/50">Masked on screen; never added to audit logs or email.</span></label>
          <label className="block text-sm font-medium text-ink">Currency<select value="NGN" disabled className="mt-1 w-full rounded-xl border border-cream bg-cream/30 px-3 py-2"><option value="NGN">NGN – Nigerian Naira</option></select></label>
          <button type="button" onClick={() => void resolveBankAccount()} disabled={bankBusy || !bankId || accountNumber.length !== 10} className="rounded-xl border border-cream px-4 py-2 text-sm font-semibold text-ink disabled:opacity-50">{bankBusy ? "Checking…" : "Resolve account name"}</button>
          {resolvedAccountName && <div className="rounded-xl bg-green-50 p-3"><p className="text-xs text-green-800">Resolved account name</p><p className="mt-1 font-semibold text-green-950">{resolvedAccountName}</p></div>}
          {resolvedAccountName && <label className="flex items-start gap-2 text-sm text-ink/75"><input type="checkbox" checked={bankConfirmed} onChange={(event) => setBankConfirmed(event.target.checked)} className="mt-1" />I confirm this resolved account name belongs to the customer and approve sending these details to Paystack.</label>}
          {error && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
          <div className="flex justify-end gap-2"><button type="button" onClick={() => { setBankDetailsRefund(null); setAccountNumber(""); setResolvedAccountName(""); setBankId(""); setBankConfirmed(false); }} disabled={bankBusy} className="rounded-xl px-4 py-2 text-sm text-ink/65">Cancel</button><button type="button" onClick={() => void submitBankDetailsRetry()} disabled={bankBusy || !bankConfirmed} className="rounded-xl bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{bankBusy ? "Submitting…" : "Confirm and retry refund"}</button></div>
        </div>
      </Modal>}

      {rejecting && <Modal title="Reject refund request" onClose={() => setRejecting(null)}>
        <p className="text-sm text-ink/65">Add a reason so the requester can understand the decision.</p>
        <label className="mt-4 block text-sm font-medium">Rejection reason<textarea value={rejectionReason} onChange={(e) => setRejectionReason(e.target.value)} rows={3} maxLength={500} className="mt-1 w-full rounded-xl border border-cream px-3 py-2 font-normal" /></label>
        <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => setRejecting(null)} className="rounded-xl px-4 py-2 text-sm text-ink/65">Cancel</button><button type="button" onClick={() => void sendRejection()} disabled={!!busyId || rejectionReason.trim().length < 5} className="rounded-xl bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{busyId === rejecting.id ? "Rejecting…" : "Confirm rejection"}</button></div>
      </Modal>}
    </section>
  );
}

function Summary({ label, value, tone = "gray" }: { label: string; value: string; tone?: "gray" | "green" | "amber" | "gold" }) {
  const styles = { gray: "bg-cream/45", green: "bg-green-50", amber: "bg-amber-50", gold: "bg-[#f8f2e8]" };
  return <div className={`rounded-xl p-4 ${styles[tone]}`}><p className="text-xs text-ink/55">{label}</p><p className="mt-1 font-display text-lg text-ink">{value}</p></div>;
}

function ChoiceButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" onClick={onClick} aria-pressed={active} className={`min-h-11 rounded-xl border px-3 py-2 text-left text-xs font-medium transition ${active ? "border-gold bg-[#f8f2e8] text-ink" : "border-cream text-ink/65 hover:bg-cream/35"}`}>{children}</button>;
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    dialogRef.current?.querySelector<HTMLElement>("button, input, textarea")?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onCloseRef.current();
      if (event.key === "Tab" && dialogRef.current) {
        const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), textarea:not(:disabled)"));
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  return <div className="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="refund-dialog-title" className="my-auto w-full max-w-lg rounded-2xl bg-white p-5 shadow-2xl md:p-6">
      <div className="mb-4 flex items-start justify-between gap-3"><h3 id="refund-dialog-title" className="font-display text-lg text-ink">{title}</h3><button type="button" onClick={onClose} aria-label="Close dialog" className="rounded-lg px-2 py-1 text-xl leading-none text-ink/45 hover:bg-cream/50">×</button></div>
      {children}
    </div>
  </div>;
}
