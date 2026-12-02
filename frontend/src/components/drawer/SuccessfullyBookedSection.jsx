import { CheckCircle2 } from "lucide-react";

import { CodeValue } from "../ui/CodeValue";
import { formatRupees } from "../../constants/pricing";
import { formatDisplayDate } from "../../utils/dateValue";

/**
 * ── SUCCESSFULLY BOOKED ────────────────────────────────────────────────────
 *
 * The stock this booking actually HOLDS, and nothing else.
 *
 * ---------------------------------------------------------------------------
 * WHY `confirmedQty` AND NOT THE LINE TOTAL
 * ---------------------------------------------------------------------------
 *
 * An order row carries two numbers: `confirmedQty`, the units stock covered and
 * the booking now holds, and `pendingQty`, the shortfall frozen onto the row at
 * confirmation. All Bookings above shows their SUM, because that is the line as
 * the customer ordered it and the figure the edit endpoint takes.
 *
 * This table shows `confirmedQty` alone. That is the whole point of it: the
 * desk asking "what have we actually got put away for this customer?" must get
 * an answer with no indent in it, because an indent is a promise and not stock.
 *
 * A line stock could not cover AT ALL therefore has NO row here — not a zero
 * row. Confirmation never wrote an order row for it (it is standalone, and
 * lives in Indents below), and a zero would read as "booked nothing" rather
 * than "not booked at all", which are different answers to the desk's question.
 *
 * ---------------------------------------------------------------------------
 * NO DOUBLE COUNT
 * ---------------------------------------------------------------------------
 *
 * Nothing in this table is in Indents below: `confirmedQty` is booked stock and
 * every row of Indents is open reservation. A partly-covered SKU appears in
 * both tables, but as its two DIFFERENT halves — the confirmed part here, the
 * shortfall there — and the two never overlap. Adding this table's total to the
 * Indents total is therefore the booking, counted once.
 *
 * `amount` is already rate x confirmedQty on the server, so the money column
 * needs no arithmetic of its own and cannot drift from the quantity beside it.
 */
