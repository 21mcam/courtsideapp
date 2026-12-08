// Class schedule editing — PATCH /api/admin/class-schedules/:id.
//
// Covers:
//   * Happy path: day + time + resource change moves every unbooked
//     future instance and keeps start_date / generated_through on the
//     new weekday.
//   * A booked instance is left exactly as it was and reported.
//   * A resource conflict skips that one instance without aborting
//     the rest.
//   * Shortening end_date cancels unbooked instances past it and
//     keeps booked ones.
//   * Pause (active=false) stops "generate more" and the daily
//     horizon sweep without cancelling anything; resume restarts it.
//   * offering_id change → 400; nothing to update → 400.
//   * Another tenant's schedule id → 404; member token → 403.
//   * DST: recomputed times hold their wall-clock time on both sides
//     of the November fall-back.
//
// Fixture dates are in 2028 so every instance is "future" whenever
// the suite runs; each test owns a distinct date range because the
// GiST exclusion on class_instances spans every schedule on a
// resource.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { app } from '../src/app.js';

const { runHorizonSweep } = await import('../src/controllers/classSchedules.js');

const TENANT = 'verify-class-schedule-edit';
const OTHER_TENANT = 'verify-class-schedule-edit-b';
const TZ = 'America/New_York';

const skip =
  !process.env.DATABASE_URL_PRIVILEGED &&
  'DATABASE_URL_PRIVILEGED required';

let server;
let baseUrl;
let privilegedPool;
let tenant_id;
let other_tenant_id;
let adminToken;
let memberToken;
let resource_id;
let second_resource_id;
let unlinked_resource_id;
let sweep_resource_id;
let class_offering_id;
let other_offering_id;
const CLASS_CAPACITY = 6;
const CLASS_DURATION_MIN = 60;

async function seedTenant(subdomain) {
  await privilegedPool.query(
    `INSERT INTO tenants (subdomain, name, timezone)
     VALUES ($1, 'Sched Edit Tests', $2)
     ON CONFLICT (subdomain) DO NOTHING`,
    [subdomain, TZ],
  );
  return (
    await privilegedPool.query(`SELECT id FROM tenants WHERE subdomain = $1`, [
      subdomain,
    ])
  ).rows[0].id;
}

async function seedResource(tid, name) {
  return (
    await privilegedPool.query(
      `INSERT INTO resources (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [tid, name],
    )
  ).rows[0].id;
}

async function seedClassOffering(tid, name) {
  return (
    await privilegedPool.query(
      `INSERT INTO offerings
         (tenant_id, name, category, duration_minutes, credit_cost,
          dollar_price, capacity, allow_member_booking, allow_public_booking)
       VALUES ($1, $2, 'classes', $3, 2, 5000, $4, true, true)
       RETURNING id`,
      [tid, name, CLASS_DURATION_MIN, CLASS_CAPACITY],
    )
  ).rows[0].id;
}

before(async () => {
  if (!process.env.DATABASE_URL_PRIVILEGED) return;
  privilegedPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_PRIVILEGED,
  });
  tenant_id = await seedTenant(TENANT);
  other_tenant_id = await seedTenant(OTHER_TENANT);

  const adminEmail = `admin-${randomUUID()}@example.com`;
  const adminPassword = 'correcthorsebatterystaple';
  const u = await privilegedPool.query(
    `INSERT INTO users (tenant_id, email, password_hash, first_name, last_name)
     VALUES ($1, $2, $3, 'Admin', 'Tester') RETURNING id`,
    [tenant_id, adminEmail, await bcrypt.hash(adminPassword, 10)],
  );
  await privilegedPool.query(
    `INSERT INTO tenant_admins (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [tenant_id, u.rows[0].id],
  );

  resource_id = await seedResource(tenant_id, 'Edit Court');
  second_resource_id = await seedResource(tenant_id, 'Edit Court 2');
  unlinked_resource_id = await seedResource(tenant_id, 'Not For Classes');
  sweep_resource_id = await seedResource(tenant_id, 'Sweep Court');
  class_offering_id = await seedClassOffering(tenant_id, 'Evening Clinic');
  other_offering_id = await seedClassOffering(tenant_id, 'Other Clinic');
  await privilegedPool.query(
    `INSERT INTO offering_resources (tenant_id, offering_id, resource_id)
     VALUES ($1, $2, $3), ($1, $2, $4), ($1, $2, $5), ($1, $6, $3)`,
    [
      tenant_id,
      class_offering_id,
      resource_id,
      second_resource_id,
      sweep_resource_id,
      other_offering_id,
    ],
  );

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://localhost:${port}`;
      resolve();
    });
  });

  const adminLogin = await fetch(`${baseUrl}/api/auth/login?tenant=${TENANT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword }),
  });
  if (!adminLogin.ok) throw new Error('admin login failed');
  adminToken = (await adminLogin.json()).token;

  const memberReg = await fetch(
    `${baseUrl}/api/auth/register-member?tenant=${TENANT}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `member-${randomUUID()}@example.com`,
        password: 'correcthorsebatterystaple',
        first_name: 'Member',
        last_name: 'Tester',
      }),
    },
  );
  if (!memberReg.ok) {
    throw new Error(`member registration failed: HTTP ${memberReg.status}`);
  }
  memberToken = (await memberReg.json()).token;
});

