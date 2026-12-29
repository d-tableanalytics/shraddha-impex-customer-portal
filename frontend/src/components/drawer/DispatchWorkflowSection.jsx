import { useMemo, useState } from "react";
import { PackageOpen, Receipt, Download, Loader2, Truck, CheckCircle2, X } from "lucide-react";
import { Modal } from "../ui/Modal";
import { ERPButton } from "../ui/ERPButton";
import {
  READY, readyToDispatchRows, dispatchPicklists, dispatchedRows, dispatchReference, arrivalLabelOf,
  inwardNumbersOf, splitNumbersOf, shippedQtyOf,
} from "../../utils/dispatchWorkflow";
import { istYmd } from "../../utils/tataDispatch";

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");
const th = "py-2 px-3 text-left";
const thNum = "py-2 px-3 text-right";
const linkBtn = "inline-flex items-center gap-1 text-xs font-bold hover:underline whitespace-nowrap disabled:opacity-50";

const SkuCell = ({ line }) => (
  <>
    <div className="font-mono font-semibold text-slate-800">{line.skuCode}</div>
    {line.productName && (
      <div className="text-[11px] text-slate-500 truncate max-w-56" title={line.productName}>{line.productName}</div>
    )}
  </>
);

const ArrivalCell = ({ label, indentNumber, at }) => (
  <>
    <div className="text-slate-700 font-semibold">{label}</div>
    <div className="text-[11px] text-slate-500">
      {indentNumber ? <span className="font-mono">{indentNumber}</span> : null}
      {indentNumber && at ? " · " : null}
      {at ? fmtDate(at) : null}
    </div>
  </>
);

/** View / Download for one picklist document. */
const PicklistLinks = ({ id, label, onView, onDownload, downloading, setDownloading }) => (
  <span className="flex flex-col items-start gap-1">
    {onView && (
      <button type="button" onClick={onView} className={`${linkBtn} text-primary-700`}>
        <Receipt size={12} /> View picklist
      </button>
    )}
    {onDownload && (
      <button
        type="button"
        disabled={downloading === id}
        aria-label={`Download ${label} picklist`}
        onClick={async () => { setDownloading(id); try { await onDownload(); } finally { setDownloading(null); } }}
        className={`${linkBtn} text-slate-700`}
      >
        {downloading === id ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} Download
      </button>
    )}
  </span>
);

/**
 * READY TO DISPATCH → DISPATCHED — two tables in the Sales Booking Drawer,
 * for every customer type.
 *
 *   1. READY TO DISPATCH — every allocated entry marked Ready for Dispatch (the
 *      booking status for booking-time stock; an inward allocation's or a Tata
 *      partial dispatch's own status), with only the units not yet dispatched.
 *      Each row's PICKLIST is there automatically (View / Download) — no
 *      generate step. Tick rows, set a dispatch quantity each (partial is
 *      fine) and Dispatch: those quantities move to Dispatched, each dispatch
 *      batch under its own picklist number (BO-…-PLn) — one per arrival unless
 *      "One dispatch per arrival" is unticked.
 *   2. DISPATCHED — every dispatch, kept for reference: date, picklist (View /
 *      Download), arrival, quantity, what the line still had to go after it,
 *      and Mark delivered.
 *
 * A picklist made by the earlier two-step flow and not yet dispatched is shown
 * in Ready to Dispatch too, with Dispatch / Release, so nothing is stranded.
 *
 * Every figure comes from `lines` (utils/dispatchWorkflow.js, the server's
 * arithmetic), re-read after every change; the server re-checks every write.
 * No stock moves: it left inventory when the PO was raised.
 *
 * @param {object[]} lines        The booking's lines, each with lineId, allocations and dispatches.
 * @param {string}   orderId
 * @param {Date}     [bookingDate]
 * @param {object}   [indentBySku] { [skuCode]: units still open on the indent }.
 * @param {boolean}  [canManage]   May dispatch (manage_orders).
 * @param {boolean}  [poRaised]    Dispatch needs the PO.
 * @param {string}   [blockedReason] Why actions are paused (e.g. unsaved edits).
 * @param {Function} onDispatch    ({ items, separateByArrival, dispatchDate }) => Promise<{success, error}>.
 * @param {Function} onSetStatus   (picklist, status, dispatchDate) => Promise<{success, error}>.
 * @param {Function} onCancel      (picklist, reason) => Promise<{success, error}>.
 * @param {Function} [onViewReadyPicklist]     (items) — the table's ONE picklist; items = [{ line, quantity }].
 * @param {Function} [onDownloadReadyPicklist] (items) => Promise.
 * @param {Function} [onViewPicklist]     (picklist) — a dispatch batch's picklist.
 * @param {Function} [onDownloadPicklist] (picklist) => Promise.
 * @param {Function} [onViewDispatchedPicklist]     (items) — ONE picklist for the whole Dispatched table.
 * @param {Function} [onDownloadDispatchedPicklist] (items) => Promise.
 */
