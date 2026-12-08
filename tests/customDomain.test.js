// Tenant custom domains (migration 039).
//
// Proves: a request for a facility's own hostname resolves to that
// facility (and an unknown hostname to nothing); links are built on the
// custom domain; search engines get exactly one copy (the custom
// domain when public, never the subdomain host); the platform console
// sets/clears it, audited, and refuses junk, duplicates and hosts
// under APP_HOSTNAME.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import pg from 'pg';

import { buildBookingUrl, buildManageUrl, tenantUrl } from '../src/lib/publicUrl.js';
import { __setTenantDomain, customDomainFor } from '../src/lib/tenantDomains.js';

// --- no database needed ---------------------------------------------

test('links use the custom domain when one is set, the subdomain host otherwise', () => {
  const sub = `cdunit-${randomUUID().slice(0, 8)}`;
  const plain = tenantUrl(sub, '/login');
  assert.match(plain, new RegExp(`^https?://${sub}\\.`));

  __setTenantDomain(sub, 'app.example-gym.com');
  try {
    assert.equal(tenantUrl(sub, '/login'), 'https://app.example-gym.com/login');
    assert.equal(buildBookingUrl(sub), 'https://app.example-gym.com/walk-in');
    assert.equal(
      buildBookingUrl(sub, 'abc'),
      'https://app.example-gym.com/walk-in?service=abc',
    );
    assert.equal(
      buildManageUrl(sub, 'tok en'),
      'https://app.example-gym.com/walk-in/manage?token=tok%20en',
    );
  } finally {
    __setTenantDomain(sub, null);
  }
  assert.equal(tenantUrl(sub, '/login'), plain);
});

// --- database-backed -------------------------------------------------

const skip = !process.env.DATABASE_URL_PRIVILEGED && 'DATABASE_URL_PRIVILEGED required';
const TAG = randomUUID().slice(0, 8);
const SUB = `cd-${TAG}`;
const OTHER_SUB = `cdo-${TAG}`;
const DOMAIN = `book.cd-${TAG}.example.com`;

let server;
let port;
let priv;
let tenantId;
let otherTenantId;
let adminId;
let platformToken;
let mw;
let crawler;

