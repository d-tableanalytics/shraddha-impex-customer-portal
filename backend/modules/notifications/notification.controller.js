/**
 * A NOTIFICATION BELONGS TO ONE PERSON. There is no administrative view of it.
 *
 * Every handler here used to widen for `isSuperAdmin(req.user)`: an unrestricted
 * account read `{}` — every notification addressed to every user in the system,
 * with the recipient populated — and `markAllRead` wrote `{ read: false }` with
 * no owner clause, so one administrator clearing their own bell silently marked
 * every other user's unread notifications as read.
 *
 * That was never an access-control decision anybody made; it is the wildcard
 * leaking into a place where "unrestricted" is not a meaningful idea. A
 * notification is addressed mail, not a record of the business: holding '*'
 * means you may do anything to the COMPANY's data, not that you are every
 * employee and every customer at once.
 *
 * So the owner clause is unconditional now. An administrator sees their own
 * bell, exactly as everybody else does, and clearing it clears their own.
 *
 * Nothing is lost by it. These routes carry no permission key and never did —
 * `protect` is the whole gate, because your own notifications are yours by
 * identity rather than by grant — and no screen in either portal asks this
 * endpoint for somebody else's notifications. The inventory alert feed, which
 * IS an administrative view, is a different endpoint with its own permission
 * (`GET /inventory/alerts`, `view_inventory`).
 */

import Notification from '../../models/Notification.js';

/** The one clause every query here carries: this caller's own mail. */
const ownedBy = (req) => ({ user: req.user._id });

export const getNotifications = async (req, res, next) => {
  try {
    const notifications = await Notification.find(ownedBy(req))
      .populate('user', 'user name company email role')
      .sort({ createdAt: -1 })
      .limit(50);
    res.status(200).json({ success: true, data: notifications });
  } catch (error) {
    next(error);
  }
};

export const markAllRead = async (req, res, next) => {
  try {
    await Notification.updateMany({ ...ownedBy(req), read: false }, { read: true });
    res.status(200).json({ success: true, message: 'All notifications marked as read' });
  } catch (error) {
    next(error);
  }
};

export const markOneRead = async (req, res, next) => {
  try {
    const notif = await Notification.findOneAndUpdate(
      { _id: req.params.id, ...ownedBy(req) },
      { read: true },
      { new: true }
    ).populate('user', 'user name company email role');
    // 404 rather than 403 for somebody else's notification, so the id space
    // cannot be probed.
    if (!notif) return res.status(404).json({ success: false, message: 'Notification not found' });
    res.status(200).json({ success: true, data: notif });
  } catch (error) {
    next(error);
  }
};
