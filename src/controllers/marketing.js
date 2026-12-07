// Marketing email opt-in (migration 038) — HTTP surface.
//
// Public (no auth, /api/customers/marketing/*):
//   GET  /opt-in                    checkbox config {enabled, label}
//   GET  /unsubscribe/:token        what the link is for (masked email)
//   POST /unsubscribe/:token        withdraw (source 'unsubscribe_link')
//
// Member (/api/me/marketing):
//   GET  /                          my status + checkbox config
//   PUT  /  {opted_in}              opt in/out (source 'account')
//
// Admin (/api/admin/marketing/*):
//   GET  /settings, PUT /settings   checkbox on/off + wording (sync
//                                   config is read-only until the
//                                   provider integration lands)
//   GET  /consents?status=&q=       list (opted_in | withdrawn | all)
//   GET  /consents.csv?status=      export (opted_in | withdrawn)
//   POST /consents                  staff records a verbal yes
//   POST /consents/:id/withdraw     staff removes someone on request
//
// Writes go through lib/marketingConsent.js so the rules (affirmative
// act only; unchecked ≠ withdrawal; server-side wording) live in one
// place.

import { z } from 'zod';

import {
  DEFAULT_OPT_IN_LABEL,
  getConsentByEmail,
  getOptInConfig,
  optInConfigOrDefault,
  recordOptIn,
  verifyUnsubscribeToken,
  withdrawConsent,
} from '../lib/marketingConsent.js';
import { localDateString } from '../lib/tz.js';
import { redactEmail } from '../services/email.js';
import { toCsv } from './reports.js';

// ---------- public ----------

export async function getPublicOptInConfig(req, res, next) {
  try {
    res.json({ marketing_opt_in: await optInConfigOrDefault(req.db, req.tenant.id) });
  } catch (err) {
    next(err);
  }
}

async function consentFromToken(req) {
  const consentId = verifyUnsubscribeToken(req.tenant.id, req.params.token);
  if (!consentId) return null;
  const r = await req.db.query(
    `SELECT id, email, opted_in FROM marketing_consents WHERE tenant_id = $1 AND id = $2`,
    [req.tenant.id, consentId],
  );
  return r.rows[0] ?? null;
}

export async function getUnsubscribe(req, res, next) {
  try {
    const c = await consentFromToken(req);
    if (!c) return res.status(404).json({ error: 'link not recognized' });
    res.json({
      email: redactEmail(c.email),
      opted_in: c.opted_in,
      tenant_name: req.tenant.name,
    });
  } catch (err) {
    next(err);
  }
}

// POST (not GET) so link scanners that prefetch email URLs can't
// unsubscribe people; the page's button does the POST.
export async function postUnsubscribe(req, res, next) {
  try {
    const c = await consentFromToken(req);
    if (!c) return res.status(404).json({ error: 'link not recognized' });
    const row = await withdrawConsent(req.db, req.tenant.id, {
      consentId: c.id,
      source: 'unsubscribe_link',
    });
    res.json({ email: redactEmail(row.email), opted_in: row.opted_in, tenant_name: req.tenant.name });
  } catch (err) {
    next(err);
  }
}

// ---------- member ----------

async function myEmail(req) {
  const r = await req.db.query(
    `SELECT u.email, u.first_name, u.last_name, m.phone
       FROM users u
  LEFT JOIN members m ON m.tenant_id = u.tenant_id AND m.user_id = u.id
      WHERE u.tenant_id = $1 AND u.id = $2`,
    [req.tenant.id, req.user.user_id],
  );
  return r.rows[0] ?? null;
}

function consentJson(c) {
  return {
    opted_in: c?.opted_in ?? false,
    opted_in_at: c?.opted_in ? c.opted_in_at : null,
    withdrawn_at: c?.withdrawn_at ?? null,
  };
}

export async function getMyMarketing(req, res, next) {
  try {
    const me = await myEmail(req);
    if (!me) return res.status(401).json({ error: 'user not found' });
    const config = await getOptInConfig(req.db, req.tenant.id);
    const c = await getConsentByEmail(req.db, req.tenant.id, me.email);
    res.json({ marketing: consentJson(c), marketing_opt_in: config });
  } catch (err) {
    next(err);
  }
}

const myMarketingSchema = z.object({ opted_in: z.boolean() });

