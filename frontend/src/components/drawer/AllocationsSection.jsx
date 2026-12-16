import { useState } from "react";
import { PackageCheck, Receipt, Loader2, Pencil, AlertTriangle, Download, ClipboardList, Truck } from "lucide-react";
import { BOOKING_LIFECYCLE } from "../../constants/bookingLifecycle";
import { allocationBatches } from "../../utils/allocationBatches";
import {
  hasSplitBatches, isOverdue, forwardStages, picklistReference,
  originalBookingRows, originalBookingTotals, remainingQty,
} from "../../utils/tataDispatch";

const stageLabel = (key) => BOOKING_LIFECYCLE.find((s) => s.key === key)?.label || key || "—";
const fmtDate = (d) => new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
const fmtDateTime = (d) => new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const batchLabel = (batch) => (batch.kind === "split" ? `Partial Dispatch ${batch.number}` : `Inward allocation ${batch.number}`);
const allow = () => true;

/**
 * The Original Booking table's quantity columns, in order, each reading one
 * figure of lineBreakdown() (utils/tataDispatch.js): the server's own
 * arithmetic, so the table and the completion rule never disagree.
 * `optional` columns are shown only when some row has a non-zero value.
 */
const BOOKING_COLUMNS = [
  { key: "booked", label: "Booked", title: "What the customer ordered. Never changes as partial dispatches go out.", of: (b) => b.bookedQty },
  { key: "confirmed", label: "Confirmed", title: "Reserved from stock for this booking. Only confirmed units can go on a partial dispatch.", of: (b) => b.reservedQty },
  { key: "pendingIndent", label: "Pending indent", title: "Still on the booking's indent: not in stock yet, so not yet eligible.", of: (b) => b.pendingIndentQty, tone: "text-amber-700", optional: true },
  { key: "onPicklists", label: "On picklists", title: "On a partial picklist that has not been dispatched yet.", of: (b) => b.onPicklistQty, tone: "text-primary-700" },
  { key: "dispatched", label: "Dispatched", title: "Out on a dispatched or delivered partial picklist.", of: (b) => b.dispatchedQty, tone: "text-emerald-700" },
  { key: "remaining", label: "Remaining", title: "Still to be dispatched: everything booked that has not gone out yet, including units still on the indent.", of: remainingQty, tone: "text-slate-900 font-bold" },
  { key: "unallocated", label: "Unallocated", title: "Confirmed and on no picklist yet: what the next partial dispatch can take.", of: (b) => b.unallocatedQty },
];

