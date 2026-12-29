import Order from '../models/Order.js';
import Reservation from '../models/Reservation.js';
import User from '../models/User.js';
import { sendBookingCancellationMail } from './bookingCancellationMail.js';
import { creatorEmailsForIndents } from './bookingRecipients.js';

const OPEN_INDENT = ['Pending', 'Partially Confirmed'];
const CLOSED_INDENT = ['Cancelled', 'Expired'];

/**
 * An indent line was just cancelled by hand. If that ended an INDENT-ONLY
 * booking — one with no order rows, whose every indent line is now closed —
 * mail the customer and the staff member who placed it, exactly once.
 *
 * An order-backed booking is not ended by losing an indent line (its stock
 * lines live on), so it is left alone; cancelBooking mails those.
 *
 * ONCE: the claim is a conditional update on the booking's first line, so two
 * lines cancelled in the same moment cannot both announce it. Never throws —
 * the cancellation is already committed.
 */
export const announceIndentOnlyBookingEnd = async ({ indentNumber, reason }) => {
  try {
    if (!indentNumber) return null;
    const orderId = String(indentNumber).replace(/^PI-/, 'BO-');
    if (await Order.exists({ orderId })) return null;

    const lines = await Reservation.find({ indentNumber })
      .sort({ reservationDate: 1, createdAt: 1, _id: 1 })
      .lean();
    if (!lines.length || lines.some((l) => OPEN_INDENT.includes(l.status))) return null;
    if (!lines.every((l) => CLOSED_INDENT.includes(l.status))) return null;

    const claimed = await Reservation.findOneAndUpdate(
      { _id: lines[0]._id, bookingEndNotifiedAt: null },
      { $set: { bookingEndNotifiedAt: new Date() } },
    );
    if (!claimed) return null;

    const customer = await User.findById(lines[0].customerId).lean();
    if (!customer) return null;

    const cancelled = lines.filter((l) => l.status === 'Cancelled');
    return await sendBookingCancellationMail({
      customer,
      orderId,
      status: 'Cancelled',
      reason,
      automatic: false,
      lines: cancelled.map((l) => ({ skuCode: l.skuCode, quantity: l.quantity })),
      // Indent-only: nothing was ever reserved against it.
      stockReturned: false,
      endedAt: new Date(),
      extraCc: await creatorEmailsForIndents(lines),
    });
  } catch (error) {
    console.error(`[bookingEndNotice] ${indentNumber}:`, error.message);
    return null;
  }
};

export default { announceIndentOnlyBookingEnd };
