import { useState, useEffect } from "react";
import { useNavigate, useLocation, useSearchParams } from "react-router-dom";
import { PageHeader } from "../../components/common/PageHeader";
import { BulkUploadCard } from "../../components/upload/BulkUploadCard";
import { ExcelPreviewTable } from "../../components/tables/ExcelPreviewTable";
import { ImportSummaryCard } from "../../components/cards/ImportSummaryCard";
import { ErrorPanel } from "../../components/cards/ErrorPanel";
import { ERPButton } from "../../components/ui";
import { useBulkImportStore } from "../../store/bulkImportStore";
import { useCartStore } from "../../store/cartStore";
import { useShowMsilCode } from "../../hooks/useShowMsilCode";
import {
  parseExcelFile,
  downloadTemplate,
  downloadErrorReport,
} from "../../utils/excelParser";
import { reservationsApi } from "../../services/reservations";
import { customersApi } from "../../services/users";
import { CustomerSelect, customerDisplayName } from "../../components/booking/CustomerSelect";
import { useUserStore } from "../../store/userStore";
import { canUseSalesDesk } from "../../utils/permissions";
import toast from "react-hot-toast";
import { Download, AlertTriangle, Check, RefreshCw, PackageCheck, PackageX } from "lucide-react";
import { computeReview, linesFromBulkRows } from "../../utils/bookingReview";
import { Modal } from "../../components/ui/Modal";
import { Button } from "../../components/ui/Button";
import { ProgressBar } from "../../components/ui/ProgressBar";
import { StageProgress } from "../../components/ui/StageProgress";
import { SkeletonLoader } from "../../components/ui/SkeletonLoader";
import { invalidateBookingData } from "../../store/invalidation";

// The stages a sheet goes through, shown while it does. Reading happens in the
// browser; validating is one server request that checks every row against the
// product master and live stock — the slow part for a long sheet.
const UPLOAD_STAGES = [
  { key: "reading", label: "Reading file" },
  { key: "validating", label: "Validating rows" },
  { key: "ready", label: "Ready to book" },
];
const BOOKING_STAGES = [
  { key: "validated", label: "Rows validated" },
  { key: "booking", label: "Creating booking" },
  { key: "done", label: "Done" },
];

