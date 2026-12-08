// subdomain → custom domain, held in memory (migration 039).
//
// lib/publicUrl.js builds links from a subdomain, synchronously, from
// a dozen call sites (email templates, the webhook, the reminder
// sweep) that each hold a differently-shaped tenant object. Rather
// than thread custom_domain through every one of those queries, the
// handful of facilities that have a custom domain are kept here and
// publicUrl consults the map.
//
// Freshness: loaded at boot and every REFRESH_MS by src/server.js, and
// immediately after the platform console changes a domain. A stale or
// empty map is safe — links fall back to the subdomain host, which
// always keeps working.

// db/pool.js throws at import when DATABASE_URL is unset; publicUrl
// (and so this module) is imported by DB-less unit tests, so the pool
// is loaded lazily, only when a refresh actually runs.

const REFRESH_MS = 60 * 1000;
const domains = new Map(); // subdomain -> custom domain

export function customDomainFor(subdomain) {
  return domains.get(subdomain) ?? null;
}

// SELECT * so this runs unchanged before migration 039 is applied
// (custom_domain is simply absent → no custom domains).
export async function refreshTenantDomains() {
  const { pool } = await import('../db/pool.js');
  const r = await pool.query('SELECT * FROM tenant_lookup');
  domains.clear();
  for (const t of r.rows) {
    if (t.custom_domain) domains.set(t.subdomain, t.custom_domain);
  }
  return domains.size;
}

export function startTenantDomainRefresh() {
  const run = () =>
    refreshTenantDomains().catch((err) =>
      console.error('[tenant-domains] refresh failed:', err),
    );
  run();
  setInterval(run, REFRESH_MS).unref();
}

// Tests only.
export function __setTenantDomain(subdomain, domain) {
  if (domain) domains.set(subdomain, domain);
  else domains.delete(subdomain);
}