after(async () => {
  if (!process.env.DATABASE_URL_PRIVILEGED) return;
  if (privilegedPool) {
    await privilegedPool.query(
      `DELETE FROM tenants WHERE subdomain = ANY($1)`,
      [[TENANT, OTHER_TENANT]],
    );
    await privilegedPool.end();
  }
  if (server) await new Promise((resolve) => server.close(resolve));
});

function adminFetch(path, init = {}) {
  const sep = path.includes('?') ? '&' : '?';
  return fetch(`${baseUrl}${path}${sep}tenant=${TENANT}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
      ...(init.headers ?? {}),
    },
  });
}

async function createSchedule(fields) {
  const res = await adminFetch('/api/admin/class-schedules', {
    method: 'POST',
    body: JSON.stringify({
      offering_id: class_offering_id,
      resource_id,
      ...fields,
    }),
  });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  return body.class_schedule;
}

function patchSchedule(id, fields, token = adminToken) {
  return adminFetch(`/api/admin/class-schedules/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(fields),
    headers: { Authorization: `Bearer ${token}` },
  });
}

// Instances of a schedule, with their tenant-local date for lookup.
async function instancesOf(schedule_id) {
  const r = await privilegedPool.query(
    `SELECT id, resource_id, start_time, end_time, cancelled_at,
            cancellation_reason,
            (start_time AT TIME ZONE $2)::date::text AS local_date
       FROM class_instances
      WHERE class_schedule_id = $1
      ORDER BY start_time`,
    [schedule_id, TZ],
  );
  return r.rows;
}

// A walk-in holding a spot (free class → not_required payment).
async function bookSpot(class_instance_id) {
  await privilegedPool.query(
    `INSERT INTO class_bookings
       (tenant_id, class_instance_id, customer_first_name,
        customer_last_name, customer_email, status,
        amount_due_cents, payment_status)
     VALUES ($1, $2, 'Walk', 'In', $3, 'confirmed', 0, 'not_required')`,
    [tenant_id, class_instance_id, `walkin-${randomUUID()}@example.com`],
  );
}

async function dropSchedule(schedule_id) {
  await privilegedPool.query(
    `DELETE FROM class_bookings WHERE class_instance_id IN
       (SELECT id FROM class_instances WHERE class_schedule_id = $1)`,
    [schedule_id],
  );
  await privilegedPool.query(
    `DELETE FROM class_instances WHERE class_schedule_id = $1`,
    [schedule_id],
  );
  await privilegedPool.query(`DELETE FROM class_schedules WHERE id = $1`, [
    schedule_id,
  ]);
}

const dates = (list) => list.map((e) => e.date);
const iso = (d) => new Date(d).toISOString();

// ============================================================
// happy path
// ============================================================

