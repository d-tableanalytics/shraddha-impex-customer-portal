/**
 * READY TO DISPATCH → PICKLIST → DISPATCHED — the client's copy of backend
 * utils/dispatchBatches.js. Every customer type; Tata partial picklists are a
 * separate flow (utils/tataDispatch.js).
 *
 * A line's units come from ARRIVALS: its booking-time stock ('booking',
 * ready when the line's status is 'Ready for Dispatch') and each inward
 * allocation ('inward', ready when that allocation's own status is). A
 * picklist is a set of `line.dispatches[]` entries sharing `at`, each drawn
 * from one arrival. Same arithmetic as the server, so the tables can never
 * disagree with what it will accept; the server re-checks every write.
 */

const qty = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

export const READY = "Ready for Dispatch";
export const DISPATCH_DONE = Object.freeze(["Dispatched", "Delivered"]);

const isLive = (e) => e?.status !== "Cancelled";
const sumQty = (list) => list.reduce((n, e) => n + qty(e.quantity), 0);
const isInward = (a) => (a?.source || "inward") === "inward";

export const liveDispatches = (line) => (line?.dispatches || []).filter(isLive);

export const dispatchesFrom = (line, kind, seq = null) => liveDispatches(line)
  .filter((d) => d.arrivalKind === kind && (kind === "booking" || Number(d.arrivalSeq) === Number(seq)));

export const baseDispatchQty = (line) => sumQty(dispatchesFrom(line, "booking"));

/** 'inward' | 'split' — the arrival kind an allocation is, as a picklist names it. */
export const allocationKind = (a) => (isInward(a) ? "inward" : "split");

/** An allocation's own units (inward or Tata split): its quantity less what picklists took from it. */
export const allocationOwnQty = (line, a) =>
  Math.max(0, qty(a?.quantity) - sumQty(dispatchesFrom(line, allocationKind(a), a?.seq)));
export const inwardOwnQty = allocationOwnQty;

/** "Partial Dispatch N" numbers, as allocationBatches() and the server count them. */
export const splitNumbersOf = (lines) => {
  const times = [...new Set((lines || []).flatMap((l) => (l.allocations || [])
    .filter((a) => a.source === "split" && a.at)
    .map((a) => new Date(a.at).getTime())))].sort((a, b) => a - b);
  return new Map(times.map((t, i) => [t, i + 1]));
};

export const hasDispatchBatches = (lines) => (lines || []).some((l) => liveDispatches(l).length > 0);

/** "BO-…-PL2" — the server's dispatchReference(). */
export const dispatchReference = (orderId, number) => (orderId && number ? `${orderId}-PL${number}` : null);

/**
 * The line's arrivals — mirrors the server's arrivalsOf().
 * @param {object} line
 * @param {object} [opts.bookingDate]  When the booking-time stock was reserved.
 * @param {object} [opts.inwardNumbers] Map of inward allocation time (ms) -> its number.
 */
export const arrivalsOf = (line, { bookingDate = null, inwardNumbers = null, splitNumbers = null, orderId = null } = {}) => {
  if (!line || line.status === "Cancelled") return [];
  const allocations = (line.allocations || []).filter(isLive);
  const inward = allocations.filter(isInward);
  const split = allocations.filter((a) => a.source === "split");
  const out = [];

  const baseAllocated = Math.max(0, qty(line.confirmedQty) - sumQty(inward));
  if (baseAllocated > 0) {
    const fromBase = dispatchesFrom(line, "booking");
    const free = Math.max(0, baseAllocated - sumQty(split) - sumQty(fromBase));
    out.push({
      kind: "booking",
      seq: null,
      at: bookingDate,
      label: "Booking stock",
      indentNumber: null,
      status: line.status || "PO Received",
      allocatedQty: baseAllocated,
      onPicklistQty: sumQty(fromBase.filter((d) => !DISPATCH_DONE.includes(d.status))),
      dispatchedQty: sumQty(fromBase.filter((d) => DISPATCH_DONE.includes(d.status))),
      readyQty: line.status === READY ? free : 0,
    });
  }

  for (const a of inward) {
    const from = dispatchesFrom(line, "inward", a.seq);
    const status = a.status || "PO Received";
    const number = inwardNumbers?.get(new Date(a.at).getTime());
    out.push({
      kind: "inward",
      seq: a.seq,
      at: a.at || null,
      label: number ? `Inward allocation ${number}` : "Inward allocation",
      indentNumber: a.indentNumber || null,
      status,
      allocatedQty: qty(a.quantity),
      onPicklistQty: sumQty(from.filter((d) => !DISPATCH_DONE.includes(d.status))),
      dispatchedQty: sumQty(from.filter((d) => DISPATCH_DONE.includes(d.status))),
      readyQty: status === READY ? allocationOwnQty(line, a) : 0,
    });
  }

  // A Tata partial dispatch marked Ready for Dispatch is an allocated entry
  // like any other: its units can go on picklists from here.
  for (const a of split) {
    const from = dispatchesFrom(line, "split", a.seq);
    const status = a.status || "PO Received";
    const number = splitNumbers?.get(new Date(a.at).getTime());
    out.push({
      kind: "split",
      seq: a.seq,
      at: a.at || null,
      label: number ? `Partial Dispatch ${number}` : "Partial Dispatch",
      indentNumber: number && orderId ? `${orderId}-PD${number}` : null,
      status,
      allocatedQty: qty(a.quantity),
      onPicklistQty: sumQty(from.filter((d) => !DISPATCH_DONE.includes(d.status))),
      dispatchedQty: sumQty(from.filter((d) => DISPATCH_DONE.includes(d.status))),
      readyQty: status === READY ? allocationOwnQty(line, a) : 0,
    });
  }
  return out;
};

