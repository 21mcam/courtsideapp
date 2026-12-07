// /api/admin/* — admin-only read views for the admin UI.
//
// Middleware order: requireAuth → requireAdmin → withTenantContext →
// handler. requireAuth verifies the JWT and runs the tenant cross-
// check; requireAdmin gates on role; withTenantContext opens the tx
// with the RLS GUC. resolveTenant is mounted globally on /api in
// app.js, so req.tenant is already populated by the time we get here.

import express from 'express';

import { withTenantContext } from '../db/withTenantContext.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import {
  listMembers,
  listAdmins,
  createManualMember,
  adjustMemberCredits,
  getMemberDetail,
  inviteAdmin,
  listAllBookings,
  createAdminBooking,
  updateTenantTheme,
  updateTenantReplyTo,
  updateTenantBusinessInfo,
} from '../controllers/admin.js';
import {
  listResources,
  createResource,
  updateResource,
  listOfferings,
  createOffering,
  updateOffering,
  listOfferingResources,
  linkResourceToOffering,
  listPlans,
  createPlan,
  listCategoryDisplay,
  upsertCategoryDisplay,
  deleteCategoryDisplay,
} from '../controllers/catalog.js';
import {
  listOperatingHours,
  createOperatingHours,
  replaceOperatingHours,
  deleteOperatingHours,
  getBookingPolicies,
  upsertBookingPolicies,
  listBlackouts,
  createBlackout,
  deleteBlackout,
} from '../controllers/operations.js';
import {
  createClassInstance,
  listClassInstances,
  cancelClassInstance,
  getClassInstanceRoster,
} from '../controllers/classes.js';
import {
  createClassSchedule,
  listClassSchedules,
  generateClassSchedule,
} from '../controllers/classSchedules.js';
import {
  startOnboarding,
  getConnection,
  syncPlanToStripe,
  updatePlan,
} from '../controllers/stripeConnect.js';
import { runTenantCleanup } from '../controllers/cleanup.js';
import {
  adminRecordOptIn,
  adminWithdraw,
  exportConsentsCsv,
  getMarketingSettings,
  listConsents,
  putMarketingSettings,
} from '../controllers/marketing.js';
import {
  markBookingPaid,
  markBookingUnpaid,
  rescheduleAdminBooking,
} from '../controllers/frontDesk.js';
import { listWaiverSignatures } from '../controllers/waivers.js';
import {
  listPacksAdmin,
  createPack,
  updatePack,
} from '../controllers/packs.js';
import {
  getReportsSummary,
  exportMembersCsv,
  exportBookingsCsv,
} from '../controllers/reports.js';
import {
  getBilling,
  startBillingCheckout,
  openBillingPortal,
} from '../controllers/platformBilling.js';

const router = express.Router();

router.use(requireAuth, requireAdmin, withTenantContext);

// User management
//   - listMembers: Phase 1 slice 4 (now extended with current_credits
//     in Phase 2 slice 4)
//   - createManualMember + adjustMemberCredits: Phase 2 slice 4
//   - getMemberDetail + inviteAdmin: people-flows slice (member
//     detail view + staff invites)
router.get('/members', listMembers);
router.post('/members', createManualMember);
router.get('/members/:id', getMemberDetail);
router.post('/members/:id/credit-adjustments', adjustMemberCredits);
router.get('/admins', listAdmins);
router.post('/admins', inviteAdmin);

// Catalog (Phase 2 slice 2; update + deactivate in the Tier-A
// sell-readiness slice). PATCH accepts partial bodies and an
// `active` flag for soft activate/deactivate; offerings also
// accept `resource_ids` to reconcile resource associations.
router.get('/resources', listResources);
router.post('/resources', createResource);
router.patch('/resources/:id', updateResource);
router.get('/offerings', listOfferings);
router.post('/offerings', createOffering);
router.patch('/offerings/:id', updateOffering);
router.get('/offerings/:id/resources', listOfferingResources);
router.post('/offerings/:id/resources', linkResourceToOffering);

// Section labels + ordering for the public booking page (category
// display overlay, migration 028). DELETE reverts a key to its
// client-derived label.
router.get('/category-display', listCategoryDisplay);
router.put('/category-display/:category', upsertCategoryDisplay);
router.delete('/category-display/:category', deleteCategoryDisplay);

// Plans (Phase 2 slice 3 + Phase 5 slice 3 sync). PATCH lives in
// stripeConnect.js — re-pricing a synced plan rotates the Stripe
// Price (new price for new signups; existing members keep their
// current rate).
router.get('/plans', listPlans);
router.post('/plans', createPlan);
router.patch('/plans/:id', updatePlan);
router.post('/plans/:id/stripe-sync', syncPlanToStripe);

