/**
 * Every email the Customer Portal sends, by key.
 *
 * This is the list Admin → Email Settings shows and the key every send passes
 * to `sendEmail(…, { emailKey, context })`. The wording of each email is still
 * built by its own module, exactly as before — that built text is the DEFAULT.
 * An administrator's edit is an OVERRIDE laid over it at send time
 * (utils/emailConfig.js), so an email nobody has edited goes out unchanged.
 *
 * Template placeholders
 * ---------------------
 *   {{content}}         the full body the system built (tables, totals, links).
 *                       The default body template is just `{{content}}`.
 *   {{defaultSubject}}  the subject the system built.
 *   anything in `placeholders` below, filled from the send's `context`.
 *
 * `locked` emails cannot be switched off: the sign-in code is how a user gets
 * into the portal, and turning it off would lock people out.
 */

export const EMAIL_GROUPS = [
  'Bookings',
  'Purchase orders & dispatch',
  'Indents',
  'Selection list reminders',
  'Support team copies',
  'Security',
  'Alerts & reports',
];

const CUSTOMER = ['customerName', 'customerEmail', 'company'];

/*
 * `sample` is what Preview and "Send test" render with: a representative
 * context and a short stand-in for the system-built body, so an admin can see
 * where their text sits around it without a real booking.
 */
const sampleBody = (title, rows = []) => `
  <p>Hi Sample Customer,</p>
  <p>${title}</p>
  ${rows.length ? `<table style="border-collapse:collapse;margin:12px 0;">${rows.map(([k, v]) => `
    <tr><td style="padding:4px 12px;color:#777;">${k}</td><td style="padding:4px 12px;font-weight:bold;">${v}</td></tr>`).join('')}
  </table>` : ''}
  <p style="color:#64748b;font-size:12px;">(Sample — the real email shows the booking's own lines and tables here.)</p>`;

const SAMPLE_CTX = {
  customerName: 'Sample Customer',
  customerEmail: 'customer@example.com',
  company: 'Sample Motors Pvt Ltd',
  orderId: 'BO-2026-000123',
  poNumber: 'PO-2026-000045',
  indentId: 'PI-2026-000123',
};

