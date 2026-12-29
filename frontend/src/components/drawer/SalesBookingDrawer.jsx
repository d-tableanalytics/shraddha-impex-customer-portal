import { useEffect, useRef, useState } from "react";
import {
  X, User, Hash, Calendar as CalendarIcon, Package, Lock, Timer,
  Plus, Trash2, Save, FileCheck2, Loader2, RotateCcw, AlertTriangle, Download, FileText,
  MapPin, Receipt, IndianRupee, Pencil, GripVertical, SlidersHorizontal,
  PackageX, History,
} from "lucide-react";
import { BookingBifurcation } from "../common/BookingBifurcation";
import toast from "react-hot-toast";
import { useSalesStore } from "../../store/salesStore";
import { customerNameOf, companyNameOf, siTeamOf, siTeamLabelOf, shopNumberOf } from "../../utils/bookingParty";
import { useUserStore } from "../../store/userStore";
import { useBusyAction } from "../../hooks/useBusyAction";
import { ERPButton } from "../ui/ERPButton";
import { PoStatusBadge } from "../ui/PoStatusBadge";
import { PoCountdown } from "../ui/PoCountdown";
import { ProductSearchDropdown } from "../ui/ProductSearchDropdown";
import { CodeValue } from "../ui/CodeValue";
import { BookingDetailsModal } from "../modal/BookingDetailsModal";
import { canEditBooking, canAmendBookingItems, canRaisePo, poBlockedReason, canViewLineItemBoxNo, canViewPricing, hasPermission, PERMISSIONS } from "../../utils/permissions";
import { PoConfirmModal } from "../modal/PoConfirmModal";
import { PicklistPreview } from "../pricing/PicklistPreview";
import { PriceTypeSelector } from "../pricing/PriceTypeSelector";
import {
  picklistFromSalesBooking, allocationPicklistFromSalesBooking, dispatchPicklistFromSalesBooking, readyPicklistFromSalesBooking,
  dispatchedPicklistFromSalesBooking,
} from "../../utils/picklistDocument";
import { AllocationsSection } from "./AllocationsSection";
import { DispatchWorkflowSection } from "./DispatchWorkflowSection";
import { SuccessfullyBookedSection } from "./SuccessfullyBookedSection";
import { IndentsSection } from "./IndentsSection";
import { BookingStatusControl, reportStatusChange } from "./BookingStatusControl";
import { Modal } from "../ui/Modal";
import { MsilSupplyDateBar, HeldIndentStatus, isMsilBooking } from "./MsilSupply";
import { PicklistRequestsSection } from "./PicklistAccess";
import { TataPartialPicklistButton, PartialPicklistModal } from "./TataPartialPicklist";
import { followsPartialDispatch, originalBookingRows, originalBookingTotals } from "../../utils/tataDispatch";
import { stageLabel, normalizeStatus, bookingStatusOf, CLOSED_BOOKING_STATUSES } from "../../constants/bookingLifecycle";
import { formatRupees, withGstParts, GST_LABEL, MANUAL_PRICE_TYPE, asPrice } from "../../constants/pricing";
import { formatDisplayDate } from "../../utils/dateValue";
import { isMultipleOf } from "../../utils/moq";
import { onIndentConverted, onPricesUpdated } from "../../services/socketService";
import { DetailSurface, DetailPanel } from "./DetailSurface";
// The server decides whether this booking has a picklist at all — see
// handleOpenPicklist below.
import { salesApi } from "../../services/sales";
import { invalidateBookingData } from "../../store/invalidation";

// Local editable copy of the booking's lines. `id` present = existing row.
//
// `boxNo` rides along read-only: the desk never sets it, it is derived from the
// SKU. The server sends the CURRENT mapping while the PO is pending and the
// stamped one once it is raised, so what is shown here is always the box the
// PO will quote.
const toDraft = (booking) =>
  (booking?.lines || []).map((l) => ({
    id: l.id,
    skuCode: l.skuCode,
    msilCode: l.msilCode,
    boxNo: l.boxNo,
    // The line's TOTAL — confirmed plus indent — because that is what the
    // edit endpoint takes: "make this line 15" means fifteen units for the
    // customer, however stock splits them.
    quantity: (l.confirmedQty || 0) + (l.pendingQty || 0),

    /*
     * READ-ONLY, and never sent back.
     *
     * `handleSave` maps the draft down to { id, skuCode, quantity }, so these
     * three ride along purely so the Price column has something to render. They
     * are ABSENT — not zero — on a response whose reader lacks view_pricing,
     * and `?? null` keeps that distinction: the column is not rendered at all
     * for those users, and a zero here would have looked like a free line.
     *
     * `confirmedQty` is carried because `amount` is rate x CONFIRMED quantity,
     * not rate x the line total above. The two differ on any line stock could
     * only partly cover, and the cell has to be able to say so rather than
     * silently show a figure that does not match the quantity beside it.
     */
    unitPrice: l.unitPrice ?? null,
    amount: l.amount ?? null,
    confirmedQty: l.confirmedQty ?? null,
    // Read-only too: the line's dispatch date (3 days after booking by
    // default, or as the desk set it). Changed from Booking History's Delivery
    // schedule panel, which also emails the customer.
    scheduledDate: l.scheduledDate ?? null,
  }));

/**
 * @param {object}   [props]
 * @param {boolean}  [props.asPage]  Render as the booking's own page rather than
 *        a side panel. The BODY is identical either way — see DetailSurface.
 * @param {Function} [props.onClose] What "done here" means. On a page that is
 *        navigating back to the desk; in a drawer it is the store's close().
 */
