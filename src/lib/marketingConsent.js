// Marketing email consent (migration 038) — the one place that writes
// marketing_consents. Every caller runs on a tenant transaction
// (req.db or a sweep client with the GUC set).
//
// Rules this module enforces (don't route around it):
//   * Consent is only ever GRANTED by an affirmative act: a ticked box
//     (booking / class_booking / signup / account), staff recording a
//     verbal yes (admin), or an import of people who already agreed.
//   * An unticked box is "no change", never a withdrawal — callers
//     simply don't call recordOptIn.
//   * The tenant can switch the checkbox off (marketing_settings).
//     When it's off, self-serve opt-ins are ignored server-side even
//     if a client sends one, because the person never saw the box.
//   * consent_text is the SERVER's current label, not client input.
//
// Unsubscribe links are stateless HMAC capabilities over
// (tenant_id, consent_id), so they never expire and need no column.
// Possession of the link is the auth — same model as the walk-in
// manage token.

import crypto from 'node:crypto';

import { tenantUrl } from './publicUrl.js';

export const DEFAULT_OPT_IN_LABEL = 'Yes, email me deals & event news';

const SELF_SERVE_SOURCES = new Set(['booking', 'class_booking', 'signup', 'account']);

// Per-tenant checkbox config. Missing row (or table not yet migrated
// on a stale DB) → defaults: shown, platform wording.
export async function getOptInConfig(db, tenantId) {
  const r = await db.query(
    `SELECT opt_in_enabled, opt_in_label FROM marketing_settings WHERE tenant_id = $1`,
    [tenantId],
  );
  const row = r.rows[0];
  return {
    enabled: row ? row.opt_in_enabled : true,
    label: row?.opt_in_label ?? DEFAULT_OPT_IN_LABEL,
  };
}

// Grant consent for `email` in this tenant. Idempotent: already
// opted-in rows keep their ORIGINAL opted_in_at / source / wording
// (the first yes is the proof) and only refresh name/phone. A
// previously withdrawn row is re-granted and the withdrawal cleared
// (the event log keeps both).
//
// Returns the consent row, or null when skipped (self-serve source
// while the tenant has the checkbox switched off).
export async function recordOptIn(
  db,
  tenantId,
  { email, firstName = null, lastName = null, phone = null, source, actorUserId = null, config = null },
) {
  if (!email) return null;
  const cfg = config ?? (await getOptInConfig(db, tenantId));
  if (SELF_SERVE_SOURCES.has(source) && !cfg.enabled) return null;
  const consentText =
    source === 'admin' ? `Staff recorded verbal consent: "${cfg.label}"` : cfg.label;

  const r = await db.query(
    `INSERT INTO marketing_consents (
       tenant_id, email, first_name, last_name, phone,
       opted_in, opted_in_at, opt_in_source, consent_text, changed_by_user_id
     ) VALUES ($1, $2, $3, $4, $5, true, now(), $6, $7, $8)
     ON CONFLICT (tenant_id, email) DO UPDATE SET
       first_name = COALESCE(EXCLUDED.first_name, marketing_consents.first_name),
       last_name  = COALESCE(EXCLUDED.last_name,  marketing_consents.last_name),
       phone      = COALESCE(EXCLUDED.phone,      marketing_consents.phone),
       opted_in_at   = CASE WHEN marketing_consents.opted_in
                            THEN marketing_consents.opted_in_at ELSE now() END,
       opt_in_source = CASE WHEN marketing_consents.opted_in
                            THEN marketing_consents.opt_in_source ELSE EXCLUDED.opt_in_source END,
       consent_text  = CASE WHEN marketing_consents.opted_in
                            THEN marketing_consents.consent_text ELSE EXCLUDED.consent_text END,
       changed_by_user_id = CASE WHEN marketing_consents.opted_in
                            THEN marketing_consents.changed_by_user_id
                            ELSE EXCLUDED.changed_by_user_id END,
       opted_in = true,
       withdrawn_at = NULL,
       withdrawal_source = NULL
     RETURNING *`,
    [
      tenantId,
      email.trim().toLowerCase(),
      blankToNull(firstName),
      blankToNull(lastName),
      blankToNull(phone),
      source,
      consentText,
      actorUserId,
    ],
  );
  return r.rows[0];
}

