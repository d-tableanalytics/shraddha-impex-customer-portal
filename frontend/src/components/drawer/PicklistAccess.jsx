import { useCallback, useEffect, useState } from "react";
import { Lock, Loader2, Send, Receipt, Check, X as XIcon, ShieldCheck, MessageSquare } from "lucide-react";
import toast from "react-hot-toast";

import { ordersApi } from "../../services/orders";
import { salesApi } from "../../services/sales";
import { Modal } from "../ui/Modal";
import { ERPButton } from "../ui/ERPButton";
import { fmt, toInput } from "./MsilSupply";

/**
 * MSIL picklist access after the Supply Date.
 *
 * The rule lives on the server (backend/utils/picklistAccess.js): once an MSIL
 * booking's Supply Date has passed, its customer sees on the picklist only the
 * SKUs an admin approved, until the day the admin chose. One request covers
 * every SKU not already pending or approved; the desk decides each SKU.
 *
 * Non-MSIL bookings, bookings with no Supply Date and staff all get
 * `{ applies: false }`, which leaves every picklist exactly as it was.
 */

// ─── Customer side ──────────────────────────────────────────────────────────

/** The booking's picklist access, for the customer viewing it. */
export const usePicklistAccess = (orderNumber, { enabled = true } = {}) => {
  const [access, setAccess] = useState(null);

  const refresh = useCallback(async () => {
    if (!enabled || !orderNumber) { setAccess(null); return null; }
    try {
      const data = await ordersApi.getPicklistAccess(orderNumber);
      setAccess(data);
      return data;
    } catch {
      // No answer is no restriction we can explain; the server is the guard.
      setAccess(null);
      return null;
    }
  }, [orderNumber, enabled]);

  useEffect(() => { setAccess(null); refresh(); }, [refresh]);

  return { access, setAccess, refresh };
};

/** True when the Supply Date has passed and access is decided per SKU. */
export const isPicklistLocked = (access) => Boolean(access?.applies && !access.open);

const skuOf = (line) => line?.skuCode || line?.product?.code || null;

/** The customer's booking cut down to the SKUs they may see. */
export const orderWithSkus = (order, skus) => {
  const allowed = new Set(skus);
  const keep = (l) => allowed.has(skuOf(l));
  return {
    ...order,
    lineItems: (order.lineItems || []).filter(keep),
    items: (order.items || []).filter(keep),
    // The booking's total would include SKUs that are not on the page.
    value: null,
  };
};

/** The SKUs printed on a booking's picklist, or on one allocation's. */
export const skusOfOrder = (order) => [...new Set(
  [...(order?.lineItems || []), ...(order?.items || [])].map(skuOf).filter(Boolean),
)];
export const skusOfBatch = (batch) => [...new Set(
  (batch?.entries || []).filter((e) => e.allocation?.status !== "Cancelled").map((e) => e.line?.skuCode).filter(Boolean),
)];

/** One inward allocation cut down to the SKUs the customer may see. */
export const batchWithSkus = (batch, skus) => {
  const allowed = new Set(skus);
  return { ...batch, entries: (batch.entries || []).filter((e) => allowed.has(e.line?.skuCode)) };
};