test('PATCH moves every unbooked future instance to the new day, time and resource', { skip }, async () => {
  // Tuesdays 18:00 — 5/2, 5/9, 5/16, 5/23 (2028).
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '18:00',
    start_date: '2028-05-02',
    end_date: '2028-06-30',
    generate_through: '2028-05-23',
  });
  try {
    const res = await patchSchedule(sched.id, {
      day_of_week: 4, // Thursday
      start_time: '19:30',
      resource_id: second_resource_id,
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));

    assert.deepEqual(dates(body.updated), [
      '2028-05-02',
      '2028-05-09',
      '2028-05-16',
      '2028-05-23',
    ]);
    assert.deepEqual(
      body.updated.map((e) => e.new_date),
      ['2028-05-04', '2028-05-11', '2028-05-18', '2028-05-25'],
    );
    assert.deepEqual(body.kept_booked, []);
    assert.deepEqual(body.skipped_conflict, []);
    assert.deepEqual(body.cancelled, []);

    // The schedule itself: new weekday/time/resource, and the first
    // class date + generator cursor moved onto the new weekday.
    const s = body.class_schedule;
    assert.equal(s.day_of_week, 4);
    assert.equal(s.start_time, '19:30:00');
    assert.equal(s.resource_id, second_resource_id);
    assert.equal(s.offering_id, class_offering_id);
    assert.equal(s.start_date, '2028-05-04');
    assert.equal(s.generated_through, '2028-05-25');
    assert.equal(s.end_date, '2028-06-30');
    assert.equal(s.active, true);

    // DB: Thursdays 19:30 EDT = 23:30 UTC, 60 minutes, on resource 2.
    const rows = await instancesOf(sched.id);
    assert.equal(rows.length, 4);
    assert.deepEqual(
      rows.map((r) => iso(r.start_time)),
      [
        '2028-05-04T23:30:00.000Z',
        '2028-05-11T23:30:00.000Z',
        '2028-05-18T23:30:00.000Z',
        '2028-05-25T23:30:00.000Z',
      ],
    );
    for (const r of rows) {
      assert.equal(r.resource_id, second_resource_id);
      assert.equal(
        new Date(r.end_time) - new Date(r.start_time),
        CLASS_DURATION_MIN * 60 * 1000,
      );
      assert.equal(r.cancelled_at, null);
    }

    // "Generate more" carries on from the new weekday: next is
    // Thursday 6/1, one per week, no double-up in a moved week.
    const gen = await adminFetch(`/api/admin/class-schedules/${sched.id}/generate`, {
      method: 'POST',
      body: JSON.stringify({ through: '2028-06-08' }),
    });
    assert.equal(gen.status, 200);
    assert.equal((await gen.json()).generated, 2);
    const after = await instancesOf(sched.id);
    assert.deepEqual(
      after.map((r) => r.local_date),
      ['2028-05-04', '2028-05-11', '2028-05-18', '2028-05-25', '2028-06-01', '2028-06-08'],
    );
  } finally {
    await dropSchedule(sched.id);
  }
});

test('PATCH that changes nothing reports nothing', { skip }, async () => {
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '06:00',
    start_date: '2028-05-02',
    end_date: '2028-05-09',
  });
  try {
    // '06:00' vs the stored '06:00:00' is not a move.
    const res = await patchSchedule(sched.id, { start_time: '06:00', day_of_week: 2 });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.updated, []);
    assert.deepEqual(body.kept_booked, []);
    assert.deepEqual(body.skipped_conflict, []);
    assert.deepEqual(body.cancelled, []);
  } finally {
    await dropSchedule(sched.id);
  }
});

// ============================================================
// booked instances are never touched
// ============================================================

test('PATCH leaves an instance with a booking exactly as it was and reports it', { skip }, async () => {
  // Tuesdays 10:00 — 6/6, 6/13, 6/20.
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '10:00',
    start_date: '2028-06-06',
    end_date: '2028-06-20',
  });
  try {
    const before = await instancesOf(sched.id);
    const booked = before.find((r) => r.local_date === '2028-06-13');
    await bookSpot(booked.id);

    const res = await patchSchedule(sched.id, {
      start_time: '11:00',
      resource_id: second_resource_id,
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(dates(body.updated), ['2028-06-06', '2028-06-20']);
    assert.deepEqual(dates(body.kept_booked), ['2028-06-13']);
    assert.equal(body.kept_booked[0].class_instance_id, booked.id);
    assert.deepEqual(body.skipped_conflict, []);
    assert.deepEqual(body.cancelled, []);

    const rows = await instancesOf(sched.id);
    const kept = rows.find((r) => r.id === booked.id);
    assert.equal(iso(kept.start_time), iso(booked.start_time));
    assert.equal(iso(kept.end_time), iso(booked.end_time));
    assert.equal(kept.resource_id, resource_id);
    assert.equal(kept.cancelled_at, null);
    for (const r of rows.filter((x) => x.id !== booked.id)) {
      assert.equal(new Date(r.start_time).getUTCHours(), 15); // 11:00 EDT
      assert.equal(r.resource_id, second_resource_id);
    }

    // The booking itself is untouched: still confirmed, no refund.
    const cb = await privilegedPool.query(
      `SELECT status, cancelled_at FROM class_bookings WHERE class_instance_id = $1`,
      [booked.id],
    );
    assert.equal(cb.rows[0].status, 'confirmed');
    assert.equal(cb.rows[0].cancelled_at, null);
  } finally {
    await dropSchedule(sched.id);
  }
});

