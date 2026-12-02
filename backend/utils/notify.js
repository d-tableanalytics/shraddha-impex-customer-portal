import Notification from '../models/Notification.js';
import User from '../models/User.js';
import { io } from '../server.js';
import { PERMISSIONS } from '../config/permissions.js';
import { roleNamesHolding } from './dataScope.js';

// Real-time notification helpers.
//
// Delivery is room-based: every connected socket is placed into a `user:<id>`
// room (and admins additionally into the `admins` room) at connection time — see
// server.js. Emitting to `user:<id>` therefore reaches only that user's own
// browser tabs, and admin fan-out reaches every logged-in admin.
//
// A NOTIFICATION IS ADDRESSED TO ONE PERSON, so `notifyUser` pushes to that
// person and nobody else. It used to ALSO mirror every non-admin's notification
// into the `admins` room, which put one customer's booking alerts in another
// account's bell in real time. `notifyAdmins` below is the deliberate way to
// tell the administrators something, and it writes each of them their own row —
// see modules/notifications/notification.controller.js, where the matching
// read-side widening was removed.
//
// Each notification is also persisted so it shows up in the bell history / unread
// count on next load. These helpers never throw — a notification failure must not
// break the order/reservation flow that triggered it.

const room = (userId) => `user:${String(userId)}`;

// Persist + push a single notification to one user.
export const notifyUser = async (userId, { title, message, type = 'reservation' }) => {
  try {
    const notif = await Notification.create({ user: userId, title, message, type });
    const populatedNotif = await Notification.findById(notif._id).populate('user', 'user name company email role');
    
    // The target user's personal room, and only that room.
    io.to(room(userId)).emit('notification-received', populatedNotif);

    return notif;
  } catch (err) {
    console.error('[notifyUser error]', err);
    return null;
  }
};

/**
 * Persist + push a notification to everyone who works the booking desk. Each of
 * them gets their own copy so it appears in their personal bell history and
 * unread count.
 *
 * WHO "ADMINS" MEANS IS A PERMISSION, NOT A ROLE NAME. This used to be
 * `User.find({ role: 'Admin' })`, which skipped Super Admin entirely — the most
 * privileged account in the system received none of these — skipped Sales, who
 * actually work the queue, and could not be changed by the permission matrix at
 * all. It is now every ACTIVE account whose role holds the desk's view key or
 * the wildcard, resolved through the role cache so a custom role the Super
 * Admin creates is included the moment the cell is ticked.
 */
export const notifyAdmins = async ({ title, message, type = 'order' }) => {
  try {
    const roles = roleNamesHolding([PERMISSIONS.VIEW_ALL_BOOKINGS, PERMISSIONS.MANAGE_ORDERS]);
    if (!roles.length) return;
    const admins = await User.find({ role: { $in: roles }, status: 'Active' }).select('_id');
    if (!admins.length) return;
    const docs = admins.map((a) => ({ user: a._id, title, message, type }));
    const created = await Notification.insertMany(docs);
    
    for (const notif of created) {
      const populated = await Notification.findById(notif._id).populate('user', 'user name company email role');
      io.to(room(notif.user)).emit('notification-received', populated);
    }
  } catch (err) {
    console.error('[notifyAdmins error]', err);
  }
};
