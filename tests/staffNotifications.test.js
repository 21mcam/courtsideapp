// Staff booking notifications — migration 039.
//
// The facility gets an email when a CUSTOMER or MEMBER books, moves
// or cancels; never for something staff did themselves, never for an
// unpaid pending_payment hold, and never when
// tenants.staff_notification_email is NULL (the default = feature off).
//
// Three layers under test:
//
//   1. Pure renderer + the send/no-send predicate (no DB, never
//      skipped).
//   2. The setter's privilege boundary, in the style of
//      runtime_privileges.test.js: app_runtime can't write tenants
//      directly, the SECURITY DEFINER setter is GUC-guarded, the
//      column CHECK normalizes.
//   3. Flow integration, keyless (no RESEND_API_KEY → every send is a
//      recorded no-op in __getSkippedEmails): each notifying path
//      queues EXACTLY ONE email to the staff address; every
//      non-notifying path queues none.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import Stripe from 'stripe';

const TENANT = 'verify-staff-notify';
const OTHER_TENANT = 'verify-staff-notify-b';
const TZ = 'America/New_York';
const WEBHOOK_SECRET = 'whsec_test_secret_for_staff_notify';

// Keyless email + faked Stripe, BEFORE the app (and the email
// service) load.
delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM;
process.env.STRIPE_TEST_MODE = '1';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? 'sk_test_unused';
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;

const { app } = await import('../src/app.js');
const stripeFake = await import('../src/services/stripe.js');
const {
  renderStaffBookingNotificationEmail,
  wantsStaffNotification,
  notifyStaffOfBooking,
  __getSkippedEmails,
  __clearSkippedEmails,
} = await import('../src/services/email.js');
const { buildAdminBookingsUrl } = await import('../src/lib/publicUrl.js');
const { customerFullName } = await import('../src/controllers/customerBookings.js');

// ============================================================
// unit: renderer (no DB, never skipped)
// ============================================================

const T = { tenantName: 'Momentum <Sports>', accent: 'emerald', timezone: TZ };

// 2027-03-01T15:00:00Z = 10:00 AM EST on Monday Mar 1 in New York.
const START = '2027-03-01T15:00:00.000Z';
const LATER = '2027-03-01T18:00:00.000Z'; // 1:00 PM EST
const ADMIN_URL = 'http://momentum.localhost:5173/admin/bookings';

test('staff notification: member booking shows who, what, where, when, credits, link', () => {
  const { subject, html, text } = renderStaffBookingNotificationEmail({
    ...T,
    event: 'booked',
    source: 'member',
    personName: 'Casey <Member>',
    personEmail: 'casey@example.com',
    personPhone: '+15555550100',
    participantName: 'Leo Member',
    offeringName: 'Cage 60',
    resourceName: 'Cage 1',
    startTime: START,
    creditCost: 3,
    adminUrl: ADMIN_URL,
  });
  assert.ok(subject.startsWith('New booking: Casey <Member> · Cage 60 · '));
  for (const part of [
    'New booking',
    'Who: Casey <Member>',
    'Email: casey@example.com',
    'Phone: +15555550100',
    'Booked for: Leo Member',
    'Service: Cage 60',
    'Where: Cage 1',
    'Payment: 3 credits',
    'Booked as: Member',
    ADMIN_URL,
  ]) {
    assert.ok(text.includes(part), `text missing "${part}"`);
  }
  // Tenant timezone, not server timezone (CLAUDE.md gotcha #6).
  for (const part of ['Mar 1, 2027', '10:00 AM', 'EST']) {
    assert.ok(text.includes(part), `text missing "${part}"`);
    assert.ok(html.includes(part), `html missing "${part}"`);
  }
  // User-supplied strings are escaped in HTML, raw in text.
  assert.ok(html.includes('Casey &lt;Member&gt;'));
  assert.ok(!html.includes('Casey <Member>'));
  assert.ok(html.includes('Momentum &lt;Sports&gt;'));
  assert.ok(html.includes(`href="${ADMIN_URL}"`));
  assert.ok(html.includes('#059669'), 'tenant accent on the header');
  // Not a reschedule or a cancellation: none of their rows.
  assert.ok(!text.includes('Was:'));
  assert.ok(!text.includes('Refunded:'));
});

test('staff notification: walk-in reschedule shows new + previous time and amount paid', () => {
  const { subject, text } = renderStaffBookingNotificationEmail({
    ...T,
    event: 'rescheduled',
    source: 'walk_in',
    personName: 'Jo Walker',
    personEmail: 'jo@example.com',
    personPhone: '555-0100',
    offeringName: 'Cage 60',
    resourceName: 'Cage 2',
    previousStartTime: START,
    startTime: LATER,
    amountPaidCents: 4500,
    customerNote: 'Lefty, bring the tee',
    adminUrl: ADMIN_URL,
  });
  assert.ok(subject.startsWith('Booking moved: Jo Walker · Cage 60 · '));
  assert.ok(subject.includes('1:00 PM'), 'subject carries the NEW time');
  assert.match(text, /New time: .*1:00 PM EST/);
  assert.match(text, /Was: .*10:00 AM EST/);
  assert.ok(text.includes('Payment: $45.00 paid online'));
  assert.ok(text.includes('Booked as: Walk-in'));
  assert.ok(text.includes('Their note: Lefty, bring the tee'));
  assert.ok(text.includes('Reply to this email to reach them directly.'));
});