// ============================================================
// conflicts skip one instance, not the batch
// ============================================================

test('PATCH skips an instance whose new slot is taken and still moves the rest', { skip }, async () => {
  // Tuesdays 09:00 — 7/4, 7/11, 7/18. A one-off class already sits on
  // the same resource 7/11 13:00–14:00 EDT.
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '09:00',
    start_date: '2028-07-04',
    end_date: '2028-07-18',
  });
  const oneoffStart = new Date('2028-07-11T17:00:00.000Z'); // 13:00 EDT
  const oneoffId = (
    await privilegedPool.query(
      `INSERT INTO class_instances (
         tenant_id, class_schedule_id, offering_id, resource_id,
         start_time, end_time, capacity
       ) VALUES ($1, NULL, $2, $3, $4, $5, $6) RETURNING id`,
      [
        tenant_id,
        class_offering_id,
        resource_id,
        oneoffStart,
        new Date(oneoffStart.getTime() + CLASS_DURATION_MIN * 60 * 1000),
        CLASS_CAPACITY,
      ],
    )
  ).rows[0].id;
  try {
    const before = await instancesOf(sched.id);
    const blocked = before.find((r) => r.local_date === '2028-07-11');

    const res = await patchSchedule(sched.id, { start_time: '13:30' });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    // 7/18 comes AFTER the conflict — it moving proves the 23P01 on
    // 7/11 didn't abort the transaction.
    assert.deepEqual(dates(body.updated), ['2028-07-04', '2028-07-18']);
    assert.deepEqual(dates(body.skipped_conflict), ['2028-07-11']);
    assert.equal(body.skipped_conflict[0].reason, 'resource_busy');
    assert.deepEqual(body.kept_booked, []);
    assert.deepEqual(body.cancelled, []);

    const rows = await instancesOf(sched.id);
    assert.deepEqual(
      rows.map((r) => iso(r.start_time)),
      [
        '2028-07-04T17:30:00.000Z',
        iso(blocked.start_time), // still 09:00 EDT
        '2028-07-18T17:30:00.000Z',
      ],
    );
    assert.equal(iso(blocked.start_time), '2028-07-11T13:00:00.000Z');
    // The schedule itself did change.
    assert.equal(body.class_schedule.start_time, '13:30:00');
  } finally {
    await privilegedPool.query(`DELETE FROM class_instances WHERE id = $1`, [oneoffId]);
    await dropSchedule(sched.id);
  }
});

// ============================================================
// end_date shortening
// ============================================================

test('PATCH with an earlier end_date cancels unbooked instances past it and keeps booked ones', { skip }, async () => {
  // Tuesdays 12:00 — 8/1, 8/8, 8/15, 8/22, 8/29.
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '12:00',
    start_date: '2028-08-01',
    end_date: '2028-08-29',
  });
  try {
    const before = await instancesOf(sched.id);
    assert.equal(before.length, 5);
    const booked = before.find((r) => r.local_date === '2028-08-22');
    await bookSpot(booked.id);

    const res = await patchSchedule(sched.id, { end_date: '2028-08-15' });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(dates(body.cancelled), ['2028-08-29']);
    assert.deepEqual(dates(body.kept_booked), ['2028-08-22']);
    assert.deepEqual(body.updated, []);
    assert.deepEqual(body.skipped_conflict, []);
    assert.equal(body.class_schedule.end_date, '2028-08-15');

    const rows = await instancesOf(sched.id);
    const byDate = Object.fromEntries(rows.map((r) => [r.local_date, r]));
    assert.ok(byDate['2028-08-29'].cancelled_at, '8/29 should be cancelled');
    assert.match(byDate['2028-08-29'].cancellation_reason, /ends earlier/);
    assert.equal(byDate['2028-08-22'].cancelled_at, null, 'booked 8/22 stays live');
    for (const d of ['2028-08-01', '2028-08-08', '2028-08-15']) {
      assert.equal(byDate[d].cancelled_at, null, `${d} is on or before the new end`);
    }
    const cb = await privilegedPool.query(
      `SELECT status FROM class_bookings WHERE class_instance_id = $1`,
      [booked.id],
    );
    assert.equal(cb.rows[0].status, 'confirmed');

    // Clearing end_date makes it open-ended again, and the class the
    // shortening cancelled comes back (it would otherwise be gone for
    // good: generated_through already covers that week).
    const open = await patchSchedule(sched.id, { end_date: null });
    const openBody = await open.json();
    assert.equal(open.status, 200, JSON.stringify(openBody));
    assert.equal(openBody.class_schedule.end_date, null);
    assert.deepEqual(openBody.cancelled, []);
    assert.deepEqual(openBody.kept_booked, []);
    assert.deepEqual(dates(openBody.restored), ['2028-08-29']);
    const after = await instancesOf(sched.id);
    assert.equal(after.length, 5);
    assert.ok(after.every((r) => r.cancelled_at === null), 'all five live again');
    assert.equal(
      after.find((r) => r.local_date === '2028-08-29').cancellation_reason,
      null,
    );
  } finally {
    await dropSchedule(sched.id);
  }
});

