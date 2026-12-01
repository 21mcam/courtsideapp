// Auth controllers — Phase 1, slice 1: member-only.
//
// register-member: creates users + members rows in one transaction,
// issues a JWT carrying { tenant_id, user_id, member_id, role: 'member' }.
// Refuses if a user with that email already exists in this tenant —
// the user should log in instead. Linking an existing user to a new
// member is admin-only (separate path, later).
//
// login: authenticates against users table, requires the user to have
// a member row in this tenant for slice 1. Admin-only login is a
// separate path added in a later slice.

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';

import { captureOptIn } from '../lib/marketingConsent.js';
import { signSupportSession, verifySupportHandoff } from '../lib/supportSession.js';
import { platformAudit } from '../middleware/platformAuth.js';
import { sendMemberWelcome } from '../services/email.js';

const TOKEN_EXPIRY = '7d';
const BCRYPT_ROUNDS = 10;

// Fixed hash compared against in login's early-exit branches (unknown
// email, invited-but-not-activated user) so those paths cost the same
// ~bcrypt-compare as a wrong-password attempt. Without it, response
// timing distinguishes "no such account / no password set" from
// "wrong password" — a user-enumeration oracle. Computed once at
// module load; the plaintext is irrelevant (nothing ever matches it).
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  'timing-equalizer-dummy-password',
  BCRYPT_ROUNDS,
);

const registerMemberSchema = z.object({
  email: z.string().email().toLowerCase().trim(),
  password: z.string().min(8, 'password must be at least 8 characters'),
  first_name: z.string().trim().min(1).max(100),
  last_name: z.string().trim().min(1).max(100),
  phone: z.string().trim().min(1).max(50).optional(),
  // Optional, unchecked-by-default marketing opt-in (038).
  marketing_opt_in: z.boolean().optional(),
});

const loginSchema = z.object({
  email: z.string().email().toLowerCase().trim(),
  password: z.string().min(1),
});

function signToken({ tenant_id, user_id, member_id, admin_id, role }) {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret === 'CHANGE_ME') {
    throw new Error('JWT_SECRET is not configured');
  }
  return jwt.sign(
    { tenant_id, user_id, member_id, admin_id, role },
    secret,
    { expiresIn: TOKEN_EXPIRY },
  );
}

export async function registerMember(req, res, next) {
  try {
    const parsed = registerMemberSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const { email, password, first_name, last_name, phone, marketing_opt_in } = parsed.data;

    const password_hash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    let user_id, member_id;
    try {
      const userResult = await req.db.query(
        `INSERT INTO users (tenant_id, email, password_hash, first_name, last_name)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [req.tenant.id, email, password_hash, first_name, last_name],
      );
      user_id = userResult.rows[0].id;

      const memberResult = await req.db.query(
        `INSERT INTO members (tenant_id, user_id, email, first_name, last_name, phone)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [req.tenant.id, user_id, email, first_name, last_name, phone ?? null],
      );
      member_id = memberResult.rows[0].id;
    } catch (err) {
      if (err.code === '23505') {
        // unique_violation — email already exists for users or members
        // in this tenant. The composite FK between them keeps these
        // in sync, so either constraint failing means "already
        // registered."
        return res.status(409).json({ error: 'email already registered' });
      }
      throw err;
    }

    if (marketing_opt_in === true) {
      await captureOptIn(req.db, req.tenant.id, {
        email,
        firstName: first_name,
        lastName: last_name,
        phone: phone ?? null,
        source: 'signup',
      });
    }

    const token = signToken({
      tenant_id: req.tenant.id,
      user_id,
      member_id,
      admin_id: null,
      role: 'member',
    });

    // Welcome email — sent AFTER the transaction commits (res
    // 'finish' fires after withTenantContext's COMMIT flushes),
    // fire-and-forget. TODO: outbox for reliability-critical
    // delivery.
    const tenant = req.tenant;
    res.on('finish', () => {
      sendMemberWelcome({ tenant, to: email, firstName: first_name }).catch(
        (err) => console.error('[email] member welcome send failed:', err),
      );
    });

    res.status(201).json({ token, user_id, member_id });
  } catch (err) {
    next(err);
  }
}