test('staff notification: cancellation reports credits paid and refunded', () => {
  const base = {
    ...T,
    event: 'cancelled',
    source: 'member',
    personName: 'Casey Member',
    personEmail: 'casey@example.com',
    offeringName: 'Cage 60',
    resourceName: 'Cage 1',
    startTime: START,
    creditCost: 3,
  };
  const full = renderStaffBookingNotificationEmail({ ...base, refundCredits: 3 });
  assert.ok(full.subject.startsWith('Booking cancelled: Casey Member · Cage 60 · '));
  assert.ok(full.text.includes('Paid: 3 credits'));
  assert.ok(full.text.includes('Refunded: 3 credits'));

  const single = renderStaffBookingNotificationEmail({
    ...base,
    creditCost: 1,
    refundCredits: 1,
  });
  assert.ok(single.text.includes('Paid: 1 credit\n'));
  assert.ok(single.text.includes('Refunded: 1 credit\n'));

  const late = renderStaffBookingNotificationEmail({ ...base, refundCredits: 0 });
  assert.ok(late.text.includes('Refunded: No credits'));
});

test('staff notification: missing optional details are omitted, not rendered blank', () => {
  const { subject, text, html } = renderStaffBookingNotificationEmail({
    ...T,
    event: 'booked',
    source: 'walk_in',
    personName: null,
    personEmail: null,
    offeringName: 'Cage 60',
    startTime: START,
  });
  assert.ok(subject.startsWith('New booking: Someone · Cage 60'));
  for (const label of ['Who:', 'Email:', 'Phone:', 'Where:', 'Payment:', 'Open bookings']) {
    assert.ok(!text.includes(label), `"${label}" should be omitted`);
  }
  // No address to reply to → no promise that replying reaches them.
  assert.ok(!text.includes('Reply to this email'));
  assert.ok(!html.includes('undefined') && !html.includes('null'));
});

test('staff notification: unknown event is a programming error', () => {
  assert.throws(() =>
    renderStaffBookingNotificationEmail({
      ...T,
      event: 'exploded',
      source: 'member',
      offeringName: 'Cage 60',
      startTime: START,
    }),
  );
});

test('wantsStaffNotification: address set, billing ok, actor not staff', () => {
  const on = { staff_notification_email: 'desk@example.com', is_billing_ok: true };
  // Feature off: NULL, or the column not there yet (039 not applied).
  assert.equal(wantsStaffNotification({ staff_notification_email: null }), false);
  assert.equal(wantsStaffNotification({}), false);
  assert.equal(wantsStaffNotification(null), false);
  // On, no login (webhook / manage link) or a plain member.
  assert.equal(wantsStaffNotification(on), true);
  assert.equal(wantsStaffNotification(on, null), true);
  assert.equal(
    wantsStaffNotification(on, { member_id: 'm', admin_id: null, role: 'member' }),
    true,
  );
  // Staff — including staff who are also members — already know.
  assert.equal(
    wantsStaffNotification(on, { member_id: 'm', admin_id: 'a', role: 'admin' }),
    false,
  );
  assert.equal(wantsStaffNotification(on, { admin_id: 'a' }), false);
  // Billing-locked tenants send nothing (same rule as reminders).
  assert.equal(wantsStaffNotification({ ...on, is_billing_ok: false }), false);
});

test('notifyStaffOfBooking never throws, even on unrenderable input', () => {
  __clearSkippedEmails();
  const tenant = {
    name: 'Momentum',
    subdomain: 'momentum',
    timezone: TZ,
    theme_accent: 'indigo',
    staff_notification_email: 'desk@example.com',
    is_billing_ok: true,
  };
  // Bad event + bad date: the render throws; the helper swallows it.
  assert.equal(
    notifyStaffOfBooking({ tenant, event: 'nope', offeringName: 'X', startTime: 'x' }),
    false,
  );
  assert.equal(
    notifyStaffOfBooking({
      tenant,
      event: 'booked',
      source: 'member',
      offeringName: 'X',
      startTime: 'not-a-date',
    }),
    false,
  );
  assert.equal(__getSkippedEmails().length, 0);
});

test('buildAdminBookingsUrl + customerFullName', () => {
  const prevHost = process.env.APP_HOSTNAME;
  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.APP_HOSTNAME = 'courtside.app';
    process.env.NODE_ENV = 'production';
    assert.equal(
      buildAdminBookingsUrl('momentum'),
      'https://momentum.courtside.app/admin/bookings',
    );
  } finally {
    if (prevHost === undefined) delete process.env.APP_HOSTNAME;
    else process.env.APP_HOSTNAME = prevHost;
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
  assert.equal(
    customerFullName({ customer_first_name: 'Jo', customer_last_name: 'Walker' }),
    'Jo Walker',
  );
  // splitFullName duplicates single-token names into both columns.
  assert.equal(
    customerFullName({ customer_first_name: 'Cher', customer_last_name: 'Cher' }),
    'Cher',
  );
  assert.equal(customerFullName({}), null);
});

// ============================================================
// DB-backed setup
// ============================================================

const skip =
  !process.env.DATABASE_URL_PRIVILEGED &&
  'DATABASE_URL_PRIVILEGED required';

