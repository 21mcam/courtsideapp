// Marketing email opt-in (migration 038).
//
// Covers:
//   * public config rides the offerings / classes responses; the
//     signup page reads /api/customers/marketing/opt-in
//   * walk-in rental + class checkout: ticked box → consent row
//     (source, server-side wording, event); unticked → nothing;
//     unticked LATER never withdraws; repeat opt-in keeps the first
//     opted_in_at
//   * tenant wording change is what gets recorded; checkbox switched
//     off → ticks ignored server-side
//   * confirmation email carries an unsubscribe link only for opted-in
//     recipients; GET shows a masked email, POST withdraws; tampered /
//     other-tenant tokens 404
//   * signup opt-in; member account toggle (account source)
//   * front desk "customer said yes" (source admin + staff user);
//     opt-in without email → 400
//   * admin list / counts / search / CSV (opted-in only, Mailchimp
//     headers); admin record + withdraw; member token → 403
//   * tenant isolation (same email in another tenant)
//   * sync stub: never selects or pushes never-opted-in contacts;
//     withdrawals of pushed contacts go out as unsubscribes
//   * safely(): a failing consent op leaves the outer tx usable

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import Stripe from 'stripe';

const TENANT = 'verify-marketing';
const OTHER_TENANT = 'verify-marketing-other';
const TZ = 'America/New_York';
const WEBHOOK_SECRET = 'whsec_test_marketing';

process.env.STRIPE_TEST_MODE = '1';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? 'sk_test_unused';
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;

const { app } = await import('../src/app.js');
const stripeFake = await import('../src/services/stripe.js');
const emailSvc = await import('../src/services/email.js');
const consentLib = await import('../src/lib/marketingConsent.js');
const sync = await import('../src/services/marketingSync.js');

const skip = !process.env.DATABASE_URL_PRIVILEGED && 'DATABASE_URL_PRIVILEGED required';

let server;
let baseUrl;
let pool; // privileged
let runtimePool; // app_runtime (RLS applies)
let tenant_id;
let other_tenant_id;
let stripe_account_id;
let resource_id;
let offering_id;
let class_offering_id;
let class_instance_id;
let adminToken;
let admin_user_id;
const PRICE = 4500;

// Far-future Monday slots no other test file uses: 8 per Monday
// (12:00–19:00Z = 8am–3pm EDT), then the next Monday.
let slotIndex = 0;
function freshSlot() {
  const i = slotIndex++;
  const day = new Date(Date.UTC(2027, 8, 6 + 7 * Math.floor(i / 8), 12 + (i % 8)));
  return day.toISOString();
}

