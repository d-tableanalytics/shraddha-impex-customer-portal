import { useMemo, useState } from "react";
import { Plus, Send, Save } from "lucide-react";
import toast from "react-hot-toast";
import { Modal } from "../ui/Modal";
import { ERPButton } from "../ui/ERPButton";
import { eligibleQty, istYmd, lineBreakdown } from "../../utils/tataDispatch";
import { customerNameOf, companyNameOf } from "../../utils/bookingParty";

/**
 * Partial picklists — bookings delivered by partial dispatch (Tata).
 *
 * The booking's full quantity was reserved at confirmation; this is where
 * staff carve a piece of it off to dispatch now, on its own date, leaving the
 * rest reserved for the next one — and where an unprocessed picklist is
 * corrected (quantity, date, remarks). See backend/modules/sales/
 * partialPicklist.service.js for the rule this is a front end for.
 *
 * Every figure is computed from the booking already in hand with the same
 * arithmetic the server uses (utils/tataDispatch.js), and recomputed on every
 * keystroke: what stays unallocated after this picklist is shown as the
 * quantity is typed. The server re-checks everything on submit, inside a
 * transaction, so a stale figure can only produce a refused request, never an
 * oversold one.
 */

const num = (v) => {
  const n = Number(v);
  return v === "" || v === undefined || !Number.isFinite(n) ? 0 : n;
};

/**
 * The generate / edit form.
 *
 * @param {object}   props.booking   The sales-desk booking (lines named `id`).
 * @param {object}   [props.batch]   From allocationBatches(): edit this picklist.
 *        Absent: generate a new one.
 * @param {object}   [props.indentBySku] { [skuCode]: units still open on the indent }.
 * @param {Function} props.onSubmit  (payload) => Promise<{success, error?, data?}>.
 *        Generate: { lines, requestedDispatchDate, remarks }.
 *        Edit:     { at, lines, requestedDispatchDate, remarks } ('' clears remarks).
 * @param {Function} props.onClose
 */
