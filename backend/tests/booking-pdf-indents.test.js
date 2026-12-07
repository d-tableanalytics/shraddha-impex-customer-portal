/**
 * THE BOOKING DOCUMENT CARRIES THE INDENT AS WELL AS THE BOOKING.
 *
 * A confirmation produces up to two things — the units stock covered, which
 * become Order rows, and the units it did not, which become reservations under
 * the booking's own indent number. The delivery-schedule document a customer is
 * emailed (body table, .xlsx and .pdf) carried only the first, so:
 *
 *   • a customer whose booking was half short filed a PDF that silently omitted
 *     half of what they had ordered, and
 *   • a customer stock covered NONE of got no document at all, because
 *     `buildBookingScheduleDoc` returned null when there were no Order rows.
 *
 * The three shapes a confirmation can take are therefore the three cases here —
 * booked only, indent only, and both — plus the two properties that make the
 * split trustworthy: the quantities are right, and no unit appears twice.
 *
 * A REAL DATABASE, because the relationship under test IS a database one: the
 * indent is found by `PI-` for `BO-` across two collections, filtered to the
 * open statuses, and nothing about that can be exercised against a mock.
 */

import test, { before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import Order from '../models/Order.js';
import Reservation from '../models/Reservation.js';
import User from '../models/User.js';
import { ProductKoken } from '../models/Product.js';
import { buildBookingScheduleDoc, buildScheduleMailParts } from '../utils/deliverySchedule.js';
import {
  scheduleColumns, indentColumns, hasIndentSection, scheduleTableHtml,
  BOOKED_HEADING, INDENT_HEADING,
} from '../modules/orders/deliverySchedule.render.js';
import { startTestMongo, stopTestMongo, clearCollections } from './helpers/mongo.js';

const require = createRequire(import.meta.url);

const ORDER_ID = 'BO-2026-000777';
const INDENT_ID = 'PI-2026-000777';
const PO = '7000099001';

const makeCustomer = (over = {}) => User.create({
  email: `pdf${Math.random().toString(36).slice(2, 8)}@example.com`,
  password: 'x',
  user: 'Contact Person',
  company: 'Sharma Group',
  customerName: 'Sharma Traders',
  customerCategory: 'MSIL',
  role: 'Customer',
  ...over,
});

/** One CONFIRMED line of the booking — units stock covered. */
const bookedLine = (user, over = {}) => Order.create({
  orderId: ORDER_ID,
  brand: 'Koken',
  user,
  skuCode: 'SKU-BOOKED',
  msilCode: 'MA-BOOKED',
  requestedQty: 30,
  bookedQty: 30,
  confirmedQty: 30,
  status: 'PO Received',
  poNumber: PO,
  poGeneratedAt: new Date('2026-09-01T06:00:00Z'),
  poDate: new Date('2026-09-01T06:00:00Z'),
  ...over,
});

/** One line of the SAME booking's indent — units stock could not cover. */
const indentLine = (customerId, productId, over = {}) => Reservation.create({
  reservationId: `RSV-${Math.random().toString(36).slice(2, 10)}`,
  customerId,
  productId,
  reservedBy: customerId,
  indentNumber: INDENT_ID,
  poNumber: PO,
  skuCode: 'SKU-SHORT',
  msilCode: 'MA-SHORT',
  quantity: 18,
  status: 'Pending',
  expiryDate: new Date('2027-01-01T00:00:00Z'),
  ...over,
});

const sku = (skuCode, msilCode) => ProductKoken.create({
  skuCode, msilCode, availableForSale: 0, totalAvailableQuantity: 0, bookedQuantity: 0,
});

before(async () => { await startTestMongo(); });
after(async () => { await stopTestMongo(); });
beforeEach(async () => { await clearCollections(); });

/* ── The three shapes a confirmation can take ─────────────────────────────── */

describe('the shape of the document', () => {
  test('SUCCESSFUL ITEMS ONLY — unchanged: one table, no indent section', async () => {
    const customer = await makeCustomer();
    await bookedLine(customer._id, { lineSeq: 0 });

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.equal(doc.indentLines.length, 0);
    assert.equal(doc.totals.indentQty, 0);
    assert.equal(hasIndentSection(doc), false);

    // The ordinary booking's document must look EXACTLY as it always has: a
    // heading over a lone table invites "where is the other one?".
    const html = scheduleTableHtml(doc);
    assert.ok(!html.includes(BOOKED_HEADING), 'no section heading on a one-table document');
    assert.ok(!html.includes(INDENT_HEADING));
  });

  test('INDENTS ONLY — a document is produced where there used to be none', async () => {
    const customer = await makeCustomer();
    const p = await sku('SKU-SHORT', 'MA-SHORT');
    await indentLine(customer._id, p._id);

    // No Order row exists at all: the confirmation fulfilled nothing.
    assert.equal(await Order.countDocuments({ orderId: ORDER_ID }), 0);

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.ok(doc, 'an indent-only booking still has a schedule to send');
    assert.equal(doc.lines.length, 0);
    assert.equal(doc.indentLines.length, 1);
    assert.equal(doc.totals.qty, 0);
    assert.equal(doc.totals.indentQty, 18);

    // The customer is named from the RESERVATION, since there is no order row
    // to read an owner off.
    assert.equal(doc.customer.name, 'Sharma Traders');
    assert.equal(doc.customer.company, 'Sharma Group');

    const html = scheduleTableHtml(doc);
    assert.ok(html.includes(INDENT_HEADING));
    // The empty booked table is omitted rather than printed empty above a full
    // indent — it would state the same thing twice, the second time wrongly.
    assert.ok(!html.includes(BOOKED_HEADING));
  });

  test('BOTH — two labelled sections, and the quantities stay apart', async () => {
    const customer = await makeCustomer();
    const p = await sku('SKU-SHORT', 'MA-SHORT');
    await bookedLine(customer._id, { lineSeq: 0 });
    await indentLine(customer._id, p._id);

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.equal(doc.lines.length, 1);
    assert.equal(doc.indentLines.length, 1);

    // THE WHOLE POINT: the indent is NOT added to the quantity the purchase
    // order commits. A document whose own total disagreed with the PO beside it
    // is worse than one that omitted the indent.
    assert.equal(doc.totals.qty, 30);
    assert.equal(doc.totals.indentQty, 18);

    const html = scheduleTableHtml(doc);
    assert.ok(html.includes(BOOKED_HEADING));
    assert.ok(html.includes(INDENT_HEADING));
    assert.ok(html.includes('SKU-BOOKED'));
    assert.ok(html.includes('SKU-SHORT'));
  });
});

/* ── No unit, and no line, is counted twice ───────────────────────────────── */

describe('no duplication between the sections', () => {
  test('a PARTLY covered SKU shows its confirmed units booked and its shortfall indented', async () => {
    // The trap: one SKU, two records. 30 confirmed on the order row, 18 still
    // open on the reservation. They are DIFFERENT UNITS of the same line, so
    // both belong on the document — but 48 must never appear anywhere.
    const customer = await makeCustomer();
    const p = await sku('SKU-BOOKED', 'MA-BOOKED');
    await bookedLine(customer._id, { lineSeq: 0, confirmedQty: 30, bookedQty: 48, pendingQty: 18 });
    await indentLine(customer._id, p._id, { skuCode: 'SKU-BOOKED', msilCode: 'MA-BOOKED', quantity: 18 });

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.equal(doc.lines.length, 1, 'one booked line');
    assert.equal(doc.indentLines.length, 1, 'one indent line');
    assert.equal(doc.lines[0].qty, 30);
    assert.equal(doc.indentLines[0].qty, 18);
    assert.equal(doc.totals.qty, 30, 'the booked total is the confirmed units alone');
    assert.equal(doc.totals.indentQty, 18);

    // The SKU appears once per section, never twice in one.
    const html = scheduleTableHtml(doc);
    assert.equal((html.match(/SKU-BOOKED/g) || []).length, 2);
  });

  test('a CLOSED indent line is not on the document — nobody is waiting for it', async () => {
    const customer = await makeCustomer();
    const p = await sku('SKU-SHORT', 'MA-SHORT');
    await bookedLine(customer._id, { lineSeq: 0 });
    // Confirmed: stock arrived and it became a booking. Cancelled: it went away.
    await indentLine(customer._id, p._id, { status: 'Confirmed' });
    await indentLine(customer._id, p._id, { status: 'Cancelled', skuCode: 'SKU-GONE' });

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.equal(doc.indentLines.length, 0);
    assert.equal(hasIndentSection(doc), false);
  });

  test("another booking's indent is never pulled in", async () => {
    const customer = await makeCustomer();
    const p = await sku('SKU-SHORT', 'MA-SHORT');
    await bookedLine(customer._id, { lineSeq: 0 });
    await indentLine(customer._id, p._id, { indentNumber: 'PI-2026-000999', skuCode: 'SKU-OTHER' });

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.equal(doc.indentLines.length, 0);
    assert.ok(!scheduleTableHtml(doc).includes('SKU-OTHER'));
  });
});

/* ── The columns the indent carries, and the ones it must not ─────────────── */

describe('the indent table', () => {
  test('carries quantity and status, and NOT the dispatch columns', async () => {
    const customer = await makeCustomer();
    const p = await sku('SKU-SHORT', 'MA-SHORT');
    await bookedLine(customer._id, { lineSeq: 0 });
    await indentLine(customer._id, p._id);

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    const headers = indentColumns(doc).map((c) => c.header);

    assert.ok(headers.includes('QTY ON INDENT'));
    assert.ok(headers.includes('STATUS'));
    assert.ok(headers.includes('EXPECTED ON'));
    // Nothing has been procured, so there is nothing to dispatch and no date to
    // dispatch it on. An always-empty column reads as a rendering failure.
    assert.ok(!headers.includes('QTY DISPATCH'));
    assert.ok(!headers.includes('DISPATCH DATE'));
  });

  test('follows the CUSTOMER on the Maruti column, exactly as the booked table does', async () => {
    const msil = await makeCustomer();
    const p = await sku('SKU-SHORT', 'MA-SHORT');
    await bookedLine(msil._id, { lineSeq: 0 });
    await indentLine(msil._id, p._id);

    const docMsil = await buildBookingScheduleDoc(ORDER_ID);
    assert.ok(indentColumns(docMsil).map((c) => c.header).includes('Maruti Code'));
    assert.ok(scheduleColumns(docMsil).map((c) => c.header).includes('Maruti Code'));

    await clearCollections();
    const plain = await makeCustomer({ customerCategory: 'Regular Customer' });
    const p2 = await sku('SKU-SHORT', 'MA-SHORT');
    await bookedLine(plain._id, { lineSeq: 0 });
    await indentLine(plain._id, p2._id);

    const docPlain = await buildBookingScheduleDoc(ORDER_ID);
    // The two tables must agree. A document carrying the Maruti code in one
    // section and not the other is the kind of inconsistency that makes a
    // customer doubt the whole sheet.
    assert.ok(!indentColumns(docPlain).map((c) => c.header).includes('Maruti Code'));
    assert.ok(!scheduleColumns(docPlain).map((c) => c.header).includes('Maruti Code'));
  });
});

/* ── What actually gets attached to the email ─────────────────────────────── */

describe('the attachments', () => {
  test('both formats build, and the workbook really has a Pending Indents sheet', async () => {
    const customer = await makeCustomer();
    const p = await sku('SKU-SHORT', 'MA-SHORT');
    await bookedLine(customer._id, { lineSeq: 0 });
    await indentLine(customer._id, p._id);

    const { doc, attachments, tableHtml } = await buildScheduleMailParts(ORDER_ID);
    assert.ok(doc);
    assert.deepEqual(attachments.map((a) => a.filename.split('.').pop()), ['xlsx', 'pdf']);
    for (const a of attachments) assert.ok(a.content.length > 0, `${a.filename} is not empty`);

    // Read the workbook back. Only opening it proves the second sheet exists
    // and that the file is not corrupt — which is the one thing a customer
    // notices immediately.
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(attachments[0].content);
    const names = wb.worksheets.map((w) => w.name);
    assert.ok(names.includes('Delivery Schedule'));
    assert.ok(names.includes(INDENT_HEADING), `expected a ${INDENT_HEADING} sheet, got ${names}`);

    const indentSheet = wb.getWorksheet(INDENT_HEADING);
    const text = JSON.stringify(indentSheet.getSheetValues());
    assert.ok(text.includes('SKU-SHORT'));
    assert.ok(text.includes('18'));

    // And the body carries both sections, so the mail is useful without
    // opening anything.
    assert.ok(tableHtml.includes(BOOKED_HEADING));
    assert.ok(tableHtml.includes(INDENT_HEADING));
  });

  test('an indent-only booking still produces both attachments', async () => {
    const customer = await makeCustomer();
    const p = await sku('SKU-SHORT', 'MA-SHORT');
    await indentLine(customer._id, p._id);

    const { doc, attachments } = await buildScheduleMailParts(ORDER_ID);
    assert.ok(doc, 'this used to be null, so nothing was ever attached');
    assert.equal(attachments.length, 2);
    for (const a of attachments) assert.ok(a.content.length > 0);
  });

  test('a booking with nothing at all is still null — there is no schedule to send', async () => {
    assert.equal(await buildBookingScheduleDoc('BO-2026-000000'), null);
  });
});
