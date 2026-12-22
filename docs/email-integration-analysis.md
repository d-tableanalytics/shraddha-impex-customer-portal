# Customer Portal — Email Integration: Analysis & Admin Settings Plan

_Analysis date: 22 Dec 2026 · Scope: `shraddha-impex-customer-portal` (backend + frontend) · No code was changed for this report._

---

## 1. Summary

- Every email in the Customer Portal goes through **one function**, `sendEmail()` in `backend/utils/mailer.js` (nodemailer over SMTP).
- There are **18 distinct emails** (13 customer-facing, 5 internal/system), sent from **~12 files**.
- **Almost everything is hardcoded:** subjects and HTML bodies are template strings inside JS files; the common header/footer is fixed in `mailer.js`; Cc lists, support mailbox, blocklist and report schedules come from `.env` with code defaults.
- **There is no global on/off per email.** The only switches that exist today are:
  1. a per-customer flag `preferences.emailNotifications` (API only — **no screen** sets it, and 3 emails ignore it);
  2. per-alert-type `emailEnabled` on inventory alert rules (has a UI: Inventory Alerts);
  3. `INVENTORY_REPORT_ENABLED` / `HISTORY_REPORT_ENABLED` in `.env` (needs a restart).
- Adding an **Admin → Email Settings** screen is very feasible because all mail funnels through `sendEmail()`. The plan in §6 adds a template key to each send, a DB-stored settings + template collection, and an admin UI — with defaults seeded from the current code so **nothing changes until an admin edits something**.

---

## 2. How email works today

```
 business event (confirm booking, raise PO, status change, cron job …)
        │
        ▼
 builder in a module / utils/*Mail.js  ──►  subject + HTML body (hardcoded template string)
        │                                    recipients: customer.email + Cc list
        ▼
 utils/mailer.js  sendEmail(to, subject, html, { cc, attachments, throwOnError })
        │  1. drop blocked To/Cc (utils/mailRecipients.js)
        │  2. de-dupe Cc against To
        │  3. no SMTP_HOST → print to console ("DEV MAIL SIMULATOR") and return true
        │  4. wrap body in the fixed shell (header "Shraddha Impex Portal Notification" + footer)
        ▼
 nodemailer transporter (SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS, From = EMAIL_FROM)
```

### 2.1 Building blocks

| Piece | File | What it does | Configurable today? |
|---|---|---|---|
| Transport + shell | `backend/utils/mailer.js` | nodemailer, `secure:false`, wraps every body in a fixed header/footer, logs/returns true/false | SMTP + From via `.env`; shell **hardcoded** |
| Recipient rules | `backend/utils/mailRecipients.js` | `COMPANY_CC` (company mailbox + always-Cc), `SUPPORT_TEAM`, blocklist | `.env`: `BOOKING_CC_EMAILS` (default `Contact@shraddhaimpex.net`), `ALWAYS_CC_EMAILS` (default `kinjal@shraddhaimpex.net`), `SUPPORT_TEAM_EMAILS`, `BLOCKED_EMAILS` (+2 addresses **hardcoded** in code) |
| Booking Cc | `backend/utils/bookingRecipients.js` | `bookingCc()` = customer's `bookingCcEmails` + `COMPANY_CC` + staff who placed the booking (`createdByEmail`) | per-customer `bookingCcEmails` (Customer Management) |
| Shared HTML helpers | `backend/utils/indentMail.js` (`esc`, `customerBlock`, `fmtDate`), `utils/bookingJourney.js` | escaping, customer details box, the booking "journey" tables | no |
| Customer opt-out | `User.preferences.emailNotifications` (`backend/models/User.js:15`) | when `false`, most customer mails are skipped | only via `PATCH /auth/me` — **no UI** |
| Delivery log | `BookingStatusEvent.notification` | status mails record sent/failed/skipped on the timeline | — |

### 2.2 Environment variables used by email

`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`, `BOOKING_CC_EMAILS`, `ALWAYS_CC_EMAILS`, `SUPPORT_TEAM_EMAILS`, `BLOCKED_EMAILS`, `SUPPORT_EMAIL`,
`INVENTORY_REPORT_*` (ENABLED, CRON, TIMEZONE, TO, CC, ALERT_TO, FORMAT, BRANDS, LOW/CRITICAL_THRESHOLD, MAX_EMAIL_ATTEMPTS),
`HISTORY_REPORT_*` (ENABLED, CRON, TIMEZONE, TO, CC, ALERT_TO, FORMAT, DAYS, PDF_MAX_ROWS, MAX_EMAIL_ATTEMPTS).

