import { useEffect, useRef, useState } from "react";
import {
  RotateCcw, PackageSearch, ChevronRight, ChevronDown, Info, Download,
  Boxes, Lock, ShoppingCart, ClipboardList, AlertTriangle,
} from "lucide-react";

import { Unauthorized } from "../../components/common/Unauthorized";
import { Card, CardContent } from "../../components/ui/Card";
import { Button } from "../../components/ui/Button";
import { TableSkeleton } from "../../components/ui/TableSkeleton";
import { SearchInput } from "../../components/ui/SearchInput";
import { DateField } from "../../components/ui/DateField";
import { PageHeader } from "../../components/common/PageHeader";
import { useActivityStore, RECENT_LIMIT } from "../../store/activityStore";
import { useUserStore } from "../../store/userStore";
import { hasPermission, PERMISSIONS } from "../../utils/permissions";
import {
  availabilityTone, changeText, activityLabel, balanceLabel,
  fmtQty, fmtDateTime,
} from "../../utils/stockActivity";
import { formatRupees } from "../../constants/pricing";

/**
 * Activity Log.
 *
 * "What happened to this item, when, by how much, and how many can I still
 * sell" — answered without the reader needing to know what a movement class is.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE TWO DECISIONS THIS SCREEN RESTS ON
 * ─────────────────────────────────────────────────────────────────────────
 *
 * 1. ONE ROW PER BUSINESS TRANSACTION. Raising a PO writes five true records
 *    in four collections. Printed as five sibling rows, two of them red and
 *    carrying a −5, they read as a transaction that deducted stock twice or
 *    three times. They are now one row with the rest nested inside it. Nothing
 *    is hidden: every record is one click away and still in the export.
 *
 * 2. THE NUMBERS COLUMN IS AVAILABILITY. Previous Available, Quantity Change,
 *    Remaining Available — the same figure on every row, so the column reads
 *    straight down and the bottom of it is what a Sales user can quote. The
 *    ledger's own before/after pair, which counts on-hand on one row and booked
 *    on the next, lives in the detail panel where it belongs.
 *
 * The sentences come from the server (activity.service.js). This file does not
 * compose its own from a type code and the sign of a number, because the Stock
 * Ledger reads the same sentences and two renderers would eventually disagree
 * about what a RESERVE means.
 */

const inputCls =
  "w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg shadow-sm outline-none " +
  "focus:border-primary-500 focus:ring-1 focus:ring-primary-500";

const Field = ({ label, children }) => (
  <div className="flex flex-col gap-1.5">
    <label className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">{label}</label>
    {children}
  </div>
);

/**
 * ── The four figures a Sales user quotes ────────────────────────────────────
 *
 * Physical, Reserved, Available and Pending Indent, side by side, because the
 * confusion this screen exists to end is precisely the four being conflated.
 * "44 available with 15 indented" is a different sales conversation from "44
 * available", and "59 physical of which 15 are reserved" is a different
 * warehouse conversation again.
 *
 * Available is read from the product document — the same field the booking
 * guard enforces and the Catalogue displays (utils/stockAvailability.js). It is
 * deliberately NOT recomputed as physical − reserved here: on the rows where
 * the stored invariant is broken that would produce a third number which
 * disagrees with what a booking will actually be granted, and quoting it is
 * how a customer gets told yes and then no.
 */
