import { useNavigate } from "react-router-dom";
import { ChevronUp, ChevronDown, Eye, FileDown, PackageX, FileSpreadsheet, MapPin, Phone, Loader2 } from "lucide-react";
import { PoStatusBadge } from "../ui/PoStatusBadge";
import { useBusyAction } from "../../hooks/useBusyAction";
import toast from "react-hot-toast";
import { useOrderHistoryStore } from "../../store/orderHistoryStore";
import { useCartStore } from "../../store/cartStore";
import { useUserStore } from "../../store/userStore";
import { Pagination } from "../ui/Pagination";
import { TableSkeleton } from "../ui/TableSkeleton";
import { TableSearchingRow } from "../ui/TableSearchingRow";
import {
  CUSTOMER_EXPORT_COLS, customerExportRow, exportDate, poNumberValue,
} from "../../utils/historyExportColumns";
import { shopNumberOf } from "../../utils/bookingParty";
import { bookingDetailPath } from "../../routes/recordPaths";

import { canUseSalesDesk } from "../../utils/permissions";
export const OrderHistoryTable = () => {
  /*
   * A booking opens as its OWN PAGE, not as a panel over this table. See
   * components/drawer/DetailSurface.jsx: the view itself is unchanged, only
   * where it is shown.
   */
  const navigate = useNavigate();
  const openBooking = (order) => navigate(bookingDetailPath(order.orderNumber));
  const {
    orders,
    loading,
    searching,
    sortBy,
    sortOrder,
    setSort,
    page,
    setPage,
    limit,
    selectedIds,
    toggleSelectId,
    toggleSelectAll,
  } = useOrderHistoryStore();
  const { run: runRow, isBusy: isRowBusy } = useBusyAction();

  /* Bookings with unfulfilled indents against them — the "Indent" badge.
     Matched on the BOOKING ID the server reports for each indent, with the PO
     number as a secondary key for rows that predate it.

     It used to match on PO number alone, and an indent with no PO carries the
     placeholder '-' rather than a number: '-' passed the truthiness filter, so
     every booking that had no PO raised — also stored as '-' — matched every
     other one and wore the badge whether or not it had an indent. The server
     now normalises that placeholder away, which is what makes the ids here the
     only thing being compared. */
  const pendingItems = useCartStore((s) => s.pendingItems);
  const indentBookingIds = new Set(
    pendingItems.map((p) => p.bookingId).filter(Boolean),
  );
  const indentPOs = new Set(
    pendingItems.map((p) => p.poNumber).filter(Boolean),
  );
  const hasIndent = (order) =>
    indentBookingIds.has(order.orderNumber)
    || (Boolean(order.poNumber) && indentPOs.has(order.poNumber));

  /**
   * THE PO STATUS COLUMN — the same four words the Sales Desk shows.
   *
   * Cancelled bookings were never filtered off this screen, and the Status
   * filter has offered "Cancelled" for as long as it has existed — but the
   * table had no status column at all, so the filter selected rows the reader
   * could not then tell apart from live ones.
   *
   * `poStatus` is decided by the SERVER (backend/utils/poStatus.js), the same
   * helper the desk's shape calls, so one booking cannot read 'Cancelled' here
   * and 'PO Expired' there. It also carries the one distinction this screen
   * could not have made for itself: a booking the seven-day job closed and one
   * somebody cancelled share the stored status 'Cancelled', and only the job's
   * own `autoCancelledAt` stamp tells them apart.
   *
   * The `poNumber` fallback is for a response cached from before the field
   * existed; it gives the two states this screen could always work out.
   */
  const poRaised = (order) =>
    Boolean(order.poNumber) && !['-', ''].includes(String(order.poNumber).trim());

  /** The reason and the time, for the badge's tooltip, where there are any. */
  const closedDetail = (order) => [
    order.autoCancelledAt || order.cancelledAt
      ? `Closed ${new Date(order.autoCancelledAt || order.cancelledAt).toLocaleString()}`
      : null,
    order.cancellationReason,
  ].filter(Boolean).join(" · ") || null;

  // Customer columns/filters/cards follow the sales-desk cell (view_all_bookings),
  // not the Super Admin role name: staff granted every booking need to see whose it is.
  const seesCustomers = useUserStore((s) => canUseSalesDesk(s.user));
  // The SI Team column (who placed the booking for the customer) is for the
  // desk — Sales and Admin — the people whose names it carries. A customer's
  // own history keeps its columns; the drawer still tells them who booked.
  const showSiTeam = useUserStore((s) => canUseSalesDesk(s.user));
  /* 7 base + the booking quantity bifurcation's three. The customer block is
     three columns now — Customer Name, Company Name and Shop No. — and rides
     on the same cell as the other two: a customer's own history would show one
     shop number repeated down every row, which is noise, not information. The
     export still carries it for everyone (CUSTOMER_EXPORT_COLS). */
  const columnCount = 10 + (seesCustomers ? 3 : 0) + (showSiTeam ? 1 : 0);

  const totalPages = Math.max(1, Math.ceil(orders.length / limit));
  const currentPage = Math.min(page, totalPages);
  const currentOrders = orders.slice((currentPage - 1) * limit, currentPage * limit);
  const allSelected =
    orders.length > 0 && orders.every((o) => selectedIds.includes(o.orderNumber));

  const handleSort = (field) => {
    if (sortBy === field) {
      setSort(field, sortOrder === "asc" ? "desc" : "asc");
    } else {
      setSort(field, "desc");
    }
  };

  /* One booking's lines, carrying the same customer and transaction block the
     whole-history export does. The fields repeat down the sheet because a row
     of a flat export has to stand on its own — and because a single-booking
     export and a filtered one should not be two different documents. */
  const rowExportBlock = (order) => ({
    ...customerExportRow({
      name: order.customer,
      profile: order.customerProfile,
      shopNumber: order.shopNumber,
      location: order.customerLocation || order.shippingAddress || order.location,
    }),
    bookingId: order.orderNumber,
    date: order.date,
    poNumber: order.poNumber,
    siTeam: order.siTeam,
    // The booking quantity bifurcation, repeated on every line of the booking
    // for the same reason the customer block is: a flat row has to stand on
    // its own. Booking-level figures, so they are the same on each of a
    // booking's lines — that is the sheet being flat, not a double count.
    outstandingQty: order.bifurcation?.totalBookedQty ?? "—",
    allocatedQty: order.bifurcation?.allocatedQty ?? "—",
    pendingIndentQty: order.bifurcation?.pendingIndentQty ?? "—",
  });

  const ROW_EXPORT_COLS = [
    { key: "bookingId", label: "Booking ID" },
    ...CUSTOMER_EXPORT_COLS,
    ...(showSiTeam ? [{ key: "siTeam", label: "SI Team", format: (v) => v || "-" }] : []),
    { key: "date", label: "Booking Date", format: exportDate },
    { key: "poNumber", label: "PO Number", format: poNumberValue },
    { key: "outstandingQty", label: "Total Booking Qty" },
    { key: "allocatedQty", label: "Allocated Against Booking" },
    { key: "pendingIndentQty", label: "Pending Indent Qty" },
  ];

  // One busy key per booking and format, so a row's icon spins while its file
  // is built and a second click is ignored — see useBusyAction.
  const handleRowPDF = (order) => {
    runRow(`pdf:${order.orderNumber}`, async () => {
      const { exportToPDF } = await import("../../utils/exportUtils");
      const cols = [
        ...ROW_EXPORT_COLS,
        { key: "sku", label: "SKU Code" },
        { key: "quantity", label: "Quantity" },
      ];
      const items = (order.items || []).map((it) => ({
        ...rowExportBlock(order),
        sku: it.product?.code || it.product?.name || "-",
        quantity: it.orderQuantity ?? it.quantity ?? 0,
      }));
      const ok = exportToPDF(
        items,
        cols,
        `Booking ${order.orderNumber} — ${order.customer || ""}`,
        `Booking_${order.orderNumber}`,
      );
      return ok;
    }, { error: "PDF download failed" });
  };

  const handleRowExcel = (order) => {
    runRow(`excel:${order.orderNumber}`, async () => {
      const { exportToExcel } = await import("../../utils/exportUtils");
      const cols = [
        ...ROW_EXPORT_COLS,
        { key: "sku", label: "SKU Code" },
        { key: "productName", label: "Product Name" },
        { key: "quantity", label: "Quantity" },
      ];
      const items = (order.items || []).map((it) => ({
        ...rowExportBlock(order),
        sku: it.product?.code || "-",
        productName: it.product?.name || "-",
        quantity: it.orderQuantity ?? it.quantity ?? 0,
      }));
      const ok = exportToExcel(
        items,
        cols,
        `Booking_${order.orderNumber}`,
      );
      return ok;
    }, { error: "Excel download failed" });
  };

  const renderSortIcon = (field) => {
    if (sortBy !== field) return null;
    return sortOrder === "asc" ? (
      <ChevronUp size={14} className="inline ml-1" />
    ) : (
      <ChevronDown size={14} className="inline ml-1" />
    );
  };

  return (
    <div className="flex flex-col gap-4">
      {/* max-h, not a fixed height: a short list shouldn't leave 600px of empty
          box between the last row and the pagination bar. */}
      <div className="overflow-auto w-full border border-slate-200 rounded-xl bg-white shadow-sm max-h-[600px]">
        <table className="w-full text-left border-collapse whitespace-nowrap">
          <thead className="sticky top-0 bg-slate-50 z-10 shadow-sm">
            <tr className="text-xs text-slate-500 font-bold uppercase select-none">
              <th className="px-5 py-3 border-b border-slate-200 text-center w-[4%]">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={toggleSelectAll}
                  className="w-4 h-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500 cursor-pointer"
                  title="Select all bookings"
                />
              </th>
              <th className="px-5 py-3 border-b border-slate-200">Booking ID</th>
              {seesCustomers && <th className="px-5 py-3 border-b border-slate-200">Customer Name</th>}
              {seesCustomers && <th className="px-5 py-3 border-b border-slate-200">Company Name</th>}
              {/* The customer's shop, as the booking stamped it (the master
                  record is the fallback) — see shopNumberOf. Same column, same
                  rule and same label as the Sales Desk and Indent History. */}
              {seesCustomers && <th className="px-5 py-3 border-b border-slate-200">Shop No.</th>}
              {showSiTeam && <th className="px-5 py-3 border-b border-slate-200">SI Team</th>}
              <th className="px-5 py-3 border-b border-slate-200">PO Number</th>
              {/* Beside the PO number it describes. */}
              <th className="px-5 py-3 border-b border-slate-200">PO Status</th>
              <th
                className="px-5 py-3 border-b border-slate-200 cursor-pointer hover:bg-slate-100"
                onClick={() => handleSort("date")}
              >
                Date {renderSortIcon("date")}
              </th>
              <th className="px-5 py-3 border-b border-slate-200 text-center">
                Items
              </th>
              {/* The booking quantity bifurcation, from the server
                  (backend/utils/bookingBifurcation.js). The Items column beside
                  it keeps its meaning — the quantity the booking HOLDS — and
                  these three say how that quantity is covered, which is the
                  question a part-fulfilled booking raises and the one the
                  drawer used to be the only place to answer. */}
              <th className="px-5 py-3 border-b border-slate-200 text-center" title="Outstanding quantity you are waiting for">
                Total Booking
              </th>
              <th className="px-5 py-3 border-b border-slate-200 text-center" title="Stock set aside for this booking">
                Allocated
              </th>
              <th className="px-5 py-3 border-b border-slate-200 text-center" title="Still to be procured — no stock covers it yet">
                Pending Indent
              </th>
              <th className="px-5 py-3 border-b border-slate-200 text-center">
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-sm">
            {loading ? (
              <TableSkeleton rows={8} columns={columnCount} cellClass="px-5 py-4" />
            ) : searching ? (
              <TableSearchingRow columns={columnCount} label="Searching bookings..." />
            ) : currentOrders.length > 0 ? (
              currentOrders.map((order) => (
                <tr
                  key={order.id}
                  className="hover:bg-slate-50 transition-colors cursor-pointer"
                  onClick={() => openBooking(order)}
                >
                  <td className="px-5 py-4 text-center">
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(order.orderNumber)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        e.stopPropagation();
                        toggleSelectId(order.orderNumber);
                      }}
                      className="w-4 h-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500 cursor-pointer"
                    />
                  </td>
                  <td className="px-5 py-4 font-bold text-slate-800">
                    <div className="flex items-center gap-2">
                      <span>{order.orderNumber}</span>
                      {hasIndent(order) && (
                        <span
                          className="inline-flex items-center gap-1 text-[9px] font-bold text-amber-700 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded-full uppercase tracking-wide"
                          title="This booking has items to raise an indent for"
                        >
                          <PackageX size={10} /> Indent
                        </span>
                      )}
                    </div>
                  </td>
                  {seesCustomers && (
                    /* WHO the customer is. Previously this cell stacked the name
                       over the company to save a column, on the reasoning that a
                       booking list which scrolls sideways is worse than a
                       two-line cell. That is still true in general, but it made
                       the two facts impossible to scan down and impossible to
                       tell apart when one was missing - which is exactly the
                       complaint. They are now separate columns, and the
                       location/phone line stays here under the name it belongs
                       to. The table's own `overflow-x-auto` covers narrow
                       screens. */
                    <td className="px-5 py-4 max-w-[220px]">
                      <div
                        className="font-bold text-slate-700 truncate"
                        title={order.customerName || 'No customer name on the master record'}
                      >
                        {order.customerName || <span className="font-normal text-slate-400">—</span>}
                      </div>
                      {(order.customerLocation || order.customerPhone) && (
                        <div
                          className="text-[11px] text-slate-400 truncate flex items-center gap-1.5"
                          title={[order.customerLocation, order.customerPhone].filter(Boolean).join(' · ')}
                        >
                          {order.customerLocation && (
                            <span className="inline-flex items-center gap-1 min-w-0">
                              <MapPin size={10} className="shrink-0" />
                              <span className="truncate">{order.customerLocation}</span>
                            </span>
                          )}
                          {order.customerLocation && order.customerPhone && <span>·</span>}
                          {order.customerPhone && (
                            <span className="inline-flex items-center gap-1 shrink-0">
                              <Phone size={10} />
                              {order.customerPhone}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                  )}
                  {seesCustomers && (
                    /* Kept as its own column, per the requirement. Shown even
                       when it matches the customer name: a blank here would
                       read as "no company recorded" rather than "same as the
                       name", and the admin cannot tell those apart. */
                    <td className="px-5 py-4 max-w-[200px]">
                      <div className="text-slate-600 truncate" title={order.customerCompany || ''}>
                        {order.customerCompany || <span className="text-slate-400">—</span>}
                      </div>
                    </td>
                  )}
                  {seesCustomers && (
                    /* A dash where neither the booking nor the master record
                       carries a shop number — an honest blank, which says the
                       master record needs filling in. */
                    <td className="px-5 py-4 max-w-[140px]">
                      <div
                        className="text-slate-600 truncate"
                        title={shopNumberOf(order) || 'No shop number on the master record'}
                      >
                        {shopNumberOf(order) || <span className="text-slate-400">—</span>}
                      </div>
                    </td>
                  )}
                  {showSiTeam && (
                    /* Who placed the booking for the customer, as stored on
                       it when it was made. A dash is the customer's own. */
                    <td className="px-5 py-4 max-w-[180px]">
                      <div
                        className="text-slate-600 truncate"
                        title={order.siTeam ? `${order.siTeam}${order.siTeamRole ? ` (${order.siTeamRole})` : ''}` : 'Placed by the customer'}
                      >
                        {order.siTeam || <span className="text-slate-400">—</span>}
                      </div>
                    </td>
                  )}
                  <td className="px-5 py-4 font-medium text-slate-600">
                    {order.poNumber || "-"}
                  </td>
                  <td className="px-5 py-4">
                    <PoStatusBadge
                      status={order.poStatus}
                      locked={poRaised(order)}
                      poNumber={order.poNumber}
                      detail={closedDetail(order)}
                    />
                  </td>
                  <td className="px-5 py-4 text-slate-600">
                    {new Date(order.date).toLocaleDateString()}
                  </td>
                  <td className="px-5 py-4 text-center font-bold text-slate-700">
                    {order.totalQuantity}
                  </td>
                  {/* An em dash where the server sent no split, never a zero:
                      "not known" and "none" are different facts. */}
                  <td className="px-5 py-4 text-center font-bold text-slate-800 tabular-nums">
                    {order.bifurcation?.totalBookedQty ?? <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-5 py-4 text-center font-semibold text-emerald-700 tabular-nums">
                    {order.bifurcation?.allocatedQty ?? <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-5 py-4 text-center font-semibold text-amber-700 tabular-nums">
                    {order.bifurcation?.pendingIndentQty ?? <span className="text-slate-400">—</span>}
                  </td>
                  <td className="px-5 py-4 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        openBooking(order);
                      }}
                      className="p-1.5 text-slate-400 hover:text-primary-600 hover:bg-primary-50 rounded-lg transition-colors focus:outline-none"
                      title="View Details"
                    >
                      <Eye size={18} />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRowPDF(order);
                      }}
                      disabled={isRowBusy(`pdf:${order.orderNumber}`)}
                      className="p-1.5 text-slate-400 hover:text-primary-600 hover:bg-primary-50 rounded-lg transition-colors focus:outline-none"
                      title="Download PDF"
                    >
                      {isRowBusy(`pdf:${order.orderNumber}`)
                        ? <Loader2 size={18} className="animate-spin" />
                        : <FileDown size={18} />}
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRowExcel(order);
                      }}
                      disabled={isRowBusy(`excel:${order.orderNumber}`)}
                      className="p-1.5 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors focus:outline-none"
                      title="Download Excel"
                    >
                      {isRowBusy(`excel:${order.orderNumber}`)
                        ? <Loader2 size={18} className="animate-spin" />
                        : <FileSpreadsheet size={18} />}
                    </button>
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td
                  colSpan={columnCount}
                  className="px-5 py-10 text-center text-slate-400"
                >
                  No bookings found matching your criteria.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* The counts would describe the previous query until the search lands. */}
      {!searching && (
        <div className="px-4 py-3 border border-slate-200 rounded-xl bg-white shadow-sm">
          <Pagination
            page={currentPage}
            pageSize={limit}
            totalItems={orders.length}
            onPageChange={setPage}
          />
        </div>
      )}
    </div>
  );
};
