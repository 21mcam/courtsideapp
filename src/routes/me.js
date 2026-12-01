// /api/me — authenticated route returning the current user + resolved
// role memberships for the active tenant.
//
// Middleware order matters here: requireAuth runs BEFORE
// withTenantContext. requireAuth verifies the JWT and rejects
// cross-tenant tokens with 403 before any DB connection is even
// checked out — that's the app-layer defense. withTenantContext
// then opens the transaction with the tenant GUC; the queries run
// under RLS, which is the DB-layer defense.

import express from 'express';
import { withTenantContext } from '../db/withTenantContext.js';
import { requireAuth } from '../middleware/auth.js';
import { me } from '../controllers/me.js';
import {
  getMySubscription,
  startSubscriptionCheckout,
  listAvailablePlans,
  createPortalSession,
} from '../controllers/memberSubscriptions.js';
import { changePassword, listMyCredits, updateProfile } from '../controllers/account.js';
import {
  createDependent,
  listDependents,
  removeDependent,
  updateDependent,
} from '../controllers/dependents.js';
import { getMyMarketing, putMyMarketing } from '../controllers/marketing.js';

const router = express.Router();

router.use(requireAuth, withTenantContext);

router.get('/', me);
router.get('/plans', listAvailablePlans);
router.get('/subscriptions', getMySubscription);
router.post('/subscriptions/checkout', startSubscriptionCheckout);
router.post('/subscriptions/portal', createPortalSession);
// Account self-service (controllers/account.js).
router.patch('/profile', updateProfile);
router.post('/password', changePassword);
router.get('/credits', listMyCredits);
// Family (controllers/dependents.js, migration 034).
router.get('/dependents', listDependents);
router.post('/dependents', createDependent);
router.patch('/dependents/:id', updateDependent);
router.delete('/dependents/:id', removeDependent);
// Marketing email opt-in/out for the signed-in person (038).
router.get('/marketing', getMyMarketing);
router.put('/marketing', putMyMarketing);

export default router;
