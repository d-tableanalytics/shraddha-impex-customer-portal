# Inventory Management & Booking System
## Investigation, Implementation and Safe API Verification

**Scope:** Shraddha Impex — Customer Portal module (`backend/` + `frontend/`)
**Date:** 2026-12-12
**Constraint under which this work was done:** no live testing, no modification of any existing
database record, no schema change, no migration, no script execution, no outbound communication.
See §20, *Database Safety Report*.

---

## 1. Executive summary

The booking lifecycle was investigated end to end — selection list, confirmation, pending indent,
PO raise, seven-day expiry, picklist, and pre- and post-PO amendment — by reading the code first
and then reproducing each behaviour against the real Express routes on a disposable in-memory
MongoDB replica set.

**Seven code-level defects were confirmed, all seven reproduced with synthetic data.** The largest
is not a single bad line but a *missing rule*: the quantity-edit path recomputed a line's
stock/indent split from scratch on every save, instead of deciding it from the **direction** of the
change. That one omission produced four distinct user-visible faults, including a reduction that
*took more stock off the shelf* and an increase that double-counted an existing indent.

The remediation introduces one small pure module, `utils/bookingAllocation.js`, which is now the
single authority on how a quantity change is divided between confirmed stock and a pending indent.
Every edit path — before the PO and after it — goes through it. `stockState` no longer decides the
*business rule*; it decides only which inventory primitive carries the units.

Three further defects were independent: a picklist with no server-side guard at all, a PO route
with no seven-day deadline check, and a brand-blind SKU lookup that could settle one brand's
booking against another brand's stock.

**The reported symptom in §4 of the brief — "20 available, booking 18 or 19 wrongly raises an
indent" — was NOT reproducible in the confirmation path.** Confirmation is already correct and
atomic. The three code paths that *can* produce that appearance are identified in §4 below.

No production data was inspected, altered or reconciled. Nothing in this report should be read as a
statement about the current state of live inventory.

---

## 2. Architecture overview

### 2.1 The documents

| Document | Role in the lifecycle |
|---|---|
| `Product` (per-brand discriminators on one `products` collection) | Holds the three counters: `totalAvailableQuantity`, `bookedQuantity`, `availableForSale` |
| `Reservation` | A **selection-list line** before confirmation, and a **pending indent line** after it. Same collection, different `status`. |
| `Order` | One row per **confirmed booking line**. Carries `confirmedQty`, `bookedQty`, `pendingQty`, `brand`, `lineSeq`, `stockState`. |
| `StockOutbox` → `StockMovement` | The ledger. Written through an outbox so a posting never blocks the customer's request. |
| `AuditLog` | The human-readable trail. Distinct from the ledger — see §15. |

### 2.2 The stock invariant

```
availableForSale + bookedQuantity === totalAvailableQuantity
```

Enforced by the primitives in `utils/stockLedger.js`, each a single guarded `findOneAndUpdate`:

| Primitive | Moves |
|---|---|
| `reserveStock` | available → booked |
| `releaseStock` | booked → available |
| `consumeStock` | booked → gone (total and booked both fall) |
| `adjustReservedQty(from, to)` | re-levels a reservation in one atomic step |
| `adjustConsumedQty(from, to)` | re-levels a consumption in one atomic step |

### 2.3 `stockState` — the line's relationship to inventory

```
reserved ──(PO raised)──▶ consumed
    │
    └────(cancel / 7-day expiry)──▶ released
```

`reserved` means the units are held but still in the building. `consumed` means they have left
inventory. This is the **only** thing the edit path should branch on, and after this work it is.

### 2.4 Where a quantity lives

A booking line's total is always `confirmedQty + openIndentQty`:

- `confirmedQty` — units actually taken from stock (held or consumed).
- the open `Reservation` for that SKU and order — units nobody has yet; demand, not inventory.

`row.pendingQty` is a **snapshot** of the second figure. `utils/bookingBifurcation.js` reads the
live reservation instead, which is why an orphaned indent (defect D3) was invisible in stock but
visible to procurement.

---

## 3. Confirmed root causes

Each is classed per §16 of the brief.

### D1 — A reduction could *reserve more stock*  ·  CONFIRMED, REPRODUCED

`modules/sales/sales.controller.js`, pre-fix same-SKU branch:

```js
fulfilledQty = Math.min(qty, oldQty + available);
const indentQty = qty - fulfilledQty;
```

This recomputes the split from scratch. It never asks whether the request was an increase or a
decrease. Consider a line of 10 confirmed + 30 indent (total 40), with 5 units now free, and the
desk reduces the total to 20:

- correct: cancel 20 indent units, touch no stock → 10 confirmed + 10 indent.
- actual: `min(20, 10 + 5)` = **15 confirmed** — the system *reserved 5 more units* in response to a
  request to reduce the booking, and left 5 indent.

Reproduced by **INV-12c** (*"a reduction never reserves MORE stock, even when some is free"*), which
fails on the original code.

### D2 — An increase double-counted an existing indent  ·  CONFIRMED, REPRODUCED

Same expression. For a line of 10 confirmed + 30 indent raised to 50 with 20 free, `oldQty + available`
is measured against the *new total*, not against the *increase*, so the arithmetic silently
re-decides what the 30 already-indented units should have been. §9 of the brief requires that an
increase offer **only the increment** to the shelf. Reproduced by **INV-14b**.

### D3 — Removing a line orphaned its pending indent  ·  CONFIRMED, REPRODUCED

The removal loop released the line's reserved units and deleted the `Order` row, but never closed
the line's open `Reservation`:

```js
const product = await findProductBySku(row.skuCode, session);
if (product) await giveBack(product, row, row.confirmedQty || 0);
// ← nothing closed the indent
await Order.deleteOne({ _id: row._id }, …);
```

Nothing looked wrong in inventory, because an indent holds no stock. But the booking went on
reporting Pending Indent units for a SKU that was no longer on it, and procurement reads that figure
as real demand. The SKU-swap branch a few lines below *already* closed this orphan; the removal path
did not. Reproduced by **INV-17**.

### D4 — Post-PO amendment refused what pre-PO amendment allowed  ·  CONFIRMED, REPRODUCED

The pre-fix code had a separate `isConsumed(row)` branch in which a shortfall was a hard 409 and the
indent was explicitly left untouched. The result was two different business rules for the same
request, decided by whether a PO happened to exist. §11 requires one. Reproduced by **INV-24**,
**INV-25**, **INV-26**, **INV-27**, and by the rewritten case in `tests/post-po-amendment.test.js`.

### D5 — The picklist had no server-side guard at all  ·  CONFIRMED, REPRODUCED

There was **no picklist endpoint**. The frontend assembled one client-side and enabled the button on
`(selected.lines || []).length > 0` alone — so a picklist could be opened before any PO existed, on a
cancelled booking, or on an expired one, and a stale copy could not be distinguished from a live one.
Reproduced by **INV-22**, **INV-23**, **INV-33**, **INV-48**.

### D6 — `PUT /api/v1/orders/:orderId/po` had no seven-day deadline check  ·  CONFIRMED, REPRODUCED

`modules/sales/…/raisePo` enforced the deadline. The orders-module twin, a second live route to the
same action, did not check it at all — so a booking past its deadline could still have a PO raised
through it, before the expiry job next ran. Reproduced by **INV-32b**
(*"an OVERDUE booking refuses a PO on both routes before the job runs"*).

### D7 — SKU lookup was brand-blind  ·  CONFIRMED, REPRODUCED

`findProductBySku` took the first product in any brand with a matching `skuCode`:

```js
for (const [Model] of allBrandModels()) {
  const p = await Model.findOne({ skuCode }, null, opts);
  if (p) return p;
}
```

A SKU code is unique **per brand** (`{ brand: 1, skuCode: 1 }`), not globally. Where two brands share
a code, a PO raise or an expiry release settles against whichever brand `allBrandModels()` reaches
first — debiting a brand that never made the sale and leaving the real one holding a reservation
forever.

Reproduced by **INV-44a / INV-44b**, which book **BIX** while a same-coded **Koken** product sits
first in the brand order (`Koken → BIX → IMADA` in `DEFAULT_BRANDS`). With the fix disabled:

```
INV-44a  "the booked brand was left holding its reservation"   actual 6,  expected 0
INV-44b  "the expired booking did not give the units back…"    actual 44, expected 50
```

With the fix in place both pass. **Note:** this is the *severity ceiling*, not an assertion about
live data. Whether two brands actually share a code in production is a database question and was not
inspected — see §21.4.

---

## 4. The reported symptom: "20 available, booking 18 or 19 raises an indent"

**Not reproducible in the confirmation path.** `runConfirmBooking` → `deductStockAtomic` already
computes `confirmedQty = min(requested, availableForSale)` inside a single guarded update, and both
the Catalogue and Inventory Master read that same `availableForSale` through `readStock()`. Tests
**INV-06 … INV-10** pass on the **original, unmodified code**, including the exact 20/18 and 20/19
cases from the brief.

Three code paths can produce the same *appearance*, all now fixed:

1. **The edit path (D1/D2).** A booking later amended could acquire indent units that confirmation
   never created. The customer sees "Pending Indent" on a SKU that was in stock.
2. **The orphaned indent (D3).** A removed line left its indent standing, so the booking reported
   indent units for stock that was never short.
3. **Brand-blind resolution (D7).** Where a code is shared, one brand's counters drift down over
   time, so a later booking genuinely finds less available than the screen for the *other* brand
   showed.

Classification per §16: the *symptom* is a **potential historical data inconsistency** whose
code-level causes are confirmed above. Whether any specific existing booking was affected is
**unverifiable without database inspection**, which was out of bounds.

---

## 5. Fixes applied

### 5.1 `utils/bookingAllocation.js` — NEW, the central fix

Pure arithmetic, no I/O, no database, no model import. The single authority on the split:

```js
const delta = target - (heldNow + indentNow);
if (delta >= 0) {
  confirmed = heldNow + Math.min(delta, free);        // only the INCREASE meets the shelf
} else {
  const fromIndent = Math.min(-delta, indentNow);     // the indent absorbs a reduction FIRST
  confirmed = heldNow - (-delta - fromIndent);
}
const indent = Math.max(0, target - confirmed);
```

It returns the derived movements as well as the result — `reserved`, `released`, `indentCancelled`,
`indentRaised`, `short` — so callers never recompute them.

This satisfies §8 (*reductions cancel the pending indent first*) and §9 (*increases allocate
available stock against the increase*) by construction rather than by convention.

### 5.2 `modules/sales/sales.controller.js`

- The same-SKU branch now calls `allocateLineChange` **once**, before and after the PO alike.
  `stockState` selects only the primitive: `adjustConsumedQty` when the units have left inventory,
  `adjustReservedQty` when they are merely held.
- The removal loop closes the line's open indent (`setIndentShortfall(…, 0, …)`). Called
  unconditionally, so a booking already carrying an orphan is cleaned up the next time its lines are
  saved — a filter that matches nothing is a no-op. **This is not a data-repair script; it is
  ordinary idempotent behaviour of the edit path.**
- New read-only handler `getBookingPicklist`.
- Brand threaded into all three `findProductBySku` call sites.

### 5.3 `modules/sales/picklist.service.js` — NEW

`picklistBlockedBecause(rows)` returns the refusal or `null`:

| Condition | Status |
|---|---|
| booking not found | 404 |
| past the seven-day deadline | 409 `{ expired: true }` |
| every line cancelled | 409 |
| no PO raised yet (`!isBookingLocked(rows)`) | 409 |

`buildPicklist(rows, { indentQty })` is pure: it projects **live** state, computes
`eligibleQty(row) = confirmedQty − non-cancelled allocations`, drops zero-quantity lines, sorts by
`lineSeq`, and reports what it excluded (`pendingIndentQty`, `cancelledLines`, `dispatchedLines`).

It **writes nothing**. A picklist is therefore idempotent and can never be served stale: asking again
after an amendment returns the amended quantities (INV-48).

### 5.4 `modules/orders/order.controller.js`

`updateOrderPO` gained the seven-day deadline check it never had — both as an entry guard and as a
re-read **inside** the transaction, so a booking that expires between the two cannot slip through
(§5's race-safety requirement).

### 5.5 `utils/stockLedger.js` + `utils/stockSettlement.js`

`findProductBySku(skuCode, session, brand)` now prefers the named brand and falls back to the old
sweep only when no brand is supplied — which `Reservation` rows, carrying no brand, still require.
`stockSettlement.js` passes `row.brand`.

### 5.6 `utils/bookingLock.js` — product decision

```js
export const AMENDABLE_STATUSES = ['PO Received', 'Booked', 'Ready for Dispatch', 'Dispatched'];
```

Dispatched was added at the product owner's direction (answer to the clarifying question,
2026-12-11). The cost is recorded in the file and repeated here plainly: **a line records what was
confirmed, never how much physically shipped**, so reducing a dispatched line credits units back as
though they had never left. `Delivered` and `Cancelled` therefore remain closed.