let server;
let baseUrl;
let privilegedPool;
let runtimePool;
let tenant_id;
let other_tenant_id;
let adminToken;
let memberToken;
let member_id;
let memberEmail;
let resource_id;
let resource_b;
let class_resource_id;
let offering_id;
let class_offering_id;
let stripe_account_id;

const STAFF = 'desk@staff-notify-tests.example.com';

// Far-future Monday; hours below cover Mondays only. Distinct slots
// per test so the GiST exclusion never trips across tests.
const MONDAY = '2027-03-01';
const iso = (hhmm) => new Date(`${MONDAY}T${hhmm}:00.000-05:00`).toISOString();

before(async () => {
  if (!process.env.DATABASE_URL_PRIVILEGED) return;
  privilegedPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_PRIVILEGED,
  });
  runtimePool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

  // Leftovers from an aborted run would carry a stale address.
  await privilegedPool.query(`DELETE FROM tenants WHERE subdomain = ANY($1)`, [
    [TENANT, OTHER_TENANT],
  ]);
  tenant_id = (
    await privilegedPool.query(
      `INSERT INTO tenants (subdomain, name, timezone)
       VALUES ($1, 'Staff Notify Tests', $2) RETURNING id`,
      [TENANT, TZ],
    )
  ).rows[0].id;
  other_tenant_id = (
    await privilegedPool.query(
      `INSERT INTO tenants (subdomain, name, timezone)
       VALUES ($1, 'Staff Notify Other', $2) RETURNING id`,
      [OTHER_TENANT, TZ],
    )
  ).rows[0].id;

  const adminEmail = `admin-${randomUUID()}@example.com`;
  const u = await privilegedPool.query(
    `INSERT INTO users (tenant_id, email, password_hash, first_name, last_name)
     VALUES ($1, $2, $3, 'Admin', 'X') RETURNING id`,
    [tenant_id, adminEmail, await bcrypt.hash('password', 10)],
  );
  await privilegedPool.query(
    `INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [tenant_id, u.rows[0].id],
  );

  const mkResource = async (name) =>
    (
      await privilegedPool.query(
        `INSERT INTO resources (tenant_id, name) VALUES ($1, $2) RETURNING id`,
        [tenant_id, name],
      )
    ).rows[0].id;
  resource_id = await mkResource('Notify Cage');
  resource_b = await mkResource('Notify Cage B');
  class_resource_id = await mkResource('Notify Turf');

  offering_id = (
    await privilegedPool.query(
      `INSERT INTO offerings
         (tenant_id, name, category, duration_minutes, credit_cost,
          dollar_price, capacity, allow_member_booking, allow_public_booking)
       VALUES ($1, 'Cage 60', 'cage-time', 60, 3, 4500, 1, true, true)
       RETURNING id`,
      [tenant_id],
    )
  ).rows[0].id;
  class_offering_id = (
    await privilegedPool.query(
      `INSERT INTO offerings
         (tenant_id, name, category, duration_minutes, credit_cost,
          dollar_price, capacity, allow_member_booking, allow_public_booking)
       VALUES ($1, 'Hitting Clinic', 'classes', 60, 2, 2500, 8, true, true)
       RETURNING id`,
      [tenant_id],
    )
  ).rows[0].id;
  for (const [o, r] of [
    [offering_id, resource_id],
    [offering_id, resource_b],
    [class_offering_id, class_resource_id],
  ]) {
    await privilegedPool.query(
      `INSERT INTO offering_resources (tenant_id, offering_id, resource_id)
       VALUES ($1, $2, $3)`,
      [tenant_id, o, r],
    );
  }
  for (const r of [resource_id, resource_b]) {
    await privilegedPool.query(
      `INSERT INTO operating_hours (tenant_id, resource_id, day_of_week, open_time, close_time)
       VALUES ($1, $2, 1, '06:00', '22:00')`,
      [tenant_id, r],
    );
  }
  // Wide advance window so far-future Monday slots book cleanly;
  // 24h free-cancel so far-future cancels refund 100%.
  await privilegedPool.query(
    `INSERT INTO booking_policies (
       tenant_id, free_cancel_hours_before, allow_member_self_cancel,
       min_advance_booking_minutes, max_advance_booking_days
     ) VALUES ($1, 24, true, 0, 730)`,
    [tenant_id],
  );

  stripeFake.__resetStripeFake();
  stripe_account_id = `acct_test_${randomUUID().slice(0, 8)}`;
  stripeFake.__setAccountState(stripe_account_id, {
    id: stripe_account_id,
    details_submitted: true,
    charges_enabled: true,
    payouts_enabled: true,
  });
  await privilegedPool.query(
    `INSERT INTO stripe_connections (tenant_id, stripe_account_id,
       details_submitted, charges_enabled, payouts_enabled)
     VALUES ($1, $2, true, true, true)`,
    [tenant_id, stripe_account_id],
  );

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });

  const login = await fetch(`${baseUrl}/api/auth/login?tenant=${TENANT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password: 'password' }),
  });
  adminToken = (await login.json()).token;

  memberEmail = `member-${randomUUID()}@example.com`;
  const reg = await fetch(`${baseUrl}/api/auth/register-member?tenant=${TENANT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: memberEmail,
      password: 'password123',
      first_name: 'Casey',
      last_name: 'Member',
    }),
  });
  assert.equal(reg.status, 201);
  ({ token: memberToken, member_id } = await reg.json());
  await privilegedPool.query(
    `UPDATE members SET phone = '+15555550111' WHERE tenant_id = $1 AND id = $2`,
    [tenant_id, member_id],
  );
  const adj = await adminFetch(`/api/admin/members/${member_id}/credit-adjustments`, {
    method: 'POST',
    body: JSON.stringify({ amount: 40, note: 'staff notify test seed' }),
  });
  assert.equal(adj.status, 201);
});

after(async () => {
  if (!process.env.DATABASE_URL_PRIVILEGED) return;
  if (privilegedPool) {
    await privilegedPool.query(
      `DELETE FROM stripe_webhook_events WHERE account_id = $1`,
      [stripe_account_id],
    );
    await privilegedPool.query(`DELETE FROM tenants WHERE subdomain = ANY($1)`, [
      [TENANT, OTHER_TENANT],
    ]);
    await privilegedPool.end();
  }
  if (runtimePool) await runtimePool.end();
  if (server) await new Promise((resolve) => server.close(resolve));
});

function tenantFetch(token, path, init = {}) {
  const sep = path.includes('?') ? '&' : '?';
  return fetch(`${baseUrl}${path}${sep}tenant=${TENANT}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
}
const adminFetch = (path, init) => tenantFetch(adminToken, path, init);
const memberFetch = (path, init) => tenantFetch(memberToken, path, init);
const publicFetch = (path, init) => tenantFetch(null, path, init);
const post = (body) => ({ method: 'POST', body: JSON.stringify(body ?? {}) });

