import { Timer } from "lucide-react";

import { CodeValue } from "../ui/CodeValue";
import { HeldIndentStatus } from "./MsilSupply";
import { formatRupees } from "../../constants/pricing";

/**
 * ── INDENTS ────────────────────────────────────────────────────────────────
 *
 * The WHOLE open indent on this booking, in one table.
 *
 * ---------------------------------------------------------------------------
 * WHY THE TWO HALVES ARE BACK TOGETHER
 * ---------------------------------------------------------------------------
 *
 * The open indent has always had two kinds of line:
 *
 *   PARTIAL    — the shortfall on a SKU that All Bookings above DOES carry a
 *                row for. Stock covered some of it, not all.
 *   STANDALONE — a SKU stock could not cover AT ALL. Confirmation only writes
 *                an order row when `confirmedQty > 0`, so this one never became
 *                one. It exists purely as a reservation under the booking's
 *                `PI-` number and has no row in All Bookings.
 *
 * These were two separate tables on this screen. They were split apart because
 * one SKU listed in two tables reads as two reservations — but the split was
 * between PARTIAL and STANDALONE, which is a distinction about where a line's
 * OTHER half lives, not about the indent itself. A desk asking "what is this
 * customer still waiting for?" had to read two tables and add them up.
 *
 * So they are one table again, and the invariant that made the split safe is
 * kept explicitly instead: the `Type` column says which kind each row is, and
 * every row is in this table EXACTLY ONCE. `lines` is the server's own indent
 * line list (`openIndentLinesFor` in backend/utils/bookingJourney.js — the same
 * module that builds the confirmation email), so the two halves together are
 * the whole open indent, by construction and not by this screen's arithmetic.
 *
 * ---------------------------------------------------------------------------
 * NO DOUBLE COUNT WITH THE TABLES ABOVE
 * ---------------------------------------------------------------------------
 *
 * Nothing here is counted in Successfully Booked: that table is `confirmedQty`,
 * booked stock, and every row here is open reservation. On a partly-covered SKU
 * the two tables hold that line's two different halves.
 *
 * These are the LIVE reservations, not the `pendingQty` frozen onto the order
 * row at confirmation. The two diverge the moment stock arrives and auto-books
 * part of the indent, and only one of them may ever be totalled — adding both
 * would count the same units twice. See bookingTotals() in booking.shape.js.
 *
 * ---------------------------------------------------------------------------
 * BOOKING ID AND INDENT ID ON EVERY ROW
 * ---------------------------------------------------------------------------
 *
 * Both are constant down the table — one booking, one indent — and are shown
 * per row all the same, because the question this table answers for the desk is
 * "is this indent really against THIS booking?". An answer that has to be
 * carried down from a heading is an answer that gets carried down wrongly.
 *
 * `mayPrice` adds the rate, on the same permission the rest of the drawer uses.
 * `mayDecideIndent` keeps Convert / Cancel on a held line — the MSIL supply
 * decision, which the desk must not lose by a line moving between tables.
 */
