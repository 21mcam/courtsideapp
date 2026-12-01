// /api/customers/bookings — public walk-in booking flow.
//
// No auth (anyone can book a public slot). resolveTenant runs at
// the /api level (apex mount in app.js); withTenantContext is
// applied per-route here so RLS is in effect.

import express from 'express';

import { withTenantContext } from '../db/withTenantContext.js';
import {
  createCustomerBooking,
  listPublicOfferings,
  lookupCustomerBooking,
  getManageBooking,
  rescheduleManagedBooking,
} from '../controllers/customerBookings.js';
import {
  createCustomerClassBooking,
  listPublicClasses,
} from '../controllers/customerClassBookings.js';
import { getPublicHome } from '../controllers/publicHome.js';
import {
  getPublicOptInConfig,
  getUnsubscribe,
  postUnsubscribe,
} from '../controllers/marketing.js';
import { refuseWhenPrivate } from '../middleware/visibility.js';

const router = express.Router();

router.use(withTenantContext);

router.get('/offerings', listPublicOfferings);
// Public facility home page: merged opening hours + buyable plans.
router.get('/home', getPublicHome);
router.post('/bookings', refuseWhenPrivate, createCustomerBooking);
// Walk-in class spots (customerClassBookings.js).
router.get('/classes', listPublicClasses);
router.post('/class-bookings', refuseWhenPrivate, createCustomerClassBooking);
// Email-gated lookup for the walk-in success page ('/bookings' above
// is an exact-path match, so it can't shadow this).
router.post('/bookings/lookup', lookupCustomerBooking);
// No-login manage/reschedule via the capability token from the
// confirmation email. Unknown tokens 404 identically to the lookup.
router.get('/bookings/manage/:token', getManageBooking);
router.post('/bookings/manage/:token/reschedule', rescheduleManagedBooking);
// Marketing opt-in (migration 038): checkbox config for the signup
// page, and the no-login unsubscribe capability from email footers.
// Unsubscribe stays open while the facility is private — opting out
// must always work.
router.get('/marketing/opt-in', getPublicOptInConfig);
router.get('/marketing/unsubscribe/:token', getUnsubscribe);
router.post('/marketing/unsubscribe/:token', postUnsubscribe);

export default router;
