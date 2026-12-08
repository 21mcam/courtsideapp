// Class schedules + recurrence generator — Phase 4 slice 2.
//
// Admins create a recurring schedule ("every Tuesday 6pm starting
// 2026-05-12 through 2026-07-21") and the generator materializes
// class_instance rows for the dates within the chosen horizon. The
// schema's UNIQUE INDEX on (tenant_id, class_schedule_id, start_time)
// makes regeneration idempotent.
//
// DST: Postgres `(date + time) AT TIME ZONE tz` resolves the local
// wall-clock instant correctly across spring-forward / fall-back. We
// compute each occurrence per-iteration through SQL, not via JS Date
// math, so DST drift never enters the picture.
//
// Skipped occurrences:
//   * Already-generated dates (unique index hit) → skipped silently,
//     reported in `skipped_count`.
//   * Resource conflict at that slot (e.g. an existing one-off class
//     instance or rental booking) → the GiST exclusion / overlap
//     trigger raises 23P01; we catch per-row and report under
//     `conflicted_count` so the admin knows to resolve manually.
//
// The generator advances `generated_through` to the last date it
// *attempted* (inserted, skipped, or conflicted), so re-running a
// generate call always picks up where it left off and never loops
// over dates that aren't going to change.

import { z } from 'zod';

import { pool } from '../db/pool.js';
import { cancelInstanceWithRoster } from './classes.js';

// ---------- helpers ----------

// Iterate dates in [from, to] inclusive (both YYYY-MM-DD strings),
// yielding { date, dow } pairs where dow matches the schedule.
// Date arithmetic in UTC to dodge DST — these are calendar dates,
// not instants.
function* eachMatchingDay(fromIso, toIso, day_of_week) {
  const fromMs = Date.parse(`${fromIso}T00:00:00Z`);
  const toMs = Date.parse(`${toIso}T00:00:00Z`);
  for (let ms = fromMs; ms <= toMs; ms += 24 * 60 * 60 * 1000) {
    const d = new Date(ms);
    if (d.getUTCDay() === day_of_week) {
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      yield `${y}-${m}-${dd}`;
    }
  }
}