// Withdraw by consent id or email. No row / already withdrawn → returns
// the row unchanged (or null) — unsubscribing twice is not an error.
export async function withdrawConsent(
  db,
  tenantId,
  { consentId = null, email = null, source, actorUserId = null },
) {
  const r = await db.query(
    `UPDATE marketing_consents
        SET opted_in = false,
            withdrawn_at = now(),
            withdrawal_source = $4,
            changed_by_user_id = $5
      WHERE tenant_id = $1
        AND opted_in
        AND (id = $2::uuid OR email = $3)
      RETURNING *`,
    [tenantId, consentId, email ? email.trim().toLowerCase() : null, source, actorUserId],
  );
  if (r.rows[0]) return r.rows[0];
  const cur = await db.query(
    `SELECT * FROM marketing_consents
      WHERE tenant_id = $1 AND (id = $2::uuid OR email = $3)`,
    [tenantId, consentId, email ? email.trim().toLowerCase() : null],
  );
  return cur.rows[0] ?? null;
}

export async function getConsentByEmail(db, tenantId, email) {
  if (!email) return null;
  const r = await db.query(
    `SELECT * FROM marketing_consents WHERE tenant_id = $1 AND email = $2`,
    [tenantId, email.trim().toLowerCase()],
  );
  return r.rows[0] ?? null;
}

// Run a consent operation inside a SAVEPOINT on the caller's tenant
// transaction. Consent must never cost anyone a booking or a signup:
// on any error (including "relation does not exist" while migration
// 038 isn't applied to the live DB yet — migrations are manual) the
// savepoint is rolled back, the outer transaction stays usable, and
// `fallback` is returned.
export async function safely(db, label, fn, fallback = null) {
  await db.query('SAVEPOINT marketing_consent');
  try {
    const out = await fn();
    await db.query('RELEASE SAVEPOINT marketing_consent');
    return out;
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT marketing_consent').catch(() => {});
    console.error(`[marketing] ${label} failed:`, err.message);
    return fallback;
  }
}

// Booking/signup hook: record a ticked box, swallowing failures.
export function captureOptIn(db, tenantId, args) {
  return safely(db, `opt-in (${args.source})`, () => recordOptIn(db, tenantId, args));
}

function blankToNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

// ---------- unsubscribe capability ----------

function tokenSecret() {
  const s = process.env.MARKETING_TOKEN_SECRET || process.env.JWT_SECRET;
  if (!s || s === 'CHANGE_ME') throw new Error('JWT_SECRET is not configured');
  return s;
}

function sign(tenantId, consentId) {
  return crypto
    .createHmac('sha256', tokenSecret())
    .update(`marketing-unsubscribe:${tenantId}:${consentId}`)
    .digest('base64url')
    .slice(0, 32);
}

export function makeUnsubscribeToken(tenantId, consentId) {
  return `${consentId}.${sign(tenantId, consentId)}`;
}

// → consent id, or null for anything malformed / mis-signed / signed
// for another tenant.
export function verifyUnsubscribeToken(tenantId, token) {
  if (typeof token !== 'string') return null;
  const m = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{32})$/.exec(token);
  if (!m) return null;
  const expected = Buffer.from(sign(tenantId, m[1]));
  const given = Buffer.from(m[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return null;
  }
  return m[1];
}

export function buildUnsubscribeUrl(subdomain, tenantId, consentId) {
  const token = makeUnsubscribeToken(tenantId, consentId);
  return tenantUrl(subdomain, `/email-preferences?token=${encodeURIComponent(token)}`);
}

// Footer link for transactional emails: only for people currently
// opted in (nothing to unsubscribe from otherwise). Must run on a
// tenant TRANSACTION (savepoint); never throws — a consent lookup must
// not cost anyone their booking email.
export function optedInConsentId(db, tenantId, email) {
  if (!email) return Promise.resolve(null);
  return safely(db, 'unsubscribe link lookup', async () => {
    const c = await getConsentByEmail(db, tenantId, email);
    return c?.opted_in ? c.id : null;
  });
}

export async function unsubscribeUrlFor(db, tenant, email) {
  const id = await optedInConsentId(db, tenant.id, email);
  return id ? buildUnsubscribeUrl(tenant.subdomain, tenant.id, id) : null;
}

// Checkbox config for public pages. If it can't be read (038 not
// applied yet) the box is hidden: a tick we can't store would be a lie.
export function optInConfigOrDefault(db, tenantId) {
  return safely(db, 'opt-in config', () => getOptInConfig(db, tenantId), {
    enabled: false,
    label: DEFAULT_OPT_IN_LABEL,
  });
}