export const SalesBookingDrawer = ({ asPage = false, onClose }) => {
  const {
    selected, close: closeSelected, saveItems, raisePo, setPricing, setManualPricing, reorderLines, saving, reloadSelected,
    updateAllocationBatchStatus, updateBookingStatus, cancelBooking, cancelInwardAllocation, openHistory,
    generatePartialPicklist, cancelPartialPicklist, updatePartialPicklist,
    generateDispatchPicklists, setDispatchPicklistStatus, cancelDispatchPicklist,
  } = useSalesStore();
  const { user } = useUserStore();
  const close = onClose || closeSelected;

  const [draft, setDraft] = useState([]);
  const [poInput, setPoInput] = useState("");
  const [showPoBox, setShowPoBox] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const { run: runExport, isBusy: isExporting } = useBusyAction();
  const [showPicklist, setShowPicklist] = useState(false);
  // Booking status and cancellation, managed here (see the bar under the header).
  const mayManageOrders = hasPermission(user, PERMISSIONS.MANAGE_ORDERS);
  // MSIL Supply Date: Sales / Admin set it, before or after the PO. Converting
  // or cancelling an indent the supply check held back is the same authority
  // as choosing where arriving stock goes (Indent Stock Assignment).
  const maySetSupplyDate = hasPermission(user, PERMISSIONS.EDIT_BOOKING_PRE_PO)
    || hasPermission(user, PERMISSIONS.OVERRIDE_PO_LOCK);
  const mayDecideIndent = hasPermission(user, PERMISSIONS.ASSIGN_INDENT_STOCK);
  const mayGeneratePartialPicklist = hasPermission(user, PERMISSIONS.GENERATE_PARTIAL_PICKLIST);
  // Cancelling an INWARD allocation: the same pair the server's route accepts
  // (inventory.routes.js MAY_AMEND_ALLOCATION). Cancelling a PARTIAL PICKLIST
  // is the partial-picklist key alone — the two never stand in for each other.
  const mayAmendInwardAllocation = hasPermission(user, PERMISSIONS.AMEND_INDENT_ALLOCATION) || mayDecideIndent;
  /*
   * May this user correct the indent? The same key the route checks —
   * `edit_booking_pre_po` — and nothing else. See the note at <IndentsSection>
   * for why the drawer's own `editable` is not reused.
   */
  const mayEditIndent = hasPermission(user, PERMISSIONS.EDIT_BOOKING_PRE_PO);

  /**
   * The booking had nothing left after a withdrawal.
   *
   * A STANDALONE-indent booking has no order rows at all — it is composed
   * entirely of its open reservations — so withdrawing the last of them leaves
   * the server with nothing to return. Keeping the drawer open over a booking
   * that no longer exists would show stale numbers and fail every later action
   * with a 404, so it closes and says why.
   */
  const handleBookingEmptied = () => {
    toast.success("Every indent line was withdrawn, so this booking is closed.");
    close();
  };
  const fetchBookings = useSalesStore((s) => s.fetchBookings);
  const refreshAfterSupplyChange = async () => {
    // A Convert here turns indent units into booked ones, which is a change to
    // the booking AND to the indent queue, Upcoming Stock, the dashboard tiles
    // and this booking's history. Those read from their own caches; without
    // this they kept serving the position from before the conversion.
    invalidateBookingData();
    await reloadSelected();
    await fetchBookings?.();
  };
  const [statusBusy, setStatusBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelling, setCancelling] = useState(false);
  // One inward allocation being cancelled: { line, allocation } while the
  // confirmation is open.
  const [allocationToCancel, setAllocationToCancel] = useState(null);
  const [allocationReason, setAllocationReason] = useState("");
  const [cancellingAllocation, setCancellingAllocation] = useState(false);
  // An inward allocation's own pick list, when one is open.
  const [allocationDoc, setAllocationDoc] = useState(null);
  // A partial picklist being edited (a batch from allocationBatches()).
  const [editingPicklist, setEditingPicklist] = useState(null);
  // Whether the tier picker is open. Closed by default on both sides of the PO:
  // before it, because the ordinary path is still to choose the rate in the PO
  // dialog and this is the desk checking what each tier totals; after it,
  // because a raised PO is priced already and this is the correction.
  const [repricing, setRepricing] = useState(false);
  // Rates typed into the Price column while no tier is chosen, keyed by line
  // id, holding only what has been changed and not saved yet.
  const [manualPrices, setManualPrices] = useState({});
  // Admin-only correction of the submitted customer/order details.
  const [editingDetails, setEditingDetails] = useState(false);
  // A customer to pre-select in Edit Details (back from "+ Add Customer").
  const [detailsCustomerId, setDetailsCustomerId] = useState(null);
  const detailsIntent = useSalesStore((s) => s.detailsIntent);
  // Which line is being dragged, and which row the pointer is over.
  const [dragIdx, setDragIdx] = useState(null);
  const [dragOverIdx, setDragOverIdx] = useState(null);

  // `selected` is only replaced on an explicit select / save / raise-PO, so this
  // resyncs the draft with server truth after a write without clobbering
  // in-progress edits on unrelated store updates.
  useEffect(() => {
    setDraft(toDraft(selected));
    setShowPoBox(false);
    setPoInput("");
    setShowModal(false);
    setShowPicklist(false);
    setRepricing(false);
    setEditingDetails(false);
    setDragIdx(null);
    setDragOverIdx(null);
  }, [selected]);

  /**
   * THE DRAWER OPENS ON THE LIST ROW, WHICH HAS NO INDENT LINES.
   *
   * `select(b)` hands the drawer whatever the bookings table already had, so it
   * paints immediately rather than on a spinner. What the list deliberately
   * does NOT carry is `indent`: listing reservation lines is a query per
   * booking, and no column on that table shows them (see `openIndentLinesFor`).
   *
   * So the detail is fetched once per booking, and `indent == null` is the
   * signal — a DETAIL response always carries the block, with an empty `lines`
   * array when there is no open indent, so "absent" and "none" stay different
   * facts. A save already returns the detail shape, which is why this does not
   * fire again afterwards.
   *
   * The ref is what stops a failed fetch retrying forever: `reloadSelected`
   * swallows its error and keeps the row it has, which would otherwise leave
   * `indent` null and re-trigger this effect on every render.
   */
  // Kept across a line save (line ids do not change), dropped with the booking.
  useEffect(() => { setManualPrices({}); }, [selected?.orderId]);

  const indentAsked = useRef(null);
  useEffect(() => {
    const orderId = selected?.orderId;
    if (!orderId || selected.indent != null) return;
    if (indentAsked.current === orderId) return;
    indentAsked.current = orderId;
    reloadSelected();
  }, [selected?.orderId, selected?.indent, reloadSelected]);

  /**
   * Back from "+ Add Customer" in Edit Details: the desk selects the booking
   * and leaves this request in the same update, so it runs AFTER the reset
   * above (effects run in order) and the form opens with the new customer.
   */
  useEffect(() => {
    if (!detailsIntent || detailsIntent.orderId !== selected?.orderId) return;
    if (hasPermission(user, PERMISSIONS.OVERRIDE_PO_LOCK)) {
      setDetailsCustomerId(detailsIntent.customerId || null);
      setEditingDetails(true);
    }
    useSalesStore.setState({ detailsIntent: null });
  }, [detailsIntent, selected?.orderId, user]);

  /**
   * ─────────────────────────────────────────────────────────────────────────
   * LIVE: AN INDENT OF THIS BOOKING WAS CONVERTED SOMEWHERE ELSE
   * ─────────────────────────────────────────────────────────────────────────
   *
   * Stock arriving converts waiting indents by itself, and the Indent Stock
   * Assignment screen converts them by hand — neither of which this drawer is
   * party to. Until now the desk went on showing the old booked figure, the old
   * pending indent, and a pick list derived from both, until somebody reloaded
   * the page.
   *
   * The server announces it (`indent:converted`, booking desk only). Everything
   * on this screen is derived from `selected`, so RE-READING THE BOOKING is the
   * whole fix: the line quantities, the Indents table, Successfully Booked, the
   * allocations and the pick list all come back in step in one request. Nothing
   * is patched in from the payload — a message is a hint that the server has
   * moved on, never a substitute for asking it what to.
   *
   * WHY IT IS NOT ALWAYS IMMEDIATE. Replacing `selected` resets the draft and
   * closes whatever is open (the effect above), so an unguarded re-read would
   * throw away half-typed line edits or prices, or shut a pick list mid-print,
   * the moment an unrelated shipment landed. So the re-read waits for the
   * drawer to be idle, and until then `liveStale` puts a notice at the top with
   * a button — the user decides when to lose nothing.
   *
   * Unthrottled on purpose, unlike the list's subscription: one arriving
   * shipment converts many indents, and a throttle keeps only the LAST payload
   * of a burst — which may well be another customer's booking, leaving this one
   * silently stale. Comparing an order id costs nothing, and the re-read it
   * leads to is guarded by `syncing` below.
   */
  const [liveStale, setLiveStale] = useState(false);
  const syncing = useRef(false);
  useEffect(() => {
    const orderId = selected?.orderId;
    if (!orderId) return undefined;
    return onIndentConverted((payload) => {
      if (payload?.orderId === orderId) setLiveStale("indent");
    }, { throttleMs: 0 });
  }, [selected?.orderId]);

  /*
   * LIVE: A PRICE ON ONE OF THIS BOOKING'S SKUS WAS EDITED IN INVENTORY.
   *
   * Lines already priced keep their stamped rate (applyPricing), so nothing
   * here reprices; what moves is every figure read from the master — indent
   * lines with no order row, and the totals built from them. Same idle-guarded
   * re-read as a conversion. A pending conversion notice is not replaced: it
   * says more, and the one re-read answers both.
   */
  const skuKey = [
    ...(selected?.lines || []).map((l) => l.skuCode),
    ...(selected?.indent?.lines || []).map((l) => l.skuCode),
  ].join("|");
  useEffect(() => {
    if (!selected?.orderId || !skuKey) return undefined;
    const skus = new Set(skuKey.split("|"));
    return onPricesUpdated((payload) => {
      if ((payload?.skuCodes || []).some((s) => skus.has(s))) {
        setLiveStale((was) => was || "price");
      }
    }, { throttleMs: 0 });
  }, [selected?.orderId, skuKey]);

  /**
   * Unsaved line edits. Hoisted above the early return so the live re-read
   * below can refuse to throw them away; the Save/Discard buttons read the
   * same const further down.
   */
  const dirty =
    JSON.stringify(draft.map(({ id, skuCode, quantity }) => ({ id: id || null, skuCode, quantity }))) !==
    JSON.stringify(toDraft(selected).map(({ id, skuCode, quantity }) => ({ id: id || null, skuCode, quantity })));

  /**
   * When a live re-read may replace the booking under the user.
   *
   * Everything here is something the `[selected]` effect would discard or
   * close. `manualPrices` is read raw rather than through `manualDirty` (which
   * is computed after the early return): any typed rate at all blocks the
   * re-read, which is the conservative side of that difference.
   */
  const safeToSync = !dirty
    && Object.keys(manualPrices).length === 0
    && !saving
    && !showModal && !showPicklist && !showPoBox
    && !editingDetails && !repricing
    && !allocationDoc && !allocationToCancel && !confirmCancel && !editingPicklist;

  useEffect(() => {
    if (!liveStale || !safeToSync || syncing.current) return;
    syncing.current = true;
    // Cleared BEFORE the request, not after: a second conversion landing while
    // this one is in flight must leave the flag set so it is read again, rather
    // than be wiped by this call's completion.
    setLiveStale(false);
    // Only this booking is re-read here. The desk around it listens for the
    // same event and marks the other caches stale (SalesDesk.jsx), so doing it
    // again would be a second round of refetches for one conversion.
    Promise.resolve(reloadSelected()).finally(() => { syncing.current = false; });
  }, [liveStale, safeToSync, reloadSelected]);

  if (!selected) return null;

  const locked = selected.locked;
  // Delivered by partial picklists: a Tata customer's booking, or one already
  // carrying a live picklist (utils/tataDispatch.js — the server's own rule).
  const partialDispatch = followsPartialDispatch(selected.customerProfile, selected.lines);
  // The live open-indent balance per SKU, for the partial-dispatch summary
  // (partialRows, below) and the Original Booking table.
  const indentBySku = selected.indent?.lines
    ? selected.indent.lines.reduce((m, l) => ({ ...m, [l.skuCode]: (m[l.skuCode] || 0) + (l.quantity || 0) }), {})
    : undefined;
  /**
   * TWO QUESTIONS, NOT ONE.
   *
   * `reopenable` is the wide authority — may this person reopen the booking at
   * all. It governs rearranging the lines, and after the PO only an Admin
   * holds it.
   *
   * `editable` is the narrow one the ITEMS table asks: may a product be added
   * or a quantity moved. Sales holds it after the PO too
   * (AMEND_BOOKING_POST_PO), and it is closed for EVERYONE once the booking is
   * delivered or cancelled — `selected.amendable`, which the server sends with
   * the booking. A DISPATCHED booking is still amendable; the server bounds it
   * by what has actually shipped rather than refusing it outright.
   *
   * The server enforces both independently; these only decide what the screen
   * offers.
   */
  /**
   * A STANDALONE INDENT BOOKING HAS NO ORDER ROWS TO EDIT.
   *
   * Stock covered none of it, so `runConfirmBooking` wrote no `Order` document
   * and every line exists only as a reservation. The item table, the quantity
   * fields and Raise PO all operate on order rows, and the server's own write
   * paths load the booking from `orders` — so each of them would answer "not
   * found" on a booking the desk is now, correctly, showing.
   *
   * Offering a control that is certain to fail is worse than not offering it,
   * so the item-level affordances are closed here with a reason. Nothing about
   * the INDENT is closed: the Indents table, its MSIL Convert / Cancel and the
   * promised-date controls act on the reservations, which are exactly what this
   * booking is made of.
   */
  const standaloneIndent = Boolean(selected.standaloneIndent);
  /*
   * THE BOOKING'S STAGE, from its lines. `selected.status` cannot answer that
   * for a booking with order rows: the server spreads lockState over it, so it
   * reads 'PO Pending' / 'PO Generated' — never a lifecycle stage and never
   * 'Cancelled'. A standalone booking has no rows and reports its own word.
   */
  const bookingStage = (!standaloneIndent && bookingStatusOf(selected.lines || [])) || selected.status;

  const reopenable = canEditBooking(user, selected) && !standaloneIndent;
  const editable = canAmendBookingItems(user, selected) && !standaloneIndent;
  const showBoxNo = canViewLineItemBoxNo(user);
  const mayRaise = canRaisePo(user, selected) && !standaloneIndent;
  /**
   * An expired booking loses the Raise PO button and gains the reason.
   *
   * A greyed-out button with a tooltip was the obvious alternative and is
   * worse: the action is not temporarily unavailable, it is gone, and the next
   * step is a different booking entirely. Saying so where the button was is
   * the only place the person is looking.
   */
  const expiredReason = poBlockedReason(selected);
  const mayPrice = canViewPricing(user);
  const pricing = selected.pricing || null;
  /**
   * "No pricing" on the Customer Pricing card means the desk prices the lines
   * itself: the Price column becomes an input on every saved line. Once saved
   * the booking carries the `manual` marker and stays in this mode.
   */
  const manualMode = mayPrice && (!pricing?.priceType || pricing.priceType === MANUAL_PRICE_TYPE);
  const manualEdits = Object.keys(manualPrices);
  const manualDirty = manualMode && manualEdits.length > 0;
  const manualInvalid = manualEdits.filter((id) => {
    const raw = manualPrices[id];
    return String(raw ?? "").trim() !== "" && asPrice(raw) === null;
  });
  /**
   * The FULL order value - booked plus indent - with GST.
   *
   * `value.booking` and `value.indent` come from valueBooking() on the server,
   * which has to find a rate for each indent SKU. `withGstParts` is the same
   * helper the picklist and the PDF use, so the three cannot quote different
   * tax.
   *
   * TAXED PER SIDE, THEN ADDED - not taxed on the combined subtotal. The two
   * are invoiced at different times, so each carries its own rounding; and it
   * is what lets the picklist print the two halves separately and still add up
   * to the figure on this card. Rounding the combined subtotal once would leave
   * the two documents a paisa apart and nothing to explain it with.
   */
  const value = selected.value || null;
  const money = withGstParts({
    booked: value?.booking?.amount ?? null,
    indent: value?.indent?.amount ?? null,
  });
  const orderValue = money.orderValue;
  const isOverride = locked && hasPermission(user, PERMISSIONS.OVERRIDE_PO_LOCK);
  /**
   * Correcting submitted details is Admin-only, and the server enforces it with
   * the same key. Hiding the button from Sales is a courtesy so nobody clicks
   * into a 403 - it is not the guard.
   */
  const mayEditDetails = hasPermission(user, PERMISSIONS.OVERRIDE_PO_LOCK);

  /**
   * THE OPEN INDENT, AND WHICH OF ITS LINES ARE STANDALONE.
   *
   * A STANDALONE indent line is one no order row accounts for: stock covered
   * none of that SKU, so the confirmation never wrote an order row for it
   * (`confirmedQty > 0` is the condition) and it exists purely as a
   * reservation. A PARTIAL one is the shortfall on a line that IS an order row,
   * where it also shows as that row's pending quantity.
   *
   * The distinction comes from the SERVER (`line.standalone`, set by
   * `openIndentLinesFor` in backend/utils/bookingJourney.js — the same module
   * that builds the confirmation email, so the two screens cannot drift
   * apart), not from comparing this screen's lists. Deriving it here was
   * subtly wrong: the comparison ran against `draft`, the desk's unsaved
   * working copy, so typing the missing SKU into the draft made the warning
   * about it vanish before anything had been saved — exactly when it still
   * mattered. The old derivation stays only as a fallback for a payload
   * predating the flag.
   *
   * WHERE THESE ROWS GO, AND WHY NOTHING IS COUNTED TWICE
   * -----------------------------------------------------
   * `indentRows` — the WHOLE open indent, both kinds — is the Indents table,
   * the third of the drawer's three. The flag is a column there rather than a
   * split across two tables, so the desk reads one total instead of adding two.
   *
   * `standaloneRows` ALSO appear in All Bookings, the first table, read-only:
   * that table is the complete record of the booking and these materials have
   * no order row to represent them in it. They are not double-counted, because
   * All Bookings and Indents answer different questions — what was ordered, and
   * what is still owed — and no quantity is ever summed across the two.
   * Successfully Booked, the second table, is `confirmedQty` only and shares no
   * units with the indent at all.
   */
  const indentRows = (() => {
    const lines = selected.indent?.lines ?? [];
    return lines.map((l) => ({
      ...l,
      isStandalone: typeof l.standalone === "boolean"
        ? l.standalone
        : !draft.some((d) => d.skuCode === l.skuCode),
    }));
  })();
  const standaloneRows = indentRows.filter((l) => l.isStandalone);
  const standaloneCount = standaloneRows.length;
  const standaloneQty = standaloneRows.reduce((n, l) => n + (l.quantity || 0), 0);

  /**
   * WHICH STANDALONE ROWS ALL BOOKINGS HAS TO APPEND — AND WHEN IT MUST NOT.
   *
   * The rows above are appended to All Bookings because they have no order row
   * to represent them there. On a booking where SOME lines booked, that is
   * exactly right: `draft` holds the lines that did, these are the ones that
   * did not, and together they are the whole request.
   *
   * On a booking where NOTHING booked, it is exactly wrong. The server shapes
   * such a booking from its own reservations, so `selected.lines` — and with
   * it `draft` — already IS every material on the request. Appending the
   * standalone rows on top would print each SKU twice in the same table, which
   * is the one thing the desk must never do with a booking.
   *
   * So: append only what the draft does not already stand for.
   */
  const appendedStandaloneRows = standaloneIndent ? [] : standaloneRows;

  /**
   * THE WHOLE BOOKING'S PARTIAL-DISPATCH POSITION — the rows the Original
   * Booking table lists (AllocationsSection), so the summary bar and the table
   * cannot disagree: every live line, plus each SKU booked entirely on the
   * indent. Re-read from `selected` after every generate / edit / cancel /
   * status change.
   */
  const partialRows = partialDispatch
    ? originalBookingRows(selected.lines, { indentBySku, indentOnlyLines: appendedStandaloneRows })
    : null;
  const partialTotals = partialRows
    ? {
      ...originalBookingTotals(partialRows),
      // Reserved units not yet dispatched: what a cancellation puts back.
      outstanding: partialRows.reduce((n, r) => n + r.breakdown.remainingReservedQty, 0),
    }
    : null;
  /**
   * "+ Create Partial Dispatch" — in the Partial Dispatches table's header, for
   * whoever holds the partial-picklist key. Always shown there; enabled once
   * the PO is raised (stock left inventory then; a partial picklist is carved
   * from what that settled), disabled with the reason before it. Booking never
   * creates a picklist by itself — every one starts from this button. The
   * server enforces all of it.
   */
  const partialDispatchAction = partialDispatch && mayGeneratePartialPicklist
    && selected.poStatus !== "Cancelled" && bookingStage !== "Cancelled"
    ? (
      <span className="inline-flex items-center gap-2">
        {!locked && <span className="text-[11px] text-slate-400">Available once the PO is raised</span>}
        <TataPartialPicklistButton
          booking={selected}
          indentBySku={indentBySku}
          disabled={dirty}
          blockedReason={!locked ? "Available once the PO is raised" : null}
          onGenerate={(payload) => generatePartialPicklist(selected.orderId, payload)}
        />
      </span>
    )
    : null;

  /**
   * HOW WIDE THE SKU COLUMN HAS TO BE — MEASURED FROM THE CODES ON THIS BOOKING.
   *
   * No single fixed floor is right for both bookings. 140px holds "SKU-BOOKED"
   * with room over and cuts "165BM.80-10X12" off mid-code; a floor wide enough
   * for the long one spends a fifth of the row on empty box for every booking
   * that has none. The column is the only one whose content varies in length
   * by a factor of two, so it is the only one worth measuring.
   *
   * This is a MINIMUM, not a width. The table is `table-layout: auto`, so when
   * the row has slack the `w-[30%]` hint still hands the column more than this.
   * It binds only when all eight columns are present and squeezed — which is
   * exactly the case in which a long code used to be clipped at the panel edge.
   *
   * The arithmetic, in the order the pixels are spent:
   *     8.4px  per character of `font-mono` at `text-sm` (14px) in Chrome. The
   *            picker is set in mono (see `compact` on ProductSearchDropdown)
   *            precisely so this number exists — a proportional face has no
   *            per-character width to size a column from.
   *    + 24px  the cell's own `px-3`.
   *    + 40px  the field's chrome: 2px of border, `pl-2.5`, and the `pr-7` held
   *            clear for the search spinner.
   *
   * CAPPED AT 192px, and the cap is a BUDGET, not taste. The row has ~846px
   * (see the column note in the table head) and the other seven columns will
   * not go below ~647px of it. Asking for more than the difference does not
   * widen the table — the panel is `overflow-hidden` — it pushes the Remove
   * column off the edge instead, which is the worse fault of the two. Past the
   * cap the field scrolls and `title` still carries the whole string: nothing
   * is ever cut with an ellipsis, so no character goes silently missing.
   *
   * Both halves of the table are measured. The standalone rows share these
   * columns and their codes are no shorter.
   */
  const SKU_COL_FLOOR = 140;
  const SKU_COL_CAP = 192;
  const skuColumnMinWidth = (() => {
    const longest = [...draft, ...appendedStandaloneRows].reduce(
      (n, l) => Math.max(n, String(l?.skuCode ?? "").length),
      0,
    );
    if (!longest) return SKU_COL_FLOOR;
    return Math.min(SKU_COL_CAP, Math.max(SKU_COL_FLOOR, Math.ceil(longest * 8.4) + 64));
  })();

  const setLine = (idx, patch) =>
    setDraft((d) => d.map((l, i) => (i === idx ? { ...l, ...patch } : l)));
  const removeLine = (idx) => setDraft((d) => d.filter((_, i) => i !== idx));
  const addLine = () =>
    // `productMoq` rides along so a line the server has never seen can still be
    // MOQ-checked before Save — see multipleFor().
    setDraft((d) => [...d, { id: null, skuCode: "", msilCode: null, boxNo: null, productMoq: null, quantity: 1 }]);

  /**
   * Reordering the lines to match the customer's paper PO.
   *
   * ── DRAG AND DROP, WITH THE KEYBOARD STILL WORKING ─────────────────────
   * The handle is draggable, and it is also a focusable button that responds
   * to the arrow keys. Native HTML5 drag is mouse-only and exposes nothing to
   * a screen reader, so a drag-only implementation would take the feature away
   * from anyone not using a mouse. The arrow keys are not a second UI - there
   * are no visible buttons - they are the same handle, reachable another way.
   *
   * ── NATIVE, NOT A LIBRARY ──────────────────────────────────────────────
   * The list is one booking's lines, it does not nest, and it does not scroll
   * independently. That is the case native drag handles well, and a dependency
   * for it would be weight the brief explicitly asked us not to add.
   *
   * ── THE DROP IS WHAT PERSISTS ──────────────────────────────────────────
   * `dragOverIdx` moves a preview while the pointer travels; nothing is sent
   * until the drop. One request per rearrangement, not one per row crossed.
   *
   * Blocked while there are unsaved line edits, the same rule pricing follows:
   * the reorder response replaces `selected`, which re-derives the draft and
   * would silently discard them.
   */
  const reorderable = reopenable && !dirty && !saving;

  /** Persist a specific order of the CURRENT lines. */
  const persistOrder = async (lines) => {
    const ids = lines.map((l) => l.id);
    // A line that has never been saved has no id for the server to order.
    // Unreachable while `reorderable` is false, but a null would come back as
    // "does not match this booking", which is a confusing way to learn that.
    if (ids.some((id) => !id)) {
      return toast.error("Save the new lines before rearranging them.");
    }
    const res = await reorderLines(selected.orderId, ids);
    if (!res.success) toast.error(res.error);
  };

  /** Move the line at `from` so it sits at `to`, and save. */
  const moveLineTo = async (from, to) => {
    if (from === to || to < 0 || to >= draft.length) return;
    const next = [...draft];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    // Optimistic, so the row lands where it was dropped instead of snapping
    // back for the length of the round trip. `selected` replaces it on success
    // and re-derives it from server truth on failure.
    setDraft(next);
    await persistOrder(next);
  };

  const onDragStart = (idx) => (e) => {
    setDragIdx(idx);
    e.dataTransfer.effectAllowed = "move";
    // Firefox refuses to start a drag unless some data is set.
    e.dataTransfer.setData("text/plain", String(idx));
  };

  const onDragOver = (idx) => (e) => {
    // Without preventDefault the browser treats the row as an invalid target
    // and no drop event ever fires.
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (idx !== dragOverIdx) setDragOverIdx(idx);
  };

  const onDrop = (idx) => async (e) => {
    e.preventDefault();
    const from = dragIdx;
    setDragIdx(null);
    setDragOverIdx(null);
    if (from === null) return;
    await moveLineTo(from, idx);
  };

  /** Dropped outside a row, or cancelled with Escape. */
  const onDragEnd = () => {
    setDragIdx(null);
    setDragOverIdx(null);
  };

  /** The handle is a button too, so the list is operable without a mouse. */
  const onHandleKeyDown = (idx) => (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    // The row scrolls the drawer otherwise, which moves the list out from
    // under the person rearranging it.
    e.preventDefault();
    moveLineTo(idx, idx + (e.key === "ArrowUp" ? -1 : 1));
  };

  // Rearranging is an amendment, so it follows the same lock as one.
  const mayReorder = reopenable && draft.length > 1;

  /**
   * ── THE MULTIPLE THIS LINE HAS TO LAND ON ───────────────────────────────
   *
   * 0 means "no restriction" — the customer is MSIL, or configured MOQ Not
   * Applicable, or the Multiple is 1. The rule comes from the server with the
   * booking (`selected.moq`, see bookingMoq()), because it depends on the
   * CUSTOMER's configuration and the browser has no way to derive it.
   *
   * A saved line is in `bySku`. A line the desk has just added is not — the
   * server has never seen it — so it falls back to the customer's own
   * configured Multiple, and failing that to the one carried on the product
   * the picker returned.
   */
  const moqRule = selected.moq || null;
  const multipleFor = (line) => {
    if (!moqRule?.applies) return 0;
    const known = Number(moqRule.bySku?.[line.skuCode] ?? 0) || 0;
    if (known) return known > 1 ? known : 0;
    const fallback = Number(moqRule.value ?? line.productMoq ?? 0) || 0;
    return fallback > 1 ? fallback : 0;
  };

  /** What this line held when the drawer last read the booking, or null if new. */
  const originalQty = (line) => {
    if (!line.id) return null;
    const was = toDraft(selected).find((l) => String(l.id) === String(line.id));
    return was ? Number(was.quantity) : null;
  };

  /*
   * Has the desk changed THIS row since the last save? A new line always has;
   * a saved one when its SKU or quantity differs from what is on the booking.
   * Decides where the row's own Save button shows, so an edit can be saved
   * where it was made instead of from the footer below the whole booking.
   */
  const savedLines = new Map(toDraft(selected).map((l) => [String(l.id), l]));
  const lineChanged = (line) => {
    if (!line.id) return true;
    const was = savedLines.get(String(line.id));
    return !was || was.skuCode !== line.skuCode || Number(was.quantity) !== Number(line.quantity);
  };

  const handleSave = async () => {
    if (draft.length === 0) return toast.error("A booking must keep at least one line.");
    for (const l of draft) {
      if (!l.skuCode) return toast.error("Every line needs a SKU.");
      if (!Number.isInteger(Number(l.quantity)) || Number(l.quantity) <= 0) {
        return toast.error(`Quantity for ${l.skuCode} must be a whole number above zero.`);
      }
      /*
       * MOQ, checked on the lines this save actually MOVES.
       *
       * Exactly the rule the server applies (runUpdateItems): a line left
       * alone keeps whatever quantity it has, so a booking placed before its
       * SKU carried a Multiple stays editable. Pre-checking here only saves
       * the round trip — the server refuses either way.
       */
      const multiple = multipleFor(l);
      if (multiple && Number(l.quantity) !== originalQty(l)
        && !isMultipleOf(Number(l.quantity), multiple)) {
        return toast.error(
          `${l.skuCode} must be a multiple of ${multiple} for this customer (e.g. ${multiple}, ${multiple * 2}, ${multiple * 3}).`,
        );
      }
    }
    const res = await saveItems(selected.orderId, draft.map((l) => ({
      id: l.id || undefined, skuCode: l.skuCode, quantity: Number(l.quantity),
    })));
    if (res.success) {
      // An increase that outran stock was split: the covered part stayed on
      // the booking, the rest became an indent. Say so — a plain "updated"
      // would read as the full quantity having been confirmed.
      const splits = (res.changes || []).filter((c) => c.type === "quantity-split");
      if (splits.length) {
        toast.success(
          splits
            .map((s) => `${s.skuCode}: set to ${s.toQty} — ${s.confirmed} confirmed, ${s.indentQty} on indent (stock short).`)
            .join(" "),
          { duration: 8000, icon: "⚠️" },
        );
      } else {
        toast.success(res.changes.length ? `Booking updated — inventory adjusted.` : "No changes to save.");
      }
    } else {
      toast.error(res.error);
    }
  };

  /**
   * Rows and columns for BOTH exports, built once.
   *
   * Exports the DRAFT — what is on screen — rather than the last saved state,
   * so a file always matches the table it came from. With unsaved edits pending
   * those two differ, which is why the buttons say so.
   *
   * Columns mirror the visible ones, Box No included only when the viewer is
   * allowed to see it: a downloaded pick list must not carry a column the same
   * user cannot see on screen. Excel and PDF share this, because two formats
   * differing in content is a bug nobody notices until someone compares files.
   */
  const buildExport = () => {
    const rows = draft.map((l, i) => ({
      sr: i + 1,
      skuCode: l.skuCode || "-",
      msilCode: l.msilCode || "-",
      boxNo: l.boxNo || "-",
      quantity: Number(l.quantity) || 0,
    }));
    const columns = [
      { key: "sr", label: "S.No" },
      { key: "skuCode", label: "SKU Code" },
      { key: "msilCode", label: "MSIL Code" },
      ...(showBoxNo ? [{ key: "boxNo", label: "Box No" }] : []),
      { key: "quantity", label: "Quantity" },
    ];
    // The CUSTOMER's name, the same way the desk list shows it; the company
    // only when no name is on the account (utils/bookingParty.js).
    const partyName = customerNameOf(selected) || companyNameOf(selected);
    const title = `Booking ${selected.orderId}${partyName ? ` — ${partyName}` : ""}`;
    // Reference lines under the title. The pick list travels to the warehouse
    // floor, so the delivery location and its phone number ride on it — always
    // both lines, with an em dash when unknown, so a missing value is VISIBLY
    // missing rather than the field silently absent from the form.
    const meta = [
      `Location: ${selected.location || "—"}`,
      `Phone: ${selected.phoneNumber || "—"}`,
    ];
    return { rows, columns, title, meta };
  };

  // Loaded on demand: the xlsx/jspdf bundles are large and most visits to this
  // drawer never download anything.
  // Busy while the bundle loads and the file is built, so the button shows it
  // and a second click cannot produce a second file. See useBusyAction.
  const handleDownload = () => {
    if (draft.length === 0) return toast.error("Nothing to download — this booking has no lines.");
    return runExport("excel", async () => {
      const { rows, columns, meta } = buildExport();
      const { exportToExcel } = await import("../../utils/exportUtils");
      const ok = exportToExcel(rows, columns, `Booking_${selected.orderId}`, meta);
      if (ok) toast.success(`Downloaded ${rows.length} line(s).`);
      return ok;
    }, { error: "Download failed." });
  };

  const handleDownloadPdf = () => {
    if ((selected.lines || []).length === 0) {
      return toast.error("Nothing to download — this booking has no lines.");
    }
    // The PDF is a formal document of the SAVED booking, never the draft —
    // an unsaved edit is not booking data until Save commits it.
    if (dirty) {
      toast("Unsaved edits are not in the PDF — save them first to include them.", { icon: "ℹ️" });
    }
    return runExport("pdf", async () => {
      const { downloadBookingPdf } = await import("../../utils/bookingPdf");
      const ok = await downloadBookingPdf(selected, {
        generatedBy: user?.user || user?.name || user?.email || "Sales Desk",
      });
      if (ok) toast.success(`Booking ${selected.orderId} downloaded as PDF.`);
      return ok;
    }, { error: "PDF download failed." });
  };

  const handleOpenModal = () => {
    setShowModal(true);
  };

  // The document both audiences see. Built from the SAVED booking, never the
  // draft: a picklist showing quantities that are not in the system yet is the
  // kind of paper that gets goods picked wrong.
  const picklist = picklistFromSalesBooking(selected, { showBoxNo });

  const handlePicklistPdf = async (docModel) => {
    const { downloadPicklistPdf } = await import("../../utils/picklistPdf");
    return downloadPicklistPdf(docModel);
  };

  /**
   * ── THE PICKLIST IS GATED ON THE PO, BY THE SERVER ──────────────────────
   *
   * The button used to open the preview for any booking with lines on it, so
   * a picklist could be drawn before the PO was raised, after the booking had
   * been cancelled, and after it expired at its seven-day deadline. There was
   * no server check behind it either: the gate was the `disabled` attribute
   * and nothing else.
   *
   * `salesApi.getPicklist` is now the authority. It is READ-ONLY — it moves no
   * stock and stores no document — so asking is free, and its answer is about
   * the booking as it stands RIGHT NOW rather than as this drawer last loaded
   * it. The 409 it returns carries the sentence to show, which is why the
   * message comes from the response and is not re-typed here.
   *
   * The preview itself still renders from the saved booking through
   * `picklistFromSalesBooking`: the layout, GST and addresses are
   * presentation, and the server decides only WHETHER there is a picklist and
   * which units are on it. `canPicklist` below greys the button in the
   * obvious cases so the desk is not invited to press something that will be
   * refused — the refusal is the control, the disabled state is the courtesy.
   */
  const canPicklist = Boolean(locked)
    && (selected.lines || []).length > 0
    && !selected.expiry?.expired
    && bookingStage !== "Cancelled";

  const handleOpenPicklist = async () => {
    try {
      await salesApi.getPicklist(selected.orderId);
      setShowPicklist(true);
    } catch (err) {
      toast.error(
        err?.response?.data?.message
          || "This booking has no picklist yet — raise the PO first.",
      );
    }
  };

  const handleSetPrice = async (priceType) => {
    const res = await setPricing(selected.orderId, priceType);
    if (res.success) {
      setRepricing(false);
      toast.success(
        res.pricing?.priceType
          ? `Priced at the ${res.pricing.priceTypeLabel} rate.`
          : "Pricing removed from this booking.",
      );
    } else {
      toast.error(res.error);
    }
  };

  const handleSaveManualPrices = async () => {
    if (manualInvalid.length) {
      toast.error("Enter a price above 0, or leave the box empty for no rate.");
      return;
    }
    const prices = Object.fromEntries(manualEdits.map((id) => {
      const raw = String(manualPrices[id] ?? "").trim();
      return [id, raw === "" ? null : asPrice(raw)];
    }));
    const res = await setManualPricing(selected.orderId, prices);
    if (res.success) {
      setManualPrices({});
      toast.success(
        res.pricing?.priceType
          ? `Prices saved — ${res.pricing.pricedLines} of ${res.pricing.lines} line(s) rated.`
          : "Prices cleared. This booking has no pricing.",
      );
    } else {
      toast.error(res.error);
    }
  };

  const handleModalConfirm = async (formData) => {
    const res = await raisePo(selected.orderId, formData);
    if (res.success) {
      toast.success(`PO ${res.poNumber} raised. Booking is now locked.`);
      setShowModal(false);
      setShowPoBox(false);
    } else {
      toast.error(res.error);
    }
  };

  const cellInput =
    "w-full px-2 py-1.5 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 disabled:bg-slate-50 disabled:text-slate-500 disabled:cursor-not-allowed";

  return (
    <DetailSurface asPage={asPage} onClose={close}>
        <DetailPanel asPage={asPage}>
          {/* Header */}
          <div className="px-6 py-4 bg-white border-b border-slate-200 flex items-center justify-between shrink-0">
            <div className="flex items-center gap-3">
              <h2 className="text-xl font-black text-slate-800">{selected.orderId}</h2>
              {/* The server's word, exactly as the desk row the reader came
                  from showed it. It used to pass only `locked`, so this header
                  read "PO Pending" on a booking the desk had already badged
                  Cancelled or PO Expired — the same booking, two screens, two
                  answers. */}
              <PoStatusBadge
                status={selected.poStatus}
                locked={locked}
                poNumber={selected.poNumber}
                detail={[
                  selected.cancelledAt ? `Closed ${new Date(selected.cancelledAt).toLocaleString()}` : null,
                  selected.cancellationReason,
                ].filter(Boolean).join(" · ") || null}
              />
              {!locked && selected.poStatus !== "Cancelled" && (
                <PoCountdown
                  dueAt={selected.poDueAt}
                  released={Boolean(selected.expiry?.autoCancelled)}
                />
              )}
            </div>
            <div className="flex items-center gap-2">
              {/* The same view the desk's "Action" button opens. */}
              <ERPButton
                variant="outline"
                size="sm"
                onClick={() => openHistory(selected)}
                disabled={dirty}
                title={dirty ? "Save or discard your line changes first" : "Everything that has happened to this booking"}
              >
                <History size={15} className="mr-1.5" /> Booking History
              </ERPButton>
            {/* A page has a Back control above it and a browser Back behind
                it; a second dismiss inside the card would be a third way out
                of a screen that is not covering anything. */}
            {!asPage && (
              <button
                onClick={close}
                className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors focus:outline-none"
              >
                <X size={24} />
              </button>
            )}
            </div>
          </div>

          {/* MSIL bookings only: the date the customer needs the goods by, which
              decides whether arriving indent stock converts by itself. */}
          {isMsilBooking(selected) && (
            <MsilSupplyDateBar
              booking={selected}
              canEdit={maySetSupplyDate}
              onSaved={refreshAfterSupplyChange}
            />
          )}

          {/* Partial-dispatch bookings only (Tata, or one already carrying a
              live picklist): the full quantity is already reserved and is
              carved into partial dispatches, each on its own date. This strip
              is the whole booking's position at a glance; the work itself —
              + Create Partial Dispatch, each dispatch's status and picklist —
              is in the Partial Dispatches table below. */}
          {partialDispatch && selected.poStatus !== "Cancelled" && (
            <div
              className="px-6 py-3 bg-white border-b border-slate-200 flex flex-wrap items-center gap-x-5 gap-y-2 shrink-0"
              data-testid="partial-dispatch-bar"
            >
              <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Partial dispatch</span>
              <span className="text-xs text-slate-600 flex flex-wrap gap-x-4 gap-y-1">
                <span>Booked <b className="text-slate-800">{partialTotals.booked}</b></span>
                <span>Dispatched <b className="text-emerald-700">{partialTotals.dispatched}</b></span>
                <span>On picklists <b className="text-primary-700">{partialTotals.onPicklists}</b></span>
                <span>Unallocated <b className="text-slate-800">{partialTotals.unallocated}</b></span>
                {partialTotals.pendingIndent > 0 && (
                  <span>Pending indent <b className="text-amber-700">{partialTotals.pendingIndent}</b></span>
                )}
                <span>Remaining <b className="text-slate-900">{partialTotals.remaining}</b></span>
              </span>
              {!locked && (
                <span className="ml-auto text-[11px] text-slate-400">Partial dispatches can be created once the PO is raised.</span>
              )}
            </div>
          )}

          {/* Booking status — managed here on the Sales Desk (Booking History
              only shows it) — and cancellation, which is allowed at any stage. */}
          {mayManageOrders && (
            <div className="px-6 py-3 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3">
                <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">Booking status</span>
                <BookingStatusControl
                  status={bookingStage}
                  busy={statusBusy}
                  onChange={async (next) => {
                    if (normalizeStatus(next) === normalizeStatus(bookingStage)) return;
                    setStatusBusy(true);
                    reportStatusChange(await updateBookingStatus(selected.orderId, next), next);
                    setStatusBusy(false);
                  }}
                />
              </div>
              {/* NOTHING LEFT TO CANCEL. Gone once the booking is closed, so a
                  second cancellation cannot be started from here — the server
                  answers 409 to one anyway, and offering a button that can only
                  be refused is how a desk learns to distrust its own screen.
                  'Expired' belongs here as well as 'Cancelled': it is what a
                  STANDALONE booking reports when its indent was closed without
                  being supplied, and it has no order rows to cancel at all. */}
              {!CLOSED_BOOKING_STATUSES.includes(bookingStage) && (
                <ERPButton variant="outline" size="sm" onClick={() => setConfirmCancel(true)}
                  className="text-red-600 border-red-200 hover:bg-red-50">
                  <PackageX size={16} className="mr-2" /> Cancel booking
                </ERPButton>
              )}
            </div>
          )}

          {/* Body — the one scroller in the drawer.

              BLOCK FLOW, NOT A FLEX COLUMN, and that is load-bearing. As a
              flex column every card here was a flex item free to SHRINK, and a
              flex item whose own overflow is hidden has an automatic minimum
              size of zero — so the Customer Pricing card (the only card in here
              carrying `overflow-hidden`) absorbed the whole overflow and was
              squeezed to a sliver, its tier picker clipped out of existence
              rather than missing. `space-y-6` gives the same rhythm with every
              child at its natural height, and the scroller does the rest. */}
          <div className="flex-1 overflow-y-auto p-6 space-y-6">
            {/* An indent of this booking was converted elsewhere while
                something here was open or unsaved, so the re-read is waiting
                rather than discarding that work. See the `liveStale` note
                above: the figures on screen — and the pick list built from
                them — are the ones from before the conversion until this is
                taken. */}
            {liveStale && (
              <div className="flex items-start gap-3 p-4 rounded-xl border border-sky-200 bg-sky-50">
                <RotateCcw size={18} className="text-sky-600 mt-0.5 shrink-0" />
                <div className="text-sm text-sky-900 flex-1">
                  {liveStale === "price" ? (
                    <>
                      <p className="font-bold">A price on this booking&rsquo;s SKUs was updated in Inventory.</p>
                      <p className="text-sky-800 mt-0.5">
                        Lines already priced keep the rate they were given; unpriced and indent values below are from before the change.
                        Refreshing replaces what is on screen, so it is waiting until you are ready.
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="font-bold">Stock was allocated to this booking&rsquo;s indent.</p>
                      <p className="text-sky-800 mt-0.5">
                        The booked and pending quantities below, and the pick list, are from before that.
                        Refreshing replaces what is on screen, so it is waiting until you are ready.
                      </p>
                    </>
                  )}
                </div>
                <ERPButton
                  variant="outline"
                  size="sm"
                  // Invalidates here, unlike the automatic path above: this
                  // is taken minutes later, long after the desk's own
                  // throttled refresh for that event has been and gone.
                  onClick={() => { setLiveStale(false); invalidateBookingData(); reloadSelected(); }}
                >
                  Refresh booking
                </ERPButton>
              </div>
            )}

            {/* The MSIL customer's requests to see the picklist after the
                Supply Date, with their remark. Decided per SKU, by whoever
                may set that date. Renders nothing until they have asked. */}
            {isMsilBooking(selected) && (
              <PicklistRequestsSection
                orderId={selected.orderId}
                supplyDate={selected.msilSupplyDate}
                canDecide={maySetSupplyDate}
                onChanged={() => fetchBookings?.()}
              />
            )}

            {!locked && selected.poDueAt && (
              <div className="flex items-start gap-3 p-4 rounded-xl border border-amber-200 bg-amber-50/60">
                <Timer size={18} className="text-amber-600 mt-0.5 shrink-0" />
                <div className="text-sm text-amber-900">
                  <p className="font-bold">
                    PO must be raised by {new Date(selected.poDueAt).toLocaleString()}
                  </p>
                  <p className="text-amber-800 mt-0.5">
                    If no PO is raised within {selected.poDeadlineDays ?? 7} days of the booking date,
                    this booking is cancelled automatically and the reserved stock returns to inventory.
                  </p>
                </div>
              </div>
            )}

            {locked && (
              <div className="flex items-start gap-3 p-4 rounded-xl border border-slate-300 bg-slate-100">
                <Lock size={18} className="text-slate-500 mt-0.5 shrink-0" />
                <div className="text-sm text-slate-700">
                  <p className="font-bold">Booking is locked because the PO has already been generated.</p>
                  <p className="text-slate-600 mt-0.5">
                    PO <span className="font-mono font-bold">{selected.poNumber}</span>
                    {selected.poGeneratedAt && ` · raised ${new Date(selected.poGeneratedAt).toLocaleString()}`}
                  </p>
                  {isOverride && (
                    <p className="mt-2 flex items-center gap-1.5 text-amber-700 font-semibold">
                      <AlertTriangle size={14} />
                      You have administrator override — any change here is recorded in the audit trail.
                    </p>
                  )}
                  {/* Sales after the PO: the items may still be amended, and
                      nothing else. Saying which half is open is the difference
                      between a usable screen and one that looks broken. */}
                  {!isOverride && editable && (
                    <p className="mt-2 flex items-center gap-1.5 text-amber-700 font-semibold">
                      <AlertTriangle size={14} />
                      You can still add products and change quantities. The PO number, the customer
                      and the submitted details are frozen, and the customer is emailed every change.
                    </p>
                  )}
                </div>
              </div>
            )}

            {/*
              PAST THE WAREHOUSE DOOR.

              Dispatched, delivered and cancelled bookings are closed to
              everyone, administrators included — the goods have gone, and
              moving a quantity here would reserve or release stock against
              units nobody is going to pick. The server says so with the
              booking (`amendBlockedReason`), so this never has to guess which
              statuses are which.
            */}
            {selected.amendable === false && selected.amendBlockedReason && (
              <div className="flex items-start gap-3 p-4 rounded-xl border border-slate-300 bg-slate-100">
                <Lock size={18} className="text-slate-500 mt-0.5 shrink-0" />
                <div className="text-sm text-slate-700">
                  <p className="font-bold">Items can no longer be changed.</p>
                  <p className="text-slate-600 mt-0.5">{selected.amendBlockedReason}</p>
                </div>
              </div>
            )}

            {/* Info cards */}
            {mayEditDetails && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
                <div className="min-w-0">
                  <p className="text-xs font-bold text-slate-700">Customer &amp; order details</p>
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    {locked
                      ? "This booking is locked, but these details can still be corrected. Every change is recorded."
                      : "Correct anything Sales captured wrongly. Every change is recorded."}
                  </p>
                </div>
                <button
                  onClick={() => setEditingDetails(true)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-primary-200 bg-primary-50 px-3 py-1.5 text-xs font-bold text-primary-700 transition-all hover:bg-primary-100"
                >
                  <SlidersHorizontal size={13} /> Edit details
                </button>
              </div>
            )}

            {/*
              ── THE SUMMARY TILES ──────────────────────────────────────────
              Redesigned for the width they actually get. This is a drawer, not
              a page: the content column is ~830px, so five equal tiles left
              each one ~150px, and the old layout spent 44px of that on a
              left-aligned 32px icon plus its gap. "TOTAL QUANTITY" wrapped onto
              two lines, "160 booked · 4 indent" broke mid-phrase, and the tiles
              ended up at three different heights.

              Three changes fix it:

                1. THE ICON MOVED INLINE with the label instead of sitting in a
                   column of its own, so the value gets the tile's full width.
                2. CUSTOMER SPANS TWO. The grid is six units at xl: 2 for the
                   customer, 1 each for the other four.

                   Total Quantity held the double width until 2026-11-28. The
                   room belongs to the Customer tile instead: it is the only
                   one carrying THREE values — the name, the company and the SI
                   Team — each of which is free-text of no fixed length, and at
                   one unit all three truncated at once ("KRISHAN CH...",
                   "MARUT..."), which is the tile being unreadable rather than
                   merely tight. Total Quantity holds a count and a short
                   breakdown; "10 units" reads perfectly well in one unit, and
                   a truncated customer name does not.
                3. LABELS NEVER WRAP. `whitespace-nowrap` on every one, and
                   "Location & Phone" became "Location" with the phone beneath -
                   a label that wraps is what made the row look broken.

              Heights are equalised by `items-stretch` plus `h-full`, so a tile
              with a sub-line no longer makes its neighbours look unfinished.
            */}
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 items-stretch">
              {/*
                TOTAL QUANTITY — confirmed from stock plus what is still open on
                this booking's indent.

                The MONEY moved out of this row into its own section below, where
                a subtotal, its GST and the payable total can be read as the
                three lines of a sum rather than crammed into a tile. What the
                desk needs at a glance here is the count, which is what it checks
                against the numbered lines of the customer's paper PO.

                NOT confirmed + pendingQty: `pendingQty` is the shortfall frozen
                onto the order row at confirmation, while the indent is the live
                balance that shrinks as stock arrives and auto-books against it.
                They are also the same units recorded twice, so adding both would
                double-count. See bookingTotals() in booking.shape.js.

                `total` is null, never 0, when the server did not send the indent
                - a confident total that silently omitted it would be worse than
                none, because nobody re-checks a number that looks right.
              */}
              <div className="h-full rounded-xl border border-primary-200 bg-primary-50/60 p-3.5 shadow-sm">
                <div className="flex items-center gap-1.5 mb-1.5">
                  <Package size={13} className="text-primary-700 shrink-0" />
                  <p className="text-[10px] font-bold uppercase tracking-wide text-primary-700/80 whitespace-nowrap">
                    Total Quantity
                  </p>
                </div>
                {selected.totals?.total == null ? (
                  <>
                    <p className="text-2xl font-black leading-none text-slate-400">—</p>
                    <p className="mt-1.5 text-[11px] text-slate-500">Indent balance unavailable</p>
                  </>
                ) : (
                  <>
                    <p className="text-2xl font-black leading-none text-slate-900 tabular-nums">
                      {selected.totals.total}
                      <span className="ml-1 text-[11px] font-bold text-slate-500">
                        {selected.totals.total === 1 ? "unit" : "units"}
                      </span>
                    </p>
                    {/* Wraps now that this tile is one unit wide. It used to
                        carry `whitespace-nowrap`, which was safe at double
                        width and would have pushed "10 booked · 5 indent" out
                        of the tile at single width. Two short lines are fine
                        here: the Customer tile beside it is three lines tall
                        and sets the row height anyway. */}
                    <p className="mt-1.5 text-[11px] font-semibold text-slate-500 tabular-nums">
                      {selected.totals.booked} booked
                      {selected.totals.indent > 0 && (
                        <span className="text-amber-700"> · {selected.totals.indent} indent</span>
                      )}
                    </p>
                  </>
                )}
              </div>

              {/* CUSTOMER — the same three facts the desk list shows, from the
                  same rule (utils/bookingParty.js): the customer's name from
                  their live profile (never the company in its place), their
                  company, and the SI Team stored on the booking. This tile
                  used to show `selected.customer`, which is the COMPANY
                  stamped on the order rows, under a "Customer" heading. */}
              <div className="col-span-2 h-full rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm" data-testid="booking-customer-tile">
                <div className="flex items-center gap-1.5 mb-1.5">
                  <User size={13} className="text-blue-600 shrink-0" />
                  <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    Customer Name
                  </p>
                </div>
                <p
                  className="text-sm font-bold text-slate-800 truncate"
                  title={customerNameOf(selected) || "No customer name on this account"}
                >
                  {customerNameOf(selected) || "—"}
                </p>
                <p
                  className="mt-1 text-[11px] font-semibold text-slate-500 truncate"
                  title={companyNameOf(selected) || "No company recorded"}
                >
                  Company: <span className="text-slate-700">{companyNameOf(selected) || "—"}</span>
                </p>
                <p
                  className="mt-0.5 text-[11px] font-semibold text-slate-500 truncate"
                  title={siTeamLabelOf(selected) || "Placed by the customer"}
                >
                  SI Team: <span className="text-slate-700">{siTeamOf(selected) || "—"}</span>
                </p>
                {/* Shop No. — read through the same resolver the desk column
                    and the export use (utils/bookingParty.js), so the booking's
                    own stamp wins over the master record here exactly as it
                    does in the list the reader arrived from. */}
                <p
                  className="mt-0.5 text-[11px] font-semibold text-slate-500 truncate"
                  title={shopNumberOf(selected) || "No shop number on the master record"}
                >
                  Shop No.: <span className="text-slate-700">{shopNumberOf(selected) || "—"}</span>
                </p>
              </div>

              {/* PO NUMBER */}
              <div className="h-full rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
                <div className="flex items-center gap-1.5 mb-1.5">
                  <Hash size={13} className="text-indigo-600 shrink-0" />
                  <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    PO Number
                  </p>
                </div>
                {/* Wraps rather than truncating: a PO number is an identifier the
                    desk reads back to the customer, and half of one is unusable. */}
                <p className="text-sm font-bold leading-snug text-slate-800 break-all">
                  {selected.poNumber || <span className="font-semibold text-slate-400">Not raised</span>}
                </p>
              </div>

              {/* BOOKING DATE */}
              <div className="h-full rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
                <div className="flex items-center gap-1.5 mb-1.5">
                  <CalendarIcon size={13} className="text-violet-600 shrink-0" />
                  <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    Booked
                  </p>
                </div>
                <p className="text-sm font-bold text-slate-800 tabular-nums whitespace-nowrap">
                  {selected.date ? new Date(selected.date).toLocaleDateString() : "—"}
                </p>
              </div>

              {/* LOCATION — the pair the pick list prints, shown so the desk can
                  check it before printing and spot a booking without one. The
                  phone sits under the town rather than beside it, because two
                  values on one line in a 130px tile is what forced the old
                  layout to truncate both. */}
              <div className="h-full rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
                <div className="flex items-center gap-1.5 mb-1.5">
                  <MapPin size={13} className="text-emerald-600 shrink-0" />
                  <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    Location
                  </p>
                </div>
                <p
                  className="text-sm font-bold text-slate-800 truncate"
                  title={selected.location || ""}
                >
                  {selected.location || "—"}
                </p>
                {/* Only when there is one. A second dash under the first said
                    nothing and made the tile look like it had failed to load. */}
                {selected.phoneNumber && (
                  <p className="text-[11px] font-semibold text-slate-500 truncate tabular-nums">
                    {selected.phoneNumber}
                  </p>
                )}
              </div>
            </div>

            {/* Customer pricing. Shown to every view_pricing holder, on every
                booking — PO raised or not.

                It used to carry `&& locked` as well, on the reasoning that the
                rate is chosen in the PO dialog and a second control would be two
                ways to set one thing. In practice that hid the section on the
                bookings people most wanted it on: the ones still waiting for a
                PO, where the desk is quoting the customer and wants to see what
                each tier totals BEFORE committing to the PO.

                Nothing behind it needed the lock either. PUT .../pricing is
                deliberately not blocked by the PO lock (see the note on
                setBookingPricing), and shapeBooking sends `pricing` on any
                booking whose reader holds view_pricing. The PO dialog still
                offers the same choice and opens on whatever is set here. */}
            {mayPrice && (
              <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <IndianRupee size={18} className="text-emerald-600" />
                    <div>
                      <h3 className="text-sm font-bold text-slate-800">Customer Pricing</h3>
                      <p className="text-[11px] text-slate-500">
                        {pricing?.priceType === MANUAL_PRICE_TYPE
                          ? `Manual rates · ${pricing.pricedLines} of ${pricing.pricedLines + pricing.unpricedLines} line(s) rated — edit them in All Bookings below`
                          : pricing?.priceType
                            ? `${pricing.priceTypeLabel} rate · ${pricing.pricedLines} of ${pricing.pricedLines + pricing.unpricedLines} line(s) rated`
                            : "No pricing — enter a price on each line in All Bookings below, or choose a rate here."}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    {pricing?.totalAmount != null && (
                      <span className="text-base font-black text-slate-900">
                        {formatRupees(pricing.totalAmount)}
                      </span>
                    )}
                    {/* Locked out while there are unsaved line edits, the same
                        rule Raise PO follows. Pricing is applied to the SAVED
                        lines, and the response replaces `selected`, which resyncs
                        the draft — so pricing mid-edit would have quietly thrown
                        the edits away AND rated the old quantities. */}
                    <button
                      onClick={() => setRepricing((v) => !v)}
                      disabled={dirty}
                      title={dirty ? "Save your line changes before pricing this booking" : undefined}
                      className="inline-flex items-center gap-1.5 text-xs font-bold text-primary-700 bg-primary-50 border border-primary-200 px-3 py-1.5 rounded-lg hover:bg-primary-100 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Pencil size={13} /> {repricing ? "Close" : pricing?.priceType ? "Change" : "Choose rate"}
                    </button>
                  </div>
                </div>
                {repricing && (
                  <div className="p-5">
                    <p className="text-[11px] text-slate-500 mb-3 leading-relaxed">
                      The customer sees only the rate chosen here.{" "}
                      {locked
                        ? "Changing it rewrites what this purchase order shows them, and is recorded in the audit trail."
                        : "It is carried onto the purchase order when it is raised, and every change is recorded in the audit trail."}
                    </p>
                    <PriceTypeSelector
                      orderId={selected.orderId}
                      value={pricing?.priceType ?? null}
                      onChange={handleSetPrice}
                      customerCategory={selected.customerProfile?.customerCategory}
                      disabled={saving || dirty}
                    />
                  </div>
                )}
              </div>
            )}

            {/*
              ── TOTAL AMOUNT ────────────────────────────────────────────────
              The whole order's value: what stock covered PLUS what is still on
              indent, then GST.

              A SECTION rather than a tile because it is a SUM, and a sum is
              read by checking that its parts add up. Four figures stacked in a
              150px tile are four numbers with no visible relationship; here the
              booked line, the indent line, the subtotal and the tax sit in the
              order they combine.

              It follows Customer Pricing deliberately: the total depends
              entirely on which rate is chosen, so "the rate is Trader" reads
              before "and it comes to this".

              WHY IT IS NOT THE PO FIGURE. A purchase order charges for what
              shipped, so `pricing.totalAmount` values confirmed quantity only.
              This figure answers a different question - what is the whole order
              worth - and deliberately includes the indent, which has not
              shipped. Both are correct; they are not the same number, and the
              rows below say which is which rather than leaving the desk to
              wonder why the PO is smaller.
            */}
            {mayPrice && (
              <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex items-center gap-2">
                  <IndianRupee size={18} className="text-emerald-600" />
                  <div>
                    <h3 className="text-sm font-bold text-slate-800">Total Amount</h3>
                    <p className="text-[11px] text-slate-500">
                      The full order value — booked and indent — including GST.
                    </p>
                  </div>
                </div>

                {orderValue.grandTotal == null ? (
                  <div className="px-5 py-6 text-center">
                    <p className="text-sm font-semibold text-slate-500">
                      No rate on this booking yet.
                    </p>
                    <p className="mt-1 text-[11px] text-slate-400">
                      Set a customer price above and the order value appears here.
                    </p>
                  </div>
                ) : (
                  <div className="px-5 py-4">
                    <dl className="flex flex-col gap-1.5 text-sm">
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="text-slate-600">
                          Booked
                          {selected.totals?.booked != null && (
                            <span className="ml-1 text-[11px] text-slate-400 tabular-nums">
                              {selected.totals.booked} unit(s)
                            </span>
                          )}
                        </dt>
                        <dd className="font-semibold text-slate-800 tabular-nums">
                          {formatRupees(value?.booking?.amount)}
                        </dd>
                      </div>

                      {/* Only when there IS one. A zero indent row on a fully
                          confirmed booking is a line that always says nothing. */}
                      {value?.indent?.quantity > 0 && (
                        <div className="flex items-baseline justify-between gap-3">
                          <dt className="text-slate-600">
                            On indent
                            <span className="ml-1 text-[11px] text-amber-700 tabular-nums">
                              {value.indent.quantity} unit(s)
                            </span>
                          </dt>
                          <dd className="font-semibold text-slate-800 tabular-nums">
                            {formatRupees(value.indent.amount)}
                          </dd>
                        </div>
                      )}

                      <div className="mt-1 flex items-baseline justify-between gap-3 border-t border-slate-100 pt-2">
                        <dt className="text-slate-600">Subtotal</dt>
                        <dd className="font-semibold text-slate-800 tabular-nums">
                          {formatRupees(orderValue.subtotal)}
                        </dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="text-slate-600">{GST_LABEL}</dt>
                        <dd className="font-semibold text-slate-800 tabular-nums">
                          {formatRupees(orderValue.gstAmount)}
                        </dd>
                      </div>

                      <div className="mt-1 flex items-baseline justify-between gap-3 border-t-2 border-slate-200 pt-2">
                        <dt className="text-sm font-bold text-slate-900">Total payable</dt>
                        <dd className="text-lg font-black text-slate-900 tabular-nums">
                          {formatRupees(orderValue.grandTotal)}
                        </dd>
                      </div>
                    </dl>

                    {/* A part-rated order still shows its total, but never
                        without saying what the total leaves out - otherwise it
                        reads as the whole order and is quoted as one. */}
                    {(value?.booking?.unpricedLines > 0 || value?.indent?.unpricedSkus > 0) && (
                      <p className="mt-3 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-[11px] font-semibold text-amber-800">
                        {[
                          value.booking.unpricedLines > 0
                            && `${value.booking.unpricedLines} booked line(s)`,
                          value.indent.unpricedSkus > 0
                            && `${value.indent.unpricedSkus} indent SKU(s)`,
                        ].filter(Boolean).join(" and ")}{" "}
                        have no rate on file and are not counted in this total.
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* The booking quantity split — the SAME component and the SAME
                server-derived figures the customer sees on their own copy of
                this booking (components/common/BookingBifurcation.jsx). The
                Total Quantity tile above keeps its long-standing meaning
                (confirmed + open indent, everything included); this is the
                outstanding split, which differs on a part-dispatched or
                part-cancelled booking and is the one the two portals must
                agree on. */}
            {selected.totals?.totalBookedQty != null && (
              <div className="mb-6">
                <BookingBifurcation bifurcation={selected.totals} />
              </div>
            )}

            {/* Lines */}
            <div className="bg-white border border-slate-200 rounded-xl shadow-sm">
              <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Package size={18} className="text-primary-600" />
                  <h3 className="text-sm font-bold text-slate-800">All Bookings</h3>
                </div>
                <div className="flex items-center gap-2">
                  {manualDirty && (
                    <>
                      <button
                        onClick={() => setManualPrices({})}
                        disabled={saving}
                        className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 bg-white border border-slate-200 px-3 py-1.5 rounded-lg hover:bg-slate-50 transition-all disabled:opacity-40"
                      >
                        <RotateCcw size={14} /> Discard prices
                      </button>
                      {/* Blocked while line edits are unsaved: the response
                          replaces the booking, which resyncs the draft and
                          would drop those edits. */}
                      <button
                        onClick={handleSaveManualPrices}
                        disabled={saving || dirty || manualInvalid.length > 0}
                        title={
                          dirty
                            ? "Save your line changes first"
                            : manualInvalid.length
                              ? "Every price must be above 0 (leave a box empty for no rate)"
                              : "Save the prices typed into the Price column"
                        }
                        className="inline-flex items-center gap-1.5 text-xs font-bold text-white bg-emerald-600 border border-emerald-600 px-3 py-1.5 rounded-lg hover:bg-emerald-700 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                        Save prices ({manualEdits.length})
                      </button>
                    </>
                  )}
                  {/* Available whether or not the booking is editable — a locked
                      booking is exactly the one the warehouse picks against. */}
                  <button
                    onClick={handleDownload}
                    disabled={draft.length === 0 || isExporting("excel")}
                    title={
                      dirty
                        ? "Downloads the lines as shown, including your unsaved edits"
                        : "Download these lines as Excel"
                    }
                    className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 bg-white border border-slate-200 px-3 py-1.5 rounded-lg hover:bg-slate-50 hover:text-slate-800 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {isExporting("excel") ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Excel
                  </button>
                  <button
                    onClick={handleDownloadPdf}
                    disabled={draft.length === 0 || isExporting("pdf")}
                    title={
                      dirty
                        ? "Downloads the lines as shown, including your unsaved edits"
                        : "Download these lines as PDF"
                    }
                    className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 bg-white border border-slate-200 px-3 py-1.5 rounded-lg hover:bg-slate-50 hover:text-slate-800 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {isExporting("pdf") ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />} PDF
                  </button>
                  {/* The document the customer will see, on the desk's screen
                      first. The desk's copy names the price schedule and shows
                      box numbers; the customer's carries neither. */}
                  <button
                    onClick={handleOpenPicklist}
                    disabled={!canPicklist}
                    title={canPicklist
                      ? "Preview the picklist / purchase order document"
                      : "A picklist can only be drawn once the PO has been raised"}
                    className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 bg-white border border-slate-200 px-3 py-1.5 rounded-lg hover:bg-slate-50 hover:text-slate-800 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Receipt size={14} /> Picklist
                  </button>
                  {editable && (
                    <button
                      onClick={addLine}
                      className="inline-flex items-center gap-1.5 text-xs font-bold text-primary-700 bg-primary-50 border border-primary-200 px-3 py-1.5 rounded-lg hover:bg-primary-100 transition-all"
                    >
                      <Plus size={14} /> Add product
                    </button>
                  )}
                </div>
              </div>

              {/* The lines flow at full height on purpose: the drawer body is
                  the ONE scroller in here. This used to be a capped
                  `overscroll-contain` box of its own, and because it covered
                  most of the panel the wheel landed on it almost every time —
                  the table moved, the detail page behind it did not, and the
                  drawer read as unscrollable. Nothing above or below it is
                  clipped either (no `overflow-hidden` on the card, no
                  `overflow-x-auto` here), which is what lets the header row
                  below stay sticky against that body scroller instead of
                  against a container that never moves.

                  A booking of a hundred SKUs therefore makes a long page, which
                  is fine: the column headers pin to the top of the panel while
                  it scrolls, and the footer actions are outside the scroller
                  and stay put. */}
              <div>
                <table className="w-full text-left">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                    <tr>
                      {/* The inset shadow stands in for the header's border: a
                          collapsed table does not carry a border along with a
                          sticky cell, so the underline would be left behind the
                          moment the list scrolls. */}
                      {/* The reorder handle column. Narrow and first, so the
                          arrows sit where the eye starts a row. */}
                      {mayReorder && (
                        <th className="px-2 py-3 w-[44px] sticky top-0 z-20 bg-slate-50 shadow-[inset_0_-1px_0_0_rgb(226_232_240)]">
                          <span className="sr-only">Reorder</span>
                        </th>
                      )}
                      {/* ── Column widths (requirement 1) ─────────────────
                          SKU and MSIL are IDENTIFIERS and are what the desk
                          compares against a paper PO, so they get the room.
                          Quantity needs only a few digits and Box No a short
                          code, so the width comes from there rather than from
                          squeezing the codes. The SKU floor is not a constant
                          but is measured off the codes actually on the booking
                          - see `skuColumnMinWidth` above, which is where the
                          reasoning for the figure lives. A fixed floor is what
                          let a table-layout:auto column collapse to the width
                          of the short codes and clip the long ones, which is
                          how they ended up truncated in the first place.

                          EVERY HEADING IS `whitespace-nowrap`, AND THE WHOLE
                          ROW HAS TO FIT IN 846px.

                          A heading is a LABEL, not content: it has a natural
                          one-line width and nothing is gained by breaking it.
                          But nowrap alone is not the fix, because the fault was
                          never the labels - it was the budget.

                          The drawer panel is `max-w-4xl` (896px) and CLIPS
                          rather than scrolls (`overflow-hidden` on the panel,
                          and this table deliberately has no `overflow-x-auto`
                          of its own - see the note above the table, that is
                          what keeps the header sticky). Inside its px-6 body
                          the table gets about 846px, and that is the whole
                          budget. Anything past it is cut off at the panel edge,
                          which is how "Remove" came to be sliced in half.

                          THERE ARE EIGHT COLUMNS, NOT SEVEN. The reorder handle
                          is a column too, and leaving it out of the sum is what
                          put this row 32px over budget in the first place.

                          Measured one-line minimums for the headings (Chrome,
                          this type scale) come to 664px for the seven labelled
                          ones. The rest of the budget goes on DATA - an MSIL
                          code, a dispatch date, the Price column's two lines -
                          and on padding, which is the part that is easy to miss:
                          at `px-5` the eight columns spent 320px, more than a
                          third of the row, on empty margin. Tightening every
                          column to `px-3` bought back ~110px without costing a
                          single character, which is why the figures below can
                          stay data-safe. SKU held `px-4` until the picker in it
                          was made compact; the field's own border and inset
                          already set its text in from the column edge, so the
                          extra 8px was inset on top of inset - and it was being
                          charged to the one column whose content is the thing
                          the desk has to read in full.

                          Header and body padding are changed TOGETHER. The
                          column width is shared, so a header at px-3 over a
                          body at px-5 does not resize anything - it just sets
                          the two rows' text at different insets, and the column
                          reads as crooked.
                          */}
                      <th
                        style={{ minWidth: skuColumnMinWidth }}
                        className="px-3 py-3 w-[30%] whitespace-nowrap sticky top-0 z-20 bg-slate-50 shadow-[inset_0_-1px_0_0_rgb(226_232_240)]"
                      >
                        SKU / Product
                      </th>
                      <th className="px-3 py-3 w-[20%] min-w-[124px] whitespace-nowrap sticky top-0 z-20 bg-slate-50 shadow-[inset_0_-1px_0_0_rgb(226_232_240)]">MSIL Code</th>
                      {showBoxNo && <th className="px-3 py-3 w-[88px] min-w-[88px] whitespace-nowrap sticky top-0 z-20 bg-slate-50 shadow-[inset_0_-1px_0_0_rgb(226_232_240)]">Box No</th>}
                      <th className="px-3 py-3 text-center w-[84px] min-w-[84px] whitespace-nowrap sticky top-0 z-20 bg-slate-50 shadow-[inset_0_-1px_0_0_rgb(226_232_240)]">Quantity</th>
                      <th className="px-3 py-3 min-w-[112px] whitespace-nowrap sticky top-0 z-20 bg-slate-50 shadow-[inset_0_-1px_0_0_rgb(226_232_240)]">Dispatch Date</th>
                      {/* Money sits after quantity, which is the order the eye
                          multiplies in and the order a paper PO prints. Gated on
                          view_pricing exactly like the section below: the server
                          omits `unitPrice` entirely for a reader without it, so
                          rendering the column would show a row of dashes that
                          look like unrated lines. */}
                      {mayPrice && (
                        <th className="px-3 py-3 text-right w-[124px] min-w-[124px] whitespace-nowrap sticky top-0 z-20 bg-slate-50 shadow-[inset_0_-1px_0_0_rgb(226_232_240)]">
                          Price
                        </th>
                      )}
                      {editable && <th className="px-3 py-3 text-center w-[68px] min-w-[68px] whitespace-nowrap sticky top-0 z-20 bg-slate-50 shadow-[inset_0_-1px_0_0_rgb(226_232_240)]">Remove</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-sm">
                    {draft.map((line, idx) => (
                      <tr
                        key={line.id || `new-${idx}`}
                        /* The whole ROW is the drop target, not just the handle:
                           a target the size of a grip icon is a target people
                           miss, and a missed drop silently does nothing. The
                           row is only draggable FROM the handle (see
                           draggable={false} on the cells' parent below), so a
                           text selection in the SKU box does not start a drag. */
                        onDragOver={reorderable ? onDragOver(idx) : undefined}
                        onDrop={reorderable ? onDrop(idx) : undefined}
                        onDragEnd={onDragEnd}
                        className={`align-top transition-colors ${
                          dragIdx === idx
                            ? "opacity-40"
                            : dragOverIdx === idx && dragIdx !== null
                              ? "bg-primary-50"
                              : ""
                        } ${
                          /* Where it will land. A line across the top edge is
                             read as "between these two rows"; highlighting the
                             whole row instead says "onto this row", which is not
                             what a reorder does. */
                          dragOverIdx === idx && dragIdx !== null && dragIdx !== idx
                            ? "shadow-[inset_0_2px_0_0_theme(colors.primary.500)]"
                            : ""
                        }`}
                      >
                        {mayReorder && (
                          <td className="px-2 py-3">
                            <div className="flex flex-col items-center gap-1">
                              {/*
                                A button that is also a drag handle.

                                `draggable` gives the mouse the drag; the arrow
                                keys give everyone else the same move. Native
                                HTML5 drag is mouse-only and announces nothing,
                                so a drag-only control would quietly remove this
                                feature for keyboard and screen-reader users.

                                Disabled while there are unsaved line edits: the
                                reorder response replaces the booking and would
                                re-derive the draft over the top of them.
                              */}
                              <button
                                type="button"
                                draggable={reorderable}
                                onDragStart={reorderable ? onDragStart(idx) : undefined}
                                onKeyDown={reorderable ? onHandleKeyDown(idx) : undefined}
                                disabled={!reorderable}
                                title={
                                  dirty
                                    ? "Save your line changes first"
                                    : "Drag to reorder, or use the arrow keys"
                                }
                                aria-label={`Reorder ${line.skuCode || "line"}, position ${idx + 1} of ${draft.length}. Drag, or press the up and down arrow keys.`}
                                className={`rounded p-1 text-slate-300 transition-colors hover:bg-primary-50 hover:text-primary-700 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-25 disabled:hover:bg-transparent ${
                                  reorderable ? "cursor-grab active:cursor-grabbing" : ""
                                }`}
                              >
                                <GripVertical size={15} />
                              </button>
                              {/* The position, so a reorder can be checked
                                  against the numbered lines on the paper PO. */}
                              <span className="text-[10px] font-bold text-slate-400 tabular-nums">
                                {idx + 1}
                              </span>
                            </div>
                          </td>
                        )}
                        <td className="px-3 py-3">
                          {editable ? (
                            <ProductSearchDropdown
                              value={line.skuCode}
                              /* Table sizing: no magnifier, mono text, and the
                                 inset cut to what the spinner needs. The column
                                 floor above is measured against exactly that
                                 geometry, so the two have to change together. */
                              compact
                              placeholder="Search SKU…"
                              onChange={(p) =>
                                // Box number follows the SKU, so picking a
                                // different product shows its box immediately —
                                // no save round-trip needed to see it.
                                setLine(idx, {
                                  skuCode: p?.code || "",
                                  msilCode: p?.msilCode || null,
                                  boxNo: p?.boxNo || null,
                                  // The product master's Multiple, for the
                                  // pre-save MOQ check on a brand new line.
                                  productMoq: p?.moq ?? null,
                                })
                              }
                            />
                          ) : (
                            <CodeValue value={line.skuCode} />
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
                                —
                              </span>
                            )}
                          </td>
                        )}
                        <td className="px-3 py-3">
                          <input
                            type="number"
                            min={1}
                            step={1}
                            className={`${cellInput} text-center`}
                            value={line.quantity}
                            disabled={!editable}
                            onChange={(e) => setLine(idx, { quantity: e.target.value })}
                          />
                          {/* The customer's Multiple for this SKU, shown so the
                              desk types a legal number rather than discovering
                              it on Save. Absent entirely when MOQ does not
                              apply to this customer — nothing to mention. */}
                          {editable && multipleFor(line) > 0 && (
                            <p
                              className={`mt-1 text-center text-[10px] font-semibold ${
                                isMultipleOf(Number(line.quantity), multipleFor(line))
                                  ? "text-slate-400"
                                  : "text-rose-600"
                              }`}
                            >
                              Multiple of {multipleFor(line)}
                            </p>
                          )}
                          {/* Save from the row that was edited. The booking
                              saves as ONE draft (the edit endpoint takes every
                              line), so this is the footer's Save changes -
                              same checks, same request - placed where the
                              edit happened rather than below the booking. */}
                          {editable && lineChanged(line) && (
                            <button
                              type="button"
                              onClick={handleSave}
                              disabled={saving}
                              title="Save all changes to this booking"
                              aria-label={`Save changes${line.skuCode ? ` (${line.skuCode})` : ""}`}
                              className="mt-1.5 w-full inline-flex items-center justify-center gap-1 text-[11px] font-bold text-primary-700 bg-primary-50 border border-primary-200 px-2 py-1 rounded-lg hover:bg-primary-100 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                              Save
                            </button>
                          )}
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap text-sm font-semibold text-slate-700">
                          {line.scheduledDate
                            ? formatDisplayDate(new Date(line.scheduledDate))
                            : <span className="font-normal text-slate-300">&mdash;</span>}
                        </td>
                        {mayPrice && (
                          /*
                            THE RATE LEADS, and the line total follows it.

                            The rate is what the desk actually cross-checks
                            against the customer's paper PO — it is the number
                            that is quoted, argued about and agreed. The amount
                            is the arithmetic, useful as a check but derived.

                            A line the booking cannot rate says so in words. An
                            em dash would read as zero, and the one thing this
                            column must not do is make an unrated line look
                            free — the server is careful to omit the price
                            rather than zero it for exactly that reason.
                          */
                          <td className="px-3 py-3 text-right whitespace-nowrap align-top">
                            {manualMode ? (
                              /* "No pricing" chosen: the desk types the rate.
                                 Only on SAVED lines — the rate is stored on the
                                 order row, which a new line does not have yet. */
                              line.id ? (
                                <>
                                  {/* Text, not type="number": the spinner arrows
                                      ate most of a 150px cell and hid the figure. */}
                                  <div className="relative">
                                  <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs font-semibold text-slate-400">₹</span>
                                  <input
                                    type="text"
                                    inputMode="decimal"
                                    autoComplete="off"
                                    aria-label={`Price for ${line.skuCode}`}
                                    placeholder="0.00"
                                    value={manualPrices[line.id] ?? (line.unitPrice ?? "")}
                                    onChange={(e) => {
                                      const v = e.target.value.replace(/[^\d.]/g, "");
                                      setManualPrices((m) => {
                                        const next = { ...m };
                                        if (String(v) === String(line.unitPrice ?? "")) delete next[line.id];
                                        else next[line.id] = v;
                                        return next;
                                      });
                                    }}
                                    disabled={saving}
                                    className={`${cellInput} min-w-[110px] pl-6 text-right tabular-nums font-semibold ${
                                      manualInvalid.includes(String(line.id))
                                        ? "border-rose-400 focus:border-rose-500 focus:ring-rose-500"
                                        : manualPrices[line.id] !== undefined
                                          ? "border-emerald-400 bg-emerald-50/40"
                                          : ""
                                    }`}
                                  />
                                  </div>
                                  {line.amount != null && manualPrices[line.id] === undefined && (
                                    <div
                                      className="text-[11px] text-slate-500 tabular-nums mt-0.5"
                                      title={`${formatRupees(line.unitPrice)} x ${line.confirmedQty ?? 0} confirmed pc(s)`}
                                    >
                                      {formatRupees(line.amount)}
                                    </div>
                                  )}
                                  {manualPrices[line.id] !== undefined && (
                                    <div className="text-[10px] font-semibold text-emerald-700 mt-0.5">Unsaved</div>
                                  )}
                                </>
                              ) : (
                                <span className="text-[11px] font-semibold text-slate-400">Save line first</span>
                              )
                            ) : line.unitPrice == null ? (
                              <span
                                className="text-[11px] font-semibold text-amber-600"
                                title="No rate on this line yet. Set one in Customer Pricing, or when the PO is raised."
                              >
                                Not rated
                              </span>
                            ) : (
                              <>
                                <div className="font-bold text-slate-800 tabular-nums">
                                  {formatRupees(line.unitPrice)}
                                </div>
                                {line.amount != null && (
                                  /*
                                    `amount` is rate x CONFIRMED quantity, which
                                    is not always the quantity in the box beside
                                    it: a line stock could only partly cover
                                    carries the rest on the indent, and that part
                                    is valued in the Indent section below rather
                                    than here.

                                    Saying which quantity the figure covers is
                                    the difference between a total somebody can
                                    check and one they have to take on trust —
                                    and it is spelled out on the row, not only in
                                    a tooltip, whenever the two differ.
                                  */
                                  <div
                                    className="text-[11px] text-slate-500 tabular-nums"
                                    title={`${formatRupees(line.unitPrice)} x ${line.confirmedQty ?? 0} confirmed pc(s)`}
                                  >
                                    {formatRupees(line.amount)}
                                  </div>
                                )}
                                {/*
                                  On its OWN line, not appended to the amount:
                                  the column is 130px and `whitespace-nowrap`,
                                  so a qualifier on the same row pushes the
                                  figure out of the cell rather than wrapping.
                                */}
                                {line.confirmedQty != null
                                  && Number(line.quantity) !== line.confirmedQty && (
                                  <div className="text-[10px] font-semibold text-amber-600">
                                    {line.confirmedQty} of {line.quantity} confirmed
                                  </div>
                                )}
                              </>
                            )}
                          </td>
                        )}
                        {editable && (
                          <td className="px-3 py-3 text-center">
                            <button
                              onClick={() => removeLine(idx)}
                              className="p-1.5 text-slate-400 hover:text-error-600 hover:bg-error-50 rounded-lg transition-colors focus:outline-none"
                              title="Remove this line"
                            >
                              <Trash2 size={16} />
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}

                    {/*
                      ── THE STANDALONE HALF OF THE BOOKING ──────────────────

                      A SKU stock could not cover AT ALL never became an order
                      row — confirmation only writes one when `confirmedQty > 0`
                      — so it is absent from `draft` entirely. It is still on the
                      customer's PO and still owed to them, and this table is the
                      COMPLETE record of the booking, so it is listed here.

                      Read-only, and deliberately so. These rows have no order
                      row behind them, which means nothing to edit, reorder,
                      price or remove; the controls above are bound to `draft`
                      by index, and a row that is not in `draft` must never be
                      able to reach them. They are rendered AFTER the whole of
                      `draft.map` for the same reason — every editable row keeps
                      the index it had.

                      The columns that belong to an order row (box number,
                      dispatch date, price-editing, remove) show an em dash
                      rather than a zero: a zero here would read as "booked
                      none", when the fact is "never booked at all". The
                      quantity shown is the INDENT quantity, which is the whole
                      of what this material is, so the column still totals to
                      the booking without counting anything twice.
                    */}
                    {appendedStandaloneRows.map((line) => (
                      <tr
                        key={`standalone-${line.reservationId || line.skuCode}`}
                        className="align-top bg-amber-50/30"
                        data-testid="all-bookings-standalone-row"
                      >
                        {mayReorder && <td className="px-2 py-3" />}
                        <td className="px-3 py-3">
                          <CodeValue value={line.skuCode} />
                          <div className="mt-1 text-slate-600">
                            {line.productName || (
                              <span className="text-slate-300" title="No name on the product master.">
                                &mdash;
                              </span>
                            )}
                          </div>
                          <span
                            className="mt-1 inline-block rounded-md bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-800"
                            title="Stock covered none of this SKU, so it is on indent only — see Indents below."
                          >
                            Indent only
                          </span>
                        </td>
                        <td className="px-3 py-3">
                          <CodeValue value={line.msilCode} tone="muted" />
                        </td>
                        {showBoxNo && (
                          <td className="px-3 py-3">
                            <span className="text-slate-400" title="Not an order row — no box number.">
                              &mdash;
                            </span>
                          </td>
                        )}
                        <td className="px-3 py-3 text-center font-bold text-amber-700 tabular-nums">
                          {line.quantity}
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap">
                          <span
                            className="text-sm font-normal text-slate-300"
                            title="Scheduled once stock is inwarded against the indent."
                          >
                            &mdash;
                          </span>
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
                                  <div className="text-[11px] text-slate-500 tabular-nums">
                                    {formatRupees(line.amount)}
                                  </div>
                                )}
                              </>
                            )}
                          </td>
                        )}
                        {editable && <td className="px-3 py-3" />}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {standaloneCount > 0 && (
                <div className="px-5 py-3 border-t border-amber-100 bg-amber-50/40 text-xs text-amber-800">
                  {standaloneIndent ? (
                    <>
                      Nothing on this booking was covered by stock: all {standaloneCount} material(s)
                      ({standaloneQty} pc) are on indent, so the booking has no order rows and its
                      items cannot be edited here. They are listed in full under Indents below.
                    </>
                  ) : (
                    <>
                      {standaloneCount} material(s) ({standaloneQty} pc) are on indent only — stock
                      covered none of them, so they have no order row and cannot be edited here. They
                      are listed in full under Indents below.
                    </>
                  )}
                </div>
              )}

              {editable && (
                <div className="px-5 py-3 border-t border-slate-100 bg-slate-50/60 rounded-b-xl text-xs text-slate-500">
                  Saving adjusts inventory immediately: raising a quantity reserves more stock,
                  lowering it or removing a line returns the difference.
                  {showBoxNo && (
                    <>
                      {" "}Box numbers come from the product master and are maintained by an
                      administrator — the PO will quote whatever is mapped at the moment it is raised.
                    </>
                  )}
                </div>
              )}
            </div>

            {/*
              ── TABLE 2 OF 3: SUCCESSFULLY BOOKED ────────────────────────────

              The same lines as All Bookings above, reduced to the half of them
              that is actually BOOKED — `confirmedQty`, with every indent
              quantity taken out. Directly under All Bookings because it answers
              the next question the desk asks of it: of everything the customer
              ordered, what have we got?

              Fed from `selected.lines` and NOT from `draft`: this table states
              what the server holds, and must not move while the desk is part
              way through typing an edit it has not saved.
            */}
            <SuccessfullyBookedSection
              lines={(selected.lines || []).map((l) => ({
                ...l,
                // The line as ordered, so a partly-covered row can say
                // "40 of 100 ordered" without re-deriving the split here.
                quantity: (l.confirmedQty || 0) + (l.pendingQty || 0),
              }))}
              showBoxNo={showBoxNo}
              mayPrice={mayPrice}
            />

            {/*
              ── TABLE 3 OF 3: INDENTS ───────────────────────────────────────

              The whole open indent — partial shortfalls and standalone lines in
              one table, each marked with which it is. `indentRows` is the
              server's line list with the standalone flag resolved, so the two
              kinds partition it and no SKU is listed twice.

              Rendered whenever the booking HAS an indent, including one that is
              now empty: "nothing outstanding" is an answer the desk needs, and
              a card that vanishes reads as a screen that failed to load.
            */}
            {selected.indent && (
              <IndentsSection
                orderId={selected.orderId}
                indentNumber={selected.indent.indentNumber}
                lines={indentRows}
                mayPrice={mayPrice}
                mayDecideIndent={mayDecideIndent}
                /*
                 * ── WHY NOT `editable` ────────────────────────────────────
                 *
                 * `editable` is `canAmendBookingItems(...) && !standaloneIndent`:
                 * it carries the PO lock, and it is false outright on a booking
                 * that is nothing but an indent. Both are right for the booked
                 * lines and wrong here.
                 *
                 * An indent is what the PO could NOT cover and stays open
                 * across the raise, so the lock must not reach it — and a
                 * standalone-indent booking is PRECISELY the case this feature
                 * exists for, so gating on `!standaloneIndent` would switch the
                 * controls off exactly where they are most needed.
                 *
                 * So the permission is asked directly, matching the route.
                 */
                mayEdit={mayEditIndent}
                onDecided={refreshAfterSupplyChange}
                onBookingGone={handleBookingEmptied}
              />
            )}

            {/* Stock that arrived later against this booking's indent, and —
                on a partial-dispatch booking — its two tables: the Original
                Booking and the Partial Dispatches carved from its reservation
                (with + Create Partial Dispatch), each with its own status and
                pick list. Both shown from the start, so the desk
                sees where the booking stands before the first dispatch. */}
            <AllocationsSection
              lines={(selected.lines || []).map((l) => ({ ...l, lineId: l.id }))}
              partialDispatch={partialDispatch}
              orderId={selected.orderId}
              indentBySku={indentBySku}
              indentOnlyLines={appendedStandaloneRows}
              showBeforePicklists
              createAction={partialDispatchAction}
              onDownloadPicklist={async (batch) => {
                const ok = await handlePicklistPdf(allocationPicklistFromSalesBooking(selected, batch, { showBoxNo }));
                if (!ok) toast.error("The PDF could not be generated.");
              }}
              internal
              onEditPicklist={mayGeneratePartialPicklist && !dirty ? setEditingPicklist : undefined}
              onStatusChange={hasPermission(user, PERMISSIONS.MANAGE_ORDERS)
                ? async (batch, status) => {
                  const res = await updateAllocationBatchStatus(selected.orderId, batch.at, status);
                  if (res.success) {
                    toast.success(
                      `${batch.kind === "split" ? "Partial Dispatch" : "Inward allocation"} ${batch.number} `
                      + `moved to ${stageLabel(status)}.`,
                    );
                  } else toast.error(res.error);
                  return res;
                }
                : undefined}
              onViewPicklist={(batch) => setAllocationDoc(
                allocationPicklistFromSalesBooking(selected, batch, { showBoxNo }),
              )}
              // Cancelling an INWARD allocation is the same authority that
              // assigns arriving stock to indents; cancelling a Tata SPLIT
              // batch is the partial-picklist authority — two different
              // server-side effects (see partialPicklist.service.js), so the
              // modal below branches on `allocation.source` to call the right
              // one, and each kind is offered only to whoever holds ITS key.
              // The server enforces both regardless of these props.
              onCancelAllocation={(mayAmendInwardAllocation || mayGeneratePartialPicklist)
                ? (line, allocation) => { setAllocationReason(""); setAllocationToCancel({ line, allocation }); }
                : undefined}
              canCancelAllocation={(allocation) => (allocation.source === "split"
                ? mayGeneratePartialPicklist
                : mayAmendInwardAllocation)}
            />

            {/* Ready to Dispatch → Dispatched, every customer type. Material
                appears under Ready to Dispatch when the booking status — or an
                allocation's own status (inward allocation or Tata partial
                dispatch) — is set to Ready for Dispatch, with ONE picklist for
                the whole table shown automatically; Dispatch moves the chosen quantities straight to
                Dispatched, each batch under its own picklist number. Needs the
                PO; moves no stock. Behind manage_orders. */}
            <DispatchWorkflowSection
              lines={(selected.lines || []).map((l) => ({ ...l, lineId: l.id }))}
              orderId={selected.orderId}
              bookingDate={selected.date || null}
              indentBySku={indentBySku}
              canManage={mayManageOrders && bookingStage !== "Cancelled" && selected.poStatus !== "Cancelled"}
              poRaised={Boolean(locked)}
              blockedReason={dirty ? "Save your changes first." : null}
              onDispatch={async ({ items, separateByArrival, dispatchDate }) => {
                const res = await generateDispatchPicklists(selected.orderId, {
                  items, separateByArrival, dispatchNow: true, dispatchDate,
                });
                if (res.success) {
                  const made = res.data?.picklists || [];
                  const units = made.reduce((n, p) => n + p.lines.reduce((m, l) => m + l.quantity, 0), 0);
                  toast.success(`${units} pcs dispatched (${made.map((p) => p.reference).join(", ")}).`
                    + (res.data?.bookingStatus ? ` Every unit is out — the booking is now ${stageLabel(res.data.bookingStatus)}.` : ""));
                }
                return res;
              }}
              onSetStatus={async (picklist, status, dispatchDate) => {
                const res = await setDispatchPicklistStatus(selected.orderId, { at: picklist.at, status, dispatchDate });
                if (res.success) {
                  toast.success(res.data?.changed === false
                    ? `Picklist ${picklist.number} is already ${status}.`
                    : `Picklist ${picklist.number} marked ${status}.`
                      + (res.data?.bookingStatus ? ` Every unit is out — the booking is now ${stageLabel(res.data.bookingStatus)}.` : ""));
                } else toast.error(res.error);
                return res;
              }}
              onCancel={async (picklist, reason) => {
                const res = await cancelDispatchPicklist(selected.orderId, { at: picklist.at, reason });
                if (res.success) toast.success(`Picklist ${picklist.number} released; its units are ready to dispatch again.`);
                return res;
              }}
              onViewReadyPicklist={(items) => setAllocationDoc(readyPicklistFromSalesBooking(selected, items, { showBoxNo }))}
              onDownloadReadyPicklist={async (items) => {
                const ok = await handlePicklistPdf(readyPicklistFromSalesBooking(selected, items, { showBoxNo }));
                if (!ok) toast.error("The PDF could not be generated.");
              }}
              onViewPicklist={(picklist) => setAllocationDoc(
                dispatchPicklistFromSalesBooking(selected, picklist, { showBoxNo }),
              )}
              onDownloadPicklist={async (picklist) => {
                const ok = await handlePicklistPdf(dispatchPicklistFromSalesBooking(selected, picklist, { showBoxNo }));
                if (!ok) toast.error("The PDF could not be generated.");
              }}
              onViewDispatchedPicklist={(items) => setAllocationDoc(dispatchedPicklistFromSalesBooking(selected, items, { showBoxNo }))}
              onDownloadDispatchedPicklist={async (items) => {
                const ok = await handlePicklistPdf(dispatchedPicklistFromSalesBooking(selected, items, { showBoxNo }));
                if (!ok) toast.error("The PDF could not be generated.");
              }}
            />
          </div>

          {/* Footer */}
          <div className="px-6 py-4 bg-white border-t border-slate-200 flex items-center justify-between shrink-0 gap-3">
            <div className="text-xs text-slate-400 font-medium">
              {/* The quantity readout moved here when the hero tile became the
                  booking amount. It reports the TRUE total — confirmed plus
                  what is still open on the indent — rather than `totalQuantity`,
                  which counts confirmed units only and so quietly under-reported
                  every booking carrying an indent. Falls back to the old figure
                  when the server did not send the indent balance. */}
              {selected.lineCount} line(s) ·{" "}
              {selected.totals?.total ?? selected.totalQuantity} unit(s)
              {selected.totals?.indent > 0 && (
                <span className="text-amber-700"> ({selected.totals.indent} on indent)</span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {editable && dirty && (
                <ERPButton variant="outline" size="sm" onClick={() => setDraft(toDraft(selected))} disabled={saving}>
                  <RotateCcw size={16} className="mr-2" /> Reset
                </ERPButton>
              )}
              {editable && (
                <ERPButton variant="outline" size="sm" onClick={handleSave} disabled={saving || !dirty}>
                  {saving ? <Loader2 size={16} className="mr-2 animate-spin" /> : <Save size={16} className="mr-2" />}
                  Save changes
                </ERPButton>
              )}

              {expiredReason && !locked && (
                <span className="inline-flex items-start gap-2 px-3 py-2 rounded-lg bg-warning-50 border border-warning-200 text-xs font-semibold text-warning-700 max-w-md">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                  {expiredReason}
                </span>
              )}
              {mayRaise && !showPoBox && (
                <ERPButton variant="primary" size="sm" onClick={() => setShowPoBox(true)} disabled={saving || dirty}
                  title={dirty ? "Save your changes before raising the PO" : "Raise the PO and lock this booking"}>
                  <FileCheck2 size={16} className="mr-2" /> Raise PO
                </ERPButton>
              )}
              {mayRaise && showPoBox && (
                <div className="flex items-center gap-2">
                  <input
                    autoFocus
                    value={poInput}
                    onChange={(e) => setPoInput(e.target.value)}
                    placeholder="PO number (blank = auto)"
                    className="px-3 py-1.5 text-sm border border-slate-300 rounded-lg outline-none focus:border-primary-500 w-56"
                  />
                  <ERPButton variant="primary" size="sm" onClick={handleOpenModal} disabled={saving}>
                    {saving ? <Loader2 size={16} className="mr-2 animate-spin" /> : null}
                    Confirm &amp; lock
                  </ERPButton>
                  <ERPButton variant="outline" size="sm" onClick={() => setShowPoBox(false)} disabled={saving}>
                    Cancel
                  </ERPButton>
                </div>
              )}
            </div>
          </div>
        </DetailPanel>

        <Modal
          isOpen={confirmCancel}
          onClose={() => { if (!cancelling) setConfirmCancel(false); }}
          title={`Cancel booking ${selected.orderId}?`}
          size="sm"
        >
          <div className="flex flex-col gap-3">
            {partialTotals && partialTotals.dispatched > 0 ? (
              // Partial dispatch: what has gone out has gone out. Only the
              // units still reserved (unallocated or on an undispatched
              // picklist) are released — the server's cancelBooking rule.
              <p className="text-xs text-slate-600 leading-relaxed">
                <b>{partialTotals.outstanding}</b> unit(s) not yet dispatched go back into available stock,
                any picklist not yet dispatched is cancelled, and the open indent is closed.{" "}
                <b>{partialTotals.dispatched}</b> unit(s) already dispatched stay dispatched and are not
                returned. The customer is notified. This cannot be undone.
              </p>
            ) : standaloneIndent ? (
              // Indent-only: nothing was ever taken from stock, so nothing
              // goes back — the server only closes the open indent.
              <p className="text-xs text-slate-600 leading-relaxed">
                This booking is waiting entirely on its indent — no stock was reserved against it, so
                none is returned. Its open indent lines are closed. The customer is notified. This
                cannot be undone.
              </p>
            ) : (
              <p className="text-xs text-slate-600 leading-relaxed">
                Every unit on this booking goes back into available stock, and its open indent is
                closed. {locked
                  ? "Its PO has been raised, so the units it had taken out of inventory are put back."
                  : "No PO has been raised yet."} The customer is notified. This cannot be undone.
              </p>
            )}
            <label className="flex flex-col gap-1">
              <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Reason (optional)</span>
              <input
                type="text"
                value={cancelReason}
                maxLength={300}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="e.g. customer called to cancel"
                className="px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none focus:ring-1 focus:ring-primary-500"
              />
            </label>
            <div className="flex justify-end gap-2">
              <ERPButton variant="outline" size="sm" onClick={() => setConfirmCancel(false)} disabled={cancelling}>
                Keep booking
              </ERPButton>
              <ERPButton
                variant="danger"
                size="sm"
                loading={cancelling}
                onClick={async () => {
                  setCancelling(true);
                  const res = await cancelBooking(selected.orderId, cancelReason.trim());
                  setCancelling(false);
                  if (res.success) {
                    toast.success(res.message || `Booking ${selected.orderId} cancelled.`);
                    setConfirmCancel(false);
                    setCancelReason("");
                  } else {
                    toast.error(res.error || "The booking could not be cancelled.");
                  }
                }}
              >
                Cancel booking
              </ERPButton>
            </div>
          </div>
        </Modal>

        <Modal
          isOpen={Boolean(allocationToCancel)}
          onClose={() => { if (!cancellingAllocation) setAllocationToCancel(null); }}
          title={allocationToCancel?.allocation.source === "split" ? "Cancel this partial picklist?" : "Cancel this inward allocation?"}
          size="sm"
        >
          {allocationToCancel && (
            <div className="flex flex-col gap-3">
              {allocationToCancel.allocation.source === "split" ? (
                <p className="text-xs text-slate-600 leading-relaxed">
                  <b>{allocationToCancel.allocation.quantity}</b> unit(s) of{" "}
                  <b className="font-mono">{allocationToCancel.line.skuCode}</b> on {selected.orderId} come off
                  this picklist and become available for another one on the same booking. No stock moves —
                  these units are, and stay, reserved for this customer.
                  {" "}The picklist stays on the booking, marked Cancelled. This cannot be undone.
                </p>
              ) : (
                <p className="text-xs text-slate-600 leading-relaxed">
                  <b>{allocationToCancel.allocation.quantity}</b> unit(s) of{" "}
                  <b className="font-mono">{allocationToCancel.line.skuCode}</b> on {selected.orderId} go
                  back into stock
                  {allocationToCancel.allocation.indentNumber
                    ? <> and back onto indent <b>{allocationToCancel.allocation.indentNumber}</b>, which waits for them again</>
                    : null}.
                  {locked ? " Its PO has been raised, so the units it had taken out of inventory are put back." : ""}
                  {" "}The allocation stays on the booking, marked Cancelled. This cannot be undone.
                </p>
              )}
              <label className="flex flex-col gap-1">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Reason (optional)</span>
                <input
                  type="text"
                  value={allocationReason}
                  maxLength={300}
                  onChange={(e) => setAllocationReason(e.target.value)}
                  placeholder="e.g. booked by mistake"
                  className="px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none focus:ring-1 focus:ring-primary-500"
                />
              </label>
              <div className="flex justify-end gap-2">
                <ERPButton variant="outline" size="sm" onClick={() => setAllocationToCancel(null)} disabled={cancellingAllocation}>
                  Keep it
                </ERPButton>
                <ERPButton
                  variant="danger"
                  size="sm"
                  loading={cancellingAllocation}
                  onClick={async () => {
                    setCancellingAllocation(true);
                    const isSplit = allocationToCancel.allocation.source === "split";
                    const res = isSplit
                      ? await cancelPartialPicklist({
                        orderId: selected.orderId,
                        lineId: allocationToCancel.line.lineId,
                        seq: allocationToCancel.allocation.seq,
                        reason: allocationReason.trim(),
                      })
                      : await cancelInwardAllocation({
                        orderId: selected.orderId,
                        lineId: allocationToCancel.line.lineId,
                        seq: allocationToCancel.allocation.seq,
                        reason: allocationReason.trim(),
                      });
                    setCancellingAllocation(false);
                    if (res.success) {
                      toast.success(
                        isSplit
                          ? "Picklist cancelled. The quantity is available for another picklist on this booking."
                          : res.data?.indentRestored === false
                            ? "Allocation cancelled and stock returned. Its indent was already cancelled, so it was not reopened."
                            : "Allocation cancelled. The units are back in stock and on their indent.",
                      );
                      setAllocationToCancel(null);
                    } else {
                      toast.error(res.error || "This could not be cancelled.");
                    }
                  }}
                >
                  {allocationToCancel.allocation.source === "split" ? "Cancel picklist" : "Cancel allocation"}
                </ERPButton>
              </div>
            </div>
          )}
        </Modal>

        {editingPicklist && (
          <PartialPicklistModal
            booking={selected}
            batch={editingPicklist}
            indentBySku={indentBySku}
            onSubmit={(payload) => updatePartialPicklist(selected.orderId, payload)}
            onClose={() => setEditingPicklist(null)}
          />
        )}

        {allocationDoc && (
          <PicklistPreview
            doc={allocationDoc}
            onClose={() => setAllocationDoc(null)}
            onDownload={handlePicklistPdf}
          />
        )}

        {showPicklist && (
          <PicklistPreview
            doc={picklist}
            onClose={() => setShowPicklist(false)}
            onDownload={handlePicklistPdf}
          />
        )}

        {mayEditDetails && editingDetails && (
        <BookingDetailsModal
          isOpen={editingDetails}
          booking={selected}
          initialCustomerId={detailsCustomerId}
          onClose={() => { setEditingDetails(false); setDetailsCustomerId(null); }}
          /* The response is the whole booking, so the drawer resyncs from
             server truth rather than from what the form believed it sent. */
          onSaved={(updated) => useSalesStore.setState({ selected: updated })}
        />
      )}

      <PoConfirmModal
          isOpen={showModal}
          onClose={() => setShowModal(false)}
          onConfirm={handleModalConfirm}
          booking={selected}
          initialPoNumber={poInput.trim()}
          saving={saving}
        />
    </DetailSurface>
  );
};

export default SalesBookingDrawer;
