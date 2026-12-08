// Member booking flow — Phase 3 slice 2.
//
// POST /api/bookings (authenticated, requires member_id in JWT).
//
// The flow inside one withTenantContext transaction:
//
//   1. Resolve the offering: must exist, active, capacity = 1
//      (rentals only — class bookings are a separate flow), and
//      allow_member_booking = true.
//   2. Resolve the offering↔resource link: must exist, active.
//   3. Compute end_time from start_time + offering.duration_minutes.
//   3a. Enforce booking_policies advance-window:
//        min_advance_booking_minutes ≤ (start - now) ≤
//        max_advance_booking_days × 1440 minutes.
//   4. SELECT FOR UPDATE on the resource row. Serializes concurrent
//      booking attempts on the same resource — the second waiter
//      sees the first attempt's INSERT before re-checking.
//   5. Re-validate availability:
//        a. start..end fits inside an operating_hours window
//           for the day-of-week (in tenant timezone).
//        b. No overlapping blackout (any of three target shapes:
//           facility / resource / offering).
//        c. No overlapping non-cancelled booking on this resource.
//        d. No overlapping non-cancelled class_instance.
//   6. INSERT the booking row (status = 'confirmed', payment shape
//      member-style: amount_due_cents = 0, credit_cost_charged =
//      offering.credit_cost, payment_status = 'not_required').
//   7. Call apply_credit_change with reason='booking_spend' and the
//      newly-inserted booking_id. Insufficient credits raises
//      check_violation; we map to 400 and the whole transaction
//      rolls back, removing the booking row we just inserted.
//
// Belt-and-suspenders: even if the SELECT FOR UPDATE is bypassed
// somehow, the bookings table's partial GiST exclusion constraint
// (status <> 'cancelled', overlapping time_range on same resource)
// will reject the second INSERT.
//
// Plan-allowed-categories IS enforced here (and in the class-booking
// flow): a member whose current plan whitelists categories gets a 403
// when the offering's category isn't in the whitelist. Members with
// no current subscription (admin-granted credits) are unrestricted.
// Walk-in/cash flows are unaffected.

import { z } from 'zod';

import {
  sendBookingConfirmation,
  sendBookingCancellation,
  notifyStaffOfBooking,
} from '../services/email.js';
import {
  getAdvancePolicy,
  advanceWindowViolation,
} from '../lib/advanceWindow.js';
import {
  findMissingWaiverSignature,
  WAIVER_REQUIRED_CODE,
} from './waivers.js';
import { dependentIdSchema, participantName, resolveDependent } from '../lib/dependents.js';

// "Casey Member" for the staff notification's Who line; null when the
// member row is somehow missing. Shared with the class-booking flow.
export function memberFullName(member) {
  if (!member) return null;
  return [member.first_name, member.last_name].filter(Boolean).join(' ') || null;
}

// Enforce plans.allowed_categories for a member booking. Returns null
// when the booking may proceed, or { plan_name, category } when the
// member's current plan whitelists categories and `category` isn't in
// the whitelist (callers turn that into a 403). The member's current
// plan is the active plan period of their (at most one, by partial
// unique index) non-terminal subscription; NULL allowed_categories
// means "all categories allowed". Members with no current
// subscription — admin-granted or leftover credits — are
// unrestricted. Shared by the rental flow here and the class flow in
// classBookings.js.
export async function findPlanCategoryRestriction(
  db,
  tenantId,
  memberId,
  category,
) {
  const r = await db.query(
    `SELECT p.name AS plan_name,
            p.allowed_categories::text[] AS allowed_categories
       FROM subscriptions s
       JOIN subscription_plan_periods spp
         ON spp.tenant_id = s.tenant_id
        AND spp.subscription_id = s.id
        AND spp.ended_at IS NULL
       JOIN plans p
         ON p.tenant_id = spp.tenant_id
        AND p.id = spp.plan_id
      WHERE s.tenant_id = $1
        AND s.member_id = $2
        AND s.status IN ('pending', 'active', 'past_due', 'incomplete')
      ORDER BY s.created_at DESC
      LIMIT 1`,
    [tenantId, memberId],
  );
  const plan = r.rows[0];
  if (!plan?.allowed_categories) return null;
  if (plan.allowed_categories.includes(category)) return null;
  return { plan_name: plan.plan_name, category };
}

