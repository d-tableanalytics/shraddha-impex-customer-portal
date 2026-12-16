import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { History, Eye, Clock, Lock, FileCheck2, Download, FileText, Loader2, Truck } from "lucide-react";
import { SearchInput } from "../../components/ui/SearchInput";
import { useBusyAction } from "../../hooks/useBusyAction";
import { PageHeader } from "../../components/common/PageHeader";
import { Card, CardContent } from "../../components/ui/Card";
import { SkeletonLoader } from "../../components/ui/SkeletonLoader";
import { TableSkeleton } from "../../components/ui/TableSkeleton";
import { PoStatusBadge } from "../../components/ui/PoStatusBadge";
import { PoCountdown } from "../../components/ui/PoCountdown";
import { BookingHistoryDrawer } from "../../components/drawer/BookingHistoryDrawer";
import { salesBookingPath } from "../../routes/recordPaths";
import { useSalesStore } from "../../store/salesStore";
import { useUserStore } from "../../store/userStore";
import { canUseSalesDesk, canViewPricing } from "../../utils/permissions";
import { customerNameOf, companyNameOf, siTeamOf, siTeamLabelOf, shopNumberOf } from "../../utils/bookingParty";
import { isClosedBooking } from "../../constants/bookingLifecycle";
import { onIndentConverted, onPricesUpdated } from "../../services/socketService";
import { invalidateBookingData } from "../../store/invalidation";
import toast from "react-hot-toast";
import { TataDispatchesPanel } from "./TataDispatchesPanel";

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
  // MSIL bookings whose customer asked to see the picklist after the Supply
  // Date, with at least one SKU still waiting for a decision.
  { key: "picklist-requests", label: "Picklist Requests", countKey: "picklistRequests" },
];

/**
 * Customer Name, Company Name, SI Team and Shop No. are resolved by ONE rule
 * shared with the booking drawer and the exports — see utils/bookingParty.js,
 * which also records why the customer name never falls back to the company and
 * why the shop number prefers the booking's own stamp. Re-exported here
 * because `salesDeskCustomer.test.js` pins that rule through this module.
 */
export { customerNameOf, companyNameOf, siTeamOf, shopNumberOf };

/**
 * Is this booking closed — cancelled, or expired?
 *
 * One test, used by the badge and by everything that must stop claiming a
 * booking is live. 'Expired' reaches `status` only on a STANDALONE booking,
 * whose status is its indent's (there are no order rows to carry one); an
 * order-backed booking the 7-day job closed is stored 'Cancelled' and is
 * recognised by `expiry.autoCancelled`, which has its own badge.
 */
const isClosed = (b) => isClosedBooking(b?.status);

