import { isMsilCustomer } from './msilSupply.js';
import { istDayEnd } from './businessDay.js';

/**
 * MSIL picklist access, decided by the booking's Supply Date.
 *
 *   - Not an MSIL customer, or no Supply Date saved on the booking:
 *       the rule does not apply; the picklist behaves exactly as before.
 *   - On or before the Supply Date (the whole IST day counts):
 *       the customer sees the picklist as before.
 *   - After the Supply Date:
 *       the customer sees ONLY the SKUs an admin has approved, and only until
 *       the end of the day the admin chose. Everything else needs a request.
 *
 * Decided per SKU. A request covers every SKU of the booking that is not
 * already pending or approved; the admin approves or rejects each SKU on its
 * own, so one booking can have some SKUs open and others closed.
 *
 * PURE: dates and requests in, a decision out; nothing here reads or writes.
 */

export const PENDING = 'Pending';
export const APPROVED = 'Approved';
export const REJECTED = 'Rejected';

/**
 * Where one SKU stands, from the requests made for the booking.
 * The NEWEST request that names the SKU decides it: a fresh request after a
 * rejection or an expired approval replaces the old answer.
 *
 * @returns {{ state: 'none'|'pending'|'approved'|'rejected'|'expired', accessUntil: Date|null, reason: string|null }}
 */
export const skuAccessState = (skuCode, requests = [], now = new Date()) => {
  const newestFirst = [...requests].sort((a, b) => new Date(b.requestedAt) - new Date(a.requestedAt));
  for (const request of newestFirst) {
    const line = (request.lines || []).find((l) => l.skuCode === skuCode);
    if (!line) continue;
    if (line.status === PENDING) return { state: 'pending', accessUntil: null, reason: null };
    if (line.status === REJECTED) return { state: 'rejected', accessUntil: null, reason: line.reason || null };
    if (line.status === APPROVED) {
      const until = line.accessUntil ? new Date(line.accessUntil) : null;
      return until && until >= now
        ? { state: 'approved', accessUntil: until, reason: null }
        : { state: 'expired', accessUntil: until, reason: null };
    }
  }
  return { state: 'none', accessUntil: null, reason: null };
};

/** A SKU a new request may ask for: nothing pending and no live approval. */
export const isRequestable = ({ state }) => state !== 'pending' && state !== 'approved';

/**
 * @param {object}  args
 * @param {object}  args.customer    needs `customerCategory`
 * @param {Date?}   args.supplyDate  the booking's MSIL Supply Date
 * @param {string[]} args.skuCodes   the booking's SKUs
 * @param {object[]} [args.requests] PicklistAccessRequest documents for the booking
 * @param {Date}    [args.now]
 */
export const picklistAccess = ({ customer, supplyDate, skuCodes = [], requests = [], now = new Date() }) => {
  if (!isMsilCustomer(customer) || !supplyDate) return { applies: false };

  const deadline = istDayEnd(supplyDate);
  const open = now <= deadline;
  const skus = skuCodes.map((skuCode) => ({ skuCode, ...skuAccessState(skuCode, requests, now) }));

  return {
    applies: true,
    supplyDate: new Date(supplyDate),
    deadline,
    // Before the deadline every SKU is open, whatever was requested.
    open,
    skus,
    approvedSkus: open ? [...skuCodes] : skus.filter((s) => s.state === 'approved').map((s) => s.skuCode),
    canRequest: !open && skus.some(isRequestable),
  };
};

export default { picklistAccess, skuAccessState, isRequestable, PENDING, APPROVED, REJECTED };
