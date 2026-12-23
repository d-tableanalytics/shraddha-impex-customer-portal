import { asPrice, lineAmount, labelForPriceType, withGstParts } from "../constants/pricing";
import { isMsilCustomer } from "./moq";
import { picklistReference } from "./tataDispatch";
import { dispatchReference } from "./dispatchWorkflow";

/**
 * The picklist / PO document, as one shape.
 *
 * TWO CALLERS BUILD IT AND ONE COMPONENT RENDERS IT. The sales desk holds a
 * shaped booking from /sales/bookings; the customer holds a grouped booking
 * from /orders. Those are different objects, and letting the document component
 * know about both would mean two layouts that drift — the customer eventually
 * seeing a subtly different paper from the one the desk approved.
 *
 * So the adapters below are the only code that knows either source, and they
 * produce the same fields. What differs between the two is not the layout but
 * WHAT IS IN IT:
 *
 *   priceTypeLabel   the desk's copy names the schedule; the customer's is
 *                    null, because naming their tier tells them other tiers
 *                    exist. They see the rate they were given, which is what
 *                    was agreed.
 *   boxNo            the desk's copy carries it; the customer's does not, and
 *                    on the customer's the server has already removed it.
 *
 * Neither adapter can invent a price: both read a rate that is already on the
 * data they were handed, and the server decides what that contains.
 *
 * WHAT BOTH ADAPTERS DECIDE THE SAME WAY:
 *
 *   showMsilCode     whether the document carries a code column at all. An MSIL
 *                    customer's paper quotes the MSIL code, because that is the
 *                    code their own systems file it under. Everyone else's
 *                    quotes none — an MSIL code means nothing to a customer who
 *                    is not on the MSIL schedule, and before this it printed as
 *                    a column of em dashes on every one of their documents. The
 *                    Ko-ken code stays on both: it is the only identification
 *                    of the goods a line carries.
 *
 *   GST              18% of the subtotal, on any document that has money on it.
 *                    Computed HERE rather than in each renderer so the preview,
 *                    the printed page and the PDF cannot quote three different
 *                    totals — the reason this file exists at all.
 */

const asText = (v) => {
  const s = String(v ?? "").trim();
  return s === "" || s === "-" ? null : s;
};

const poRaised = (booking) =>
  Boolean(booking?.locked)
  && asText(booking?.poNumber) !== null;

/**
 * A booking's own pick list covers what was confirmed AT BOOKING TIME.
 *
 * A line's confirmedQty includes its inward allocations, and each allocation
 * has its own pick list (see allocationPicklistFrom* below), so the booking's
 * document takes them back out — otherwise the warehouse would be told to pick
 * the same units twice. A line that had nothing confirmed at booking time and
 * exists only for its allocations is left off altogether.
 *
 * Returns each line with `quantity` (what to print) and `allocated`.
 */
const withoutAllocations = (lines) => lines
  .map((l) => {
    const allocated = (l.allocations || [])
      .filter((a) => a.status !== "Cancelled")
      .reduce((n, a) => n + (a.quantity || 0), 0);
    const confirmed = l.confirmedQty ?? l.orderQuantity ?? l.quantity ?? 0;
    return { ...l, allocated, quantity: confirmed - allocated };
  })
  .filter((l) => !(l.allocated > 0 && l.quantity <= 0));

/**
 * Rows to a document. Shared tail of both adapters.
 *
 * ---------------------------------------------------------------------------
 * THE DOCUMENT'S OWN TOTAL IS THE BOOKED STOCK, AND ONLY THAT
 * ---------------------------------------------------------------------------
 *
 * `amount`, `gstAmount` and `grandTotal` value `confirmedQty` alone. That is
 * what the purchase order charges for: an indent remainder has not shipped and
 * does not belong on the document the customer pays against. Widening them
 * would silently re-value every PO ever raised.
 *
 * The indent is reported BESIDE them instead, as its own subtotal, its own GST
 * and its own total, so the paper can be reconciled line for line against the
 * desk's Total Amount card without either figure moving.
 *
 * `indentValue` is the booking's OPEN indent, taken from the server. It is not
 * derived from the lines' `pendingQty`, and that is deliberate: `pendingQty` is
 * the shortfall frozen onto the order row at confirmation, so it drifts as
 * stock arrives and auto-books, and a SKU that could not be fulfilled at all
 * never got an order row to carry it. Summing the rows would quietly under-count
 * exactly the orders this breakdown exists to check.
 *
 * Absent (`null`) means "not valued", which prints nothing at all - never a
 * zero, which would read as "there is no indent".
 */
