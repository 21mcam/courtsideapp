-- Migration 038 — marketing email opt-in (explicit, recorded, per tenant)
--
-- Why: Cyber Monday 2026 — 3 of 5 website buyers weren't on Momentum's
-- Mailchimp list. Setmore's built-in Mailchimp sync subscribes EVERY
-- customer without asking; that is exactly what we must not do. Here
-- consent is:
--   * explicit — an unchecked-by-default checkbox the person ticks
--     (walk-in checkout, class checkout, member signup), or staff
--     recording a verbal yes at the front desk;
--   * recorded — when, where, and the exact wording they agreed to;
--     every grant/withdrawal is also appended to an event log, so
--     re-opt-ins never erase the proof of an earlier withdrawal;
--   * per tenant — one row per (tenant, email). Opting in at Momentum
--     says nothing about any other facility.
--
-- Identity is the EMAIL address: walk-ins live inline on bookings (no
-- customers table) and members/users are unique by email per tenant,
-- so email is the only key every source shares. Phone-only front-desk
-- customers can't be on an email list and get no row.
--
-- An UNCHECKED box is NOT a withdrawal. Someone who opted in last
-- month and doesn't tick the box on today's booking stays subscribed;
-- withdrawing is its own action (unsubscribe link, account page,
-- staff, or — later — a provider webhook).
--
-- Tables:
--   1. marketing_consents        current state, one row per (tenant, email)
--   2. marketing_consent_events  append-only history (written by trigger)
--   3. marketing_settings        per-tenant: checkbox on/off + wording,
--                                plus the email-provider sync config
--                                (Mailchimp first; sync is stubbed in
--                                src/services/marketingSync.js)
--
-- Apply: psql -v ON_ERROR_STOP=1 -f 038_marketing_consent.sql
-- Depends on: 001 (set_updated_at), 002 (tenants), 011 (app_runtime).

-- ============================================================
-- 1. marketing_consents
-- ============================================================

CREATE TABLE marketing_consents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email              text NOT NULL
                     CHECK (btrim(email) <> '' AND email = lower(email)),
  -- Latest name/phone we were given, for the admin list, CSV export
  -- and provider merge fields. Optional.
  first_name         text CHECK (first_name IS NULL OR btrim(first_name) <> ''),
  last_name          text CHECK (last_name IS NULL OR btrim(last_name) <> ''),
  phone              text,

  opted_in           boolean NOT NULL DEFAULT false,
  -- The CURRENT grant (cleared history lives in the events table).
  opted_in_at        timestamptz,
  opt_in_source      text
                     CONSTRAINT marketing_consents_opt_in_source_allowed
                     CHECK (opt_in_source IS NULL OR opt_in_source IN
                            ('booking', 'class_booking', 'signup', 'account',
                             'admin', 'import')),
  -- Exact checkbox wording shown when they agreed (tenants can edit
  -- the label, so the text at the time is the proof).
  consent_text       text,

  withdrawn_at       timestamptz,
  withdrawal_source  text
                     CONSTRAINT marketing_consents_withdrawal_source_allowed
                     CHECK (withdrawal_source IS NULL OR withdrawal_source IN
                            ('unsubscribe_link', 'account', 'admin', 'provider')),

  -- Staff user behind the last change (front desk / admin list);
  -- NULL for self-serve. Plain uuid like bookings.paid_marked_by.
  changed_by_user_id uuid,

  -- Provider sync bookkeeping (src/services/marketingSync.js). Set by
  -- the BEFORE trigger whenever opted_in flips; cleared by the sync.
  sync_pending       boolean NOT NULL DEFAULT false,
  synced_at          timestamptz,

  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, email),

  -- Opted in ⇒ we know when, how, and what they agreed to, and there
  -- is no live withdrawal.
  CONSTRAINT marketing_consents_opt_in_complete CHECK (
    NOT opted_in
    OR (opted_in_at IS NOT NULL AND opt_in_source IS NOT NULL
        AND consent_text IS NOT NULL AND withdrawn_at IS NULL)
  ),
  -- A withdrawal always says how it happened.
  CONSTRAINT marketing_consents_withdrawal_complete CHECK (
    (withdrawn_at IS NULL) = (withdrawal_source IS NULL)
  )
);

-- Admin list: opted-in first, newest first.
CREATE INDEX marketing_consents_list_idx
  ON marketing_consents (tenant_id, opted_in, opted_in_at DESC);
-- Sync worker scan.
CREATE INDEX marketing_consents_sync_pending_idx
  ON marketing_consents (tenant_id) WHERE sync_pending;

CREATE TRIGGER marketing_consents_set_updated_at
  BEFORE UPDATE ON marketing_consents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Flag for provider sync whenever the consent state changes.
CREATE FUNCTION marketing_consents_flag_sync() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.sync_pending := NEW.opted_in;
  ELSIF NEW.opted_in IS DISTINCT FROM OLD.opted_in THEN
    NEW.sync_pending := true;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER marketing_consents_flag_sync
  BEFORE INSERT OR UPDATE OF opted_in ON marketing_consents
  FOR EACH ROW EXECUTE FUNCTION marketing_consents_flag_sync();

