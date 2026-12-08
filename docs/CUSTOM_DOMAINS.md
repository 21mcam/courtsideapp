# Custom domains

A facility can be served on its own hostname (for example
`app.momentumsportsny.com`) instead of `{subdomain}.{APP_HOSTNAME}`.
Migration 039 adds `tenants.custom_domain`; the platform console sets it.

## What it changes

- Requests whose `Host` is the custom domain resolve to that facility
  (`lookupTenantByHost` in `src/middleware/resolveTenant.js`).
- Every link the server builds for that facility — booking
  confirmations, manage/reschedule links, reminders, password resets,
  staff invites, the admin "share your booking page" links — uses the
  custom domain (`src/lib/publicUrl.js`, fed by `src/lib/tenantDomains.js`).
- Stripe return URLs come from the browser's current address, so they
  follow whichever host the customer is on.
- `{subdomain}.{APP_HOSTNAME}` keeps working, but is always `noindex`
  once a custom domain is set, so search engines see one copy.
- Logins are per-host in the browser: someone signed in on the
  subdomain host signs in once more on the custom domain.

## Turning it on

Order matters: steps 1–3 are harmless on their own; step 4 is the
moment traffic moves.

1. Apply `db/migrations/039_tenant_custom_domain.sql`.
2. Railway → the app service → Settings → Networking → add the custom
   domain. Railway shows the DNS record it wants (a CNAME target).
3. Platform console → the facility → **Custom domain** → enter the bare
   hostname (no `https://`, no path) → Save.
4. At the facility's DNS provider, point the hostname's CNAME at the
   target from step 2. Railway issues the certificate once DNS resolves.
5. Load `https://<custom domain>/walk-in` and confirm it shows the
   facility, then send yourself a booking confirmation and check its
   links use the custom domain.

If the hostname currently serves something else (Momentum's is the old
member portal), that site stops being reachable at step 4 — nothing
before it affects the old site.

## Turning it off

Platform console → **Remove**. Links go back to the subdomain host
within a minute. Then remove the domain from Railway and DNS.

## Limits

- One custom domain per facility; a hostname can belong to one facility.
- A hostname under `APP_HOSTNAME` is refused.
- The in-memory link map refreshes every 60 seconds (immediately on the
  instance that handled the console change).