function signedWebhook(event) {
  const payload = JSON.stringify(event);
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
    timestamp: Math.floor(Date.now() / 1000),
  });
  return fetch(`${baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature },
    body: payload,
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Request-path emails fire on res 'finish', which can land a tick
// after fetch() resolves — poll briefly.
async function waitForEmail(pred, { timeout = 2000 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const hit = __getSkippedEmails().find(pred);
    if (hit) return hit;
    if (Date.now() > deadline) return null;
    await sleep(20);
  }
}

const staffMails = () => __getSkippedEmails().filter((e) => e.to === STAFF);

// EXACTLY one: wait for the first, give a duplicate time to show up,
// then count.
async function exactlyOneStaffEmail() {
  const first = await waitForEmail((e) => e.to === STAFF);
  assert.ok(first, 'staff notification was not queued');
  await sleep(150);
  assert.equal(staffMails().length, 1, 'expected exactly one staff notification');
  return first;
}

// NONE: optionally wait for a customer-facing email queued by the
// same post-commit hook first (proves the hooks ran), then settle.
async function noStaffEmail(alsoExpectTo = null) {
  if (alsoExpectTo) {
    const other = await waitForEmail((e) => e.to === alsoExpectTo);
    assert.ok(other, `expected the customer-facing email to ${alsoExpectTo}`);
  }
  await sleep(250);
  assert.equal(staffMails().length, 0, 'no staff notification expected');
}

async function setStaffAddress(value) {
  const res = await adminFetch('/api/admin/staff-notification-email', {
    method: 'PUT',
    body: JSON.stringify({ staff_notification_email: value }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function memberBook(hhmm) {
  const res = await memberFetch(
    '/api/bookings',
    post({ offering_id, resource_id, start_time: iso(hhmm) }),
  );
  assert.equal(res.status, 201);
  return (await res.json()).booking;
}

// Pending walk-in hold through the real public endpoint (faked Stripe).
async function walkInHold(hhmm, email) {
  const res = await publicFetch(
    '/api/customers/bookings',
    post({
      offering_id,
      resource_id,
      start_time: iso(hhmm),
      customer: { full_name: 'Jo Walker', phone: '+15555550160', email },
      note: 'First time here',
      success_url: 'https://app.example/walk-in/success',
      cancel_url: 'https://app.example/walk-in?cancelled=1',
    }),
  );
  const created = await res.json().catch(() => ({}));
  assert.equal(res.status, 201, `walk-in create failed: ${created.error}`);
  return created;
}

async function payWalkIn(created) {
  const { session, payment_intent } = stripeFake.__completeCheckoutSession(
    stripe_account_id,
    created.session_id,
  );
  const res = await signedWebhook({
    id: `evt_${randomUUID()}`,
    type: 'checkout.session.completed',
    account: stripe_account_id,
    data: {
      object: {
        id: session.id,
        mode: 'payment',
        status: 'complete',
        amount_total: 4500,
        payment_intent,
        metadata: session.metadata,
      },
    },
  });
  assert.equal(res.status, 200);
}

async function makeClassInstance(hhmm) {
  const start = iso(hhmm);
  const end = new Date(new Date(start).getTime() + 60 * 60000).toISOString();
  return (
    await privilegedPool.query(
      `INSERT INTO class_instances
         (tenant_id, class_schedule_id, offering_id, resource_id, start_time, end_time, capacity)
       VALUES ($1, NULL, $2, $3, $4, $5, 8) RETURNING id`,
      [tenant_id, class_offering_id, class_resource_id, start, end],
    )
  ).rows[0].id;
}

// ============================================================
// setter privilege boundary (runtime role = app_runtime)
// ============================================================

// One transaction as the runtime role with the tenant GUC set — the
// same shape withTenantContext gives a request handler.
async function asRuntimeTenant(guCTenantId, fn) {
  const client = await runtimePool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [
      guCTenantId,
    ]);
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

test('runtime role cannot write staff_notification_email on tenants directly', { skip }, async () => {
  await assert.rejects(
    () =>
      asRuntimeTenant(tenant_id, (c) =>
        c.query(`UPDATE tenants SET staff_notification_email = 'x@example.com' WHERE id = $1`, [
          tenant_id,
        ]),
      ),
    (err) => {
      assert.equal(err.code, '42501', `expected 42501, got ${err.code}: ${err.message}`);
      return true;
    },
  );
});

test('runtime role reads the address through tenant_lookup (appended last)', { skip }, async () => {
  const r = await runtimePool.query(
    `SELECT staff_notification_email FROM tenant_lookup WHERE id = $1`,
    [other_tenant_id],
  );
  assert.equal(r.rows[0].staff_notification_email, null, 'default is NULL = off');

  // CREATE OR REPLACE VIEW may only append: the new column must be
  // the LAST one, after 035's visibility.
  const cols = await privilegedPool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tenant_lookup'
      ORDER BY ordinal_position`,
  );
  const names = cols.rows.map((c) => c.column_name);
  assert.equal(names.at(-1), 'staff_notification_email');
  assert.equal(names.at(-2), 'visibility');
});