export const BulkUpload = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { file, rows, summary, setFile, setRows, updateRow, reset: resetStore } =
    useBulkImportStore();
  // Only to refresh the Selection List badge afterwards. An upload no longer
  // writes to the list, but a booking consumes stock, and any line the customer
  // is already holding is worth re-reading once the numbers have moved.
  const { fetchReservations } = useCartStore();
  /**
   * ── WHO THE UPLOADED SHEET IS FOR ────────────────────────────────────────
   *
   * The same Select Customer that Create Booking offers, and deliberately the
   * same component, API, permission test and server contract — see
   * CustomerSelect and backend/utils/bookingActor.js.
   *
   * MANDATORY for Sales / Admin: uploading a sheet and Continue to Booking are
   * refused until a customer is chosen. A customer uploading their own sheet
   * sees no field and books onto their own account, as always.
   *
   * Chosen, the booking BELONGS to that customer (their Booking History, their
   * indents, their emails) while the signed-in staff member stays its CREATOR —
   * the server stamps `createdBy*` from the token and never from the request
   * body, so the accountability trail cannot be spoofed by the client.
   *
   * `canUseSalesDesk` is the same frontend test Create Booking uses; the server
   * independently refuses anyone without `view_all_bookings`, so this control
   * only decides whether the field is worth drawing.
   */
  const { user } = useUserStore();
  const booksForOthers = canUseSalesDesk(user);
  const [customer, setCustomerState] = useState(null);
  const customerId = customer?._id || customer?.id || null;
  // Set when an upload / Continue is attempted with no customer chosen; shows
  // the red message under Select Customer until one is picked.
  const [customerError, setCustomerError] = useState(null);
  const CUSTOMER_REQUIRED_MSG = "Select a customer before uploading or booking.";

  // Refuses the action when a staff member has not chosen a customer: toast,
  // red message under the field, and focus moved to it. Returns true if blocked.
  const blockWithoutCustomer = () => {
    if (!booksForOthers || customer) return false;
    setCustomerError(CUSTOMER_REQUIRED_MSG);
    toast.error(CUSTOMER_REQUIRED_MSG, { icon: "⚠️" });
    document.getElementById("booking-customer")?.focus();
    return true;
  };

  /*
   * MSIL applicability follows the CUSTOMER the sheet is for, not the
   * salesperson uploading it. It decides whether the template has an MSIL Code
   * column, whether the parser reads one, and whether the preview shows it —
   * so reading it off the staff member would hand a non-MSIL customer's upload
   * a column their account has no codes for.
   *
   * The hook stays the answer for everyone booking on their own account.
   */
  const ownShowMsilCode = useShowMsilCode();
  const showMsilCode = customer
    ? (String(customer.customerCategory || "").toUpperCase() === "MSIL"
      || customer.showMsilCode === true)
    : ownShowMsilCode;
  const [isParsing, setIsParsing] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  // Which stage a running upload is in ('reading' | 'validating'), and how many
  // rows it is working through — null when nothing is running.
  const [stage, setStage] = useState(null);
  const [stageRows, setStageRows] = useState(0);
  const [excludedRowIds, setExcludedRowIds] = useState([]);
  const [outcome, setOutcome] = useState(null);

  /*
   * Back from "+ Add Customer".
   *
   * Customer Management returns here with `?customer=<id>`; the account is
   * selected and the parameter dropped, so a reload cannot re-select it over a
   * later choice. Identical to the handling on Create Booking — same component,
   * same round trip, same reasoning.
   */
  useEffect(() => {
    const id = searchParams.get("customer");
    if (!booksForOthers || !id) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const found = await customersApi.getById(id);
        if (cancelled) return;
        if (found) {
          handleCustomerChange(found);
          toast.success(`${customerDisplayName(found)} selected.`);
        } else {
          toast.error("That customer could not be found. Search for them to select them.");
        }
      } catch {
        if (!cancelled) toast.error("Could not load the customer. Search for them to select them.");
      } finally {
        if (!cancelled) {
          const next = new URLSearchParams(searchParams);
          next.delete("customer");
          setSearchParams(next, { replace: true });
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, booksForOthers]);

  // Clearing the session also clears row exclusions.
  const reset = () => {
    setExcludedRowIds([]);
    resetStore();
  };

  // Selected = importable rows that haven't been excluded.
  const selectedRowIds = rows
    .filter((r) => (r.status === "valid" || r.status === "warning") && !excludedRowIds.includes(r.id))
    .map((r) => r.id);

  const toggleRow = (id) =>
    setExcludedRowIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );

  const toggleAllRows = (ids) =>
    setExcludedRowIds((prev) => {
      const allSelected = ids.every((id) => !prev.includes(id));
      // If all are currently selected, exclude them all; otherwise select all.
      return allSelected
        ? Array.from(new Set([...prev, ...ids]))
        : prev.filter((id) => !ids.includes(id));
    });

  const validateRows = async (rowsToValidate) => {
    // Validated under the CHOSEN customer's rules — brand access, MSIL, MOQ.
    // Without this the preview would be checked against the uploader and the
    // commit against the customer, so a clean sheet could still be refused on
    // the Continue button. See validateBulk on the server.
    const validatedRows = await reservationsApi.validateBulk(rowsToValidate, { customerId });
    setRows(validatedRows);
    return validatedRows;
  };

  /**
   * Choosing (or clearing) the customer throws the session away.
   *
   * The rows on screen were parsed and validated against the PREVIOUS account's
   * brand access, MSIL applicability and MOQ, so every status badge on them is
   * an answer to a question nobody is asking any more. Keeping them would let a
   * sheet validated for one customer be booked onto another.
   */
  const handleCustomerChange = (next) => {
    const sameAsBefore = (next?._id || next?.id || null) === customerId;
    setCustomerState(next || null);
    if (next) setCustomerError(null);
    if (!sameAsBefore) reset();
  };

  const handleUpload = async (uploadedFile) => {
    if (blockWithoutCustomer()) return;
    setIsParsing(true);
    setFile(uploadedFile);
    let at = "reading";
    setStage(at);
    setStageRows(0);
    try {
      const parsed = await parseExcelFile(uploadedFile, showMsilCode);
      setStageRows(parsed.length);
      at = "validating";
      setStage(at);
      const validatedRows = await validateRows(parsed);

      const hasErrors = validatedRows.some(r => r.status === 'error');
      if (hasErrors) {
        toast.error("File parsed with validation errors");
      } else {
        toast.success("Excel file parsed and validated successfully");
      }
    } catch (error) {
      // Say which stage failed: a file that cannot be read needs a different
      // fix from rows the server rejected.
      toast.error(
        error.response?.data?.message
          || (at === "reading"
            ? `Could not read ${uploadedFile?.name || "the file"} — check it is a valid Excel/CSV file.`
            : "Failed to validate the rows. Please try again."),
      );
      setFile(null);
    } finally {
      setIsParsing(false);
      setStage(null);
    }
  };

  // Rows edited after upload lose their server validation ('pending' status)
  // until they go through validate-bulk again.
  const hasPendingRows = rows.some((r) => r.status === "pending");
  const selectedCount = rows.filter(
    (r) => (r.status === "valid" || r.status === "warning") && selectedRowIds.includes(r.id),
  ).length;
  const canConfirm =
    summary.invalidRows === 0 && selectedCount > 0 && !hasPendingRows && !isConfirming;

  // The rows that will actually be booked, and how they split between stock and
  // indent. Computed from the SELECTED rows themselves — with the Selection List
  // out of the flow, the file is now exactly the set that gets committed, so the
  // preview and the outcome cannot disagree.
  const selectedRows = rows.filter(
    (r) => (r.status === "valid" || r.status === "warning") && r.product && selectedRowIds.includes(r.id),
  );
  const bookingItems = selectedRows.map((r) => ({
    productId: r.product.id,
    quantity: Number(r.quantity) || 0,
  }));
  // Shown inline above the button. The blocking review popup is gone — an
  // uploaded sheet books directly now — so the indent split has to be visible
  // BEFORE the click rather than announced after it.
  const shortfall = computeReview(linesFromBulkRows(selectedRows));
  const indentUnits = shortfall.pending.reduce((n, p) => n + p.pending, 0);
  const bookableUnits = shortfall.available.reduce((n, a) => n + a.bookable, 0);

  const handleRevalidate = async () => {
    setIsParsing(true);
    setStage("validating");
    setStageRows(rows.length);
    try {
      await validateRows(rows);
      toast.success("Rows re-validated");
    } catch (error) {
      toast.error(error.response?.data?.message || "Failed to re-validate rows");
    } finally {
      setIsParsing(false);
      setStage(null);
    }
  };

  /**
   * "Continue to Booking" — create the booking, in one step.
   *
   * The upload used to be staged through the Selection List: this handler
   * reserved every row, then asked the customer to confirm the list. That was
   * the wrong shape for a sheet. Uploading a booking sheet IS the instruction to
   * book, so the second prompt asked the same question twice — and if the
   * customer closed the page at it, the entire file was left stranded in their
   * Selection List, where the confirm would later sweep it into an unrelated
   * booking. Worse, that confirm committed the WHOLE list, so lines the customer
   * was already holding arrived inside a booking made from a file that never
   * mentioned them.
   *
   * One request now reserves and confirms only the selected rows, inside a
   * single transaction on the server. The sheet either becomes a booking — plus
   * an indent for anything stock could not cover — or nothing is written and the
   * rows stay here with the reason. Nothing passes through the Selection List.
   */
  const handleContinue = async () => {
    if (blockWithoutCustomer()) return;
    if (bookingItems.length === 0) {
      toast.error("Select at least one row to book.");
      return;
    }

    setIsConfirming(true);
    try {
      const result = await reservationsApi.directBooking(bookingItems, { customerId });

      // The upload has been committed, so the session is cleared — the rows are
      // now a booking and re-submitting them would book them twice.
      reset();
      // A booking consumes stock and may close an indent the customer was
      // holding, so the list badge should not keep showing the old position.
      fetchReservations();
      // Booking History, the Sales Desk, indents and the dashboard figures are
      // now out of date wherever they were last loaded.
      invalidateBookingData();

      setOutcome({
        /*
         * Whose booking it is, as the SERVER resolved it — not the name in the
         * picker. The two agree, but only one of them is the record, and a
         * confirmation screen that reports the client's own guess is how a
         * booking silently lands on the wrong account without anybody noticing.
         *
         * Only when somebody booked ON BEHALF of a customer. `createdBy` is
         * non-null exactly then (it is the staff stamp), so it is the server's
         * own answer to "was this placed for somebody else" — and telling a
         * customer who uploaded their own sheet that it was booked for
         * themselves is noise.
         */
        customer: result?.createdBy ? (result?.customer?.name || null) : null,
        outcome: result?.outcome || (result?.totals?.totalConfirmed > 0 ? "booking" : "indent"),
        orderId: result?.orderId || "",
        indentId: result?.indentId || "",
        poNumber: result?.poNumber || "",
        confirmed: result?.totals?.totalConfirmed ?? 0,
        pending: result?.totals?.totalPending ?? 0,
        lines: (result?.summary || []).length,
      });
    } catch (err) {
      // Nothing was written — the whole request is one transaction — so the rows
      // are still on screen and can be corrected and re-submitted. The server's
      // message names the offending SKU.
      toast.error(
        err.response?.data?.message || err.message || "Failed to create the booking from this upload.",
      );
    } finally {
      setIsConfirming(false);
    }
  };

  const goTo = (path) => {
    setOutcome(null);
    navigate(path);
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Bulk Booking Upload"
        actions={
          <ERPButton variant="outline" size="sm" onClick={() => reset()} disabled={isParsing || isConfirming}>
            Reset Session
          </ERPButton>
        }
      />

      <p className="text-slate-600">
        Upload bookings using an Excel template, then click{" "}
        <span className="font-semibold">Continue to Booking</span> to create the booking directly —
        the sheet does not go through your Selection List. Lines covered by stock become a booking
        and appear in <span className="font-semibold">Booking History</span>; anything short becomes
        an indent and appears in <span className="font-semibold">Indent History</span>.
      </p>

      <div className="grid grid-cols-1 lg:grid-cols-[30fr_70fr] gap-8 items-start">
        <div className="flex flex-col gap-6">
          {/* SELECT CUSTOMER — Sales / Admin only, and mandatory. The sheet is
              booked onto the chosen customer's account. Above the drop zone because it changes
              what a valid sheet IS: the template's columns, the brands that
              resolve, and the MOQ every quantity is checked against. */}
          {booksForOthers && (
            <div className="bg-white border border-slate-200 p-5 rounded-xl">
              <CustomerSelect
                value={customer}
                onChange={handleCustomerChange}
                disabled={isParsing || isConfirming}
                returnTo={`${location.pathname}${location.search || ""}`}
                required
                requiredError={customerError}
                hint="Required — the booking from this sheet is created on the customer's account and appears in their Booking History."
              />
              {customer && (
                <p className="mt-3 text-[11px] text-slate-500 leading-relaxed">
                  Rows are validated against <span className="font-semibold">{customerDisplayName(customer)}</span>'s
                  brand access, MSIL setting and minimum order quantity. You remain the booking's creator
                  in Activity Logs.
                </p>
              )}
            </div>
          )}

          <BulkUploadCard
            file={file}
            onUpload={handleUpload}
            onRemove={() => { if (!isParsing && !isConfirming) reset(); }}
            isLoading={isParsing}
          />

          <div className="bg-white border border-slate-200 p-6 rounded-xl">
            <h4 className="font-bold text-slate-800 mb-2">Validation Rules</h4>
            <ul className="text-sm text-slate-600 list-disc list-inside space-y-1">
              <li>
                {showMsilCode ? "SKU Code / MSIL Code & Quantity" : "SKU Code & Quantity"} are
                validated.
              </li>
              <li>Duplicates will be automatically merged.</li>
              <li>Quantities exceeding available stock will be flagged.</li>
            </ul>

            <div className="mt-4 flex flex-col gap-2">
              <p className="text-xs font-semibold text-slate-500">Download a bulk upload template:</p>
              <ERPButton
                variant="outline"
                className="w-full"
                onClick={() => downloadTemplate(showMsilCode)}
              >
                <Download size={16} className="mr-2" />
                Download Bulk Upload Template
              </ERPButton>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-6">
          {/* A sheet being read or validated: say which stage it is in and how
              many rows, rather than leaving the old preview (or nothing) up. */}
          {stage === "reading" || (stage === "validating" && rows.length === 0) ? (
            <div className="bg-white border border-slate-200 rounded-xl p-6 flex flex-col gap-5" aria-busy="true">
              <StageProgress stages={UPLOAD_STAGES} current={stage} />
              <ProgressBar
                label={stage === "reading"
                  ? `Reading ${file?.name || "file"}…`
                  : `Validating ${stageRows.toLocaleString()} row${stageRows === 1 ? "" : "s"} against the product master and live stock…`}
                detail="Large files can take a little while. Please keep this page open."
              />
              <div className="flex flex-col gap-3">
                {Array.from({ length: 5 }).map((_, i) => (
                  <SkeletonLoader key={i} variant="text" className={i % 2 ? "w-3/4" : "w-full"} />
                ))}
              </div>
            </div>
          ) : file ? (
            <>
              {stage === "validating" && (
                <div className="bg-white border border-slate-200 rounded-xl p-4" aria-busy="true">
                  <ProgressBar label={`Re-validating ${stageRows.toLocaleString()} row(s)…`} />
                </div>
              )}
              <ImportSummaryCard summary={summary} />

              <ErrorPanel rows={rows} />

              {summary.invalidRows > 0 && (
                <div className="flex justify-end">
                  <ERPButton
                    variant="outline"
                    size="sm"
                    onClick={() => downloadErrorReport(rows, showMsilCode)}
                    className="text-error-600 border-error-200 hover:bg-error-50"
                  >
                    <AlertTriangle size={14} className="mr-2" /> Download Error
                    Report
                  </ERPButton>
                </div>
              )}

              <ExcelPreviewTable
                rows={rows}
                onUpdateRow={updateRow}
                selectedIds={selectedRowIds}
                onToggleRow={toggleRow}
                onToggleAll={toggleAllRows}
                showMsilCode={showMsilCode}
              />

              {/* What the click will produce, stated before it happens. The
                  booking is created directly, so there is no review popup to
                  carry this — and a customer who uploads 900 units of something
                  with 12 in stock must not discover the split afterwards. */}
              {indentUnits > 0 && (
                <div className="flex items-start gap-3 p-4 rounded-xl bg-amber-50 border border-amber-200">
                  <PackageX size={18} className="text-amber-600 shrink-0 mt-0.5" />
                  <div className="text-sm text-amber-900">
                    <p className="font-bold">
                      {bookableUnits > 0
                        ? `${bookableUnits} unit(s) will be booked now; ${indentUnits} will move to an indent.`
                        : `None of the ${indentUnits} uploaded unit(s) are in stock — this will raise an indent, not a booking.`}
                    </p>
                    <p className="text-xs mt-1 text-amber-800">
                      {shortfall.pending
                        .slice(0, 4)
                        .map((p) => `${p.code} (${p.available} of ${p.requested} in stock)`)
                        .join(", ")}
                      {shortfall.pending.length > 4 && ` and ${shortfall.pending.length - 4} more`}
                      . Indented lines are fulfilled automatically when material is inwarded.
                    </p>
                  </div>
                </div>
              )}

              {/* The booking is one server transaction over every selected row;
                  for a long sheet that is noticeable, and leaving the page
                  half-way is exactly what must not happen. */}
              {isConfirming && (
                <div className="bg-white border border-emerald-200 rounded-xl p-5 flex flex-col gap-4" aria-busy="true">
                  <StageProgress stages={BOOKING_STAGES} current="booking" />
                  <ProgressBar
                    tone="success"
                    label={`Reserving stock and creating the booking for ${selectedCount} line${selectedCount === 1 ? "" : "s"}…`}
                    detail="Nothing is saved until every line succeeds. Please keep this page open."
                  />
                </div>
              )}

              <div className="flex justify-end mt-4 gap-4">
                {hasPendingRows && (
                  <ERPButton
                    variant="outline"
                    size="lg"
                    disabled={isParsing || isConfirming}
                    onClick={handleRevalidate}
                    className="w-full md:w-auto px-6"
                  >
                    <RefreshCw size={16} className={`mr-2 ${isParsing ? "animate-spin" : ""}`} />
                    Re-validate Edited Rows
                  </ERPButton>
                )}
                {/* One button, one step. It creates the booking — the sheet does
                    not pass through the Selection List. */}
                <ERPButton
                  variant="success"
                  size="lg"
                  disabled={!canConfirm || isParsing}
                  loading={isConfirming}
                  onClick={handleContinue}
                  className="w-full md:w-auto px-8 shadow-md bg-green-600 hover:bg-green-700 ring-2 ring-green-300"
                >
                  {!isConfirming && <Check size={18} className="mr-2 text-white" />}
                  {isConfirming ? "Creating booking…" : `Continue to Booking (${selectedCount})`}
                </ERPButton>
              </div>
            </>
          ) : (
            <div className="bg-slate-50 border border-slate-200 border-dashed rounded-xl h-64 flex items-center justify-center text-slate-400">
              Upload a file to see preview and validation results.
            </div>
          )}
        </div>
      </div>

      {/* No review popup here. A bulk upload books directly, and the split
          between stock and indent is shown inline above the button instead — see
          the shortfall notice. The individual booking screen still reviews,
          because there the customer is assembling a list item by item rather
          than submitting a file they have already checked. */}

      {/* WHERE THE UPLOAD ACTUALLY WENT. A file can produce a booking, an
          indent, or both, and each lives in its own history — so the outcome
          names what was created and links to the screen that holds it. */}
      <Modal
        isOpen={!!outcome}
        onClose={() => setOutcome(null)}
        title={
          outcome?.outcome === "indent"
            ? "Indent Raised"
            : outcome?.outcome === "booking+indent"
              ? "Booking Confirmed with Indent"
              : "Booking Confirmed"
        }
        size="sm"
      >
        {outcome && (
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <div className={`w-11 h-11 rounded-full flex items-center justify-center ${
                outcome.outcome === "indent" ? "bg-amber-50" : "bg-emerald-50"
              }`}>
                {outcome.outcome === "indent"
                  ? <PackageX size={22} className="text-amber-600" />
                  : <PackageCheck size={22} className="text-emerald-600" />}
              </div>
              <div>
                <p className="text-sm font-bold text-slate-800">
                  {outcome.outcome === "indent"
                    ? `Indent ${outcome.indentId}`
                    : `Booking ${outcome.orderId}`}
                </p>
                <p className="text-xs text-slate-500">
                  {outcome.lines} line{outcome.lines === 1 ? "" : "s"} from your upload
                  {outcome.customer ? <> · for <span className="font-semibold text-slate-700">{outcome.customer}</span></> : null}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 text-center">
                <p className="text-2xl font-black text-emerald-700">{outcome.confirmed}</p>
                <p className="text-[10px] font-bold text-emerald-600 uppercase tracking-wider mt-1">Units Booked</p>
              </div>
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-center">
                <p className="text-2xl font-black text-amber-700">{outcome.pending}</p>
                <p className="text-[10px] font-bold text-amber-600 uppercase tracking-wider mt-1">Units → Indent</p>
              </div>
            </div>

            <p className="text-xs text-slate-500 leading-relaxed">
              {outcome.outcome === "indent"
                ? `None of the uploaded quantity was in stock, so no booking was created. Indent ${outcome.indentId} is tracked in Indent History and fulfilled when material is inwarded.`
                : outcome.outcome === "booking+indent"
                  ? `Booking ${outcome.orderId} holds the ${outcome.confirmed} unit(s) available now. The remaining ${outcome.pending} are on indent ${outcome.indentId}.`
                  : `Booking ${outcome.orderId} holds all ${outcome.confirmed} uploaded unit(s).`}
            </p>

            <div className="flex justify-end gap-3 mt-1">
              {/* Indent-only or combined: show Indent History button */}
              {(outcome.outcome === "indent" || outcome.outcome === "booking+indent" || outcome.pending > 0) && (
                <Button
                  variant={outcome.outcome === "indent" ? "primary" : "secondary"}
                  onClick={() => goTo("/orders/indent-history")}
                >
                  View Indent History
                </Button>
              )}
              {/* Booking-only or combined: show Booking History button.
                  Never shown for indent-only outcomes. */}
              {outcome.outcome !== "indent" && (outcome.confirmed > 0 || outcome.outcome === "booking" || outcome.outcome === "booking+indent") && (
                <Button variant="primary" onClick={() => goTo("/orders/history")}>
                  View Booking History
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
export default BulkUpload;