export const EMAIL_CATALOG = [
  // ── Bookings ────────────────────────────────────────────────────────────
  {
    key: 'booking.confirmed',
    label: 'Booking confirmed',
    group: 'Bookings',
    audience: 'customer',
    trigger: 'A customer (or the desk on their behalf) confirms the Selection List and stock covers at least one line.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'poNumber', 'indentId', 'totalConfirmed', 'totalPending'],
    sample: {
      subject: 'Booking BO-2026-000123 confirmed — 24 units',
      body: sampleBody('Your booking has been confirmed.', [['Booking', 'BO-2026-000123'], ['Units', '24']]),
      context: { ...SAMPLE_CTX, totalConfirmed: 24, totalPending: 0 },
    },
  },
  {
    key: 'booking.quantityUpdated',
    label: 'Booking quantities updated',
    group: 'Bookings',
    audience: 'customer',
    trigger: 'The Sales Desk saves quantity changes on a booking.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'editorName'],
    sample: {
      subject: 'Quantities updated on your booking BO-2026-000123',
      body: sampleBody('The quantities on your booking were updated by the Sales Desk.'),
      context: { ...SAMPLE_CTX, editorName: 'Sales Desk' },
    },
  },
  {
    key: 'booking.status.received',
    label: 'Status: Booking received',
    group: 'Bookings',
    audience: 'customer',
    trigger: 'A booking moves to "PO Received".',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'poNumber', 'status', 'previousStatus'],
    sample: {
      subject: 'Your Booking #BO-2026-000123 has been Received',
      body: sampleBody('There is an update on your booking.', [['Status', 'Booking Received']]),
      context: { ...SAMPLE_CTX, status: 'Booking Received', previousStatus: 'Booked' },
    },
  },
  {
    key: 'booking.status.readyForDispatch',
    label: 'Status: Ready for dispatch',
    group: 'Bookings',
    audience: 'customer',
    trigger: 'A booking moves to "Ready for Dispatch".',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'poNumber', 'status', 'previousStatus'],
    sample: {
      subject: 'Your Purchase Order #PO-2026-000045 is Ready for Dispatch',
      body: sampleBody('There is an update on your purchase order.', [['Status', 'Ready for Dispatch']]),
      context: { ...SAMPLE_CTX, status: 'Ready for Dispatch', previousStatus: 'Booking Received' },
    },
  },
  {
    key: 'booking.status.dispatched',
    label: 'Status: Dispatched',
    group: 'Bookings',
    audience: 'customer',
    trigger: 'A booking moves to "Dispatched".',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'poNumber', 'status', 'previousStatus'],
    sample: {
      subject: 'Your Purchase Order #PO-2026-000045 has been Dispatched',
      body: sampleBody('There is an update on your purchase order.', [['Status', 'Dispatched']]),
      context: { ...SAMPLE_CTX, status: 'Dispatched', previousStatus: 'Ready for Dispatch' },
    },
  },
  {
    key: 'booking.status.delivered',
    label: 'Status: Delivered',
    group: 'Bookings',
    audience: 'customer',
    trigger: 'A booking moves to "Delivered".',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'poNumber', 'status', 'previousStatus'],
    sample: {
      subject: 'Your Purchase Order #PO-2026-000045 has been Delivered',
      body: sampleBody('There is an update on your purchase order.', [['Status', 'Delivered']]),
      context: { ...SAMPLE_CTX, status: 'Delivered', previousStatus: 'Dispatched' },
    },
  },
  {
    key: 'booking.cancelled',
    label: 'Booking cancelled',
    group: 'Bookings',
    audience: 'customer',
    trigger: 'A booking is cancelled by the customer or the desk, or an indent-only booking ends.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'reason'],
    sample: {
      subject: 'Booking BO-2026-000123 Cancelled',
      body: sampleBody('Your booking has been cancelled.', [['Booking', 'BO-2026-000123']]),
      context: { ...SAMPLE_CTX, reason: 'Cancelled at the customer\'s request' },
    },
  },
  {
    key: 'booking.expired',
    label: 'Booking expired (no PO in time)',
    group: 'Bookings',
    audience: 'customer',
    trigger: 'The daily job cancels a booking whose PO did not arrive before the deadline.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'reason'],
    sample: {
      subject: 'Booking BO-2026-000123 Expired',
      body: sampleBody('Your booking expired because no PO was raised in time.'),
      context: { ...SAMPLE_CTX, reason: 'No PO within the deadline' },
    },
  },

  // ── Purchase orders & dispatch ─────────────────────────────────────────
  {
    key: 'po.raised',
    label: 'Purchase Order raised',
    group: 'Purchase orders & dispatch',
    audience: 'customer',
    trigger: 'The Sales Desk raises the PO on a booking. Carries the schedule as Excel and PDF attachments.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'poNumber'],
    sample: {
      subject: 'Your Purchase Order #PO-2026-000045 has been raised',
      body: sampleBody('Your purchase order has been raised and is now being processed.', [['PO', 'PO-2026-000045']]),
      context: SAMPLE_CTX,
    },
  },
  {
    key: 'dispatch.partial',
    label: 'Partial dispatch',
    group: 'Purchase orders & dispatch',
    audience: 'customer',
    trigger: 'Part of a booking is dispatched on a partial picklist.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId', 'poNumber'],
    sample: {
      subject: 'Your Purchase Order #PO-2026-000045: Partial Dispatch 1 has been Dispatched',
      body: sampleBody('Part of your order has been dispatched.'),
      context: SAMPLE_CTX,
    },
  },
  {
    key: 'schedule.updated',
    label: 'Delivery schedule update',
    group: 'Purchase orders & dispatch',
    audience: 'customer',
    trigger: 'Dispatch dates are set on a booking, or expected dates on indent lines.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId'],
    sample: {
      subject: 'Delivery Schedule Update — 3 items',
      body: sampleBody('Here is the latest delivery schedule for your items.'),
      context: SAMPLE_CTX,
    },
  },

  // ── Indents ─────────────────────────────────────────────────────────────
  {
    key: 'indent.raised',
    label: 'Indent raised (nothing in stock)',
    group: 'Indents',
    audience: 'customer',
    trigger: 'A confirmed request could not be covered by stock at all, so only an indent was raised.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'indentId', 'units'],
    sample: {
      subject: 'Indent PI-2026-000123 raised — 2 items (10 units)',
      body: sampleBody('Your request has been recorded as an indent.'),
      context: { ...SAMPLE_CTX, units: 10 },
    },
  },
  {
    key: 'indent.materialInward',
    label: 'Material inwarded against indent',
    group: 'Indents',
    audience: 'customer',
    trigger: 'Stock arrives for an open indent but could not be booked outright.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'reference'],
    sample: {
      subject: 'Material inwarded against your indent — 2 items',
      body: sampleBody('Material has arrived against your open indent.'),
      context: { ...SAMPLE_CTX, reference: 'GRN-0001' },
    },
  },
  {
    key: 'indent.autoBooked',
    label: 'Booking created from indent',
    group: 'Indents',
    audience: 'customer',
    trigger: 'Arriving stock covers indent lines, so a booking is raised (or stock allocated) automatically.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc, staff who placed it',
    placeholders: [...CUSTOMER, 'orderId'],
    sample: {
      subject: 'Booking BO-2026-000123 created — your indented stock is available',
      body: sampleBody('Items you were waiting on are back in stock and have been booked for you.'),
      context: SAMPLE_CTX,
    },
  },
  {
    key: 'indent.backInStock',
    label: 'Indent back in stock',
    group: 'Indents',
    audience: 'customer',
    trigger: 'An admin restores a back-ordered indent to the customer\'s Selection List.',
    recipients: 'Customer · Cc: customer\'s Cc list, company Cc',
    placeholders: [...CUSTOMER, 'skuCode', 'quantity', 'reference'],
    sample: {
      subject: 'Your indent 13134 is back in stock — confirm it now',
      body: sampleBody('An item that was out of stock is available again.', [['SKU', '13134'], ['Quantity', '6']]),
      context: { ...SAMPLE_CTX, skuCode: '13134', quantity: 6, reference: 'RES-0001' },
    },
  },

  // ── Selection list reminders ───────────────────────────────────────────
  {
    key: 'selection.reminder',
    label: 'Selection list reminder (day 5)',
    group: 'Selection list reminders',
    audience: 'customer',
    trigger: 'Daily job: lines still unconfirmed in a Selection List after 5 days.',
    recipients: 'Owner of the list · Cc: customer\'s Cc list, company Cc',
    placeholders: ['recipientName', 'customerName', 'itemCount'],
    sample: {
      subject: 'Reminder — Booking Awaiting Confirmation',
      body: sampleBody('You have items in your selection list that have not been confirmed.'),
      context: { ...SAMPLE_CTX, recipientName: 'Sample Customer', itemCount: 2 },
    },
  },
  {
    key: 'selection.finalReminder',
    label: 'Selection list final reminder',
    group: 'Selection list reminders',
    audience: 'customer',
    trigger: 'Daily job: Selection List lines that expire tomorrow.',
    recipients: 'Owner of the list · Cc: customer\'s Cc list, company Cc',
    placeholders: ['recipientName', 'customerName', 'itemCount'],
    sample: {
      subject: 'Final Reminder — Booking Expires Tomorrow',
      body: sampleBody('This is the final reminder to confirm your selection.'),
      context: { ...SAMPLE_CTX, recipientName: 'Sample Customer', itemCount: 2 },
    },
  },
  {
    key: 'selection.expired',
    label: 'Selection list auto-cancelled',
    group: 'Selection list reminders',
    audience: 'customer',
    trigger: 'Daily job: Selection List lines removed after 7 days unconfirmed.',
    recipients: 'Owner of the list · Cc: customer\'s Cc list, company Cc',
    placeholders: ['recipientName', 'customerName', 'itemCount'],
    sample: {
      subject: 'Booking Auto-Cancelled',
      body: sampleBody('Items in your selection list were removed after 7 days.'),
      context: { ...SAMPLE_CTX, recipientName: 'Sample Customer', itemCount: 1 },
    },
  },

  // ── Support team copies ─────────────────────────────────────────────────
  {
    key: 'booking.confirmed.support',
    label: 'Support copy: booking confirmed',
    group: 'Support team copies',
    audience: 'internal',
    trigger: 'Same event as "Booking confirmed"; the support team gets its own mail.',
    recipients: 'Support team',
    placeholders: [...CUSTOMER, 'orderId', 'indentId', 'totalConfirmed', 'totalPending'],
    sample: {
      subject: '[Support] Booking BO-2026-000123 confirmed — 24 units — Sample Customer',
      body: sampleBody('Sample Customer confirmed 24 unit(s).'),
      context: { ...SAMPLE_CTX, totalConfirmed: 24, totalPending: 0 },
    },
  },
  {
    key: 'indent.raised.support',
    label: 'Support copy: indent raised',
    group: 'Support team copies',
    audience: 'internal',
    trigger: 'Same event as "Indent raised".',
    recipients: 'Support team',
    placeholders: [...CUSTOMER, 'indentId', 'units'],
    sample: {
      subject: '[Support] Indent PI-2026-000123 raised by Sample Customer — 10 units',
      body: sampleBody('An indent was raised and needs procurement.'),
      context: { ...SAMPLE_CTX, units: 10 },
    },
  },
  {
    key: 'indent.materialInward.support',
    label: 'Support copy: material inwarded',
    group: 'Support team copies',
    audience: 'internal',
    trigger: 'Same event as "Material inwarded against indent".',
    recipients: 'Support team',
    placeholders: [...CUSTOMER, 'reference'],
    sample: {
      subject: '[Support] Material inwarded against Sample Customer\'s open indent — 2 line(s)',
      body: sampleBody('Material was inwarded against an open indent.'),
      context: { ...SAMPLE_CTX, reference: 'GRN-0001' },
    },
  },
  {
    key: 'indent.autoBooked.support',
    label: 'Support copy: booking auto-raised from indent',
    group: 'Support team copies',
    audience: 'internal',
    trigger: 'Same event as "Booking created from indent".',
    recipients: 'Support team',
    placeholders: [...CUSTOMER, 'orderId', 'units'],
    sample: {
      subject: '[Support] Booking BO-2026-000123 auto-raised from Sample Customer\'s indent — 10 units',
      body: sampleBody('A booking was raised automatically from an indent.'),
      context: { ...SAMPLE_CTX, units: 10 },
    },
  },

  // ── Security ────────────────────────────────────────────────────────────
  {
    key: 'auth.otp',
    label: 'Sign-in code (OTP)',
    group: 'Security',
    audience: 'internal',
    locked: true,
    trigger: 'Someone asks for a one-time sign-in code. Always sent — it cannot be switched off.',
    recipients: 'The person signing in',
    placeholders: ['name', 'code', 'minutes'],
    sample: {
      subject: 'Your sign-in code',
      body: '<p>Hi Sample User,</p><p>Your sign-in code is <strong style="font-size:20px;letter-spacing:3px;">123456</strong>. It expires in 10 minutes.</p>',
      context: { name: 'Sample User', code: '123456', minutes: 10 },
    },
  },

  // ── Alerts & reports ────────────────────────────────────────────────────
  {
    key: 'alert.inventory',
    label: 'Inventory alert',
    group: 'Alerts & reports',
    audience: 'internal',
    trigger: 'The alert engine raises an alert whose rule has email enabled (Inventory → Alerts).',
    recipients: 'Users in the alert rule\'s roles',
    placeholders: ['alertTitle', 'severity', 'alertId'],
    sample: {
      subject: '[Critical] Stock below critical level — 13134',
      body: sampleBody('An inventory alert was raised.'),
      context: { alertTitle: 'Stock below critical level — 13134', severity: 'Critical', alertId: 'ALT-0001' },
    },
  },
  {
    key: 'report.inventoryWeekly',
    // Switched on/off (and scheduled) in the Reports tab, not here.
    controlledBy: 'reports',
    label: 'Weekly inventory health report',
    group: 'Alerts & reports',
    audience: 'internal',
    trigger: 'Scheduled (see the Reports tab).',
    recipients: 'Report To / Cc (Reports tab)',
    placeholders: ['periodLabel'],
    sample: {
      subject: 'Weekly Inventory Health Report — week of 21 Dec 2026',
      body: sampleBody('The weekly inventory health report is attached.'),
      context: { periodLabel: 'week of 21 Dec 2026' },
    },
  },
  {
    key: 'report.historyWeekly',
    // Switched on/off (and scheduled) in the Reports tab, not here.
    controlledBy: 'reports',
    label: 'Weekly booking & indent history report',
    group: 'Alerts & reports',
    audience: 'internal',
    trigger: 'Scheduled (see the Reports tab).',
    recipients: 'Report To / Cc (Reports tab)',
    placeholders: ['periodLabel'],
    sample: {
      subject: 'Booking & Indent History — 14–20 Dec 2026',
      body: sampleBody('The weekly booking and indent history report is attached.'),
      context: { periodLabel: '14–20 Dec 2026' },
    },
  },
  {
    key: 'report.failure',
    label: 'Report delivery failure alert',
    group: 'Alerts & reports',
    audience: 'internal',
    trigger: 'A scheduled report could not be delivered after its retries.',
    recipients: 'Report failure alert address (Reports tab)',
    placeholders: ['reportName', 'periodLabel'],
    sample: {
      subject: 'Weekly report could not be delivered',
      body: sampleBody('A scheduled report could not be delivered.'),
      context: { reportName: 'weekly inventory health report', periodLabel: 'week of 21 Dec 2026' },
    },
  },
];

const BY_KEY = new Map(EMAIL_CATALOG.map((e) => [e.key, e]));

export const getCatalogEntry = (key) => BY_KEY.get(key) || null;
export const isKnownEmailKey = (key) => BY_KEY.has(key);

/** Booking lifecycle stage (utils/bookingLifecycle.js `key`) → email key. */
export const STATUS_EMAIL_KEYS = {
  'PO Received': 'booking.status.received',
  'Ready for Dispatch': 'booking.status.readyForDispatch',
  Dispatched: 'booking.status.dispatched',
  Delivered: 'booking.status.delivered',
};

export default { EMAIL_CATALOG, EMAIL_GROUPS, getCatalogEntry, isKnownEmailKey, STATUS_EMAIL_KEYS };