// fetch() won't let a caller set Host, and the whole feature is Host
// routing — so talk to the server with node:http directly.
function request(host, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers: { Host: host, ...headers } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {
            /* not json */
          }
          resolve({ status: res.statusCode, headers: res.headers, text: data, json });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const subHost = () => `${SUB}.${process.env.APP_HOSTNAME || 'localhost'}`;

async function setTenant(fields) {
  const keys = Object.keys(fields);
  await priv.query(
    `UPDATE tenants SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
    [tenantId, ...keys.map((k) => fields[k])],
  );
  crawler.__clearCrawlerCache();
}

before(async () => {
  if (skip) return;
  const { app } = await import('../src/app.js');
  mw = await import('../src/middleware/resolveTenant.js');
  crawler = await import('../src/middleware/crawlerPolicy.js');
  const { signPlatformSession } = await import('../src/middleware/platformAuth.js');
  const { generateTotpSecret } = await import('../src/lib/totp.js');

  priv = new pg.Pool({ connectionString: process.env.DATABASE_URL_PRIVILEGED });
  tenantId = (
    await priv.query(
      `INSERT INTO tenants (subdomain, name, timezone, custom_domain)
       VALUES ($1, 'Domain Gym', 'UTC', $2) RETURNING id`,
      [SUB, DOMAIN],
    )
  ).rows[0].id;
  otherTenantId = (
    await priv.query(
      `INSERT INTO tenants (subdomain, name, timezone) VALUES ($1, 'Other Gym', 'UTC') RETURNING id`,
      [OTHER_SUB],
    )
  ).rows[0].id;
  adminId = (
    await priv.query(
      `INSERT INTO platform_admins (email, display_name, password_hash, totp_secret)
       VALUES ($1, 'CD Op', $2, $3) RETURNING id`,
      [`cd-${randomUUID()}@example.com`, await bcrypt.hash('x', 4), generateTotpSecret()],
    )
  ).rows[0].id;
  platformToken = signPlatformSession(adminId);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve();
    });
  });
});

after(async () => {
  if (skip) return;
  __setTenantDomain(SUB, null);
  __setTenantDomain(OTHER_SUB, null);
  await priv.query('DELETE FROM platform_audit_log WHERE platform_admin_id = $1', [adminId]);
  await priv.query('DELETE FROM platform_admins WHERE id = $1', [adminId]);
  await priv.query('DELETE FROM tenants WHERE id = ANY($1)', [[tenantId, otherTenantId]]);
  if (server) await new Promise((resolve) => server.close(resolve));
  await priv.end();
});

test('extractCustomDomain: only foreign, well-formed hostnames are looked up', { skip }, () => {
  const apex = process.env.APP_HOSTNAME || 'localhost';
  assert.equal(mw.extractCustomDomain('App.Example.com'), 'app.example.com');
  assert.equal(mw.extractCustomDomain('localhost'), null);
  assert.equal(mw.extractCustomDomain('127.0.0.1'), null);
  assert.equal(mw.extractCustomDomain('10.1.2.3'), null);
  assert.equal(mw.extractCustomDomain(apex), null);
  assert.equal(mw.extractCustomDomain(`anything.${apex}`), null);
  assert.equal(mw.extractCustomDomain('no-dots'), null);
  assert.equal(mw.extractCustomDomain("x'; drop table tenants;--.com"), null);
  assert.equal(mw.extractCustomDomain(undefined), null);
});

test('isIndexableHost: one indexable copy per public facility', { skip }, () => {
  const pub = { visibility: 'public', custom_domain: null };
  const pubCd = { visibility: 'public', custom_domain: 'app.example.com' };
  assert.equal(mw.isIndexableHost(pub, 'x.courtside.test'), true);
  assert.equal(mw.isIndexableHost(pubCd, 'app.example.com'), true);
  assert.equal(mw.isIndexableHost(pubCd, 'APP.example.com'), true);
  assert.equal(mw.isIndexableHost(pubCd, 'x.courtside.test'), false);
  assert.equal(mw.isIndexableHost({ visibility: 'unlisted', custom_domain: 'app.example.com' }, 'app.example.com'), false);
  assert.equal(mw.isIndexableHost(null, 'app.example.com'), false);
});

test('the custom domain resolves to its facility; unknown hostnames to nothing', { skip }, async () => {
  const viaDomain = await request(DOMAIN, '/api/tenant');
  assert.equal(viaDomain.status, 200);
  assert.equal(viaDomain.json.id, tenantId);
  assert.equal(viaDomain.json.subdomain, SUB);

  // Host matching is case-insensitive and ignores the port.
  const shouty = await request(`${DOMAIN.toUpperCase()}:443`, '/api/tenant');
  assert.equal(shouty.json?.id, tenantId);

  // The subdomain host still works alongside it.
  const viaSub = await request(subHost(), '/api/tenant');
  assert.equal(viaSub.status, 200);
  assert.equal(viaSub.json.id, tenantId);

  const unknown = await request(`nope.cd-${TAG}.example.com`, '/api/tenant');
  assert.equal(unknown.status, 404);

  // A custom domain never leaks into another facility's subdomain host.
  const other = await request(
    `${OTHER_SUB}.${process.env.APP_HOSTNAME || 'localhost'}`,
    '/api/tenant',
  );
  assert.equal(other.json.id, otherTenantId);
});

test('search engines: custom domain indexable only when public; subdomain host never', { skip }, async () => {
  await setTenant({ visibility: 'unlisted' });
  assert.match((await request(DOMAIN, '/robots.txt')).text, /Disallow: \//);
  assert.equal((await request(DOMAIN, '/walk-in')).headers['x-robots-tag'], 'noindex, nofollow');
  assert.equal((await request(DOMAIN, '/api/tenant')).headers['x-robots-tag'], 'noindex, nofollow');

  await setTenant({ visibility: 'public' });
  assert.match((await request(DOMAIN, '/robots.txt')).text, /Allow: \//);
  assert.equal((await request(DOMAIN, '/walk-in')).headers['x-robots-tag'], undefined);
  assert.equal((await request(DOMAIN, '/api/tenant')).headers['x-robots-tag'], undefined);

  // Same public facility, subdomain host: the duplicate stays out.
  assert.match((await request(subHost(), '/robots.txt')).text, /Disallow: \//);
  assert.equal((await request(subHost(), '/walk-in')).headers['x-robots-tag'], 'noindex, nofollow');
  assert.equal((await request(subHost(), '/api/tenant')).headers['x-robots-tag'], 'noindex, nofollow');

  // Unknown hostnames are never indexable.
  assert.match((await request(`nope.cd-${TAG}.example.com`, '/robots.txt')).text, /Disallow: \//);
  await setTenant({ visibility: 'unlisted' });
});

test('GET /api/tenant ships a booking_url on the custom domain once the link map knows it', { skip }, async () => {
  const { refreshTenantDomains } = await import('../src/lib/tenantDomains.js');
  await refreshTenantDomains();
  assert.equal(customDomainFor(SUB), DOMAIN);
  assert.equal(customDomainFor(OTHER_SUB), null);
  const t = await request(DOMAIN, '/api/tenant');
  assert.equal(t.json.booking_url, `https://${DOMAIN}/walk-in`);
});

test('schema: only bare lowercase hostnames, one facility per hostname', { skip }, async () => {
  for (const bad of ['https://x.example.com', 'x.example.com/path', 'X.Example.com', 'nodots', 'a..b.com', '']) {
    await assert.rejects(
      priv.query('UPDATE tenants SET custom_domain = $1 WHERE id = $2', [bad, otherTenantId]),
      /tenants_custom_domain_valid/,
      `should reject ${JSON.stringify(bad)}`,
    );
  }
  await assert.rejects(
    priv.query('UPDATE tenants SET custom_domain = $1 WHERE id = $2', [DOMAIN, otherTenantId]),
    /tenants_custom_domain_key/,
  );
});

test('platform console sets and clears the domain, audited; bad input refused', { skip }, async () => {
  const patch = (id, body, token = platformToken) =>
    request('localhost', `/api/platform/tenants/${id}/custom-domain`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  const apex = process.env.APP_HOSTNAME || 'localhost';
  const otherDomain = `other.cd-${TAG}.example.com`;

  assert.equal((await patch(otherTenantId, { custom_domain: otherDomain }, null)).status, 401);

  for (const bad of ['https://x.example.com', 'x.example.com/walk-in', 'nodots', `gym.${apex}`]) {
    const r = await patch(otherTenantId, { custom_domain: bad });
    assert.equal(r.status, 400, `should refuse ${bad}`);
  }
  assert.equal((await patch(otherTenantId, { custom_domain: 42 })).status, 400);

  // Already another facility's.
  assert.equal((await patch(otherTenantId, { custom_domain: DOMAIN })).status, 409);

  // Set (normalized), resolves, and links follow immediately.
  const set = await patch(otherTenantId, { custom_domain: `  ${otherDomain.toUpperCase()} ` });
  assert.equal(set.status, 200);
  assert.equal(set.json.custom_domain, otherDomain);
  assert.equal((await request(otherDomain, '/api/tenant')).json.id, otherTenantId);
  assert.equal(customDomainFor(OTHER_SUB), otherDomain);

  const detail = await request('localhost', `/api/platform/tenants/${otherTenantId}`, {
    headers: { Authorization: `Bearer ${platformToken}` },
  });
  assert.equal(detail.json.tenant.custom_domain, otherDomain);
  assert.equal(detail.json.urls.booking, `https://${otherDomain}/walk-in`);
  assert.equal(detail.json.urls.platform_host, `${OTHER_SUB}.${apex}`);

  // Clear.
  const cleared = await patch(otherTenantId, { custom_domain: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.custom_domain, null);
  assert.equal((await request(otherDomain, '/api/tenant')).status, 404);
  assert.equal(customDomainFor(OTHER_SUB), null);

  const audit = await priv.query(
    `SELECT detail FROM platform_audit_log
      WHERE platform_admin_id = $1 AND action = 'tenant.custom_domain_update'
      ORDER BY created_at`,
    [adminId],
  );
  assert.equal(audit.rows.length, 2);
  assert.equal(audit.rows[0].detail.to, otherDomain);
  assert.equal(audit.rows[1].detail.from, otherDomain);
  assert.equal(audit.rows[1].detail.to, null);

  assert.equal(
    (await patch(randomUUID(), { custom_domain: `x.cd-${TAG}.example.com` })).status,
    404,
  );
});
