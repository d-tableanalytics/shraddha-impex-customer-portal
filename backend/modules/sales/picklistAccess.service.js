import Order from '../../models/Order.js';
import User from '../../models/User.js';
import PicklistAccessRequest from '../../models/PicklistAccessRequest.js';
import { recordAudit } from '../../utils/auditLog.js';
import { notifyUser, notifyAdmins } from '../../utils/notify.js';
import { parseIstDay, istDayStart, istDayEnd, formatIstDate } from '../../utils/businessDay.js';
import { isMsilCustomer } from '../../utils/msilSupply.js';
import {
  picklistAccess, isRequestable, PENDING, APPROVED, REJECTED,
} from '../../utils/picklistAccess.js';

/**
 * MSIL picklist access after the Supply Date (rule: utils/picklistAccess.js).
 *
 *   accessForBooking   where the booking's picklist stands for its customer
 *   requestAccess      the customer asks for every SKU not already pending/approved
 *   requestsForBooking the desk's view of a booking's requests
 *   decideLine         the desk approves (until a day) or rejects ONE SKU
 *   pendingByOrder     pending SKU counts for the Sales Desk list
 */

const fail = (status, message, code = 'PICKLIST_ACCESS') =>
  Object.assign(new Error(message), { statusCode: status, code });

/** The booking's rows, customer and SKUs — what every call here starts from. */
const loadBooking = async (orderId) => {
  const rows = await Order.find({ orderId }, 'user brand skuCode status msilSupplyDate').lean();
  if (!rows.length) return null;
  const customer = await User.findById(rows[0].user, 'customerCategory company user customerName email').lean();
  // Every SKU still on the booking; a cancelled line has nothing to pick.
  const skuCodes = [...new Set(rows.filter((r) => r.status !== 'Cancelled').map((r) => r.skuCode))];
  // The Supply Date is written to every row of the booking (msilSupply.service.js).
  const supplyDate = rows.find((r) => r.msilSupplyDate)?.msilSupplyDate ?? null;
  return { rows, customer, skuCodes, supplyDate };
};

export const accessForBooking = async (orderId, { now = new Date() } = {}) => {
  const booking = await loadBooking(orderId);
  if (!booking) return null;
  const { customer, supplyDate, skuCodes } = booking;
  if (!isMsilCustomer(customer) || !supplyDate) return { booking, access: { applies: false } };
  const requests = await PicklistAccessRequest.find({ orderId }).lean();
  return { booking, access: picklistAccess({ customer, supplyDate, skuCodes, requests, now }) };
};

/**
 * The customer's request. Covers every SKU that is not pending and has no live
 * approval; refused when there is nothing left to ask for.
 */
export const requestAccess = async ({ orderId, note, actor, req, now = new Date() }) => {
  const found = await accessForBooking(orderId, { now });
  if (!found) throw fail(404, 'Booking not found.', 'NOT_FOUND');
  const { booking, access } = found;
  if (!access.applies) throw fail(400, 'Picklist access requests apply to MSIL bookings with a Supply Date only.', 'NOT_APPLICABLE');
  if (access.open) throw fail(400, 'The Supply Date has not passed; the picklist is already open.', 'STILL_OPEN');

  const skus = access.skus.filter(isRequestable).map((s) => s.skuCode);
  if (!skus.length) throw fail(409, 'Every SKU on this booking is already requested or approved.', 'NOTHING_TO_REQUEST');

  const request = await PicklistAccessRequest.create({
    orderId,
    customer: booking.rows[0].user,
    supplyDate: booking.supplyDate,
    note: note ? String(note).trim().slice(0, 500) || null : null,
    requestedAt: now,
    lines: skus.map((skuCode) => ({ skuCode, status: PENDING })),
    hasPending: true,
  });

  const who = booking.customer?.company || booking.customer?.customerName || booking.customer?.user || 'An MSIL customer';
  // The customer's remark travels with the request, so the desk reads it in the
  // bell without opening the booking.
  await notifyAdmins({
    title: 'Picklist access requested',
    message: `${who} asked to see the picklist for ${orderId} (${skus.length} SKU${skus.length === 1 ? '' : 's'}). `
      + `The Supply Date was ${formatIstDate(booking.supplyDate)}.`
      + (request.note ? ` Remark: "${request.note}".` : '')
      + ' Open the booking on the Sales Desk to approve or reject.',
    type: 'order',
  });
  await recordAudit(actor, 'Picklist Access Requested',
    `Picklist access requested for ${orderId}: ${skus.join(', ')}.`
      + (request.note ? ` Remark: ${request.note}` : ''),
    req, { meta: { orderId, skus, note: request.note } });

  return request.toObject();
};