/**
 * A BOOKING'S ALLOCATIONS, under its line items — two kinds, kept apart:
 *
 *   • INWARD ALLOCATIONS. A line short of stock at booking time keeps its
 *     remainder on the booking's indent. When stock arrives, everything it
 *     covers for this booking in one run — however many indents and SKUs — is
 *     ONE inward allocation: one number, one status, one pick list. These ADD
 *     to the line's confirmed quantity.
 *   • PARTIAL DISPATCHES (Tata). The booking's full quantity was reserved at
 *     booking; each partial picklist carves a piece of that reservation off to
 *     dispatch on its own date. These are drawn FROM the confirmed quantity and
 *     never move stock: cancelling one returns its units to this booking, not
 *     to general inventory.
 *
 * Each kind is numbered on its own (utils/allocationBatches.js).
 *
 * A booking on partial dispatch reads as TWO TABLES:
 *   1. ORIGINAL BOOKING: every SKU as booked (including any booked entirely on
 *      the indent), with booked, confirmed, on-picklist, dispatched, remaining
 *      and unallocated quantities and their totals. The booked quantities never
 *      change; this is what "is this booking finished?" is answered from.
 *   2. PARTIAL DISPATCHES: one row per SKU on each partial picklist, grouped by
 *      picklist: its reference, quantities, dispatch date, status and picklist.
 * Inward allocations on such a booking keep their own blocks underneath.
 *
 * Shared by the customer's Booking History drawer and the sales desk drawer.
 * Each passes its lines in this shape:
 *   { lineId, skuCode, productName, bookedQty, confirmedQty, pendingQty, status, allocations }
 *
 * Renders nothing when no line has an allocation (unless `showBeforePicklists`).
 *
 * @param {Function} [onStatusChange] (batch, status) => Promise<{success}>.
 *        Omitted for readers who may not move it; they see the stage as text.
 *        A partial picklist is only offered its current and later stages — the
 *        server refuses a backward move.
 * @param {Function} [onViewPicklist] (batch). Omitted when there is no document
 *        to show yet (the customer's copy needs a raised PO).
 * @param {Function} [onDownloadPicklist] (batch) => Promise. A partial
 *        picklist's PDF, straight from its row.
 * @param {Function} [onCancelAllocation] (line, allocation). Omitted for readers
 *        who may not cancel; offered only on an allocation still at its first
 *        stage, which is the only one the server will cancel.
 * @param {Function} [canCancelAllocation] (allocation) => boolean. The two kinds
 *        are cancelled under different permissions; this says which ones this
 *        reader may. Defaults to every one `onCancelAllocation` covers.
 * @param {Function} [onEditPicklist] (batch). Partial picklists only, offered
 *        while every unit on it is still at its first stage.
 * @param {boolean}  [partialDispatch] The booking is delivered by partial
 *        picklists (a Tata customer's). Defaults to "has a live one".
 * @param {object}   [indentBySku] { [skuCode]: units still open on the indent }.
 * @param {object[]} [indentOnlyLines] SKUs booked entirely on the indent, which
 *        have no line of their own: [{ skuCode, productName, quantity }].
 * @param {node}     [createAction] Shown in the Original Booking table's header:
 *        the desk's Create Partial Dispatch button (or why it is not offered yet).
 * @param {boolean}  [internal] Staff view: shows picklist remarks.
 * @param {string}   [orderId] The booking, for each partial picklist's reference.
 * @param {boolean}  [showBeforePicklists] For a partial-dispatch booking, show
 *        both tables even before its first picklist.
 * @param {Date}     [now] For the overdue flag; tests pin it.
 */