### 5.7 Frontend

- `services/sales.js` — `getPicklist(orderId)`.
- `components/drawer/SalesBookingDrawer.jsx` — the Picklist button is now gated on
  `locked && lines.length && !expired && status !== "Cancelled"`, **and** the click asks the server
  first, surfacing the server's own refusal. The server is the source of truth; the button is a
  convenience (§12).
- `constants/bookingLifecycle.js` — `AMENDABLE_STATUSES` mirrored. `src/utils/customerMoq.test.js`
  asserts the two arrays match, so they must move together.

---

## 6. The lifecycle after the fixes

```
Selection list          POST /reservations          no inventory effect whatsoever (§2)
   │                    PUT/DELETE /reservations/:id
   ▼
Confirmation            POST /reservations/confirm  confirmed = min(requested, available)   atomic
   │                    POST …/direct-booking       remainder ──▶ Pending Indent
   ▼
Booked                  reserved: available → booked
   │
   ├── amend  PUT /sales/bookings/:orderId/items ──┐
   │                                               │  ONE RULE (allocateLineChange):
   ├── 7-day deadline ──▶ expired                  │  increase → shelf first, remainder indents
   │      · PO refused on BOTH routes              │  decrease → indent cancelled FIRST
   │      · job releases stock, status Cancelled   │  removal  → stock released AND indent closed
   │                                               │
   ▼                                               │
PO raised               POST /sales/bookings/:id/po│  consumed: available+total fall together
   │                    PUT  /orders/:id/po        │
   │                                               │
   ├── amend (same rule, different primitive) ◀────┘
   │
   ▼
Picklist                GET /sales/bookings/:id/picklist
   │                    read-only · live state · excludes indent · refuses pre-PO/cancelled/expired
   ▼
Ready for Dispatch ──▶ Dispatched ──▶ Delivered     no further stock movement at any step
                        (amendable)     (closed)
```

---

## 7. Verification — §2 Selection list

| ID | Case | Result |
|---|---|---|
| INV-01 | adding a line moves no counter | PASS |
| INV-02 | changing a selection-list quantity moves no counter | PASS |
| INV-03 | removing a line moves no counter | PASS |
| INV-04 | two customers may list the same SKU beyond stock | PASS |
| INV-05 / 05b | the list writes no stock movement to the ledger | PASS |

Correct before this work; covered to prevent regression.

## 8. Verification — §3/§4 Confirmation and the indent split

| ID | Case | Result |
|---|---|---|
| INV-06 / 06b | 20 available, book 18 → 18 confirmed, 0 indent | PASS **on original code** |
| INV-07 | 20 available, book 19 → 19 confirmed, 0 indent | PASS **on original code** |
| INV-08 | 20 available, book 20 → 20 confirmed, 0 indent | PASS **on original code** |
| INV-09 | 20 available, book 25 → 20 confirmed, 5 indent | PASS **on original code** |
| INV-10 | 0 available, book 10 → 0 confirmed, 10 indent | PASS **on original code** |
| INV-11 / 11b | concurrent confirmations never oversell | PASS |

## 9. Verification — §8/§9/§10 Amendment

| ID | Case | Baseline | Final |
|---|---|---|---|
| INV-12 | reduce a confirmed-only line → stock returns | PASS | PASS |
| INV-12b | reduce to zero | PASS | PASS |
| **INV-12c** | **a reduction never reserves MORE stock** | **FAIL (D1)** | PASS |
| INV-13 | reduce a line with an indent → indent first | PASS | PASS |
| INV-14 | increase within available stock | PASS | PASS |
| **INV-14b** | **increase on a line that already has an indent adds only the delta** | **FAIL (D2)** | PASS |
| INV-15 | increase beyond stock → takes what there is, indents the rest | PASS | PASS |
| INV-16 | cancelling an indent line leaves stock alone | PASS | PASS |
| **INV-17** | **deleting a mixed line releases stock AND cancels the indent** | **FAIL (D3)** | PASS |
| INV-18–21b | add / replace SKU, atomic replacement | PASS | PASS |

Plus `tests/booking-allocation.test.js` — both tables from §8 and §9 reproduced literally, and an
exhaustive sweep asserting `confirmed + indent === target`, no negative figure,
`reserved ≤ available`, `released ≤ held`, and never both a reserve and a release in one change.

## 10. Verification — §6 Picklist

| ID | Case | Baseline | Final |
|---|---|---|---|
| **INV-22** | refused before a PO exists | **FAIL (D5)** | PASS |
| **INV-23** | after the PO, booked lines only — indent excluded | **FAIL (D5)** | PASS |
| **INV-33** | a cancelled booking refuses a picklist | **FAIL (D5)** | PASS |
| **INV-48** | drawn from live state; an amended booking cannot be picked stale | **FAIL (D5)** | PASS |
| INV-34–37 | expired bookings, dispatched lines, ordering | PASS | PASS |

## 11. Verification — §11 Post-PO amendment

| ID | Case | Baseline | Final |
|---|---|---|---|
| **INV-24** | increase after the PO keeps inventory and picklist in step | **FAIL (D4)** | PASS |
| **INV-25** | decrease after the PO returns the difference | **FAIL (D4)** | PASS |
| **INV-26** | delete after the PO releases its units and drops the line | **FAIL (D4)** | PASS |
| **INV-27** | add a line after the PO; it reaches the picklist | **FAIL (D4)** | PASS |
| INV-38 / 47 | status changes and repeated dispatch move no stock | PASS | PASS |
| INV-39 | a delivered quantity cannot be amended | PASS | PASS |
| INV-40 | a dispatched booking **may** be amended, and stock follows | n/a (rule changed) | PASS |
| INV-40b | a booking containing a Delivered line is refused in full (409) | n/a (new) | PASS |

## 12. Verification — §5 Seven-day expiry

| ID | Case | Baseline | Final |
|---|---|---|---|
| INV-28 / 28b | the job releases stock exactly once; re-running is idempotent | PASS | PASS |
| INV-29 | exactly one RELEASE movement per expired line | PASS | PASS |
| INV-30 | a booking inside the window is untouched | PASS | PASS |
| INV-31 | a PO raised before the deadline survives the job | PASS | PASS |
| INV-32 | an expired booking refuses a PO on the sales route | PASS | PASS |
| **INV-32b** | **…and on the orders route too, before the job runs** | **FAIL (D6)** | PASS |

## 13. Verification — §14 Integrity and concurrency

| ID | Case | Result |
|---|---|---|
| INV-43 | concurrent amendments on one line never oversell | PASS |
| **INV-44a** | a PO consumes the brand that was booked | FAIL with fix disabled → PASS |
| **INV-44b** | the expiry releases the brand that was booked | FAIL with fix disabled → PASS |
| INV-44 | every workflow leaves `available + booked === total`, nothing negative | PASS |
| INV-45 / 46 | a failed amendment leaves no partial state | PASS |

## 14. Verification — §12 Frontend synchronisation

| ID | Case | Result |
|---|---|---|
| INV-41 | the desk's `totals` match the line's stored `pendingQty` and the live indent | PASS |

The Picklist button now asks the server before opening and surfaces the server's refusal, so the
drawer cannot show a picklist the API would decline.

## 15. Verification — §15 Activity Log

Audit events and stock movements are **separate record types**, distinguished by `label`
(`BOOKING` / `STOCK_IN` / `STOCK_OUT` / `ADJUSTMENT` / `AUDIT_EVENT` …) in
`modules/inventory/activity.service.js`.

Confirmed covered by `AUDIT_ACTIONS`: selection-list add/change/remove, booking confirmed,
**booking quantity amended** (labelled stage-neutral, deliberately — a post-PO credit must not read
as a harmless pre-PO tweak), booking cancelled, **booking auto-cancelled (7-day PO deadline)**,
stock consumed for PO, PO raised, indent allocated / assigned / reassigned / returned / cancelled /
scheduled / auto-booked, MSIL conversion and cancellation, oversold exceptions.

Verified behaviourally by **INV-42** and **INV-42b**: cancelling an indent produces an audit event
and **no** stock movement — an indent was never holding anything.

**Gap reported, not fixed:** there is no `PICKLIST_GENERATED` event. This is a consequence of the
design choice in §5.3 — the picklist endpoint is a read, writes nothing, and generates nothing, so
there is no state change to record. If the business wants picklist *views* audited, that is a new
requirement and needs its own audit action.

---

## 16. Requirements-to-implementation coverage

| § | Requirement | Where implemented | Tests |
|---|---|---|---|
| 2 | Selection list has zero inventory impact | unchanged (already correct) | INV-01…05b |
| 3 | Confirm allocates `min(requested, available)`, remainder indents | unchanged (already correct) | INV-06…10 |
| 4 | Investigate the 18/19 report | §4 above | INV-06…10 |
| 5 | Seven-day expiry: idempotent, read-only after, race-safe | `order.controller.js`, `bookingLock.js` | INV-28…32b |
| 6 | Picklist only after a PO, synchronised, excludes indent | `picklist.service.js` (new) | INV-22, 23, 33, 34–37, 48 |
| 7 | Centralised modification mechanism for Admin/Sales | `bookingAllocation.js` + `runUpdateItems` | INV-12…21b |
| 8 | Reductions cancel the indent first | `allocateLineChange` (negative delta) | INV-12c, 13, allocation suite |
| 9 | Increases allocate stock against the increase | `allocateLineChange` (positive delta) | INV-14b, 15, allocation suite |
| 10 | Add / delete / replace SKU, atomic replacement | `runUpdateItems` | INV-18…21b |
| 11 | Modification allowed before **and after** the PO | one rule, primitive chosen by `stockState` | INV-24…27, 40, 40b |
| 12 | Frontend synchronised, backend authoritative | `SalesBookingDrawer.jsx`, `services/sales.js` | INV-41 + FE suites |
| 13 | Complete lifecycle | §6 above | whole suite |
| 14 | Invariants and concurrency | atomic primitives, unchanged | INV-43…46 |
| 15 | Activity Log distinguishes audit from movement | unchanged + verified | INV-42, 42b |

---

## 17. API verification matrix

All rows were exercised against the **real routes, middleware, controllers and services**, on a
disposable `mongodb-memory-server` replica set bound to `127.0.0.1`. No row touched any existing
database.

| API Endpoint | Method | Purpose | Test Environment | Expected Result | Actual Result | Status |
|---|---|---|---|---|---|---|
| `/api/v1/reservations` | POST | Add a selection-list line | Isolated in-memory replica set | 201; no stock counter changes | As expected | PASS |
| `/api/v1/reservations/:id` | PUT | Change a selection-list quantity | Isolated in-memory replica set | 200; no stock counter changes | As expected | PASS |
| `/api/v1/reservations/:id` | DELETE | Remove a selection-list line | Isolated in-memory replica set | 200; no stock counter changes | As expected | PASS |
| `/api/v1/reservations/confirm` | POST | Confirm the list; split stock vs indent | Isolated in-memory replica set | `confirmed = min(requested, available)`, remainder indents | As expected, incl. 20/18, 20/19, 20/25 | PASS |
| `/api/v1/reservations/direct-booking` | POST | Book without the list | Isolated in-memory replica set | Same split; concurrent calls never oversell | As expected | PASS |
| `/api/v1/sales/bookings/:orderId` | GET | Desk detail; totals and bifurcation | Isolated in-memory replica set | `totals` agree with stored `pendingQty` and the live indent | As expected | PASS |
| `/api/v1/sales/bookings/:orderId/items` | PUT | Amend lines (add/change/remove/replace) | Isolated in-memory replica set | One allocation rule pre- and post-PO | Baseline: 7 failures (D1–D4). Fixed; all pass | PASS |
| `/api/v1/sales/bookings/:orderId/po` | POST | Raise the PO (sales route) | Isolated in-memory replica set | Consumes stock; refuses an expired booking | As expected | PASS |
| `/api/v1/orders/:orderId/po` | PUT | Raise the PO (orders route) | Isolated in-memory replica set | Must refuse an expired booking | Baseline: **accepted it** (D6). Fixed; now 409 `{expired:true}` | PASS |
| `/api/v1/sales/bookings/:orderId/picklist` | GET | Picklist, or the reason there is none | Isolated in-memory replica set | 409 pre-PO / cancelled / expired; live state otherwise; indent excluded | Endpoint did not exist (D5); added and verified | PASS |
| `/api/v1/sales/bookings/:orderId/indents/:reservationId` | DELETE | Cancel one pending-indent line | Isolated in-memory replica set | Indent closed; **no** stock movement; audit event written | As expected | PASS |
| `/api/v1/orders/booking/:orderId/status` | PUT | Advance Ready / Dispatched / Delivered | Isolated in-memory replica set | No further stock movement at any step | As expected | PASS |
| `/api/v1/sales/bookings` | GET | Sales Desk list | Isolated in-memory replica set (existing suites) | Lists bookings in scope | Not exercised by the new suite; covered by existing Sales Desk suites | PARTIALLY VERIFIED |
| `/api/v1/sales/bookings/:orderId/history` | GET | Booking timeline | Isolated in-memory replica set (existing suites) | Read-only timeline | Not exercised by the new suite; covered by the existing history suite | PARTIALLY VERIFIED |
| `/api/orders` | POST | **Legacy** booking route | — | Would be expected to indent a shortfall | Read, not exercised. Does its own guarded `$inc`, hard-refuses a shortfall instead of indenting, applies no MOQ. Atomic, and dual-writes to the ledger. | STATICALLY VERIFIED |
| `runPoSettlement()` (expiry job, not an endpoint) | — | Seven-day release and auto-cancel | Isolated in-memory replica set | Idempotent; exactly one RELEASE per line; brand-correct | As expected | PASS |