const assemble = ({
  audience, orderId, poNumber, poDate, date, status, customer,
  lines, priceTypeLabel, paymentTerm, promiseDate, showBoxNo, showMsilCode,
  indentValue = null, allocationLabel = null,
}) => {
  const totalQuantity = lines.reduce((n, l) => n + (l.quantity || 0), 0);
  const priced = lines.filter((l) => l.unitPrice !== null);
  const totalAmount = priced.length
    ? Math.round(lines.reduce((n, l) => n + (l.amount || 0), 0) * 100) / 100
    : null;

  // Tax on the subtotal, not per line — see the note on withGst(). Each side is
  // taxed on its own, because the two are invoiced separately. An unpriced
  // document gets nulls, not zeroes, and prints no tax section at all.
  const money = withGstParts({ booked: totalAmount, indent: indentValue?.amount ?? null });
  const { gstRate } = money.booked;
  const { gstAmount, grandTotal } = money.booked;

  return {
    audience,
    orderId,
    poNumber,
    poDate,
    date,
    status,
    customer,
    paymentTerm,
    promiseDate,
    // Named only on the internal copy — see the note at the top of this file.
    priceTypeLabel: audience === "internal" ? priceTypeLabel : null,
    showBoxNo,
    showMsilCode,
    // "Inward allocation 2" on an allocation's own pick list; null otherwise.
    allocationLabel,
    lines: lines.map((l, i) => ({ ...l, sr: i + 1 })),
    totals: {
      quantity: totalQuantity,
      // `amount` is the SUBTOTAL — booked goods only, before tax. It keeps its
      // name because that is what every caller already reads it as.
      amount: totalAmount,
      gstRate,
      gstAmount,
      grandTotal,
      pricedLines: priced.length,
      unpricedLines: lines.length - priced.length,

      // ── Cross-verification against the desk's Total Amount card ────────
      // Null when the booking has no open indent, or has one that could not be
      // valued. Never zero — see the note above.
      indent: indentValue
        ? {
          quantity: indentValue.quantity ?? 0,
          amount: money.indent.subtotal,
          gstAmount: money.indent.gstAmount,
          grandTotal: money.indent.grandTotal,
          unpricedSkus: indentValue.unpricedSkus ?? 0,
        }
        : null,
      // Booked + indent, with the two taxes added rather than re-derived, so
      // this equals the card exactly. Null when neither side could be valued.
      orderValue: money.orderValue.subtotal === null ? null : money.orderValue,
    },
  };
};

/**
 * The sales desk's copy, from a booking shaped by /sales/bookings.
 *
 * `showBoxNo` comes from canViewLineItemBoxNo() at the call site rather than
 * being assumed: the same desk screen is open to roles that may not see a box,
 * and the server has already withheld it from them.
 */
