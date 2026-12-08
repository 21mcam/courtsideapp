-- Migration 039 — tenant custom domain
--
-- A facility that already sends its customers to its own address
-- (Momentum: app.momentumsportsny.com) keeps that address when it moves
-- onto the platform. tenants.custom_domain is a full hostname that
-- resolves to the tenant exactly like {subdomain}.{APP_HOSTNAME} does:
--
--   * resolveTenant / crawlerPolicy look the request Host up here when
--     it is not under APP_HOSTNAME.
--   * lib/publicUrl builds every emailed / shared link on this host
--     when it is set (the subdomain host keeps working — staff
--     bookmarks, old emails — but is never indexable once a custom
--     domain exists, so search engines see one copy).
--
-- The hostname must also be attached to the deployment (Railway custom
-- domain + the facility's DNS record) — this column only tells the app
-- which tenant a request for that host belongs to. See
-- docs/CUSTOM_DOMAINS.md.
--
-- NULL = no custom domain (every existing tenant). Only the platform
-- console changes it, via platform_set_custom_domain().
--
-- (038 is taken by the marketing-consent migration on its own branch.)
--
-- Apply: psql -v ON_ERROR_STOP=1 -f 039_tenant_custom_domain.sql
-- Depends on: 002 (tenants), 035 (tenant_lookup current column list),
--             032 (platform admin helpers + audit log).

ALTER TABLE tenants
  ADD COLUMN custom_domain text
    CONSTRAINT tenants_custom_domain_valid
    CHECK (
      custom_domain IS NULL
      OR (
        custom_domain = lower(custom_domain)
        AND length(custom_domain) <= 253
        -- dot-separated DNS labels, at least two, no port/path/scheme
        AND custom_domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
      )
    );

-- One tenant per hostname. Plain UNIQUE: NULLs don't collide.
ALTER TABLE tenants
  ADD CONSTRAINT tenants_custom_domain_key UNIQUE (custom_domain);

COMMENT ON COLUMN tenants.custom_domain IS
  'Optional full hostname (e.g. app.example.com) that resolves to this '
  'tenant and is used for its public links. Platform console only.';

-- tenant_lookup: same columns as 035, custom_domain appended (CREATE OR
-- REPLACE VIEW can only append).
CREATE OR REPLACE VIEW tenant_lookup AS
SELECT
  id,
  subdomain,
  name,
  timezone,
  (
    platform_subscription_status IN ('active', 'past_due')
    OR (
      platform_subscription_status = 'trial'
      AND (trial_ends_at IS NULL OR trial_ends_at > now())
    )
  ) AS is_billing_ok,
  theme_accent,
  reply_to_email,
  address_street,
  address_city,
  address_state,
  address_zip,
  business_phone,
  google_rating,
  google_review_count,
  google_reviews_url,
  ga4_measurement_id,
  visibility,
  custom_domain
FROM tenants;

-- Platform console setter: active platform admin only, audited in the
-- same statement (same pattern as platform_set_visibility, 035).
-- p_domain NULL (or blank) clears it. Normalizes to lowercase; the
-- column CHECK rejects anything that isn't a bare hostname, and the
-- UNIQUE constraint rejects a hostname another tenant already has.
CREATE OR REPLACE FUNCTION platform_set_custom_domain(
  p_admin_id   uuid,
  p_tenant_id  uuid,
  p_domain     text,
  p_ip         text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old text;
  v_sub text;
  v_new text := nullif(lower(btrim(coalesce(p_domain, ''))), '');
BEGIN
  PERFORM _platform_assert_admin(p_admin_id);

  SELECT custom_domain, subdomain INTO v_old, v_sub
    FROM tenants WHERE id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant not found';
  END IF;

  UPDATE tenants SET custom_domain = v_new WHERE id = p_tenant_id;

  INSERT INTO platform_audit_log (platform_admin_id, action, tenant_id, detail, ip)
  VALUES (p_admin_id, 'tenant.custom_domain_update', p_tenant_id,
          jsonb_build_object('subdomain', v_sub, 'from', v_old, 'to', v_new),
          p_ip);

  RETURN v_new;
END;
$$;

REVOKE ALL ON FUNCTION platform_set_custom_domain(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_set_custom_domain(uuid, uuid, text, text) TO app_runtime;

-- Verify (commented for live apply):
--   SELECT subdomain, custom_domain FROM tenant_lookup;
--   -- expect: every existing tenant NULL
--   INSERT INTO tenants (subdomain, name, timezone, custom_domain)
--     VALUES ('cd-check', 'x', 'UTC', 'https://bad.example.com');
--   -- expect: violates tenants_custom_domain_valid
