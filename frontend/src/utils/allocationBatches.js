/**
 * A booking's INWARD ALLOCATIONS, as the batches they were made in.
 *
 * When stock arrives, everything it covers for one booking is allocated in one
 * run — several indents, several SKUs. That run is one inward allocation: one
 * number, one pick list, one status, picked and dispatched together. Its entries
 * are stored on the lines they belong to and share the moment they were made
 * (`at`), which is how they are found again here. A later run is a separate
 * allocation.
 *
 * @param {object[]} lines  The booking's lines: { lineId, skuCode, allocations: [{ seq, quantity, indentNumber, at, status }] }.
 * @returns {object[]} oldest first:
 *   { key, at, number, kind, entries: [{ line, allocation }], quantity, skuCount,
 *     status, requestedDispatchDate, remarks }
 *   `status` is the batch's stage, or 'mixed' for older data whose entries
 *   were moved one at a time. `number` counts within its `kind`.
 */
export const allocationBatches = (lines) => {
  const byAt = new Map();
  for (const line of lines || []) {
    for (const allocation of line.allocations || []) {
      const key = new Date(allocation.at).toISOString();
      if (!byAt.has(key)) byAt.set(key, { key, at: allocation.at, entries: [] });
      byAt.get(key).entries.push({ line, allocation });
    }
  }

  // Each kind is numbered on its own, oldest first, cancelled batches included
  // (they stay listed): "Partial Dispatch 1, 2…" and "Inward allocation 1, 2…".
  // The server numbers them the same way (backend utils/tataDispatch.js
  // batchNumbers), so the number on screen, on the printed picklist and in the
  // audit trail is one number.
  const counters = { split: 0, inward: 0 };
  return [...byAt.values()]
    .sort((a, b) => new Date(a.at) - new Date(b.at))
    .map((batch) => {
      // An entry cancelled on its own is kept for the record, but it is no
      // longer part of what this allocation holds, so the batch's quantity,
      // SKU count and stage are read from the live entries. With none left the
      // whole batch reads Cancelled.
      const live = batch.entries.filter((e) => e.allocation.status !== "Cancelled");
      const statuses = new Set(live.map((e) => e.allocation.status || "PO Received"));
      // 'split': a Tata partial picklist, carved from the line's own already-
      // reserved confirmedQty (see backend modules/sales/partialPicklist
      // .service.js). 'inward' (the default, every entry predating this field):
      // stock that arrived later against an open indent. Read from the entries
      // rather than stamped once, so a mixed batch (old data moved one entry at
      // a time) reads 'inward' rather than claiming a kind it is not sure of.
      const allSplit = batch.entries.length > 0 && batch.entries.every((e) => e.allocation.source === "split");
      const kind = allSplit ? "split" : "inward";
      counters[kind] += 1;
      // One date and one remark per picklist: generated and edited together.
      const head = (live[0] || batch.entries[0])?.allocation || {};
      return {
        ...batch,
        number: counters[kind],
        quantity: live.reduce((n, e) => n + (e.allocation.quantity || 0), 0),
        skuCount: new Set(live.map((e) => e.line.skuCode)).size,
        status: live.length === 0 ? "Cancelled" : statuses.size === 1 ? [...statuses][0] : "mixed",
        kind,
        requestedDispatchDate: kind === "split" ? head.requestedDispatchDate || null : null,
        remarks: kind === "split" ? head.remarks || null : null,
        // Who drew a partial picklist; it was created at `at`.
        createdByName: kind === "split" ? head.createdByName || null : null,
      };
    });
};

export default allocationBatches;