test("re-extending end_date restores only what the shortening cancelled, at the schedule's current time", { skip }, async () => {
  // Tuesdays 15:00 — 9/5, 9/12, 9/19, 9/26.
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '15:00',
    start_date: '2028-09-05',
    end_date: '2028-09-26',
  });
  let oneoffId;
  try {
    const before = await instancesOf(sched.id);
    assert.equal(before.length, 4);

    // The admin cancels 9/12 by hand — that one must stay cancelled.
    const byHand = before.find((r) => r.local_date === '2028-09-12');
    const cancelRes = await adminFetch(
      `/api/admin/class-instances/${byHand.id}/cancel`,
      { method: 'POST', body: JSON.stringify({ cancellation_reason: 'coach away' }) },
    );
    assert.equal(cancelRes.status, 200, await cancelRes.text());

    // Shorten: 9/19 and 9/26 are cancelled by the schedule.
    const cut = await (await patchSchedule(sched.id, { end_date: '2028-09-05' })).json();
    assert.deepEqual(dates(cut.cancelled), ['2028-09-19', '2028-09-26']);

    // While it is short the class moves to 16:30, and something else
    // takes the cage on 9/26 at that time.
    const moved = await patchSchedule(sched.id, { start_time: '16:30' });
    assert.equal(moved.status, 200);
    oneoffId = (
      await privilegedPool.query(
        `INSERT INTO class_instances
           (tenant_id, offering_id, resource_id, start_time, end_time, capacity)
         VALUES ($1, $2, $3, '2028-09-26T20:00:00Z', '2028-09-26T21:00:00Z', $4)
         RETURNING id`,
        [tenant_id, other_offering_id, resource_id, CLASS_CAPACITY],
      )
    ).rows[0].id;

    // Extending part-way restores nothing past the new end.
    const part = await (await patchSchedule(sched.id, { end_date: '2028-09-19' })).json();
    assert.deepEqual(dates(part.restored), ['2028-09-19']);
    assert.deepEqual(part.skipped_conflict, []);
    assert.equal(iso(part.restored[0].start_time), '2028-09-19T20:30:00.000Z'); // 16:30 EDT

    // Clearing it reaches 9/26, whose slot is now taken → reported.
    const open = await (await patchSchedule(sched.id, { end_date: null })).json();
    assert.deepEqual(open.restored, []);
    assert.deepEqual(dates(open.skipped_conflict), ['2028-09-26']);
    assert.equal(open.skipped_conflict[0].reason, 'resource_busy');

    const rows = await instancesOf(sched.id);
    const byDate = Object.fromEntries(rows.map((r) => [r.local_date, r]));
    assert.equal(byDate['2028-09-19'].cancelled_at, null);
    assert.equal(iso(byDate['2028-09-19'].start_time), '2028-09-19T20:30:00.000Z');
    assert.ok(byDate['2028-09-12'].cancelled_at, 'hand-cancelled 9/12 stays cancelled');
    assert.equal(byDate['2028-09-12'].cancellation_reason, 'coach away');
    assert.ok(byDate['2028-09-26'].cancelled_at, '9/26 could not be put back');
  } finally {
    if (oneoffId) {
      await privilegedPool.query(`DELETE FROM class_instances WHERE id = $1`, [oneoffId]);
    }
    await dropSchedule(sched.id);
  }
});

// ============================================================
// second edit after an instance was left behind
// ============================================================