test('setter is GUC-guarded: another tenant\'s id is refused', { skip }, async () => {
  await assert.rejects(
    () =>
      asRuntimeTenant(tenant_id, (c) =>
        c.query(`SELECT set_tenant_staff_notification_email($1, $2)`, [
          other_tenant_id,
          'hijack@example.com',
        ]),
      ),
    /tenant mismatch/,
  );
  // And with no tenant context at all. (A pooled connection that has
  // held the GUC before reports it as '' rather than NULL, which
  // fails the uuid cast instead — refused either way.)
  await assert.rejects(
    () =>
      runtimePool.query(`SELECT set_tenant_staff_notification_email($1, $2)`, [
        other_tenant_id,
        'hijack@example.com',
      ]),
    /tenant mismatch|invalid input syntax for type uuid/,
  );
  const r = await privilegedPool.query(
    `SELECT staff_notification_email FROM tenants WHERE id = $1`,
    [other_tenant_id],
  );
  assert.equal(r.rows[0].staff_notification_email, null);
});

test('setter writes within its own tenant; CHECK rejects un-normalized input', { skip }, async () => {
  await asRuntimeTenant(other_tenant_id, async (c) => {
    await c.query(`SELECT set_tenant_staff_notification_email($1, $2)`, [
      other_tenant_id,
      'desk@example.com',
    ]);
    const r = await c.query(
      `SELECT staff_notification_email FROM tenant_lookup WHERE id = $1`,
      [other_tenant_id],
    );
    assert.equal(r.rows[0].staff_notification_email, 'desk@example.com');
    // NULL clears it.
    await c.query(`SELECT set_tenant_staff_notification_email($1, NULL)`, [other_tenant_id]);
  });

  for (const bad of ['Desk@Example.com', ' desk@example.com', 'desk @example.com', '', '   ']) {
    await assert.rejects(
      () =>
        asRuntimeTenant(other_tenant_id, (c) =>
          c.query(`SELECT set_tenant_staff_notification_email($1, $2)`, [other_tenant_id, bad]),
        ),
      (err) => {
        assert.equal(err.code, '23514', `"${bad}": expected 23514, got ${err.code}`);
        assert.equal(err.constraint, 'tenants_staff_notification_email_check');
        return true;
      },
    );
  }
});

test('setter is SECURITY DEFINER with a pinned search_path and no PUBLIC execute', { skip }, async () => {
  const r = await privilegedPool.query(
    `SELECT p.prosecdef, p.proconfig,
            has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
            has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime_exec
       FROM pg_proc p
      WHERE p.proname = 'set_tenant_staff_notification_email'`,
  );
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].prosecdef, true);
  assert.ok(
    (r.rows[0].proconfig ?? []).some((c) => c.startsWith('search_path=')),
    'explicit search_path',
  );
  assert.equal(r.rows[0].public_exec, false);
  assert.equal(r.rows[0].runtime_exec, true);
});

// ============================================================
// admin API
// ============================================================

test('admin API: read, set (normalized), clear; staff-only; not on public /api/tenant', { skip }, async () => {
  const initial = await adminFetch('/api/admin/staff-notification-email');
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { staff_notification_email: null });

  const bad = await adminFetch('/api/admin/staff-notification-email', {
    method: 'PUT',
    body: JSON.stringify({ staff_notification_email: 'not-an-email' }),
  });
  assert.equal(bad.status, 400);

  // Members can neither read nor change it.
  assert.equal((await memberFetch('/api/admin/staff-notification-email')).status, 403);
  const asMember = await memberFetch('/api/admin/staff-notification-email', {
    method: 'PUT',
    body: JSON.stringify({ staff_notification_email: 'me@example.com' }),
  });
  assert.equal(asMember.status, 403);
  assert.equal((await publicFetch('/api/admin/staff-notification-email')).status, 401);

  assert.deepEqual(await setStaffAddress(STAFF.toUpperCase()), {
    staff_notification_email: STAFF,
  });
  const read = await adminFetch('/api/admin/staff-notification-email');
  assert.deepEqual(await read.json(), { staff_notification_email: STAFF });

  // Internal inbox: never on the public tenant bootstrap, and setting
  // it doesn't touch reply_to_email (no coupling between the two).
  const pub = await (await publicFetch('/api/tenant')).json();
  assert.ok(!('staff_notification_email' in pub));
  assert.ok(!JSON.stringify(pub).includes(STAFF));
  assert.equal(pub.reply_to_email, null);

  // '' and null both turn it off.
  assert.deepEqual(await setStaffAddress(''), { staff_notification_email: null });
  const cleared = await adminFetch('/api/admin/staff-notification-email');
  assert.deepEqual(await cleared.json(), { staff_notification_email: null });
});