// Credit packs (credit-packs slice). One-time purchasable credit
// bundles; PATCH covers partial update + soft activate/deactivate.
// The member storefront + checkout live on /api/packs.
router.get('/packs', listPacksAdmin);
router.post('/packs', createPack);
router.patch('/packs/:id', updatePack);

// Operating hours + booking policies (Phase 3 prep; bulk-replace
// added for the admin hours editor — PUT swaps a resource's whole
// weekly schedule atomically).
router.get('/operating-hours', listOperatingHours);
router.post('/operating-hours', createOperatingHours);
router.delete('/operating-hours/:id', deleteOperatingHours);
router.put('/resources/:id/operating-hours', replaceOperatingHours);
router.get('/booking-policies', getBookingPolicies);
router.put('/booking-policies', upsertBookingPolicies);

// Tenant appearance (UI accent color, admin Settings page)
router.put('/theme', updateTenantTheme);

// Transactional-email reply-to address (admin Settings page)
router.put('/reply-to-email', updateTenantReplyTo);

// Business info for the public booking page (admin Settings page):
// structured address, phone, Google rating/reviews, GA4 id.
router.put('/business-info', updateTenantBusinessInfo);

// Platform billing — what this tenant pays Courtside. These three
// routes (plus /api/auth/* and /api/tenant) stay reachable when
// is_billing_ok is false, so a lapsed tenant's admin can sign in and
// reactivate — see the exemption list in resolveTenant.
router.get('/billing', getBilling);
router.post('/billing/checkout', startBillingCheckout);
router.post('/billing/portal', openBillingPortal);

// Liability waiver signatures (waivers v1 slice). Config lives on
// booking_policies (PUT above bumps waiver_version on text change);
// this is the read-only roster of who signed which version.
router.get('/waiver-signatures', listWaiverSignatures);

// Reports + CSV exports (Tier-A sell-readiness slice). Summary
// numbers for the Reports page; buffered CSV downloads with
// formula-injection-safe escaping. bookings.csv accepts ?from=&to=
// (tenant-local YYYY-MM-DD, default last 90 days).
router.get('/reports/summary', getReportsSummary);
router.get('/reports/members.csv', exportMembersCsv);
router.get('/reports/bookings.csv', exportBookingsCsv);

// Marketing email list (migration 038): explicit opt-ins only.
router.get('/marketing/settings', getMarketingSettings);
router.put('/marketing/settings', putMarketingSettings);
router.get('/marketing/consents', listConsents);
router.get('/marketing/consents.csv', exportConsentsCsv);
router.post('/marketing/consents', adminRecordOptIn);
router.post('/marketing/consents/:id/withdraw', adminWithdraw);

// Blackouts (Phase 3 prep)
router.get('/blackouts', listBlackouts);
router.post('/blackouts', createBlackout);
router.delete('/blackouts/:id', deleteBlackout);

// Bookings calendar (Phase 3 slice 6) — admin overview of all
// bookings across the tenant with filter + cancel + mark-no-show
// (mutations live on /api/bookings/:id/cancel and /:id/mark-no-show).
router.get('/bookings', listAllBookings);
router.post('/bookings', createAdminBooking);
// Front desk (migration 037): record in-person payment, undo it, and
// move a booking to a new time/resource.
router.post('/bookings/:id/mark-paid', markBookingPaid);
router.post('/bookings/:id/mark-unpaid', markBookingUnpaid);
router.post('/bookings/:id/reschedule', rescheduleAdminBooking);

// Class instances (Phase 4 slice 1) — one-off creation, list, and
// cancel-with-cascade.
router.get('/class-instances', listClassInstances);
router.post('/class-instances', createClassInstance);
router.post('/class-instances/:id/cancel', cancelClassInstance);
router.get('/class-instances/:id/roster', getClassInstanceRoster);

// Class schedules + recurrence generator (Phase 4 slice 2).
// POST creates the schedule and runs an initial generation pass;
// /:id/generate extends the horizon for an existing schedule.
router.get('/class-schedules', listClassSchedules);
router.post('/class-schedules', createClassSchedule);
router.post('/class-schedules/:id/generate', generateClassSchedule);

// Stripe Connect onboarding (Phase 5 slice 1) — admin starts the
// hosted onboarding flow + reads back current connection state.
// Webhook-driven state sync lands in slice 2.
router.post('/stripe/onboarding', startOnboarding);
router.get('/stripe/connection', getConnection);

// Stale-state cleanup (Phase 5 slice 6). Cancels expired pending
// bookings + abandoned incomplete subscriptions. Idempotent — safe
// to run on a schedule (cron / pg_cron / GitHub Actions).
router.post('/cleanup', runTenantCleanup);

export default router;