const PositionCards = ({ position, item }) => {
  if (!position) return null;

  const cards = [
    {
      key: "physical",
      label: "Physical Stock",
      value: position.physical,
      hint: "Units actually in the warehouse",
      icon: Boxes,
      tone: "text-slate-900",
      ring: "bg-slate-100 text-slate-600",
    },
    {
      key: "reserved",
      label: "Reserved Stock",
      value: position.reserved,
      hint: "Held for confirmed bookings, still on the shelf",
      icon: Lock,
      tone: "text-warning-700",
      ring: "bg-warning-50 text-warning-700",
    },
    {
      key: "available",
      label: "Available Stock",
      value: position.available,
      hint: "What can be sold right now — the figure a booking is granted from",
      icon: ShoppingCart,
      tone: "text-success-700",
      ring: "bg-success-50 text-success-700",
      lead: true,
    },
    {
      key: "indent",
      label: "Pending Indent",
      value: position.pendingIndent,
      hint: "Backordered — holds no stock and deducts nothing",
      icon: ClipboardList,
      tone: "text-primary-700",
      ring: "bg-primary-50 text-primary-700",
    },
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {cards.map((c) => {
          const Icon = c.icon;
          return (
            <Card key={c.key} className={c.lead ? "ring-1 ring-success-200" : undefined}>
              <CardContent className="p-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                      {c.label}
                    </p>
                    <p className={`text-3xl font-black tabular-nums mt-1.5 ${c.tone}`}>
                      {fmtQty(c.value)}
                    </p>
                  </div>
                  <span className={`shrink-0 p-2 rounded-lg ${c.ring}`}>
                    <Icon size={16} aria-hidden="true" />
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-2 leading-snug">{c.hint}</p>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/*
        The identity, spelled out. It is the sentence that answers "why does
        the catalogue say 44 when there are 59 on the shelf", which is the
        question behind most of what this screen gets asked.
      */}
      <div className="px-4 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-bold text-slate-700 tabular-nums">{fmtQty(position.physical)}</span>
        <span>physical</span>
        <span className="text-slate-400">−</span>
        <span className="font-bold text-warning-700 tabular-nums">{fmtQty(position.reserved)}</span>
        <span>reserved</span>
        <span className="text-slate-400">=</span>
        <span className="font-bold text-success-700 tabular-nums">{fmtQty(position.available)}</span>
        <span>available to sell</span>
        <span className="text-slate-300 mx-1">·</span>
        <span className="font-bold text-primary-700 tabular-nums">{fmtQty(position.pendingIndent)}</span>
        <span>on Pending Indent (no stock held)</span>
      </div>

      {/*
        Shown ONLY where the stored figures genuinely do not add up. Not
        corrected on the fly: recomputing would make a third number that
        disagrees with what a booking will grant, which is the exact failure
        this screen exists to stop. It is a question for a person.
      */}
      {position.consistent === false && (
        <div className="px-4 py-3 rounded-lg bg-warning-50 border border-warning-200 text-xs text-warning-700 flex items-start gap-2">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            <span className="font-bold">
              These figures do not balance for {item?.skuCode || "this item"}.
            </span>{" "}
            Available plus reserved should equal physical stock. The numbers above are the
            stored ones — the booking engine will enforce the Available figure as shown.
            Raise this with inventory control rather than relying on the difference.
          </span>
        </div>
      )}
    </div>
  );
};

/** Opening / In / Out / Closing for the chosen window — the four that must add up. */
const PeriodBand = ({ summary }) => {
  if (!summary) return null;
  return (
    <Card>
      <CardContent className="p-0">
        <div className="px-5 py-3 border-b border-slate-100">
          <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
            Physical stock movement in this period
          </p>
        </div>
        <div className="px-5 py-3 flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-slate-600">
          <span>
            <span className="font-bold text-slate-700 tabular-nums">{fmtQty(summary.openingStock)}</span>
            {" opening + "}
            <span className="font-bold text-success-700 tabular-nums">{fmtQty(summary.stockIn)}</span>
            {" in − "}
            <span className="font-bold text-error-600 tabular-nums">{fmtQty(summary.stockOut)}</span>
            {" out = "}
            <span className="font-bold text-slate-900 tabular-nums">{fmtQty(summary.closingStock)}</span>
            {" closing"}
          </span>
          {/* Bookings are deliberately absent from in/out: a booking does not
              change how much is in the building, and counting it would stop
              the four numbers adding up. */}
          <span className="text-slate-400">
            Bookings are not counted here — they move availability, not physical stock.
          </span>
          {summary.derivedFromBalance && (
            <span className="inline-flex items-center gap-1 text-slate-500">
              <Info size={12} aria-hidden="true" />
              No stock movements in this period — showing the current balance.
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
};

/**
 * Previous Available → Quantity Change → Remaining Available.
 *
 * Three cells rather than one, because the brief asks for three columns and
 * because a reader checks the arithmetic with their eyes: previous plus change
 * must equal remaining, on every row, or the column is not trustworthy.
 */
const AvailabilityCells = ({ record }) => {
  const a = record.availability || {};
  const tone = availabilityTone(a.availableChange, a);
  const unknown = !a.known;

  /**
   * The position AT the event, where the change itself is unrecorded.
   *
   * Shown in the Previous column, greyed and captioned, because it is honest
   * context — "availability stood here when this happened" — and withholding
   * it entirely would leave three em dashes on a row the reader is trying to
   * make sense of. It is deliberately NOT repeated in the Remaining column:
   * that would read as a before/after pair, which is exactly the false
   * "nothing moved" impression this change exists to remove.
   */
  const at = a.positionAt;

  return (
    <>
      <td className="px-4 py-4 text-right tabular-nums text-slate-500">
        {a.unrecorded && at
          ? (
            <span title="Availability as it stood when this happened. The movement itself was never recorded.">
              {fmtQty(at.available)}
              <span className="block text-[10px] font-semibold uppercase text-slate-400">at the time</span>
            </span>
          )
          : unknown ? "—" : fmtQty(a.previousAvailable)}
      </td>
      <td className="px-4 py-4 text-right">
        <span
          className={`font-bold tabular-nums ${tone.text}`}
          title={a.unrecorded
            ? "This transaction moved stock, but no movement was recorded in the stock ledger. Inventory is correct; the history is incomplete."
            : undefined}
        >
          {changeText(a.availableChange, a)}
        </span>
      </td>
      <td className="px-4 py-4 text-right">
        <span className="font-black tabular-nums text-slate-900">
          {unknown ? "—" : fmtQty(a.updatedAvailable)}
        </span>
      </td>
    </>
  );
};

/** The transaction label, coloured by what it did to availability. */
const ActivityChip = ({ record }) => {
  const tone = availabilityTone(record.availability?.availableChange, record.availability);
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-bold whitespace-nowrap ${tone.chip}`}
    >
      {activityLabel(record)}
    </span>
  );
};

const Detail = ({ label, value }) => (
  <div>
    <dt className="text-[10px] font-bold uppercase tracking-wide text-slate-400">{label}</dt>
    <dd className="text-xs text-slate-700 font-medium break-all">{String(value)}</dd>
  </div>
);

/**
 * Everything a row cannot fit, shown only when asked for.
 *
 * Empty fields are omitted rather than rendered as a dash: a booking has no
 * reason code and a stock adjustment has no customer, and showing blanks for
 * both makes the panel read as though data were missing when it simply does
 * not apply.
 */
const DetailPanel = ({ record, columns }) => {
  const d = record.details || {};
  const a = record.availability || {};
  const recorded =
    record.postedAt && record.at
    && new Date(record.postedAt).getTime() !== new Date(record.at).getTime()
      ? fmtDateTime(record.postedAt)
      : null;

  /**
   * A price change's before and after.
   *
   * Built apart from the list below because the general rule there — drop a
   * field that is null — is wrong for these two. On a price row a null IS the
   * answer: no price was on file, which is a different fact from ₹0. Nothing
   * here needs its own permission check: the server omits price rows entirely
   * for a reader who may not see them, so a `priceTier` in hand is proof of
   * the grant.
   */
  const priceFields = d.priceTier
    ? [
      ["Price tier", d.priceTier],
      ["Previous price", formatRupees(d.previousPrice, { dash: "No price on file" })],
      ["Updated price", formatRupees(d.updatedPrice, { dash: "Price removed" })],
    ]
    : [];

  const pair = (before, after) =>
    (before === null || before === undefined || after === null || after === undefined
      ? null
      : `${fmtQty(before)} → ${fmtQty(after)}`);

  const stockFields = a.known
    ? [
      ["Physical stock", pair(a.previousPhysical, a.updatedPhysical)],
      ["Reserved stock", pair(a.previousReserved, a.updatedReserved)],
      ["Available stock", pair(a.previousAvailable, a.updatedAvailable)],
      ["Pending indent", pair(a.previousIndent, a.updatedIndent)],
    ].filter(([, v]) => v)
    : [];

  const fields = [
    ["Customer", d.customer],
    ["Company", d.company],
    ["Placed by (SI Team)", d.placedBy],
    ["Performed by", record.actor?.name],
    ["Role", d.actorRole],
    ["Trigger", record.trigger],
    ["Requested", d.requestedQty],
    ["Confirmed", d.confirmedQty],
    ["Pending / indent", d.pendingQty],
    ["Booking", d.bookingId],
    ["Pending Indent", d.indentNumber],
    ["PO number", d.poNumber],
    ["Reservation", d.reservationId],
    ["Status", d.statusFrom ? `${d.statusFrom} → ${d.statusTo}` : d.statusTo],
    ["Source module", d.sourceModule],
    ["Recorded at", recorded],
    // Only where the business event and the stock movement happened at
    // different moments — a delayed posting, a backdated receipt.
    ["Stock moved at", record.effectAt ? fmtDateTime(record.effectAt) : null],
    ["Reason", record.reasonCode ? record.reasonCode.replace(/_/g, " ") : null],
    ["Transaction", record.id],
    ["Batch", record.batchId],
  ].filter(([, v]) => v !== null && v !== undefined && v !== "");

  const related = record.related || [];

  return (
    <tr className="bg-slate-50/70">
      <td colSpan={columns} className="px-8 py-5 border-b border-slate-200">
        <p className="text-xs text-slate-700 mb-4">
          <span className="font-bold uppercase text-[10px] text-slate-400 mr-2">
            What happened
          </span>
          {record.description}
        </p>

        {/*
          The whole explanation, in the one place a reader will go looking for
          it after seeing "Not recorded" on the row. It has to say three
          things, because leaving any of them out invites the wrong action:
          the stock DID move, inventory is RIGHT, and nobody should try to
          release it again.
        */}
        {a.unrecorded && (
          <div className="mb-4 px-4 py-3 rounded-lg bg-warning-50 border border-warning-200 text-xs text-warning-700">
            <p className="font-bold mb-1">This movement was never recorded in the stock ledger.</p>
            <p>
              The stock did move — the booking record and the current inventory figures both
              show it. What is missing is the ledger entry, so the available-stock figures
              either side of it cannot be shown here.
              {a.positionAt && (
                <>
                  {" "}Availability stood at{" "}
                  <span className="font-bold tabular-nums">{fmtQty(a.positionAt.available)}</span>
                  {" "}when this happened.
                </>
              )}
            </p>
            <p className="mt-1">
              <span className="font-bold">Inventory is correct and needs no action.</span>{" "}
              Releasing these units again would create stock that does not exist.
            </p>
          </div>
        )}

        {stockFields.length > 0 && (
          <div className="mb-4">
            <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400 mb-2">
              Stock position, before and after this transaction
            </p>
            <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-8 gap-y-2">
              {stockFields.map(([label, value]) => <Detail key={label} label={label} value={value} />)}
            </dl>
          </div>
        )}

        <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-8 gap-y-2">
          {priceFields.concat(fields).map(([label, value]) => (
            <Detail key={label} label={label} value={value} />
          ))}
        </dl>

        {record.remarks && (
          <p className="mt-3 text-xs text-slate-600">
            <span className="font-bold uppercase text-[10px] text-slate-400">Remarks </span>
            {record.remarks}
          </p>
        )}

        {/*
          The underlying ledger movements. NOT a duplicate of the parent and
          not a tidied-up version of it — these are the rows the ledger
          actually holds, shown in full, which is what keeps the history
          auditable while the summary above stays readable. A PO raise shows
          its release and its issue here, netting to the zero its parent row
          reports.
        */}
        {related.length > 0 && (
          <div className="mt-5">
            <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400 mb-2">
              Related stock movements and records ({related.length})
            </p>
            <div className="rounded-lg border border-slate-200 overflow-hidden">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-100">
                  <tr>
                    <th className="px-3 py-2 font-bold text-slate-600">When</th>
                    <th className="px-3 py-2 font-bold text-slate-600">Record</th>
                    <th className="px-3 py-2 font-bold text-slate-600">Detail</th>
                    <th className="px-3 py-2 font-bold text-slate-600 text-right">Avail. change</th>
                    <th className="px-3 py-2 font-bold text-slate-600 text-right">
                      {balanceLabel("onHand")} / {balanceLabel("booked")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {related.map((c) => {
                    const ct = availabilityTone(c.availability?.availableChange, c.availability);
                    return (
                      <tr key={c.id}>
                        <td className="px-3 py-2 whitespace-nowrap text-slate-500">
                          {fmtDateTime(c.at)}
                        </td>
                        <td className="px-3 py-2 font-semibold text-slate-700 whitespace-nowrap">
                          {activityLabel(c)}
                        </td>
                        <td className="px-3 py-2 text-slate-600">{c.description}</td>
                        <td className={`px-3 py-2 text-right font-bold tabular-nums ${ct.text}`}>
                          {changeText(c.availability?.availableChange, c.availability)}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-500">
                          {c.affectsStock && c.previousStock !== null
                            ? `${fmtQty(c.previousStock)} → ${fmtQty(c.updatedStock)} ${balanceLabel(c.balanceKind)}`
                            : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </td>
    </tr>
  );
};

export const SkuActivityLog = () => {
  const { user } = useUserStore();
  const {
    skuCode, item, records, summary, position, trail, total, groups, hasMore,
    loading, loadingMore, error, exporting, limit,
    activityTypes, skuOptions, skuSearchLoading,
    filters, setFilters, resetFilters, selectSku, loadMore, exportActivity,
    fetch, fetchActivityTypes, searchSkus,
  } = useActivityStore();

  // Which rows are open. A Set, so expanding one does not re-render the rest
  // through a changed array identity.
  const [expanded, setExpanded] = useState(() => new Set());
  const toggleRow = (id) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const [skuTerm, setSkuTerm] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  // The free-text boxes are debounced locally: a request per keystroke would
  // be six collection queries per letter typed.
  const [searchTerm, setSearchTerm] = useState("");
  const [customerTerm, setCustomerTerm] = useState("");
  const [referenceTerm, setReferenceTerm] = useState("");

  // One fetch on mount; the SKU search is its own debounced request and must
  // not fire on the first render as well.
  const firstRender = useRef(true);
  useEffect(() => {
    fetch();
    fetchActivityTypes();
    searchSkus("");
  }, [fetch, fetchActivityTypes, searchSkus]);

  useEffect(() => {
    if (firstRender.current) { firstRender.current = false; return; }
    const timer = setTimeout(() => searchSkus(skuTerm), 300);
    return () => clearTimeout(timer);
    // searchSkus is a stable store action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skuTerm]);

  const debounced = useRef({});
  const pushFilter = (key, value) => {
    clearTimeout(debounced.current[key]);
    debounced.current[key] = setTimeout(() => setFilters({ [key]: value }), 400);
  };

  // Declared above the permission guard: `user` is null on the first render, so
  // the guard does not fire and these hooks run. Returning early once the user
  // loads without the permission would leave React seeing fewer hooks than last
  // render, which throws instead of redirecting.
  if (user && !hasPermission(user, PERMISSIONS.VIEW_STOCK_LEDGER)) {
    return <Unauthorized />;
  }

  const choose = (code) => {
    selectSku(code);
    setPickerOpen(false);
    setSkuTerm("");
  };

  // Date, [SKU], Activity, What happened, Reference, Customer, Prev, Change, Remaining
  const columns = skuCode ? 8 : 9;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Activity Log"
        subtitle={
          skuCode
            ? `Everything that has happened to ${skuCode}${item?.productName ? ` — ${item.productName}` : ""}`
            : "Recent stock activity across every item you can see"
        }
        actions={(
          <div className="flex items-center gap-2">
            {skuCode && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={exportActivity}
                  disabled={exporting}
                  title="Download these activities as a spreadsheet, with the filters applied"
                >
                  <Download size={15} className="mr-2" />
                  {exporting ? "Preparing…" : "Export"}
                </Button>
                <Button variant="outline" size="sm" onClick={() => choose("")}>
                  All items
                </Button>
              </>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setSkuTerm("");
                setSearchTerm("");
                setCustomerTerm("");
                setReferenceTerm("");
                resetFilters();
              }}
            >
              <RotateCcw size={15} className="mr-2" />
              Reset
            </Button>
          </div>
        )}
      />

      {/* ── Filters ─────────────────────────────────────────────────────── */}
      <Card>
        <CardContent className="p-4 flex flex-col gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <Field label="Item">
              <SearchInput
                value={skuTerm}
                onChange={(v) => { setSkuTerm(v); setPickerOpen(true); }}
                placeholder={skuCode || "Pick a SKU code"}
                label="Search for a SKU"
                busy={skuSearchLoading}
              />
            </Field>

            <Field label="SKU or product name">
              <input
                className={inputCls}
                value={searchTerm}
                placeholder="e.g. basin mixer"
                onChange={(e) => { setSearchTerm(e.target.value); pushFilter("search", e.target.value); }}
              />
            </Field>

            <Field label="Customer">
              <input
                className={inputCls}
                value={customerTerm}
                placeholder="Name or company"
                onChange={(e) => { setCustomerTerm(e.target.value); pushFilter("customer", e.target.value); }}
              />
            </Field>

            <Field label="Booking / PO / Indent no.">
              <input
                className={inputCls}
                value={referenceTerm}
                placeholder="e.g. 4821 or BO-2026-001312"
                onChange={(e) => { setReferenceTerm(e.target.value); pushFilter("reference", e.target.value); }}
              />
            </Field>

            <Field label="Activity">
              <select
                value={filters.activityType}
                onChange={(e) => setFilters({ activityType: e.target.value })}
                className={inputCls}
              >
                <option value="">All activity</option>
                {/* Types share labels (RECEIPT and TRANSFER_IN are both "Stock
                    In"), so the option text names the type, not just the chip. */}
                {activityTypes.map((t) => (
                  <option key={t.type} value={t.type}>
                    {t.label}
                    {t.movementType && t.movementType !== t.type
                      ? ` — ${t.movementType.toLowerCase().replace(/_/g, " ")}`
                      : ""}
                  </option>
                ))}
              </select>
            </Field>

            <Field label="From">
              <DateField
                value={filters.from}
                onChange={(v) => setFilters({ from: v })}
                max={filters.to || undefined}
                placeholder="Start date"
              />
            </Field>

            <Field label="To">
              <DateField
                value={filters.to}
                onChange={(v) => setFilters({ to: v })}
                min={filters.from || undefined}
                placeholder="End date"
              />
            </Field>
          </div>

          {pickerOpen && skuOptions.length > 0 && (
            <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-72 overflow-y-auto">
              {skuOptions.map((o) => (
                <button
                  key={`${o.brand}-${o.skuCode}`}
                  type="button"
                  onClick={() => choose(o.skuCode)}
                  className="w-full flex items-center justify-between gap-4 px-4 py-2.5 text-left hover:bg-slate-50 transition-colors"
                >
                  <span className="min-w-0">
                    <span className="font-bold text-slate-900">{o.skuCode}</span>
                    {o.productName && (
                      <span className="block text-xs text-slate-500 truncate">{o.productName}</span>
                    )}
                  </span>
                  <span className="flex items-center gap-4 shrink-0 text-xs text-slate-500">
                    <span className="tabular-nums">{fmtQty(o.onHand)} on hand</span>
                    <span className="tabular-nums">{o.movementCount} records</span>
                    <ChevronRight size={14} className="text-slate-300" />
                  </span>
                </button>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {skuCode && <PositionCards position={position} item={item} />}
      {skuCode && <PeriodBand summary={summary} />}

      {/*
        Said out loud, not logged. The availability column is reconstructed
        from the ledger, and where the ledger has a hole the reconstruction
        has one too. A column with a gap is survivable; a column with a gap
        that looks complete is how a wrong figure reaches a customer.
      */}
      {skuCode && trail && trail.reconciles === false && (
        <div className="px-4 py-3 rounded-lg bg-warning-50 border border-warning-200 text-xs text-warning-700 flex items-start gap-2">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            <span className="font-bold">This item&apos;s stock history is incomplete.</span>{" "}
            Replaying its recorded movements leaves{" "}
            <span className="font-bold tabular-nums">{fmtQty(trail.residual?.available ?? 0)}</span>{" "}
            unit(s) of availability unaccounted for, so stock moved at some point without a
            movement being recorded. The current figures and the most recent rows are correct;
            the further back you read, the less the Previous/Remaining columns can be relied on.
          </span>
        </div>
      )}

      {error && (
        <div className="px-4 py-3 rounded-lg bg-error-50 border border-error-200 text-sm text-error-600 font-medium">
          {error}
        </div>
      )}

      {/* ── The log ────────────────────────────────────────────────────── */}
      <Card>
        <CardContent className="p-0">
          <div className="flex flex-wrap items-center gap-3 px-5 py-3 border-b border-slate-100 bg-slate-50/60">
            <span className="text-sm font-bold text-slate-700">
              {limit > RECENT_LIMIT
                ? `Latest ${groups.toLocaleString("en-IN")} activities`
                : `Latest ${RECENT_LIMIT} activities`}
            </span>
            <span className="text-xs text-slate-500">
              {/* Two counts, because they answer two questions: how many things
                  happened, and how many records back them up. */}
              {groups.toLocaleString("en-IN")} transaction{groups === 1 ? "" : "s"}
              {" · "}
              {total.toLocaleString("en-IN")} underlying record{total === 1 ? "" : "s"}
            </span>
            {!skuCode && (
              <span className="text-[11px] text-slate-400">
                Choose an item to see its available-stock column
              </span>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs">Date &amp; Time</th>
                  {!skuCode && (
                    <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs">SKU / Product</th>
                  )}
                  <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs">Activity</th>
                  <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs">What happened</th>
                  <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs">Reference</th>
                  <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs">
                    Customer / Performed by
                  </th>
                  <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs text-right">
                    Prev. Available
                  </th>
                  <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs text-right">
                    Qty Change
                  </th>
                  <th className="px-4 py-4 font-bold text-slate-600 uppercase text-xs text-right">
                    Remaining Available
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading && (
                  <TableSkeleton rows={records.length || 8} columns={columns} cellClass="px-4 py-4" />
                )}

                {!loading && records.flatMap((r) => {
                  const open = expanded.has(r.id);
                  return [
                    <tr
                      key={r.id}
                      onClick={() => toggleRow(r.id)}
                      className="hover:bg-slate-50 transition-colors align-top cursor-pointer"
                    >
                      <td className="px-4 py-4 whitespace-nowrap">
                        <span className="text-slate-700 font-semibold">{fmtDateTime(r.at)}</span>
                        {r.backdated && (
                          <span
                            className="block text-[10px] font-bold text-warning-700"
                            title={`Recorded ${fmtDateTime(r.postedAt)}`}
                          >
                            backdated
                          </span>
                        )}
                      </td>

                      {!skuCode && (
                        <td className="px-4 py-4">
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); choose(r.skuCode); }}
                            className="font-bold text-primary-700 hover:underline text-left"
                            title="Open this item's full activity"
                          >
                            {r.skuCode}
                          </button>
                          <span className="block text-[11px] text-slate-500 max-w-48 truncate">
                            {r.productName || r.brand}
                          </span>
                        </td>
                      )}

                      <td className="px-4 py-4"><ActivityChip record={r} /></td>

                      <td className="px-4 py-4">
                        <span className="flex items-start gap-1.5">
                          {r.relatedCount > 0 && (
                            <span className="mt-0.5 text-slate-400 shrink-0" aria-hidden="true">
                              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                            </span>
                          )}
                          <span className="min-w-0">
                            <span className="text-slate-800 font-semibold">
                              {r.action || r.description}
                            </span>
                            {/* An indent row records its RAISING, which happened
                                whatever became of the indent afterwards. Where
                                it is no longer open, say so rather than leaving
                                the row reading as if it were still outstanding. */}
                            {r.status && r.open === false && (
                              <span className="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-500 border border-slate-200">
                                {r.status}
                              </span>
                            )}
                            <span className="block text-[11px] text-slate-500 max-w-80">
                              {r.description}
                            </span>
                            {r.relatedCount > 0 && (
                              <span className="block text-[10px] text-slate-400 font-semibold uppercase tracking-wide mt-0.5">
                                {r.relatedCount} related record{r.relatedCount === 1 ? "" : "s"} — click to open
                              </span>
                            )}
                          </span>
                        </span>
                      </td>

                      <td className="px-4 py-4">
                        {r.referenceNumber ? (
                          <>
                            <span className="text-[11px] font-bold text-slate-500 uppercase">
                              {r.referenceLabel}
                            </span>
                            <span className="block font-mono text-[11px] text-slate-700">
                              {r.referenceNumber}
                            </span>
                            {r.details?.poNumber && r.details.poNumber !== r.referenceNumber && (
                              <span className="block font-mono text-[11px] text-slate-500">
                                {r.details.poNumber}
                              </span>
                            )}
                          </>
                        ) : <span className="text-slate-400">—</span>}
                      </td>

                      <td className="px-4 py-4 text-xs">
                        {r.details?.customer ? (
                          <span className="block text-slate-700 font-semibold">
                            {r.details.customer}
                          </span>
                        ) : null}
                        {r.actor?.type === "system" ? (
                          <span className="font-bold text-slate-500 uppercase">System</span>
                        ) : (
                          <span className="text-slate-500">{r.actor?.name || "—"}</span>
                        )}
                      </td>

                      <AvailabilityCells record={r} />
                    </tr>,
                    open ? <DetailPanel key={`${r.id}-d`} record={r} columns={columns} /> : null,
                  ];
                })}

                {!loading && records.length === 0 && !error && (
                  <tr>
                    <td colSpan={columns} className="px-6 py-14 text-center">
                      <PackageSearch size={28} className="mx-auto text-slate-300 mb-3" />
                      <p className="text-slate-600 font-semibold">
                        {skuCode ? `No activity recorded for ${skuCode}` : "No activity matches these filters"}
                      </p>
                      <p className="text-slate-500 text-xs mt-1 max-w-md mx-auto">
                        Stock receipts, issues, adjustments, bookings, POs and indents appear here
                        the moment they happen.
                      </p>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/*
            Load more, not page numbers. A transaction is assembled from a
            variable number of records across six collections, so an exact
            count of transactions cannot be had without reading the whole
            history — and a page count built on an estimate sends people to an
            empty page. This is exact: the server says whether anything older
            exists.
          */}
          {!loading && hasMore && (
            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50/60 rounded-b-xl flex items-center justify-center gap-3">
              <Button variant="outline" size="sm" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? "Loading…" : "Load older activity"}
              </Button>
              <span className="text-xs text-slate-500">
                Showing the most recent {groups.toLocaleString("en-IN")}
                {skuCode ? " — use Export for the full history" : ""}
              </span>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default SkuActivityLog;