export const picklistFromSalesBooking = (booking, { showBoxNo = false } = {}) => {
  if (!booking) return null;
  const profile = booking.customerProfile || {};

  const lines = withoutAllocations(booking.lines || []).map((l) => {
    const quantity = l.quantity;
    const unitPrice = asPrice(l.unitPrice);
    return {
      msilCode: asText(l.msilCode),
      skuCode: l.skuCode,
      boxNo: asText(l.boxNo),
      quantity,
      pendingQty: l.pendingQty || 0,
      unitPrice,
      // l.amount is what the server computed; recomputing from the rate keeps
      // the document consistent if only one of the two was sent. A line with
      // allocations is recomputed: the server's amount covers them too.
      amount: (l.allocated ? null : l.amount) ?? lineAmount(unitPrice, quantity),
    };
  });

  return assemble({
    audience: "internal",
    orderId: booking.orderId,
    poNumber: poRaised(booking) ? booking.poNumber : null,
    poDate: booking.poDate || null,
    date: booking.date || null,
    status: booking.status || null,
    customer: {
      name: profile.customerName || booking.customer || null,
      company: profile.company || null,
      phone: booking.phoneNumber || profile.phone || null,
      location: booking.shippingAddress || booking.location || profile.location || null,
      gstNumber: booking.gstCode || profile.gstNumber || null,
      shopNumber: booking.shopNumber || profile.shopNumber || null,
      vendorCode: booking.vendorCode || profile.vendorNumber || null,
      /*
       * Shipping and billing, as two separate facts.
       *
       * They used to be collapsed into the single `location` above and printed
       * under one "Place of supply" heading, because no address existed on a
       * customer record at all — see models/User.js.
       *
       * Order of preference, and each step is deliberate:
       *   1. the value SNAPSHOTTED on the booking, which is the address the
       *      goods were actually committed against;
       *   2. the customer's CURRENT profile address, for the ~165 bookings that
       *      predate the snapshot — friendlier than printing nothing, and the
       *      only address the system knows for them;
       *   3. `location`, the delivery town, which is what the picklist showed
       *      before this change and so is never a regression;
       *   4. null, which the renderers print as an em dash.
       *
       * Billing falls back to SHIPPING last of all: most customers bill where
       * they receive, and an invoice address of "—" is worse than a correct
       * guess. The two headings stay separate either way, so the reader can see
       * that they are the same rather than having to infer it.
       */
      shippingAddress:
        booking.shippingAddress || profile.shippingAddress || booking.location || profile.location || null,
      billingAddress:
        booking.billingAddress || profile.billingAddress
        || booking.shippingAddress || profile.shippingAddress
        || booking.location || profile.location || null,
    },
    lines,
    priceTypeLabel: booking.pricing?.priceTypeLabel
      || labelForPriceType(booking.pricing?.priceType),
    paymentTerm: booking.paymentTerm || null,
    promiseDate: booking.promiseDate || null,
    showBoxNo,
    // Read from the customer this booking BELONGS TO, never from whoever is
    // looking at it. The desk previews the same paper the customer receives,
    // and a Sales user's own category would put an MSIL column on a document
    // for a customer who has nothing to do with MSIL.
    showMsilCode: isMsilCustomer(profile),
    // The same `value.indent` the Total Amount card reads, so the two cannot
    // disagree about what is outstanding.
    indentValue: booking.value?.indent ?? null,
  });
};

/**
 * The customer's copy, from a booking grouped by services/orders.js.
 *
 * Returns null unless the PO has been raised: a picklist is a document about a
 * purchase order, and before one exists there is nothing to preview. The rate
 * is whatever survived the server's redaction, so an unpriced PO renders the
 * same document with no money columns rather than a broken one.
 */
export const picklistFromCustomerOrder = (order) => {
  if (!order || !poRaised(order)) return null;

  const source = withoutAllocations(
    order.lineItems?.length ? order.lineItems : order.items || [],
  ).map((l) => {
    // lineItems and items are shaped differently; both appear here because
    // Booking History builds one and the drawer the other.
    const skuCode = l.skuCode || l.product?.code || null;
    const quantity = l.quantity;
    const unitPrice = asPrice(l.unitPrice ?? l.product?.unitPrice);
    return {
      msilCode: asText(l.msilCode || l.product?.msilCode),
      skuCode,
      boxNo: null, // never on a customer's copy
      quantity,
      pendingQty: l.pendingQty || 0,
      unitPrice,
      amount: (l.allocated ? null : l.amount) ?? lineAmount(unitPrice, quantity),
    };
  });

  return assemble({
    audience: "customer",
    orderId: order.orderNumber || order.orderId,
    poNumber: order.poNumber,
    poDate: order.poDate || null,
    date: order.date || null,
    status: order.status || null,
    customer: {
      name: order.customer || null,
      company: order.customerCompany || null,
      phone: order.customerPhone || order.phoneNumber || null,
      location: order.shippingAddress || order.customerLocation || order.location || null,
      gstNumber: order.gstCode || order.customerProfile?.gstNumber || null,
      shopNumber: order.shopNumber || order.customerProfile?.shopNumber || null,
      vendorCode: order.vendorCode || order.customerProfile?.vendorNumber || null,
      // Same fallback ladder as the internal adapter above — the two documents
      // are the same paper and must never disagree about where goods are going.
      shippingAddress:
        order.shippingAddress || order.customerProfile?.shippingAddress
        || order.customerLocation || order.location || null,
      billingAddress:
        order.billingAddress || order.customerProfile?.billingAddress
        || order.shippingAddress || order.customerProfile?.shippingAddress
        || order.customerLocation || order.location || null,
    },
    lines: source,
    priceTypeLabel: null,
    paymentTerm: order.paymentTerm || null,
    promiseDate: order.promiseDate || order.supplyByDate || null,
    showBoxNo: false,
    showMsilCode: isMsilCustomer(order.customerProfile),
    // Served by /orders only once the PO is raised and only on the reader's own
    // booking — the same gate the unit rate passes through. Absent otherwise,
    // and an absent indent prints nothing rather than a zero.
    indentValue: order.value?.indent ?? null,
  });
};

