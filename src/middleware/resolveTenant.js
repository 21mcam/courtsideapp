// Resolves the tenant from the request hostname and attaches it as
// req.tenant. Mount this on /api/* — it's the prerequisite for
// withTenantContext (which sets the per-request RLS GUC).
//
// Hostname strategy:
//   * Production: {subdomain}.{APP_HOSTNAME}, e.g. momentum.courtside.com
//   * Custom domain (migration 039): any other hostname is looked up in
//     tenants.custom_domain, e.g. app.momentumsportsny.com. The
//     subdomain host keeps working alongside it.
//   * Local dev:  {subdomain}.localhost works in modern browsers without
//     /etc/hosts edits — the browser resolves *.localhost to 127.0.0.1.
//   * Local dev fallback: ?tenant=foo when the host is bare localhost
//     (curl, etc.).
//
// This middleware queries `tenant_lookup` directly (not via
// withTenantContext) — the view is the unprivileged routing surface
// for app_runtime, exposed to the runtime role per migration 011. No
// tenant context exists yet at this point in the request lifecycle,
// which is fine: the view's owner (postgres) bypasses RLS on the
// underlying tenants table.

import { pool } from '../db/pool.js';

const APP_HOSTNAME = process.env.APP_HOSTNAME || 'localhost';

// Mirrors the schema's subdomain CHECK regex. Defense in depth against
// crafted Host headers — even though we only query a parameterized
// SELECT, an obviously-malformed subdomain skips the DB roundtrip.
const SUBDOMAIN_SHAPE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

export function extractSubdomain(hostname, query) {
  // Bare localhost / 127.0.0.1: use ?tenant= fallback.
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return typeof query.tenant === 'string' ? query.tenant : null;
  }

  const suffix = '.' + APP_HOSTNAME;
  if (!hostname.endsWith(suffix)) return null;
  return hostname.slice(0, -suffix.length);
}

// A bare DNS hostname (mirrors the tenants_custom_domain_valid CHECK):
// no IPs, ports, or single-label names, so junk Host headers and
// health checks against the raw IP never reach the DB.
const CUSTOM_DOMAIN_SHAPE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// The hostname to look up in tenants.custom_domain, or null when the
// host is ours (localhost, the apex, anything under APP_HOSTNAME —
// those only ever resolve by subdomain, so a custom_domain value can
// never shadow another tenant's subdomain host).
export function extractCustomDomain(hostname) {
  if (typeof hostname !== 'string') return null;
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') return null;
  if (host === APP_HOSTNAME || host.endsWith('.' + APP_HOSTNAME)) return null;
  if (host.length > 253 || !CUSTOM_DOMAIN_SHAPE.test(host)) return null;
  return host;
}

// Host → tenant_lookup row. The one place a request hostname becomes a
// tenant; shared with middleware/crawlerPolicy.js so the two can't
// disagree about which facility a host belongs to.
//
// Returns { tenant, reason }: tenant is null with a reason of
// 'no tenant in hostname' | 'invalid subdomain' | 'tenant not found'.
//
// SELECT * so newly-added view columns (e.g. theme_accent from
// migration 019) flow through without a deploy-order dependency —
// tenant_lookup exposes only routing-safe columns by design.
export async function lookupTenantByHost(hostname, query = {}) {
  const customDomain = extractCustomDomain(hostname);
  if (customDomain) {
    try {
      const r = await pool.query('SELECT * FROM tenant_lookup WHERE custom_domain = $1', [
        customDomain,
      ]);
      return r.rows[0]
        ? { tenant: r.rows[0], reason: null }
        : { tenant: null, reason: 'tenant not found' };
    } catch (err) {
      // 42703 undefined_column: code deployed before migration 039 was
      // applied (migrations are manual). No custom domains exist yet.
      if (err.code === '42703') return { tenant: null, reason: 'tenant not found' };
      throw err;
    }
  }

  const subdomain = extractSubdomain(hostname, query);
  if (!subdomain) return { tenant: null, reason: 'no tenant in hostname' };
  if (!SUBDOMAIN_SHAPE.test(subdomain)) return { tenant: null, reason: 'invalid subdomain' };

  const r = await pool.query('SELECT * FROM tenant_lookup WHERE subdomain = $1', [subdomain]);
  return r.rows[0]
    ? { tenant: r.rows[0], reason: null }
    : { tenant: null, reason: 'tenant not found' };
}

// Search engines get exactly one copy of a public facility: its custom
// domain when it has one, otherwise its subdomain host. Everything
// else (non-public facilities, the subdomain host of a facility that
// has moved to its own domain) is noindex.
export function isIndexableHost(tenant, hostname) {
  if (!tenant || tenant.visibility !== 'public') return false;
  if (!tenant.custom_domain) return true;
  return typeof hostname === 'string' && hostname.toLowerCase() === tenant.custom_domain;
}

// Paths that stay reachable when the tenant's platform billing has
// lapsed (trial expired / subscription cancelled). Without this, a
// lapsed tenant is bricked: the admin can't even sign in to pay.
// Everything else still 402s. This middleware is mounted at /api, so
// req.path is the full /api/... path when matching here — use
// req.originalUrl (minus query) to stay mount-point-independent.
//
//   * /api/tenant          the client's bootstrap call (renders the
//                          billing-hold screen instead of a hard error)
//   * /api/tenant/manifest.webmanifest, /api/tenant/icon.svg
//                          home-screen install files — an already-
//                          installed icon shouldn't break on a lapse
//   * /api/auth/*          sign in / password reset
//   * /api/me              the session probe the client boots with
//   * /api/admin/billing*  view billing, start checkout, open portal
const BILLING_EXEMPT =
  /^\/api\/(tenant(\/(manifest\.webmanifest|icon\.svg))?$|auth\/|me$|admin\/billing($|\/))/;

function isBillingExemptPath(req) {
  const path = (req.originalUrl ?? '').split('?')[0];
  return BILLING_EXEMPT.test(path);
}

export async function resolveTenant(req, res, next) {
  try {
    const { tenant, reason } = await lookupTenantByHost(req.hostname, req.query);
    if (!tenant) {
      return res.status(404).json({ error: reason });
    }

    if (!tenant.is_billing_ok && !isBillingExemptPath(req)) {
      // 402 Payment Required — tenant subscription not in good standing.
      return res.status(402).json({ error: 'tenant billing not in good standing' });
    }

    req.tenant = tenant;
    // Non-public facilities (migration 035) stay out of search engines,
    // as does the subdomain host of a facility on its own domain (039);
    // the HTML side is covered by middleware/crawlerPolicy.js.
    // (visibility undefined = pre-035 schema: leave the header off.)
    if (tenant.visibility && !isIndexableHost(tenant, req.hostname)) {
      res.set('X-Robots-Tag', 'noindex, nofollow');
    }
    next();
  } catch (err) {
    next(err);
  }
}