---

## 18. Test results — baseline versus final

### 18.1 The new suite against the **original, unmodified** code

Measured by snapshotting the fixed files, restoring pre-fix behaviour, running the new suite, then
restoring the fixes.

```
tests 58 · pass 46 · fail 12
```

Failures: INV-12c, INV-14b, INV-17, INV-22, INV-23, INV-24, INV-25, INV-26, INV-27, INV-32b,
INV-33, INV-48 — every one traceable to a defect identified by reading the code first.

**Read 58 and 76 as two separate measurements, not as one subtraction.** The baseline was taken
against the suite as it stood at that moment; INV-40b was added afterwards and INV-40, INV-44a and
INV-44b were rewritten afterwards (INV-40 because the product owner changed the dispatch rule,
INV-44a/b because the first versions passed on the broken code and therefore proved nothing — see
§18.3). The brand defect was re-measured in isolation instead.

### 18.2 The new suite with the fixes in place

```
tests 76 · pass 76 · fail 0
```

(`inventory-booking-system.test.js` + `booking-allocation.test.js`.)

### 18.3 Brand fix, isolated

| Run | Result |
|---|---|
| INV-44a/44b, `findProductBySku` brand branch **enabled** | tests 2 · pass 2 · fail 0 |
| INV-44a/44b, brand branch **disabled** (`if (false)`) | tests 2 · pass 0 · **fail 2** |

### 18.4 Full backend suite, all changes in place

First full run — 80 files, 316 suites, 39 minutes:

```
tests 1455 · pass 1451 · fail 4
```

The four failures were real conflicts, not flakes, and all four are accounted for. **None was a
defect in the new code**; two were tests encoding behaviour this brief explicitly changes, and they
were updated under §19 with the reasons recorded below and in the files themselves.

| Failing test | Cause | Resolution |
|---|---|---|
| `dispatch-date-po-routes` › *dates every open line three days after the booking* | Fixture dated the booking **a fortnight ago**. That was harmless while `updateOrderPO` ignored the PO deadline — which was defect **D6**. Now the route correctly refuses an overdue booking. | Fixture moved to **two days ago**: inside the seven-day window, still far enough from today to tell "booking + 3" from "PO day + 3", which is what the fixture's own comment says it exists to do. |
| `dispatch-date-po-routes` › *a date the desk picked by hand is left alone* | Same fixture. | Same. |
| `dispatch-date-po-routes` › *has no empty Qty Dispatch or Dispatch Date cell on any live line* | Same fixture. | Same. |
| `post-po-amendment-concurrency` › *two bookings compete for the last units: the SKU is never oversold* | Asserted the loser is **refused** (`/Not enough stock/`). That hard refusal **is** defect D4. Under the corrected rule both amendments succeed: one takes the last 10, the other indents 10. | Expectation updated **and strengthened** — see §19. |

After the fixes, those three files run clean:

```
tests 21 · pass 21 · fail 0
```

**Confirming full run — the whole backend suite, green:**

```
tests 1455 · suites 316 · pass 1455 · fail 0 · cancelled 0 · skipped 0
```

`po-delivery-schedule-flow` › *a date in the past is refused before anything is written* also appeared
once in the full-run log (an email counter reading 1 where it expected 0) but **passes when the file
is run on its own or with its neighbours**. It is cross-file state leakage in the existing suite, not
a regression — flagged in §21.5, not fixed, since it is outside this brief.

### 18.5 Frontend

| Run | Result |
|---|---|
| Full suite, 68 files (changes in place) | 650 tests · 625 pass · **25 fail** |
| The 7 failing files re-run alone, **changes reverted** | 71 tests · 68 pass · 3 fail |
| The same files re-run alone, **changes in place** | 71 tests · **71 pass · 0 fail** |

**Reading:** the 25 failures in the full run are artefacts of a 1,856-second sequential run on this
machine — every one is a 5–9 s timeout, and they occur in suites that import nothing this work
touched (`UpcomingStock`, `msilCodeEdit`, `bulkBookingOnBehalf`, `SkuActivityLog`). Re-run in small
batches, all 71 tests pass with the changes in place, including the three that failed on
*unmodified* code. This matches the project's known frontend flakiness under long runs.
**No frontend regression is attributable to these changes.**

### 18.6 Lint, build and type checking

| Check | Command | Result |
|---|---|---|
| Frontend lint | `npm run lint` (oxlint) | **exit 0**; pre-existing warnings only, none in changed files |
| Frontend production build | `npm run build` (vite build) | **exit 0** — built in 16.28 s |
| Backend lint | — | **Not applicable** — no linter configured (no eslint / oxlint / biome config) |
| Type checking, both packages | — | **Not applicable** — plain JavaScript; no `tsc`, no `tsconfig.json`. The frontend has a `jsconfig.json` for editor resolution only. |
| Backend syntax check (stand-in) | `node --check` on all 12 changed/new files | all OK |

---

## 19. New and changed tests

### New

| File | Content |
|---|---|
| `backend/tests/inventory-booking-system.test.js` (1,192 lines) | INV-01 … INV-48 plus sub-cases — 61 scenarios against the real routes |
| `backend/tests/booking-allocation.test.js` (180 lines) | §8 and §9 tables reproduced literally, plus an exhaustive identity sweep |
| `backend/modules/sales/picklist.service.js` | Production code, but pure and directly unit-testable |

### Changed, with reasons (§19 — no test was weakened)

`backend/tests/post-po-amendment.test.js`:

1. The `AMENDABLE_STATUSES` deep-equal now includes `'Dispatched'` — **the product owner changed the
   rule** (§5.6).
2. *"a dispatched booking is closed to amendment"* → *"a dispatched booking may be amended, and its
   stock follows"*, **and a new case added**: *"a DELIVERED booking is still closed"*. The protection
   was moved, not removed; the replacement asserts the new boundary and the new case asserts the old
   boundary still holds where it should.
3. *"an increase beyond available stock is refused"* → *"…takes what there is and indents the rest"*
   (now expects 200, `confirmedQty: 20`, `pendingQty: 80`). The old assertion encoded D4 — the hard
   refusal that §11 of the brief explicitly calls a defect.

`backend/tests/post-po-amendment-concurrency.test.js` — *"two bookings compete for the last units"*:

The case asserted that when two post-PO amendments race for the last 10 units, one is **refused**
with `/Not enough stock/`. That hard refusal is defect **D4**: §11 requires one allocation rule
before and after the PO, and §9 requires an increase to take what stock there is and indent the
rest. A booking that cannot be filled is *short*, not invalid.

The safety property the case exists to protect is unchanged, and is now asserted in **stronger**
terms than before. The old version checked three things; the new one checks five:

| | Old | New |
|---|---|---|
| the invariant holds | ✓ | ✓ |
| the shelf ends empty | ✓ | ✓ |
| the two bookings together hold what left inventory (30) | ✓ | ✓ |
| exactly one line got the last units (`confirmedQty` is `[10, 20]`) | — | ✓ |
| the other **indented** its shortfall (`pendingQty` is `[0, 10]`) | — | ✓ |

`backend/tests/dispatch-date-po-routes.test.js` — the shared `CONFIRMED_AT` fixture moved from 14
days ago to 2 days ago. **No assertion was changed or removed.** The fixture's own comment explains
that it must not be dated today, so that "booking + 3" can be told apart from "PO day + 3"; two days
satisfies that and also keeps the booking inside the seven-day PO window, which the route now
enforces (D6). The deadline itself is covered by INV-32b, in the suite written for it.

`backend/tests/helpers/isolation.js` — **strengthened**, never weakened: see §20.2.

---

## 20. DATABASE SAFETY REPORT

### 20.1 What was and was not done

| Restriction (§1 of the brief) | Status |
|---|---|
| No testing against production or the live application | **Honoured.** Every test ran against `mongodb-memory-server` on `127.0.0.1`. |
| No test bookings in an existing database | **Honoured.** |
| No modification of existing bookings, SKUs, products or inventory | **Honoured.** |
| No real inventory increased, decreased, reserved or released | **Honoured.** |
| No actual PO numbers or picklists generated | **Honoured.** |
| No existing booking cancelled or expired | **Honoured.** |
| No actual Pending Indents created, modified or deleted | **Honoured.** |
| No Activity Log, audit record or stock movement modified | **Honoured.** |
| No migration script executed | **Honoured.** Nothing in `backend/scripts/` was run at any point. |
| No schema modification | **Honoured.** No model file was changed; all code is compatible with the existing structure. |
| No index created, removed or modified | **Honoured.** |
| No reconciliation, backfill, repair, cleanup or seed script run | **Honoured.** |
| No scheduled inventory or expiry job run against an existing database | **Honoured.** `runPoSettlement()` ran only inside the in-memory replica set. |
| No email, notification, webhook or external communication sent | **Honoured**, and now *enforced* — see 20.2. |
| No deployment | **Honoured.** Nothing was committed, pushed or deployed. |
| No production credentials or connection strings used for testing | **Honoured**, and enforced by the loopback fence. |
| No environment configuration modified | **Honoured.** `backend/.env` is unmodified — last written 2026-12-09, before this work began. |

### 20.2 The controls, inspected before anything was run

**Connection fence** — `backend/tests/helpers/isolation.js` wraps **both** `mongoose.connect` and
`mongoose.createConnection` at import and throws on any host that is not loopback (`127.0.0.1`,
`localhost`, `::1`, `0.0.0.0`). It is a *host check*, not a config flag, specifically because a flag
can be set wrongly and a production URI cannot satisfy a host check under any setting.

This matters because **`backend/.env` points `MONGODB_URI` at the production Atlas cluster**. That is
the single most dangerous fact about this repository, and it is why the fence was verified before a
single test was executed.

**Coverage audit of all 80 test files:**

- 71 import `tests/helpers/mongo.js` or `tests/helpers/isolation.js` → fenced.
- 9 import neither: `auth-hardening`, `booking-allocation`, `multiple-rule`, `new-sku-rules`,
  `permissions`, `portal-boundary`, `role-assignment`, `role-baseline`, `view-only-guards`. Each was
  checked individually — **none opens a connection**. Eight import no model and no mongoose at all;
  `role-assignment.test.js` imports the `User` *schema* for offline validation only.
- The only `mongoose.connect` calls in the whole tree are inside `tests/helpers/mongo.js` (on
  `getUri()` of the in-memory server) and the opt-in manual benchmark, which was not run.

**Mail fence — added by this work.** `utils/mailer.js` calls `dotenv.config()` at module scope and
`.env` carries real SMTP credentials, so a test that reached `sendEmail` without mocking the mailer
would have sent a genuine email. Because `dotenv` never overwrites an already-set variable,
`isolation.js` now sets `SMTP_HOST=smtp.example.com`, `SMTP_USER=''`, `SMTP_PASS=''` before anything
imports the mailer; `sendEmail` then takes its dev-simulator branch and prints instead of sending.
Every test command was additionally prefixed with `SMTP_HOST=smtp.example.com` as a second layer.

A mocked mailer in each test is a convention. A convention is not a control.

### 20.3 Commands actually executed

```bash
# backend — all from "Customer portal module/backend"
SMTP_HOST=smtp.example.com node --test --experimental-test-module-mocks --test-concurrency=1 \
  --test-reporter=spec tests/inventory-booking-system.test.js tests/booking-allocation.test.js
SMTP_HOST=smtp.example.com node --test --experimental-test-module-mocks --test-concurrency=1 \
  --test-reporter=spec --test-name-pattern="INV-44a|INV-44b" tests/inventory-booking-system.test.js
SMTP_HOST=smtp.example.com npm test
node --check <each changed file>

# frontend — all from "Customer portal module/frontend"
npm test -- --no-file-parallelism
npx vitest run --no-file-parallelism <7 named files>
npm run lint          # oxlint
npm run build         # vite build
```