---

## 3. Catalogue of every email

**Legend** — _Opt-out_: respects the customer's `emailNotifications=false`. _Cc_: `bookingCc` = customer Cc list + company Cc + staff creator.

### 3.1 Customer-facing

| # | Proposed key | Email | Trigger | To / Cc | Subject (today) | Source | Opt-out |
|---|---|---|---|---|---|---|---|
| 1 | `booking.confirmed` | Booking confirmed (+ **support copy**) | Customer/desk confirms the Selection List and stock covers ≥1 line | Customer; Cc customer list + company Cc + creator. Support gets its own mail | `Booking {orderNumber} confirmed — {n} units` / `… ({n} units) — {m} on indent {indentId}`; support: `[Support] … — {name}` | `utils/indentMail.js` `sendBookingMails` ← `reservation.controller.js:1530` | ✅ (support always sent) |
| 2 | `indent.raised` | Indent raised, nothing in stock (+ **support copy**) | Confirm with zero stock → standalone indent | Same as #1 | `Indent {indentId} raised — {n} items ({units} units)`; support `[Support] Indent … raised by {name}` | `indentMail.js` `sendIndentRaisedMails` ← `reservation.controller.js:1517` | ✅ |
| 3 | `indent.materialInward` | Material inwarded against open indent (+ **support copy**) | Stock inward partly covers an open indent | Customer + support | `Material inwarded against your indent — {n} items` | `indentMail.js` `sendMaterialInwardMails` ← `indentAvailability.service.js:903` | ✅ |
| 4 | `indent.autoBooked` | Booking auto-created / stock allocated from indent | Inward fully covers indent lines | Customer; Cc customer list + company Cc + creator | `Booking {no} created — your indented stock is available` / `… — indented stock allocated` | `modules/inventory/indentAvailability.service.js:765` | ✅ |
| 5 | `indent.autoBooked.support` | Support notice of #4 | Same as #4 | Support team | `[Support] Booking {no} auto-raised from {name}'s indent — {units} units` | `indentMail.js` `sendAutoBookSupportMail` | n/a |
| 6 | `indent.backInStock` | Indent back in stock → Selection List | Admin restores a back-order | Customer; Cc customer list + company Cc | `Your indent {sku} is back in stock — confirm it now` | `modules/reservations/reservation.controller.js:666-681` | ❌ **ignores opt-out** |
| 7 | `booking.quantityUpdated` | Quantities changed by Sales Desk | Desk saves line edits (`PUT /sales/bookings/:id/items`) | Customer; `bookingCc` | `Quantities updated on your booking {orderId}` | `modules/sales/sales.controller.js:1450` (body `buildQuantityAmendedEmail` :391) | ✅ |
| 8 | `po.raised` | Purchase Order raised (**xlsx + pdf attached**) | Desk raises PO | Customer; `bookingCc` | `Your Purchase Order #{po} has been raised` (+ ` — items adjusted`) | `sales.controller.js:1913` (body `buildPoRaisedEmail` :307) | ✅ |
| 9 | `booking.status.*` (4) | Status update: Received / Ready for Dispatch / Dispatched / Delivered | Booking status changed | Customer; customer list + company Cc + creator | `Your {Booking\|Purchase Order} #{ref} has been {Received…}` | `utils/bookingStatusMail.js`, subjects in `utils/bookingLifecycle.js:28-57`, caller `orders/bookingStatus.service.js:136` | ✅ (logged on timeline) |
| 10 | `dispatch.partial` | Partial dispatch | A partial picklist is dispatched | Customer; Cc | built in `buildPartialDispatchMail` | `utils/partialDispatchMail.js` ← `sales/partialPicklist.service.js:695` | ✅ |
| 11 | `booking.cancelled` / `booking.expired` | Booking cancelled / expired | Manual cancel (`order.controller.js:1089`), PO-deadline expiry job (`poExpiryJob.js:177, 384`), indent-only booking ended (`utils/bookingEndNotice.js`) | Customer + creator (creator still told if customer opted out) | `Booking {orderId} Cancelled` / `… Expired` | `utils/bookingCancellationMail.js` | ✅ |
| 12 | `schedule.updated` | Delivery schedule update (+ attachments when tied to a booking) | Dispatch dates set on a booking (`order.controller.js:1598`) or indent expected dates set (`reservation.controller.js:534`) | Customer; Cc customer list + company Cc + creator | `Delivery Schedule Update — {what}` | `utils/deliverySchedule.js` + `utils/deliveryScheduleMail.js` | ❌ **ignores opt-out** |
| 13 | `selection.reminder1` / `selection.finalReminder` / `selection.expired` | Selection List: day-5 reminder, final reminder, auto-cancelled | Daily cron | List owner (customer or staff building it); Cc customer list + company Cc | `Reminder — Booking Awaiting Confirmation`, `Final Reminder — Booking Expires Tomorrow`, `Booking(s) Auto-Cancelled` | `modules/reservations/reservationExpiryJob.js:60-150` | ❌ **ignores opt-out** |