const createBookingSchema = z.object({
  offering_id: z.string().uuid(),
  resource_id: z.string().uuid(),
  start_time: z.string().datetime({
    message: 'start_time must be ISO 8601 (e.g. 2027-01-04T14:00:00.000Z)',
  }),
  // Who attends (migration 034): one of the member's family; absent or
  // null = the member. Credits still come off the member's balance.
  dependent_id: dependentIdSchema,
});

export async function createMemberBooking(req, res, next) {
  try {
    if (!req.user?.member_id) {
      return res
        .status(403)
        .json({ error: 'must be signed in as a member to book' });
    }
    const { tenant, db, user } = req;
    const member_id = user.member_id;

    const parsed = createBookingSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const { offering_id, resource_id, start_time } = parsed.data;

    const who = await resolveDependent(db, tenant.id, member_id, parsed.data.dependent_id);
    if (who.error) return res.status(who.error.status).json(who.error.body);

    // 1. Offering
    const offerRes = await db.query(
      `SELECT id, name, category, duration_minutes, credit_cost,
              capacity, active, allow_member_booking
         FROM offerings
        WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, offering_id],
    );
    if (offerRes.rows.length === 0) {
      return res.status(404).json({ error: 'offering not found' });
    }
    const offering = offerRes.rows[0];
    if (!offering.active) {
      return res
        .status(409)
        .json({ error: 'this session type is no longer offered' });
    }
    if (offering.capacity !== 1) {
      return res.status(409).json({
        error: 'class offerings use the class booking flow, not /api/bookings',
      });
    }
    if (!offering.allow_member_booking) {
      return res.status(403).json({ error: 'offering does not allow member bookings' });
    }

    // 1a. Plan category whitelist. A member on a restricted plan
    //     (e.g. Class Pack: allowed_categories = ['classes']) can't
    //     spend credits outside the whitelist.
    const restriction = await findPlanCategoryRestriction(
      db,
      tenant.id,
      member_id,
      offering.category,
    );
    if (restriction) {
      return res.status(403).json({
        error: `your plan "${restriction.plan_name}" does not include the "${restriction.category}" category`,
      });
    }

    // 1b. Liability waiver. When the tenant requires one, the member
    //     must have signed the CURRENT waiver_version. The distinct
    //     `code` lets the booking UI open the waiver modal, sign via
    //     POST /api/waivers/sign, and retry automatically.
    //     Per participant (migration 034): booking for a family member
    //     needs THEIR signature; dependent_id in the 409 tells the UI
    //     whom the waiver modal is for.
    const missingWaiver = await findMissingWaiverSignature(db, tenant.id, {
      memberId: member_id,
      dependentId: who.dependent?.id ?? null,
    });
    if (missingWaiver) {
      return res.status(409).json({
        error: who.dependent
          ? `${who.dependent.first_name} needs a signed liability waiver before booking`
          : 'a signed liability waiver is required before booking',
        code: WAIVER_REQUIRED_CODE,
        waiver_version: missingWaiver.waiver_version,
        dependent_id: who.dependent?.id ?? null,
      });
    }

    // 2. Offering↔resource link
    const linkRes = await db.query(
      `SELECT active FROM offering_resources
        WHERE tenant_id = $1 AND offering_id = $2 AND resource_id = $3`,
      [tenant.id, offering_id, resource_id],
    );
    // Resource-DEPENDENT failures carry code 'slot_conflict': the
    // booking UI's "No preference" flow retries the same time on the
    // next resource only for these (lib/availability.js). Failures
    // that would hit every resource identically (inactive offering,
    // advance-window policy) stay uncoded so the client surfaces the
    // real error instead of looping on "that time was just taken".
    if (linkRes.rows.length === 0 || !linkRes.rows[0].active) {
      return res.status(409).json({
        error: 'offering not offered on this resource',
        code: 'slot_conflict',
      });
    }

    // 3. Compute window
    const start = new Date(start_time);
    const end = new Date(start.getTime() + offering.duration_minutes * 60 * 1000);

    // 3a. Advance-booking window policy (shared with the walk-in
    //     create + reschedule paths — src/lib/advanceWindow.js).
    //
    //     Admin-initiated bookings (when this endpoint is later wired
    //     to an admin-on-behalf-of-member path) bypass — admins may
    //     legitimately book outside member windows. For now this
    //     endpoint is member-only, so the gate applies unconditionally.
    const advancePolicy = await getAdvancePolicy(db, tenant.id);
    const advanceViolation = advanceWindowViolation(advancePolicy, start);
    if (advanceViolation) {
      return res.status(409).json({ error: advanceViolation });
    }

    // 4. Lock the resource row to serialize concurrent attempts on it.
    //    If the resource doesn't exist (or RLS hides it), this returns
    //    no rows and we 404. RLS shouldn't hide it because we're in
    //    the tenant context, but defense in depth.
    const lockRes = await db.query(
      `SELECT active, name FROM resources
        WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [tenant.id, resource_id],
    );
    if (lockRes.rows.length === 0) {
      return res.status(404).json({ error: 'resource not found' });
    }
    if (!lockRes.rows[0].active) {
      return res
        .status(409)
        .json({ error: 'resource is inactive', code: 'slot_conflict' });
    }
    const resource_name = lockRes.rows[0].name;

    // 5a. Operating hours: at least one row must contain [start, end].
    //     Convert the row's local open/close times to UTC for the
    //     calendar date in tenant timezone.
    //     Edge: a slot starting just before a DST transition could
    //     straddle it. The same AT TIME ZONE logic applies — Postgres
    //     handles it correctly.
    //
    //     We compute the LOCAL date for `start` in tenant timezone
    //     so we look up the right day-of-week and the right calendar
    //     date for the open/close time math.
    const dateAndDow = await db.query(
      `SELECT
         (($1::timestamptz AT TIME ZONE $2)::date)        AS local_date,
         EXTRACT(DOW FROM ($1::timestamptz AT TIME ZONE $2))::integer AS dow`,
      [start.toISOString(), tenant.timezone],
    );
    const { local_date, dow } = dateAndDow.rows[0];

    const opCheck = await db.query(
      `SELECT 1 FROM operating_hours
        WHERE tenant_id = $1
          AND resource_id = $2
          AND day_of_week = $3
          AND ($4::date + open_time)::timestamp  AT TIME ZONE $5 <= $6
          AND ($4::date + close_time)::timestamp AT TIME ZONE $5 >= $7
        LIMIT 1`,
      [tenant.id, resource_id, dow, local_date, tenant.timezone, start, end],
    );
    if (opCheck.rows.length === 0) {
      return res.status(409).json({
        error: 'requested slot is outside operating hours',
        code: 'slot_conflict',
      });
    }

    // 5b. Blackouts
    const blackoutCheck = await db.query(
      `SELECT 1 FROM blackouts
        WHERE tenant_id = $1
          AND tstzrange(starts_at, ends_at, '[)') && tstzrange($2, $3, '[)')
          AND (
            (resource_id IS NULL AND offering_id IS NULL)
            OR resource_id = $4
            OR offering_id = $5
          )
        LIMIT 1`,
      [tenant.id, start, end, resource_id, offering_id],
    );
    if (blackoutCheck.rows.length > 0) {
      return res
        .status(409)
        .json({ error: 'requested slot is blacked out', code: 'slot_conflict' });
    }

    // 5c. Existing bookings on this resource. When the overlapping
    //     booking is this member's OWN (double-submit, retry after a
    //     lost response), say so and deliberately DON'T tag it as a
    //     slot_conflict — the client's no-preference retry loop must
    //     never "fail over" to a second resource and double-charge a
    //     member who already holds the time.
    const overlapBookings = await db.query(
      `SELECT member_id FROM bookings
        WHERE tenant_id = $1 AND resource_id = $2
          AND status <> 'cancelled'
          AND time_range && tstzrange($3, $4, '[)')
        LIMIT 1`,
      [tenant.id, resource_id, start, end],
    );
    if (overlapBookings.rows.length > 0) {
      if (overlapBookings.rows[0].member_id === member_id) {
        return res.status(409).json({
          error: 'you already have this time booked — check your bookings',
        });
      }
      return res
        .status(409)
        .json({ error: 'slot already booked', code: 'slot_conflict' });
    }

    // 5d. Class instances on this resource
    const overlapClasses = await db.query(
      `SELECT 1 FROM class_instances
        WHERE tenant_id = $1 AND resource_id = $2
          AND cancelled_at IS NULL
          AND time_range && tstzrange($3, $4, '[)')
        LIMIT 1`,
      [tenant.id, resource_id, start, end],
    );
    if (overlapClasses.rows.length > 0) {
      return res.status(409).json({
        error: 'slot conflicts with an existing class instance',
        code: 'slot_conflict',
      });
    }

    // 6. Insert the booking row.
    let booking;
    try {
      const bookRes = await db.query(
        `INSERT INTO bookings (
           tenant_id, offering_id, resource_id, member_id, dependent_id,
           start_time, end_time, status,
           amount_due_cents, credit_cost_charged, payment_status
         ) VALUES (
           $1, $2, $3, $4, $8, $5, $6, 'confirmed', 0, $7, 'not_required'
         )
         RETURNING id, offering_id, resource_id, member_id, dependent_id,
                   start_time, end_time, status,
                   credit_cost_charged, payment_status, created_at`,
        [
          tenant.id,
          offering_id,
          resource_id,
          member_id,
          start,
          end,
          offering.credit_cost,
          who.dependent?.id ?? null,
        ],
      );
      booking = bookRes.rows[0];
    } catch (err) {
      // Belt-and-suspenders: GiST exclusion catches concurrent races
      // that slipped past the SELECT FOR UPDATE somehow.
      if (err.code === '23P01') {
        return res.status(409).json({
          error: 'slot already booked (concurrent)',
          code: 'slot_conflict',
        });
      }
      throw err;
    }

    // 7. Spend credits via apply_credit_change. If insufficient
    //    credits the function raises check_violation; the surrounding
    //    transaction rolls back, undoing the booking INSERT above.
    try {
      const creditRes = await db.query(
        `SELECT entry_id, balance_after FROM apply_credit_change(
           $1, $2, $3, 'booking_spend', NULL, $4, $5, NULL
         )`,
        [
          tenant.id,
          member_id,
          -offering.credit_cost,
          user.user_id,
          booking.id,
        ],
      );
      const { entry_id, balance_after } = creditRes.rows[0];

      // Confirmation email — sent AFTER the transaction commits (res
      // 'finish' fires after withTenantContext's COMMIT flushes),
      // fire-and-forget. Contact lookup runs inside the tx (DB work
      // only); the send itself never does (CLAUDE.md).
      // TODO: outbox for reliability-critical delivery.
      const contactRes = await db.query(
        `SELECT email, first_name, last_name, phone FROM members
          WHERE tenant_id = $1 AND id = $2`,
        [tenant.id, member_id],
      );
      const contact = contactRes.rows[0];
      if (contact?.email) {
        res.on('finish', () => {
          sendBookingConfirmation({
            tenant,
            to: contact.email,
            recipientName: contact.first_name,
            offeringName: offering.name,
            resourceName: resource_name,
            startTime: booking.start_time,
            creditCost: offering.credit_cost,
            participantName: participantName(who.dependent),
          }).catch((err) =>
            console.error('[email] booking confirmation send failed:', err),
          );
        });
      }
      // Tell the facility too (migration 039) — same post-commit
      // timing. The helper no-ops unless the tenant turned staff
      // notifications on, and for staff who are also members.
      res.on('finish', () => {
        if (res.statusCode >= 400) return;
        notifyStaffOfBooking({
          tenant,
          actor: user,
          event: 'booked',
          source: 'member',
          personName: memberFullName(contact),
          personEmail: contact?.email ?? null,
          personPhone: contact?.phone ?? null,
          participantName: participantName(who.dependent),
          offeringName: offering.name,
          resourceName: resource_name,
          startTime: booking.start_time,
          creditCost: offering.credit_cost,
        });
      });

      res.status(201).json({ booking, ledger_entry_id: entry_id, balance_after });
    } catch (err) {
      if (err.code === '23514') {
        // insufficient credits / amount=0 / tenant mismatch
        return res
          .status(400)
          .json({ error: err.message || 'credit change rejected' });
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
}

// POST /api/bookings/:id/cancel — member self-cancel (or admin
// override). Honors booking_policies' three-field cancellation
// model:
//   * hours_before >= free_cancel_hours_before        → 100% refund
//   * partial_refund_hours_before <= hours_before
//     < free_cancel_hours_before                      → partial_refund_percent
//   * hours_before < partial_refund_hours_before      → 0% refund
//   * If partial_refund_* are NULL, only the full / none tiers apply.
//
// allow_member_self_cancel = false blocks members but admins still
// can. The booking status MUST be 'confirmed' — completed/no_show/
// already-cancelled bookings can't be re-cancelled.
//
// Refund is floor(credit_cost_charged * refund_percent / 100).
// If > 0 and the booking has a member, apply_credit_change is
// called with reason='booking_refund'. UPDATE booking + refund
// happen in the same withTenantContext transaction.
export async function cancelMemberBooking(req, res, next) {
  try {
    if (!req.user?.user_id) {
      return res.status(401).json({ error: 'authentication required' });
    }
    const { tenant, db, user } = req;
    const id = req.params.id;

    // Look up the booking. RLS scopes by tenant; an id from another
    // tenant simply returns no rows. Offering/resource names and the
    // customer contact ride along for the cancellation email.
    const bookingRes = await db.query(
      `SELECT b.id, b.member_id, b.offering_id, b.resource_id,
              b.start_time, b.end_time, b.status,
              b.credit_cost_charged, b.payment_status,
              b.amount_paid_cents, b.amount_refunded_cents,
              b.payment_method,
              b.cancelled_at,
              b.customer_first_name, b.customer_email,
              o.name AS offering_name,
              r.name AS resource_name,
              d.first_name AS dependent_first_name,
              d.last_name AS dependent_last_name
         FROM bookings b
         JOIN offerings o ON o.tenant_id = b.tenant_id AND o.id = b.offering_id
         JOIN resources r ON r.tenant_id = b.tenant_id AND r.id = b.resource_id
    LEFT JOIN dependents d ON d.tenant_id = b.tenant_id AND d.id = b.dependent_id
        WHERE b.tenant_id = $1 AND b.id = $2`,
      [tenant.id, id],
    );
    if (bookingRes.rows.length === 0) {
      return res.status(404).json({ error: 'booking not found' });
    }
    const booking = bookingRes.rows[0];

    // Auth: own member booking, or admin.
    const isAdmin = !!user.admin_id;
    const isOwnMemberBooking =
      booking.member_id && booking.member_id === user.member_id;
    if (!isAdmin && !isOwnMemberBooking) {
      return res
        .status(403)
        .json({ error: 'cannot cancel a booking that does not belong to you' });
    }

    // Status gate.
    if (booking.status !== 'confirmed') {
      return res.status(409).json({
        error: `booking is ${booking.status}; only confirmed bookings can be cancelled`,
      });
    }

    // Pull tenant booking policy. If no row exists (older tenants),
    // use schema defaults.
    const policyRes = await db.query(
      `SELECT free_cancel_hours_before, partial_refund_hours_before,
              partial_refund_percent, allow_member_self_cancel
         FROM booking_policies
        WHERE tenant_id = $1`,
      [tenant.id],
    );
    const policy = policyRes.rows[0] ?? {
      free_cancel_hours_before: 24,
      partial_refund_hours_before: null,
      partial_refund_percent: null,
      allow_member_self_cancel: true,
    };

    if (!isAdmin && isOwnMemberBooking && !policy.allow_member_self_cancel) {
      return res
        .status(403)
        .json({ error: 'self-cancellation is disabled by tenant policy' });
    }

    // Compute refund tier from time-until-start.
    const startMs = new Date(booking.start_time).getTime();
    const nowMs = Date.now();
    const hoursBefore = (startMs - nowMs) / (60 * 60 * 1000);

    let refundPercent = 0;
    if (hoursBefore >= policy.free_cancel_hours_before) {
      refundPercent = 100;
    } else if (
      policy.partial_refund_hours_before != null &&
      policy.partial_refund_percent != null &&
      hoursBefore >= policy.partial_refund_hours_before
    ) {
      refundPercent = policy.partial_refund_percent;
    }

    const refundCredits = Math.floor(
      (booking.credit_cost_charged * refundPercent) / 100,
    );

    // Mark cancelled. The schema's lifecycle CHECKs require
    // cancelled_at when status='cancelled'.
    await db.query(
      `UPDATE bookings
          SET status = 'cancelled',
              cancelled_at = now(),
              cancelled_by_type = $1,
              cancelled_by_user_id = $2,
              cancellation_reason = $3
        WHERE tenant_id = $4 AND id = $5`,
      [
        isAdmin ? 'admin' : 'member',
        user.user_id,
        typeof req.body?.cancellation_reason === 'string'
          ? req.body.cancellation_reason
          : null,
        tenant.id,
        id,
      ],
    );

    // Refund if applicable. Only meaningful for member bookings with
    // a positive credit_cost_charged.
    let refund_entry_id = null;
    let balance_after = null;
    if (refundCredits > 0 && booking.member_id) {
      const refundRes = await db.query(
        `SELECT entry_id, balance_after FROM apply_credit_change(
           $1, $2, $3, 'booking_refund', NULL, $4, $5, NULL
         )`,
        [
          tenant.id,
          booking.member_id,
          refundCredits,
          user.user_id,
          booking.id,
        ],
      );
      refund_entry_id = refundRes.rows[0].entry_id;
      balance_after = refundRes.rows[0].balance_after;
    }

    // Cancellation email to whoever booked: the member (looked up
    // inside the tx) or the walk-in customer stored on the row. Sent
    // AFTER the transaction commits (res 'finish' fires after
    // withTenantContext's COMMIT flushes), fire-and-forget.
    // TODO: outbox for reliability-critical delivery.
    let emailTo = booking.customer_email;
    let emailName = booking.customer_first_name;
    let memberContact = null;
    if (booking.member_id) {
      const contactRes = await db.query(
        `SELECT email, first_name, last_name, phone FROM members
          WHERE tenant_id = $1 AND id = $2`,
        [tenant.id, booking.member_id],
      );
      memberContact = contactRes.rows[0] ?? null;
      emailTo = memberContact?.email ?? null;
      emailName = memberContact?.first_name ?? null;
    }
    // Tell the facility when a MEMBER cancels their own booking
    // (migration 039). This endpoint also serves admins: the helper
    // drops the notification when the caller has an admin_id — the
    // same isAdmin test that stamps cancelled_by_type above — because
    // staff already know what they just did. Non-admins can only reach
    // this point for their own member booking, so source is 'member'.
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      notifyStaffOfBooking({
        tenant,
        actor: user,
        event: 'cancelled',
        source: 'member',
        personName: memberFullName(memberContact),
        personEmail: memberContact?.email ?? null,
        personPhone: memberContact?.phone ?? null,
        participantName: booking.dependent_first_name
          ? `${booking.dependent_first_name} ${booking.dependent_last_name}`
          : null,
        offeringName: booking.offering_name,
        resourceName: booking.resource_name,
        startTime: booking.start_time,
        creditCost: booking.credit_cost_charged,
        refundCredits,
      });
    });
    if (emailTo) {
      const to = emailTo;
      const recipientName = emailName;
      res.on('finish', () => {
        sendBookingCancellation({
          tenant,
          to,
          recipientName,
          offeringName: booking.offering_name,
          resourceName: booking.resource_name,
          startTime: booking.start_time,
          refundCredits,
        }).catch((err) =>
          console.error('[email] booking cancellation send failed:', err),
        );
      });
    }

    // Cancelling does NOT touch Stripe: money a walk-in paid online
    // stays with the tenant until the operator refunds it in their
    // Stripe dashboard (no in-app refund path yet). Surface what's
    // still held so the admin UI can say so instead of implying the
    // customer was made whole. Always 0 for member bookings
    // (payment_status 'not_required').
    // In-person payments (migration 037: cash/card recorded by staff)
    // are refunded at the desk, not in Stripe — reported separately.
    const paidCents = ['paid', 'partial_refund'].includes(booking.payment_status)
      ? booking.amount_paid_cents - booking.amount_refunded_cents
      : 0;
    const stripeRefundDueCents = booking.payment_method ? 0 : paidCents;
    const inPersonRefundDueCents = booking.payment_method ? paidCents : 0;

    res.json({
      booking_id: id,
      status: 'cancelled',
      refund_credits: refundCredits,
      refund_percent: refundPercent,
      balance_after,
      refund_entry_id,
      payment_status: booking.payment_status,
      stripe_refund_due_cents: stripeRefundDueCents,
      in_person_refund_due_cents: inPersonRefundDueCents,
      payment_method: booking.payment_method,
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/bookings/:id/mark-no-show — admin-only. Transitions a
// confirmed booking whose start_time has passed into 'no_show'
// state and stamps audit fields.
//
// Honors booking_policies.no_show_action:
//   * 'none' / 'forfeit_credits' — no further system action. Member
//     keeps the credit debit from booking creation; no refund. (The
//     two are identical at the system layer; the distinction is a
//     tenant-facing label.)
//   * 'charge_fee' — TODO Phase 5 (needs Stripe Connect to charge
//     the customer a fee). For now the booking is marked no_show
//     and the policy.no_show_fee_cents is included in the response
//     so the admin UI can surface it; actual charging happens later.
//   * 'block_member' — TODO future; needs a member.blocked column.
//
// Permission: admin only. Members can't mark themselves as no-show.
//
// State gate: booking must currently be 'confirmed'. Future-dated
// bookings can't be no-show'd — use cancel instead.
export async function markBookingNoShow(req, res, next) {
  try {
    if (!req.user?.admin_id) {
      return res.status(403).json({ error: 'admin role required' });
    }
    const { tenant, db, user } = req;
    const id = req.params.id;

    const bookingRes = await db.query(
      `SELECT id, member_id, start_time, status
         FROM bookings
        WHERE tenant_id = $1 AND id = $2`,
      [tenant.id, id],
    );
    if (bookingRes.rows.length === 0) {
      return res.status(404).json({ error: 'booking not found' });
    }
    const booking = bookingRes.rows[0];

    if (booking.status !== 'confirmed') {
      return res.status(409).json({
        error: `booking is ${booking.status}; only confirmed bookings can be marked no-show`,
      });
    }

    // Can't no-show a future booking. The transition is "they didn't
    // show up at the booked time," which only makes sense after the
    // booked time has passed. (Strictly, after start_time — the
    // booking's window is [start, end); no-show is judged at start.)
    if (new Date(booking.start_time).getTime() > Date.now()) {
      return res.status(409).json({
        error: 'cannot mark no-show on a booking whose start_time is in the future',
      });
    }

    // Look up policy for the response. Schema defaults if no row.
    const policyRes = await db.query(
      `SELECT no_show_action, no_show_fee_cents
         FROM booking_policies WHERE tenant_id = $1`,
      [tenant.id],
    );
    const policy = policyRes.rows[0] ?? {
      no_show_action: 'none',
      no_show_fee_cents: null,
    };

    await db.query(
      `UPDATE bookings
          SET status = 'no_show',
              no_show_marked_at = now(),
              no_show_marked_by = $1
        WHERE tenant_id = $2 AND id = $3`,
      [user.user_id, tenant.id, id],
    );

    // For Phase 3 we don't auto-charge fees or auto-block members.
    // The response surfaces the policy so the admin UI can prompt
    // for the fee collection / blocking workflow until those land.
    res.json({
      booking_id: id,
      status: 'no_show',
      policy_action: policy.no_show_action,
      policy_fee_cents: policy.no_show_fee_cents,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/offerings — member-facing offering catalog.
//
// Returns active rental offerings (capacity = 1) that allow member
// booking, plus the list of active resources each is offered on.
// The booking UI uses this to populate the offering picker.
//
// Plan-allowed-categories filtering is NOT applied to this listing —
// enforcement happens at booking time (createMemberBooking 403s).
// Filtering the catalog view down to the member's whitelist is a
// future UI polish, not a correctness gate.
export async function listBookableOfferings(req, res, next) {
  try {
    const result = await req.db.query(
      `SELECT o.id, o.name, o.category, o.duration_minutes,
              o.credit_cost, o.dollar_price, o.display_order,
              COALESCE(
                (
                  SELECT json_agg(json_build_object(
                    'id', r.id, 'name', r.name, 'display_order', r.display_order
                  ) ORDER BY r.display_order, r.name)
                    FROM offering_resources orx
                    JOIN resources r
                      ON r.tenant_id = orx.tenant_id AND r.id = orx.resource_id
                   WHERE orx.tenant_id = o.tenant_id
                     AND orx.offering_id = o.id
                     AND orx.active
                     AND r.active
                ),
                '[]'::json
              ) AS resources
         FROM offerings o
        WHERE o.tenant_id = $1
          AND o.active
          AND o.allow_member_booking
          AND o.capacity = 1
        ORDER BY o.display_order ASC, o.name ASC`,
      [req.tenant.id],
    );
    res.json({ offerings: result.rows });
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/me — list the authenticated member's bookings.
// Useful for "my bookings" UI and for tests to verify state.
export async function listMyBookings(req, res, next) {
  try {
    if (!req.user?.member_id) {
      return res
        .status(403)
        .json({ error: 'must be signed in as a member to view bookings' });
    }
    const result = await req.db.query(
      `SELECT b.id, b.offering_id, b.resource_id, b.start_time, b.end_time,
              b.status, b.credit_cost_charged, b.payment_status,
              b.cancelled_at, b.created_at,
              o.name AS offering_name,
              r.name AS resource_name,
              b.dependent_id, d.first_name AS participant_first_name
         FROM bookings b
         JOIN offerings o ON o.tenant_id = b.tenant_id AND o.id = b.offering_id
         JOIN resources r ON r.tenant_id = b.tenant_id AND r.id = b.resource_id
         LEFT JOIN dependents d ON d.tenant_id = b.tenant_id AND d.id = b.dependent_id
        WHERE b.tenant_id = $1 AND b.member_id = $2
        ORDER BY b.start_time DESC`,
      [req.tenant.id, req.user.member_id],
    );
    res.json({ bookings: result.rows });
  } catch (err) {
    next(err);
  }
}