No `npm run` target from `backend/package.json` other than `test` was invoked. In particular none of
`migrate`, `stock:reconcile`, `stock:backfill-plan`, `roles:baseline:apply`, `msil:sync`,
`moq:backfill:apply`, `dispatch:backfill:apply`, `report:send`, `history:send` or any `verify:*`
script was run.

### 20.4 Historical data

Per §16: **no claim is made that any existing production inventory has been reconciled or
corrected.** No production data was read, and none was written. The indent cleanup described in §5.2
is ordinary idempotent behaviour of the edit path, triggered only when a user next saves that
booking's lines — it is not a repair job and it runs against nothing on its own.

---

## 21. Remaining issues, limitations and deployment prerequisites

### 21.1 Deployment prerequisite — action required

`npm run roles:baseline:apply` has **not** been run in production. Sales may therefore not actually
hold `amend_booking_post_po` on the live system, in which case the post-PO amendment path will 403
for them regardless of the code. This is a deployment step, not a defect. **It was deliberately not
run here**, being a script against an existing database.

### 21.2 Dispatched amendment — RESOLVED in the final review (was a limitation)

**This section previously recorded a limitation. It no longer exists.** The earlier conclusion —
that protecting shipped units needed a new database field — was wrong, and the final review
(§22.2) establishes why: the information is already on the line, and the floor built from it is
now enforced and tested (INV-49, INV-50, INV-51).

### 21.3 Reported, deliberately not changed

`routes/api.routes.js` `POST /api/orders` is a legacy path that bypasses `deductStockAtomic` and the
`stockLedger` primitives, hard-refuses a shortfall rather than indenting it, and applies no MOQ. It
*is* atomic and it *does* dual-write to the ledger, so it is not unsafe — but it does not follow the
rules this brief specifies. Rewriting it is outside the brief's scope and risks breaking whatever
integrations still call it. **Recommend a separate, scoped decision.**

### 21.4 Unverifiable without database inspection

- Whether any **existing** booking carries an orphaned indent from D3.
- Whether any **existing** booking's stock/indent split was distorted by D1 or D2.
- Whether two brands actually share a `skuCode` in production, which is what determines whether D7
  has ever fired. The defect is confirmed in code and reproduced synthetically; its *historical
  impact* is unknown.

Each is answerable with a read-only query against production. I can write those queries for someone
with access to run; I will not run them.

### 21.5 Tooling gaps found

- **Neither package has a type checker.** Both are plain JavaScript; the frontend has only a
  `jsconfig.json`. §19's type-checking step is therefore *not applicable* rather than passed. All
  changed backend files pass `node --check`; the frontend passes `oxlint` and a production build.
- **The backend has no linter configured** at all.
- **The frontend test suite is unreliable under long sequential runs** on this machine (25 timeout
  failures in a 68-file run that vanish when the same files run in small batches). Worth a CI timeout
  increase or a sharded run; it currently makes a full green run hard to obtain.
- **One intermittent backend test.** `po-delivery-schedule-flow.test.js` ›
  *"a date in the past is refused before anything is written"* counted one sent email where it
  expected none, in the first full run only. It passed on its own, with its neighbours, and in the
  confirming full run — so it did not reproduce and its cause was not established. Most likely the
  shared `sent` array surviving across files under some ordering. Pre-existing and outside this
  brief, but worth a look: a counter that misreads once in 1,455 is the kind of thing that quietly
  erodes trust in a suite.

---

# 22. FINAL CLOSURE — 2026-12-14

Two review rounds after the main remediation. Static inspection plus isolated API tests on a
disposable in-memory replica set. No existing database was contacted, no script was executed, no
record was modified.

**Thirteen defects were found in total across the whole engagement. All thirteen are fixed.**
(D1–D12 in 22.1; D13 — cancelled standalone bookings counted as outstanding indent demand — in 22.13.)

---

## 22.1 Complete defect register

Twelve defects were found across the engagement. **All twelve are fixed.** Each was reproduced with
synthetic data, and each has at least one regression test that fails against the old implementation
and passes against the new.

---

### D1 — A quantity reduction could reserve MORE stock · Critical

**Root cause.** `runUpdateItems` recomputed the stock/indent split from scratch on every save —
`fulfilledQty = Math.min(qty, oldQty + available)` — without ever asking whether the request was an
increase or a decrease. Reducing a line of 10 confirmed + 30 indent to 20, with 5 units free, took
*five more units off the shelf*.

**Fix.** `allocateLineChange()` decides the split from the **direction** of the change: a negative
delta is absorbed by the indent first and only then by reserved stock.

**Files.** `backend/utils/bookingAllocation.js` (new) · `backend/modules/sales/sales.controller.js`

**Tests.** INV-12c, INV-13, plus the §8 table in `tests/booking-allocation.test.js`

---

### D2 — An increase double-counted an existing indent · Critical

**Root cause.** The same expression measured `oldQty + available` against the **new total** instead
of against the **increment**, silently re-deciding what already-indented units should have been.

**Fix.** A positive delta offers only the increase to the shelf; the remainder joins the indent.

**Files.** `backend/utils/bookingAllocation.js` · `backend/modules/sales/sales.controller.js`

**Tests.** INV-14b, INV-15, plus the §9 table in `tests/booking-allocation.test.js`

---

### D3 — Removing a line orphaned its pending indent · High

**Root cause.** The removal loop released the line's reserved units and deleted the `Order` row but
never closed its open `Reservation`. Nothing looked wrong in inventory — an indent holds no stock —
but `bookingBifurcation.js` reads the live reservation, so the booking kept reporting Pending Indent
units for a SKU no longer on it, and procurement reads that as real demand.

**Fix.** The removal loop calls `setIndentShortfall(…, 0, …)` unconditionally, so a booking already
carrying an orphan is cleaned up the next time its lines are saved.

**Files.** `backend/modules/sales/sales.controller.js`

**Tests.** INV-17

---

### D4 — Post-PO amendment refused what pre-PO amendment allowed · High

**Root cause.** A separate `isConsumed(row)` branch made a shortfall a hard 409 after the PO and
left the indent untouched — two different business rules for the same request, chosen by whether a
PO happened to exist.

**Fix.** One rule before and after the PO. `stockState` now selects only the *primitive*:
`adjustConsumedQty` when the units have left inventory, `adjustReservedQty` when they are merely
held.

**Files.** `backend/modules/sales/sales.controller.js`

**Tests.** INV-24, INV-25, INV-26, INV-27, and the rewritten case in
`tests/post-po-amendment.test.js`

---

### D5 — The picklist had no server-side guard at all · High

**Root cause.** There was no picklist endpoint. The frontend assembled one client-side and enabled
the button on `lines.length > 0` alone, so a picklist could be opened before any PO existed, on a
cancelled booking, or on an expired one — and a stale copy was indistinguishable from a live one.

**Fix.** A read-only endpoint that refuses with a reason (404 not found · 409 expired · 409
all-cancelled · 409 no PO yet) and otherwise projects **live** state, excluding the indent. It
writes nothing, so a picklist can never be served stale.

**Files.** `backend/modules/sales/picklist.service.js` (new) ·
`backend/modules/sales/sales.controller.js` · `backend/modules/sales/sales.routes.js` ·
`frontend/src/services/sales.js` · `frontend/src/components/drawer/SalesBookingDrawer.jsx`

**Tests.** INV-22, INV-23, INV-33, INV-34…37, INV-48

---

### D6 — `PUT /api/v1/orders/:orderId/po` never checked the seven-day deadline · High

**Root cause.** The sales route enforced the PO deadline; its orders-module twin — a second live
route to the same action — did not check it at all, so an overdue booking could still be given a PO
before the expiry job next ran.

**Fix.** The deadline is checked on entry **and** re-read inside the transaction, so a booking that
expires between the two cannot slip through.

**Files.** `backend/modules/orders/order.controller.js` · `backend/utils/bookingLock.js`

**Tests.** INV-32b

---

### D7 — Brand-blind SKU lookup · Critical

**Root cause.** `findProductBySku` returned the first product in **any** brand with a matching
`skuCode`. A SKU code is unique per brand (`{brand:1, skuCode:1}`), not globally, so where two
brands shared a code a PO raise or an expiry release settled against whichever brand
`allBrandModels()` reached first — debiting a brand that never made the sale and leaving the real
one holding a reservation for ever.

**Fix.** `findProductBySku(skuCode, session, brand)` prefers the named brand, falling back to the
old sweep only when no brand is supplied (which `Reservation` rows, carrying no brand, still need).

**Files.** `backend/utils/stockLedger.js` · `backend/utils/stockSettlement.js` ·
`backend/modules/sales/sales.controller.js`

**Tests.** INV-44a, INV-44b (built so the booked brand is *not* the one a blind sweep reaches
first), LEG-11, LEG-11b

---

### D8 — The legacy order API stranded reservations permanently · Critical

**Root cause.** `POST /api/orders` moved N units into `bookedQuantity` but wrote the `Order` row
with `confirmedQty` left at its default of **0**. Every settlement path reads `confirmedQty` —
`stockSettlement.js:147` is literally `const qty = row.confirmedQty || 0` — so cancelling or
expiring one of these bookings released **nothing**. Availability was understated for ever, and
because `available + booked === total` still held, no integrity check could see it.

**Fix.** The route now reserves through `reserveStock()` — the same central primitive every other
booking path uses, which performs the identical guarded `$inc` and posts the RESERVE movement
itself — and writes a row carrying `confirmedQty`, `bookedQty`, `pendingQty`, `stockState`,
`lineSeq` and `scheduledDate`, plus the `AuditLog` entry it never wrote. The external contract is
unchanged; see §22.2.

**Files.** `backend/routes/api.routes.js`

**Tests.** LEG-01, LEG-02, LEG-03, LEG-03b, **LEG-04** (the regression test: fails against the old
code with `{booked:12, available:38}` where `{booked:0, available:50}` is required), LEG-05, LEG-06

---

### D9 — Reducing a dispatched line credited shipped units back into stock · Critical

**Root cause.** `adjustConsumedQty` raises `availableForSale` **and** `totalAvailableQuantity`
together. For units still in the warehouse that is right; for units a courier collected it is
inventory invented out of nothing. Reducing a dispatched line of 20 to 5 returned 200 and put 15
shipped units back on the shelf.

**Fix.** A floor derived from fields the line already carries — no schema change. The line's own
`status` covers its base quantity (`confirmedQty − Σ allocations.quantity`); each allocation carries
the status of its own dispatch. Amendments below the floor are **refused, not clamped**, so the desk
is never told an amendment went through as typed when it did not. Removal of a line with shipped
units is refused on the same basis.

**Files.** `backend/utils/shippedQuantity.js` (new) · `backend/modules/sales/sales.controller.js` ·
`backend/utils/bookingLock.js`

**Tests.** INV-49, INV-50 (increases stay permitted), INV-51, plus 10 pure unit tests covering
line-shipped/allocation-not, allocation-shipped/line-not, cancelled allocations and malformed rows

---

### D10 — Cancelled bookings were not read-only · High

**Root cause.** `Order.updateMany({ orderId, status: { $ne: status } }, …)` matched **cancelled
lines too**, so a cancelled booking could be moved to "Ready for Dispatch" and returned 200. The
danger was the shape it left: a line reading as live work with `stockState: 'released'` and
`confirmedQty` still set — which an amendment turns into invented stock.

**Fix.** An all-cancelled booking is refused a stage change (409), and the write is now
`status: { $nin: [status, 'Cancelled'] }` so a line cancelled on its own is not swept back into the
lifecycle when its booking moves on.

**Files.** `backend/modules/orders/bookingStatus.service.js`

**Tests.** INV-52, INV-53, INV-56, INV-57 (the per-line status route), INV-55 (PO refused on both
routes)

---

### D11 — SKU replacement bypassed the shipped-quantity floor · Critical

**Root cause.** The SKU-swap branch called `giveBack(oldProduct, row, oldQty)` with **no check at
all**, so renaming a dispatched line's SKU released its shipped units — the same invention of stock
D9 prevents, through a door D9's fix did not cover. It is also incoherent on its own terms: product
A left the warehouse, so the line cannot retroactively have been for product B.

**Fix.** The floor is checked in the swap branch **before** `takeFor()`, so a refused swap has not
touched the replacement SKU's stock either.

**Files.** `backend/modules/sales/sales.controller.js`

**Tests.** INV-54 (verified to discriminate: 200 with the guard disabled, 409 with it)

---

### D12 — The legacy route leaked a Mongo session on validation refusals · Low

**Root cause.** Two early `return res.status(400)` paths sat inside the transaction block and so
skipped the `catch`, leaving the session open and the transaction never aborted. Nothing had been
written at that point, so no reservation could strand — but a leaked session is still a leak, and
the next reader should not have to prove it is harmless.

