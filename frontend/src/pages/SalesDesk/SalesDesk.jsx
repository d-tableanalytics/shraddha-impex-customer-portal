import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { History, Eye, Clock, Lock, FileCheck2, Download, FileText, Loader2, XCircle } from "lucide-react";
import { SearchInput } from "../../components/ui/SearchInput";
import { useBusyAction } from "../../hooks/useBusyAction";
import { PageHeader } from "../../components/common/PageHeader";
import { Card, CardContent } from "../../components/ui/Card";
import { SkeletonLoader } from "../../components/ui/SkeletonLoader";
import { TableSkeleton } from "../../components/ui/TableSkeleton";
import { PoStatusBadge } from "../../components/ui/PoStatusBadge";
import { PoCountdown } from "../../components/ui/PoCountdown";
import { SalesBookingDrawer } from "../../components/drawer/SalesBookingDrawer";
import { BookingHistoryDrawer } from "../../components/drawer/BookingHistoryDrawer";
import { useSalesStore } from "../../store/salesStore";
import { salesApi } from "../../services/sales";
import { useUserStore } from "../../store/userStore";
import { canUseSalesDesk } from "../../utils/permissions";
import { customerNameOf, companyNameOf, siTeamOf, siTeamLabelOf } from "../../utils/bookingParty";
import { onIndentConverted } from "../../services/socketService";
import { invalidateBookingData } from "../../store/invalidation";
import toast from "react-hot-toast";

// `count` reads the matching figure out of meta, so each tab shows its own
// live total. meta always covers the whole (search-filtered) set, so these
// numbers stay put as you switch tabs.
const SCOPES = [
  { key: "all", label: "All Bookings", countKey: "total" },
  { key: "pending", label: "Pending PO", countKey: "pendingPo" },
  { key: "generated", label: "PO Generated", countKey: "generated" },
  // Bookings nobody raised a PO for inside seven days. Their stock has gone
  // back to the pool, so they are not work the desk can action - which is why
  // they have left Pending PO rather than sitting in it unactionable.
  { key: "expired", label: "Expired Bookings", countKey: "expired" },
  // Called off by a person (not the expiry job). Kept visible rather than
  // hidden, with their own tab, so the desk can still find and explain them.
  { key: "cancelled", label: "Cancelled", countKey: "cancelled" },
];

/**
 * The Shop No. to show: the one stamped on the booking, else the customer's
 * profile — the same fallback the pick list uses. The server's search matches
 * both, so whatever this column shows can be searched for.
 */
export const shopNoOf = (b) => b?.shopNumber || b?.customerProfile?.shopNumber || null;

/** Red badge in place of the PO badge for a cancelled booking. */
const CancelledBadge = () => (
  <span
    title="This booking was cancelled"
    className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold border bg-error-50 text-error-600 border-error-200"
  >
    <XCircle size={12} /> Cancelled
  </span>
);

/**
 * Customer Name, Company Name and SI Team are resolved by ONE rule shared with
 * the booking drawer and the exports — see utils/bookingParty.js, which also
 * records why the customer name never falls back to the company. Re-exported
 * here because `salesDeskCustomer.test.js` pins that rule through this module.
 */
export { customerNameOf, companyNameOf, siTeamOf };

