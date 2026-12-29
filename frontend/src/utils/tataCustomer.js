/**
 * Tata customers — the third customerCategory, alongside MSIL and Customer.
 *
 * Mirrors backend/utils/tataCustomer.js exactly: one predicate, read the same
 * way isMsilCustomer() (utils/moq.js) reads MSIL, so the booking drawer and the
 * partial-picklist UI never re-derive the question themselves.
 */
export const isTataCustomer = (user) =>
  String(user?.customerCategory ?? "").trim().toUpperCase() === "TATA";

export default isTataCustomer;