// ============================================================
// feature OFF (address NULL): nothing goes to staff, ever
// ============================================================

test('address NULL: member book + cancel and a paid walk-in notify nobody', { skip }, async () => {
  await setStaffAddress(null);
  __clearSkippedEmails();

  const booking = await memberBook('06:00');
  assert.ok(await waitForEmail((e) => e.to === memberEmail), 'member confirmation still sent');
  const cancel = await memberFetch(`/api/bookings/${booking.id}/cancel`, post());
  assert.equal(cancel.status, 200);

  const email = `off-${randomUUID()}@example.com`;
  await payWalkIn(await walkInHold('06:00', email));
  assert.ok(await waitForEmail((e) => e.to === email), 'customer confirmation still sent');

  await sleep(250);
  // Only the people involved were emailed — no third recipient.
  const recipients = new Set(__getSkippedEmails().map((e) => e.to));
  assert.deepEqual([...recipients].sort(), [email, memberEmail].sort());
});

// ============================================================
// feature ON: each customer/member path sends exactly one
// ============================================================

test('member booking → exactly one staff email, reply-to the member', { skip }, async () => {
  await setStaffAddress(STAFF);
  __clearSkippedEmails();
  await memberBook('07:00');

  const mail = await exactlyOneStaffEmail();
  assert.match(mail.subject, /^New booking: Casey Member · Cage 60 · /);
  // Staff reply straight to the member, not to the tenant's reply-to.
  assert.equal(mail.replyTo, memberEmail);
  for (const part of [
    'Who: Casey Member',
    `Email: ${memberEmail}`,
    'Phone: +15555550111',
    'Service: Cage 60',
    'Where: Notify Cage',
    '7:00 AM EST',
    'Payment: 3 credits',
    'Booked as: Member',
    `http://${TENANT}.localhost:5173/admin/bookings`,
  ]) {
    assert.ok(mail.text.includes(part), `staff email missing "${part}"`);
  }
  // The member's own confirmation is unaffected.
  const own = await waitForEmail((e) => e.to === memberEmail);
  assert.equal(own.subject, 'Booking confirmed: Cage 60');
});

test('member self-cancel → exactly one; admin cancelling the same kind of booking → none', { skip }, async () => {
  const mine = await memberBook('08:00');
  const theirs = await memberBook('09:00');

  __clearSkippedEmails();
  const cancel = await memberFetch(`/api/bookings/${mine.id}/cancel`, post());
  assert.equal(cancel.status, 200);
  const mail = await exactlyOneStaffEmail();
  assert.match(mail.subject, /^Booking cancelled: Casey Member · Cage 60 · /);
  assert.equal(mail.replyTo, memberEmail);
  assert.ok(mail.text.includes('Paid: 3 credits'));
  assert.ok(mail.text.includes('Refunded: 3 credits'));
  assert.ok(mail.text.includes('8:00 AM EST'));

  // Same endpoint, admin caller: the member is told, staff are not.
  __clearSkippedEmails();
  const adminCancel = await adminFetch(`/api/bookings/${theirs.id}/cancel`, post());
  assert.equal(adminCancel.status, 200);
  await noStaffEmail(memberEmail);
});

test('walk-in: pending_payment hold → none; payment webhook → exactly one', { skip }, async () => {
  __clearSkippedEmails();
  const email = `walkin-${randomUUID()}@example.com`;
  const created = await walkInHold('10:00', email);
  // Abandoned checkouts must not ping the desk.
  await sleep(250);
  assert.equal(__getSkippedEmails().length, 0, 'a hold emails nobody');

  await payWalkIn(created);
  const mail = await exactlyOneStaffEmail();
  assert.match(mail.subject, /^New booking: Jo Walker · Cage 60 · /);
  assert.equal(mail.replyTo, email);
  for (const part of [
    'Who: Jo Walker',
    `Email: ${email}`,
    'Phone: +15555550160',
    'Where: Notify Cage',
    '10:00 AM EST',
    'Payment: $45.00 paid online',
    'Booked as: Walk-in',
    'Their note: First time here',
  ]) {
    assert.ok(mail.text.includes(part), `staff email missing "${part}"`);
  }

  // Stripe delivers the same completed session again (new event id,
  // so the webhook dedup row doesn't swallow it). The booking is
  // already confirmed, so the status='pending_payment' guard matches
  // nothing and the handler falls into the refund path — the desk is
  // NOT told a second time.
  __clearSkippedEmails();
  await payWalkIn(created);
  await noStaffEmail();
  const row = await privilegedPool.query(`SELECT status FROM bookings WHERE id = $1`, [
    created.booking.id,
  ]);
  assert.equal(row.rows[0].status, 'confirmed');
});