export function IndentsSection({
  orderId,
  indentNumber,
  lines = [],
  mayPrice = false,
  mayDecideIndent = false,
  onDecided,
}) {
  const totalQty = lines.reduce((n, l) => n + (Number(l.quantity) || 0), 0);
  const rated = lines.filter((l) => l.amount != null);
  const amount = rated.reduce((n, l) => n + l.amount, 0);
  const unrated = lines.length - rated.length;
  const standaloneRows = lines.filter((l) => l.isStandalone);
  const partialQty = lines
    .filter((l) => !l.isStandalone)
    .reduce((n, l) => n + (Number(l.quantity) || 0), 0);
  const standaloneQty = standaloneRows.reduce((n, l) => n + (Number(l.quantity) || 0), 0);

  return (
    <div
      className="bg-white border border-amber-200 rounded-xl shadow-sm overflow-hidden"
      data-testid="indents"
    >
      <div className="px-5 py-4 border-b border-amber-100 bg-amber-50/40 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Timer size={18} className="text-amber-600" />
          <div>
            <h3 className="text-sm font-bold text-slate-800">
              Indents
              {indentNumber && (
                <span className="ml-2 font-mono text-xs font-bold text-slate-500">
                  {indentNumber}
                </span>
              )}
            </h3>
            {/*
              Counted over the rows this table ACTUALLY shows — all of them —
              and split so the desk can see which half is which without
              counting rows by eye.
            */}
            <p className="text-[11px] text-slate-500">
              {lines.length === 0
                ? "Nothing outstanding — stock covered this booking in full."
                : `${lines.length} material(s) · ${totalQty} pc(s) outstanding` +
                  (standaloneRows.length > 0 && partialQty > 0
                    ? ` — ${partialQty} pc short on booked line(s), ${standaloneQty} pc standalone`
                    : standaloneRows.length === 0
                      ? ` — short on line(s) in All Bookings above`
                      : " — every outstanding line is standalone")}
            </p>
          </div>
        </div>
        {mayPrice && rated.length > 0 && (
          <span className="text-base font-black text-slate-900 tabular-nums">
            {formatRupees(amount)}
          </span>
        )}
      </div>

      {lines.length > 0 && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                <tr>
                  {/* Headings are labels, not content — every one is `nowrap`,
                      and the narrow columns are sized so auto-layout cannot pay
                      for the percentage columns by folding a two-word heading
                      onto two lines. "Indent Quantity" is the widest label over
                      the narrowest data, so it carries its own min-width rather
                      than inheriting one from the digits beneath it. This table
                      sits inside `overflow-x-auto`, so when the drawer is too
                      narrow for nine columns it scrolls rather than crushes. */}
                  <th className="px-5 py-3 w-[13%] min-w-[130px] whitespace-nowrap">Booking ID</th>
                  <th className="px-5 py-3 w-[13%] min-w-[130px] whitespace-nowrap">Indent ID</th>
                  <th className="px-5 py-3 w-[18%] min-w-[150px] whitespace-nowrap">SKU / Product Code</th>
                  <th className="px-5 py-3 w-[14%] min-w-[130px] whitespace-nowrap">MSIL Code</th>
                  <th className="px-5 py-3 w-[18%] min-w-[150px] whitespace-nowrap">Product Name</th>
                  <th className="px-5 py-3 text-center w-[130px] min-w-[130px] whitespace-nowrap">Indent Quantity</th>
                  <th className="px-5 py-3 w-[110px] min-w-[110px] whitespace-nowrap">Type</th>
                  <th className="px-5 py-3 min-w-[120px] whitespace-nowrap">Status</th>
                  {mayPrice && <th className="px-5 py-3 text-right w-[130px] min-w-[130px] whitespace-nowrap">Price</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {lines.map((line) => (
                  <tr key={line.reservationId || line.skuCode} className="align-top">
                    <td className="px-5 py-3">
                      <CodeValue value={orderId} tone="muted" />
                    </td>
                    <td className="px-5 py-3">
                      <CodeValue value={line.indentNumber || indentNumber} tone="muted" />
                    </td>
                    <td className="px-5 py-3">
                      <CodeValue value={line.skuCode} />
                    </td>
                    <td className="px-5 py-3">
                      <CodeValue value={line.msilCode} tone="muted" />
                    </td>
                    <td className="px-5 py-3 text-slate-600">
                      {line.productName || (
                        <span className="text-slate-300" title="No name on the product master.">
                          &mdash;
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-3 text-center font-bold text-amber-700 tabular-nums">
                      {line.quantity}
                    </td>
                    {/*
                      Which half of the indent this row is. It is the column
                      that lets the two kinds share a table: a standalone line
                      has no row in All Bookings at all, a partial one is the
                      shortfall on a row that IS up there, and reading the
                      quantity correctly depends on knowing which.
                    */}
                    <td className="px-5 py-3">
                      {line.isStandalone ? (
                        <span
                          className="inline-block rounded-md bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-800"
                          title="Stock covered none of this SKU, so it has no row in All Bookings above."
                        >
                          Standalone
                        </span>
                      ) : (
                        <span
                          className="inline-block rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-slate-600"
                          title="The shortfall on a line that All Bookings above does carry."
                        >
                          Partial
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-3">
                      <span className="text-[11px] font-semibold text-slate-600">{line.status}</span>
                      {line.expiresOn && (
                        <div
                          className="text-[10px] text-slate-400"
                          title="The reservation lapses on this date unless it is filled first."
                        >
                          expires {new Date(line.expiresOn).toLocaleDateString()}
                        </div>
                      )}
                      {/* MSIL supply check: a held line gets Convert / Cancel. */}
                      <HeldIndentStatus line={line} canDecide={mayDecideIndent} onDone={onDecided} />
                    </td>
                    {mayPrice && (
                      <td className="px-5 py-3 text-right whitespace-nowrap">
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
                              <div className="text-[11px] text-slate-500 tabular-nums">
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
                  <td colSpan={5} className="px-5 py-3 text-right font-bold text-slate-600">
                    Total
                  </td>
                  <td className="px-5 py-3 text-center font-black text-amber-700 tabular-nums">
                    {totalQty}
                  </td>
                  <td className="px-5 py-3" />
                  <td className="px-5 py-3" />
                  {mayPrice && <td className="px-5 py-3" />}
                </tr>
              </tfoot>
            </table>
          </div>

          <div className="px-5 py-3 border-t border-amber-100 bg-amber-50/40 text-xs text-amber-800">
            These are the LIVE reservations, not the quantity frozen onto the booking at
            confirmation — the two diverge as soon as stock arrives and auto-books part of the
            indent. Standalone materials are owed to the customer but are not on the booking
            above — check them against the customer&apos;s PO before raising yours.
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

export default IndentsSection;