before(async () => {
  if (!process.env.DATABASE_URL_PRIVILEGED) return;
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL_PRIVILEGED });
  runtimePool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

  for (const sub of [TENANT, OTHER_TENANT]) {
    await pool.query(
      `INSERT INTO tenants (subdomain, name, timezone) VALUES ($1, 'Marketing Tests', $2)
       ON CONFLICT (subdomain) DO NOTHING`,
      [sub, TZ],
    );
  }
  tenant_id = (await pool.query(`SELECT id FROM tenants WHERE subdomain = $1`, [TENANT])).rows[0]
    .id;
  other_tenant_id = (
    await pool.query(`SELECT id FROM tenants WHERE subdomain = $1`, [OTHER_TENANT])
  ).rows[0].id;

  await pool.query(
    `INSERT INTO booking_policies (tenant_id, max_advance_booking_days) VALUES ($1, 730)
     ON CONFLICT (tenant_id) DO UPDATE SET max_advance_booking_days = 730`,
    [tenant_id],
  );

  const adminEmail = `admin-${randomUUID()}@example.com`;
  admin_user_id = (
    await pool.query(
      `INSERT INTO users (tenant_id, email, password_hash, first_name, last_name)
       VALUES ($1, $2, $3, 'Desk', 'Staff') RETURNING id`,
      [tenant_id, adminEmail, await bcrypt.hash('password', 10)],
    )
  ).rows[0].id;
  await pool.query(
    `INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [tenant_id, admin_user_id],
  );

  stripeFake.__resetStripeFake();
  stripe_account_id = `acct_test_${randomUUID().slice(0, 8)}`;
  stripeFake.__setAccountState(stripe_account_id, {
    id: stripe_account_id,
    details_submitted: true,
    charges_enabled: true,
    payouts_enabled: true,
  });
  await pool.query(
    `INSERT INTO stripe_connections (tenant_id, stripe_account_id,
       details_submitted, charges_enabled, payouts_enabled)
     VALUES ($1, $2, true, true, true)`,
    [tenant_id, stripe_account_id],
  );

  resource_id = (
    await pool.query(`INSERT INTO resources (tenant_id, name) VALUES ($1, 'Cage M') RETURNING id`, [
      tenant_id,
    ])
  ).rows[0].id;
  offering_id = (
    await pool.query(
      `INSERT INTO offerings (tenant_id, name, category, duration_minutes, credit_cost,
         dollar_price, capacity, allow_member_booking, allow_public_booking)
       VALUES ($1, 'Cage Hour', 'cage-time', 60, 3, $2, 1, true, true) RETURNING id`,
      [tenant_id, PRICE],
    )
  ).rows[0].id;
  class_offering_id = (
    await pool.query(
      `INSERT INTO offerings (tenant_id, name, category, duration_minutes, credit_cost,
         dollar_price, capacity, allow_member_booking, allow_public_booking)
       VALUES ($1, 'Hitting Clinic', 'classes', 60, 2, $2, 8, true, true) RETURNING id`,
      [tenant_id, PRICE],
    )
  ).rows[0].id;
  await pool.query(
    `INSERT INTO offering_resources (tenant_id, offering_id, resource_id)
     VALUES ($1, $2, $3), ($1, $4, $3)`,
    [tenant_id, offering_id, resource_id, class_offering_id],
  );
  await pool.query(
    `INSERT INTO operating_hours (tenant_id, resource_id, day_of_week, open_time, close_time)
     VALUES ($1, $2, 1, '06:00', '23:00')`,
    [tenant_id, resource_id],
  );
  class_instance_id = (
    await pool.query(
      `INSERT INTO class_instances
         (tenant_id, class_schedule_id, offering_id, resource_id, start_time, end_time, capacity)
       VALUES ($1, NULL, $2, $3, '2027-09-07T22:00:00Z', '2027-09-07T23:00:00Z', 8)
       RETURNING id`,
      [tenant_id, class_offering_id, resource_id],
    )
  ).rows[0].id;

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });

  const login = await api('/api/auth/login', {
    method: 'POST',
    body: { email: adminEmail, password: 'password' },
  });
  adminToken = (await login.json()).token;
});

after(async () => {
  if (!process.env.DATABASE_URL_PRIVILEGED) return;
  await pool.query(`DELETE FROM stripe_webhook_events WHERE account_id = $1`, [stripe_account_id]);
  await pool.query(`DELETE FROM tenants WHERE subdomain = ANY($1)`, [[TENANT, OTHER_TENANT]]);
  await pool.end();
  await runtimePool.end();
  if (server) await new Promise((resolve) => server.close(resolve));
});

// ---------- helpers ----------

function api(path, { method = 'GET', body, token, tenant = TENANT } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  return fetch(`${baseUrl}${path}${sep}tenant=${tenant}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function customer(email = `m-${randomUUID()}@example.com`) {
  return { full_name: 'Casey Hitter', email, phone: '+15555550123' };
}

async function book(cust, extra = {}) {
  const res = await api('/api/customers/bookings', {
    method: 'POST',
    body: {
      offering_id,
      resource_id,
      start_time: freshSlot(),
      customer: cust,
      success_url: 'https://app.example/ok',
      cancel_url: 'https://app.example/cancel',
      ...extra,
    },
  });
  assert.equal(res.status, 201, `booking failed: ${res.status}`);
  return res;
}

async function consentRow(email, tid = tenant_id) {
  const r = await pool.query(
    `SELECT * FROM marketing_consents WHERE tenant_id = $1 AND email = $2`,
    [tid, email],
  );
  return r.rows[0] ?? null;
}

async function events(consentId) {
  const r = await pool.query(
    `SELECT opted_in, source, consent_text, actor_user_id
       FROM marketing_consent_events WHERE consent_id = $1 ORDER BY created_at, id`,
    [consentId],
  );
  return r.rows;
}

async function setSettings(body) {
  const res = await api('/api/admin/marketing/settings', {
    method: 'PUT',
    token: adminToken,
    body,
  });
  assert.equal(res.status, 200);
  return (await res.json()).marketing_settings;
}

async function payWebhook(sessionId) {
  const { session, payment_intent } = stripeFake.__completeCheckoutSession(
    stripe_account_id,
    sessionId,
  );
  const payload = JSON.stringify({
    id: `evt_${randomUUID()}`,
    type: 'checkout.session.completed',
    account: stripe_account_id,
    data: {
      object: {
        id: session.id,
        mode: 'payment',
        status: 'complete',
        amount_total: PRICE,
        payment_intent,
        metadata: session.metadata,
      },
    },
  });
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
    timestamp: Math.floor(Date.now() / 1000),
  });
  const res = await fetch(`${baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signature },
    body: payload,
  });
  assert.equal(res.status, 200);
}

async function registerMember(extra = {}) {
  const email = `member-${randomUUID()}@example.com`;
  const res = await api('/api/auth/register-member', {
    method: 'POST',
    body: { email, password: 'password123', first_name: 'Mem', last_name: 'Ber', ...extra },
  });
  assert.equal(res.status, 201);
  return { email, token: (await res.json()).token };
}

// ---------- config ----------

test('public config: offerings, classes and opt-in endpoint carry the default checkbox', { skip }, async () => {
  const expected = { enabled: true, label: consentLib.DEFAULT_OPT_IN_LABEL };
  const off = await (await api('/api/customers/offerings')).json();
  assert.deepEqual(off.marketing_opt_in, expected);
  const cls = await (await api('/api/customers/classes')).json();
  assert.deepEqual(cls.marketing_opt_in, expected);
  const pub = await (await api('/api/customers/marketing/opt-in')).json();
  assert.deepEqual(pub.marketing_opt_in, expected);
});

// ---------- walk-in checkout ----------

test('walk-in: unticked box records nothing', { skip }, async () => {
  const c = customer();
  const res = await book(c);
  assert.equal(res.status, 201);
  assert.equal(await consentRow(c.email), null);
  const res2 = await book(customer(), { marketing_opt_in: false });
  assert.equal(res2.status, 201);
});

test('walk-in: ticked box records consent, email footer links to a working unsubscribe', { skip }, async () => {
  emailSvc.__clearSkippedEmails();
  const c = customer(`Mixed-${randomUUID()}@Example.com`);
  const res = await book(c, { marketing_opt_in: true });
  assert.equal(res.status, 201);
  const created = await res.json();

  const row = await consentRow(c.email.toLowerCase());
  assert.ok(row, 'consent row written');
  assert.equal(row.opted_in, true);
  assert.equal(row.opt_in_source, 'booking');
  assert.equal(row.consent_text, consentLib.DEFAULT_OPT_IN_LABEL);
  assert.equal(row.first_name, 'Casey');
  assert.equal(row.last_name, 'Hitter');
  assert.equal(row.sync_pending, true, 'flagged for provider sync');
  assert.deepEqual(await events(row.id), [
    { opted_in: true, source: 'booking', consent_text: row.consent_text, actor_user_id: null },
  ]);

  await payWebhook(created.session_id);
  const mail = emailSvc
    .__getSkippedEmails()
    .find((e) => e.to === c.email.toLowerCase() && /confirmed/i.test(e.subject));
  assert.ok(mail, 'confirmation sent');
  const m = mail.text.match(/\/email-preferences\?token=([^\s]+)/);
  assert.ok(m, 'unsubscribe link in text');
  assert.match(mail.html, /Unsubscribe<\/a>/);
  const token = decodeURIComponent(m[1]);

  const show = await api(`/api/customers/marketing/unsubscribe/${encodeURIComponent(token)}`);
  assert.equal(show.status, 200);
  const shown = await show.json();
  assert.equal(shown.opted_in, true);
  assert.ok(!shown.email.includes('Mixed-'), 'email is masked');

  const unsub = await api(`/api/customers/marketing/unsubscribe/${encodeURIComponent(token)}`, {
    method: 'POST',
  });
  assert.equal(unsub.status, 200);
  assert.equal((await unsub.json()).opted_in, false);
  const after1 = await consentRow(c.email.toLowerCase());
  assert.equal(after1.opted_in, false);
  assert.equal(after1.withdrawal_source, 'unsubscribe_link');
  assert.ok(after1.withdrawn_at);
  // Twice is fine.
  const again = await api(`/api/customers/marketing/unsubscribe/${encodeURIComponent(token)}`, {
    method: 'POST',
  });
  assert.equal(again.status, 200);
  assert.deepEqual(
    (await events(row.id)).map((e) => [e.opted_in, e.source]),
    [
      [true, 'booking'],
      [false, 'unsubscribe_link'],
    ],
  );
});

test('walk-in: no unsubscribe footer for people who did not opt in', { skip }, async () => {
  emailSvc.__clearSkippedEmails();
  const c = customer();
  const created = await (await book(c)).json();
  await payWebhook(created.session_id);
  const mail = emailSvc.__getSkippedEmails().find((e) => e.to === c.email);
  assert.ok(mail);
  assert.ok(!/email-preferences/.test(mail.text));
  assert.ok(!/Unsubscribe/.test(mail.html));
});

test('unticked box later never withdraws; repeat opt-in keeps the first timestamp', { skip }, async () => {
  const c = customer();
  assert.equal((await book(c, { marketing_opt_in: true })).status, 201);
  const first = await consentRow(c.email);
  assert.equal((await book(c)).status, 201); // unticked
  assert.equal((await book(c, { marketing_opt_in: false })).status, 201);
  assert.equal((await book(c, { marketing_opt_in: true })).status, 201);
  const now = await consentRow(c.email);
  assert.equal(now.opted_in, true);
  assert.equal(now.opted_in_at.toISOString(), first.opted_in_at.toISOString());
  assert.equal((await events(now.id)).length, 1, 'no extra events for no-op changes');
});

test('tampered or other-tenant unsubscribe tokens 404', { skip }, async () => {
  const c = customer();
  await book(c, { marketing_opt_in: true });
  const row = await consentRow(c.email);
  const good = consentLib.makeUnsubscribeToken(tenant_id, row.id);
  const tampered = good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA');
  for (const t of [tampered, 'garbage', `${row.id}.${'x'.repeat(32)}`]) {
    const res = await api(`/api/customers/marketing/unsubscribe/${encodeURIComponent(t)}`, {
      method: 'POST',
    });
    assert.equal(res.status, 404, t);
  }
  // Valid signature, wrong tenant host.
  const res = await api(`/api/customers/marketing/unsubscribe/${encodeURIComponent(good)}`, {
    method: 'POST',
    tenant: OTHER_TENANT,
  });
  assert.equal(res.status, 404);
  assert.equal((await consentRow(c.email)).opted_in, true, 'still subscribed');
});

test('tenant wording is what gets recorded; switched off → ticks ignored', { skip }, async () => {
  const label = 'Send me Momentum deals, camps & events';
  const s = await setSettings({ opt_in_label: label });
  assert.equal(s.opt_in_label, label);
  assert.equal(s.opt_in_enabled, true);
  const off = await (await api('/api/customers/offerings')).json();
  assert.equal(off.marketing_opt_in.label, label);

  const c = customer();
  await book(c, { marketing_opt_in: true });
  assert.equal((await consentRow(c.email)).consent_text, label);

  // Omitted label keeps it; disabling hides + ignores.
  const s2 = await setSettings({ opt_in_enabled: false });
  assert.equal(s2.opt_in_label, label);
  assert.equal((await (await api('/api/customers/offerings')).json()).marketing_opt_in.enabled, false);
  const c2 = customer();
  assert.equal((await book(c2, { marketing_opt_in: true })).status, 201, 'booking still works');
  assert.equal(await consentRow(c2.email), null);

  // Back to defaults ('' label = platform default).
  const s3 = await setSettings({ opt_in_enabled: true, opt_in_label: '' });
  assert.equal(s3.opt_in_label, null);
});

test('class checkout: ticked box records class_booking consent', { skip }, async () => {
  const c = customer();
  const res = await api('/api/customers/class-bookings', {
    method: 'POST',
    body: {
      class_instance_id,
      customer: c,
      marketing_opt_in: true,
      success_url: 'https://app.example/ok',
      cancel_url: 'https://app.example/cancel',
    },
  });
  assert.equal(res.status, 201);
  const row = await consentRow(c.email);
  assert.equal(row.opted_in, true);
  assert.equal(row.opt_in_source, 'class_booking');
});

// ---------- signup + account ----------

test('signup opt-in, then the account toggle withdraws and re-grants', { skip }, async () => {
  const plain = await registerMember();
  assert.equal(await consentRow(plain.email), null, 'no box, no row');

  const m = await registerMember({ marketing_opt_in: true, phone: '718-555-0100' });
  const row = await consentRow(m.email);
  assert.equal(row.opt_in_source, 'signup');
  assert.equal(row.phone, '718-555-0100');

  const get = await (await api('/api/me/marketing', { token: m.token })).json();
  assert.equal(get.marketing.opted_in, true);
  assert.equal(get.marketing_opt_in.enabled, true);

  const out = await api('/api/me/marketing', { method: 'PUT', token: m.token, body: { opted_in: false } });
  assert.equal(out.status, 200);
  assert.equal((await out.json()).marketing.opted_in, false);
  assert.equal((await consentRow(m.email)).withdrawal_source, 'account');

  const back = await api('/api/me/marketing', { method: 'PUT', token: m.token, body: { opted_in: true } });
  assert.equal((await back.json()).marketing.opted_in, true);
  const final = await consentRow(m.email);
  assert.equal(final.opt_in_source, 'account');
  assert.equal(final.withdrawn_at, null);
  assert.deepEqual(
    (await events(final.id)).map((e) => e.source),
    ['signup', 'account', 'account'],
  );
});

// ---------- front desk ----------

test('front desk: "customer said yes" records an admin opt-in with the staff user', { skip }, async () => {
  const email = `desk-${randomUUID()}@example.com`;
  const res = await api('/api/admin/bookings', {
    method: 'POST',
    token: adminToken,
    body: {
      offering_id,
      resource_id,
      start_time: '2028-03-06T15:00:00.000Z',
      end_time: '2028-03-06T16:00:00.000Z',
      customer: { full_name: 'Phone Caller', email, marketing_opt_in: true },
    },
  });
  assert.equal(res.status, 201);
  const row = await consentRow(email);
  assert.equal(row.opt_in_source, 'admin');
  assert.match(row.consent_text, /^Staff recorded verbal consent/);
  assert.equal(row.changed_by_user_id, admin_user_id);
  assert.equal((await events(row.id))[0].actor_user_id, admin_user_id);

  const noEmail = await api('/api/admin/bookings', {
    method: 'POST',
    token: adminToken,
    body: {
      offering_id,
      resource_id,
      start_time: '2028-03-06T17:00:00.000Z',
      end_time: '2028-03-06T18:00:00.000Z',
      customer: { full_name: 'Phone Only', phone: '7185550199', marketing_opt_in: true },
    },
  });
  assert.equal(noEmail.status, 400);
});

// ---------- admin list / CSV ----------

test('admin list, counts, search, CSV export and manual record/withdraw', { skip }, async () => {
  const yes = customer(`zed-yes-${randomUUID()}@example.com`);
  await book(yes, { marketing_opt_in: true });
  const no = customer(`zed-no-${randomUUID()}@example.com`);
  await book(no);

  const rec = await api('/api/admin/marketing/consents', {
    method: 'POST',
    token: adminToken,
    body: { email: `Verbal-${randomUUID()}@Example.com`, first_name: 'Val' },
  });
  assert.equal(rec.status, 201);
  const recorded = (await rec.json()).consent;
  assert.equal(recorded.opt_in_source, 'admin');
  assert.equal(recorded.email, recorded.email.toLowerCase());

  const list = await (
    await api('/api/admin/marketing/consents?q=zed-', { token: adminToken })
  ).json();
  assert.deepEqual(list.consents.map((c) => c.email), [yes.email]);
  assert.ok(list.counts.opted_in >= 2);

  const w = await api(`/api/admin/marketing/consents/${recorded.id}/withdraw`, {
    method: 'POST',
    token: adminToken,
  });
  assert.equal(w.status, 200);
  assert.equal((await w.json()).consent.withdrawal_source, 'admin');
  const withdrawn = await (
    await api('/api/admin/marketing/consents?status=withdrawn', { token: adminToken })
  ).json();
  assert.ok(withdrawn.consents.some((c) => c.id === recorded.id));
  assert.ok(withdrawn.consents.every((c) => !c.opted_in));

  const csvRes = await api('/api/admin/marketing/consents.csv', { token: adminToken });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-type'), /text\/csv/);
  assert.match(csvRes.headers.get('content-disposition'), /email-list-/);
  const csv = await csvRes.text();
  assert.ok(csv.startsWith('"Email Address","First Name","Last Name","Phone Number"'));
  assert.ok(csv.includes(yes.email));
  assert.ok(!csv.includes(no.email), 'never-consented customer not exported');
  assert.ok(!csv.includes(recorded.email), 'withdrawn not in the subscriber export');
  const bad = await api('/api/admin/marketing/consents.csv?status=all', { token: adminToken });
  assert.equal(bad.status, 400, 'no "all" export');

  const m = await registerMember();
  const forbidden = await api('/api/admin/marketing/consents', { token: m.token });
  assert.equal(forbidden.status, 403);
});

test('tenant isolation: same email in another tenant is a separate consent', { skip }, async () => {
  const email = `shared-${randomUUID()}@example.com`;
  await pool.query(
    `INSERT INTO marketing_consents (tenant_id, email, opted_in, opted_in_at, opt_in_source, consent_text)
     VALUES ($1, $2, true, now(), 'import', 'x')`,
    [other_tenant_id, email],
  );
  const list = await (
    await api(`/api/admin/marketing/consents?q=${encodeURIComponent(email)}`, { token: adminToken })
  ).json();
  assert.equal(list.consents.length, 0);

  // RLS on the runtime role, not just the WHERE clause.
  const client = await runtimePool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant_id]);
    const r = await client.query(`SELECT count(*)::int AS n FROM marketing_consents WHERE email = $1`, [
      email,
    ]);
    assert.equal(r.rows[0].n, 0);
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
});

// ---------- sync stub ----------

test('sync: never selects never-opted-in contacts; pushed withdrawals go out as unsubscribes', { skip }, async () => {
  const client = await runtimePool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [other_tenant_id]);
    const mk = (email, opted) =>
      client.query(
        `INSERT INTO marketing_consents (tenant_id, email, opted_in, opted_in_at, opt_in_source, consent_text)
         VALUES ($1, $2, $3, CASE WHEN $3 THEN now() END, CASE WHEN $3 THEN 'import' END,
                 CASE WHEN $3 THEN 'x' END) RETURNING id`,
        [other_tenant_id, email, opted],
      );
    const never = (await mk(`never-${randomUUID()}@example.com`, false)).rows[0].id;
    const yes = (await mk(`yes-${randomUUID()}@example.com`, true)).rows[0].id;
    const left = (await mk(`left-${randomUUID()}@example.com`, true)).rows[0].id;
    // `left` was pushed once, then withdrew; `quit` withdrew before any push.
    await client.query(`UPDATE marketing_consents SET synced_at = now(), sync_pending = false WHERE id = $1`, [left]);
    await consentLib.withdrawConsent(client, other_tenant_id, { consentId: left, source: 'provider' });
    const quit = (await mk(`quit-${randomUUID()}@example.com`, true)).rows[0].id;
    await consentLib.withdrawConsent(client, other_tenant_id, { consentId: quit, source: 'admin' });

    const batch = await sync.selectSyncBatch(client, other_tenant_id);
    const ids = batch.map((r) => r.id);
    assert.ok(!ids.includes(never), 'never opted in: not selected');
    assert.ok(!ids.includes(quit), 'withdrew before any push: not selected');
    assert.ok(ids.includes(yes));
    assert.ok(ids.includes(left));

    const ops = sync.toProviderOps(batch.filter((r) => [yes, left].includes(r.id)));
    assert.deepEqual(
      ops.map((o) => [o.consentId, o.op]).sort(),
      [
        [yes, 'subscribe'],
        [left, 'unsubscribe'],
      ].sort(),
    );
    assert.throws(
      () => sync.toProviderOps([{ id: never, opted_in: false, synced_at: null, email: 'x@y.z' }]),
      /refusing/,
    );

    await sync.markSynced(client, other_tenant_id, batch);
    const pending = await client.query(
      `SELECT count(*)::int AS n FROM marketing_consents WHERE tenant_id = $1 AND sync_pending`,
      [other_tenant_id],
    );
    assert.equal(pending.rows[0].n, 0);
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }

  const req = sync.buildMailchimpRequest(
    { audienceId: 'abc123', dataCenter: 'us21' },
    { op: 'subscribe', email: 'Casey@Example.com', firstName: 'Casey', lastName: null },
  );
  assert.equal(req.method, 'PUT');
  assert.match(req.url, /^https:\/\/us21\.api\.mailchimp\.com\/3\.0\/lists\/abc123\/members\/[0-9a-f]{32}$/);
  assert.equal(req.body.status, 'subscribed');
  assert.deepEqual(req.body.merge_fields, { FNAME: 'Casey' });

  // Not configured (no credentials yet) → no-op.
  const res = await sync.runTenantSync(tenant_id, async () => null);
  assert.deepEqual(res, { skipped: 'not_configured' });
});

test('safely(): a failing consent operation leaves the outer transaction usable', { skip }, async () => {
  const client = await runtimePool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant_id]);
    const origError = console.error;
    console.error = () => {};
    const out = await consentLib.safely(
      client,
      'test',
      () => client.query('SELECT * FROM no_such_table_038'),
      'fallback',
    );
    console.error = origError;
    assert.equal(out, 'fallback');
    const r = await client.query('SELECT 1 AS ok');
    assert.equal(r.rows[0].ok, 1);
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
});
