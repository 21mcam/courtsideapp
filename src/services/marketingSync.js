// Email-provider sync for marketing consent (migration 038) — DESIGN
// + STUB. Nothing here is scheduled and nothing calls Mailchimp yet.
//
// The one rule: only people with marketing_consents.opted_in = true
// are ever pushed as subscribers. Withdrawals are pushed as
// "unsubscribed" — but only for contacts we previously pushed (we
// never tell a provider about someone who never opted in, not even to
// unsubscribe them). selectSyncBatch() is the single query that
// decides who goes out; toProviderOps() turns rows into operations and
// asserts the rule again so a future refactor can't quietly break it.
//
// Flow (one tenant at a time, same shape as the reminder sweep):
//   1. tenant tx: selectSyncBatch() — rows with sync_pending (the
//      BEFORE trigger sets it whenever opted_in flips). Never-pushed,
//      not-opted-in rows just get their flag cleared.
//   2. COMMIT. No external calls inside a transaction (CLAUDE.md #9).
//   3. provider.apply(ops) per contact, outside any tx.
//   4. tenant tx: markSynced() for successes (sync_pending = false,
//      synced_at = now()); failures stay pending and are retried next
//      run; sync_last_error records the latest failure.
//
// Per-tenant config lives in marketing_settings (sync_provider,
// sync_enabled, sync_audience_id). Credentials are NOT stored yet —
// the open decision is Mailchimp OAuth (a platform Mailchimp app; each
// tenant clicks "Connect Mailchimp", we store an access token + data
// center) vs. a pasted API key encrypted at rest. getCredentials()
// returns null until that's decided, so runTenantSync() is a no-op.
//
// Inbound (later): a Mailchimp webhook ("unsubscribe" / "cleaned"
// events) should call withdrawConsent(..., source: 'provider') so an
// unsubscribe from a Mailchimp campaign footer is reflected here and
// the next booking checkbox can't silently re-add them without a new
// tick.

import crypto from 'node:crypto';

const BATCH_SIZE = 200;

// ---------- selection (runs in a tenant transaction) ----------

export async function selectSyncBatch(db, tenantId, limit = BATCH_SIZE) {
  // Rows that never reached the provider and aren't opted in have
  // nothing to sync — clear their flag so they don't clog the queue.
  await db.query(
    `UPDATE marketing_consents
        SET sync_pending = false
      WHERE tenant_id = $1 AND sync_pending
        AND NOT opted_in AND synced_at IS NULL`,
    [tenantId],
  );
  const r = await db.query(
    // row_version: updated_at as exact text — a JS Date would drop the
    // microseconds and markSynced's equality check would never match.
    `SELECT id, email, first_name, last_name, phone, opted_in, synced_at,
            updated_at::text AS row_version
       FROM marketing_consents
      WHERE tenant_id = $1
        AND sync_pending
        AND (opted_in OR synced_at IS NOT NULL)
      ORDER BY updated_at
      LIMIT $2
      FOR UPDATE SKIP LOCKED`,
    [tenantId, limit],
  );
  return r.rows;
}

// Only clears rows that haven't changed since we read them: if someone
// unsubscribes mid-push, updated_at moves and the row stays pending.
export async function markSynced(db, tenantId, rows) {
  for (const row of rows) {
    await db.query(
      `UPDATE marketing_consents
          SET sync_pending = false, synced_at = now()
        WHERE tenant_id = $1 AND id = $2 AND updated_at = $3::timestamptz`,
      [tenantId, row.id, row.row_version],
    );
  }
}

// ---------- operations (pure) ----------

export function toProviderOps(rows) {
  return rows.map((row) => {
    if (row.opted_in) {
      return {
        op: 'subscribe',
        consentId: row.id,
        email: row.email,
        firstName: row.first_name,
        lastName: row.last_name,
        phone: row.phone,
      };
    }
    if (!row.synced_at) {
      // selectSyncBatch never returns these; refuse loudly if a caller
      // ever does.
      throw new Error(`refusing to sync never-opted-in contact ${row.id}`);
    }
    return { op: 'unsubscribe', consentId: row.id, email: row.email };
  });
}

// ---------- providers ----------

// Mailchimp Marketing API v3: one idempotent PUT per contact.
//   PUT /3.0/lists/{audience_id}/members/{md5(lowercase email)}
// status_if_new creates the contact; status updates an existing one.
// We send 'subscribed' because consent was collected by us with a
// recorded wording + timestamp; a tenant wanting double opt-in would
// send 'pending' instead (open question — see the PR).
export function buildMailchimpRequest({ audienceId, dataCenter }, op) {
  const hash = crypto.createHash('md5').update(op.email.toLowerCase()).digest('hex');
  const status = op.op === 'subscribe' ? 'subscribed' : 'unsubscribed';
  const body = { email_address: op.email, status_if_new: status, status };
  if (op.op === 'subscribe') {
    body.merge_fields = {
      ...(op.firstName ? { FNAME: op.firstName } : {}),
      ...(op.lastName ? { LNAME: op.lastName } : {}),
      ...(op.phone ? { PHONE: op.phone } : {}),
    };
  }
  return {
    method: 'PUT',
    url: `https://${dataCenter}.api.mailchimp.com/3.0/lists/${encodeURIComponent(audienceId)}/members/${hash}`,
    body,
  };
}

export const providers = {
  mailchimp: {
    buildRequest: buildMailchimpRequest,
    // STUB: wire fetch() + auth header once credentials exist.
    async apply(/* credentials, config, op */) {
      throw new Error('mailchimp sync not implemented yet');
    },
  },
};

// STUB: no credential storage yet (see header).
export async function getCredentials(/* db, tenantId, provider */) {
  return null;
}

// One tenant, end to end. `withTenantTx(fn)` opens a tenant-scoped
// transaction (e.g. stripeWebhook.withTenantContextById bound to the
// tenant). Returns a summary; never throws for provider errors.
export async function runTenantSync(tenantId, withTenantTx) {
  const settings = await withTenantTx(async (db) => {
    const r = await db.query(
      `SELECT sync_provider, sync_enabled, sync_audience_id
         FROM marketing_settings WHERE tenant_id = $1`,
      [tenantId],
    );
    const s = r.rows[0];
    if (!s?.sync_enabled) return null;
    const credentials = await getCredentials(db, tenantId, s.sync_provider);
    return credentials ? { ...s, credentials } : null;
  });
  if (!settings) return { skipped: 'not_configured' };

  const provider = providers[settings.sync_provider];
  const rows = await withTenantTx((db) => selectSyncBatch(db, tenantId));
  const ops = toProviderOps(rows);

  const done = [];
  let lastError = null;
  for (let i = 0; i < ops.length; i++) {
    try {
      await provider.apply(settings.credentials, settings, ops[i]);
      done.push(rows[i]);
    } catch (err) {
      lastError = err.message;
    }
  }

  await withTenantTx(async (db) => {
    await markSynced(db, tenantId, done);
    await db.query(
      `UPDATE marketing_settings
          SET sync_last_run_at = now(), sync_last_error = $2
        WHERE tenant_id = $1`,
      [tenantId, lastError],
    );
  });
  return { pushed: done.length, failed: ops.length - done.length, lastError };
}