export async function login(req, res, next) {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid input' });
    }
    const { email, password } = parsed.data;

    // Defense in depth: tenant_id in WHERE clause is technically
    // redundant under RLS (the policy already filters by GUC), but
    // we add it explicitly per CLAUDE.md — RLS is the safety net,
    // app code is the first line.
    const userResult = await req.db.query(
      `SELECT id, password_hash FROM users
        WHERE tenant_id = $1 AND email = $2`,
      [req.tenant.id, email],
    );

    // Same response on missing user as wrong password — no user-
    // enumeration via login error. The dummy compare keeps the
    // timing indistinguishable too (see DUMMY_PASSWORD_HASH).
    if (userResult.rows.length === 0) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      return res.status(401).json({ error: 'invalid credentials' });
    }

    const { id: user_id, password_hash } = userResult.rows[0];

    // NULL hash = invited user who hasn't set a password yet
    // (migration 021). Same 401 as a wrong password — no signal,
    // including in the timing (dummy compare).
    if (!password_hash) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      return res.status(401).json({ error: 'invalid credentials' });
    }

    const valid = await bcrypt.compare(password, password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'invalid credentials' });
    }

    // Resolve roles for this user in this tenant. A user may have
    // both rows (facility owner who's also a member of their own
    // facility) — that's expected per the "one user, many roles"
    // model. The JWT carries both ids; `role` is a primary signal
    // for routes that only need a coarse check, with admin taking
    // precedence over member when both are present.
    const memberResult = await req.db.query(
      `SELECT id FROM members WHERE tenant_id = $1 AND user_id = $2`,
      [req.tenant.id, user_id],
    );
    const adminResult = await req.db.query(
      `SELECT id FROM tenant_admins WHERE tenant_id = $1 AND user_id = $2`,
      [req.tenant.id, user_id],
    );
    const member_id = memberResult.rows[0]?.id ?? null;
    const admin_id = adminResult.rows[0]?.id ?? null;

    if (!member_id && !admin_id) {
      // Authenticated but has no role attached in this tenant.
      // Possible if a user was created and then both role rows were
      // deleted; valid login but no domain identity.
      return res
        .status(403)
        .json({ error: 'no role for this user in this tenant' });
    }

    const role = admin_id ? 'admin' : 'member';
    const token = signToken({
      tenant_id: req.tenant.id,
      user_id,
      member_id,
      admin_id,
      role,
    });

    res.json({ token, user_id, member_id, admin_id, role });
  } catch (err) {
    next(err);
  }
}

// POST /api/auth/support-session — trade a platform console handoff
// (lib/supportSession.js) for a read-only session as this tenant's
// owner. The handoff proves the platform operator asked for THIS
// tenant within the last 60 seconds; the platform admin row is
// re-checked so a deactivated operator's in-flight handoff dies too.
// Recorded in platform_audit_log (required — no unaudited sessions).
export async function exchangeSupportSession(req, res, next) {
  try {
    const raw = typeof req.body?.token === 'string' ? req.body.token : '';
    const handoff = verifySupportHandoff(raw);
    if (!handoff || handoff.tenantId !== req.tenant.id) {
      return res.status(401).json({ error: 'support link is invalid or expired' });
    }

    const op = await req.db.query(
      'SELECT id FROM platform_admin_session($1)',
      [handoff.adminId],
    );
    if (op.rows.length === 0) {
      return res.status(401).json({ error: 'support link is invalid or expired' });
    }

    // The owner, falling back to the earliest admin for tenants whose
    // owner row was removed.
    const owner = await req.db.query(
      `SELECT id AS admin_id, user_id
         FROM tenant_admins
        WHERE tenant_id = $1
        ORDER BY (role = 'owner') DESC, created_at
        LIMIT 1`,
      [req.tenant.id],
    );
    if (owner.rows.length === 0) {
      return res.status(409).json({ error: 'this facility has no admin to view as' });
    }
    const { admin_id, user_id } = owner.rows[0];

    await platformAudit(req.db, {
      adminId: handoff.adminId,
      action: 'support_session.open',
      tenantId: req.tenant.id,
      detail: { subdomain: req.tenant.subdomain, viewing_as_user_id: user_id },
      ip: req.ip,
      required: true,
    });

    const token = signSupportSession({
      tenantId: req.tenant.id,
      userId: user_id,
      adminId: admin_id,
      platformAdminId: handoff.adminId,
    });
    res.json({ token });
  } catch (err) {
    next(err);
  }
}
