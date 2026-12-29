import { ChevronUp, ChevronDown, Eye, FileDown, FileSpreadsheet, PackageCheck, MapPin, Phone, Loader2 } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { IndentStatusBadge } from "../ui/IndentStatusBadge";
import { indentDetailPath } from "../../routes/recordPaths";
import { useBusyAction } from "../../hooks/useBusyAction";
import toast from "react-hot-toast";
import { useIndentHistoryStore } from "../../store/indentHistoryStore";
import { useUserStore } from "../../store/userStore";
import { Pagination } from "../ui/Pagination";
import { TableSkeleton } from "../ui/TableSkeleton";
import { TableSearchingRow } from "../ui/TableSearchingRow";
import {
  CUSTOMER_EXPORT_COLS, customerExportRow, exportDate, poNumberValue,
} from "../../utils/historyExportColumns";

import { canUseSalesDesk } from "../../utils/permissions";
export const IndentHistoryTable = () => {
  /*
   * An indent opens as its OWN PAGE, not as a panel over this table. See
   * components/drawer/DetailSurface.jsx.
   */
  const navigate = useNavigate();
  const openIndent = (indent) => navigate(indentDetailPath(indent.indentNumber));
  const {
    indents,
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
  } = useIndentHistoryStore();
  const { run: runRow, isBusy: isRowBusy } = useBusyAction();

  // Customer columns/filters/cards follow the sales-desk cell (view_all_bookings),
  // not the Super Admin role name: staff granted every booking need to see whose it is.
  const seesCustomers = useUserStore((s) => canUseSalesDesk(s.user));

  const totalPages = Math.max(1, Math.ceil(indents.length / limit));
  const currentPage = Math.min(page, totalPages);
  const currentIndents = indents.slice((currentPage - 1) * limit, currentPage * limit);
  const allSelected = indents.length > 0 && indents.every((r) => selectedIds.includes(r.id));

  const handleSort = (field) => {
    if (sortBy === field) setSort(field, sortOrder === "asc" ? "desc" : "asc");
    else setSort(field, "desc");
  };

  // One row per SKU line, so a single-indent export matches the bulk export
  // shape — same customer block, same helper as Booking History.
  const rowsFor = (indent) =>
    indent.lines.map((l) => ({
      ...customerExportRow({ profile: indent.customerProfile }),
      indentNumber: indent.indentNumber || "—",
      bookingId: indent.bookingId || "—",
      bookingDate: indent.bookingDate,
      poNumber: indent.poNumber,
      sku: l.product?.code || "—",
      msilCode: l.product?.msilCode || "—",
      quantity: l.pendingQuantity || 0,
      available: l.product?.availableStock ?? 0,
    }));

  const rowCols = [
    { key: "indentNumber", label: "Indent No" },
    { key: "bookingId", label: "Booking ID" },
    ...CUSTOMER_EXPORT_COLS,
    { key: "bookingDate", label: "Booking Date", format: exportDate },
    { key: "poNumber", label: "PO Number", format: poNumberValue },
    { key: "sku", label: "SKU Code" },
    { key: "msilCode", label: "MSIL Code" },
    { key: "quantity", label: "Indent Qty" },
    { key: "available", label: "Available Qty" },
  ];

  // One busy key per indent and format — see useBusyAction.
  const handleRowPDF = (indent) => {
    runRow(`pdf:${indent.id}`, async () => {
      const { exportToPDF } = await import("../../utils/exportUtils");
      return exportToPDF(
        rowsFor(indent),
        rowCols,
        `Indent ${indent.indentNumber || ""} — ${indent.customer || ""}`,
        `Indent_${indent.indentNumber || indent.id}`,
      );
    }, { error: "PDF download failed" });
  };

  const handleRowExcel = (indent) => {
    runRow(`excel:${indent.id}`, async () => {
      const { exportToExcel } = await import("../../utils/exportUtils");
      return exportToExcel(
        rowsFor(indent),
        rowCols,
        `Indent_${indent.indentNumber || indent.id}`,
      );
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

  /* The customer block is three columns now — Customer Name, Company Name and
     Shop No. — and all three ride on the same cell: a customer's own indents
     would show one shop number repeated down every row, which is noise, not
     information. The export still carries it for everyone. */
  const colCount = seesCustomers ? 11 : 8;

  return (
    <div className="flex flex-col gap-4">
      {/* max-h, not a fixed height: a short list shouldn't leave empty space
          between the last row and the pagination bar. */}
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
                  title="Select all indents"
                />
              </th>
              <th className="px-5 py-3 border-b border-slate-200">Indent No</th>
              <th className="px-5 py-3 border-b border-slate-200">Booking ID</th>
              {seesCustomers && <th className="px-5 py-3 border-b border-slate-200">Customer Name</th>}
              {seesCustomers && <th className="px-5 py-3 border-b border-slate-200">Company Name</th>}
              {/* The customer's shop, from the master record — a reservation
                  carries no snapshot of its own. Same column, same label as
                  the Sales Desk and Booking History. */}
              {seesCustomers && <th className="px-5 py-3 border-b border-slate-200">Shop No.</th>}
              {/* WHERE THIS INDENT STANDS. The table had no status column at
                  all, so a cancelled indent and one still awaiting stock were
                  told apart only by a badge beside the number — and the status
                  FILTER selected rows the reader could not then distinguish.
                  'PO Expired' and 'Cancelled' are deliberately different
                  words and colours here, exactly as on the other two screens. */}
              <th className="px-5 py-3 border-b border-slate-200">Status</th>
              <th
                className="px-5 py-3 border-b border-slate-200 cursor-pointer hover:bg-slate-100"
                onClick={() => handleSort("date")}
              >
                Date {renderSortIcon("date")}
              </th>
              <th className="px-5 py-3 border-b border-slate-200 text-center">Items</th>
              <th
                className="px-5 py-3 border-b border-slate-200 text-center cursor-pointer hover:bg-slate-100"
                onClick={() => handleSort("qty")}
              >
                Qty {renderSortIcon("qty")}
              </th>
              <th className="px-5 py-3 border-b border-slate-200 text-center">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-sm">
            {loading ? (
              <TableSkeleton rows={8} columns={colCount} cellClass="px-5 py-4" />
            ) : searching ? (
              <TableSearchingRow columns={colCount} label="Searching indents..." />
            ) : currentIndents.length > 0 ? (
              currentIndents.map((indent) => (
                <tr
                  key={indent.id}
                  /* A closed indent is still a readable record, not a greyed-out
                     one: the badge says it is closed and the row stays legible
                     so it can be searched, opened and exported like any other. */
                  className="hover:bg-slate-50 transition-colors cursor-pointer"
                  onClick={() => openIndent(indent)}
                >
                  <td className="px-5 py-4 text-center">
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(indent.id)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        e.stopPropagation();
                        toggleSelectId(indent.id);
                      }}
                      className="w-4 h-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500 cursor-pointer"
                    />
                  </td>
                  <td className="px-5 py-4 font-bold text-amber-700">
                    <div className="flex items-center gap-2">
                      <span>{indent.indentNumber || "—"}</span>
                      {indent.allReady && (
                        <span
                          className="inline-flex items-center gap-1 text-[9px] font-bold text-emerald-700 bg-emerald-100 border border-emerald-200 px-1.5 py-0.5 rounded-full uppercase tracking-wide"
                          title="Stock is available for every line in this indent"
                        >
                          <PackageCheck size={10} /> In Stock
                        </span>
                      )}
                    </div>
                  </td>
                  {/* Blank, not a guess. A standalone indent has no booking
                      behind it, and printing the id a booking WOULD have had
                      sends people to Booking History to look for nothing. */}
                  <td className="px-5 py-4 font-bold text-slate-800">
                    {indent.bookingId || (
                      <span className="text-[10px] font-bold text-amber-600 uppercase tracking-wider">
                        Standalone
                      </span>
                    )}
                  </td>
                  {seesCustomers && (
                    /* WHO the customer is — the same two columns, in the same
                       order, that Booking History settled on. This used to be a
                       single "Customer" cell showing a string that falls back
                       from the master name to the company and then to the login
                       email, so an account with no Customer Name on file showed
                       a company here and there was no way to tell that apart
                       from a customer who is named after their company. The
                       table's own `overflow-auto` covers narrow screens. */
                    <td className="px-5 py-4 max-w-[220px]">
                      <div
                        className="font-bold text-slate-700 truncate"
                        title={indent.customerName || 'No customer name on the master record'}
                      >
                        {indent.customerName || <span className="font-normal text-slate-400">—</span>}
                      </div>
                      {(indent.customerLocation || indent.customerPhone) && (
                        <div
                          className="text-[11px] text-slate-400 truncate flex items-center gap-1.5"
                          title={[indent.customerLocation, indent.customerPhone].filter(Boolean).join(' · ')}
                        >
                          {indent.customerLocation && (
                            <span className="inline-flex items-center gap-1 min-w-0">
                              <MapPin size={10} className="shrink-0" />
                              <span className="truncate">{indent.customerLocation}</span>
                            </span>
                          )}
                          {indent.customerLocation && indent.customerPhone && <span>·</span>}
                          {indent.customerPhone && (
                            <span className="inline-flex items-center gap-1 shrink-0">
                              <Phone size={10} />
                              {indent.customerPhone}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                  )}
                  {seesCustomers && (
                    /* Shown even when it matches the customer name: a blank here
                       would read as "no company recorded" rather than "same as
                       the name", and the admin cannot tell those apart. */
                    <td className="px-5 py-4 max-w-[200px]">
                      <div className="text-slate-600 truncate" title={indent.customerCompany || ''}>
                        {indent.customerCompany || <span className="text-slate-400">—</span>}
                      </div>
                    </td>
                  )}
                  {seesCustomers && (
                    /* A dash where the master record carries no shop number —
                       an honest blank, which says it needs filling in. */
                    <td className="px-5 py-4 max-w-[140px]">
                      <div
                        className="text-slate-600 truncate"
                        title={indent.shopNumber || 'No shop number on the master record'}
                      >
                        {indent.shopNumber || <span className="text-slate-400">—</span>}
                      </div>
                    </td>
                  )}
                  <td
                    className="px-5 py-4"
                    title={[
                      indent.cancelledAt
                        ? `Closed ${new Date(indent.cancelledAt).toLocaleString()}`
                        : null,
                      indent.cancellationReason,
                    ].filter(Boolean).join(" · ") || undefined}
                  >
                    <IndentStatusBadge status={indent.status} />
                  </td>
                  <td className="px-5 py-4 text-slate-600">
                    {indent.date ? new Date(indent.date).toLocaleDateString() : "—"}
                  </td>
                  <td className="px-5 py-4 text-center font-bold text-slate-700">
                    {indent.itemCount}
                  </td>
                  {/* Amber is "still owed". A closed indent owes nothing, so its
                      quantity is printed as a plain record of what was on it. */}
                  <td className={`px-5 py-4 text-center font-black ${indent.cancelled ? "text-slate-400" : "text-amber-600"}`}>
                    {indent.totalQuantity}
                  </td>
                  <td className="px-5 py-4 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        openIndent(indent);
                      }}
                      className="p-1.5 text-slate-400 hover:text-primary-600 hover:bg-primary-50 rounded-lg transition-colors focus:outline-none"
                      title="View Details"
                    >
                      <Eye size={18} />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRowPDF(indent);
                      }}
                      disabled={isRowBusy(`pdf:${indent.id}`)}
                      className="p-1.5 text-slate-400 hover:text-primary-600 hover:bg-primary-50 rounded-lg transition-colors focus:outline-none"
                      title="Download PDF"
                    >
                      {isRowBusy(`pdf:${indent.id}`)
                        ? <Loader2 size={18} className="animate-spin" />
                        : <FileDown size={18} />}
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRowExcel(indent);
                      }}
                      disabled={isRowBusy(`excel:${indent.id}`)}
                      className="p-1.5 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors focus:outline-none"
                      title="Download Excel"
                    >
                      {isRowBusy(`excel:${indent.id}`)
                        ? <Loader2 size={18} className="animate-spin" />
                        : <FileSpreadsheet size={18} />}
                    </button>
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={colCount} className="px-5 py-10 text-center text-slate-400">
                  No indents found matching your criteria.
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
            totalItems={indents.length}
            onPageChange={setPage}
          />
        </div>
      )}
    </div>
  );
};