test('customer reschedule via the manage link → exactly one, with the previous time', { skip }, async () => {
  __clearSkippedEmails();
  const email = `resched-${randomUUID()}@example.com`;
  await payWalkIn(await walkInHold('11:00', email));
  const confirmation = await waitForEmail(
    (e) => e.to === email && /confirmed/i.test(e.subject),
  );
  const token = confirmation.text.match(/\/walk-in\/manage\?token=([A-Za-z0-9_-]+)/)[1];
  await exactlyOneStaffEmail(); // the booking itself

  __clearSkippedEmails();
  const res = await publicFetch(
    `/api/customers/bookings/manage/${token}/reschedule`,
    post({ start_time: iso('12:00'), resource_id: resource_b }),
  );
  assert.equal(res.status, 200);
  const mail = await exactlyOneStaffEmail();
  assert.match(mail.subject, /^Booking moved: Jo Walker · Cage 60 · /);
  assert.equal(mail.replyTo, email);
  assert.match(mail.text, /New time: .*12:00 PM EST/);
  assert.match(mail.text, /Was: .*11:00 AM EST/);
  assert.ok(mail.text.includes('Where: Notify Cage B'));
  assert.ok(mail.text.includes('Payment: $45.00 paid online'));

  // A refused reschedule (the target slot belongs to someone else)
  // notifies nobody.
  const blocker = `blocker-${randomUUID()}@example.com`;
  await payWalkIn(await walkInHold('13:00', blocker));
  __clearSkippedEmails();
  const clash = await publicFetch(
    `/api/customers/bookings/manage/${token}/reschedule`,
    post({ start_time: iso('13:00'), resource_id }),
  );
  assert.equal(clash.status, 409);
  await noStaffEmail();
});

test('member class spot: book → one, self-cancel → one, admin cancel → none', { skip }, async () => {
  const instanceA = await makeClassInstance('14:00');
  const instanceB = await makeClassInstance('16:00');

  __clearSkippedEmails();
  const book = await memberFetch('/api/class-bookings', post({ class_instance_id: instanceA }));
  assert.equal(book.status, 201);
  const { class_booking } = await book.json();
  const booked = await exactlyOneStaffEmail();
  assert.match(booked.subject, /^New booking: Casey Member · Hitting Clinic · /);
  assert.equal(booked.replyTo, memberEmail);
  for (const part of [
    'Service: Hitting Clinic',
    'Where: Notify Turf',
    '2:00 PM EST',
    'Payment: 2 credits',
    'Booked as: Member',
  ]) {
    assert.ok(booked.text.includes(part), `staff email missing "${part}"`);
  }

  __clearSkippedEmails();
  const cancel = await memberFetch(`/api/class-bookings/${class_booking.id}/cancel`, post());
  assert.equal(cancel.status, 200);
  const cancelled = await exactlyOneStaffEmail();
  assert.match(cancelled.subject, /^Booking cancelled: Casey Member · Hitting Clinic · /);
  assert.ok(cancelled.text.includes('Refunded: 2 credits'));

  // Admin cancels a member's spot through the same endpoint → none.
  __clearSkippedEmails();
  const second = await memberFetch('/api/class-bookings', post({ class_instance_id: instanceB }));
  assert.equal(second.status, 201);
  const secondId = (await second.json()).class_booking.id;
  await exactlyOneStaffEmail(); // the booking's own notification, drained
  __clearSkippedEmails();
  const adminCancel = await adminFetch(`/api/class-bookings/${secondId}/cancel`, post());
  assert.equal(adminCancel.status, 200);
  await noStaffEmail();
});

test('walk-in class spot: hold → none; payment webhook → exactly one', { skip }, async () => {
  const instance = await makeClassInstance('18:00');
  const email = `class-${randomUUID()}@example.com`;
  __clearSkippedEmails();
  // The hold goes through the real public endpoint (faked Stripe):
  // an abandoned class checkout must not ping the desk.
  const hold = await publicFetch(
    '/api/customers/class-bookings',
    post({
      class_instance_id: instance,
      customer: { full_name: 'Pat Parent', phone: '+15555550170', email },
      success_url: 'https://app.example/walk-in/success',
      cancel_url: 'https://app.example/walk-in/classes',
    }),
  );
  const created = await hold.json().catch(() => ({}));
  assert.equal(hold.status, 201, `class hold failed: ${created.error}`);
  await sleep(250);
  assert.equal(__getSkippedEmails().length, 0, 'a class hold emails nobody');
  const held = await privilegedPool.query(
    `SELECT id, status FROM class_bookings
      WHERE tenant_id = $1 AND class_instance_id = $2 AND customer_email = $3`,
    [tenant_id, instance, email],
  );
  assert.equal(held.rows.length, 1);
  assert.equal(held.rows[0].status, 'pending_payment');

  const pay = () => {
    const { session, payment_intent } = stripeFake.__completeCheckoutSession(
      stripe_account_id,
      created.session_id,
    );
    return signedWebhook({
      id: `evt_${randomUUID()}`,
      type: 'checkout.session.completed',
      account: stripe_account_id,
      data: {
        object: {
          id: session.id,
          mode: 'payment',
          status: 'complete',
          amount_total: 2500,
          payment_intent,
          metadata: session.metadata,
        },
      },
    });
  };
  assert.equal((await pay()).status, 200);
  const mail = await exactlyOneStaffEmail();
  assert.match(mail.subject, /^New booking: Pat Parent · Hitting Clinic · /);
  assert.equal(mail.replyTo, email);
  for (const part of [
    'Phone: +15555550170',
    'Where: Notify Turf',
    '6:00 PM EST',
    'Payment: $25.00 paid online',
    'Booked as: Walk-in',
  ]) {
    assert.ok(mail.text.includes(part), `staff email missing "${part}"`);
  }

  // Redelivered under a new event id: the spot is already confirmed,
  // so there is no second notification.
  __clearSkippedEmails();
  assert.equal((await pay()).status, 200);
  await noStaffEmail();
  const after = await privilegedPool.query(`SELECT status FROM class_bookings WHERE id = $1`, [
    held.rows[0].id,
  ]);
  assert.equal(after.rows[0].status, 'confirmed');
});