// Default horizon: 90 days from start_date (or generated_through).
function defaultHorizon(fromIso) {
  const ms = Date.parse(`${fromIso}T00:00:00Z`) + 90 * 24 * 60 * 60 * 1000;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function dateAfter(iso) {
  const ms = Date.parse(`${iso}T00:00:00Z`) + 24 * 60 * 60 * 1000;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

// Calendar-date shift (YYYY-MM-DD ± n days). Same UTC trick as above:
// these are dates, not instants.
function addDays(iso, n) {
  const d = new Date(Date.parse(`${iso}T00:00:00Z`) + n * 24 * 60 * 60 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function dateMin(a, b) {
  return a <= b ? a : b;
}

// Run the generator for a schedule over [from, to] inclusive. Caller
// supplies an open transaction-bound db. Returns counts + the last
// date attempted. Does NOT update class_schedules.generated_through —
// caller does that so it can compose with other writes.
async function runGenerator({ db, tenant, schedule, fromIso, toIso, durationMin, capacity }) {
  let generated = 0;
  let skipped = 0;
  let conflicted = 0;
  let lastAttempted = null;

  for (const dateIso of eachMatchingDay(fromIso, toIso, schedule.day_of_week)) {
    lastAttempted = dateIso;

    // Convert (dateIso + start_time) at tenant tz → UTC instants for
    // both endpoints. Postgres handles DST in a single round-trip.
    const tsRes = await db.query(
      `SELECT
         ($1::date + $2::time)::timestamp AT TIME ZONE $3                           AS start_ts,
         ($1::date + $2::time)::timestamp AT TIME ZONE $3 + ($4 * INTERVAL '1 minute') AS end_ts`,
      [dateIso, schedule.start_time, tenant.timezone, durationMin],
    );
    const { start_ts, end_ts } = tsRes.rows[0];

    // Postgres aborts the entire transaction on any statement error,
    // so a per-row catch + continue would poison the outer tx and
    // every subsequent query would fail. Wrap each INSERT in a
    // SAVEPOINT subtransaction; ROLLBACK TO undoes the failed row
    // without aborting the outer tx.
    await db.query('SAVEPOINT generate_one');
    try {
      const insertRes = await db.query(
        `INSERT INTO class_instances (
           tenant_id, class_schedule_id, offering_id, resource_id,
           start_time, end_time, capacity
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7
         )
         ON CONFLICT (tenant_id, class_schedule_id, start_time)
           WHERE class_schedule_id IS NOT NULL
           DO NOTHING
         RETURNING id`,
        [
          tenant.id,
          schedule.id,
          schedule.offering_id,
          schedule.resource_id,
          start_ts,
          end_ts,
          capacity,
        ],
      );
      await db.query('RELEASE SAVEPOINT generate_one');
      if (insertRes.rows.length === 1) {
        generated += 1;
      } else {
        skipped += 1;
      }
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT generate_one');
      // GiST exclusion (resource overlap) or cross-table booking
      // overlap trigger raise here. Don't let one conflict kill the
      // whole batch — admin can resolve manually and re-run.
      if (err.code === '23P01') {
        conflicted += 1;
        continue;
      }
      throw err;
    }
  }

  return { generated, skipped, conflicted, lastAttempted };
}

// ---------- POST /api/admin/class-schedules ----------

const createSchema = z.object({
  offering_id: z.string().uuid(),
  resource_id: z.string().uuid(),
  day_of_week: z.number().int().min(0).max(6),
  start_time: z
    .string()
    .regex(/^\d{2}:\d{2}(:\d{2})?$/, 'start_time must be HH:MM or HH:MM:SS'),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'start_date must be YYYY-MM-DD'),
  end_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'end_date must be YYYY-MM-DD')
    .nullable()
    .optional(),
  // Defaults to start_date + 90 days. Capped at end_date if set.
  generate_through: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'generate_through must be YYYY-MM-DD')
    .optional(),
});

export async function createClassSchedule(req, res, next) {
  try {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const { offering_id, resource_id, day_of_week, start_time, start_date, end_date, generate_through } = parsed.data;
    const { tenant, db } = req;

    // start_date day-of-week must match (schema CHECK also enforces;
    // catching here gives a friendlier error).
    const startDow = new Date(`${start_date}T00:00:00Z`).getUTCDay();
    if (startDow !== day_of_week) {
      return res.status(400).json({
        error: `start_date ${start_date} is day ${startDow} but schedule day_of_week is ${day_of_week}`,
      });
    }
    if (end_date && end_date < start_date) {
      return res.status(400).json({ error: 'end_date must be on or after start_date' });
    }

    // Pull offering for duration + capacity defaults.
    const offerRes = await db.query(
      `SELECT id, duration_minutes, capacity, active
         FROM offerings
        WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, offering_id],
    );
    if (offerRes.rows.length === 0) {
      return res.status(404).json({ error: 'offering not found' });
    }
    const offering = offerRes.rows[0];
    if (!offering.active) {
      return res.status(409).json({ error: 'offering is inactive' });
    }
    if (offering.capacity === 1) {
      return res.status(409).json({
        error: 'offering is a rental (capacity 1); schedules are for classes only',
      });
    }

    // Determine generation horizon. Default = start_date + 90 days,
    // capped at end_date if set.
    let horizon = generate_through ?? defaultHorizon(start_date);
    if (end_date) horizon = dateMin(horizon, end_date);
    if (horizon < start_date) horizon = start_date;

    // Insert the schedule. Trigger validates link/active state.
    let schedule;
    try {
      const r = await db.query(
        `INSERT INTO class_schedules (
           tenant_id, offering_id, resource_id,
           day_of_week, start_time, start_date, end_date
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7
         )
         RETURNING id, offering_id, resource_id, day_of_week,
                   start_time, start_date, end_date, generated_through,
                   active, created_at`,
        [
          tenant.id,
          offering_id,
          resource_id,
          day_of_week,
          start_time,
          start_date,
          end_date ?? null,
        ],
      );
      schedule = r.rows[0];
    } catch (err) {
      // Trigger / FK error translation.
      if (err.code === '23503' || err.code === '23514' || err.code === '23P01') {
        return res.status(409).json({ error: err.message });
      }
      throw err;
    }

    // Run initial generation [start_date, horizon].
    const result = await runGenerator({
      db,
      tenant,
      schedule,
      fromIso: start_date,
      toIso: horizon,
      durationMin: offering.duration_minutes,
      capacity: offering.capacity,
    });

    if (result.lastAttempted) {
      await db.query(
        `UPDATE class_schedules SET generated_through = $1
          WHERE tenant_id = $2 AND id = $3`,
        [result.lastAttempted, tenant.id, schedule.id],
      );
      schedule.generated_through = result.lastAttempted;
    }

    res.status(201).json({
      class_schedule: schedule,
      generated: result.generated,
      skipped: result.skipped,
      conflicted: result.conflicted,
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/admin/class-schedules ----------

export async function listClassSchedules(req, res, next) {
  try {
    const result = await req.db.query(
      `SELECT cs.id, cs.offering_id, cs.resource_id,
              cs.day_of_week, cs.start_time, cs.start_date,
              cs.end_date, cs.generated_through, cs.active,
              cs.created_at, cs.updated_at,
              o.name AS offering_name,
              r.name AS resource_name,
              COALESCE((
                SELECT count(*) FROM class_instances ci
                 WHERE ci.tenant_id = cs.tenant_id
                   AND ci.class_schedule_id = cs.id
                   AND ci.cancelled_at IS NULL
              ), 0)::integer AS active_instance_count
         FROM class_schedules cs
         JOIN offerings o ON o.tenant_id = cs.tenant_id AND o.id = cs.offering_id
         JOIN resources r ON r.tenant_id = cs.tenant_id AND r.id = cs.resource_id
        WHERE cs.tenant_id = $1
        ORDER BY cs.created_at DESC`,
      [req.tenant.id],
    );
    res.json({ class_schedules: result.rows });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/admin/class-schedules/:id ----------
//
// Edit or pause a schedule. Body: any of start_time, day_of_week,
// resource_id, end_date (null = open-ended), active. The offering is
// fixed for the life of a schedule — the composite FK on
// class_instances (tenant_id, class_schedule_id, offering_id) forbids
// drift — so an offering_id change is a 400.
//
// Already-generated instances: only FUTURE, non-cancelled ones are
// considered. Past and in-progress instances are history; cancelled
// ones stay cancelled.
//   * nobody booked   → moved in place to the new day/time/resource.
//                       If the move hits the resource-overlap
//                       exclusion (23P01) the instance stays where it
//                       was and is reported under skipped_conflict.
//   * someone booked  → left exactly as it is, reported under
//                       kept_booked. No emails, no refunds, no moves —
//                       the admin sorts those out by hand.
//   * end_date pulled earlier → unbooked instances after it are
//                       cancelled through cancelInstanceWithRoster
//                       (the same path as the admin cancel button);
//                       booked ones are kept and reported.
//   * end_date pushed later or cleared → future instances that an
//                       earlier end_date shortening cancelled (and only
//                       those — a class the admin cancelled by hand
//                       stays cancelled) are put back on the schedule's
//                       current day/time/resource and reported under
//                       `restored`. Without this the shortening would
//                       be one-way: generated_through already covers
//                       those weeks and the cancelled rows hold the
//                       generator's unique index, so nothing would
//                       ever refill them.
//   * active=false    → pause: /generate and the daily horizon sweep
//                       both skip inactive schedules. Existing
//                       instances are NOT cancelled. active=true
//                       resumes.
//
// A day_of_week change moves each instance within its own Sun–Sat
// week (Tue → Thu = +2 days, Thu → Tue = -2 days). The target date is
// anchored on the schedule's weekday, not on "old date + delta", so an
// instance an earlier edit left behind on the old weekday (it was
// booked, or its new slot was taken) lands on the right day when a
// later edit finally moves it. start_date and generated_through shift
// by the weekday delta: start_date has to
// stay on the schedule's weekday (table CHECK), and generated_through
// has to stay week-aligned or the next generate pass would create a
// second class in a week whose instance was kept.
//
// Times are computed in SQL — (local date + start_time) AT TIME ZONE
// tenant tz — exactly like the generator, so a 6pm class stays 6pm on
// both sides of a DST change. Each instance keeps its own length.

const updateSchema = z.object({
  resource_id: z.string().uuid().optional(),
  day_of_week: z.number().int().min(0).max(6).optional(),
  start_time: z
    .string()
    .regex(/^\d{2}:\d{2}(:\d{2})?$/, 'start_time must be HH:MM or HH:MM:SS')
    .optional(),
  end_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'end_date must be YYYY-MM-DD')
    .nullable()
    .optional(),
  active: z.boolean().optional(),
});

// cancellation_reason stamped on instances cancelled by an end_date
// shortening. It is also how a later end_date extension recognises
// the instances it may put back, so don't reword it casually.
const SCHEDULE_END_CANCEL_REASON = 'class schedule now ends earlier';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SCHEDULE_COLUMNS = `id, offering_id, resource_id, day_of_week,
                   start_time, start_date, end_date, generated_through,
                   active, created_at, updated_at`;

export async function updateClassSchedule(req, res, next) {
  try {
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const patch = parsed.data;
    const { tenant, db, user } = req;
    const id = req.params.id;

    if (!UUID_RE.test(id)) {
      return res.status(404).json({ error: 'class schedule not found' });
    }

    // Lock the schedule so two edits can't interleave their instance
    // moves.
    const schedRes = await db.query(
      `SELECT ${SCHEDULE_COLUMNS}
         FROM class_schedules
        WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
      [tenant.id, id],
    );
    if (schedRes.rows.length === 0) {
      return res.status(404).json({ error: 'class schedule not found' });
    }
    const current = schedRes.rows[0];

    if (
      req.body?.offering_id !== undefined &&
      req.body.offering_id !== current.offering_id
    ) {
      return res.status(400).json({
        error:
          "a schedule's offering cannot be changed; pause this schedule and create a new one for the other offering",
      });
    }
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: 'nothing to update' });
    }

    const nextDow = patch.day_of_week ?? current.day_of_week;
    const nextStartTime = patch.start_time ?? current.start_time;
    const nextResource = patch.resource_id ?? current.resource_id;
    const nextEndDate =
      patch.end_date !== undefined
        ? patch.end_date
        : current.end_date && toIsoDate(current.end_date);
    const nextActive = patch.active ?? current.active;

    const dayDelta = nextDow - current.day_of_week;
    const nextStartDate = addDays(toIsoDate(current.start_date), dayDelta);
    if (nextEndDate && nextEndDate < nextStartDate) {
      return res.status(400).json({
        error: `end_date must be on or after the schedule's first class date (${nextStartDate})`,
      });
    }

    let schedule;
    try {
      const r = await db.query(
        `UPDATE class_schedules
            SET resource_id = $3,
                day_of_week = $4,
                start_time = $5,
                end_date = $6,
                active = $7,
                start_date = start_date + $8::integer,
                generated_through = generated_through + $8::integer
          WHERE tenant_id = $1 AND id = $2
          RETURNING ${SCHEDULE_COLUMNS}`,
        [
          tenant.id,
          id,
          nextResource,
          nextDow,
          nextStartTime,
          nextEndDate ?? null,
          nextActive,
          dayDelta,
        ],
      );
      schedule = r.rows[0];
    } catch (err) {
      // Same translation as create: the validity trigger / composite
      // FK reject a resource the offering isn't offered on (or an
      // inactive one).
      if (err.code === '23503' || err.code === '23514' || err.code === '23P01') {
        return res.status(409).json({ error: err.message });
      }
      throw err;
    }

    const resourceChanged = nextResource !== current.resource_id;
    // "Maybe changed" — the per-instance time_differs check below
    // decides whether a given instance actually moves ('18:00' vs the
    // stored '18:00:00' is not a move).
    const timingPatched =
      patch.day_of_week !== undefined || patch.start_time !== undefined;
    // Only an end_date the admin actually changed cancels anything; a
    // day_of_week change on its own may carry the last class a few
    // days past an untouched end_date, and that class just moves.
    const currentEndDate = current.end_date ? toIsoDate(current.end_date) : null;
    const endDatePatched =
      patch.end_date !== undefined &&
      Boolean(nextEndDate) &&
      nextEndDate !== currentEndDate;

    // Pushed later, or cleared on a schedule that had one.
    const endDateExtended =
      patch.end_date !== undefined &&
      currentEndDate !== null &&
      (!nextEndDate || nextEndDate > currentEndDate);

    const report = {
      updated: [],
      kept_booked: [],
      skipped_conflict: [],
      cancelled: [],
      restored: [],
    };

    if (resourceChanged || timingPatched || endDatePatched) {
      // Future, live instances only. FOR UPDATE OF ci serializes
      // against the class-booking path (which locks the instance row
      // before taking a seat), so "nobody booked" can't go stale
      // between this read and the move.
      const instRes = await db.query(
        `SELECT ci.id, ci.resource_id, ci.start_time, ci.end_time,
                l.local_date::text                 AS local_date,
                w.new_date::text                   AS new_date,
                n.new_start,
                n.new_start + (ci.end_time - ci.start_time) AS new_end,
                n.new_start <> ci.start_time       AS time_differs,
                n.new_start <= now()               AS new_start_passed,
                EXISTS (
                  SELECT 1 FROM class_bookings cb
                   WHERE cb.tenant_id = ci.tenant_id
                     AND cb.class_instance_id = ci.id
                     AND cb.status <> 'cancelled'
                ) AS booked
           FROM class_instances ci
          CROSS JOIN LATERAL (
            SELECT (ci.start_time AT TIME ZONE $5)::date AS local_date
          ) l
          CROSS JOIN LATERAL (
            -- the schedule's weekday within this instance's Sun–Sat week
            SELECT l.local_date
                     - EXTRACT(dow FROM l.local_date)::integer
                     + $3::integer AS new_date
          ) w
          CROSS JOIN LATERAL (
            SELECT (w.new_date + $4::time)::timestamp
                     AT TIME ZONE $5 AS new_start
          ) n
          WHERE ci.tenant_id = $1
            AND ci.class_schedule_id = $2
            AND ci.cancelled_at IS NULL
            AND ci.start_time > now()
          ORDER BY ci.start_time
            FOR UPDATE OF ci`,
        [tenant.id, id, schedule.day_of_week, schedule.start_time, tenant.timezone],
      );

      for (const inst of instRes.rows) {
        const moveTime = timingPatched && inst.time_differs;
        // Only instances still on the schedule's old resource follow
        // it; a per-instance resource override stays put.
        const moveResource =
          resourceChanged && inst.resource_id === current.resource_id;
        const targetDate = moveTime ? inst.new_date : inst.local_date;

        if (inst.booked) {
          const pastNewEnd = endDatePatched && inst.local_date > nextEndDate;
          if (moveTime || moveResource || pastNewEnd) {
            report.kept_booked.push({
              class_instance_id: inst.id,
              date: inst.local_date,
            });
          }
          continue;
        }

        if (endDatePatched && targetDate > nextEndDate) {
          await cancelInstanceWithRoster({
            db,
            tenant,
            userId: user.user_id,
            id: inst.id,
            reason: SCHEDULE_END_CANCEL_REASON,
          });
          report.cancelled.push({
            class_instance_id: inst.id,
            date: inst.local_date,
          });
          continue;
        }

        if (!moveTime && !moveResource) continue;

        // e.g. today is Wednesday and this week's Thursday class would
        // move to Monday. Never move a class into the past.
        if (moveTime && inst.new_start_passed) {
          report.skipped_conflict.push({
            class_instance_id: inst.id,
            date: inst.local_date,
            reason: 'new_time_already_passed',
          });
          continue;
        }

        const newStart = moveTime ? inst.new_start : inst.start_time;
        const newEnd = moveTime ? inst.new_end : inst.end_time;

        // Per-instance SAVEPOINT, same reason as the generator: one
        // conflict must not abort the transaction for the rest.
        await db.query('SAVEPOINT move_one');
        try {
          await db.query(
            `UPDATE class_instances
                SET start_time = $3, end_time = $4, resource_id = $5
              WHERE tenant_id = $1 AND id = $2`,
            [
              tenant.id,
              inst.id,
              newStart,
              newEnd,
              moveResource ? nextResource : inst.resource_id,
            ],
          );
          await db.query('RELEASE SAVEPOINT move_one');
          report.updated.push({
            class_instance_id: inst.id,
            date: inst.local_date,
            new_date: targetDate,
            start_time: newStart,
          });
        } catch (err) {
          await db.query('ROLLBACK TO SAVEPOINT move_one');
          // 23P01: another class or a rental booking already holds the
          // resource at the new time (GiST exclusion / cross-table
          // overlap trigger). 23505: a cancelled instance of this same
          // schedule already sits on the new start time.
          if (err.code === '23P01' || err.code === '23505') {
            report.skipped_conflict.push({
              class_instance_id: inst.id,
              date: inst.local_date,
              reason: 'resource_busy',
            });
            continue;
          }
          throw err;
        }
      }
    }

    if (endDateExtended) {
      // Put back what an earlier shortening took away. Same weekday
      // anchoring + AT TIME ZONE arithmetic as the move above, so a
      // schedule whose day or time changed in between gets its classes
      // back where the schedule now says they belong.
      const goneRes = await db.query(
        `SELECT ci.id, ci.start_time,
                l.local_date::text AS local_date,
                w.new_date::text   AS new_date,
                n.new_start,
                n.new_start + (ci.end_time - ci.start_time) AS new_end,
                n.new_start <= now() AS new_start_passed
           FROM class_instances ci
          CROSS JOIN LATERAL (
            SELECT (ci.start_time AT TIME ZONE $5)::date AS local_date
          ) l
          CROSS JOIN LATERAL (
            SELECT l.local_date
                     - EXTRACT(dow FROM l.local_date)::integer
                     + $3::integer AS new_date
          ) w
          CROSS JOIN LATERAL (
            SELECT (w.new_date + $4::time)::timestamp
                     AT TIME ZONE $5 AS new_start
          ) n
          WHERE ci.tenant_id = $1
            AND ci.class_schedule_id = $2
            AND ci.cancelled_at IS NOT NULL
            AND ci.cancellation_reason = $6
            AND ci.start_time > now()
          ORDER BY ci.start_time
            FOR UPDATE OF ci`,
        [
          tenant.id,
          id,
          schedule.day_of_week,
          schedule.start_time,
          tenant.timezone,
          SCHEDULE_END_CANCEL_REASON,
        ],
      );

      for (const inst of goneRes.rows) {
        // Still past the (new) end date → stays cancelled.
        if (nextEndDate && inst.new_date > nextEndDate) continue;
        if (inst.new_start_passed) continue;

        await db.query('SAVEPOINT restore_one');
        try {
          await db.query(
            `UPDATE class_instances
                SET cancelled_at = NULL,
                    cancellation_reason = NULL,
                    cancelled_by_user_id = NULL,
                    start_time = $3,
                    end_time = $4,
                    resource_id = $5
              WHERE tenant_id = $1 AND id = $2`,
            [tenant.id, inst.id, inst.new_start, inst.new_end, schedule.resource_id],
          );
          await db.query('RELEASE SAVEPOINT restore_one');
          report.restored.push({
            class_instance_id: inst.id,
            date: inst.new_date,
            start_time: inst.new_start,
          });
        } catch (err) {
          await db.query('ROLLBACK TO SAVEPOINT restore_one');
          // 23P01 / 23505: something else took the slot while the
          // class was cancelled. 23514 / 23503: the validity trigger
          // re-runs on un-cancel and the offering or resource has
          // since been switched off. Either way it stays cancelled
          // and the admin is told.
          if (err.code === '23P01' || err.code === '23505') {
            report.skipped_conflict.push({
              class_instance_id: inst.id,
              date: inst.new_date,
              reason: 'resource_busy',
            });
            continue;
          }
          if (err.code === '23514' || err.code === '23503') {
            report.skipped_conflict.push({
              class_instance_id: inst.id,
              date: inst.new_date,
              reason: 'not_bookable',
            });
            continue;
          }
          throw err;
        }
      }
    }

    res.json({ class_schedule: schedule, ...report });
  } catch (err) {
    next(err);
  }
}