**Fix.** A `refuse()` helper that aborts the transaction and ends the session before replying.

**Files.** `backend/routes/api.routes.js`

**Tests.** LEG-08b (four refusal shapes; asserts no stock moved and no row was written)

---

### Defects found and *not* fixed

**None.** Every defect identified during the engagement has been remediated at code level.

> **Code level, not data level.** This register describes changes to application code. It makes no
> claim about records already in any database. See §22.10.

---

## 22.2 D8 — legacy order API remediation and compatibility assessment

### The defect

`POST /api/orders` moved N units from `availableForSale` into `bookedQuantity` and then wrote an
`Order` row carrying `requestedQty` with **`confirmedQty` left at its default of 0**.

Every settlement path reads `confirmedQty` — `utils/stockSettlement.js:147` is literally
`const qty = row.confirmedQty || 0`. So cancelling or expiring one of these bookings released
**nothing**. The units stayed in `bookedQuantity` for ever, availability was understated
permanently, and because `available + booked === total` continued to hold, no integrity check
could see it.

Reproduced by **LEG-04**, which fails against the old implementation:

```
LEG-04  cancelling a legacy booking returns every unit it held
        actual   {"total":50,"booked":12,"available":38}
        expected {"total":50,"booked":0,"available":50}
```

### The fix

Not a rewrite. The endpoint keeps its handler, its route, its auth and its contract; what changed
is that it now does the two things every other booking path does.

1. **Reserve through the central primitive.** The hand-rolled guarded `$inc` and the hand-rolled
   post-commit ledger posting are replaced by one call to `reserveStock()`
   (`utils/stockLedger.js`). That performs the identical guarded `$inc`
   (`availableForSale >= qty`, so concurrent callers still cannot oversell) **and** posts the
   `RESERVE` movement itself, inside the transaction, as every other path does. A second
   implementation of "reserve stock" is how the two drift apart; now there is one.
2. **Write a booking, not a note about one.** `confirmedQty`, `bookedQty` and `pendingQty` now
   carry what every other row carries, plus the three fields a booking needs to take part in the
   lifecycle: `lineSeq` (the picklist sorts by it), `stockState` (the expiry job and
   `settleBooking` claim on it) and `scheduledDate` (otherwise the Sales Desk shows an empty
   Dispatch Date cell). It also writes the `AuditLog` entry it never wrote, under the action
   `Reservation Confirmed`, which the Activity Log already renders as "Booking confirmed".

### Compatibility assessment

| Aspect | Before | After | Compatible? |
|---|---|---|---|
| Route and mount | `POST /api/orders` | unchanged | **Yes** |
| Authentication | `protect` | unchanged | **Yes** |
| Authorization | `authorize(CREATE_ORDER)` | unchanged | **Yes** |
| Request body | `{brand, skuCode, requestedQty, email?, poNumber?, remarks?, company?}` | unchanged | **Yes** |
| Success status | 201 | unchanged | **Yes** |
| Response envelope | `{success:true, data:<Order>}` | unchanged | **Yes** |
| `data.orderId` format | `SHR-<ms>-<4 digits>` | unchanged | **Yes** |
| `data.status` | `'Booked'` | unchanged | **Yes** |
| `data.requestedQty` | the requested amount | unchanged | **Yes** |
| Response fields | — | **gained** `confirmedQty`, `bookedQty`, `pendingQty`, `stockState`, `lineSeq`, `scheduledDate`, `category`, `msilCode`, `boxNo`, `vendorCode` | **Yes** — additive only; nothing removed or changed |
| Shortfall behaviour | 400 `Insufficient stock. Available: N` | unchanged | **Yes** |
| MOQ | not applied | unchanged | **Yes** |
| Brand access check | `canAccessBrand` on the customer | unchanged | **Yes** |

Pinned by **LEG-10** (every response field asserted by name and value) and **LEG-08** (the 400 and
its wording).

**Could it reuse the centralized booking service wholesale?** No, and it should not. Delegating to
`createDirectBooking` would change four visible things at once: a shortfall would become a partial
booking plus an indent instead of a 400, MOQ would start applying, the booking id would become
`BO-…`, and confirmation emails would start going out. Those are the legacy endpoint's *business*
rules, and the instruction was not to change them. Reusing the centralized **inventory** services —
which is where the integrity defect lived — achieves the fix with none of that.

### The one explicit behaviour change, and why it is not a conflict

With `confirmedQty` correct, a legacy booking **now participates in the seven-day PO expiry**:
after seven days without a PO it is cancelled and its stock is released (**LEG-05**).

Before the fix it was never expired *in substance* — the job did cancel it, but released zero
units, so the stock stayed booked for ever. There is no "old behaviour" worth preserving here: the
alternative to expiring correctly is leaking stock permanently. This is the behaviour the brief
explicitly confirms is wanted.

### Reachability — correcting an earlier statement in this report

An earlier draft of this review said `POST /api/v1/orders` also reaches the legacy handler. **That
was wrong.** `modules/orders/order.routes.js:32` declares a root POST through `router.route('/')`,
mounted at `/api/v1/orders` on `app.js:64` — ahead of the `/api/v1` catch-all — so `/api/v1/orders`
reaches the **modern** `createOrder`, which speaks `{ items: [...] }`. The earlier grep pattern
missed the `.route('/')` form.

Two consequences:

- The legacy contract lives at **`/api/orders` only**. Pinned by **LEG-10b**, so a future reshuffle
  of `app.js` cannot move it silently.
- The orphaned frontend pair (`ordersApi.create` → `store/orderStore.js`, which nothing imports)
  targets `/api/v1/orders` and therefore was never pointed at the legacy route at all. Removing
  that dead pair remains worth doing for tidiness; it is not a risk.

**External usage of `/api/orders` is still UNKNOWN** and not determinable from this codebase — but
it no longer matters for integrity, because the endpoint can no longer create a stranded
reservation whoever calls it.

---

## 22.3 Dispatched quantity protection (D9, D11)

### The information was already there

The earlier conclusion that protecting shipped units needed a schema change was **wrong**. Two
existing structures carry it:

1. **The line's own `status`** — `bookingStatus.service.js` moves a whole booking in one
   `updateMany`, so a line reading `Dispatched` or `Delivered` has had its base quantity sent.
2. **Each allocation's own `status`** — `models/Order.js` gives every entry in `allocations[]` its
   own `status`, `statusAt` and `statusBy`, because *"an allocation is picked and dispatched on its
   own"*. An allocation can ship while its line is still at `PO Received`, and the reverse.

Since `confirmedQty` **includes** the allocations, the base quantity is
`confirmedQty − Σ allocations.quantity`. `utils/shippedQuantity.js` is that derivation, pure and
with no I/O.

### Every door, not just the one

| Entry point | Protected by | Test |
|---|---|---|
| Reduce a quantity | the floor in the same-SKU branch | INV-49 |
| Increase a quantity | **deliberately unrestricted** — the floor is a floor | INV-50 |
| Delete a line | the floor in the removal loop | INV-51 |
| **Replace a line's SKU** | the floor in the swap branch — **D11, found in round 2** | INV-54 |
| Delivered quantities | `AMENDABLE_STATUSES` excludes `Delivered`, checked before the floor | INV-39, INV-40b |

**D11 was a genuine hole.** The swap branch called `giveBack(oldProduct, row, oldQty)` with no
check at all, so renaming a dispatched line's SKU released its shipped units. Verified to
discriminate: with the guard disabled INV-54 gets **200** and the swap goes through; with it, 409.

### No double-counting

The derivation counts the base quantity only when the **line** has shipped, and each allocation
only when **that allocation** has shipped. A cancelled allocation counts for nothing — its units
went back to stock, the opposite of having left. Covered by 10 pure unit tests including the two
mixed cases (line shipped / allocation not, and allocation shipped / line not) and malformed rows.

---

## 22.4 Cancelled booking protection (D10)

`Order.updateMany({ orderId, status: { $ne: status } }, …)` matched **cancelled lines too**, so a
cancelled booking could be moved to "Ready for Dispatch" and returned 200. The danger is the shape
it left behind: a line reading as live work with `stockState: 'released'` and `confirmedQty` still
set — which an amendment turns into invented stock.

Two guards: an all-cancelled booking is refused a stage change (409), and the write is now
`status: { $nin: [status, 'Cancelled'] }` so a line cancelled on its own is not swept back in.

Verified through **every** entry point, not the frontend button:

| Attempt | Route | Result | Test |
|---|---|---|---|
| Advance the booking | `PUT /orders/booking/:orderId/status` | 409 | INV-52 |
| Advance a single line | `PUT /orders/:id/status` (delegates to the same service) | refused | INV-57 |
| Keep a cancelled line out of a live booking's advance | same | stays `Cancelled` | INV-53 |
| Amend it | `PUT /sales/bookings/:orderId/items` | 409, no stock movement | INV-56 |
| Raise a PO — sales route | `POST /sales/bookings/:orderId/po` | refused | INV-55 |
| Raise a PO — orders route | `PUT /orders/:orderId/po` | refused | INV-55 |
| Draw a picklist | `GET /sales/bookings/:orderId/picklist` | 409 | INV-33 |

---

## 22.5 Inventory integrity checks (item 3)

### What exists

| Check | Where | Runs |
|---|---|---|
| `available + booked === total`, all three non-negative | `scripts/lib/stockValidator.js` — a MongoDB `$expr` validator | At the database, on every write |
| `bookedQuantity` vs the **commitment register** (`Σ confirmedQty` of live reserved lines), classified `BOOKED_CORRUPTED` | `scripts/lib/reconcileCore.js` | Only when somebody runs `npm run stock:reconcile` |
| Ledger vs legacy fields vs batches vs balances | same | same |

**The gap D8 exposed:** the only *continuously enforced* rule is the one-document identity, and it
is structurally incapable of seeing D8 — a stranded reservation satisfies it perfectly. The
cross-collection relationship that does catch it exists, in a script nothing calls automatically.

### What was added — non-mutating, by instruction

`backend/utils/stockIntegrity.js`: a pure function over plain documents. It **reports and decides
nothing**. No endpoint, no startup hook, no job, no correction — a wrong number is a question for
a person, and silently overwriting a stock figure to make an assertion pass is how the very
discrepancies it looks for get buried.

It checks four relationships:

| Finding | Meaning |
|---|---|
| `NEGATIVE_COUNTER` | a stock counter below zero |
| `IDENTITY_BROKEN` | `available + booked !== total` |
| `COMMITMENT_MISMATCH` | **`bookedQuantity !== Σ confirmedQty` of live reserved lines — the D8 check** |
| `ORPHANED_COMMITMENT` | booking lines claiming a SKU with no product record |

Wired into the isolated suite as a cross-check:

- **INV-63** — a full lifecycle (book ×3, amend, raise a PO, expire one) leaves **zero** findings.
- **INV-64** — a synthetic D8-shaped row: the identity check still passes (asserted explicitly, as
  that is the point) while the commitment check finds it.
- **INV-65** — cancelled and released lines claim nothing, and that is correctly *not* a mismatch.

**Recommendation, not implemented:** expose this as a read-only diagnostic on the existing
inventory health screen, or schedule `npm run stock:reconcile` as a reporting-only run. Both are
product decisions and neither belongs in this remediation.

---

## 22.6 Original business requirements — implementation and verification evidence

Every requirement from the original brief, with the code that implements it and the test that
proves it. **Nothing is marked verified without a named test.**