/**
 * ONE INWARD ALLOCATION'S PICK LIST — every SKU booked in that batch.
 *
 * Stock that arrived later against a booking's indents is allocated in batches
 * (see utils/allocationBatches.js): everything covered in one run is one inward
 * allocation, picked and dispatched together. Its document is the same paper as
 * the booking's, built by the same adapter, holding each line's share of that
 * batch — several indents of one SKU in the batch make one pick line — and
 * labelled with the allocation's number. The open-indent section is left off;
 * it belongs to the booking's own document.
 *
 * @param {object} batch  From allocationBatches(): { number, entries: [{ line, allocation }] }.
 */
const batchLines = (batch) => {
  const byLine = new Map();
  for (const { line, allocation } of batch.entries) {
    // Cancelled on its own: the units went back to stock, nothing to pick.
    if (allocation.status === "Cancelled") continue;
    const key = line.lineId ?? line.id ?? line.skuCode;
    if (!byLine.has(key)) byLine.set(key, { line, quantity: 0 });
    byLine.get(key).quantity += allocation.quantity || 0;
  }
  return [...byLine.values()].map(({ line, quantity }) => ({
    ...line,
    confirmedQty: quantity,
    orderQuantity: quantity,
    pendingQty: 0,
    allocations: undefined,
    amount: undefined,
  }));
};

// 'split' batches (Tata partial picklists) print as "Partial Dispatch N";
// every other batch keeps the original "Inward allocation N" — see
// utils/allocationBatches.js, which is where `batch.kind` comes from.
// 'dispatch' batches (Ready to Dispatch picklists, utils/dispatchWorkflow.js)
// print as "Picklist N".
const allocationLabelFor = (batch) => (batch.kind === "dispatch"
  ? `Picklist ${batch.number}`
  : batch.kind === "split" ? `Partial Dispatch ${batch.number}` : `Inward allocation ${batch.number}`);

// The day a partial picklist is to go out — printed on its paper so the
// warehouse works to the batch's own date, not the booking's. Null for an
// inward allocation, which has no date of its own.
// A partial picklist also carries its unique reference. The internal copy
// adds its remarks / delivery instructions and who drew it and when; the
// customer's copy does not.
const batchFields = (batch, orderId, { internal = false } = {}) => {
  const split = batch.kind === "split";
  return {
    allocationLabel: allocationLabelFor(batch),
    requestedDispatchDate: split ? batch.requestedDispatchDate || null : null,
    picklistReference: split ? picklistReference(orderId, batch.number) : null,
    picklistRemarks: split && internal ? batch.remarks || null : null,
    picklistCreatedBy: split && internal ? batch.createdByName || null : null,
    picklistCreatedAt: split && internal ? batch.at || null : null,
  };
};

export const allocationPicklistFromSalesBooking = (booking, batch, opts) => {
  const doc = picklistFromSalesBooking({ ...booking, lines: batchLines(batch), value: null }, opts);
  return doc && { ...doc, ...batchFields(batch, booking.orderId, { internal: true }) };
};

