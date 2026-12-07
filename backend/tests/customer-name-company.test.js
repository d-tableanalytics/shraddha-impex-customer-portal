/**
 * CUSTOMER NAME AND COMPANY NAME ARE TWO INDEPENDENT FIELDS.
 *
 * `customerName` is the account's own name — the entity we invoice. `company`
 * is the company it trades under. They are routinely different, and the system
 * has always had both columns; what it did not have was any place that treated
 * them as separate questions:
 *
 *   • the create/edit form asked for "Company" at the top and "Customer Name"
 *     six fields later in another panel, so one answer was typed into whichever
 *     came first;
 *   • the email bodies printed `user || name || company` under a heading that
 *     said "Customer Name", so three different fields appeared under one label;
 *   • the delivery-schedule document collapsed them into a single line.
 *
 * These pin the backend half: both fields are independently writable, both come
 * back on the API, both appear on the documents, and NOTHING overwrites one
 * with the other — least of all on a legacy account where only one is filled in.
 */

import test, { before, after, beforeEach, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { startTestReplSet, stopTestMongo, clearCollections } from './helpers/mongo.js';
import { startServer } from './helpers/http.js';

let UserModel = null;
mock.module(new URL('../server.js', import.meta.url).href, {
  namedExports: { io: { emit: () => {}, to: () => ({ emit: () => {} }) } },
});
mock.module(new URL('../utils/mailer.js', import.meta.url).href, {
  namedExports: { sendEmail: async () => true },
});
mock.module(new URL('../middlewares/auth.js', import.meta.url).href, {
  namedExports: {
    protect: async (req, res, next) => {
      const id = req.headers['x-test-user'];
      const user = id && mongoose.isValidObjectId(id) ? await UserModel.findById(id).lean() : null;
      if (!user) return res.status(401).json({ success: false, message: 'Not authorized to access this route.' });
      req.user = { ...user, id: String(user._id) };
      return next();
    },
  },
});

const { default: app } = await import('../app.js');
const { default: User } = await import('../models/User.js');
UserModel = User;
const { default: Order } = await import('../models/Order.js');
const { default: Location } = await import('../models/Location.js');
const { seedBrands } = await import('../utils/brandRegistry.js');
const { buildBookingScheduleDoc } = await import('../utils/deliverySchedule.js');
const { customerBlock } = await import('../utils/indentMail.js');

let server;
let admin;

const NAME = 'Sharma Traders';
const COMPANY = 'Sharma Group Holdings';
const CONTACT = 'Rahul Mehta';

before(async () => {
  await startTestReplSet();
  server = await startServer(app);
});
after(async () => {
  await server?.close();
  await stopTestMongo();
});

beforeEach(async () => {
  await clearCollections();
  await seedBrands();
  await Location.create({ code: 'MAIN', name: 'Main', isDefault: true, active: true });
  admin = (await User.create({
    email: 'admin-names@example.com', password: 'x'.repeat(12), user: 'Admin', role: 'Super Admin',
  })).toObject();
});

const http = async (method, url, who, body) => {
  const headers = who ? { 'x-test-user': String(who._id) } : {};
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${server.url}${url}`, { method, headers, body: payload });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const GET = (url, who) => http('GET', url, who);
const POST = (url, who, body) => http('POST', url, who, body);
const PATCH = (url, who, body) => http('PATCH', url, who, body);

/** Everything /users demands of a new Customer, so a test can vary one field. */
const newCustomer = (over = {}) => ({
  email: `cust${Math.random().toString(36).slice(2, 8)}@example.com`,
  password: 'password123',
  role: 'Customer',
  customerCategory: 'Customer',
  user: CONTACT,
  company: COMPANY,
  customerName: NAME,
  phone: '9876543210',
  location: 'Pune',
  shopNumber: 'A-12',
  vendorNumber: 'V-900',
  gstNumber: '27AAAAA0000A1Z5',
  ...over,
});

/* ────────────────────────────────────────────────────────────────────────── */

describe('creating a customer', () => {
  test('stores a customer name and a company name that differ', async () => {
    const res = await POST('/api/v1/users', admin, newCustomer());
    assert.equal(res.status, 201, JSON.stringify(res.body));

    const stored = await User.findById(res.body.data._id).lean();
    assert.equal(stored.customerName, NAME);
    assert.equal(stored.company, COMPANY);
    assert.equal(stored.user, CONTACT, 'the contact person is a third, separate field');
    assert.notEqual(stored.customerName, stored.company);
  });

  test('a customer name is required; a company name is not', async () => {
    // Required: the master set the server enforces (user.controller.js).
    const noName = await POST('/api/v1/users', admin, newCustomer({ customerName: '' }));
    assert.equal(noName.status, 400);
    assert.ok(noName.body.missing.includes('customerName'));

    // NOT required: a sole trader has no separate company, and every account
    // that predates the field has none. Refusing it would make those
    // unreachable.
    const noCompany = await POST('/api/v1/users', admin, newCustomer({ company: '' }));
    assert.equal(noCompany.status, 201, JSON.stringify(noCompany.body));
    const stored = await User.findById(noCompany.body.data._id).lean();
    assert.equal(stored.customerName, NAME);
    assert.ok(!stored.company, 'no company was invented from the customer name');
  });
});

describe('editing a customer', () => {
  test('each field moves on its own; neither write touches the other', async () => {
    const created = await POST('/api/v1/users', admin, newCustomer());
    const id = created.body.data._id;

    const renameCustomer = await PATCH(`/api/v1/users/${id}`, admin, { customerName: 'Sharma Traders LLP' });
    assert.equal(renameCustomer.status, 200, JSON.stringify(renameCustomer.body));
    let stored = await User.findById(id).lean();
    assert.equal(stored.customerName, 'Sharma Traders LLP');
    assert.equal(stored.company, COMPANY, 'the company is untouched by a customer rename');

    const renameCompany = await PATCH(`/api/v1/users/${id}`, admin, { company: 'Sharma Group Ltd' });
    assert.equal(renameCompany.status, 200);
    stored = await User.findById(id).lean();
    assert.equal(stored.company, 'Sharma Group Ltd');
    assert.equal(stored.customerName, 'Sharma Traders LLP', 'the customer name is untouched by a company rename');
  });

  test('both come back on the API, and on customer search', async () => {
    await POST('/api/v1/users', admin, newCustomer());

    const list = await GET('/api/v1/users', admin);
    const row = list.body.data.find((u) => u.customerName === NAME);
    assert.ok(row, 'the customer is listed');
    assert.equal(row.company, COMPANY);
    assert.equal(row.user, CONTACT);

    // Customer search is what the booking screens' Select Customer reads.
    const found = await GET(`/api/v1/users/customers?q=${encodeURIComponent('Sharma')}`, admin);
    assert.equal(found.status, 200, JSON.stringify(found.body));
    const hit = found.body.data.find((c) => c.customerName === NAME);
    assert.ok(hit, 'searchable by customer name');
    assert.equal(hit.company, COMPANY, 'and the company rides along for the picker to show');
  });
});

describe('legacy accounts', () => {
  test('one with no customerName still loads, and is never relabelled', async () => {
    // Created straight through the model, as a pre-existing row is: company and
    // contact only, no customerName at all.
    const legacy = await User.create({
      email: 'legacy@example.com', password: 'x'.repeat(12), role: 'Customer',
      user: 'Old Contact', company: 'Legacy Enterprises',
    });

    const list = await GET('/api/v1/users', admin);
    const row = list.body.data.find((u) => String(u._id) === String(legacy._id));
    assert.ok(row, 'the account is still reachable');
    assert.equal(row.customerName ?? null, null, 'nothing was back-filled into it');
    assert.equal(row.company, 'Legacy Enterprises');

    // And it can be given one later without disturbing the company.
    const res = await PATCH(`/api/v1/users/${legacy._id}`, admin, { customerName: 'Legacy Trading Co' });
    assert.equal(res.status, 200);
    const stored = await User.findById(legacy._id).lean();
    assert.equal(stored.customerName, 'Legacy Trading Co');
    assert.equal(stored.company, 'Legacy Enterprises');
  });
});

describe('documents and emails', () => {
  const ORDER_ID = 'BO-2026-000311';

  const booking = (user, company) => Order.create({
    orderId: ORDER_ID, brand: 'Koken', user, company,
    skuCode: 'SKU-N1', requestedQty: 5, bookedQty: 5, confirmedQty: 5,
    status: 'PO Received', poNumber: '7000011111',
    poGeneratedAt: new Date('2026-09-01T06:00:00Z'), lineSeq: 0,
  });

  test('the delivery-schedule document reports both, not one collapsed line', async () => {
    const created = await POST('/api/v1/users', admin, newCustomer());
    await booking(created.body.data._id, COMPANY);

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    assert.equal(doc.customer.name, NAME);
    assert.equal(doc.customer.company, COMPANY);
    assert.equal(doc.customer.contact, CONTACT);
  });

  test('a legacy customer with no customerName still gets a name on the document', async () => {
    const legacy = await User.create({
      email: 'legacy2@example.com', password: 'x'.repeat(12), role: 'Customer',
      user: 'Old Contact', company: 'Legacy Enterprises',
    });
    await booking(legacy._id, 'Legacy Enterprises');

    const doc = await buildBookingScheduleDoc(ORDER_ID);
    // Falls back rather than printing "Customer" or an empty heading — but the
    // fallback is display only; nothing was written back to the account.
    assert.equal(doc.customer.name, 'Legacy Enterprises');
    assert.equal(doc.customer.company, 'Legacy Enterprises');
    assert.equal((await User.findById(legacy._id).lean()).customerName ?? null, null);
  });

  test('the email body labels each field with its own name', () => {
    const html = customerBlock({
      customerName: NAME, company: COMPANY, user: CONTACT, email: 'a@b.com',
    });
    assert.ok(html.includes('Customer Name'));
    assert.ok(html.includes('Company Name'));
    assert.ok(html.includes(NAME));
    assert.ok(html.includes(COMPANY));
    assert.ok(html.includes(CONTACT), 'the contact is listed in its own right');

    // The defect: the contact person printed under the "Customer Name" heading.
    const nameRow = html.slice(html.indexOf('Customer Name'), html.indexOf('Company Name'));
    assert.ok(nameRow.includes(NAME));
    assert.ok(!nameRow.includes(CONTACT));
  });

  test('a legacy record with only a company does not print it twice under two labels', () => {
    const html = customerBlock({ company: 'Legacy Enterprises', email: 'a@b.com' });
    assert.ok(html.includes('Legacy Enterprises'));
    // It stands in for the missing customer name, which is the honest fallback,
    // but there is no invented Contact row for a contact nobody recorded.
    assert.ok(!html.includes('>Contact<'));
  });
});