| # | Requirement | Implementation | Verification |
|---|---|---|---|
| §2 | Selection List operations have zero inventory impact | unchanged — already correct | INV-01, 02, 03, 04, 05b |
| §2 | Selection List expiry releases no stock | unchanged | INV-05 — runs the real `runReservationExpiryChecks`, asserts status `Expired`, stock untouched, zero ledger movements |
| §3 | Confirmation reserves `min(requested, available)`; remainder indents | unchanged — `deductStockAtomic` | INV-06, 06b, 07, 08, 09, 10 |
| §4 | Sufficient inventory does not wrongly move to Pending Indent | investigated; confirmation was already correct — the three real causes were D1/D2, D3 and D7 | INV-06…08 pass on the **original** code; the causes are covered by INV-12c, INV-17, INV-44a/b |
| §5 | Seven-day PO expiry cancels bookings | `poExpiryJob.js`, `bookingLock.js` | INV-28, INV-30, INV-31 |
| §5 | Expiry releases outstanding reservations exactly once | idempotent settlement via `stockState` | INV-28b, INV-29, LEG-05, LEG-06 |
| §5 | Expiry is race-safe against a PO raise | in-transaction re-read + precheck | INV-31, INV-32, INV-32b |
| §6 | Picklist refused until a PO exists | `picklist.service.js` | INV-22 |
| §6 | Picklist reflects updated booking quantities | read-only projection of live state | INV-48, INV-23 |
| §6 | Picklist excludes the indent, cancelled and dispatched lines | `buildPicklist` | INV-23, INV-34…37 |
| §7 | One centralized modification mechanism for Admin/Sales | `bookingAllocation.js` + `runUpdateItems` | INV-12…21b |
| §8 | Reductions cancel the Pending Indent first | negative-delta path | INV-12c, INV-13, §8 unit table |
| §9 | Increases reserve only the additional quantity | positive-delta path | INV-14b, INV-15, §9 unit table |
| §10 | SKU addition, deletion and replacement adjust inventory correctly | `runUpdateItems`, atomic replacement | INV-18, 19, 20, 21, 21b |
| §11 | Pre-PO and post-PO modifications use the same allocation rule | one call site; `stockState` picks the primitive only | INV-24, 25, 26, 27 |
| §11 | Delivered quantities remain protected | `AMENDABLE_STATUSES` excludes `Delivered` | INV-39, INV-40b |
| §11 | Dispatched bookings amendable (product decision) but shipped units protected | `shippedQuantity.js` floor | INV-49, INV-50, INV-51, **INV-54** |
| §12 | Sales Desk stays synchronized; backend authoritative | `SalesBookingDrawer` asks the server before opening a picklist | INV-41, plus the frontend suite |
| §13 | The complete lifecycle behaves as one system | §22 as a whole | the full INV + LEG suites |
| §14 | `available + booked === total`, no negative counters | atomic primitives | INV-44, INV-63 |
| §14 | Concurrent operations cannot oversell or duplicate reservations | guarded `$inc` everywhere, including the legacy route | INV-11, 11b, INV-43, LEG-07, LEG-09, `post-po-amendment-concurrency.test.js` |
| §15 | Activity Log distinguishes audit events from stock movements | `activity.service.js` labels; legacy route now writes its audit row | INV-42, INV-42b, LEG-03, LEG-03b |
| §16 | Cancelled bookings are completely read-only | guards in `bookingStatus.service.js` + `AMENDABLE_STATUSES` | INV-33, 52, 53, 55, 56, 57 |
| — | Every accessible booking API keeps inventory consistent | legacy route routed through `reserveStock` | LEG-01…LEG-12 |

**Not implemented, by instruction and by decision:**

- The legacy endpoint's **shortfall-refusal** and **absence of MOQ** are legacy *business* rules,
  not integrity rules. They were deliberately left unchanged and are pinned by LEG-08 so a future
  change cannot alter them by accident.
- There is **no `PICKLIST_GENERATED` audit event**. The picklist endpoint is a read that writes
  nothing and generates nothing, so there is no state change to record. Auditing picklist *views*
  would be a new requirement.

---

## 22.7 Sales post-PO permission — DEPLOYMENT PREREQUISITE, NOT APPLIED

### The wiring is complete and correct

| Question | Answer | Evidence |
|---|---|---|
| Registered? | Yes | `config/permissions.js:105` |
| A matrix cell of its own? | Yes | `config/moduleRegistry.js` → `sales.post_po_amendment`, `{ edit: ['amend_booking_post_po'] }` |
| Admin holds it? | Yes, via `Admin: ['*']` | `config/permissions.js:551` |
| In the Sales baseline? | Yes | `config/permissions.js:698` |
| Backend enforces it? | Yes, two layers | route `authorize(EDIT_BOOKING_PRE_PO)`, then `assertBookingEditable(…, {itemsOnly:true})` → `canAmendLockedItems` |
| Frontend mirrors it? | Yes | `frontend/src/utils/permissions.js` → `canAmendBookingItems` |

### Verified by synthetic authorization tests

Built with `accessMode: 'user'`, which makes an account's own ticks the whole answer
(`utils/roleResolver.js`) — so a Sales user without the key exists without inventing a `Role` row
that would change every other Sales user in the suite.

| Case | Expected | Result | Test |
|---|---|---|---|
| Admin amends a booking whose PO is out | allowed | 200, quantity changed | INV-58 |
| Sales **with** `amend_booking_post_po` | allowed | 200, quantity changed | INV-59 |
| Sales **without** it | refused | **423 Locked**, line unchanged, **no stock moved** | INV-60 |
| Same user, **before** the PO | allowed | 200 — the key is about the lock, nothing else | INV-61 |
| Does the key grant the wider override? | **no** | a second PO is refused; the PO number is not overwritten | INV-62 |

### The deployment action

`utils/roleResolver.js:380` is explicit: *"The row exists, so the row decides. Nothing from the
baseline is mixed in."* The compiled-in baseline applies **only to a role with no row**, so a Sales
row written before this key joined the baseline simply lacks it, and redeploying code will never
add it.

**Required, by hand, once:** tick **Sales → Post-PO Amendment → Edit** in Roles & Permissions, then
restart the server (or save any role) so `roleResolver` reloads its in-memory mirror.

This is the narrowest possible change — the permission has a sub-module of its own precisely so it
can be granted without touching the Booking Desk row, and the save path merges per portal rather
than replacing.

**Not applied. `roles:baseline:apply` was not executed, in any mode, including its dry run** — the
dry run still opens a connection to the configured database, which is the production cluster.

---

## 22.8 Final test results

### Backend

```
Command:  node --test --experimental-test-module-mocks --test-concurrency=1 "tests/**/*.test.js"
Run date: 2026-12-14

test files   83
suites      326
tests      1524
pass       1524
fail          0
cancelled     0
skipped       0
todo          0
duration  1,362,812 ms  (22 min 43 s)
EXIT=0

Execution COMPLETE and UNTRUNCATED: the captured output is 349,113 bytes and ends with the
runner's own summary block, the failing-test detail and the exit line. No suite was filtered,
no file excluded, no test skipped or marked todo (skipped 0, todo 0, cancelled 0).
```

#### The two failures in the preceding run — investigated, not suppressed

The run before this one ended `EXIT=1` with two failures. Both were investigated to root cause.
Neither assertion was weakened and no test was skipped.

**1. `tests/dispatch-date-po-routes.test.js` › "a date the desk picked by hand is left alone" —
caused by this engagement, fixed.**

The fixture's hand-picked dispatch date was the literal `Date.UTC(2026, 11, 15)`. When D6 (the
seven-day PO deadline) was added, this file's `CONFIRMED_AT` had to move from `now − 14 days` to
`now − 2 days`, because a fortnight-old booking now trips the deadline guard. On 2026-12-14 that
makes the *derived* date `defaultDispatchDate(now − 2 days)` = 2026-12-12 + 3 = **2026-12-15** —
the same day as the literal. The test's final assertion is that the derived date must *differ*
from the hand-picked one, so it failed on that one calendar day.

The fix removes the coupling rather than the assertion: `picked` is now derived as
`defaultDispatchDate(CONFIRMED_AT) + 10 days`, and both assertions compare against `ymd(picked)`
instead of a literal. The test is now correct on every day of the year, and asserts exactly what
it asserted before. `tests 7 · pass 7 · fail 0`.

**2. `tests/indent-line-edit-e2e.test.js:549` › "withdrawing the last line of a standalone booking
takes the booking off the desk" — PRE-EXISTING, not caused by this engagement. **Resolved in a
later round; see 22.13.**

Established by reverting source files to `HEAD` and re-running the file in isolation each time:

| Working tree | Result |
|---|---|
| As delivered (this engagement's changes + the tree's other uncommitted work) | `39 tests · 38 pass · 1 fail` |
| **This engagement's 10 changed source files reverted to `HEAD`**, everything else as-is | `39 tests · 38 pass · 1 fail` — **identical failure** |
| Also `standaloneBookings.js`, `booking.shape.js`, `reservation.controller.js` reverted | `39 tests · 39 pass · 0 fail` |
| Only `standaloneBookings.js` restored from the working tree | `39 tests · 38 pass · 1 fail` — **cause pinned** |

The cause is the uncommitted change to `modules/sales/standaloneBookings.js`, which belongs to a
**separate, unrelated piece of in-flight work** (cancelled-booking visibility on the Sales Desk).
That change deliberately keeps a fully-cancelled standalone booking on the desk, badged
`Cancelled`, instead of letting it 404 — `standaloneReservationsByBooking` now also reads
`['Cancelled', 'Expired']` reservations when nothing on the booking is still open. The test at
line 549 asserts the *old* behaviour (404), and its own comment documents the old behaviour as
intentional. It is a stale assertion belonging to that other work.

It was left failing at that point, because editing a test to match a behaviour change this
engagement had not made and had no mandate over would have concealed the conflict rather than
settled it.

**It was subsequently settled, on instruction, in a round of its own.** The business requirements
for a cancelled booking were stated explicitly, the implementation was assessed against them, one
real defect was found and fixed, and the obsolete assertion was replaced by a test that proves the
cancelled booking is visible, cancelled, inert and excluded from active demand. The figures above
are from the run **after** that work. See **22.13**.

This run executed against the working tree **with all twelve fixes in place** — every file listed
in the 22.1 register was present and unmodified during the run, and the 114 tests new in this
engagement (73 + 16 + 25) are inside the 1,524 above. Nothing was stubbed, reverted or excluded
for the run.

New in this engagement:

| Suite | Tests |
|---|---|
| `tests/inventory-booking-system.test.js` — INV-01 … INV-65 | 73 |
| `tests/legacy-order-api.test.js` — LEG-01 … LEG-12 | 16 |
| `tests/booking-allocation.test.js` — allocation + shipped-floor unit tests | 25 |

Regression tests proven to **fail against the old implementation**: D1 (INV-12c), D2 (INV-14b),
D3 (INV-17), D4 (INV-24…27), D5 (INV-22, 23, 33, 48), D6 (INV-32b), D7 (INV-44a/b), **D8 (LEG-01,
LEG-04, LEG-05)**, D9 (INV-49), D10 (INV-52), **D11 (INV-54)**.

### Frontend — complete coverage, batched

The full suite is unreliable in one sequential run on this machine, so it was run in **nine batches
of eight files**. Coverage verified complete and non-duplicated: the batch lists, concatenated and
sorted, are byte-identical to the master list of all test files.

| Batch | Files | Tests | Result |
|---|---|---|---|
| b00 | 8 | 61 | all pass |
| b01 | 8 | 69 | all pass |
| b02 | 8 | 68 | all pass |
| b03 | 8 | 131 | all pass |
| b04 | 8 | 101 | all pass |
| b05 | 8 | 51 | all pass |
| b06 | 8 | 65 | all pass |
| b07 | 8 | 80 | all pass |
| b08 | 8 | 59 | all pass |
| **Total** | **72** | **685** | **685 passed · 0 failed** |

| Check | Result |
|---|---|
| `npm run lint` (oxlint) | exit 0, pre-existing warnings only |
| `npm run build` (vite build) | exit 0 — 16.28 s |
| Type checking | **Not applicable** — plain JavaScript, no type checker in either package |

### Classification of the 25 earlier frontend failures

Evidence used: (a) the single 68-file sequential run, 1,856 s, in which all 25 failed; (b) a 7-file
run with my frontend changes **reverted**; (c) the batched run above.

| Classification | Count | Evidence |
|---|---|---|
| **Environment / test-infrastructure (timeout under a long sequential run)** | **25** | Every failure was a 5–9 s timeout. All 25 pass in batches of 8. One file (`UpcomingStock`) additionally failed with `Failed to start forks worker … Timeout waiting for worker to respond`, which is a pool failure, not an assertion. |
| Pre-existing failure (deterministic) | 0 | The 3 that failed with my changes reverted also pass in batches — they were flaky, not broken. |
| Regression introduced by this work | 0 | 5 of the 7 files import nothing this work touched. The other 2 (`SalesDesk.test.jsx`, `salesDeskStandalone.test.jsx`) replace both changed modules wholesale — `vi.mock("../../services/sales")` and `vi.mock(".../SalesBookingDrawer")` — so the changed code cannot execute in them. Both pass. |
| Test conflicting with updated business requirements | 0 | — |
| Unverified | 0 | Every one of the 25 was re-run and observed to pass. |

**No assertion was weakened, no test was skipped, and no failure was suppressed** to reach this
result. The only change in method was batch size.

**One caveat the reader should have:** the working tree contains unrelated uncommitted work
(indent history, Sales Desk, toolbars, badges, stores). "Pre-existing" above therefore means *fails
without this engagement's changes*, not *fails on a clean checkout of `main`*.

---

## 22.9 API verification matrix — final