// ---------- POST /api/admin/class-schedules/:id/generate ----------
//
// Extends generation through a new horizon. Body: { through: 'YYYY-MM-DD' }.
// Default horizon = generated_through + 90 days (or start_date + 90
// days if never generated). Capped at end_date.

const generateSchema = z.object({
  through: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'through must be YYYY-MM-DD')
    .optional(),
});

export async function generateClassSchedule(req, res, next) {
  try {
    const parsed = generateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const { through } = parsed.data;
    const { tenant, db } = req;
    const id = req.params.id;

    // FOR UPDATE: the same row lock PATCH takes. Without it a
    // generate that read the schedule just before an edit/pause
    // committed would keep inserting instances from its stale copy
    // (old day/time/resource, or still "active") and then overwrite
    // generated_through.
    const schedRes = await db.query(
      `SELECT id, offering_id, resource_id, day_of_week, start_time,
              start_date, end_date, generated_through, active
         FROM class_schedules
        WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
      [tenant.id, id],
    );
    if (schedRes.rows.length === 0) {
      return res.status(404).json({ error: 'class schedule not found' });
    }
    const schedule = schedRes.rows[0];
    if (!schedule.active) {
      return res
        .status(409)
        .json({ error: 'class schedule is inactive; reactivate before generating' });
    }

    // Pull offering for duration + capacity (snapshot of "now").
    const offerRes = await db.query(
      `SELECT duration_minutes, capacity, active
         FROM offerings
        WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, schedule.offering_id],
    );
    const offering = offerRes.rows[0];
    if (!offering || !offering.active) {
      return res
        .status(409)
        .json({ error: 'offering is inactive; cannot generate' });
    }

    // Resume from the day after generated_through, or from start_date
    // if nothing's been generated yet.
    const fromIso = schedule.generated_through
      ? dateAfter(toIsoDate(schedule.generated_through))
      : toIsoDate(schedule.start_date);

    // Default horizon = fromIso + 90 days, capped at end_date.
    let toIso = through ?? defaultHorizon(fromIso);
    if (schedule.end_date) toIso = dateMin(toIso, toIsoDate(schedule.end_date));

    if (toIso < fromIso) {
      // Already generated through end_date or beyond. No-op.
      return res.json({
        class_schedule_id: id,
        generated: 0,
        skipped: 0,
        conflicted: 0,
        generated_through: schedule.generated_through,
        note: 'nothing to generate; horizon at or before existing generated_through',
      });
    }

    const result = await runGenerator({
      db,
      tenant,
      schedule,
      fromIso,
      toIso,
      durationMin: offering.duration_minutes,
      capacity: offering.capacity,
    });

    let newGeneratedThrough = schedule.generated_through
      ? toIsoDate(schedule.generated_through)
      : null;
    if (result.lastAttempted) {
      newGeneratedThrough = result.lastAttempted;
      await db.query(
        `UPDATE class_schedules SET generated_through = $1
          WHERE tenant_id = $2 AND id = $3`,
        [result.lastAttempted, tenant.id, id],
      );
    }

    res.json({
      class_schedule_id: id,
      generated: result.generated,
      skipped: result.skipped,
      conflicted: result.conflicted,
      generated_through: newGeneratedThrough,
    });
  } catch (err) {
    next(err);
  }
}