test("an instance left on the old weekday is moved onto the schedule's weekday by a later edit", { skip }, async () => {
  // Tuesdays 10:00 — 10/3, 10/10, 10/17 (2028).
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '10:00',
    start_date: '2028-10-03',
    end_date: '2028-10-20',
  });
  try {
    const before = await instancesOf(sched.id);
    const booked = before.find((r) => r.local_date === '2028-10-10');
    await bookSpot(booked.id);

    // Tue → Thu: 10/10 is booked, so it stays on Tuesday.
    const first = await (await patchSchedule(sched.id, { day_of_week: 4 })).json();
    assert.deepEqual(dates(first.kept_booked), ['2028-10-10']);
    assert.deepEqual(
      first.updated.map((e) => e.new_date),
      ['2028-10-05', '2028-10-19'],
    );

    // The booking goes away, then the admin only changes the time.
    await privilegedPool.query(
      `DELETE FROM class_bookings WHERE class_instance_id = $1`,
      [booked.id],
    );
    const second = await patchSchedule(sched.id, { start_time: '11:00' });
    const body = await second.json();
    assert.equal(second.status, 200, JSON.stringify(body));
    // The straggler lands on THURSDAY 10/12, not Tuesday 10/10 11:00.
    assert.deepEqual(
      body.updated.map((e) => [e.date, e.new_date]),
      [
        ['2028-10-05', '2028-10-05'],
        ['2028-10-10', '2028-10-12'],
        ['2028-10-19', '2028-10-19'],
      ],
    );
    const rows = await instancesOf(sched.id);
    assert.deepEqual(
      rows.map((r) => iso(r.start_time)),
      [
        '2028-10-05T15:00:00.000Z', // 11:00 EDT
        '2028-10-12T15:00:00.000Z',
        '2028-10-19T15:00:00.000Z',
      ],
    );

    // And a further weekday change (Thu → Fri) keeps every week on
    // the schedule's day.
    const third = await (await patchSchedule(sched.id, { day_of_week: 5 })).json();
    assert.deepEqual(
      third.updated.map((e) => e.new_date),
      ['2028-10-06', '2028-10-13', '2028-10-20'],
    );
  } finally {
    await dropSchedule(sched.id);
  }
});

