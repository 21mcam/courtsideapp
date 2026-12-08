// Search-engine policy for everything that ISN'T /api (migration 035).
//
// The SPA's HTML is served by express.static / the SPA fallback, which
// never run resolveTenant — so a non-public facility's pages need their
// own noindex signal, and robots.txt has to answer per host:
//
//   * {subdomain}.{APP_HOSTNAME} — tenant pages: indexable only when
//     tenants.visibility = 'public'.
//   * a facility's custom domain (migration 039) — same rule; once a
//     facility has one, its subdomain host is never indexable, so
//     search engines see a single copy.
//   * the apex, admin.{APP_HOSTNAME} (platform console), unknown hosts —
//     never indexed.
//
// Server-side on purpose: Google honours an X-Robots-Tag header and
// robots.txt without running our JavaScript.
//
// Visibility is cached per host for CACHE_MS so a page load
// (HTML + a dozen assets) costs at most one lookup.

import { isIndexableHost, lookupTenantByHost } from './resolveTenant.js';

const CACHE_MS = 60 * 1000;
const cache = new Map(); // host key -> { indexable, at }
const CACHE_MAX = 5000; // Host is attacker-controlled; don't grow forever

export function __clearCrawlerCache() {
  cache.clear();
}

async function isIndexable(req) {
  // Bare localhost carries the tenant in ?tenant=, so it's part of the key.
  const host = String(req.hostname || '').toLowerCase();
  const key =
    host === 'localhost' || host === '127.0.0.1'
      ? `${host}?${typeof req.query.tenant === 'string' ? req.query.tenant : ''}`
      : host;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.indexable;
  let indexable = false;
  try {
    // 'admin' (the platform console) is a reserved subdomain, so it
    // never matches a tenant and falls through to not-indexable.
    const { tenant } = await lookupTenantByHost(host, req.query);
    indexable = isIndexableHost(tenant, host);
  } catch (err) {
    console.error('[crawler-policy] lookup failed:', err);
    return false; // fail closed: never index on error
  }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, { indexable, at: Date.now() });
  return indexable;
}

export async function robotsTxt(req, res) {
  const indexable = await isIndexable(req);
  res.type('text/plain').set('Cache-Control', 'public, max-age=300');
  res.send(indexable ? 'User-agent: *\nAllow: /\n' : 'User-agent: *\nDisallow: /\n');
}

export async function crawlerHeaders(req, res, next) {
  if (!(await isIndexable(req))) res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
}