export const SalesDesk = () => {
  const {
    bookings, meta, scope, search, appliedScope, appliedSearch, loading, refreshing, error,
    ensureBookings, setScope, setSearch, openHistory,
  } = useSalesStore();
  /*
   * A booking opens as its OWN PAGE, not as a panel over this table. The desk
   * is a list of up to several hundred rows and the review view is the whole
   * job — pricing, lines, PO, allocations, the indent — which is why it has
   * stopped being a 896px overlay on top of the list it came from.
   */
  const navigate = useNavigate();
  const openBooking = (booking) => navigate(salesBookingPath(booking.orderId));
  // Exports of the whole list build their file in the browser; busy until done.
  const { run: runExport, isBusy: isExporting } = useBusyAction();
  const { user } = useUserStore();
  /*
   * TATA DISPATCHES — a view of this desk, not a scope of the bookings list:
   * every partial-dispatch booking and its picklists with due / overdue
   * filters (TataDispatchesPanel). Held here rather than in the store because
   * it reads its own endpoint and nothing else on the desk depends on it.
   */
  const [tataView, setTataView] = useState(false);
  const chooseScope = (key) => { setTataView(false); setScope(key); };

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

  /*
   * A SKU price changed in Inventory. Each row's value prices indent lines that
   * have no order row at the list's current rate, so the list is re-read.
   * Priced lines keep their stamped rate; only a pricing reader sees values.
   */
  useEffect(() => {
    if (!canUseSalesDesk(user) || !canViewPricing(user)) return undefined;
    return onPricesUpdated(() => {
      invalidateBookingData();
      useSalesStore.getState().fetchBookings();
    });
  }, [user]);

  /**
   * `?booking=<orderId>` opens that booking, carrying `editDetails`/`customer`
   * with it. A booking is a PAGE now, so this forwards rather than opening a
   * panel here — the one place that decides what opening a booking means.
   *
   * Kept because the link is not only ours: "+ Add Customer" inside Edit
   * Details returns to the path it was opened on, and a notification or a
   * bookmark may still carry the old form.
   */
  const [searchParams] = useSearchParams();
  const linkedBooking = searchParams.get("booking");
  useEffect(() => {
    if (!linkedBooking || !canUseSalesDesk(user)) return undefined;
    const forwarded = new URLSearchParams();
    if (searchParams.get("editDetails") === "1") forwarded.set("editDetails", "1");
    if (searchParams.get("customer")) forwarded.set("customer", searchParams.get("customer"));
    const query = forwarded.toString();
    // `replace`: the desk with the parameters still on it is not a place the
    // reader should come back to with Back.
    navigate(salesBookingPath(linkedBooking) + (query ? `?${query}` : ""), { replace: true });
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
      shopNumber: shopNumberOf(b) || "-",
      siTeam: siTeamOf(b) || "-",
      date: b.date ? new Date(b.date).toLocaleDateString() : "-",
      // The server's own word, so the sheet and the badge on screen agree:
      // PO Generated / PO Expired / Cancelled / PO Pending. The `locked`
      // fallback covers a cached response from before the field existed.
      poStatus: b.poStatus || (b.locked ? "PO Generated" : "PO Pending"),
      // The BOOKING's own status, which is a different question from the PO's.
      // `statusLabel` is the server's wording — 'Expired' where the 7-day job
      // closed it, the stored status otherwise. See booking.shape.js.
      bookingStatus: b.statusLabel || b.status || "-",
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
      { key: "shopNumber", label: "Shop No." },
      { key: "siTeam", label: "SI Team" },
      { key: "date", label: "Date" },
      { key: "poStatus", label: "PO Status" },
      { key: "bookingStatus", label: "Booking Status" },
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
        actions={tataView ? null : (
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

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-2xl">
        {tiles.map((t) => (
          <button
            key={t.scope}
            onClick={() => chooseScope(t.scope)}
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
              ID, SKU, company, shop number and PO number. A refresh keeps the
              current rows on screen; the spinner says one is running. */}
          {tataView ? (
            <p className="flex-1 min-w-64 text-xs text-slate-500">
              Tata bookings delivered by partial picklists — what is overdue, due and still unscheduled.
            </p>
          ) : (
            <SearchInput
              className="flex-1 min-w-64 max-w-md"
              value={search}
              onChange={setSearch}
              placeholder="Search customer name, booking, SKU, PO, Shop No., SI Team…"
              label="Search bookings"
              busy={refreshing}
              busyLabel="Refreshing bookings"
            />
          )}

          <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-lg">
            {SCOPES.map((s) => {
              const active = !tataView && scope === s.key;
              const count = meta[s.countKey] ?? 0;
              return (
                <button
                  key={s.key}
                  onClick={() => chooseScope(s.key)}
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
            <button
              type="button"
              onClick={() => setTataView(true)}
              aria-pressed={tataView}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-md transition-colors ${
                tataView ? "bg-white text-primary-700 shadow-sm" : "text-slate-500 hover:text-slate-700"
              }`}
            >
              <Truck size={13} aria-hidden="true" /> Tata Dispatches
            </button>
          </div>
        </div>
        {/* What the rows were fetched for, not the box: while typing, the box
            runs a moment ahead of the list. */}
        {!tataView && !loading && appliedSearch.trim() && (
          <p className="-mt-1 text-xs text-slate-500" role="status">
            <span className="font-bold text-slate-700">{(meta.total ?? 0).toLocaleString()}</span>
            {" "}booking{meta.total === 1 ? "" : "s"} match “{appliedSearch.trim()}”
          </p>
        )}
      </div>

      {tataView && <TataDispatchesPanel />}

      {!tataView && error && (
        <div className="bg-error-50 border border-error-200 text-error-600 rounded-xl px-4 py-3 text-sm font-semibold">
          {error}
        </div>
      )}

      {/* Table */}
      {!tataView && (
      <div className="overflow-auto w-full border border-slate-200 rounded-xl bg-white shadow-sm max-h-[600px]">
        <table className="w-full text-left border-collapse whitespace-nowrap">
          <thead className="sticky top-0 bg-slate-50 z-10 shadow-sm">
            <tr className="text-xs text-slate-500 font-bold uppercase select-none">
              <th className="px-5 py-3 border-b border-slate-200">Booking ID</th>
              <th className="px-5 py-3 border-b border-slate-200">Customer Name</th>
              <th className="px-5 py-3 border-b border-slate-200">Company Name</th>
              {/* The customer's shop, as the booking stamped it (the master
                  record is the fallback) — see shopNumberOf. */}
              <th className="px-5 py-3 border-b border-slate-200">Shop No.</th>
              <th className="px-5 py-3 border-b border-slate-200">SI Team</th>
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
            {/* The skeleton's fifteen columns, matching the header above:
                Booking ID, Customer Name, Company Name, Shop No., SI Team,
                Date, PO Status, PO Deadline, PO Number, Items, Qty, Total
                Booking, Allocated, Pending Indent, Action. */}
            {loading ? (
              <TableSkeleton rows={8} columns={15} cellClass="px-5 py-4" />
            ) : bookings.length > 0 ? (
              bookings.map((b) => (
                <tr
                  key={b.orderId}
                  onClick={() => openBooking(b)}
                  className="hover:bg-slate-50 transition-colors cursor-pointer"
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
                  {/* Shop No. A dash where neither the booking nor the master
                      record carries one — an honest blank, which tells the desk
                      the master record needs filling in. */}
                  <td
                    className="px-5 py-4 text-slate-600 truncate max-w-[140px]"
                    title={shopNumberOf(b) || "No shop number on the master record"}
                  >
                    {shopNumberOf(b) || <span className="text-slate-400">—</span>}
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
                    {b.date ? new Date(b.date).toLocaleDateString() : "—"}
                  </td>
                  <td className="px-5 py-4">
                    {/*
                      THE PO STATUS COLUMN IS NOW AUTHORITATIVE.

                      It used to say only "PO Pending" or "PO Generated", with
                      the ways a booking can END bolted on underneath as extra
                      badges — "Expired — stock released", "PO deadline passed",
                      and a Cancelled badge beside them. A desk scanning the PO
                      column therefore read "PO Pending" on bookings whose stock
                      had gone back to the pool days before.

                      One badge, four states, decided by the server
                      (backend/utils/poStatus.js) — and PO Expired and Cancelled
                      look nothing like each other, because a lapsed deadline
                      and somebody's decision call for different next moves. The
                      detail those three badges carried is in its tooltip. */}
                    <PoStatusBadge
                      status={b.poStatus}
                      locked={b.locked}
                      poNumber={b.poNumber}
                      detail={[
                        b.cancelledAt ? `Closed ${new Date(b.cancelledAt).toLocaleString()}` : null,
                        b.cancellationReason,
                        b.expiry?.overdue && !b.expiry?.autoCancelled
                          ? "The units are still held but are forfeit; they are released at the next settlement run"
                          : null,
                      ].filter(Boolean).join(" · ") || null}
                    />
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
                    {/* Not on a closed one: "Pending Indent" says the desk is
                        still waiting for stock, which is exactly what a
                        cancelled request is not. The Cancelled badge above
                        has already said what happened to it. */}
                    {/* Nor past the deadline: "Pending Indent" says the desk
                        is still waiting for stock against this booking, and
                        once the window has closed it is not — the request is
                        forfeit whether or not the job has got to it yet. */}
                    {b.standaloneIndent && !isClosed(b) && !b.expiry?.expired && (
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
                    {/* MSIL picklist access the customer asked for after the Supply Date. */}
                    {b.picklistRequests > 0 && (
                      <span
                        className="mt-1 block w-fit px-1.5 py-0.5 rounded border text-[10px] font-bold bg-primary-50 text-primary-700 border-primary-200 whitespace-nowrap"
                        title="The customer asked to see the picklist after the Supply Date. Open the booking to approve or reject each SKU."
                      >
                        {b.picklistRequests} picklist request{b.picklistRequests === 1 ? "" : "s"}
                      </span>
                    )}
                  </td>
                  <td className="px-5 py-4">
                    {/*
                      NO DEADLINE ON A BOOKING THAT IS NO LONGER RUNNING.

                      A PO already raised stops the clock, and so does a
                      cancellation — a countdown on a booking somebody called
                      off is a date nothing is waiting for. Past the deadline
                      the cell reads "Expired" rather than "Overdue", because
                      no PO can be raised against it at any point afterwards;
                      `released` tells the tooltip whether the stock has
                      actually gone back yet or is still waiting on the job.
                    */}
                    {b.locked || b.poStatus === "Cancelled" ? (
                      <span className="text-slate-400">—</span>
                    ) : (
                      <PoCountdown
                        dueAt={b.poDueAt}
                        released={Boolean(b.expiry?.autoCancelled)}
                      />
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
                          openBooking(b);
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
                    : "No bookings found matching your criteria."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      )}

      <BookingHistoryDrawer onOpenBooking={openBooking} />
    </div>
  );
};

export default SalesDesk;