export async function putMyMarketing(req, res, next) {
  try {
    const parsed = myMarketingSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const me = await myEmail(req);
    if (!me) return res.status(401).json({ error: 'user not found' });
    const config = await getOptInConfig(req.db, req.tenant.id);
    let c;
    if (parsed.data.opted_in) {
      if (!config.enabled) {
        return res.status(409).json({ error: 'this facility is not collecting email sign-ups' });
      }
      c = await recordOptIn(req.db, req.tenant.id, {
        email: me.email,
        firstName: me.first_name,
        lastName: me.last_name,
        phone: me.phone,
        source: 'account',
        config,
      });
    } else {
      c = await withdrawConsent(req.db, req.tenant.id, { email: me.email, source: 'account' });
    }
    res.json({ marketing: consentJson(c), marketing_opt_in: config });
  } catch (err) {
    next(err);
  }
}

// ---------- admin: settings ----------

const SETTINGS_COLUMNS = `opt_in_enabled, opt_in_label, sync_provider, sync_enabled,
  sync_audience_id, sync_last_run_at, sync_last_error`;

function settingsJson(row) {
  return {
    opt_in_enabled: row?.opt_in_enabled ?? true,
    opt_in_label: row?.opt_in_label ?? null,
    default_opt_in_label: DEFAULT_OPT_IN_LABEL,
    sync: {
      provider: row?.sync_provider ?? null,
      enabled: row?.sync_enabled ?? false,
      audience_id: row?.sync_audience_id ?? null,
      last_run_at: row?.sync_last_run_at ?? null,
      last_error: row?.sync_last_error ?? null,
      // The provider push is designed but not live yet
      // (services/marketingSync.js) — the UI says so.
      available: false,
    },
  };
}