### 3.2 Internal / system

| # | Proposed key | Email | Trigger | Recipients | Configurable today | Source |
|---|---|---|---|---|---|---|
| 14 | `auth.otp` | Sign-in code | User requests OTP login | The user | Subject const `OTP_EMAIL_SUBJECT = 'Your sign-in code'` | `modules/auth/auth.controller.js:371`, body `utils/loginOtp.js:266` |
| 15 | `alert.inventory` | Inventory alert | Alert engine, `delivery: immediate` | Users in the rule's `notifyRoles` | ✅ `AlertRule.emailEnabled` per alert type (DB + UI) | `modules/inventory/alert.service.js:300-304` |
| 16 | `report.inventoryWeekly` | Weekly inventory health report (xlsx/pdf) | Cron (`INVENTORY_REPORT_CRON`, default Mon 08:00) | `INVENTORY_REPORT_TO` / `_CC` | `.env` only | `config/inventoryReport.js`, `modules/inventory/inventoryReport.job.js`, `utils/reportRun.js:120` |
| 17 | `report.historyWeekly` | Weekly booking history report | Cron (`HISTORY_REPORT_CRON`, default Mon 08:30) | `HISTORY_REPORT_TO` (default `support@shraddhaimpex.net`) / `_CC` | `.env` only | `config/historyReport.js`, `modules/orders/historyReport.job.js`, `historyReport.render.js:360` |
| 18 | `report.failure` | Report delivery failure alert | Report failed after retries | `*_REPORT_ALERT_TO` | `.env` only | `utils/reportRun.js:147` |

> In-app bell notifications (`notifyUser`, `sendNotification`) run alongside most of these, but they are **not email** and are out of scope.

---

## 4. What is hardcoded (the things an admin cannot change today)

1. **All subjects and bodies** — template literals spread across ~12 files (table §3). Changing wording means a code change + deploy.
2. **The email shell** — header text "Shraddha Impex Portal Notification", colour `#1a5b9e`, footer "This is an automated email…" (`mailer.js:93-103`).
3. **Sender fallback** — `"Shraddha Impex Portal" <no-reply@example.com>` if `EMAIL_FROM` is missing.
4. **Default recipients in code** — `Contact@shraddhaimpex.net` (company mailbox), `kinjal@shraddhaimpex.net` (always-Cc), `support@shraddhaimpex.net` (history report), and **two blocklisted addresses** in `mailRecipients.js:17-19`.
5. **Business wording/timings inside bodies** — e.g. "selection will expire in 7 days", day-5 reminder; PO deadline text.
6. **No per-email on/off** — the only way to stop an email is a code change (except alerts and the two reports).
7. **Report schedules and recipients** — `.env` + restart.

## 5. Gaps & inconsistencies found