ALTER TABLE marketing_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY marketing_consents_tenant_isolation ON marketing_consents
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- No DELETE: consent records are kept (erasure requests, if they ever
-- come, are a deliberate by-hand operation).
GRANT SELECT, INSERT, UPDATE ON marketing_consents TO app_runtime;

COMMENT ON TABLE marketing_consents IS
  'Marketing email consent, one row per (tenant, email). Only rows with '
  'opted_in = true may ever be pushed to an email provider. An unchecked '
  'box never withdraws — withdrawal is its own action.';

-- ============================================================
-- 2. marketing_consent_events — append-only history
-- ============================================================

CREATE TABLE marketing_consent_events (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  consent_id     uuid NOT NULL,
  email          text NOT NULL,
  opted_in       boolean NOT NULL,      -- the state AFTER this event
  source         text NOT NULL,         -- opt_in_source or withdrawal_source
  consent_text   text,                  -- grants only
  actor_user_id  uuid,                  -- staff, when staff did it
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, consent_id)
    REFERENCES marketing_consents (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX marketing_consent_events_consent_idx
  ON marketing_consent_events (tenant_id, consent_id, created_at);

CREATE FUNCTION marketing_consents_log_event() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.opted_in IS NOT DISTINCT FROM OLD.opted_in THEN
    RETURN NEW;
  END IF;
  -- An INSERT of a never-opted-in row (e.g. an import of "no") is
  -- still worth a line: it records that we were told "no".
  INSERT INTO marketing_consent_events
    (tenant_id, consent_id, email, opted_in, source, consent_text, actor_user_id)
  VALUES (
    NEW.tenant_id, NEW.id, NEW.email, NEW.opted_in,
    CASE WHEN NEW.opted_in THEN NEW.opt_in_source
         ELSE COALESCE(NEW.withdrawal_source, NEW.opt_in_source, 'import') END,
    CASE WHEN NEW.opted_in THEN NEW.consent_text END,
    NEW.changed_by_user_id
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER marketing_consents_log_event
  AFTER INSERT OR UPDATE OF opted_in ON marketing_consents
  FOR EACH ROW EXECUTE FUNCTION marketing_consents_log_event();

ALTER TABLE marketing_consent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_consent_events FORCE ROW LEVEL SECURITY;
CREATE POLICY marketing_consent_events_tenant_isolation ON marketing_consent_events
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- Append-only: the trigger inserts as the runtime role; nothing
-- updates or deletes history.
GRANT SELECT, INSERT ON marketing_consent_events TO app_runtime;

-- ============================================================
-- 3. marketing_settings — per-tenant checkbox + sync config
-- ============================================================
--
-- Missing row = defaults (checkbox shown, platform wording, no sync).
-- Provider credentials are deliberately NOT stored yet: whether we use
-- Mailchimp OAuth (a platform Mailchimp app, recommended for many
-- tenants) or a pasted API key (encrypted at rest) is an open
-- decision. The sync stub reads no credentials and pushes nothing.

CREATE TABLE marketing_settings (
  tenant_id         uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  opt_in_enabled    boolean NOT NULL DEFAULT true,
  -- NULL = platform default ("Yes, email me deals & event news").
  opt_in_label      text
                    CHECK (opt_in_label IS NULL
                           OR (btrim(opt_in_label) <> '' AND length(opt_in_label) <= 200)),
  sync_provider     text
                    CONSTRAINT marketing_settings_sync_provider_allowed
                    CHECK (sync_provider IS NULL OR sync_provider IN ('mailchimp')),
  sync_enabled      boolean NOT NULL DEFAULT false,
  -- Mailchimp "audience" (list) id.
  sync_audience_id  text CHECK (sync_audience_id IS NULL OR btrim(sync_audience_id) <> ''),
  sync_last_run_at  timestamptz,
  sync_last_error   text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketing_settings_sync_configured CHECK (
    NOT sync_enabled OR (sync_provider IS NOT NULL AND sync_audience_id IS NOT NULL)
  )
);

CREATE TRIGGER marketing_settings_set_updated_at
  BEFORE UPDATE ON marketing_settings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE marketing_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY marketing_settings_tenant_isolation ON marketing_settings
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

GRANT SELECT, INSERT, UPDATE ON marketing_settings TO app_runtime;

-- ============================================================
-- VERIFICATION (run manually after applying)
-- ============================================================
--
--   SELECT count(*) FROM marketing_consents;         -- 0, no error
--   SELECT count(*) FROM marketing_consent_events;   -- 0
--   SELECT count(*) FROM marketing_settings;         -- 0
--
--   SET ROLE app_runtime;
--   SELECT * FROM marketing_consents LIMIT 1;  -- no rows, no permission error
--   RESET ROLE;