/** Inward allocation numbers, as allocationBatches() and the server count them. */
export const inwardNumbersOf = (lines) => {
  const times = [...new Set((lines || []).flatMap((l) => (l.allocations || [])
    .filter((a) => (a.source || "inward") === "inward" && a.at)
    .map((a) => new Date(a.at).getTime())))].sort((a, b) => a - b);
  return new Map(times.map((t, i) => [t, i + 1]));
};

/** What a line still has to dispatch: booked, less everything already out. */
const remainingOf = (line, shipped, pendingIndent) =>
  Math.max(0, qty(line.confirmedQty) - shipped) + qty(pendingIndent);

/**
 * THE READY TO DISPATCH TABLE: one row per (line, arrival) with units ready to
 * go on a picklist right now. Nothing else is listed: units still on an
 * arrival that is not marked ready, on a picklist or already out are not
 * eligible, so they are not offered.
 *
 * @param {object[]} lines
 * @param {object}   [opts]
 * @param {Date}     [opts.bookingDate]
 * @param {object}   [opts.indentBySku]  { [skuCode]: units still open on the indent }.
 * @param {Function} [opts.shippedOf]    (line) => units of the line already out.
 */
export const readyToDispatchRows = (lines, { bookingDate = null, indentBySku = null, shippedOf = () => 0, orderId = null } = {}) => {
  const inwardNumbers = inwardNumbersOf(lines);
  const splitNumbers = splitNumbersOf(lines);
  return (lines || []).flatMap((line) => arrivalsOf(line, { bookingDate, inwardNumbers, splitNumbers, orderId })
    .filter((a) => a.readyQty > 0)
    .map((arrival) => ({
      key: `${line.lineId ?? line.id}|${arrival.kind}|${arrival.seq ?? ""}`,
      line,
      arrival,
      bookedQty: qty(line.bookedQty) || qty(line.confirmedQty) + qty(line.pendingQty),
      pendingQty: remainingOf(line, shippedOf(line), indentBySku ? indentBySku[line.skuCode] || 0 : line.pendingQty),
    })));
};

/**
 * THE BOOKING'S PICKLISTS, oldest first: one per `at`, numbered among all of
 * them (cancelled included, as the server numbers them).
 * @returns {{ key, at, number, status, entries: [{ line, dispatch }], quantity, createdByName, remarks, dispatchedAt }[]}
 */
export const dispatchPicklists = (lines) => {
  const byAt = new Map();
  for (const line of lines || []) {
    for (const dispatch of line.dispatches || []) {
      if (!dispatch.at) continue;
      const key = new Date(dispatch.at).toISOString();
      if (!byAt.has(key)) byAt.set(key, { key, at: dispatch.at, entries: [] });
      byAt.get(key).entries.push({ line, dispatch });
    }
  }
  return [...byAt.values()]
    .sort((a, b) => new Date(a.at) - new Date(b.at))
    .map((batch, i) => {
      const live = batch.entries.filter((e) => e.dispatch.status !== "Cancelled");
      const stages = new Set(live.map((e) => e.dispatch.status || READY));
      const head = (live[0] || batch.entries[0]).dispatch;
      return {
        ...batch,
        kind: "dispatch",
        number: i + 1,
        status: live.length === 0 ? "Cancelled" : stages.size === 1 ? [...stages][0] : "mixed",
        quantity: sumQty(live.map((e) => e.dispatch)),
        skuCount: new Set(live.map((e) => e.line.skuCode)).size,
        createdByName: head.createdByName || null,
        remarks: head.remarks || null,
        dispatchedAt: head.dispatchedAt || null,
        cancellationReason: head.cancellationReason || null,
        cancelledAt: head.cancelledAt || null,
      };
    });
};