// ---------- scheduled horizon extension ----------
//
// Without this, class instances stop materializing ~90 days after a
// schedule was created (the generator only runs when an admin hits
// POST /:id/generate). The daily sweep keeps every active schedule's
// generated_through rolling ~90 days (defaultHorizon) ahead, so
// classes never silently vanish from the calendar.
//
// TODO: outbox/pg_cron — replace the Node interval in src/server.js
// with pg_cron once enabled in Supabase. The generator is idempotent
// (unique index + ON CONFLICT DO NOTHING), so overlap is harmless.

// Today as a UTC calendar date. The horizon is a coarse 90-day
// window, so tenant-local vs UTC "today" (max ±1 day) is immaterial.
function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

// Extend generation for every active schedule of one tenant whose
// generated_through has fallen inside the refill window. `db` must be
// a transaction-bound client with the tenant GUC set; `tenant` needs
// { id, timezone }. Returns per-tenant counts. Idempotent.
export async function extendTenantScheduleHorizons(db, tenant) {
  const target = defaultHorizon(todayIso()); // today + 90 days

  const schedRes = await db.query(
    `SELECT cs.id, cs.offering_id, cs.resource_id, cs.day_of_week,
            cs.start_time, cs.start_date, cs.end_date, cs.generated_through,
            o.duration_minutes, o.capacity
       FROM class_schedules cs
       JOIN offerings o
         ON o.tenant_id = cs.tenant_id AND o.id = cs.offering_id
      WHERE cs.tenant_id = $1
        AND cs.active
        AND o.active
        AND (cs.generated_through IS NULL OR cs.generated_through < $2::date)
        AND (cs.end_date IS NULL
             OR cs.generated_through IS NULL
             OR cs.generated_through < cs.end_date)
        FOR UPDATE OF cs`,
    [tenant.id, target],
  );

  // FOR UPDATE OF cs above: serializes with PATCH (edit / pause) the
  // same way /generate does. A schedule edited or paused while we
  // waited is re-read at its committed state (or dropped from the
  // result if it is no longer active).

  let schedules_extended = 0;
  let generated = 0;
  let conflicted = 0;

  for (const schedule of schedRes.rows) {
    const fromIso = schedule.generated_through
      ? dateAfter(toIsoDate(schedule.generated_through))
      : toIsoDate(schedule.start_date);
    let toIso = target;
    if (schedule.end_date) toIso = dateMin(toIso, toIsoDate(schedule.end_date));
    if (toIso < fromIso) continue; // already generated through end_date

    const result = await runGenerator({
      db,
      tenant,
      schedule,
      fromIso,
      toIso,
      durationMin: schedule.duration_minutes,
      capacity: schedule.capacity,
    });
    generated += result.generated;
    conflicted += result.conflicted;

    if (result.lastAttempted) {
      await db.query(
        `UPDATE class_schedules SET generated_through = $1
          WHERE tenant_id = $2 AND id = $3`,
        [result.lastAttempted, tenant.id, schedule.id],
      );
      schedules_extended += 1;
    }
  }

  return { schedules_extended, generated, conflicted };
}