export const DispatchWorkflowSection = ({
  lines, orderId, bookingDate = null, indentBySku = null, canManage = false, poRaised = false, blockedReason = null,
  onDispatch, onSetStatus, onCancel, onViewReadyPicklist, onDownloadReadyPicklist, onViewPicklist, onDownloadPicklist,
  onViewDispatchedPicklist, onDownloadDispatchedPicklist,
}) => {
  const [selected, setSelected] = useState({}); // key -> qty (string, as typed)
  const [separateByArrival, setSeparateByArrival] = useState(true);
  const [error, setError] = useState(null);
  const [busyKey, setBusyKey] = useState(null);
  const [downloading, setDownloading] = useState(null);
  const [confirming, setConfirming] = useState(null); // { kind: 'selection' | 'picklist', picklist?, date }
  const [releasing, setReleasing] = useState(null); // { picklist, reason }

  const ready = useMemo(
    () => readyToDispatchRows(lines, { bookingDate, indentBySku, shippedOf: shippedQtyOf, orderId }),
    [lines, bookingDate, indentBySku, orderId],
  );
  const picklists = useMemo(() => dispatchPicklists(lines), [lines]);
  const inwardNumbers = useMemo(() => inwardNumbersOf(lines), [lines]);
  const splitNumbers = useMemo(() => splitNumbersOf(lines), [lines]);
  // Made by the earlier two-step flow and not dispatched yet.
  const pending = picklists.filter((p) => p.status === READY || p.status === "mixed");
  const dispatched = useMemo(() => dispatchedRows(lines, { indentBySku, orderId }), [lines, indentBySku, orderId]);
  const picklistByKey = useMemo(() => new Map(picklists.map((p) => [p.key, p])), [picklists]);

  const readyKeys = new Set(ready.map((r) => r.key));
  const chosen = ready.filter((r) => selected[r.key] !== undefined && readyKeys.has(r.key));
  const qtyErrors = chosen.map((r) => {
    const n = Number(selected[r.key]);
    if (!Number.isInteger(n) || n < 1) return `${r.line.skuCode}: enter a whole quantity of at least 1.`;
    if (n > r.arrival.readyQty) return `${r.line.skuCode}: only ${r.arrival.readyQty} ready from ${r.arrival.label}.`;
    return null;
  }).filter(Boolean);
  const arrivalsChosen = new Set(chosen.map((r) => (r.arrival.kind === "booking" ? "booking" : `${r.arrival.kind}:${new Date(r.arrival.at).getTime()}`)));
  const batchCount = !chosen.length ? 0 : separateByArrival ? arrivalsChosen.size : 1;

  const paused = Boolean(blockedReason);
  const dispatchBlocked = !canManage ? "You do not have permission to dispatch."
    : !poRaised ? "Dispatch is available once the PO is raised."
      : blockedReason || null;

  const toggle = (row) => setSelected((s) => {
    const next = { ...s };
    if (next[row.key] !== undefined) delete next[row.key];
    else next[row.key] = String(row.arrival.readyQty);
    return next;
  });
  const allChosen = ready.length > 0 && chosen.length === ready.length;
  const toggleAll = () => setSelected(allChosen ? {} : Object.fromEntries(ready.map((r) => [r.key, String(r.arrival.readyQty)])));

  const runConfirm = async () => {
    const { kind, picklist, date } = confirming;
    setBusyKey(kind === "picklist" ? picklist.key : "selection");
    setError(null);
    const res = kind === "picklist"
      ? await onSetStatus(picklist, "Dispatched", date)
      : await onDispatch({
        items: chosen.map((r) => ({
          lineId: r.line.lineId,
          arrivalKind: r.arrival.kind,
          arrivalSeq: r.arrival.seq,
          quantity: Number(selected[r.key]),
        })),
        separateByArrival,
        dispatchDate: date,
      });
    setBusyKey(null);
    if (res?.success) {
      setConfirming(null);
      if (kind === "selection") setSelected({});
    } else setConfirming((c) => ({ ...c, error: res?.error || "Could not record the dispatch." }));
  };
  const markDelivered = async (picklist) => {
    setBusyKey(picklist.key);
    await onSetStatus(picklist, "Delivered");
    setBusyKey(null);
  };
  const runRelease = async () => {
    const { picklist, reason } = releasing;
    setBusyKey(picklist.key);
    const res = await onCancel(picklist, reason.trim() || undefined);
    setBusyKey(null);
    if (res?.success) setReleasing(null);
    else setReleasing((c) => ({ ...c, error: res?.error || "Could not release the picklist." }));
  };

  const hasAnything = ready.length > 0 || picklists.length > 0
    || (lines || []).some((l) => l.status !== "Cancelled" && (l.confirmedQty || 0) > 0);
  if (!hasAnything) return null;

  const reference = (p) => dispatchReference(orderId, p.number);
  // Everything the Ready to Dispatch table lists: what the common picklist holds.
  const tableItems = [
    ...ready.map((r) => ({ line: r.line, quantity: r.arrival.readyQty })),
    ...pending.flatMap((p) => p.entries
      .filter(({ dispatch }) => dispatch.status !== "Cancelled")
      .map(({ line, dispatch }) => ({ line, quantity: dispatch.quantity }))),
  ];
  const tableUnits = tableItems.reduce((n, i) => n + (i.quantity || 0), 0);
  const hasPending = pending.length > 0;
  const selectionUnits = chosen.reduce((n, r) => n + (Number(selected[r.key]) || 0), 0);
  // Everything the Dispatched table lists: what the overall picklist holds.
  // Each row is one dispatch, counted once; the document adds them up per SKU.
  const dispatchedItems = dispatched.map((row) => ({ line: row.line, quantity: Number(row.dispatch.quantity) || 0 }));
  const dispatchedUnits = dispatchedItems.reduce((n, i) => n + i.quantity, 0);

  return (
    <div className="flex flex-col gap-6" data-testid="dispatch-workflow">
      {/* ── 1. READY TO DISPATCH ─────────────────────────────────────────── */}
      <div className="bg-white border border-emerald-200 rounded-xl shadow-sm" data-testid="ready-to-dispatch">
        <div className="px-5 py-4 border-b border-emerald-100 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <PackageOpen size={18} className="text-emerald-600" />
            <h3 className="text-sm font-bold text-slate-800">Ready to Dispatch</h3>
            <span className="text-[11px] text-slate-500">
              allocated material marked Ready for Dispatch. Select rows and quantities to dispatch
            </span>
          </div>
          {tableItems.length > 0 && (onViewReadyPicklist || onDownloadReadyPicklist) && (
            <span className="inline-flex items-center gap-4" data-testid="ready-picklist">
              <span className="text-[11px] text-slate-500">Picklist · {tableUnits} pcs</span>
              {onViewReadyPicklist && (
                <button type="button" onClick={() => onViewReadyPicklist(tableItems)} className={`${linkBtn} text-primary-700`}>
                  <Receipt size={12} /> View picklist
                </button>
              )}
              {onDownloadReadyPicklist && (
                <button
                  type="button"
                  disabled={downloading === "ready-table"}
                  aria-label="Download the Ready to Dispatch picklist"
                  onClick={async () => { setDownloading("ready-table"); try { await onDownloadReadyPicklist(tableItems); } finally { setDownloading(null); } }}
                  className={`${linkBtn} text-slate-700`}
                >
                  {downloading === "ready-table" ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} Download
                </button>
              )}
            </span>
          )}
          {ready.length > 0 && canManage && (
            <span className="inline-flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
                <input type="checkbox" checked={separateByArrival} onChange={(e) => setSeparateByArrival(e.target.checked)} className="accent-primary-600" />
                One dispatch per arrival
              </label>
              {dispatchBlocked && <span className="text-[11px] text-slate-400">{dispatchBlocked}</span>}
              <ERPButton
                size="sm"
                variant="primary"
                onClick={() => setConfirming({ kind: "selection", date: istYmd() })}
                disabled={Boolean(dispatchBlocked) || !chosen.length || qtyErrors.length > 0 || busyKey === "selection"}
              >
                <Truck size={14} className="mr-1.5" />
                Dispatch{chosen.length ? ` ${selectionUnits} pcs` : ""}
              </ERPButton>
            </span>
          )}
        </div>

        {ready.length === 0 && pending.length === 0 ? (
          <p className="px-5 py-4 text-xs text-slate-500">
            Nothing is ready to dispatch. Material appears here when the booking status — or an allocation's own status
            (an inward allocation or a partial dispatch) — is set to <b>Ready for Dispatch</b>.
          </p>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-200 text-sm">
                <thead className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">
                  <tr className="border-b border-slate-100">
                    {canManage && (
                      <th className="py-2 pl-5 pr-2 w-8">
                        {ready.length > 0 && (
                          <input type="checkbox" aria-label="Select all ready rows" checked={allChosen} onChange={toggleAll} className="accent-primary-600" />
                        )}
                      </th>
                    )}
                    <th className={`${th} ${canManage ? "" : "pl-5"}`}>Product / SKU</th>
                    <th className={th}>Arrival</th>
                    <th className={thNum} title="What the customer ordered on this line.">Booked</th>
                    <th className={thNum} title="Units this arrival brought to the line.">Allocated</th>
                    <th className={thNum} title="Allocated, marked ready, and not yet dispatched.">Ready qty</th>
                    {canManage && <th className={thNum}>Dispatch qty</th>}
                    <th className={thNum} title="Still to be dispatched on this line, including units awaited on the indent.">Pending</th>
                    <th className={`${th} ${hasPending ? "" : "pr-5"}`}>Status</th>
                    {hasPending && <th className={`${th} pr-5`}>Actions</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {ready.map((row) => {
                    const on = selected[row.key] !== undefined;
                    return (
                      <tr key={row.key} className={`align-top ${on ? "bg-primary-50/40" : ""}`} data-testid="ready-row">
                        {canManage && (
                          <td className="py-2 pl-5 pr-2">
                            <input
                              type="checkbox"
                              checked={on}
                              onChange={() => toggle(row)}
                              aria-label={`Select ${row.line.skuCode} from ${row.arrival.label}`}
                              className="accent-primary-600"
                            />
                          </td>
                        )}
                        <td className={`py-2 px-3 ${canManage ? "" : "pl-5"}`}><SkuCell line={row.line} /></td>
                        <td className="py-2 px-3">
                          <ArrivalCell label={row.arrival.label} indentNumber={row.arrival.indentNumber} at={row.arrival.kind === "split" ? null : row.arrival.at} />
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums text-slate-700">{row.bookedQty}</td>
                        <td className="py-2 px-3 text-right tabular-nums text-slate-700">{row.arrival.allocatedQty}</td>
                        <td className="py-2 px-3 text-right tabular-nums font-bold text-emerald-700">{row.arrival.readyQty}</td>
                        {canManage && (
                          <td className="py-2 px-3 text-right">
                            <input
                              type="number"
                              min={1}
                              max={row.arrival.readyQty}
                              step={1}
                              disabled={!on}
                              value={on ? selected[row.key] : ""}
                              onChange={(e) => setSelected((s) => ({ ...s, [row.key]: e.target.value }))}
                              aria-label={`Dispatch quantity for ${row.line.skuCode} from ${row.arrival.label}`}
                              className="w-20 px-2 py-1 text-sm text-right border border-slate-300 rounded-lg outline-none focus:border-primary-500 disabled:bg-slate-50 disabled:text-slate-300"
                            />
                          </td>
                        )}
                        <td className="py-2 px-3 text-right tabular-nums text-amber-700">{row.pendingQty}</td>
                        <td className={`py-2 px-3 text-xs font-semibold text-emerald-700 whitespace-nowrap ${hasPending ? "" : "pr-5"}`}>{READY}</td>
                        {hasPending && <td className="py-2 px-3 pr-5" />}
                      </tr>
                    );
                  })}

                  {/* A picklist from the earlier two-step flow, not dispatched yet. */}
                  {pending.flatMap((p) => p.entries.filter(({ dispatch }) => dispatch.status !== "Cancelled").map(({ line, dispatch }, i) => {
                    const arrival = arrivalLabelOf(line, dispatch, inwardNumbers, { splitNumbers, orderId });
                    return (
                      <tr key={`pending:${p.key}:${line.lineId}:${dispatch.seq}`} className="align-top bg-slate-50/50" data-testid="pending-picklist-row">
                        {canManage && <td className="py-2 pl-5 pr-2" />}
                        <td className={`py-2 px-3 ${canManage ? "" : "pl-5"}`}><SkuCell line={line} /></td>
                        <td className="py-2 px-3"><ArrivalCell label={arrival.label} indentNumber={arrival.indentNumber} /></td>
                        <td className="py-2 px-3 text-right tabular-nums text-slate-700">{line.bookedQty || "—"}</td>
                        <td className="py-2 px-3 text-right tabular-nums text-slate-400">—</td>
                        <td className="py-2 px-3 text-right tabular-nums font-bold text-emerald-700">{dispatch.quantity}</td>
                        {canManage && <td className="py-2 px-3" />}
                        <td className="py-2 px-3 text-right tabular-nums text-slate-400">—</td>
                        <td className="py-2 px-3 text-xs whitespace-nowrap">
                          <div className="font-semibold text-emerald-700">{READY}</div>
                          <div className="font-mono text-[11px] text-slate-500">on {reference(p)}</div>
                        </td>
                        <td className="py-2 px-3 pr-5">
                          {i === 0 && (
                            <span className="flex flex-col items-start gap-1">
                              {canManage && p.status === READY && (
                                <>
                                  <button
                                    type="button"
                                    disabled={paused || busyKey === p.key}
                                    title={blockedReason || undefined}
                                    onClick={() => setConfirming({ kind: "picklist", picklist: p, date: istYmd() })}
                                    className={`${linkBtn} text-emerald-700`}
                                  >
                                    <Truck size={12} /> Dispatch
                                  </button>
                                  <button
                                    type="button"
                                    disabled={paused || busyKey === p.key}
                                    onClick={() => setReleasing({ picklist: p, reason: "" })}
                                    className={`${linkBtn} text-red-600`}
                                  >
                                    <X size={12} /> Release
                                  </button>
                                </>
                              )}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  }))}
                </tbody>
              </table>
            </div>
            {canManage && (qtyErrors.length > 0 || error) && (
              <div className="px-5 py-3 border-t border-slate-100 flex flex-col gap-1">
                {qtyErrors.map((m) => <p key={m} className="text-xs font-semibold text-red-600">{m}</p>)}
                {error && <p className="text-xs font-semibold text-red-600" role="alert">{error}</p>}
              </div>
            )}
          </>
        )}
      </div>

      {/* ── 2. DISPATCHED (history) ───────────────────────────────────────── */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-sm" data-testid="dispatched">
        <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <CheckCircle2 size={18} className="text-emerald-600" />
            <h3 className="text-sm font-bold text-slate-800">Dispatched</h3>
            <span className="text-[11px] text-slate-500">every dispatch of this booking with its picklist, kept for reference</span>
          </div>
          {dispatchedUnits > 0 && (onViewDispatchedPicklist || onDownloadDispatchedPicklist) && (
            <span className="inline-flex items-center gap-4" data-testid="dispatched-picklist">
              <span className="text-[11px] text-slate-500">Overall picklist · {dispatchedUnits} pcs</span>
              {onViewDispatchedPicklist && (
                <button type="button" onClick={() => onViewDispatchedPicklist(dispatchedItems)} className={`${linkBtn} text-primary-700`}>
                  <Receipt size={12} /> View overall picklist
                </button>
              )}
              {onDownloadDispatchedPicklist && (
                <button
                  type="button"
                  disabled={downloading === "dispatched-table"}
                  aria-label="Download the overall dispatched picklist"
                  onClick={async () => { setDownloading("dispatched-table"); try { await onDownloadDispatchedPicklist(dispatchedItems); } finally { setDownloading(null); } }}
                  className={`${linkBtn} text-slate-700`}
                >
                  {downloading === "dispatched-table" ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} Download overall picklist
                </button>
              )}
            </span>
          )}
        </div>
        {dispatched.length === 0 ? (
          <p className="px-5 py-4 text-xs text-slate-500">Nothing dispatched yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-200 text-sm">
              <thead className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">
                <tr className="border-b border-slate-100">
                  <th className={`${th} pl-5`}>Dispatch date</th>
                  <th className={th}>Picklist No.</th>
                  <th className={th}>Product / SKU</th>
                  <th className={th}>Arrival</th>
                  <th className={thNum}>Dispatched qty</th>
                  <th className={thNum} title="What this line still had to dispatch right after this dispatch, including units awaited on the indent.">Remaining</th>
                  <th className={th}>Status</th>
                  <th className={`${th} pr-5`}>Picklist</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {dispatched.map((row) => {
                  const p = picklistByKey.get(new Date(row.dispatch.at).toISOString());
                  const ref = dispatchReference(orderId, row.picklistNumber);
                  return (
                    <tr key={row.key} className="align-top" data-testid="dispatched-row">
                      <td className="py-2 px-3 pl-5 whitespace-nowrap text-slate-700">{fmtDate(row.dispatch.dispatchedAt || row.dispatch.statusAt)}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <div className="font-semibold text-slate-700">Picklist {row.picklistNumber}</div>
                        <div className="font-mono text-[11px] text-slate-500" data-testid="dispatch-picklist-reference">{ref}</div>
                      </td>
                      <td className="py-2 px-3"><SkuCell line={row.line} /></td>
                      <td className="py-2 px-3"><ArrivalCell label={row.arrival.label} indentNumber={row.arrival.indentNumber} /></td>
                      <td className="py-2 px-3 text-right tabular-nums font-bold text-emerald-700">{row.dispatch.quantity}</td>
                      <td className="py-2 px-3 text-right tabular-nums text-slate-800">{row.remainingAfter}</td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span className="text-xs font-semibold text-slate-700">{row.dispatch.status}</span>
                        {canManage && row.dispatch.status === "Dispatched" && p && p.status === "Dispatched" && (
                          <button
                            type="button"
                            disabled={paused || busyKey === p.key}
                            onClick={() => markDelivered(p)}
                            className="ml-2 text-xs font-bold text-primary-700 hover:underline disabled:opacity-50"
                          >
                            {busyKey === p.key ? <Loader2 size={12} className="inline animate-spin" /> : "Mark delivered"}
                          </button>
                        )}
                      </td>
                      <td className="py-2 px-3 pr-5">
                        {p && (
                          <PicklistLinks
                            id={`done:${row.key}`}
                            label={ref}
                            onView={onViewPicklist ? () => onViewPicklist(p) : null}
                            onDownload={onDownloadPicklist ? () => onDownloadPicklist(p) : null}
                            downloading={downloading}
                            setDownloading={setDownloading}
                          />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {confirming && (
        <Modal
          isOpen
          size="md"
          onClose={() => { if (!busyKey) setConfirming(null); }}
          title={confirming.kind === "picklist" ? `Dispatch ${reference(confirming.picklist)}` : "Dispatch selected material"}
        >
          <div className="flex flex-col gap-4 text-sm">
            {confirming.kind === "picklist" ? (
              <p className="text-slate-600">
                {confirming.picklist.quantity} pcs across {confirming.picklist.skuCount} SKU{confirming.picklist.skuCount === 1 ? "" : "s"} move to <b>Dispatched</b>.
              </p>
            ) : (
              <div className="text-slate-600 flex flex-col gap-1">
                <p>
                  {selectionUnits} pcs move to <b>Dispatched</b> as {batchCount} dispatch{batchCount === 1 ? "" : "es"}, each with its own picklist number:
                </p>
                <ul className="text-xs list-disc pl-5">
                  {chosen.map((r) => <li key={r.key}><span className="font-mono">{r.line.skuCode}</span> × {selected[r.key]} from {r.arrival.label}</li>)}
                </ul>
              </div>
            )}
            <p className="text-xs text-slate-500">Stock is not deducted again — it left inventory when the PO was raised.</p>
            <label className="flex flex-col gap-1 text-xs font-semibold text-slate-600">
              Dispatch date
              <input
                type="date"
                value={confirming.date}
                max={istYmd()}
                onChange={(e) => setConfirming((c) => ({ ...c, date: e.target.value }))}
                className="w-48 px-3 py-1.5 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500"
              />
            </label>
            {confirming.error && <p className="text-xs font-semibold text-red-600" role="alert">{confirming.error}</p>}
            <div className="flex justify-end gap-2">
              <ERPButton size="sm" variant="outline" onClick={() => setConfirming(null)} disabled={Boolean(busyKey)}>Back</ERPButton>
              <ERPButton size="sm" variant="primary" onClick={runConfirm} disabled={!confirming.date || Boolean(busyKey)}>
                {busyKey ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <Truck size={14} className="mr-1.5" />}
                Confirm dispatch
              </ERPButton>
            </div>
          </div>
        </Modal>
      )}

      {releasing && (
        <Modal isOpen size="md" onClose={() => { if (!busyKey) setReleasing(null); }} title={`Release ${reference(releasing.picklist)}?`}>
          <div className="flex flex-col gap-4 text-sm">
            <p className="text-slate-600">
              Its {releasing.picklist.quantity} pcs go back to <b>Ready to Dispatch</b>. No stock moves.
            </p>
            <input
              value={releasing.reason}
              onChange={(e) => setReleasing((c) => ({ ...c, reason: e.target.value }))}
              maxLength={300}
              placeholder="Reason (optional)"
              className="w-full px-3 py-1.5 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500"
            />
            {releasing.error && <p className="text-xs font-semibold text-red-600" role="alert">{releasing.error}</p>}
            <div className="flex justify-end gap-2">
              <ERPButton size="sm" variant="outline" onClick={() => setReleasing(null)} disabled={Boolean(busyKey)}>Keep it</ERPButton>
              <ERPButton size="sm" variant="danger" onClick={runRelease} disabled={Boolean(busyKey)}>Release</ERPButton>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};

export default DispatchWorkflowSection;