export const AllocationsSection = ({
  lines, onStatusChange, onViewPicklist, onDownloadPicklist, onCancelAllocation, canCancelAllocation = allow,
  onEditPicklist, partialDispatch, indentBySku, indentOnlyLines, createAction, internal = false, now, orderId,
  showBeforePicklists = false,
}) => {
  const [busy, setBusy] = useState(null);
  const [downloading, setDownloading] = useState(null);
  const withAllocations = (lines || []).filter((l) => l.allocations?.length);
  const partial = Boolean(partialDispatch) || hasSplitBatches(lines);

  // Partial dispatch: the whole original booking, SKU by SKU — including a
  // line not yet on any picklist, whose unallocated units are exactly what is
  // still to be scheduled.
  const bookingRows = partial ? originalBookingRows(lines, { indentBySku, indentOnlyLines }) : [];
  const nothingScheduled = withAllocations.length === 0;
  if (nothingScheduled && !(partial && showBeforePicklists && bookingRows.length > 0)) return null;

  const batches = allocationBatches(withAllocations);
  const at = now || new Date();

  const change = async (batch, status) => {
    setBusy(batch.key);
    await onStatusChange(batch, status);
    setBusy(null);
  };
  const download = async (batch) => {
    setDownloading(batch.key);
    try {
      await onDownloadPicklist(batch);
    } finally {
      setDownloading(null);
    }
  };

  const statusControl = (batch, label, split) => {
    // A picklist cancelled on its own carries `cancelledAt`; one released
    // with its whole booking does not.
    const cancelledAlone = batch.entries.every(({ allocation }) => allocation.cancelledAt);
    const stages = split && batch.status !== "mixed" ? forwardStages(batch.status) : BOOKING_LIFECYCLE;
    if (batch.status === "Cancelled") {
      return (
        <span className="text-xs font-semibold text-red-600">
          {!split
            ? "Cancelled — stock released"
            : cancelledAlone ? "Cancelled — returned to this booking" : "Cancelled with the booking"}
        </span>
      );
    }
    if (onStatusChange) {
      return (
        <span className="inline-flex items-center gap-1.5">
          <select
            value={batch.status === "mixed" ? "" : batch.status}
            disabled={busy === batch.key}
            onChange={(e) => change(batch, e.target.value)}
            aria-label={`Status of ${label.toLowerCase()}`}
            className="text-xs font-semibold border border-slate-300 rounded-lg px-2 py-1 bg-white outline-none focus:border-primary-500"
          >
            {batch.status === "mixed" && <option value="" disabled>Mixed — choose…</option>}
            {stages.map((s) => (
              <option key={s.key} value={s.key}>{s.label}</option>
            ))}
          </select>
          {busy === batch.key && <Loader2 size={12} className="animate-spin text-slate-400" />}
        </span>
      );
    }
    return (
      <span className="text-xs font-semibold text-slate-700">
        {batch.status === "mixed" ? "Mixed" : stageLabel(batch.status)}
      </span>
    );
  };

  const overdueBadge = (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-red-50 border border-red-200 text-[10px] font-bold text-red-700 uppercase tracking-wide">
      <AlertTriangle size={10} aria-hidden="true" /> Overdue
    </span>
  );

  // One block per batch: how every inward allocation reads, and how a partial
  // picklist reads on a booking no longer on partial dispatch.
  const renderBlock = (batch) => {
    const split = batch.kind === "split";
    const label = batchLabel(batch);
    const overdue = split && batch.entries.some(({ allocation }) => isOverdue(allocation, at));
    // Every unit still at its first stage: the only state the server
    // lets a picklist be edited in.
    const editable = split && onEditPicklist && batch.status === "PO Received";
    return (
      <div key={batch.key} className="px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
          <div>
            <p className="text-sm font-bold text-slate-800 flex flex-wrap items-center gap-2">
              {label}
              {overdue && overdueBadge}
            </p>
            <p className="text-[11px] text-slate-500">
              {fmtDate(batch.at)} · {batch.quantity} pcs across {batch.skuCount} SKU{batch.skuCount === 1 ? "" : "s"}
              {split && batch.requestedDispatchDate && (
                <> · dispatch by <b className={overdue ? "text-red-700" : "text-slate-700"}>{fmtDate(batch.requestedDispatchDate)}</b></>
              )}
            </p>
            {split && (
              <p className="text-[11px] text-slate-500">
                {picklistReference(orderId, batch.number) && (
                  <span className="font-mono font-semibold text-slate-700" data-testid="picklist-reference">
                    {picklistReference(orderId, batch.number)}
                  </span>
                )}
                {" "}Created {fmtDateTime(batch.at)}{batch.createdByName ? ` by ${batch.createdByName}` : ""}
              </p>
            )}
            {internal && batch.remarks && (
              <p className="text-[11px] text-slate-500 italic max-w-md">“{batch.remarks}”</p>
            )}
          </div>
          <div className="flex items-center gap-3">
            {statusControl(batch, label, split)}
            {editable && (
              <button
                type="button"
                onClick={() => onEditPicklist(batch)}
                className="inline-flex items-center gap-1 text-xs font-bold text-slate-700 hover:underline whitespace-nowrap"
              >
                <Pencil size={12} /> Edit
              </button>
            )}
            {onViewPicklist ? (
              <button
                type="button"
                onClick={() => onViewPicklist(batch)}
                className="inline-flex items-center gap-1 text-xs font-bold text-primary-700 hover:underline whitespace-nowrap"
              >
                <Receipt size={12} /> View picklist
              </button>
            ) : (
              <span className="text-[11px] text-slate-400 whitespace-nowrap">picklist after PO</span>
            )}
          </div>
        </div>

        {/* Which SKU (and, for an inward allocation, which indent) each unit is. */}
        <div className="overflow-x-auto -mx-5 px-5">
          <table className="w-full min-w-120 text-sm whitespace-nowrap">
            <thead className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">
              <tr className="border-b border-slate-100">
                <th className="py-1.5 pr-4 text-left">SKU</th>
                <th className="py-1.5 px-4 text-left">{split ? "Status" : "From indent"}</th>
                <th className="py-1.5 pl-4 text-right">{split ? "Qty on picklist" : "Qty allocated"}</th>
                {onCancelAllocation && <th className="py-1.5 pl-4"><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {batch.entries.map(({ line, allocation }) => {
                const cancelled = allocation.status === "Cancelled";
                const cancellable = !cancelled && (allocation.status || "PO Received") === "PO Received"
                  && canCancelAllocation(allocation);
                return (
                  <tr key={`${line.lineId || line.skuCode}:${allocation.seq}`} className={cancelled ? "text-slate-400" : ""}>
                    <td className={`py-2 pr-4 font-mono font-semibold ${cancelled ? "line-through" : "text-slate-700"}`}>{line.skuCode}</td>
                    <td className="py-2 px-4 text-slate-600">
                      {!cancelled && (split ? stageLabel(allocation.status || "PO Received") : (allocation.indentNumber || "—"))}
                      {cancelled && (
                        <>
                          {!split && <span className="line-through text-slate-400">{allocation.indentNumber || "—"}</span>}
                          <span
                            className={`${split ? "" : "ml-2 "}text-[11px] font-semibold text-red-600 no-underline`}
                            title={allocation.cancellationReason || undefined}
                          >
                            Cancelled{allocation.cancelledAt ? ` ${fmtDate(allocation.cancelledAt)}` : ""}
                            {!split
                              ? " · returned to indent"
                              : allocation.cancelledAt ? " · available for another picklist" : " · released with the booking"}
                          </span>
                        </>
                      )}
                    </td>
                    <td className={`py-2 pl-4 text-right font-bold ${cancelled ? "line-through text-slate-400" : "text-emerald-700"}`}>{allocation.quantity}</td>
                    {onCancelAllocation && (
                      <td className="py-2 pl-4 text-right">
                        {cancellable && (
                          <button
                            type="button"
                            onClick={() => onCancelAllocation(line, allocation)}
                            className="text-xs font-bold text-red-600 hover:underline"
                          >
                            Cancel
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  /* ── NOT ON PARTIAL DISPATCH: inward allocations only, as they always read ── */
  if (!partial) {
    const hasSplit = batches.some((b) => b.kind === "split");
    const hasInward = batches.some((b) => b.kind === "inward");
    const title = hasSplit && hasInward
      ? "Partial Dispatch History & Inward Allocations"
      : hasSplit ? "Partial Dispatch History" : "Indent-to-Booking Allocations";
    const subtitle = hasSplit
      ? "picklists drawn from this booking's reserved quantity — no stock moves until each is dispatched"
      : "stock that arrived later against this booking's indent";

    return (
      <div className="bg-white border border-emerald-200 rounded-xl shadow-sm">
        <div className="px-5 py-4 border-b border-emerald-100 flex flex-wrap items-center gap-x-2 gap-y-1">
          <PackageCheck size={18} className="text-emerald-600" />
          <h3 className="text-sm font-bold text-slate-800">{title}</h3>
          <span className="text-[11px] text-slate-500">{subtitle}</span>
        </div>

        {/* Per SKU: where its booked quantity stands. */}
        <div className="px-5 py-3 border-b border-slate-100 flex flex-col gap-1.5">
          {withAllocations.map((line) => {
            // A cancelled allocation went back to stock and to its indent: it is
            // history, not part of what this line holds.
            const allocated = line.allocations
              .filter((a) => a.status !== "Cancelled")
              .reduce((n, a) => n + (a.quantity || 0), 0);
            const initial = (line.confirmedQty || 0) - allocated;
            return (
              <div key={line.lineId || line.skuCode} className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-mono text-sm font-bold text-slate-800">{line.skuCode}</span>
                <span className="text-xs text-slate-500 flex flex-wrap gap-x-4 gap-y-1">
                  <span>Booked <b className="text-slate-700">{line.bookedQty ?? "—"}</b></span>
                  <span>Initially confirmed <b className="text-slate-700">{initial}</b></span>
                  <span>Allocated <b className="text-emerald-700">{allocated}</b></span>
                  <span>Pending indent <b className="text-amber-600">{line.pendingQty || 0}</b></span>
                </span>
              </div>
            );
          })}
        </div>

        <div className="divide-y divide-slate-100">{batches.map(renderBlock)}</div>
      </div>
    );
  }

  /* ── ON PARTIAL DISPATCH: the original booking, then its partial dispatches ── */
  const totals = originalBookingTotals(bookingRows);
  const columns = BOOKING_COLUMNS.filter((c) => !c.optional || bookingRows.some((r) => c.of(r.breakdown) > 0));
  const splitBatches = batches.filter((b) => b.kind === "split");
  const inwardBatches = batches.filter((b) => b.kind === "inward");
  const th = "py-2 px-3 text-right";

  return (
    <div className="flex flex-col gap-6">
      {/* TABLE 1 — ORIGINAL BOOKING. Left out only when every line was
          cancelled: what they held went back to stock with them. */}
      {bookingRows.length > 0 && (
        <div className="bg-white border border-emerald-200 rounded-xl shadow-sm" data-testid="original-booking">
          <div className="px-5 py-4 border-b border-emerald-100 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <ClipboardList size={18} className="text-emerald-600" />
              <h3 className="text-sm font-bold text-slate-800">Original Booking</h3>
              <span className="text-[11px] text-slate-500">
                as booked: these quantities never change; each partial dispatch is drawn from the confirmed units
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-xs text-slate-600 whitespace-nowrap" data-testid="dispatch-progress">
                <b className="text-emerald-700">{totals.dispatched}</b> of <b className="text-slate-800">{totals.booked}</b> dispatched
              </span>
              {createAction}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-160 text-sm whitespace-nowrap">
              <thead className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">
                <tr className="border-b border-slate-100">
                  <th className="py-2 pl-5 pr-3 text-left">Product / SKU</th>
                  {columns.map((c, i) => (
                    <th key={c.key} className={`${th} ${i === columns.length - 1 ? "pr-5" : ""}`} title={c.title}>{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {bookingRows.map((row) => (
                  <tr key={row.key} data-testid="partial-summary">
                    <td className="py-2 pl-5 pr-3">
                      <div className="font-mono font-semibold text-slate-800">{row.skuCode}</div>
                      {row.productName && (
                        <div className="text-[11px] text-slate-500 truncate max-w-56" title={row.productName}>{row.productName}</div>
                      )}
                      {row.indentOnly && (
                        <div className="text-[10px] font-bold text-amber-700 uppercase tracking-wide">Booked on indent</div>
                      )}
                    </td>
                    {columns.map((c, i) => (
                      <td
                        key={c.key}
                        className={`py-2 px-3 text-right tabular-nums ${c.tone || "text-slate-700"} ${i === columns.length - 1 ? "pr-5" : ""}`}
                      >
                        {c.of(row.breakdown)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-slate-200 bg-slate-50/60 font-bold" data-testid="original-booking-total">
                  <td className="py-2 pl-5 pr-3 text-[11px] uppercase tracking-wide text-slate-500">
                    Total · {bookingRows.length} SKU{bookingRows.length === 1 ? "" : "s"}
                  </td>
                  {columns.map((c, i) => (
                    <td
                      key={c.key}
                      className={`py-2 px-3 text-right tabular-nums ${c.tone || "text-slate-800"} ${i === columns.length - 1 ? "pr-5" : ""}`}
                    >
                      {totals[c.key]}
                    </td>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* TABLE 2 — PARTIAL DISPATCHES: one row per SKU on each picklist,
          grouped by picklist (one tbody each). */}
      <div className="bg-white border border-primary-200 rounded-xl shadow-sm" data-testid="partial-dispatches">
        <div className="px-5 py-4 border-b border-primary-100 flex flex-wrap items-center gap-x-2 gap-y-1">
          <Truck size={18} className="text-primary-600" />
          <h3 className="text-sm font-bold text-slate-800">Partial Dispatches</h3>
          <span className="text-[11px] text-slate-500">
            {internal
              ? "each partial picklist drawn from this booking, with its own reference, date and status. No stock moves when one is created"
              : "each dispatch of this booking, with its own reference, date and status"}
          </span>
        </div>
        {splitBatches.length === 0 ? (
          <p className="px-5 py-4 text-xs text-slate-500">No partial dispatch created yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-180 text-sm">
              <thead className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">
                <tr className="border-b border-slate-100">
                  <th className="py-2 pl-5 pr-3 text-left">Dispatch</th>
                  <th className="py-2 px-3 text-left">Product / SKU</th>
                  <th className="py-2 px-3 text-right">Qty</th>
                  <th className="py-2 px-3 text-left">Dispatch date</th>
                  <th className="py-2 px-3 text-left">Status</th>
                  <th className={`py-2 px-3 text-left ${onCancelAllocation ? "" : "pr-5"}`}>Picklist</th>
                  {onCancelAllocation && <th className="py-2 pl-3 pr-5"><span className="sr-only">Actions</span></th>}
                </tr>
              </thead>
              {splitBatches.map((batch) => {
                const label = batchLabel(batch);
                const reference = picklistReference(orderId, batch.number);
                const overdue = batch.entries.some(({ allocation }) => isOverdue(allocation, at));
                const editable = onEditPicklist && batch.status === "PO Received";
                const live = batch.status !== "Cancelled";
                const span = batch.entries.length;
                return (
                  <tbody key={batch.key} className="border-b border-slate-100 last:border-b-0">
                    {batch.entries.map(({ line, allocation }, i) => {
                      const cancelled = allocation.status === "Cancelled";
                      const cancellable = !cancelled && (allocation.status || "PO Received") === "PO Received"
                        && canCancelAllocation(allocation);
                      return (
                        <tr key={`${line.lineId || line.skuCode}:${allocation.seq}`} className="align-top">
                          {i === 0 && (
                            <td rowSpan={span} className="py-3 pl-5 pr-3">
                              <p className="font-bold text-slate-800 flex flex-wrap items-center gap-2 whitespace-nowrap">
                                <span>{label}</span>
                                {overdue && overdueBadge}
                              </p>
                              {reference && (
                                <p className="font-mono text-[11px] font-semibold text-slate-700" data-testid="picklist-reference">
                                  {reference}
                                </p>
                              )}
                              <p className="text-[11px] text-slate-500">
                                Created {fmtDateTime(batch.at)}{batch.createdByName ? ` by ${batch.createdByName}` : ""}
                              </p>
                              <p className="text-[11px] text-slate-500">
                                {batch.quantity} pcs across {batch.skuCount} SKU{batch.skuCount === 1 ? "" : "s"}
                              </p>
                              {internal && batch.remarks && (
                                <p className="text-[11px] text-slate-500 italic max-w-56">“{batch.remarks}”</p>
                              )}
                              {editable && (
                                <button
                                  type="button"
                                  onClick={() => onEditPicklist(batch)}
                                  className="mt-1 inline-flex items-center gap-1 text-xs font-bold text-slate-700 hover:underline whitespace-nowrap"
                                >
                                  <Pencil size={12} /> Edit
                                </button>
                              )}
                            </td>
                          )}
                          <td className="py-3 px-3">
                            <div className={`font-mono font-semibold ${cancelled ? "line-through text-slate-400" : "text-slate-700"}`}>{line.skuCode}</div>
                            {line.productName && (
                              <div className="text-[11px] text-slate-500 truncate max-w-56" title={line.productName}>{line.productName}</div>
                            )}
                            {cancelled && (
                              <div className="text-[11px] font-semibold text-red-600" title={allocation.cancellationReason || undefined}>
                                Cancelled{allocation.cancelledAt ? ` ${fmtDate(allocation.cancelledAt)}` : ""}
                                {allocation.cancelledAt ? " · available for another picklist" : " · released with the booking"}
                              </div>
                            )}
                          </td>
                          <td className={`py-3 px-3 text-right font-bold tabular-nums ${cancelled ? "line-through text-slate-400" : "text-emerald-700"}`}>
                            {allocation.quantity}
                          </td>
                          {i === 0 && (
                            <>
                              <td rowSpan={span} className="py-3 px-3 whitespace-nowrap" data-testid="dispatch-date">
                                {batch.requestedDispatchDate
                                  ? <span className={overdue ? "font-semibold text-red-700" : "text-slate-700"}>{fmtDate(batch.requestedDispatchDate)}</span>
                                  : <span className="text-slate-400">—</span>}
                              </td>
                              <td rowSpan={span} className="py-3 px-3 whitespace-nowrap">
                                {statusControl(batch, label, true)}
                              </td>
                              <td rowSpan={span} className={`py-3 px-3 ${onCancelAllocation ? "" : "pr-5"}`}>
                                {!live ? (
                                  <span className="text-[11px] text-slate-400">—</span>
                                ) : onViewPicklist || onDownloadPicklist ? (
                                  <span className="flex flex-col items-start gap-1">
                                    {onViewPicklist && (
                                      <button
                                        type="button"
                                        onClick={() => onViewPicklist(batch)}
                                        className="inline-flex items-center gap-1 text-xs font-bold text-primary-700 hover:underline whitespace-nowrap"
                                      >
                                        <Receipt size={12} /> View picklist
                                      </button>
                                    )}
                                    {onDownloadPicklist && (
                                      <button
                                        type="button"
                                        onClick={() => download(batch)}
                                        disabled={downloading === batch.key}
                                        aria-label={`Download ${reference || label} picklist`}
                                        className="inline-flex items-center gap-1 text-xs font-bold text-slate-700 hover:underline whitespace-nowrap disabled:opacity-50"
                                      >
                                        {downloading === batch.key
                                          ? <Loader2 size={12} className="animate-spin" />
                                          : <Download size={12} />} Download
                                      </button>
                                    )}
                                  </span>
                                ) : (
                                  <span className="text-[11px] text-slate-400 whitespace-nowrap">picklist after PO</span>
                                )}
                              </td>
                            </>
                          )}
                          {onCancelAllocation && (
                            <td className="py-3 pl-3 pr-5 text-right">
                              {cancellable && (
                                <button
                                  type="button"
                                  onClick={() => onCancelAllocation(line, allocation)}
                                  className="text-xs font-bold text-red-600 hover:underline"
                                >
                                  Cancel
                                </button>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                );
              })}
            </table>
          </div>
        )}
      </div>

      {/* Stock that arrived later against this booking's indent: it ADDED to
          the confirmed quantities above, and keeps its own blocks. */}
      {inwardBatches.length > 0 && (
        <div className="bg-white border border-emerald-200 rounded-xl shadow-sm">
          <div className="px-5 py-4 border-b border-emerald-100 flex flex-wrap items-center gap-x-2 gap-y-1">
            <PackageCheck size={18} className="text-emerald-600" />
            <h3 className="text-sm font-bold text-slate-800">Indent-to-Booking Allocations</h3>
            <span className="text-[11px] text-slate-500">stock that arrived later against this booking's indent, added to its confirmed quantity</span>
          </div>
          <div className="divide-y divide-slate-100">{inwardBatches.map(renderBlock)}</div>
        </div>
      )}
    </div>
  );
};

export default AllocationsSection;