export async function getMarketingSettings(req, res, next) {
  try {
    const r = await req.db.query(
      `SELECT ${SETTINGS_COLUMNS} FROM marketing_settings WHERE tenant_id = $1`,
      [req.tenant.id],
    );
    res.json({ marketing_settings: settingsJson(r.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// Omitted field = keep stored value. '' / null label = platform default.
const settingsSchema = z.object({
  opt_in_enabled: z.boolean().optional(),
  opt_in_label: z
    .string()
    .trim()
    .max(200)
    .nullable()
    .optional()
    .transform((s) => (s === undefined ? undefined : s ? s : null)),
});

export async function putMarketingSettings(req, res, next) {
  try {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const d = parsed.data;
    const r = await req.db.query(
      `INSERT INTO marketing_settings (tenant_id, opt_in_enabled, opt_in_label)
       VALUES ($1, COALESCE($2, true), $4)
       ON CONFLICT (tenant_id) DO UPDATE SET
         opt_in_enabled = COALESCE($2, marketing_settings.opt_in_enabled),
         opt_in_label   = CASE WHEN $3 THEN $4 ELSE marketing_settings.opt_in_label END
       RETURNING ${SETTINGS_COLUMNS}`,
      [req.tenant.id, d.opt_in_enabled ?? null, d.opt_in_label !== undefined, d.opt_in_label ?? null],
    );
    res.json({ marketing_settings: settingsJson(r.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- admin: consent list ----------

const PAGE_SIZE = 100;

const listSchema = z.object({
  status: z.enum(['opted_in', 'withdrawn', 'all']).default('opted_in'),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});

function whereFor(status, q) {
  const clauses = ['tenant_id = $1'];
  const params = [];
  if (status === 'opted_in') clauses.push('opted_in');
  if (status === 'withdrawn') clauses.push('NOT opted_in AND withdrawn_at IS NOT NULL');
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    const n = params.length + 1;
    clauses.push(
      `(email ILIKE $${n} OR first_name ILIKE $${n} OR last_name ILIKE $${n}
        OR (coalesce(first_name, '') || ' ' || coalesce(last_name, '')) ILIKE $${n})`,
    );
  }
  return { where: clauses.join(' AND '), params };
}

const LIST_COLUMNS = `id, email, first_name, last_name, phone, opted_in, opted_in_at,
  opt_in_source, consent_text, withdrawn_at, withdrawal_source, created_at`;

export async function listConsents(req, res, next) {
  try {
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const { status, q, page } = parsed.data;
    const { where, params } = whereFor(status, q);
    const rows = await req.db.query(
      `SELECT ${LIST_COLUMNS}, count(*) OVER () AS total
         FROM marketing_consents
        WHERE ${where}
        ORDER BY COALESCE(withdrawn_at, opted_in_at, created_at) DESC, email
        LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      [req.tenant.id, ...params],
    );
    const counts = await req.db.query(
      `SELECT count(*) FILTER (WHERE opted_in)::int AS opted_in,
              count(*) FILTER (WHERE NOT opted_in AND withdrawn_at IS NOT NULL)::int AS withdrawn
         FROM marketing_consents WHERE tenant_id = $1`,
      [req.tenant.id],
    );
    res.json({
      consents: rows.rows.map(({ total: _t, ...r }) => r),
      total: rows.rows[0] ? Number(rows.rows[0].total) : 0,
      page,
      page_size: PAGE_SIZE,
      counts: counts.rows[0],
    });
  } catch (err) {
    next(err);
  }
}

const csvSchema = z.object({
  status: z.enum(['opted_in', 'withdrawn']).default('opted_in'),
});

function localDateTime(value, tz) {
  if (!value) return '';
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(value));
  return `${localDateString(value, tz)} ${time}`;
}

// Headers start with Mailchimp's import names (Email Address / First
// Name / Last Name / Phone Number) so the file imports with no column
// mapping. Only opted_in or withdrawn — never "all": an "all" file
// imported as subscribers would subscribe people who said no.
export async function exportConsentsCsv(req, res, next) {
  try {
    const parsed = csvSchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const { status } = parsed.data;
    const { tenant, db } = req;
    const tz = tenant.timezone;
    const { where } = whereFor(status);
    const r = await db.query(
      `SELECT ${LIST_COLUMNS} FROM marketing_consents WHERE ${where} ORDER BY email`,
      [tenant.id],
    );
    const header = [
      'Email Address',
      'First Name',
      'Last Name',
      'Phone Number',
      'Status',
      'Opted In At',
      'Opt-in Source',
      'Consent Wording',
      'Withdrawn At',
      'Withdrawal Source',
    ];
    const rows = r.rows.map((c) => [
      c.email,
      c.first_name,
      c.last_name,
      c.phone,
      c.opted_in ? 'subscribed' : 'unsubscribed',
      localDateTime(c.opted_in_at, tz),
      c.opt_in_source,
      c.consent_text,
      localDateTime(c.withdrawn_at, tz),
      c.withdrawal_source,
    ]);
    const stamp = localDateString(new Date(), tz);
    const name = status === 'opted_in' ? 'email-list' : 'email-unsubscribed';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}-${stamp}.csv"`);
    res.send(toCsv(header, rows));
  } catch (err) {
    next(err);
  }
}

const adminOptInSchema = z.object({
  email: z
    .string()
    .trim()
    .transform((s) => s.toLowerCase())
    .pipe(z.string().email()),
  first_name: z.string().trim().max(200).optional(),
  last_name: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(50).optional(),
});

// Staff record a verbal "yes" (phone call, front desk). The consent
// text says it was staff-recorded; the event log names the staff user.
export async function adminRecordOptIn(req, res, next) {
  try {
    const parsed = adminOptInSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid input', details: parsed.error.flatten() });
    }
    const d = parsed.data;
    const c = await recordOptIn(req.db, req.tenant.id, {
      email: d.email,
      firstName: d.first_name,
      lastName: d.last_name,
      phone: d.phone,
      source: 'admin',
      actorUserId: req.user.user_id,
    });
    res.status(201).json({ consent: c && pick(c) });
  } catch (err) {
    next(err);
  }
}

export async function adminWithdraw(req, res, next) {
  try {
    if (!z.string().uuid().safeParse(req.params.id).success) {
      return res.status(404).json({ error: 'not found' });
    }
    const c = await withdrawConsent(req.db, req.tenant.id, {
      consentId: req.params.id,
      source: 'admin',
      actorUserId: req.user.user_id,
    });
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json({ consent: pick(c) });
  } catch (err) {
    next(err);
  }
}

function pick(c) {
  return {
    id: c.id,
    email: c.email,
    first_name: c.first_name,
    last_name: c.last_name,
    phone: c.phone,
    opted_in: c.opted_in,
    opted_in_at: c.opted_in_at,
    opt_in_source: c.opt_in_source,
    consent_text: c.consent_text,
    withdrawn_at: c.withdrawn_at,
    withdrawal_source: c.withdrawal_source,
    created_at: c.created_at,
  };
}
