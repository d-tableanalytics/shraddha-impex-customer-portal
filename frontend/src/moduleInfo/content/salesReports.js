/**
 * "About this module" documentation: Sales Desk and Reports.
 *
 * GENERATED from the module audit; edit the text here directly when a screen
 * changes. The code each statement was verified against is listed in
 * docs/module-documentation-map.md, not here, so no source paths ship to the
 * browser. `verified: false` items show as "Requires verification".
 */
export default [
  {
    "key": "sales.bookings",
    "portal": "customer",
    "paths": [
      "/sales",
      "/sales/bookings/:orderId"
    ],
    "title": "Sales Desk",
    "overview": {
      "what": "The internal desk where staff review every customer booking, correct it, price it, raise the Purchase Order (PO) that locks it, and move it through dispatch and delivery.",
      "why": "A booking holds stock for the customer. The desk turns that hold into a committed order within 7 days, or the system cancels it and returns the stock.",
      "users": [
        "Sales",
        "Admin",
        "Super Admin"
      ]
    },
    "functions": [
      {
        "title": "Pending PO / PO Generated tabs",
        "detail": "Lists all bookings from all customers and all brands. 'Pending PO' shows bookings still waiting for a PO and leaves out the ones that have ended — expired and cancelled bookings are not work the desk can action, and a PO cannot be raised on either. 'PO Generated' shows locked ones. 'All Bookings' still holds every one of them, cancelled included. The counts stay the same whichever tab is open."
      },
      {
        "title": "Search bookings",
        "detail": "Finds bookings by booking ID, SKU, PO number, company, customer name, shop number, or the SI Team member who placed it. Every one of them matches a whole value or part of one, in any case."
      },
      {
        "title": "Shop No. column",
        "detail": "The customer's shop, as the booking recorded it. Where a booking recorded none, it falls back to the shop number on the customer's master record; a dash means neither has one."
      },
      {
        "title": "Cancelled bookings",
        "detail": "A cancelled booking stays on the desk and its PO Status column reads a red 'Cancelled'; one the 7-day deadline closed reads an amber 'PO Expired' instead, so a decision somebody took is never mistaken for a deadline that simply passed. Hover either for who or what closed it and when. Opening it offers no Cancel booking button, and the server refuses a second cancellation in any case."
      },
      {
        "title": "Booking page",
        "detail": "Clicking a booking — a row, or the eye icon — opens a page of its own at /sales/bookings/<booking id>, not a panel over the desk. Everything the desk does to a booking is there: customer and Shop No., lines, Customer Pricing, Raise PO, allocations, the indent, status and cancellation, with exactly the permissions you had before. 'Back to Sales Desk' returns to the list as you left it — same tab, same search — and the address can be bookmarked or sent to a colleague."
      },
      {
        "title": "SI Team column",
        "detail": "Shows the staff member who placed the booking on the customer's behalf. If it is empty, the customer booked it themselves."
      },
      {
        "title": "Download Excel / PDF",
        "detail": "Exports the bookings on screen, or the lines of one booking, as Excel or PDF."
      },
      {
        "title": "Edit lines (before PO)",
        "detail": "Change quantities, swap a SKU, add or remove lines. The quantity you type is the line total. Any part that stock cannot cover moves to the booking's indent."
      },
      {
        "title": "Rearrange lines",
        "detail": "Drag lines into the same order as the customer's own PO. Only the order changes, not the quantities."
      },
      {
        "title": "Raise PO (Confirm & Lock PO)",
        "detail": "Opens a form with customer name, phone, location, addresses, shop number, GST, vendor code, PO date, payment term, promise date, delivery schedule date and price type. Leave the PO number blank and the system creates one (PO-YEAR-number). Confirming locks the booking."
      },
      {
        "title": "Customer Pricing (capability: Customer Pricing)",
        "detail": "Staff with the 'View Pricing' permission see four price tiers (Venus Automation, Trader, End User, MSIL) and the total for each. They can pick a tier, clear it, or type rates by hand ('No pricing' + manual rates). The server looks up the rate, so the browser cannot set a price. The price can still be changed after the PO is raised."
      },
      {
        "title": "Changing the price schedule (capability: Customer Pricing, edit)",
        "detail": "The tier prices themselves are not changed here. They are changed in Inventory Master → Update Stock → Pricing, or with the SKU Pricing import. That needs the 'Manage Pricing' permission."
      },
      {
        "title": "Edit Details (Admin)",
        "detail": "Corrects customer and order details after submission (name, phone, email, location, shop number, GST, PO number, PO date, vendor code, addresses, payment term, remarks, promise date). Only changed fields are sent."
      },
      {
        "title": "Select Customer (inside Edit Details)",
        "detail": "Moves the booking to a different customer account. Its open indent lines and status timeline move with it, and the new customer's details are copied onto the booking."
      },
      {
        "title": "Booking status",
        "detail": "Moves the whole booking through Booking Received → Ready for Dispatch → Dispatched → Delivered. The customer gets one email per real change."
      },
      {
        "title": "Delivery schedule",
        "detail": "Sets the expected date per SKU line and emails the customer the schedule."
      },
      {
        "title": "Cancel booking",
        "detail": "Cancels the booking for the customer, returns its stock and cancels its open indent. Customers cannot do this themselves."
      },
      {
        "title": "Cancel an inward allocation",
        "detail": "Cancels stock that arrived against this booking's indent. The record is kept as Cancelled, and the stock and the indent are restored."
      },
      {
        "title": "Tata partial dispatch (capability: generate_partial_picklist)",
        "detail": "A Tata customer's booking reserves its full quantity once, at booking. Its drawer shows two tables: Original Booking (every SKU as booked, with booked, confirmed, on-picklist, dispatched, remaining and unallocated quantities; the booked quantities never change) and Partial Dispatches (one row per SKU on each picklist: reference, quantity, dispatch date, status, View / Download picklist). Booking never creates a picklist or dispatches anything by itself, even when every unit is in stock. '+ Create Partial Dispatch' in the Partial Dispatches table's header (enabled once the PO is raised) carves a piece of it off to dispatch on its own requested date. Each picklist is 'Partial Dispatch N' with its own status and pick list, and can be edited (quantity, date, remarks) or cancelled while it is still at Booking Received. None of this moves stock or changes available-for-sale: the units left inventory when the PO was raised. Cancelling a picklist returns its units to this booking for another picklist, never to general stock. The booking becomes Dispatched / Delivered only when every unit of the ORIGINAL booking has gone out — including any still awaited on its indent — not when the picklists so far are done. Cancelling the booking releases only what has not been dispatched. A partial picklist only moves forward; a missed dispatch date is flagged Overdue and nothing is released for it. Moving a picklist's status needs manage_orders, a separate permission from generating it. Marking a picklist Dispatched emails the customer once for that dispatch (its reference, date and SKUs, with each SKU's booked, dispatched-now, total-dispatched and remaining quantities, and how much of the whole booking has gone out); creating, editing, cancelling or readying one emails nobody. The last dispatch's email says the booking is fully dispatched, so the booking's own Dispatched email is not sent on top of it. If the email cannot be sent, the dispatch still stands and admins are alerted."
      },
      {
        "title": "Ready to Dispatch and Dispatched (every customer type)",
        "detail": "Two tables in every booking's drawer. READY TO DISPATCH lists every allocated entry marked Ready for Dispatch — the booking status for stock reserved at booking time, an inward allocation's own status, or a Tata partial dispatch's own status — with SKU, product, booked, allocated, ready and pending quantities, the arrival and its status. One picklist covers the whole table (View picklist / Download in the table header, every row's ready quantity on one document); there is no separate generate step. Tick rows, enter a dispatch quantity for each (partial quantities are fine) and press Dispatch with the actual dispatch date (never in the future): those quantities move to DISPATCHED at once, one dispatch per arrival by default, each under its own picklist number (BO-…-PLn). Dispatch needs the PO, and the same units can never be dispatched twice. DISPATCHED keeps every dispatch for reference: date, picklist number with View / Download, arrival, quantity and what the line still had to dispatch after it; each can later be marked Delivered. When every unit of an allocation has gone out this way, the allocation itself moves to Dispatched. None of this moves stock: the units left inventory when the PO was raised. Once a booking has a dispatch it stays open until every booked unit has gone out (its whole-booking Dispatched / Delivered is refused until then) and then moves on by itself with the usual customer email; cancelling it releases only what has not been dispatched. Needs manage_orders."
      },
      {
        "title": "Tata Dispatches tab",
        "detail": "Every Tata (partial-dispatch) booking and its picklists on one screen, read-only: booked, dispatched, on picklists, unallocated and pending-indent quantities per booking, the next dispatch date, and overdue / due today / due in 7 days counts. Filter by booking state (Open, Completed, All), picklist status, requested dispatch date range, overdue only and search; switch between Bookings and Picklists, and export what is shown to Excel. Clicking a row opens the booking, where every action is taken."
      },
      {
        "title": "Standalone Indents table",
        "detail": "Directly under Booking Items, and only when there is something to show. Lists the materials stock could not cover AT ALL — no confirmed quantity, so no row in Booking Items and nothing about them anywhere else on the screen. Columns: Booking ID, Indent ID, SKU / Product Code, Product Name, Indent Quantity and Status, plus the rate for a reader with view_pricing. Held MSIL lines carry their Convert / Cancel decision here."
      },
      {
        "title": "Indent section (partial shortfalls)",
        "detail": "Below the allocations, the shortfall on lines that ARE in Booking Items above, as live reservations rather than the quantity frozen on the booking at confirmation — the two diverge as soon as stock arrives and auto-books part of the indent. Standalone lines are not repeated here: the two tables partition the booking's open indent, so no material is counted twice."
      },
      {
        "title": "Edit or withdraw a Pending Indent line",
        "detail": "The pencil and bin on each row of the Indents table. Change the line SKU, change its quantity, or withdraw it — the same three things the booked lines allow, on the half of the booking stock could not cover. Works on both kinds of row: a Standalone line (no row in Booking Items) and a Partial one (the shortfall on a line that is up there). Needs edit_booking_pre_po; one row is open at a time, and each is saved on its own. NO STOCK MOVES, in any direction: a pending indent holds none, so raising a quantity reserves nothing even when stock is free, and withdrawing a line adds nothing back to available inventory. Arriving stock is still allocated by Indent Stock Assignment and the automatic pass. Unlike every other amendment, the PO lock does not apply — the indent is what the PO could not cover and stays open across it. Every change is recorded in the Activity Log and on the booking timeline, with the old and new SKU, the old and new quantity and who made it; a SKU replacement is findable under both codes. Withdrawing the last line of a booking that is nothing but an indent closes that booking and takes it off the desk."
      },
      {
        "title": "MSIL Supply Date and held indents",
        "detail": "Sets the date an MSIL customer needs the goods by. Indent stock that arrives too late is held, and the desk chooses Convert (add it to the booking) or Cancel."
      },
      {
        "title": "Picklist",
        "detail": "Opens a picklist preview for the warehouse and downloads it as a PDF. It uses the box numbers and saved prices."
      },
      {
        "title": "Action → Booking History",
        "detail": "A read-only timeline of the booking: created, indent raised, stock allocated, PO raised, status changes and later edits, with who did each one and where. Filters: All, Booking & PO, Indents, Allocations, Status, Updates."
      }
    ],
    "connections": [
      {
        "module": "Inventory Master",
        "key": "inventory.master",
        "why": "Every desk edit, PO and cancellation moves stock between 'available for sale' and 'booked'.",
        "data": "Available and booked quantities per SKU",
        "direction": "one-way",
        "trigger": "Line edit, Raise PO, cancel, 7-day auto-cancel",
        "verified": true
      },
      {
        "module": "Stock Ledger",
        "key": "inventory.ledger",
        "why": "Each stock movement from the desk is also written as a ledger entry, tagged with where it came from (sales-desk-edit, po-raise, booking-cancel, po-settlement).",
        "data": "Stock movement records with the booking ID and the staff member",
        "direction": "one-way",
        "trigger": "Any stock move from the desk or the PO job",
        "verified": true
      },
      {
        "module": "Booking History (customer)",
        "key": "customer_portal.booking_history",
        "why": "The customer sees the same booking: its quantities, PO number, status and status timeline.",
        "data": "Booking lines (shared records), status timeline events",
        "direction": "one-way",
        "trigger": "Any desk change; status changes add timeline events",
        "verified": true
      },
      {
        "module": "Indent History (customer)",
        "key": "customer_portal.indent_history",
        "why": "If a desk edit asks for more than stock covers, the extra goes on the booking's indent (PI-number). Cancelling or auto-cancelling closes the indent.",
        "data": "Indent lines (quantity, status)",
        "direction": "one-way",
        "trigger": "Quantity edit beyond stock, cancel, auto-cancel, Select Customer move",
        "verified": true
      },
      {
        "module": "Indent Stock Assignment",
        "key": "inventory.indent_assignment",
        "why": "Stock that arrives against an indent is allocated to bookings there. The desk shows and can cancel those allocations, and decides on held MSIL indents. A conversion made anywhere - the automatic pass when stock arrives, that screen, or Convert here - is broadcast as 'indent:converted', and an open Sales Desk re-reads on it: the booked and pending figures, the Indents table and the pick list follow without a page reload. A booking with unsaved edits or an open dialog is not replaced underneath you; it shows a notice with a Refresh button instead.",
        "data": "Inward allocations on booking lines",
        "direction": "two-way",
        "trigger": "Allocation runs; Cancel allocation; Convert/Cancel held indent",
        "verified": true
      },
      {
        "module": "Customer Management",
        "key": "administration.customers",
        "why": "Select Customer only accepts active customer accounts that have access to the booking's brand. The customer's CC list and email settings decide who gets booking emails.",
        "data": "Customer account, brand access, CC emails, notification preference",
        "direction": "one-way",
        "trigger": "Edit Details customer change; every booking email",
        "verified": true
      },
      {
        "module": "Audit log",
        "key": null,
        "why": "Every desk action is written to the shared audit log that the Employee Portal also reads.",
        "data": "'PO Generated', 'Booking Edited (Sales)', 'Booking Priced', 'Booking Details Edited', 'Booking Status Updated', 'Booking Auto-Cancelled (No PO)'",
        "direction": "one-way",
        "trigger": "Each desk action and the PO job",
        "verified": true
      }
    ],
    "impacts": [
      {
        "action": "Raising the PO",
        "effect": "The booking locks. Reserved stock is permanently taken out of inventory (total and booked both drop). Box numbers are refreshed from the product master. The customer gets an in-app notice and an email with the new PO number, the booking table, the delivery schedule and Excel/PDF attachments. The SI Team creator is copied.",
        "kind": "multi",
        "verified": true
      },
      {
        "action": "Changing a quantity before the PO",
        "effect": "Stock is reserved or released in the same step. Any shortfall goes to the indent. The customer is emailed 'Quantities updated on your booking' with a Change column, and gets an in-app notice when part of a line moves to indent.",
        "kind": "automatic",
        "verified": true
      },
      {
        "action": "No PO within 7 days",
        "effect": "An hourly job cancels the booking, returns the stock, closes its indent, adds 'Cancelled' to the customer's timeline, notifies the customer and the admins, and emails the customer. The returned stock can then fill other customers' waiting indents automatically.",
        "kind": "automatic",
        "verified": true
      },
      {
        "action": "Changing booking status",
        "effect": "Every line moves together. One timeline event is recorded, the customer gets one email and an in-app notice, and admins are alerted if the email fails. The email can be resent from the timeline.",
        "kind": "automatic",
        "verified": true
      },
      {
        "action": "Select Customer in Edit Details",
        "effect": "The booking, its open indent lines and its status timeline move to the new customer's portal. The old customer no longer sees it.",
        "kind": "multi",
        "verified": true
      },
      {
        "action": "Changing the price after the PO",
        "effect": "Only the saved rates change. Stock and lock are untouched. The audit entry records the old and new tier but no amounts.",
        "kind": "historical",
        "verified": true
      }
    ],
    "rules": [
      {
        "title": "Who reaches the desk",
        "detail": "Needs the 'View All Bookings' permission. Sales holds it, and Admin/Super Admin get it through full access. Customers, Import Team, Warehouse, Inventory Manager and Management do not.",
        "kind": "permission",
        "verified": true
      },
      {
        "title": "Editing lines",
        "detail": "Needs 'Edit Booking (Pre-PO)'. Held by Sales. A line cannot go below the units already allocated to it, cannot have the same SKU twice, and must keep at least one line.",
        "kind": "validation",
        "verified": true
      },
      {
        "title": "Raising the PO",
        "detail": "Needs 'Raise PO'. Held by Sales. A typed PO number must be unique across bookings. A cancelled booking cannot get a PO, and neither can one past its 7-day deadline — the Raise PO button disappears and the booking has to be placed again against today's stock. The delivery date cannot be in the past.",
        "kind": "validation",
        "verified": true
      },
      {
        "title": "PO lock",
        "detail": "Once the PO exists, lines are frozen. Only a role with 'Override PO Lock' can change them. Sales deliberately does not have it, so Sales cannot reopen a booking it locked. Only Admin/Super Admin have it.",
        "kind": "permission",
        "verified": true
      },
      {
        "title": "Edit Details is Admin-only",
        "detail": "Edit Details and Select Customer need 'Override PO Lock'. The new customer must be an active customer account with access to the booking's brand, and MSIL and standard customers cannot be swapped.",
        "kind": "permission",
        "verified": true
      },
      {
        "title": "7-day PO deadline",
        "detail": "A booking without a PO 7 × 24 hours after its booking date is cancelled automatically and its reserved stock goes back into available inventory. The job checks every hour. Its open Pending Indent is closed at the same time, marked 'Expired' rather than 'Cancelled' so a deadline is never mistaken for somebody's decision — an indent holds no stock, so closing it adds nothing to physical inventory. A booking made ENTIRELY of a pending indent expires on the same clock: nothing was reserved against it, so nothing is released, and only the request is closed.",
        "kind": "expiry",
        "verified": true
      },
      {
        "title": "No PO once the deadline has passed",
        "detail": "The deadline is checked against the clock, not against the job. A booking 7 days and 1 hour old cannot take a PO even though the hourly run has not reached it yet and its stock still shows as reserved. Those units are forfeit, and on a busy SKU they are often somebody else's within the hour — a PO raised over the top would commit stock that has been promised twice. Nobody can override this: the way forward is a new booking priced against stock as it stands today.",
        "kind": "expiry",
        "verified": true
      },
      {
        "title": "Expired Bookings tab",
        "detail": "Bookings nobody raised a PO for in 7 days have their own tab and have left 'Pending PO', which is for work the desk can still action. They stay in 'All Bookings' and keep their full history — nothing is deleted — and each row's PO Status reads 'PO Expired' so it is never mistaken for a cancellation somebody decided on. A booking already past its deadline reads 'PO Expired' straight away, before the hourly job reaches it, and the PO Deadline column reads 'Expired' rather than 'Overdue' — the deadline is not one a booking can be late for and still meet. Hover it: until the job has run it says the stock is released at the next settlement run, not that it already has been.",
        "kind": "expiry",
        "verified": true
      },
      {
        "title": "Status, schedule and cancel",
        "detail": "Need 'Manage Orders'. Held by Sales (since 2026-10-19). To cancel, use 'Cancel booking', because setting the status to Cancelled is refused.",
        "kind": "permission",
        "verified": true
      },
      {
        "title": "Seeing and choosing prices",
        "detail": "Needs 'View Pricing'. Held by Sales only, plus Admin/Super Admin. Without it, booking data arrives with no money at all. Changing the tier prices needs 'Manage Pricing' (Sales, Inventory Manager, Management, Import Team).",
        "kind": "permission",
        "verified": true
      },
      {
        "title": "Held MSIL indent decision",
        "detail": "Convert/Cancel needs both 'View All Bookings' and 'Assign Indent Stock'.",
        "kind": "permission",
        "verified": true
      }
    ],
    "steps": [
      "Open Sales Desk from the sidebar.",
      "Stay on 'Pending PO' and search for the booking.",
      "Click it to open the booking's own page, and check or correct the lines against the customer's PO.",
      "Rearrange the lines to match the PO if needed, then save.",
      "Click Raise PO, fill in the details, delivery date and price type, then press Confirm & Lock PO.",
      "Move the status forward (Ready for Dispatch, Dispatched, Delivered) as the goods move.",
      "The customer sees the result in Booking History, and the booking moves to the 'PO Generated' tab."
    ],
    "warnings": [
      {
        "title": "Raising the PO cannot be undone by Sales",
        "detail": "It locks the booking and takes the stock out of inventory. Only Admin can change it afterwards.",
        "severity": "irreversible"
      },
      {
        "title": "Bookings expire after 7 days",
        "detail": "Without a PO, the booking is cancelled and its stock is released automatically. Cancelling does not reopen its indent.",
        "severity": "irreversible"
      },
      {
        "title": "Every edit emails the customer",
        "detail": "Quantity edits, the PO, status changes and schedules all send customer email. Check before saving.",
        "severity": "warning"
      },
      {
        "title": "Select Customer moves the booking",
        "detail": "The previous customer immediately loses sight of the booking and its open indent.",
        "severity": "warning"
      }
    ],
    "unverified": [
      "The server sends a 'booking-updated' (and 'po-generated') live signal after edits, but no screen in the Customer Portal listens for those two. An open Sales Desk does not refresh after someone else's edit or PO until reloaded. (Indent conversions are different: 'indent:converted' IS listened for — see below.) Requires verification if the Employee Portal listens.",
      "No WhatsApp message was found for any Sales Desk action. Only email and in-app notifications were traced.",
      "Whether raising the PO starts an O2D (FMS) order automatically was not traced. No such call was found in the PO code."
    ]
  },
  {
    "key": "reports.operational",
    "portal": "customer",
    "paths": [
      "/reports"
    ],
    "title": "System Reports",
    "overview": {
      "what": "A placeholder page titled 'System Reports'. It shows a 'Bookings Processed' card and a 'Top Selling Products' list.",
      "why": "Intended for operational reporting. All figures on it are currently fixed sample numbers, not live data.",
      "users": [
        "Admin",
        "Super Admin"
      ]
    },
    "functions": [
      {
        "title": "Bookings Processed card",
        "detail": "Shows a fixed sample figure (1,284, +8.2%). It is not read from any booking."
      },
      {
        "title": "Top Selling Products",
        "detail": "Shows four fixed sample products with unit bars. It is not read from inventory or orders."
      }
    ],
    "connections": [],
    "impacts": [],
    "rules": [
      {
        "title": "Hidden from the sidebar",
        "detail": "The menu entry is hidden on purpose until the page shows real data. It can only be reached by typing /reports.",
        "kind": "permission",
        "verified": true
      },
      {
        "title": "Admin only, despite the permission",
        "detail": "The route checks 'View Reports' (held by Sales, Inventory Manager and Management), but the page itself sends anyone who is not Admin or Super Admin back to the home page.",
        "kind": "permission",
        "verified": true
      }
    ],
    "steps": [
      "Sign in as Admin or Super Admin.",
      "Type /reports in the address bar. There is no menu link.",
      "Read the page as a preview only. The numbers are samples.",
      "For real figures, use the Inventory Dashboard, Inventory Health or the Sales Desk exports."
    ],
    "warnings": [
      {
        "title": "Numbers are not real",
        "detail": "Every figure on this page is sample data written into the screen. Do not use it for decisions.",
        "severity": "warning"
      }
    ],
    "unverified": [
      "The weekly booking & indent history email report is a separate job and is not shown on this page."
    ]
  }
];