| API Endpoint | Method | Purpose | Test Environment | Expected Result | Actual Result | Status |
|---|---|---|---|---|---|---|
| `/api/v1/reservations` | POST | Add a selection-list line | Isolated in-memory replica set | 201; no stock counter changes | As expected | PASS |
| `/api/v1/reservations/:id` | PUT | Change a selection-list quantity | Isolated | 200; no stock change | As expected | PASS |
| `/api/v1/reservations/:id` | DELETE | Remove a selection-list line | Isolated | 200; no stock change | As expected | PASS |
| `/api/v1/reservations/confirm` | POST | Confirm; split stock vs indent | Isolated | `min(requested, available)`, remainder indents | As expected, incl. 20/18, 20/19, 20/25 | PASS |
| `/api/v1/reservations/direct-booking` | POST | Book without the list | Isolated | Same split; concurrency-safe | As expected | PASS |
| `/api/v1/sales/bookings/:orderId` | GET | Desk detail and totals | Isolated | Totals agree with live indent | As expected | PASS |
| `/api/v1/sales/bookings/:orderId/items` | PUT | Amend lines | Isolated | One allocation rule; shipped floor; cancelled refused | D1–D4, D9, D11 found and fixed | PASS |
| `/api/v1/sales/bookings/:orderId/po` | POST | Raise the PO (sales route) | Isolated | Consumes stock; refuses expired and cancelled | As expected | PASS |
| `/api/v1/orders/:orderId/po` | PUT | Raise the PO (orders route) | Isolated | Must refuse expired and cancelled | D6 found and fixed | PASS |
| `/api/v1/sales/bookings/:orderId/picklist` | GET | Picklist, or the reason there is none | Isolated | 409 pre-PO / cancelled / expired; live state | D5 — endpoint did not exist; added | PASS |
| `/api/v1/sales/bookings/:orderId/indents/:reservationId` | DELETE | Cancel one indent line | Isolated | Indent closed; no stock movement; audit written | As expected | PASS |
| `/api/v1/orders/booking/:orderId/status` | PUT | Advance a booking's stage | Isolated | No stock movement; cancelled refused | D10 found and fixed | PASS |
| `/api/v1/orders/:id/status` | PUT | Advance via a line id | Isolated | Same guard as the booking route | As expected | PASS |
| `/api/v1/orders/:orderId/cancel` | POST | Cancel a booking | Isolated | Releases exactly what was held | As expected, incl. legacy bookings | PASS |
| **`/api/orders`** | **POST** | **Legacy single-SKU booking** | **Isolated** | **Reserves through the central primitive; row settles; contract unchanged** | **D8, D12 found and fixed; 16 regression tests** | **PASS** |
| `/api/v1/orders` | POST | Modern multi-item booking (NOT the legacy handler) | Isolated | Requires `items[]` | Confirmed distinct from `/api/orders` | PASS |
| `/api/v1/sales/bookings` | GET | Sales Desk list | Isolated (existing suites) | Lists bookings in scope | Not exercised by the new suites | PARTIALLY VERIFIED |
| `/api/v1/sales/bookings/:orderId/history` | GET | Booking timeline | Isolated (existing suites) | Read-only timeline | Not exercised by the new suites | PARTIALLY VERIFIED |
| `runPoSettlement()` (job, not an endpoint) | — | Seven-day release and auto-cancel | Isolated | Idempotent; one RELEASE per line; brand-correct | As expected, incl. legacy bookings | PASS |

---

## 22.10 Database safety evidence

| Restriction | Status |
|---|---|
| No live testing | **Honoured.** Every test ran on `mongodb-memory-server` bound to `127.0.0.1`. |
| No connection to any existing application or production database | **Honoured**, and enforced: `tests/helpers/isolation.js` wraps both `mongoose.connect` and `mongoose.createConnection` and throws on any non-loopback host. A host check, not a flag — a production URI cannot satisfy it under any setting. |
| No existing record modified | **Honoured.** |
| No schema change or migration | **Honoured.** No model file was touched. Every fix is compatible with the existing structure — that was the constraint D9 and D8 were solved within. |
| No repair, reconciliation, backfill, seed or cleanup script executed | **Honoured.** Nothing in `backend/scripts/` was run. |
| `roles:baseline:apply` not run, including its dry run | **Honoured.** Read only. The dry run was deliberately avoided because it still opens a connection to the configured database. |
| No user permission modified | **Honoured.** Test-only users were created inside the in-memory database. |
| No `.env` modified | **Honoured.** `backend/.env` last written 2026-12-09, before this work. |
| No real booking, PO, picklist or inventory transaction created | **Honoured.** |
| No live scheduled job triggered | **Honoured.** `runPoSettlement()` ran only against the in-memory replica set. |
| Nothing committed, pushed or deployed | **Honoured.** |
| No outbound email | **Honoured**, doubly: `isolation.js` forces `SMTP_HOST=smtp.example.com` before the mailer loads, and every test command set it again. |

Three temporary probe files were created, run against the in-memory replica set, and **deleted**;
their findings became LEG-04, INV-49…INV-53.

---

## 22.11 Remaining historical data limitations

Unchanged, and not resolvable without a read-only query against production, which was **not** run.
**No claim is made that any production inventory has been reconciled or corrected.** No production
data was read, and none was written.

| Question | How to answer it, read-only |
|---|---|
| How many units are stranded by **D8** today? | Sum `bookedQuantity` against the commitment register — `utils/stockIntegrity.js` does exactly this computation; point it at a read-only connection. |
| Does any existing booking carry an orphaned indent from **D3**? | Open `Reservation` rows whose `orderId` has no matching live `Order` line for that SKU. |
| Was any booking's split distorted by **D1/D2**? | Lines where `confirmedQty + openIndentQty !== bookedQty`. |
| Did **D7** ever fire? | Any `skuCode` present under more than one `brand`. |
| Did **D9/D11** ever credit shipped goods back? | `StockMovement` rows crediting a SKU whose booking line was `Dispatched` at the time. |

The code fixes stop all of these recurring. **None of them repairs existing data**, and the indent
cleanup in the edit path is ordinary idempotent behaviour of a user saving a booking — not a repair
job, and it runs against nothing on its own.

---

## 22.12 FINAL CLASSIFICATION

# CONDITIONALLY READY

**No reachable API can now create an incorrect or stranded inventory reservation.** That was the
stated bar for withholding READY, and it is cleared: D8 is fixed, and `POST /api/orders` — the one
endpoint that could do it — now reserves through the same primitive as every other path, writes a
settleable row, and has 16 regression tests including one that fails against the old code.

All twelve defects are fixed. Every backend test file this engagement created or modified passes.
The frontend suite is green across all 72 files with no weakened assertions. Every requirement in
the original brief has named test evidence.

The full backend suite now runs **clean end to end — 1,524 tests, zero failures, zero skipped,
exit 0**. The one test outstanding at the previous closure, `indent-line-edit-e2e.test.js:549`,
was resolved in 22.13: the defect behind it (**D13**) is fixed and the obsolete assertion has been
replaced by a test that proves a cancelled standalone booking is visible, cancelled, read-only and
absent from active demand.

**Thirteen defects have been found and fixed in total.** D13 was found in this last round and sits
in the cancelled-visibility area rather than the inventory remediation, but it is an inventory
figure — a cancelled booking was reporting its units as outstanding indent demand — so it is
counted with the rest.

**The single remaining condition is a deployment action, not a defect:**

> **Tick Sales → Post-PO Amendment → Edit in Roles & Permissions, then restart the server.**

Until that is done, `amend_booking_post_po` is absent from the stored Sales role row and every
post-PO amendment by a Sales user is refused **423** — correctly, by code that is working as
designed. Admin is unaffected, holding the permission through the wildcard.

Two further items are recommended but block nothing:

1. Remove the orphaned `ordersApi.create` / `store/orderStore.js` pair from the frontend — dead
   code pointing at the modern endpoint, kept alive only by never being deleted.
2. Decide whether to surface `utils/stockIntegrity.js` as a read-only diagnostic. The relationship
   it checks is the one the database validator cannot express, and D8 lived undetected in exactly
   that blind spot.

---

## 22.13 Cancelled standalone booking visibility — the last open conflict, resolved

Scope of this round: `indent-line-edit-e2e.test.js:549` and nothing else. No part of the inventory
remediation was reopened, and no already-verified behaviour was changed.

### 22.13.1 Why the test expected a 404

A standalone booking is a booking stock could not cover **at all**. `runConfirmBooking` writes an
`Order` row only when `confirmedQty > 0`, so such a booking has **no order rows whatsoever** — it
exists only as reservations under its `PI-` number, and `loadStandaloneBooking` composes the whole
booking object from them.

Until the working tree's cancelled-visibility change, `standaloneReservationsByBooking` read only
`['Pending', 'Partially Confirmed']` reservations. Withdraw the last open line and the query
returned nothing, so there was nothing to compose and the detail endpoint answered **404**. The
test asserted that, and its comment defended it: widening the query to closed reservations was
believed to put every historically-cancelled indent back on the Sales Desk's working list.

**That expectation conflicts directly with the stated business requirement.** A cancelled booking
must remain accessible for reference and audit; a record that 404s is one nobody can answer a
question about, and a customer asking what became of their indent has nothing to be shown. The
assertion is obsolete, not protective.

The fear behind it was addressed rather than ignored: closed reservations are read **only for a
booking on which nothing is still open**, and a booking with any live line is returned with exactly
the lines it was returned with before. The desk's working list is unchanged.

### 22.13.2 Requirement-by-requirement assessment of the implementation

