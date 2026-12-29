/**
 * Ready to Dispatch → Picklist → Dispatched — HTTP handlers.
 * See modules/sales/dispatchPicklist.service.js.
 *
 * Behind `manage_orders`, the key that already moves a booking and its
 * allocations through their stages (order.routes.js) — no new permission. And
 * never from an account confined to its own records (a customer), whatever a
 * role editor ticks: the same staff fence the Tata partial picklist uses.
 */
import { io } from '../../server.js';
import { seesAllRecords } from '../../utils/dataScope.js';
import {
  generateDispatchPicklists, setDispatchPicklistStatus, cancelDispatchPicklist,
} from './dispatchPicklist.service.js';

const staffOnly = (req, res) => (seesAllRecords(req.user)
  ? false
  : (res.status(403).json({ success: false, message: 'Dispatch picklists are managed by staff only.' }), true));

const handle = (work, okStatus = 200) => async (req, res, next) => {
  try {
    if (staffOnly(req, res)) return undefined;
    const data = await work(req);
    if (data?.changed !== false) io.emit('order-updated', { orderId: req.params.orderId });
    return res.status(okStatus).json({ success: true, data });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    return next(error);
  }
};

/**
 * POST /orders/booking/:orderId/dispatch-picklists
 * Body: { items: [{ lineId, arrivalKind, arrivalSeq, quantity }], separateByArrival, remarks, dispatchNow?, dispatchDate? }
 */
export const postDispatchPicklists = handle((req) => generateDispatchPicklists({
  orderId: req.params.orderId,
  items: req.body?.items,
  separateByArrival: req.body?.separateByArrival !== false,
  remarks: req.body?.remarks,
  dispatchNow: req.body?.dispatchNow === true,
  dispatchDate: req.body?.dispatchDate,
  actor: req.user,
  req,
}), 201);

/**
 * PUT /orders/booking/:orderId/dispatch-picklists/status
 * Body: { at, status: 'Dispatched'|'Delivered', dispatchDate? }
 */
export const putDispatchPicklistStatus = handle((req) => setDispatchPicklistStatus({
  orderId: req.params.orderId,
  at: req.body?.at,
  status: req.body?.status,
  dispatchDate: req.body?.dispatchDate,
  actor: req.user,
  req,
}));

/**
 * DELETE /orders/booking/:orderId/dispatch-picklists
 * Body: { at, reason }
 */
export const deleteDispatchPicklist = handle((req) => cancelDispatchPicklist({
  orderId: req.params.orderId,
  at: req.body?.at,
  reason: req.body?.reason,
  actor: req.user,
  req,
}));

export default { postDispatchPicklists, putDispatchPicklistStatus, deleteDispatchPicklist };