test('a class whose new slot is already in the past stays put and says why', { skip }, async () => {
  // Tomorrow's class (tenant-local), moved to the weekday before it:
  // within its own week that day is today, at 00:05 — already gone.
  const local = (
    await privilegedPool.query(
      `SELECT ((now() AT TIME ZONE $1)::date + 1)::text AS d,
              EXTRACT(dow FROM (now() AT TIME ZONE $1)::date + 1)::integer AS dow,
              (now() AT TIME ZONE $1)::time < '00:10'::time AS too_early`,
      [TZ],
    )
  ).rows[0];
  if (local.dow === 0 || local.too_early) {
    // Sunday starts the week (no earlier weekday to move to), and in
    // the first minutes after local midnight 00:05 today isn't past.
    return;
  }
  const sched = await createSchedule({
    resource_id: sweep_resource_id,
    day_of_week: local.dow,
    start_time: '23:50',
    start_date: local.d,
    generate_through: local.d,
  });
  try {
    const [inst] = await instancesOf(sched.id);
    const res = await patchSchedule(sched.id, {
      day_of_week: local.dow - 1,
      start_time: '00:05',
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(body.updated, []);
    assert.deepEqual(dates(body.skipped_conflict), [local.d]);
    assert.equal(body.skipped_conflict[0].reason, 'new_time_already_passed');
    const [afterInst] = await instancesOf(sched.id);
    assert.equal(iso(afterInst.start_time), iso(inst.start_time));
  } finally {
    await dropSchedule(sched.id);
  }
});

// ============================================================
// generate / sweep vs. a concurrent edit
// ============================================================

test('generate and the sweep wait for an in-flight schedule edit and honour its result', { skip }, async () => {
  const start = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  const startDate = start.toISOString().slice(0, 10);
  const sched = await createSchedule({
    resource_id: sweep_resource_id,
    day_of_week: start.getUTCDay(),
    start_time: '05:00',
    start_date: startDate,
    generate_through: startDate,
  });
  // Stand-in for a PATCH that holds the schedule row lock mid-flight.
  const editor = await privilegedPool.connect();
  try {
    await editor.query('BEGIN');
    await editor.query(`SELECT id FROM class_schedules WHERE id = $1 FOR UPDATE`, [
      sched.id,
    ]);

    let genDone = false;
    const gen = adminFetch(`/api/admin/class-schedules/${sched.id}/generate`, {
      method: 'POST',
      body: JSON.stringify({}),
    }).then((r) => {
      genDone = true;
      return r;
    });
    let sweepDone = false;
    const sweep = runHorizonSweep({ tenantId: tenant_id }).then((r) => {
      sweepDone = true;
      return r;
    });

    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(genDone, false, 'generate must wait for the schedule lock');
    assert.equal(sweepDone, false, 'the sweep must wait for the schedule lock');

    // The edit pauses the schedule and commits.
    await editor.query(`UPDATE class_schedules SET active = false WHERE id = $1`, [
      sched.id,
    ]);
    await editor.query('COMMIT');

    const genRes = await gen;
    assert.equal(genRes.status, 409, 'generate sees the committed pause');
    await sweep;
    assert.equal(
      (await instancesOf(sched.id)).length,
      1,
      'nothing was generated from a stale copy of the schedule',
    );
  } finally {
    await editor.query('ROLLBACK').catch(() => {});
    editor.release();
    await dropSchedule(sched.id);
  }
});

test('PATCH with end_date before the first class date → 400, nothing changed', { skip }, async () => {
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '07:00',
    start_date: '2028-08-01',
    end_date: '2028-08-08',
  });
  try {
    const res = await patchSchedule(sched.id, { end_date: '2028-07-31' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /on or after/);
    const rows = await instancesOf(sched.id);
    assert.equal(rows.filter((r) => r.cancelled_at === null).length, 2);
  } finally {
    await dropSchedule(sched.id);
  }
});

// ============================================================
// pause / resume
// ============================================================

test('pausing stops generate and the horizon sweep without cancelling anything; resuming restarts it', { skip }, async () => {
  // Near-term schedule so the sweep (which tops up to today + 90d)
  // has work to do: starts 7 days from now, only that one date
  // generated so far.
  const start = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const startDate = start.toISOString().slice(0, 10);
  const sched = await createSchedule({
    resource_id: sweep_resource_id,
    day_of_week: start.getUTCDay(),
    start_time: '06:00',
    start_date: startDate,
    generate_through: startDate,
  });
  try {
    assert.equal((await instancesOf(sched.id)).length, 1);

    const pause = await patchSchedule(sched.id, { active: false });
    const pauseBody = await pause.json();
    assert.equal(pause.status, 200, JSON.stringify(pauseBody));
    assert.equal(pauseBody.class_schedule.active, false);
    assert.deepEqual(pauseBody.cancelled, []);
    assert.deepEqual(pauseBody.updated, []);

    // Existing instance is still live.
    const paused = await instancesOf(sched.id);
    assert.equal(paused.length, 1);
    assert.equal(paused[0].cancelled_at, null);

    // "Generate more" refuses.
    const gen = await adminFetch(`/api/admin/class-schedules/${sched.id}/generate`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(gen.status, 409);
    assert.match((await gen.json()).error, /inactive/);

    // The daily sweep skips it.
    await runHorizonSweep({ tenantId: tenant_id });
    assert.equal((await instancesOf(sched.id)).length, 1);

    // The list shows the paused state.
    const list = await (await adminFetch('/api/admin/class-schedules')).json();
    assert.equal(list.class_schedules.find((s) => s.id === sched.id).active, false);

    // Resume → the sweep fills the horizon again.
    const resume = await patchSchedule(sched.id, { active: true });
    assert.equal(resume.status, 200);
    assert.equal((await resume.json()).class_schedule.active, true);
    await runHorizonSweep({ tenantId: tenant_id });
    assert.ok(
      (await instancesOf(sched.id)).length > 1,
      'sweep should generate again once resumed',
    );
  } finally {
    await dropSchedule(sched.id);
  }
});

// ============================================================
// validation + access
// ============================================================

test('PATCH rejects an offering change with 400 and changes nothing', { skip }, async () => {
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '08:00',
    start_date: '2028-09-05',
    end_date: '2028-09-12',
  });
  try {
    const res = await patchSchedule(sched.id, {
      offering_id: other_offering_id,
      start_time: '08:30',
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /offering cannot be changed/);

    const row = await privilegedPool.query(
      `SELECT offering_id, start_time FROM class_schedules WHERE id = $1`,
      [sched.id],
    );
    assert.equal(row.rows[0].offering_id, class_offering_id);
    assert.equal(row.rows[0].start_time, '08:00:00');
    for (const r of await instancesOf(sched.id)) {
      assert.equal(new Date(r.start_time).getUTCHours(), 12); // 08:00 EDT
    }

    const empty = await patchSchedule(sched.id, {});
    assert.equal(empty.status, 400);
    const bad = await patchSchedule(sched.id, { day_of_week: 9 });
    assert.equal(bad.status, 400);
  } finally {
    await dropSchedule(sched.id);
  }
});

test('PATCH to a resource the offering is not offered on → 409, nothing changed', { skip }, async () => {
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '08:00',
    start_date: '2028-09-19',
    end_date: '2028-09-26',
  });
  try {
    const res = await patchSchedule(sched.id, {
      resource_id: unlinked_resource_id,
      start_time: '08:30',
    });
    assert.equal(res.status, 409);
    const row = await privilegedPool.query(
      `SELECT resource_id, start_time FROM class_schedules WHERE id = $1`,
      [sched.id],
    );
    assert.equal(row.rows[0].resource_id, resource_id);
    assert.equal(row.rows[0].start_time, '08:00:00');
  } finally {
    await dropSchedule(sched.id);
  }
});