export const requestsForBooking = async (orderId) =>
  PicklistAccessRequest.find({ orderId }).sort({ requestedAt: -1 }).lean();

/**
 * Approve one SKU until the end of `accessUntil` (YYYY-MM-DD, IST), or reject it.
 */
export const decideLine = async ({ requestId, skuCode, decision, accessUntil, reason, actor, req, now = new Date() }) => {
  if (!['approve', 'reject'].includes(decision)) throw fail(400, 'Choose approve or reject.');
  const request = await PicklistAccessRequest.findById(requestId).catch(() => null);
  if (!request) throw fail(404, 'Request not found.', 'NOT_FOUND');
  const line = request.lines.find((l) => l.skuCode === skuCode);
  if (!line) throw fail(404, 'This SKU is not part of the request.', 'NOT_FOUND');
  if (line.status !== PENDING) throw fail(409, `This SKU was already ${line.status.toLowerCase()}.`, 'ALREADY_DECIDED');

  let until = null;
  if (decision === 'approve') {
    const day = parseIstDay(accessUntil);
    if (!day) throw fail(400, 'Choose the last day of access (YYYY-MM-DD).');
    if (day < istDayStart(now)) throw fail(400, 'The access end date cannot be in the past.');
    until = istDayEnd(day);
  }

  line.status = decision === 'approve' ? APPROVED : REJECTED;
  line.accessUntil = until;
  line.reason = decision === 'reject' && reason ? String(reason).trim().slice(0, 500) || null : null;
  line.decidedBy = actor?._id ?? null;
  line.decidedByName = actor?.user || actor?.name || actor?.email || null;
  line.decidedAt = now;
  request.hasPending = request.lines.some((l) => l.status === PENDING);
  await request.save();

  await notifyUser(request.customer, {
    title: decision === 'approve' ? 'Picklist access approved' : 'Picklist access rejected',
    message: decision === 'approve'
      ? `You can see ${skuCode} on the picklist for ${request.orderId} until ${formatIstDate(until)}.`
      : `Your request to see ${skuCode} on the picklist for ${request.orderId} was rejected.`
        + (line.reason ? ` Reason: ${line.reason}` : ''),
    type: 'order',
  });
  await recordAudit(actor,
    decision === 'approve' ? 'Picklist Access Approved' : 'Picklist Access Rejected',
    decision === 'approve'
      ? `Picklist access for ${skuCode} on ${request.orderId} approved until ${formatIstDate(until)}.`
      : `Picklist access for ${skuCode} on ${request.orderId} rejected.`,
    req, { meta: { orderId: request.orderId, skuCode, accessUntil: until } });

  return request.toObject();
};

/** orderId -> number of SKUs waiting for a decision, for the desk's list. */
export const pendingByOrder = async (orderIds) => {
  const ids = orderIds.filter(Boolean).map(String);
  if (!ids.length) return new Map();
  const open = await PicklistAccessRequest.find({ orderId: { $in: ids }, hasPending: true }, 'orderId lines').lean();
  const counts = new Map();
  for (const r of open) {
    const n = r.lines.filter((l) => l.status === PENDING).length;
    counts.set(r.orderId, (counts.get(r.orderId) || 0) + n);
  }
  return counts;
};

export default { accessForBooking, requestAccess, requestsForBooking, decideLine, pendingByOrder };