export const SalesDesk = () => {
  const {
    bookings, meta, scope, search, appliedScope, appliedSearch, loading, refreshing, error,
    ensureBookings, setScope, setSearch, select, openHistory,
  } = useSalesStore();
  // Exports of the whole list build their file in the browser; busy until done.
  const { run: runExport, isBusy: isExporting } = useBusyAction();
  const { user } = useUserStore();

  // A desk reopened within a few seconds keeps the list it has; every write and
  // any booking change elsewhere forces a re-read (store/invalidation.js).
  useEffect(() => {
    ensureBookings();
  }, [ensureBookings]);

  /**
   * KEEP THE LIST IN STEP WITH CONVERSIONS MADE ELSEWHERE.
   *
   * An indent becomes a booking without anyone touching this screen: stock
   * arrives and the FIFO pass converts it, or the Import Team assigns it on
   * Indent Stock Assignment. Both change what this table should say — booked
   * quantities, the pending-indent figures, and sometimes a booking that did
   * not exist a moment ago (an indent whose own booking was gone is converted
   * into a new one). The stale marker alone could not do it: it sets
   * `fetchedAt` to 0, which is only read on the NEXT visit, so a desk left open
   * went on showing the position from before the conversion indefinitely.
   *
   * `invalidateBookingData` as well as the re-read, because the same conversion
   * moved the indent queue, Upcoming Stock, the dashboard tiles and the
   * booking's history, each of which caches its own copy.
   *
   * Throttled (the default): one arriving shipment converts many indents, and
   * each announces itself. The list is refetched whole, so collapsing a burst
   * into one re-read loses nothing. The drawer subscribes separately and
   * unthrottled — it has to recognise ITS booking in every payload.
   */
  useEffect(() => {
    if (!canUseSalesDesk(user)) return undefined;
    return onIndentConverted(() => {
      invalidateBookingData();
      useSalesStore.getState().fetchBookings();
    });
  }, [user]);

  /**
   * `?booking=<orderId>` opens that booking; with `&editDetails=1` its Edit
   * Details form opens too, with `&customer=<id>` selected. This is how "+ Add
   * Customer" in Edit Details comes back after the customer is created. The
   * parameters are removed once read, so a reload does not reopen it.
   */
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedBooking = searchParams.get("booking");
  useEffect(() => {
    if (!linkedBooking || !canUseSalesDesk(user)) return undefined;
    const editDetails = searchParams.get("editDetails") === "1";
    const customerId = searchParams.get("customer");
    // Not cancelled on cleanup: removing the parameters below re-runs this
    // effect, and the booking must still open. The store is global, so
    // finishing after the page unmounts is harmless.
    salesApi.getBooking(linkedBooking)
      .then((booking) => {
        if (!booking) return;
        useSalesStore.setState({
          selected: booking,
          pricing: null,
          detailsIntent: editDetails ? { orderId: booking.orderId, customerId: customerId || null } : null,
        });
      })
      .catch(() => toast.error(`Could not open booking ${linkedBooking}.`))
      .finally(() => {
        setSearchParams((params) => {
          const next = new URLSearchParams(params);
          ["booking", "editDetails", "customer"].forEach((k) => next.delete(k));
          return next;
        }, { replace: true });
      });
    return undefined;
    // Read once per linked booking; the other parameters arrive with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedBooking]);

  // The route is already guarded, but a direct URL hit by the wrong role should
  // explain itself rather than render an empty table.
  if (!canUseSalesDesk(user)) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Sales Desk" />
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-slate-500">
          You do not have permission to view the sales desk.
        </div>
      </div>
    );
  }

  // Same figures the tabs carry — meta covers the whole (search-filtered) set,
  // so these hold steady whichever tab is open. Clicking a tile selects the
  // matching tab, so the summary row doubles as a shortcut.
  const tiles = [
    { scope: "pending", label: "Pending PO", value: meta.pendingPo ?? 0, icon: <Clock size={20} className="text-warning-600" />, bg: "bg-warning-50" },
    { scope: "generated", label: "PO Generated", value: meta.generated ?? 0, icon: <Lock size={20} className="text-slate-500" />, bg: "bg-slate-100" },
    { scope: "all", label: "Total Bookings", value: meta.total ?? 0, icon: <FileCheck2 size={20} className="text-primary-600" />, bg: "bg-primary-50" },
    { scope: "cancelled", label: "Cancelled", value: meta.cancelled ?? 0, icon: <XCircle size={20} className="text-error-600" />, bg: "bg-error-50" },
  ];

  /**
   * The bookings currently on screen, as export rows.
   *
   * `bookings` is ALREADY the filtered set — the store applies the search term
   * and the scope tab before it reaches this component — so an export follows
   * whatever the user is looking at without re-implementing either filter. Both
   * formats share this, so Excel and PDF can never disagree about content.
   *
   * The title and file name use the scope and search the rows were FETCHED for,
   * not the live box: while typing, the box runs a moment ahead of the list.
   */
  const buildExport = () => {
    const rows = bookings.map((b, i) => ({
      sr: i + 1,
      orderId: b.orderId,
      customerName: customerNameOf(b) || "-",
      customer: companyNameOf(b) || "-",
      siTeam: siTeamOf(b) || "-",
      shopNo: shopNoOf(b) || "-",
      date: b.date ? new Date(b.date).toLocaleDateString() : "-",
      poStatus: b.cancelled ? "Cancelled" : b.locked ? "PO Generated" : "PO Pending",
      // The same extra fact the badge shows on screen, so a spreadsheet of the
      // desk can be read without it.
      bookingType: b.standaloneIndent ? "Pending Indent" : "Booked",
      poNumber: b.poNumber || "-",
      lineCount: b.lineCount ?? 0,
      // Confirmed units. An em dash, not a 0, for a booking that never booked
      // anything — see the note on the Qty column.
      totalQuantity: b.standaloneIndent ? "—" : (b.totalQuantity ?? 0),
      // The booking quantity bifurcation, from the server (utils/
      // bookingBifurcation.js). An em dash where the server sent none, never a
      // zero — a spreadsheet cell reading 0 is a claim, and "not known" is not
      // that claim.
      allocatedQty: b.totals?.allocatedQty ?? "—",
      pendingIndentQty: b.totals?.pendingIndentQty ?? "—",
      outstandingQty: b.totals?.totalBookedQty ?? "—",
    }));
    const columns = [
      { key: "sr", label: "S.No" },
      { key: "orderId", label: "Booking ID" },
      { key: "customerName", label: "Customer Name" },
      { key: "customer", label: "Company Name" },
      { key: "siTeam", label: "SI Team" },
      { key: "shopNo", label: "Shop No." },
      { key: "date", label: "Date" },
      { key: "poStatus", label: "PO Status" },
      { key: "bookingType", label: "Booking Type" },
      { key: "poNumber", label: "PO Number" },
      { key: "lineCount", label: "Items" },
      { key: "totalQuantity", label: "Qty" },
      { key: "outstandingQty", label: "Total Booking" },
      { key: "allocatedQty", label: "Allocated" },
      { key: "pendingIndentQty", label: "Pending Indent" },
    ];
    // The title records WHICH slice this is, so a file opened next week still
    // says what it was filtered to.
    const scopeLabel = SCOPES.find((x) => x.key === appliedScope)?.label ?? "All Bookings";
    const title = `Sales Desk — ${scopeLabel}${appliedSearch.trim() ? ` — search "${appliedSearch.trim()}"` : ""}`;
    return { rows, columns, title };
  };

  const fileStem = () => `SalesDesk_${appliedScope}`;

  const handleExcel = () => {
    if (bookings.length === 0) return toast.error("Nothing to export for the current filter.");
    return runExport("excel", async () => {
      const { rows, columns } = buildExport();
      const { exportToExcel } = await import("../../utils/exportUtils");
      const ok = exportToExcel(rows, columns, fileStem());
      if (ok) toast.success(`Exported ${rows.length} booking(s).`);
      return ok;
    }, { error: "Export failed." });
  };

  const handlePdf = () => {
    if (bookings.length === 0) return toast.error("Nothing to export for the current filter.");
    // exportToPDF uses jspdf-autotable, which paginates a long table across
    // pages and repeats the header row on each — nothing extra to do for a
    // large result set.
    return runExport("pdf", async () => {
      const { rows, columns, title } = buildExport();
      const { exportToPDF } = await import("../../utils/exportUtils");
      const ok = exportToPDF(rows, columns, title, fileStem());
      if (ok) toast.success(`Exported ${rows.length} booking(s) as PDF.`);
      return ok;
    }, { error: "PDF export failed." });
  };

  const exportBtn =
    "inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 bg-white border border-slate-200 px-3 py-1.5 rounded-lg hover:bg-slate-50 hover:text-slate-800 transition-all disabled:opacity-40 disabled:cursor-not-allowed";

  return (
    <div className="flex flex-col gap-6 relative">
      <PageHeader
        title="Sales Desk"
        actions={(
          <div className="flex items-center gap-2">
            <button onClick={handleExcel} disabled={loading || bookings.length === 0 || isExporting("excel")}
              title="Download the bookings shown, as Excel" className={exportBtn}>
              {isExporting("excel") ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Excel
            </button>
            <button onClick={handlePdf} disabled={loading || bookings.length === 0 || isExporting("pdf")}
              title="Download the bookings shown, as PDF" className={exportBtn}>
              {isExporting("pdf") ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />} PDF
            </button>
          </div>
        )}
      />
      <p className="text-slate-600 -mt-2 text-sm">
        Review confirmed bookings, amend them while the PO is pending, then raise the PO to lock them.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 max-w-3xl">
        {tiles.map((t) => (
          <button
            key={t.scope}
            onClick={() => setScope(t.scope)}
            title={`Show ${t.label.toLowerCase()}`}
            className="text-left focus:outline-none"
          >
            <Card className="border-slate-200 shadow-sm overflow-hidden transition-all hover:shadow-md">
              <CardContent className="p-3 flex items-center gap-3">
                <div className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 ${t.bg}`}>
                  {t.icon}
                </div>
                <div className="min-w-0">
                  <p className="text-[9px] font-bold text-slate-400 uppercase tracking-wider truncate">
                    {t.label}
                  </p>
                  {loading ? (
                    <SkeletonLoader variant="text" className="h-7 w-12 mt-1" />
                  ) : (
                    <h3 className="text-xl font-bold text-slate-800">{t.value.toLocaleString()}</h3>
                  )}
                </div>
              </CardContent>
            </Card>
          </button>
        ))}
      </div>

      {/* Toolbar */}
      <div className="flex flex-col gap-4 bg-white p-4 border border-slate-200 rounded-xl shadow-sm">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          {/* Matched on the server: customer name (partial, any case), booking
              ID, SKU, company and PO number. A refresh keeps the current rows
              on screen; the spinner says one is running. */}
          <SearchInput
            className="flex-1 min-w-64 max-w-md"
            value={search}
            onChange={setSearch}
            placeholder="Search customer name, booking, SKU, PO, SI Team, Shop No…"
            label="Search bookings"
            busy={refreshing}
            busyLabel="Refreshing bookings"
          />

          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg">
            {SCOPES.map((s) => {
              const active = scope === s.key;
              const count = meta[s.countKey] ?? 0;
              return (
                <button
                  key={s.key}
                  onClick={() => setScope(s.key)}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-bold rounded-md transition-colors ${
                    active ? "bg-white text-primary-700 shadow-sm" : "text-slate-500 hover:text-slate-700"
                  }`}
                >
                  {s.label}
                  <span
                    className={`px-1.5 py-0.5 rounded-full text-[10px] font-black tabular-nums ${
                      active ? "bg-primary-50 text-primary-700" : "bg-slate-200 text-slate-600"
                    }`}
                  >
                    {loading ? "–" : count.toLocaleString()}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        {/* What the rows were fetched for, not the box: while typing, the box
            runs a moment ahead of the list. */}
        {!loading && appliedSearch.trim() && (
          <p className="-mt-1 text-xs text-slate-500" role="status">
            <span className="font-bold text-slate-700">{(meta.total ?? 0).toLocaleString()}</span>
            {" "}booking{meta.total === 1 ? "" : "s"} match “{appliedSearch.trim()}”
          </p>
        )}
      </div>

      {error && (
        <div className="bg-error-50 border border-error-200 text-error-600 rounded-xl px-4 py-3 text-sm font-semibold">
          {error}
        </div>
      )}

      {/* Table */}
      <div className="overflow-auto w-full border border-slate-200 rounded-xl bg-white shadow-sm max-h-[600px]">
        <table className="w-full text-left border-collapse whitespace-nowrap">
          <thead className="sticky top-0 bg-slate-50 z-10 shadow-sm">
            <tr className="text-xs text-slate-500 font-bold uppercase select-none">
              <th className="px-5 py-3 border-b border-slate-200">Booking ID</th>
              <th className="px-5 py-3 border-b border-slate-200">Customer Name</th>
              <th className="px-5 py-3 border-b border-slate-200">Company Name</th>
              <th className="px-5 py-3 border-b border-slate-200">SI Team</th>
              <th className="px-5 py-3 border-b border-slate-200">Shop No.</th>
              <th className="px-5 py-3 border-b border-slate-200">Date</th>
              <th className="px-5 py-3 border-b border-slate-200">PO Status</th>
              <th className="px-5 py-3 border-b border-slate-200">PO Deadline</th>
              <th className="px-5 py-3 border-b border-slate-200">PO Number</th>
              <th className="px-5 py-3 border-b border-slate-200 text-center">Items</th>
              <th className="px-5 py-3 border-b border-slate-200 text-center">Qty</th>
              {/* The booking quantity bifurcation, booking by booking. The Qty
                  column beside it keeps its long-standing meaning (confirmed
                  units); these three are the outstanding split, and they are
                  the figures the Customer Portal shows for the same booking. */}
              <th className="px-5 py-3 border-b border-slate-200 text-center" title="Outstanding quantity the customer is waiting for">Total Booking</th>
              <th className="px-5 py-3 border-b border-slate-200 text-center" title="Stock set aside for this booking — not available to anyone else">Allocated</th>
              <th className="px-5 py-3 border-b border-slate-200 text-center" title="Still to be procured — no stock covers it yet">Pending Indent</th>
              <th className="px-5 py-3 border-b border-slate-200 text-center">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-sm">
            {/* The skeleton's eleven columns: Booking ID, Customer Name, Company
                Name, SI Team, Date, PO Status, PO Deadline, PO Number, Items,
                Qty, Action. */}
            {loading ? (
              <TableSkeleton rows={8} columns={12} cellClass="px-5 py-4" />
            ) : bookings.length > 0 ? (
              bookings.map((b) => (
                <tr
                  key={b.orderId}
                  onClick={() => select(b)}
                  className={`hover:bg-slate-50 transition-colors cursor-pointer ${b.cancelled ? "bg-error-50/30" : ""}`}
                >
                  <td className="px-5 py-4 font-bold text-slate-800">{b.orderId}</td>
                  <td
                    className="px-5 py-4 font-semibold text-slate-700 truncate max-w-[200px]"
                    title={customerNameOf(b) || undefined}
                  >
                    {customerNameOf(b) || <span className="text-slate-400">—</span>}
                  </td>
                  {/*
                    Its own column, and shown even when it matches the customer
                    name — the same call Booking History makes. A blank here
                    would read as "no company recorded" rather than "same as the
                    name", and the desk cannot tell those apart.
                  */}
                  <td
                    className="px-5 py-4 text-slate-600 truncate max-w-[200px]"
                    title={companyNameOf(b) || undefined}
                  >
                    {companyNameOf(b) || <span className="text-slate-400">—</span>}
                  </td>
                  {/* SI Team: who placed the booking for the customer, as
                      stored on it. A dash is the customer's own booking. */}
                  <td
                    className="px-5 py-4 text-slate-600 truncate max-w-[180px]"
                    title={siTeamLabelOf(b) || "Placed by the customer"}
                  >
                    {siTeamOf(b) || <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-5 py-4 text-slate-600">
                    {shopNoOf(b) || <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-5 py-4 text-slate-600">
                    {b.date ? new Date(b.date).toLocaleDateString() : "—"}
                  </td>
                  <td className="px-5 py-4">
                    {b.cancelled ? <CancelledBadge /> : <PoStatusBadge locked={b.locked} poNumber={b.poNumber} />}
                    {/*
                      EXPIRED IS NOT THE SAME AS CANCELLED, and the desk has to
                      be able to tell them apart at a glance. A cancellation is
                      a decision somebody made; an expiry is a booking nobody
                      acted on, whose stock has gone back to the pool. They
                      share a stored status ('Cancelled' — the key a dozen
                      readers match on), so the distinction is a LABEL derived
                      from the settlement job's own stamp.
                    */}
                    {b.expiry?.autoCancelled && (
                      <span
                        className="mt-1 block w-fit px-1.5 py-0.5 rounded border text-[10px] font-bold bg-slate-100 text-slate-600 border-slate-200 whitespace-nowrap"
                        title="No PO was raised within 7 days. The reserved stock has been released."
                      >
                        Expired — stock released
                      </span>
                    )}
                    {b.expiry?.overdue && (
                      <span
                        className="mt-1 block w-fit px-1.5 py-0.5 rounded border text-[10px] font-bold bg-error-50 text-error-600 border-error-200 whitespace-nowrap"
                        title="Past the 7-day PO deadline. A PO can no longer be raised; the stock is released at the next settlement run."
                      >
                        PO deadline passed
                      </span>
                    )}
                    {/*
                      STANDALONE INDENT — nothing on this booking was covered by
                      stock, so it has no order rows at all and exists only as an
                      indent. Its own badge rather than a different PO status:
                      the PO is still pending, which is true and is what the
                      badge above says; this is the separate fact that there is
                      nothing to dispatch yet. Read from the server's flag, not
                      inferred from a zero quantity — "never booked at all" and
                      "zero booked right now" look identical in a 0.
                    */}
                    {b.standaloneIndent && (
                      <span
                        className="mt-1 block w-fit px-1.5 py-0.5 rounded border text-[10px] font-bold bg-amber-50 text-amber-800 border-amber-200 whitespace-nowrap"
                        title="No stock covered any line on this booking — the whole request is on indent."
                      >
                        Pending Indent
                      </span>
                    )}
                    {/* MSIL indent lines the supply check held for Convert / Cancel. */}
                    {b.awaitingDecision > 0 && (
                      <span
                        className="mt-1 block w-fit px-1.5 py-0.5 rounded border text-[10px] font-bold bg-amber-50 text-amber-800 border-amber-200 whitespace-nowrap"
                        title="Stock arrived after the MSIL Supply Date or the 7-day window. Open the booking to Convert or Cancel."
                      >
                        {b.awaitingDecision} indent line{b.awaitingDecision === 1 ? "" : "s"} need a decision
                      </span>
                    )}
                  </td>
                  <td className="px-5 py-4">
                    {b.locked || b.cancelled ? (
                      <span className="text-slate-400">—</span>
                    ) : (
                      <PoCountdown dueAt={b.poDueAt} />
                    )}
                  </td>
                  <td className="px-5 py-4 font-medium text-slate-600">{b.poNumber || "—"}</td>
                  <td className="px-5 py-4 text-center font-bold text-slate-700">{b.lineCount}</td>
                  {/*
                    Qty is CONFIRMED units. A standalone booking has none, and
                    an em dash says so without claiming a zero: the quantity the
                    customer asked for is in Total Booking / Pending Indent
                    beside it, and printing 0 here reads as "we booked none of
                    it" rather than "none of it could be booked".
                  */}
                  <td className="px-5 py-4 text-center font-bold text-slate-700">
                    {b.standaloneIndent ? <span className="text-slate-400">—</span> : b.totalQuantity}
                  </td>
                  <td className="px-5 py-4 text-center font-bold text-slate-800 tabular-nums">
                    {b.totals?.totalBookedQty ?? "—"}
                  </td>
                  <td className="px-5 py-4 text-center font-semibold text-emerald-700 tabular-nums">
                    {b.totals?.allocatedQty ?? "—"}
                  </td>
                  <td className="px-5 py-4 text-center font-semibold text-amber-700 tabular-nums">
                    {b.totals?.pendingIndentQty ?? "—"}
                  </td>
                  <td className="px-5 py-4 text-center">
                    {/* Two actions, one icon each. View Details opens the
                        booking for review and editing (the same drawer a row
                        click opens); View History opens the booking's whole
                        history — created, indent, allocations, PO, status and
                        every update. */}
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          select(b);
                        }}
                        className="p-1.5 rounded-lg text-slate-400 transition-colors hover:text-primary-600 hover:bg-primary-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                        title={`View Details for ${b.orderId}`}
                        aria-label={`View details for ${b.orderId}`}
                      >
                        <Eye size={18} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openHistory(b);
                        }}
                        className="p-1.5 rounded-lg text-slate-400 transition-colors hover:text-violet-600 hover:bg-violet-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                        title={`View History for ${b.orderId}`}
                        aria-label={`View history for ${b.orderId}`}
                      >
                        <History size={18} aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={15} className="px-5 py-10 text-center text-slate-400">
                  {appliedScope === "pending"
                    ? "No bookings are waiting for a PO."
                    : appliedScope === "cancelled"
                    ? "No cancelled bookings."
                    : "No bookings found matching your criteria."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <SalesBookingDrawer />
      <BookingHistoryDrawer />
    </div>
  );
};

export default SalesDesk;