/**
 * ONE READY-TO-DISPATCH PICKLIST — the same paper, holding each SKU's share of
 * that picklist, labelled "Picklist N" with its reference (BO-…-PLn). Internal
 * copy: who generated it, when, and its remarks.
 */
export const dispatchPicklistFromSalesBooking = (booking, picklist, opts) => {
  const batch = { ...picklist, entries: picklist.entries.map(({ line, dispatch }) => ({ line, allocation: dispatch })) };
  const doc = picklistFromSalesBooking({ ...booking, lines: batchLines(batch), value: null }, opts);
  return doc && {
    ...doc,
    allocationLabel: allocationLabelFor(picklist),
    requestedDispatchDate: null,
    picklistReference: dispatchReference(booking.orderId, picklist.number),
    picklistRemarks: picklist.remarks || null,
    picklistCreatedBy: picklist.createdByName || null,
    picklistCreatedAt: picklist.at || null,
  };
};

/**
 * THE READY TO DISPATCH PICKLIST — ONE document for the whole table, shown
 * automatically (no generate step): every unit listed there right now, each
 * SKU on one pick line however many arrivals it comes from. A projection like
 * the booking's own picklist: nothing is stored, so it always matches the table.
 *
 * @param {{ line: object, quantity: number }[]} items  The table's rows.
 */
export const readyPicklistFromSalesBooking = (booking, items, opts) => {
  const batch = { entries: (items || []).map(({ line, quantity }) => ({ line, allocation: { quantity, status: "Ready for Dispatch" } })) };
  const doc = picklistFromSalesBooking({ ...booking, lines: batchLines(batch), value: null }, opts);
  return doc && {
    ...doc,
    allocationLabel: "Ready to Dispatch",
    requestedDispatchDate: null,
    picklistReference: null,
    picklistRemarks: null,
    picklistCreatedBy: null,
    picklistCreatedAt: null,
  };
};

/**
 * THE OVERALL DISPATCHED PICKLIST — ONE document for everything in the
 * Dispatched table: every dispatch of this booking (Dispatched or Delivered),
 * added up per SKU, so a SKU sent in several picklists or from several
 * arrivals prints once with its total. A projection like the Ready to Dispatch
 * picklist: nothing is stored, so a new dispatch is in it the moment it is in
 * the table, and a released (cancelled) picklist never is.
 *
 * @param {{ line: object, quantity: number }[]} items  The Dispatched table's rows.
 */
export const dispatchedPicklistFromSalesBooking = (booking, items, opts) => {
  // One pick line per SKU, however many lines, arrivals or picklists it spans.
  const bySku = new Map();
  for (const { line, quantity } of items || []) {
    const key = line.skuCode ?? line.lineId ?? line.id;
    if (!bySku.has(key)) bySku.set(key, { line, quantity: 0 });
    bySku.get(key).quantity += Number(quantity) || 0;
  }
  const batch = {
    entries: [...bySku.values()]
      .filter(({ quantity }) => quantity > 0)
      .map(({ line, quantity }) => ({ line, allocation: { quantity, status: "Dispatched" } })),
  };
  const doc = picklistFromSalesBooking({ ...booking, lines: batchLines(batch), value: null }, opts);
  return doc && {
    ...doc,
    allocationLabel: "Overall Dispatched",
    requestedDispatchDate: null,
    picklistReference: null,
    picklistRemarks: null,
    picklistCreatedBy: null,
    picklistCreatedAt: null,
  };
};

export const allocationPicklistFromCustomerOrder = (order, batch) => {
  const doc = picklistFromCustomerOrder({ ...order, lineItems: batchLines(batch), items: [], value: null });
  return doc && { ...doc, ...batchFields(batch, order.orderNumber ?? order.orderId) };
};

export default {
  picklistFromSalesBooking,
  picklistFromCustomerOrder,
  allocationPicklistFromSalesBooking,
  allocationPicklistFromCustomerOrder,
  dispatchPicklistFromSalesBooking,
  readyPicklistFromSalesBooking,
  dispatchedPicklistFromSalesBooking,
};