| # | Requirement | Mechanism in the delivered code | Verdict |
|---|---|---|---|
| 1 | Accessible in history for reference and audit | `standaloneReservationsByBooking` includes `['Cancelled','Expired']` **only when nothing on the booking is open**; `loadStandaloneBooking` therefore resolves it and the detail endpoint returns 200. `GET /reservations/pending?include=cancelled` serves Indent History, opt-in. | **Met** |
| 2 | Completely read-only | Six mutating entry points refuse it — see 22.13.4. | **Met** |
| 3 | Not treated as an active booking or active procurement demand | `status`, `statusLabel` and `poStatus` all report `Cancelled`; `canRaisePo: false`; excluded from `meta.pendingPo`, from `meta.standaloneIndents` and from the `?status=pending` tab by `isClosed`. | **Met** |
| 4 | No outstanding inventory reservations | An open indent holds no stock by construction, so there was never a reservation to strand. The line is `Cancelled`, the SKU's three counters are untouched and the ledger gains no row. | **Met** |
| 5 | Not contributing to active Successfully Booked or Pending Indent quantities | `bifurcateSku` (the inventory side's procurement figure) and the default `/reservations/pending` queue both read open statuses only. **The booking's own `totals` did not** — see the defect below. | **Was broken. Fixed.** |
| 6 | No SKU additions, deletions, replacements or quantity changes | `PUT /sales/bookings/:id/items` → 409 via `denyIfStandalone`; `PATCH`/`DELETE` on an indent line → refused by `indentEdit.service.js`, which admits only `OPEN_INDENT_STATUSES`. There is no "add a line to an indent" route to close. | **Met** |
| 7 | No PO, Picklist, dispatch, delivery or reactivation | `POST /sales/bookings/:id/po` → 409 (`denyIfStandalone`); `GET …/picklist` → refused (no booked rows); `PUT /orders/booking/:id/status` → refused. No reactivation route exists in the codebase. | **Met** |
| 8 | Viewing changes nothing | `loadStandaloneBooking` and everything under it only read. Asserted, not assumed: the `GET` is wrapped in `expectNoStockMovement`, which snapshots all three counters and the `StockMovement` row count either side of it. | **Met** |

### 22.13.3 D13 — a cancelled standalone booking reported its units as outstanding indent demand

**Confirmed code-level defect, reproduced with synthetic data.** Not a historical data problem; no
existing record was read or changed to establish it.

**Root cause.** `shapeStandaloneBookings` built its `indentBySku` map from **every** reservation in
the group. For a live booking that is harmless, because the group has already been filtered to its
open lines. For a **fully cancelled** booking — the new case the visibility change introduced —
the group is the closed lines, so the cancelled quantity was handed to `bifurcateRows` as open
indent. A booking cancelled with 40 units came back `pendingIndentQty: 40`, `totalBookedQty: 40`.

`pendingIndentQty` is defined in `utils/bookingBifurcation.js` as *"the part of it nobody has stock
for yet"* — an outstanding figure, shown on the Sales Desk's **Pending Indent** column and on the
customer's booking. The same module already keeps a cancelled **order** row out of `allocatedQty`
and puts it in `cancelledQty`. The standalone path was the one place that rule was not applied,
which is requirement 5 breached precisely.

**Fix** (`modules/sales/standaloneBookings.js`, inside `shapeStandaloneBookings`): skip reservations
that are not in `OPEN_INDENT` when building `indentBySku`. Three lines, no schema change, no
behaviour change for any booking with a live line — those groups are already open-only, so the map
is identical for every booking the desk is working.

**Historical visibility is preserved.** The closed lines are still returned and still carry their
quantity, and `bookedQtyEver` — summed from each row's `bookedQty` — still reports the 40 units the
customer originally asked for, which is what the Requested Quantity column shows. The outstanding
split correctly becomes `0 = 0 + 0`, which is the truth: nothing is on order.

**Regression coverage, proven to discriminate.** With the fix removed, the rewritten test fails:

```
AssertionError: cancelled units are nobody's outstanding indent
  40 !== 0
  at tests/indent-line-edit-e2e.test.js:638
```

### 22.13.4 The rewritten test

`tests/indent-line-edit-e2e.test.js` › *"a fully cancelled standalone booking stays visible,
cancelled and read-only"*, replacing the obsolete 404 assertion. **The 404 was not simply swapped
for a 200** — visibility is one assertion out of twenty-odd, and the rest prove the visible record
is inert:

| What it proves | Assertion |
|---|---|
| Visible | `GET /sales/bookings/:id` → **200**, and still listed by `GET /sales/bookings` |
| Looking changes nothing | the `GET` runs inside `expectNoStockMovement` — counters and ledger identical either side |
| Cancelled | `status`, `statusLabel`, `poStatus` = `Cancelled`; `canRaisePo` false; `locked` false |
| No stock held | counters exactly `{12, 0, 12}`; zero open reservations; **zero** `Order` rows |
| Not active demand | absent from `/reservations/pending`; `meta.pendingPo` 0; `meta.standaloneIndents` 0; absent from `?status=pending` |
| Not active quantity | `pendingIndentQty` 0, `allocatedQty` 0, `totalBookedQty` 0, identity holds, `bookedQtyEver` **40** |
| No editable lines | the drawer is handed no indent lines |
| Read-only | **six** mutating routes refused, all inside one `expectNoStockMovement`: amend items **409**, indent `PATCH` *"no longer be edited"*, indent `DELETE` *"no longer be edited"*, raise PO **409**, picklist refused, dispatch refused |
| Refusals are inert | still zero `Order` rows and zero open reservations afterwards |
| The record survives | reservation `Cancelled` with quantity 40, and the Activity Log row under the booking id |

No assertion elsewhere in the file was touched, and nothing was skipped or weakened.

### 22.13.5 Other developers' uncommitted work

The working tree's unrelated changes were preserved. Files were snapshotted before any
experiment and restored byte-identical afterwards; the only file from that work changed here is
`modules/sales/standaloneBookings.js`, and only by the three-line defect fix above, which was the
correction the requirements called for. `booking.shape.js` and `reservation.controller.js` were
read and left exactly as found.

### 22.13.6 Scope boundary restated

This is **code-level remediation only**. Nothing here reconciles, repairs or inspects existing
data; no database other than a disposable in-memory replica set was contacted; no script,
migration, seed, backfill or job was run; no permission was changed and `roles:baseline:apply` was
not executed in any mode. The **deployment prerequisite in 22.7 stands unchanged**: tick
**Sales → Post-PO Amendment → Edit**, then restart the server. It was not applied.

Whether any booking cancelled in the past is now mis-reported in a stored figure is a **historical
data question and remains out of scope**. The fix stops the figure being derived wrongly from this
point on; it does not and must not alter a stored record.

**One boundary worth stating plainly.** A *standalone* booking has never appeared in the customer's
Booking History list (`GET /orders`), live or cancelled, because that list is built from `Order`
rows and a standalone booking has none. Its customer-facing record is **Indent History**, which the
`?include=cancelled` option serves. This is unchanged by anything here — it is not a regression and
was not treated as one. Putting standalone bookings into Booking History would be a new feature,
outside this task.

---

## 23. The stuck "PO Pending / Overdue" bookings — 2026-12-14

### 23.1 The report

Several Sales Desk rows showed **PO Status "PO Pending"** beside a **PO Deadline of
"Overdue"**, on bookings whose seven-day window had elapsed days or weeks earlier
(12 Nov–4 Dec against a current date of 14 Dec). The seven-day rule is meant to close a
booking within the hour after it lapses, so a booking cannot legitimately stay in that
state.

### 23.2 Confirmed root cause

**A backend expiration failure, with a display defect that hid it.** Not a historical data
problem, and not a frontend-only one.

Every row in the report carried the amber **"Pending Indent"** badge. That badge is set
from `standaloneIndent`, which only `modules/sales/standaloneBookings.js` ever sets, and
that module returns only booking ids that have **no `Order` rows at all**. So every stuck
row was an **indent-only booking**.

**Cause 1 — the settlement job could not see them.**
`runConfirmBooking` creates an `Order` row only for a line stock could cover:

```js
if (confirmedQty > 0) { ordersToCreate.push({ ... }); }
```

A request stock covered **none** of therefore has no order rows; it exists purely as
`Reservation` lines under its `PI-…` indent. `runPoSettlement` opens with
`Order.find({...})`. It had consequently **never seen one of these bookings**, and nothing
else expires a confirmed booking — `runReservationExpiryChecks` only handles
`status: 'Reserved'`, the pre-confirmation selection list, not `'Pending'` indent lines.
These bookings could not expire, ever.

**Cause 2 — the desk counted down to a deadline nobody enforced.**
`shapeStandaloneBookings` knew about cause 1 and zeroed the `expiry` object with a comment
stating the deadline did not apply. But it left **`poDueAt`** exactly as `shapeBooking` had
computed it, and the PO Deadline column reads `poDueAt`, not `expiry.dueAt`. So the column
counted these bookings down, reached zero, and sat on "Overdue" permanently — beside a PO
Status of "PO Pending", because an open standalone booking's `poStatus` was unconditionally
`PO Pending`.

The scheduler itself was **not** at fault and was not changed: it is registered at
`server.js` on `cron.schedule('0 * * * *', …)` with a catch-up run on boot, it is
single-flighted, and the deadline arithmetic (`7 × 24` elapsed hours, UTC instants
throughout — no timezone comparison anywhere) is correct. Order-backed bookings expire
correctly and always did.

### 23.3 A reversed decision, stated plainly

`standaloneBookings.js` previously recorded a deliberate decision: *"THE SEVEN-DAY PO
DEADLINE DOES NOT APPLY TO THESE"*, on the reasoning that an indent holds no stock so there
is nothing to forfeit. **This change reverses that decision**, because the requirement is
explicit that indent-only bookings must expire. The reasoning behind the old decision is not
discarded — it is what makes an indent-only expiry different: the deadline closes the
**request**, and **no stock moves**, because none was ever held.

### 23.4 Files changed

| File | Change |
|---|---|
| `backend/modules/orders/poExpiryJob.js` | New `expireStandaloneBookings()` phase, run at the end of the existing `settleOnce`. Reuses `standaloneReservationsByBooking` (the same query the desk uses, so the two cannot disagree about which bookings are indent-only) and `closeBookingIndent`. **No new scheduler, no second stock mechanism.** The order-backed path now also closes its indent as `'Expired'`. |
| `backend/utils/stockSettlement.js` | `closeBookingIndent({ status })` and `settleBooking({ closeIndentAs })`, defaulting to `'Cancelled'` so every pre-existing caller is unchanged. A deadline now writes `'Expired'`; a person still writes `'Cancelled'`. |
| `backend/modules/sales/standaloneBookings.js` | Real expiry derivation from `poDueAt` — `expiry`, **`poDueAt` itself** (the field that was left behind), and `poStatus`. Past the deadline reads `PO Expired`; closed reads `PO Expired` or `Cancelled`. |
| `frontend/src/components/ui/PoCountdown.jsx` | Past the deadline the chip reads **"Expired"**, not "Overdue", with a `released` prop deciding whether the tooltip says the stock is back or still awaiting the next settlement run. |
| `frontend/src/utils/poCountdown.js` | `formatRemaining` returns `"Expired"` for non-positive input. |
| `frontend/src/pages/SalesDesk/SalesDesk.jsx` | No countdown on a booking with a PO or a cancelled one; "Pending Indent" badge dropped once `expiry.expired`. |
| `frontend/src/components/drawer/SalesBookingDrawer.jsx` | Header badge now passes the server's `poStatus`. It previously passed only `locked`, so the record view read "PO Pending" on a booking the desk had already badged Cancelled or PO Expired. |

### 23.5 The gap between the deadline and the job

The requirement is explicit that an elapsed deadline must not falsely claim inventory has
been released. It does not:

- `poStatus` reads **`PO Expired`** the moment the window closes — the same answer
  `poStatusOf` already gave an order-backed booking in that state, so one desk cannot show
  two answers for the same situation;
- `expiry.autoCancelled` stays **false** until the job has actually run, and
  `status` still reads `Pending Indent`, so nothing claims a cancellation that has not
  happened;
- the PO Deadline tooltip says *"closed at the next settlement run, and anything it still
  holds is returned to stock then"*, and only switches to *"was cancelled and anything it
  held was returned to stock"* once `autoCancelled` is true. This is pinned by
  `poDeadlineColumn.test.jsx`.

### 23.6 Isolated API verification

`backend/tests/po-expiry-standalone.test.js` — **14 tests, all passing**, against a
disposable in-memory mongod with synthetic rows only.

| Requirement | Result |
|---|---|
| Before the deadline, a booking stays active | ✔ order-backed keeps `reserved` stock and `PO Received`; indent-only keeps its open indent and `PO Pending` |
| At/beyond the deadline it expires | ✔ order-backed → `Cancelled` + `autoCancelledAt`; stock `{5,10} → {15,0}` |
| Expired booking releases outstanding stock exactly once | ✔ three consecutive runs, one credit |
| Indent-only bookings expire correctly | ✔ lines → `Expired`, **stock unchanged**, still zero `Order` rows |
| Mixed booked + indent bookings expire correctly | ✔ stock released **and** indent closed as `Expired` |
| Repeated execution does not release twice | ✔ second run reports nothing, closing time not rewritten, **one** audit row |
| A booking with a valid PO does not expire | ✔ consumed, not cancelled; `autoCancelledAt` null |
| Expired bookings cannot be amended or given a PO | ✔ both refused ≥400; expired indent lines invisible to the open-indent queries every assignment path uses |
| API returns the correct statuses | ✔ `poStatus: 'PO Expired'`, `expiry.expired`, `poDueAt: null`, `canRaisePo: false` |
| Expired booking leaves Pending PO but stays in history | ✔ absent from `?status=pending`, present in All Bookings, `meta.standaloneIndents` drops |

`frontend/src/pages/SalesDesk/poDeadlineColumn.test.jsx` — **8 tests, all passing**: the
cell reads "Expired" and never "Overdue"; the tooltip does not claim released stock before
the job has run and does afterwards; a PO'd or cancelled booking shows no countdown; and the
exact screenshot row — "PO Pending" + "Overdue" + "Pending Indent" together — can no longer
be produced.

Regression: backend `sales-desk-standalone`, `booking-expiry`, `booking-cancel-stock`,
`indent-history-cancelled`, `po-status`, `sales-desk-search` (65 tests) and
`activity-availability` (45 tests) all pass unchanged.

### 23.7 Remaining historical data limitations

**The bookings in the screenshot were not touched**, as required — no script was run, no
record was read from or written to any configured database, and the scheduler was not
triggered against it.

What will happen to them is a consequence of the fix, not of a repair: on the **next boot or
next hourly run** of a server carrying this change, `expireStandaloneBookings` will close
their open indent lines as `Expired`, log one Activity row each, and notify the customer and
the admins. **No stock moves**, because none was ever held against them — so there is no
inventory correction to make and none is made.

Two things remain outside this change and are reported rather than fixed:

1. **How long they have been stuck is not recoverable.** Their lines will be stamped with
   the time the job finally reaches them, not the date their deadline actually passed. The
   booking date is still on the record, so the lapse is reconstructible by hand; the system
   will not back-date it, because inventing a closure time is worse than an honest late one.
2. **Any indent-only booking closed before this change** — by a person, through the indent
   Cancel path — carries `'Cancelled'`, not `'Expired'`, whatever actually ended it. The new
   distinction applies from this point forward only. Nothing re-labels a stored record.

A read-only reconciliation already exists for the order-backed half of this question
(`scripts/audit-expired-bookings.js`, `npm run expiry:audit`, dry-run only, no `--apply`).
It was **not executed** — it connects to a configured database, which this brief forbids.

### 23.8 One requirement deliberately not implemented

The brief lists *"Booking with valid PO: **PO Raised**"*. The badge still reads **"PO
Generated"**. That exact string is the name of the desk's own tab, the value of the Booking
History status filter, the word in both exports, and the value `lockState` returns. Changing
only the badge would leave the desk disagreeing with the tab directly above it; changing all
of them is a rename with no behavioural content, touching filters and saved exports, and was
not what the defect report was about. Flagged here for a decision rather than done silently.