// Cross-tenant daily sweep for the scheduler (src/server.js). Same
// shape as runCleanupSweep: per-tenant transaction with the RLS GUC
// set, per-tenant error isolation. Pass { tenantId } to scope to one
// tenant (tests use this so suites never touch each other's data).
export async function runHorizonSweep({ tenantId } = {}) {
  const tenantsRes = tenantId
    ? await pool.query(
        'SELECT id, timezone FROM tenant_lookup WHERE id = $1',
        [tenantId],
      )
    : await pool.query('SELECT id, timezone FROM tenant_lookup');

  const results = [];
  for (const t of tenantsRes.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.current_tenant_id', $1, true)",
        [t.id],
      );
      const counts = await extendTenantScheduleHorizons(client, t);
      await client.query('COMMIT');
      results.push({ tenant_id: t.id, ...counts });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(
        `[scheduler] class-schedule horizon extension failed for tenant ${t.id}:`,
        err,
      );
    } finally {
      client.release();
    }
  }
  return results;
}

// pg returns date columns as Date objects (UTC midnight). Coerce to
// YYYY-MM-DD string for the generator's date math.
function toIsoDate(d) {
  if (typeof d === 'string') return d.slice(0, 10);
  if (d instanceof Date) {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
  }
  throw new Error(`expected date or string, got ${typeof d}`);
}