/**
 * Units of a line already out, through ANY path: the line itself dispatched
 * (booking-time stock not on a picklist), inward allocations' own units, Tata
 * split batches and dispatch picklists — mirrors the server's shippedQtyOf().
 */
export const shippedQtyOf = (line) => {
  if (!line) return 0;
  const allocations = line.allocations || [];
  const allocated = allocations.reduce((n, a) => n + Math.max(0, qty(a.quantity)), 0);
  const base = Math.max(0, qty(line.confirmedQty) - allocated - baseDispatchQty(line));
  const fromBase = DISPATCH_DONE.includes(line.status) ? base : 0;
  const fromAllocations = allocations
    .filter((a) => isLive(a) && DISPATCH_DONE.includes(a.status))
    .reduce((n, a) => n + allocationOwnQty(line, a), 0);
  const fromPicklists = sumQty(liveDispatches(line).filter((d) => DISPATCH_DONE.includes(d.status)));
  return fromBase + fromAllocations + fromPicklists;
};

/** Each arrival's label for one dispatch entry (Booking stock / Inward allocation N). */
export const arrivalLabelOf = (line, dispatch, inwardNumbers, { splitNumbers = null, orderId = null } = {}) => {
  if (dispatch.arrivalKind === "booking") return { label: "Booking stock", indentNumber: null };
  const a = (line.allocations || []).find((x) => Number(x.seq) === Number(dispatch.arrivalSeq));
  if (dispatch.arrivalKind === "split") {
    const n = a?.at ? splitNumbers?.get(new Date(a.at).getTime()) : null;
    return { label: n ? `Partial Dispatch ${n}` : "Partial Dispatch", indentNumber: n && orderId ? `${orderId}-PD${n}` : null };
  }
  const number = a?.at ? inwardNumbers?.get(new Date(a.at).getTime()) : null;
  return { label: number ? `Inward allocation ${number}` : "Inward allocation", indentNumber: a?.indentNumber || null };
};

/**
 * THE DISPATCHED TABLE: one row per SKU on each dispatched picklist, newest
 * dispatch first, with what the line still had to dispatch right after it.
 * `remainingAfter` replays the line's dispatches in date order, so an older
 * row keeps the figure it had at the time.
 */
export const dispatchedRows = (lines, { indentBySku = null, orderId = null } = {}) => {
  const inwardNumbers = inwardNumbersOf(lines);
  const splitNumbers = splitNumbersOf(lines);
  const picklists = dispatchPicklists(lines);
  const numberOf = new Map(picklists.map((p) => [p.key, p.number]));
  const rows = [];
  for (const line of lines || []) {
    const out = liveDispatches(line)
      .filter((d) => DISPATCH_DONE.includes(d.status))
      .sort((a, b) => new Date(a.dispatchedAt || a.statusAt || a.at) - new Date(b.dispatchedAt || b.statusAt || b.at));
    // Units out through other paths count against the line too.
    const otherShipped = shippedQtyOf(line) - sumQty(out);
    const pending = indentBySku ? qty(indentBySku[line.skuCode]) : qty(line.pendingQty);
    let shipped = otherShipped;
    for (const d of out) {
      shipped += qty(d.quantity);
      rows.push({
        key: `${line.lineId ?? line.id}|${d.seq}`,
        line,
        dispatch: d,
        picklistNumber: numberOf.get(new Date(d.at).toISOString()) ?? null,
        arrival: arrivalLabelOf(line, d, inwardNumbers, { splitNumbers, orderId }),
        remainingAfter: remainingOf(line, shipped, pending),
      });
    }
  }
  return rows.sort((a, b) => new Date(b.dispatch.dispatchedAt || b.dispatch.statusAt || b.dispatch.at)
    - new Date(a.dispatch.dispatchedAt || a.dispatch.statusAt || a.dispatch.at));
};

export default {
  READY,
  DISPATCH_DONE,
  liveDispatches,
  dispatchesFrom,
  baseDispatchQty,
  allocationKind,
  allocationOwnQty,
  inwardOwnQty,
  splitNumbersOf,
  hasDispatchBatches,
  dispatchReference,
  arrivalsOf,
  inwardNumbersOf,
  readyToDispatchRows,
  dispatchPicklists,
  shippedQtyOf,
  arrivalLabelOf,
  dispatchedRows,
};
