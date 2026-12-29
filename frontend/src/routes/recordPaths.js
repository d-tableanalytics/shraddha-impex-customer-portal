/**
 * Where the three listings live, and where one of their records lives.
 *
 * In their own module, away from the pages, because the TABLES need them: a
 * row click is a navigation now. Importing the helper from the page it opens
 * would pull that whole page — and the record view inside it — into the bundle
 * of every table that links to it, and into every test that renders one.
 *
 * `encodeURIComponent` throughout: a booking id is a server-issued reference
 * and these have always been well-behaved, but a path segment built by
 * concatenation is exactly where that stops being true quietly.
 */

export const SALES_DESK_PATH = "/sales";
export const ORDER_HISTORY_PATH = "/orders/history";
export const INDENT_HISTORY_PATH = "/orders/indent-history";

/** The Sales Desk's record view for one booking. */
export const salesBookingPath = (orderId) =>
  `${SALES_DESK_PATH}/bookings/${encodeURIComponent(orderId)}`;

/** Booking History's record view for one booking. */
export const bookingDetailPath = (orderNumber) =>
  `${ORDER_HISTORY_PATH}/${encodeURIComponent(orderNumber)}`;

/** Indent History's record view for one indent. */
export const indentDetailPath = (indentNumber) =>
  `${INDENT_HISTORY_PATH}/${encodeURIComponent(indentNumber)}`;