| # | Finding | Impact |
|---|---|---|
| G1 | `preferences.emailNotifications` has **no UI** anywhere (no customer toggle, no admin toggle). | The opt-out exists but nobody can use it. |
| G2 | Emails #6, #12, #13 **do not check** the customer opt-out. | An opted-out customer still gets back-in-stock, schedule and reminder mails. |
| G3 | Cc is assembled by hand in several places instead of `bookingCc()` (status, cancellation, indent, schedule). | Same intent, slightly different code paths — a settings layer must cover all of them. |
| G4 | Most sends are fire-and-forget with only console logs; only status mails (#9) record delivery on a DB record. | No admin-visible email log / resend. |
| G5 | Recipient env vars are read **once at start-up** (module-level constants). | Any change needs a restart — a DB setting must be read at send time (with a short cache). |
| G6 | The portal shares MongoDB with the Employee Portal (ERP). | A new settings collection must be keyed by portal (`customer`) so the ERP is unaffected. |
| G7 | OTP email (#14) is security-critical. | It must **not** be switchable off (or the switch must be locked), otherwise users cannot sign in with a code. |

---

## 6. Plan — Admin "Email Settings"

### 6.1 Goals
- Admin can: switch **each email on/off**, edit **subject and body**, choose **who receives it** (customer / support copy / company Cc / creator Cc / extra addresses), edit **global settings** (sender name, company Cc, always-Cc, support team, blocklist, header/footer), configure **report schedules/recipients**, **preview** and **send a test**.
- **Zero behaviour change on day one**: defaults are seeded from today's code.
- SMTP credentials **stay in `.env`** (never stored in DB or shown in the UI).

### 6.2 Data model (new, backend)

**`EmailSetting`** — one document per portal (`portal: 'customer'`):
```js
{
  portal: 'customer',
  senderName: 'Booking Portal',          // From display name; address stays EMAIL_FROM
  companyCc: ['Contact@shraddhaimpex.net'],
  alwaysCc: ['kinjal@shraddhaimpex.net'],
  supportTeam: [...],
  blocked: [...],
  shell: { headerTitle, footerText, brandColor },
  masterSwitch: true,                    // kill-switch for all non-critical mail
  updatedBy, updatedAt, version
}
```

**`EmailTemplate`** — one document per email key from §3:
```js
{
  portal: 'customer',
  key: 'po.raised',
  label: 'Purchase Order raised',
  group: 'Booking' | 'Indent' | 'Dispatch' | 'Reminders' | 'Internal' | 'Reports',
  enabled: true,
  locked: false,                          // true for auth.otp — cannot be disabled
  recipients: { customer: true, supportCopy: false, companyCc: true, creatorCc: true, extra: [] },
  respectCustomerOptOut: true,
  subject: 'Your Purchase Order #{{poNumber}} has been raised',
  bodyHtml: '<p>Hi {{customerName}},</p> … {{journeyTable}} …',
  placeholders: ['customerName','orderId','poNumber','journeyTable','scheduleTable', …], // read-only, from code
  isCustomized: false,                    // false = using the code default
  updatedBy, updatedAt, version
}
```
Plus an **`EmailTemplateHistory`** (or reuse the `InventoryConfig` history pattern) so every change is audited and can be restored.

### 6.3 Template rendering (backend)
- New `utils/emailTemplates.js`:
  - `DEFAULT_TEMPLATES` — the current subjects/bodies moved into one registry, keyed as in §3 (this is the seed and the "Reset to default").
  - `renderTemplate(key, context)` — replaces `{{placeholder}}` with **HTML-escaped** values; **block placeholders** (`{{journeyTable}}`, `{{scheduleTable}}`, `{{linesTable}}`, `{{customerBlock}}`, `{{lifecycleStrip}}`) are inserted as pre-built safe HTML produced by today's helpers, so complex tables stay in code and the admin only moves them around.
  - Unknown placeholders render empty and are flagged in the editor.
- Body HTML from admins is **sanitised** on save (allow-list of tags/inline styles; no `<script>`, event handlers, remote JS).

### 6.4 One gate in the mailer
Add `sendTemplatedEmail(key, { to, context, cc, attachments, customer, rows })` that:
1. loads settings + template (cached ~60 s, cache cleared on save);
2. returns `{ state: 'skipped', reason: 'disabled by admin' }` if the template or master switch is off (never for `locked`);
3. applies `respectCustomerOptOut` uniformly (fixes **G2**);
4. builds To/Cc from the template's recipient toggles + global lists (replaces the module-level env constants — fixes **G5**, env values become the seed/fallback);
5. renders subject/body and calls the existing `sendEmail()`.

Each of the ~12 call sites in §3 is changed to pass its **key + context** instead of a prebuilt string. Order of work keeps the old builder as the default template, so output is byte-for-byte the same until edited.

### 6.5 API (backend)
| Method | Path | Permission |
|---|---|---|
| GET | `/api/v1/admin/email/settings` | `administration.email_settings.view` |
| PUT | `/api/v1/admin/email/settings` | `…edit` |
| GET | `/api/v1/admin/email/templates` (list + status) | `…view` |
| GET/PUT | `/api/v1/admin/email/templates/:key` | view / edit |
| POST | `/api/v1/admin/email/templates/:key/reset` | edit |
| POST | `/api/v1/admin/email/templates/:key/preview` (sample data → HTML) | view |
| POST | `/api/v1/admin/email/templates/:key/test` (send to the admin's own address) | edit |
| GET | `/api/v1/admin/email/templates/:key/history` | view |
| GET/PUT | `/api/v1/admin/email/reports` (schedule, recipients, enable) | view / edit |

All writes go through `auditLogger`.

### 6.6 RBAC
- New sub-module in `backend/config/moduleRegistry.js` under **Administration**: `email_settings` → label "Email Settings", path `/admin/email-settings`, `portals: [CUSTOMER]`, actions `view` / `edit` with keys `view_email_settings`, `manage_email_settings`.
- Mirror it in `frontend/src/utils/cellKeys.js` and the contract manifest (see the roles/permissions architecture notes — keep both portals' contract files in sync).
- Super Admin gets it by wildcard; nobody else until ticked in Roles & Permissions.

### 6.7 Admin UI (frontend)
New page `frontend/src/pages/Admin/Settings/EmailSettings.jsx`, route `/admin/email-settings` behind `<ModuleRoute module="administration" submodule="email_settings">`, plus a tile on `Admin.jsx`. Layout (same card/table style as Inventory Configuration):

1. **Notifications** tab — table grouped by Booking / Indent / Dispatch / Reminders / Internal / Reports:
   `Email | Who gets it | Last edited | On/Off toggle | Edit`. OTP row shows a lock.
2. **Template editor** (drawer or page per email):
   - Subject input with placeholder chips; body editor (simple rich-text or HTML + live preview side-by-side);
   - Placeholder list with descriptions (click to insert);
   - Recipient toggles (customer, support copy, company Cc, creator Cc, extra addresses);
   - "Respect customer opt-out" toggle;
   - Buttons: **Preview**, **Send test to me**, **Reset to default**, **Save**; history list with restore.
3. **General** tab — sender display name, company Cc, always-Cc, support team, blocklist, header title / footer / brand colour, master switch. SMTP shown **read-only** (host + "connected / not configured"), never the password.
4. **Reports** tab — weekly inventory & history report: on/off, day/time (cron builder), timezone, To/Cc, format, failure-alert address.
5. _(Optional, phase 4)_ **Email log** — last N sends with state (sent/failed/skipped + reason) and Resend.

Also (fixes **G1**): add a "Email notifications" switch on the customer's **Profile & Settings** page and in Customer Management edit, writing `preferences.emailNotifications`.

### 6.8 Phased delivery

| Phase | Scope | Risk |
|---|---|---|
| **1 — Foundation** | Models, `DEFAULT_TEMPLATES` registry (move current strings, no wording change), `sendTemplatedEmail`, settings cache; switch call sites one by one; unit tests asserting each rendered default equals today's output. | Medium (touches every mail path) — mitigated by snapshot tests. |
| **2 — On/Off + recipients** | API + Notifications tab + General tab; RBAC cell; opt-out made uniform (G2); customer opt-out UI (G1). | Low |
| **3 — Template editing** | Editor, placeholders, sanitiser, preview, test send, reset, history. | Medium (HTML safety) |
| **4 — Reports & log** | Move report config from `.env` to DB (env stays as fallback), runtime cron reschedule; email log + resend. | Medium (cron reschedule) |

### 6.9 Testing plan
- **Snapshot tests**: every default template renders exactly today's subject/body for fixed sample data (proves zero change).
- **Gate tests**: disabled template → skipped with reason; locked OTP cannot be disabled (API refuses); opt-out honoured for every customer-facing key; blocklist still applied.
- **Recipient tests**: toggles produce the expected To/Cc for each key; de-dupe still works.
- **Security tests**: sanitiser strips script/handlers; placeholders are escaped; non-admin gets 403 on all endpoints.
- **Frontend tests**: toggle saves, editor preview, reset, RBAC hides the tile/route.
- Manual: send test mail through the real SMTP to an internal mailbox for each template.

### 6.10 Risks & decisions needed from the business
1. Should **support copies** (#1–#3, #5) be switchable off, or always on? (Code comments say support copies are operational and should not follow the customer opt-out.)
2. Editor type: **rich-text (WYSIWYG)** for non-technical admins vs **HTML** with preview. Recommendation: rich-text for the text parts, with table blocks inserted as placeholders.
3. Should the **Employee Portal** get the same screen later? If yes, keep `portal` on every document from day one (already in the model above).
4. Keep `BLOCKED_EMAILS` in `.env` as a hard floor that the UI cannot remove? (Recommended — the two addresses were blocked for a reason.)
5. OTP email: lock completely, or allow editing text but not disabling? (Recommended: text editable, cannot be disabled.)