// ============================================================
// feature ON, but staff did it: nothing
// ============================================================

test('staff actions notify nobody: admin create, front-desk reschedule, mark paid, mark unpaid', { skip }, async () => {
  __clearSkippedEmails();
  const customerEmail = `desk-${randomUUID()}@example.com`;
  const create = await adminFetch(
    '/api/admin/bookings',
    post({
      offering_id,
      resource_id,
      start_time: iso('15:00'),
      end_time: iso('16:00'),
      customer: { first_name: 'Desk', last_name: 'Walkin', email: customerEmail },
    }),
  );
  assert.equal(create.status, 201);
  const { booking } = await create.json();
  await noStaffEmail(customerEmail);

  __clearSkippedEmails();
  const move = await adminFetch(
    `/api/admin/bookings/${booking.id}/reschedule`,
    post({ start_time: iso('17:00') }),
  );
  assert.equal(move.status, 200);
  await noStaffEmail(customerEmail);

  __clearSkippedEmails();
  const paid = await adminFetch(
    `/api/admin/bookings/${booking.id}/mark-paid`,
    post({ method: 'cash' }),
  );
  assert.equal(paid.status, 200);
  const unpaid = await adminFetch(`/api/admin/bookings/${booking.id}/mark-unpaid`, post());
  assert.equal(unpaid.status, 200);
  const cancel = await adminFetch(`/api/bookings/${booking.id}/cancel`, post());
  assert.equal(cancel.status, 200);
  await noStaffEmail(customerEmail); // the customer's cancellation email

  // Admin books on a member's behalf → nobody is emailed at all.
  __clearSkippedEmails();
  const forMember = await adminFetch(
    '/api/admin/bookings',
    post({
      offering_id,
      resource_id,
      start_time: iso('19:00'),
      end_time: iso('20:00'),
      member_id,
    }),
  );
  assert.equal(forMember.status, 201);
  await noStaffEmail();
});

test('a staff member who is also a member is still staff: own booking + cancel → none', { skip }, async () => {
  // Promote a fresh member to staff, then sign in again so the JWT
  // carries both member_id and admin_id.
  const email = `dual-${randomUUID()}@example.com`;
  const reg = await publicFetch(
    '/api/auth/register-member',
    post({ email, password: 'password123', first_name: 'Dana', last_name: 'Dual' }),
  );
  assert.equal(reg.status, 201);
  const { user_id, member_id: dualMember } = await reg.json();
  await privilegedPool.query(
    `INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES ($1, $2, 'admin')`,
    [tenant_id, user_id],
  );
  const adj = await adminFetch(
    `/api/admin/members/${dualMember}/credit-adjustments`,
    post({ amount: 10, note: 'dual role seed' }),
  );
  assert.equal(adj.status, 201);
  const login = await publicFetch('/api/auth/login', post({ email, password: 'password123' }));
  const session = await login.json();
  assert.ok(session.member_id && session.admin_id, 'dual-role session');

  __clearSkippedEmails();
  const book = await tenantFetch(
    session.token,
    '/api/bookings',
    post({ offering_id, resource_id: resource_b, start_time: iso('20:00') }),
  );
  assert.equal(book.status, 201);
  const { booking } = await book.json();
  await noStaffEmail(email); // their own confirmation still arrives

  __clearSkippedEmails();
  const cancel = await tenantFetch(session.token, `/api/bookings/${booking.id}/cancel`, post());
  assert.equal(cancel.status, 200);
  await noStaffEmail(email);
});

// ============================================================
// billing-locked tenants send nothing (same rule as reminders)
// ============================================================

test('billing-locked tenant: a payment landing during the lock notifies no staff', { skip }, async () => {
  const email = `locked-${randomUUID()}@example.com`;
  const created = await walkInHold('21:00', email);
  const before = (
    await privilegedPool.query(
      `SELECT platform_subscription_status AS s FROM tenants WHERE id = $1`,
      [tenant_id],
    )
  ).rows[0].s;
  await privilegedPool.query(
    `UPDATE tenants SET platform_subscription_status = 'cancelled' WHERE id = $1`,
    [tenant_id],
  );
  try {
    __clearSkippedEmails();
    await payWalkIn(created);
    // The customer paid, so they still get their confirmation
    // (pre-existing behavior); the facility-facing email is held back.
    await noStaffEmail(email);
  } finally {
    await privilegedPool.query(
      `UPDATE tenants SET platform_subscription_status = $2 WHERE id = $1`,
      [tenant_id, before],
    );
  }
});