const STATE_LABEL = {
  none: { text: "Not requested", cls: "bg-slate-100 text-slate-600 border-slate-200" },
  pending: { text: "Waiting for approval", cls: "bg-amber-50 text-amber-800 border-amber-200" },
  approved: { text: "Approved", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  rejected: { text: "Rejected", cls: "bg-error-50 text-error-700 border-error-200" },
  expired: { text: "Access ended", cls: "bg-slate-100 text-slate-600 border-slate-200" },
};

/**
 * The popup a customer gets after the Supply Date. Lists each SKU of the
 * booking with where it stands, sends one request for every SKU that can still
 * be asked for, and opens the picklist for the SKUs already approved.
 */
export const PicklistAccessModal = ({
  isOpen, onClose, orderNumber, access, onAccessChange, onViewApproved, viewableCount,
}) => {
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  useEffect(() => { if (isOpen) setNote(""); }, [isOpen]);
  if (!access?.applies) return null;

  const skus = access.skus || [];
  // How many approved SKUs are on the paper being opened (defaults to all).
  const viewable = viewableCount ?? skus.filter((s) => s.state === "approved").length;

  const send = async () => {
    setSending(true);
    try {
      const next = await ordersApi.requestPicklistAccess(orderNumber, note.trim() || undefined);
      onAccessChange?.(next);
      toast.success("Request sent to the admin. You will be notified when it is decided.");
    } catch (err) {
      toast.error(err.response?.data?.message || "The request could not be sent.");
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={sending ? () => {} : onClose} title="Picklist access">
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3 p-3 rounded-lg bg-amber-50 border border-amber-200">
          <Lock size={16} className="text-amber-700 shrink-0 mt-0.5" />
          <p className="text-sm text-amber-900">
            The Supply By Date for this booking was <strong>{fmt(access.supplyDate)}</strong>, so the
            picklist is no longer open. Send a request to the admin for access. Each SKU is
            approved or rejected separately.
          </p>
        </div>

        <div className="border border-slate-200 rounded-lg overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-[11px] font-bold text-slate-500 uppercase tracking-wide">
              <tr>
                <th className="text-left px-3 py-2">SKU</th>
                <th className="text-left px-3 py-2">Access</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {skus.map((s) => {
                const label = STATE_LABEL[s.state] || STATE_LABEL.none;
                return (
                  <tr key={s.skuCode}>
                    <td className="px-3 py-2 font-semibold text-slate-700">{s.skuCode}</td>
                    <td className="px-3 py-2">
                      <span className={`inline-block px-1.5 py-0.5 rounded border text-[11px] font-bold ${label.cls}`}>
                        {label.text}
                        {s.state === "approved" && s.accessUntil ? ` until ${fmt(s.accessUntil)}` : ""}
                        {s.state === "expired" && s.accessUntil ? ` on ${fmt(s.accessUntil)}` : ""}
                      </span>
                      {s.state === "rejected" && s.reason && (
                        <span className="block mt-0.5 text-[11px] text-slate-500">{s.reason}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {access.canRequest && (
          <label className="flex flex-col gap-1.5">
            <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">Note to the admin (optional)</span>
            <input
              className="px-3 py-2 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500"
              value={note}
              maxLength={500}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Why you need the picklist"
            />
          </label>
        )}

        <div className="flex flex-wrap justify-end gap-2">
          {viewable > 0 && (
            <button
              type="button"
              onClick={onViewApproved}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
            >
              <Receipt size={14} /> View picklist ({viewable} approved SKU{viewable === 1 ? "" : "s"})
            </button>
          )}
          {access.canRequest ? (
            <button
              type="button"
              onClick={send}
              disabled={sending}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold rounded-lg bg-primary-600 text-white disabled:opacity-40"
            >
              {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Request access
            </button>
          ) : (
            <span className="self-center text-xs text-slate-500">
              {skus.some((s) => s.state === "pending") ? "Your request is waiting for the admin." : ""}
            </span>
          )}
        </div>
      </div>
    </Modal>
  );
};

// ─── Desk side ──────────────────────────────────────────────────────────────

const IST = "Asia/Kolkata";
const todayInput = () => toInput(new Date());
/** 'YYYY-MM-DD' of the IST day `days` from today. */
const inDays = (days) => toInput(new Date(Date.now() + days * 864e5));
/** '15 Dec 2026, 11:20 am', in IST. */
const fmtDateTime = (value) => (value
  ? new Date(value).toLocaleString("en-IN", {
    timeZone: IST, day: "2-digit", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
  })
  : null);

const QUICK_PICKS = [
  { label: "Today", days: 0 },
  { label: "+3 days", days: 3 },
  { label: "+7 days", days: 7 },
];

const LINE_BADGE = {
  Pending: "bg-amber-50 text-amber-800 border-amber-200",
  Approved: "bg-emerald-50 text-emerald-700 border-emerald-200",
  Rejected: "bg-error-50 text-error-700 border-error-200",
};

const inputCls = "px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500";

/** One SKU of a request: its status, and Approve / Reject while it is pending. */
const DeskLine = ({ request, line, canDecide, onDecided }) => {
  // null | 'approve' | 'reject' — which small form is open on this row.
  const [mode, setMode] = useState(null);
  const [until, setUntil] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const close = () => { setMode(null); setUntil(""); setReason(""); };

  const decide = async (decision) => {
    if (decision === "approve" && !until) { toast.error("Choose the last day of access."); return; }
    setBusy(true);
    try {
      await salesApi.decidePicklistLine(request._id, line.skuCode, decision === "approve"
        ? { decision, accessUntil: until }
        : { decision, reason: reason.trim() || undefined });
      toast.success(decision === "approve"
        ? `${line.skuCode} approved until ${fmt(until)}.`
        : `${line.skuCode} rejected.`);
      close();
      await onDecided?.();
    } catch (err) {
      toast.error(err.response?.data?.message || "The decision could not be saved.");
    } finally {
      setBusy(false);
    }
  };

  const pending = line.status === "Pending";

  return (
    <tr className="align-top hover:bg-slate-50/50">
      <td className="px-5 py-3 font-mono font-bold text-slate-800 whitespace-nowrap">{line.skuCode}</td>
      <td className="px-5 py-3 whitespace-nowrap">
        <span className={`inline-block px-2 py-0.5 rounded-full border text-[11px] font-bold ${LINE_BADGE[line.status] || LINE_BADGE.Pending}`}>
          {line.status === "Approved" ? `Approved · until ${fmt(line.accessUntil)}` : line.status}
        </span>
        {!pending && (
          <p className="mt-1 text-[11px] text-slate-400">
            {line.decidedByName ? `by ${line.decidedByName}` : ""}
            {line.decidedAt ? ` · ${fmtDateTime(line.decidedAt)}` : ""}
          </p>
        )}
        {line.status === "Rejected" && line.reason && (
          <p className="mt-0.5 text-[11px] text-slate-600">Reason: {line.reason}</p>
        )}
      </td>
      <td className="px-5 py-3">
        {!pending || !canDecide ? (
          <span className="text-slate-300">—</span>
        ) : mode === "approve" ? (
          <div className="flex flex-col gap-2 p-3 rounded-lg border border-emerald-200 bg-emerald-50/40">
            <span className="text-[10px] font-bold text-emerald-800 uppercase tracking-wider">Access until (end of day)</span>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="date"
                aria-label={`Access until for ${line.skuCode}`}
                min={todayInput()}
                value={until}
                disabled={busy}
                onChange={(e) => setUntil(e.target.value)}
                className={inputCls}
              />
              {QUICK_PICKS.map((q) => (
                <button
                  key={q.label}
                  type="button"
                  disabled={busy}
                  onClick={() => setUntil(inDays(q.days))}
                  className={`px-2 py-1 text-[11px] font-bold rounded-md border transition-colors ${
                    until === inDays(q.days)
                      ? "bg-emerald-600 text-white border-emerald-600"
                      : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                  }`}
                >
                  {q.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <ERPButton size="sm" variant="success" loading={busy} disabled={!until} onClick={() => decide("approve")}>
                {!busy && <Check size={14} className="mr-1" />} Confirm approval
              </ERPButton>
              <ERPButton size="sm" variant="outline" disabled={busy} onClick={close}>Cancel</ERPButton>
            </div>
          </div>
        ) : mode === "reject" ? (
          <div className="flex flex-col gap-2 p-3 rounded-lg border border-error-200 bg-error-50/40">
            <span className="text-[10px] font-bold text-error-700 uppercase tracking-wider">Reason (shown to the customer)</span>
            <input
              aria-label={`Reject reason for ${line.skuCode}`}
              placeholder="Optional"
              value={reason}
              maxLength={500}
              disabled={busy}
              onChange={(e) => setReason(e.target.value)}
              className={`${inputCls} w-full`}
            />
            <div className="flex items-center gap-2">
              <ERPButton size="sm" variant="danger" loading={busy} onClick={() => decide("reject")}>
                {!busy && <XIcon size={14} className="mr-1" />} Confirm rejection
              </ERPButton>
              <ERPButton size="sm" variant="outline" disabled={busy} onClick={close}>Cancel</ERPButton>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <ERPButton
              size="sm"
              variant="outline"
              className="text-emerald-700 border-emerald-200 hover:bg-emerald-50"
              onClick={() => { setMode("approve"); setUntil(inDays(3)); }}
            >
              <Check size={14} className="mr-1" /> Approve
            </ERPButton>
            <ERPButton
              size="sm"
              variant="outline"
              className="text-red-600 border-red-200 hover:bg-red-50"
              onClick={() => setMode("reject")}
            >
              <XIcon size={14} className="mr-1" /> Reject
            </ERPButton>
          </div>
        )}
      </td>
    </tr>
  );
};

/**
 * Picklist access requests in the Sales Desk booking view, as a card like the
 * drawer's others. MSIL bookings only; renders nothing until the customer has
 * asked. One block per request, so the customer's remark sits with its SKUs.
 */
export const PicklistRequestsSection = ({ orderId, supplyDate, canDecide, onChanged }) => {
  const [requests, setRequests] = useState([]);

  const load = useCallback(async () => {
    try {
      setRequests(await salesApi.getPicklistRequests(orderId));
    } catch {
      setRequests([]);
    }
  }, [orderId]);

  useEffect(() => { setRequests([]); load(); }, [load]);

  if (!requests.length) return null;

  const decided = async () => { await load(); await onChanged?.(); };
  const pendingCount = requests.reduce((n, r) => n + r.lines.filter((l) => l.status === "Pending").length, 0);

  return (
    <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden" data-testid="picklist-requests">
      <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldCheck size={18} className="text-primary-600" />
          <div>
            <h3 className="text-sm font-bold text-slate-800">Picklist Access Requests</h3>
            <p className="text-[11px] text-slate-500">
              {supplyDate ? `Supply By Date ${fmt(supplyDate)} has passed. ` : ""}
              Approve each SKU until a date, or reject it.
            </p>
          </div>
        </div>
        {pendingCount > 0 && (
          <span className="px-2 py-0.5 rounded-full border text-[11px] font-bold bg-amber-50 text-amber-800 border-amber-200 whitespace-nowrap">
            {pendingCount} pending
          </span>
        )}
      </div>

      <div className="divide-y divide-slate-200">
        {requests.map((r) => (
          <div key={r._id}>
            <div className="px-5 py-3 bg-slate-50/70 flex flex-col gap-2">
              <p className="text-xs text-slate-500">
                Requested by the customer on{" "}
                <span className="font-semibold text-slate-700">{fmtDateTime(r.requestedAt)}</span>
                {" · "}{r.lines.length} SKU{r.lines.length === 1 ? "" : "s"}
              </p>
              {r.note ? (
                <div className="flex items-start gap-2 p-3 rounded-lg border border-sky-200 bg-sky-50">
                  <MessageSquare size={14} className="text-sky-600 mt-0.5 shrink-0" />
                  <div className="min-w-0">
                    <p className="text-[10px] font-bold text-sky-700 uppercase tracking-wider">Customer remark</p>
                    <p className="text-sm text-sky-900 break-words">{r.note}</p>
                  </div>
                </div>
              ) : (
                <p className="text-[11px] text-slate-400">No remark from the customer.</p>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-y border-slate-200 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                  <tr>
                    <th className="text-left px-5 py-2.5 w-40">SKU</th>
                    <th className="text-left px-5 py-2.5 w-64">Status</th>
                    <th className="text-left px-5 py-2.5">Decision</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {r.lines.map((line) => (
                    <DeskLine
                      key={`${r._id}-${line.skuCode}`}
                      request={r}
                      line={line}
                      canDecide={canDecide}
                      onDecided={decided}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