export const PartialPicklistModal = ({ booking, batch = null, indentBySku, onSubmit, onClose }) => {
  const editing = Boolean(batch);

  // Generate: every live line with something left to schedule, with its full
  // breakdown. Edit: the SKUs on this picklist, each able to rise as far as its
  // line still has unallocated.
  const rows = useMemo(() => {
    if (editing) {
      return batch.entries
        .filter(({ allocation }) => allocation.status !== "Cancelled")
        .map(({ line, allocation }) => {
          const current = allocation.quantity || 0;
          return {
            lineId: line.lineId ?? line.id,
            skuCode: line.skuCode,
            productName: line.productName || null,
            current,
            max: current + eligibleQty(line),
          };
        });
    }
    return (booking.lines || [])
      .filter((l) => l.status !== "Cancelled")
      .map((l) => {
        const b = lineBreakdown(l, { waitingOnIndent: indentBySku ? indentBySku[l.skuCode] || 0 : undefined });
        return {
          // The shaped sales booking names a line's id `id`, not `lineId`.
          lineId: l.lineId ?? l.id,
          skuCode: l.skuCode,
          productName: l.productName || null,
          booked: b.bookedQty,
          confirmed: b.reservedQty,
          pendingIndent: b.pendingIndentQty,
          dispatched: b.dispatchedQty,
          onPicklists: b.onPicklistQty,
          current: 0,
          max: b.unallocatedQty,
        };
      })
      .filter((r) => r.max > 0);
  }, [editing, batch, booking.lines, indentBySku]);

  const [date, setDate] = useState(editing && batch.requestedDispatchDate ? istYmd(batch.requestedDispatchDate) : istYmd());
  const [remarks, setRemarks] = useState(editing ? batch.remarks || "" : "");
  const [qtyByLine, setQtyByLine] = useState(() => (
    editing ? Object.fromEntries(rows.map((r) => [r.lineId, String(r.current)])) : {}
  ));
  // Generate: which SKU lines go on this picklist. Typing a quantity selects
  // the line; unticking it leaves it off whatever its box says.
  const [picked, setPicked] = useState(() => (editing ? Object.fromEntries(rows.map((r) => [r.lineId, true])) : {}));
  const [busy, setBusy] = useState(false);

  const setQty = (lineId, value) => {
    setQtyByLine((m) => ({ ...m, [lineId]: value }));
    if (!editing) setPicked((m) => ({ ...m, [lineId]: num(value) > 0 }));
  };
  const takeAll = (r) => setQty(r.lineId, String(r.max));
  const togglePick = (r, on) => {
    setPicked((m) => ({ ...m, [r.lineId]: on }));
    if (on && !num(qtyByLine[r.lineId])) setQtyByLine((m) => ({ ...m, [r.lineId]: String(r.max) }));
  };
  const allPicked = rows.length > 0 && rows.every((r) => picked[r.lineId] && num(qtyByLine[r.lineId]) === r.max);
  const selectAllEligible = () => {
    if (allPicked) {
      setPicked({});
      setQtyByLine({});
      return;
    }
    setPicked(Object.fromEntries(rows.map((r) => [r.lineId, true])));
    setQtyByLine(Object.fromEntries(rows.map((r) => [r.lineId, String(r.max)])));
  };

  // Live: what each line, and the whole picklist, comes to as it is typed.
  const live = rows.map((r) => {
    const included = editing || Boolean(picked[r.lineId]);
    const quantity = included ? num(qtyByLine[r.lineId]) : 0;
    return { row: r, included, quantity, remaining: r.max - quantity };
  });
  const chosen = live.filter((e) => (editing ? true : e.included && e.quantity > 0));
  const units = chosen.reduce((n, e) => n + e.quantity, 0);
  const remainingAfter = live.reduce((n, e) => n + Math.max(0, e.remaining), 0);
  const over = live.some((e) => e.remaining < 0);

  const submit = async () => {
    if (!date) { toast.error("Enter the requested dispatch date."); return; }
    if (!chosen.length) { toast.error("Select at least one SKU and enter its quantity."); return; }
    for (const { row, quantity } of chosen) {
      if (!Number.isInteger(quantity) || quantity < 1) {
        toast.error(editing
          ? `${row.skuCode}: enter at least 1 — cancel the picklist line to take it off entirely.`
          : `${row.skuCode}: enter a whole number of units.`);
        return;
      }
      if (quantity > row.max) {
        toast.error(`${row.skuCode}: only ${row.max} unit(s) can go on this picklist.`);
        return;
      }
    }
    setBusy(true);
    const lines = chosen.map(({ row, quantity }) => ({ lineId: row.lineId, quantity }));
    const res = await onSubmit(editing
      ? { at: batch.at, lines, requestedDispatchDate: date, remarks: remarks.trim() }
      : { lines, requestedDispatchDate: date, remarks: remarks.trim() || undefined });
    setBusy(false);
    if (res.success) {
      if (editing) {
        toast.success(res.data?.changed === false ? "Nothing changed." : `Partial Dispatch ${batch.number} updated.`);
      } else {
        const ref = res.data?.reference ? ` ${res.data.reference}` : "";
        toast.success(`Partial picklist${ref} generated: ${chosen.map((c) => `${c.row.skuCode} x${c.quantity}`).join(", ")}.`);
      }
      onClose();
    } else {
      toast.error(res.error || (editing ? "The picklist could not be updated." : "The partial picklist could not be generated."));
    }
  };

  const title = editing
    ? `Edit Partial Dispatch ${batch.number} — ${booking.orderId}`
    : `Create partial dispatch — ${booking.orderId}`;
  const customer = customerNameOf(booking) || companyNameOf(booking);
  const th = "py-1.5 px-2 text-right";
  const qtyInput = "w-20 px-2 py-1 text-sm text-right border rounded-lg outline-none focus:ring-1";

  return (
    <Modal isOpen size={editing ? "lg" : "xl"} onClose={() => { if (!busy) onClose(); }} title={title}>
      <div className="flex flex-col gap-4">
        {/* Which booking this is drawn against. */}
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-600">
          <span>Booking <b className="text-slate-800">{booking.orderId}</b></span>
          <span>PO <b className="text-slate-800">{booking.poNumber || "—"}</b></span>
          {customer && <span>Customer <b className="text-slate-800">{customer}</b></span>}
        </div>
        <p className="text-xs text-slate-600 leading-relaxed -mt-1">
          {editing
            ? "Change the quantity of a SKU on this picklist, its dispatch date or its remarks. Lowering a quantity returns the difference to this booking for a later picklist; nothing goes back to general stock."
            : "Select the SKUs to dispatch and enter a quantity for each. The rest stays reserved against this booking for a later picklist. No stock moves until the picklist is dispatched — it left inventory when the PO was raised."}
        </p>

        {rows.length === 0 ? (
          <p className="text-sm text-slate-500">Every unit of this booking is already dispatched or on an active picklist.</p>
        ) : (
          <div className="overflow-x-auto -mx-1 px-1">
            <table className="w-full text-sm whitespace-nowrap">
              <thead className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">
                <tr className="border-b border-slate-100">
                  {!editing && (
                    <th className="py-1.5 pr-2 text-left w-8">
                      <input
                        type="checkbox"
                        aria-label="Select every eligible unit"
                        title="Select every eligible unit"
                        checked={allPicked}
                        disabled={busy}
                        onChange={selectAllEligible}
                      />
                    </th>
                  )}
                  <th className="py-1.5 pr-2 text-left">Product / SKU</th>
                  {editing ? (
                    <th className={th}>On picklist</th>
                  ) : (
                    <>
                      <th className={th} title="What the customer ordered">Booked</th>
                      <th className={th} title="Reserved from stock for this booking">Confirmed</th>
                      <th className={th}>Pending indent</th>
                      <th className={th}>Dispatched</th>
                      <th className={th} title="On a picklist not yet dispatched">On picklists</th>
                    </>
                  )}
                  <th className={th}>{editing ? "Up to" : "Eligible"}</th>
                  <th className={`${th} w-32`}>Quantity</th>
                  <th className={th} title="Still to be put on a picklist after this one">Remaining</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {live.map(({ row: r, included, remaining }) => (
                  <tr key={r.lineId} className={!editing && !included ? "text-slate-500" : ""}>
                    {!editing && (
                      <td className="py-2 pr-2">
                        <input
                          type="checkbox"
                          aria-label={`Include ${r.skuCode}`}
                          checked={Boolean(picked[r.lineId])}
                          disabled={busy}
                          onChange={(e) => togglePick(r, e.target.checked)}
                        />
                      </td>
                    )}
                    <td className="py-2 pr-2">
                      <div className="font-mono font-semibold text-slate-700">{r.skuCode}</div>
                      {r.productName && <div className="text-[11px] text-slate-500 truncate max-w-56" title={r.productName}>{r.productName}</div>}
                    </td>
                    {editing ? (
                      <td className="py-2 px-2 text-right text-slate-600">{r.current}</td>
                    ) : (
                      <>
                        <td className="py-2 px-2 text-right tabular-nums">{r.booked}</td>
                        <td className="py-2 px-2 text-right tabular-nums">{r.confirmed}</td>
                        <td className="py-2 px-2 text-right tabular-nums text-amber-700">{r.pendingIndent}</td>
                        <td className="py-2 px-2 text-right tabular-nums text-emerald-700">{r.dispatched}</td>
                        <td className="py-2 px-2 text-right tabular-nums text-primary-700">{r.onPicklists}</td>
                      </>
                    )}
                    <td className="py-2 px-2 text-right font-bold text-emerald-700 tabular-nums">{r.max}</td>
                    <td className="py-2 px-2 text-right">
                      <span className="inline-flex items-center gap-1">
                        <input
                          type="number"
                          min={editing ? 1 : 0}
                          max={r.max}
                          step={1}
                          disabled={busy}
                          aria-label={`Quantity for ${r.skuCode}`}
                          value={qtyByLine[r.lineId] ?? ""}
                          onChange={(e) => setQty(r.lineId, e.target.value)}
                          className={`${qtyInput} ${remaining < 0 ? "border-red-400 focus:ring-red-400" : "border-slate-300 focus:border-primary-500 focus:ring-primary-500"}`}
                        />
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => takeAll(r)}
                          className="text-[11px] font-bold text-primary-700 hover:underline"
                          aria-label={`All ${r.max} of ${r.skuCode}`}
                          title={`Put all ${r.max} on this picklist`}
                        >
                          All
                        </button>
                      </span>
                    </td>
                    <td
                      className={`py-2 px-2 text-right font-bold tabular-nums ${remaining < 0 ? "text-red-600" : "text-slate-700"}`}
                      data-testid={`remaining-${r.skuCode}`}
                    >
                      {remaining}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs" role="status">
          <span className="text-slate-600">On this picklist <b className="text-slate-800" data-testid="picklist-units">{units}</b> unit(s)</span>
          <span className="text-slate-600">Left unallocated after it <b className="text-slate-800" data-testid="remaining-after">{remainingAfter}</b></span>
          {over && <span className="font-semibold text-red-600">A quantity is above what is eligible.</span>}
        </div>

        <div className="flex flex-wrap gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">
              Requested dispatch date <span className="text-red-500">*</span>
            </span>
            <input
              type="date"
              required
              disabled={busy}
              value={date}
              onChange={(e) => setDate(e.target.value)}
              aria-label="Requested dispatch date"
              className="px-3 py-2 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 w-48"
            />
          </label>

          <label className="flex flex-col gap-1.5 flex-1 min-w-64">
            <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">Remarks / delivery instructions (optional)</span>
            <textarea
              rows={2}
              maxLength={500}
              disabled={busy}
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              aria-label="Remarks"
              placeholder="e.g. Deliver to the Pune plant, gate 3"
              className="px-3 py-2 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 resize-none"
            />
          </label>
        </div>

        <div className="flex justify-end gap-2">
          <ERPButton variant="outline" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </ERPButton>
          <ERPButton variant="primary" size="sm" onClick={submit} loading={busy} disabled={over || rows.length === 0}>
            {editing
              ? <><Save size={14} className="mr-1.5" /> Save changes</>
              : <><Send size={14} className="mr-1.5" /> Generate picklist</>}
          </ERPButton>
        </div>
      </div>
    </Modal>
  );
};

/**
 * "+ Create Partial Dispatch" — in the Partial Dispatches table's header on a
 * partial-dispatch booking. Always shown to whoever may create one, and
 * disabled (with the reason) until the PO is raised (`blockedReason`), while
 * the desk has unsaved line edits, or once nothing is left to schedule.
 * Nothing is ever created for the desk: this opens the form above, and only
 * submitting it generates the dispatch's own partial picklist.
 */
export const TataPartialPicklistButton = ({ booking, onGenerate, disabled, indentBySku, blockedReason = null }) => {
  const [open, setOpen] = useState(false);
  const anyEligible = (booking.lines || []).some((l) => l.status !== "Cancelled" && eligibleQty(l) > 0);

  return (
    <>
      <ERPButton
        variant="primary"
        size="sm"
        onClick={() => setOpen(true)}
        disabled={Boolean(blockedReason) || disabled || !anyEligible}
        title={blockedReason || (anyEligible
          ? (disabled ? "Save your changes first" : "Carve a partial dispatch out of this booking")
          : "Every unit is already dispatched or on an active picklist")}
      >
        <Plus size={16} className="mr-1.5" /> Create Partial Dispatch
      </ERPButton>
      {open && (
        <PartialPicklistModal booking={booking} indentBySku={indentBySku} onSubmit={onGenerate} onClose={() => setOpen(false)} />
      )}
    </>
  );
};

export default TataPartialPicklistButton;
