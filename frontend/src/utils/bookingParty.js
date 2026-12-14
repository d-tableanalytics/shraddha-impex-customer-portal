/**
 * WHO a booking is for, and who placed it — one rule for every desk screen.
 *
 * The Sales Desk list, the booking drawer it opens and the exports all show
 * the same three facts, and they used to source them differently: the list
 * read the customer's live profile while the drawer's "Customer" tile showed
 * `booking.customer`, which is the COMPANY stamped on the order rows. Two
 * screens disagreeing about the same booking is what this module stops.
 *
 *   customerNameOf  the Customer Master name, else the CONTACT person, else
 *                   nothing. NEVER the company — that rule is pinned by
 *                   `pages/SalesDesk/salesDeskCustomer.test.js`, and by
 *                   `services/customerName.test.js` for Booking History: two
 *                   customers at one company must stay distinguishable.
 *   companyNameOf   the customer's CURRENT company from their profile, else
 *                   the company stamped on the booking (the only value left
 *                   once the account is deleted).
 *   siTeamOf        the Sales Person or Admin who placed the booking on the
 *                   customer's behalf, as STORED on the booking when it was
 *                   made (`createdBy`, see backend models/Order.js) — never
 *                   the signed-in user. Null for the customer's own booking.
 *
 * `customerProfile` is attached by the server on every booking response, read
 * live from the customer's user record (utils/customerContact.js), so a master
 * detail filled in after the booking was placed shows on it immediately.
 */

export const customerNameOf = (booking) =>
  booking?.customerProfile?.customerName
  || booking?.customerProfile?.contactName
  || null;

export const companyNameOf = (booking) =>
  booking?.customerProfile?.company || booking?.customer || null;

export const siTeamOf = (booking) => booking?.createdBy?.name || null;

/**
 * The customer's Shop No. for a booking — the column the Sales Desk, Booking
 * History and Indent History all show, and the field all three search.
 *
 * The booking's OWN snapshot leads; the live master record is the fallback.
 * That order is not a coin toss — it is exactly what `customerExportRow()` in
 * utils/historyExportColumns.js already applies, and a screen must not
 * disagree with the sheet exported from it. A booking carries its own stamp of
 * the shop (backend/utils/bookingFields.js stamps it at creation and the desk
 * re-stamps it when the PO is raised), and a raised PO may legitimately quote
 * a shop the customer has since moved on from. Rows with no stamp — every
 * indent, and bookings made before the field existed — fall through to the
 * profile, so nothing shows a blank it does not have to.
 *
 * Reads `shopNumber` off whatever built the row: the desk's shaped booking, a
 * mapped order, or an indent group (which sets it from the profile itself).
 */
export const shopNumberOf = (booking) =>
  booking?.shopNumber || booking?.customerProfile?.shopNumber || null;

/** "Sales Person A (Sales)" for a tooltip; null for the customer's own booking. */
export const siTeamLabelOf = (booking) => {
  const name = siTeamOf(booking);
  if (!name) return null;
  const role = booking?.createdBy?.role;
  return role ? `${name} (${role})` : name;
};

/**
 * The customer a booking belongs to, in the shape Select Customer shows
 * (components/booking/CustomerSelect). Null when the account no longer exists.
 */
export const bookingOwnerOf = (booking) => {
  const id = booking?.user?._id || booking?.user;
  const p = booking?.customerProfile;
  if (!id || !p) return null;
  return {
    _id: String(id),
    customerName: p.customerName || null,
    user: p.contactName || null,
    company: p.company || null,
    email: p.email || null,
    customerCategory: p.customerCategory || null,
  };
};

/**
 * The booking's customer details, filled from a customer record: what Edit
 * Details puts in its fields when a different customer is selected.
 *
 * Mirrors CUSTOMER_SNAPSHOT_FIELDS in backend/utils/bookingFields.js, which is
 * the same eight fields booking creation stamps. "Customer Name" on the form
 * is the company column, as it always was. Vendor Code is not here: creation
 * takes it from the product, not the customer.
 */
export const bookingDetailsFromCustomer = (c) => ({
  customerName: c?.company || c?.customerName || "",
  emailId: c?.email || "",
  phoneNumber: c?.phone || "",
  location: c?.location || "",
  shopNumber: c?.shopNumber || "",
  gstCode: c?.gstNumber || "",
  shippingAddress: c?.shippingAddress || "",
  billingAddress: c?.billingAddress || "",
});

export default {
  customerNameOf, companyNameOf, siTeamOf, siTeamLabelOf, shopNumberOf,
  bookingOwnerOf, bookingDetailsFromCustomer,
};