export function SuccessfullyBookedSection({
  lines = [],
  showBoxNo = false,
  mayPrice = false,
}) {
  // Only rows that actually hold stock. A line whose confirmed quantity is 0
  // or absent is not "booked nothing", it is not booked — see above.
  const booked = lines.filter((l) => Number(l.confirmedQty) > 0);

  const totalQty = booked.reduce((n, l) => n + Number(l.confirmedQty || 0), 0);
  const rated = booked.filter((l) => l.amount != null);
  const amount = rated.reduce((n, l) => n + l.amount, 0);
  const unrated = booked.length - rated.length;

  // Columns before the quantity cell, for the footer's "Total" span: SKU,
  // MSIL, optionally Box No.
  const leadingCols = 2 + (showBoxNo ? 1 : 0);

  return (
    <div
      className="bg-white border border-emerald-200 rounded-xl shadow-sm overflow-hidden"
      data-testid="successfully-booked"
    >
      <div className="px-5 py-4 border-b border-emerald-100 bg-emerald-50/40 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <CheckCircle2 size={18} className="text-emerald-600" />
          <div>
            <h3 className="text-sm font-bold text-slate-800">Successfully Booked</h3>
            <p className="text-[11px] text-slate-500">
              {booked.length === 0
                ? "Nothing is booked from stock on this booking — it is entirely on indent."
                : `${booked.length} material(s) · ${totalQty} pc(s) held from stock. Indent quantities are excluded.`}
            </p>
          </div>
        </div>
        {mayPrice && rated.length > 0 && (
          <span className="text-base font-black text-slate-900 tabular-nums">
            {formatRupees(amount)}
          </span>
        )}
      </div>

      {booked.length > 0 && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                <tr>
                  {/* Headings are labels, not content: each is `nowrap` and the
                      narrow ones are sized, so auto-layout cannot pay for the
                      percentage columns by folding "Box No" onto two lines.
                      Matched to All Bookings above — the two tables show the
                      same columns and must line up with each other. */}
                  <th className="px-4 py-3 w-[30%] min-w-[140px] whitespace-nowrap">SKU / Product</th>
                  <th className="px-3 py-3 w-[20%] min-w-[124px] whitespace-nowrap">MSIL Code</th>
                  {showBoxNo && <th className="px-3 py-3 w-[88px] min-w-[88px] whitespace-nowrap">Box No</th>}
                  <th className="px-3 py-3 text-center w-[84px] min-w-[84px] whitespace-nowrap">Quantity</th>
                  <th className="px-3 py-3 min-w-[112px] whitespace-nowrap">Dispatch Date</th>
                  {mayPrice && (
                    <th className="px-3 py-3 text-right w-[124px] min-w-[124px] whitespace-nowrap">Price</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {booked.map((line, idx) => (
                  <tr key={line.id || `${line.skuCode}-${idx}`} className="align-top">
                    <td className="px-4 py-3">
                      <CodeValue value={line.skuCode} />
                      {line.productName && (
                        <div className="mt-1 text-slate-600">{line.productName}</div>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <CodeValue value={line.msilCode} tone="muted" />
                    </td>
                    {showBoxNo && (
                      <td className="px-3 py-3">
                        {line.boxNo ? (
                          <span className="font-mono font-bold text-slate-700">{line.boxNo}</span>
                        ) : (
                          <span className="text-slate-400" title="No box number mapped for this SKU">
                            &mdash;
                          </span>
                        )}
                      </td>
                    )}
                    {/*
                      The CONFIRMED quantity. Where the line was ordered for
                      more, the row says so underneath rather than leaving the
                      desk to wonder why this figure is short of the paper PO —
                      the balance is a row in Indents below.
                    */}
                    <td className="px-3 py-3 text-center font-bold text-emerald-700 tabular-nums">
                      {line.confirmedQty}
                      {Number(line.quantity) > Number(line.confirmedQty) && (
                        <p className="mt-1 text-[10px] font-semibold text-amber-600">
                          of {line.quantity} ordered
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap text-sm font-semibold text-slate-700">
                      {line.scheduledDate
                        ? formatDisplayDate(new Date(line.scheduledDate))
                        : <span className="font-normal text-slate-300">&mdash;</span>}
                    </td>
                    {mayPrice && (
                      <td className="px-3 py-3 text-right whitespace-nowrap align-top">
                        {line.unitPrice == null ? (
                          <span
                            className="text-[11px] font-semibold text-amber-600"
                            title="No rate for this SKU on the booking or in the product master."
                          >
                            Not rated
                          </span>
                        ) : (
                          <>
                            <div className="font-bold text-slate-800 tabular-nums">
                              {formatRupees(line.unitPrice)}
                            </div>
                            {line.amount != null && (
                              <div
                                className="text-[11px] text-slate-500 tabular-nums"
                                title={`${formatRupees(line.unitPrice)} x ${line.confirmedQty} confirmed pc(s)`}
                              >
                                {formatRupees(line.amount)}
                              </div>
                            )}
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-slate-50/60 border-t border-slate-200 text-sm">
                <tr>
                  <td colSpan={leadingCols} className="px-3 py-3 text-right font-bold text-slate-600">
                    Total
                  </td>
                  <td className="px-3 py-3 text-center font-black text-emerald-700 tabular-nums">
                    {totalQty}
                  </td>
                  <td className="px-5 py-3" />
                  {mayPrice && <td className="px-3 py-3" />}
                </tr>
              </tfoot>
            </table>
          </div>

          <div className="px-5 py-3 border-t border-emerald-100 bg-emerald-50/40 text-xs text-emerald-800">
            Booked stock only — quantities still on indent are listed in Indents below and are not
            counted here.
            {mayPrice && unrated > 0 && (
              <span className="font-semibold">
                {" "}{unrated} line(s) could not be rated, so the total above leaves them out.
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export default SuccessfullyBookedSection;