test("PATCH with another tenant's schedule id → 404 and the row is untouched", { skip }, async () => {
  const otherResource = await seedResource(other_tenant_id, 'Other Court');
  const otherOffering = await seedClassOffering(other_tenant_id, 'Other Tenant Clinic');
  await privilegedPool.query(
    `INSERT INTO offering_resources (tenant_id, offering_id, resource_id)
     VALUES ($1, $2, $3)`,
    [other_tenant_id, otherOffering, otherResource],
  );
  const otherSched = (
    await privilegedPool.query(
      `INSERT INTO class_schedules (
         tenant_id, offering_id, resource_id, day_of_week, start_time, start_date
       ) VALUES ($1, $2, $3, 2, '18:00', '2028-05-02') RETURNING id`,
      [other_tenant_id, otherOffering, otherResource],
    )
  ).rows[0].id;

  const res = await patchSchedule(otherSched, { active: false, start_time: '19:00' });
  assert.equal(res.status, 404);

  const row = await privilegedPool.query(
    `SELECT active, start_time FROM class_schedules WHERE id = $1`,
    [otherSched],
  );
  assert.equal(row.rows[0].active, true);
  assert.equal(row.rows[0].start_time, '18:00:00');

  // Unknown and malformed ids are 404s too, not 500s.
  assert.equal((await patchSchedule(randomUUID(), { active: false })).status, 404);
  assert.equal((await patchSchedule('not-a-uuid', { active: false })).status, 404);
});

test('PATCH with a member token → 403', { skip }, async () => {
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '08:00',
    start_date: '2028-10-03',
    end_date: '2028-10-03',
  });
  try {
    const res = await patchSchedule(sched.id, { active: false }, memberToken);
    assert.equal(res.status, 403);
    const row = await privilegedPool.query(
      `SELECT active FROM class_schedules WHERE id = $1`,
      [sched.id],
    );
    assert.equal(row.rows[0].active, true);
  } finally {
    await dropSchedule(sched.id);
  }
});

// ============================================================
// DST
// ============================================================

test('recomputed times keep their wall-clock time across the DST fall-back', { skip }, async () => {
  // US clocks fall back Sunday 2028-11-05. Tuesdays 18:00 on either
  // side: 10/31 is EDT (UTC-4), 11/7 is EST (UTC-5).
  const sched = await createSchedule({
    day_of_week: 2,
    start_time: '18:00',
    start_date: '2028-10-31',
    end_date: '2028-11-07',
  });
  try {
    const before = await instancesOf(sched.id);
    assert.deepEqual(
      before.map((r) => iso(r.start_time)),
      ['2028-10-31T22:00:00.000Z', '2028-11-07T23:00:00.000Z'],
    );

    // Move to Sundays 07:15 — 10/29 (EDT) and 11/5, the changeover day
    // itself (07:15 is after the 2am switch, so EST).
    const res = await patchSchedule(sched.id, { day_of_week: 0, start_time: '07:15' });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(
      body.updated.map((e) => [e.date, e.new_date]),
      [
        ['2028-10-31', '2028-10-29'],
        ['2028-11-07', '2028-11-05'],
      ],
    );
    assert.equal(body.class_schedule.start_date, '2028-10-29');

    const rows = await instancesOf(sched.id);
    assert.deepEqual(
      rows.map((r) => iso(r.start_time)),
      ['2028-10-29T11:15:00.000Z', '2028-11-05T12:15:00.000Z'],
    );
    // Same wall clock both weeks, and still a 60-minute class.
    const local = await privilegedPool.query(
      `SELECT to_char(start_time AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI') AS s,
              to_char(end_time AT TIME ZONE $2, 'HH24:MI') AS e
         FROM class_instances WHERE class_schedule_id = $1 ORDER BY start_time`,
      [sched.id, TZ],
    );
    assert.deepEqual(local.rows, [
      { s: '2028-10-29 07:15', e: '08:15' },
      { s: '2028-11-05 07:15', e: '08:15' },
    ]);
  } finally {
    await dropSchedule(sched.id);
  }
});
