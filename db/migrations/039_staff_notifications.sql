-- Migration 039 — staff booking notifications
--
-- Until now every booking email went to the customer or member; the
-- facility heard nothing. This adds ONE optional facility-level
-- address that gets an email when a customer or member (never staff —
-- they already know) makes, moves or cancels a booking.
--
--   * NULL = the feature is off (the default for every tenant).
--   * No fallback to reply_to_email, no per-admin setting.
--
-- (Numbered 039 on purpose: 038 is reserved by the marketing-consent
-- migration on an open branch.)
--
-- Follows the migration 019/020/029 pattern:
--   * nullable column on the tenants root table
--   * exposed through tenant_lookup (resolveTenant and the Stripe
--     webhook's loadTenantEmailContext both SELECT *, so the column
--     flows onto the tenant object with no middleware change). It is
--     deliberately NOT returned by the public GET /api/tenant — only
--     the admin settings endpoint reads it back.
--   * written through a SECURITY DEFINER setter (app_runtime has no
--     UPDATE on tenants), guarded by the tenant GUC
--
-- Apply: psql -v ON_ERROR_STOP=1 -f 039_staff_notifications.sql
-- Depends on: 002 (tenants, tenant_lookup), 011 (app_runtime role),
--             035 (CURRENT view text — CREATE OR REPLACE VIEW can only
--             append columns, so this file re-states 035's column list
--             exactly and appends).

ALTER TABLE tenants
  ADD COLUMN staff_notification_email text
  CONSTRAINT tenants_staff_notification_email_check CHECK (
    staff_notification_email IS NULL
    OR (
      -- Same normalize-on-write convention as reply_to_email (020)
      -- and users.email (002): lowercase, trimmed, no whitespace.
      staff_notification_email = lower(btrim(staff_notification_email))
      AND btrim(staff_notification_email) <> ''
      AND staff_notification_email !~ '\s'
    )
  );

COMMENT ON COLUMN tenants.staff_notification_email IS
  'Where the facility is emailed when a customer or member (not staff) '
  'books, reschedules or cancels. NULL = staff notifications off. '
  'Independent of reply_to_email — no fallback between the two.';

-- CREATE OR REPLACE VIEW can append columns; existing grants survive.
-- Column list through visibility is 035's text verbatim.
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
  staff_notification_email
FROM tenants;

CREATE OR REPLACE FUNCTION set_tenant_staff_notification_email(
  p_tenant_id uuid,
  p_email     text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Same cross-tenant guard as apply_credit_change (014),
  -- set_tenant_theme (019) and set_tenant_reply_to (020): even a
  -- privileged caller can only touch the tenant in the GUC.
  IF p_tenant_id IS DISTINCT FROM current_setting('app.current_tenant_id', true)::uuid THEN
    RAISE EXCEPTION 'tenant mismatch';
  END IF;

  UPDATE tenants SET staff_notification_email = p_email WHERE id = p_tenant_id;
  -- Malformed addresses are rejected by
  -- tenants_staff_notification_email_check.
END;
$$;

REVOKE ALL ON FUNCTION set_tenant_staff_notification_email(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_tenant_staff_notification_email(uuid, text) TO app_runtime;

COMMENT ON FUNCTION set_tenant_staff_notification_email(uuid, text) IS
  'Admin settings: set the address the facility is emailed at when a '
  'customer or member books, reschedules or cancels (NULL turns it '
  'off). SECURITY DEFINER because app_runtime has no UPDATE on '
  'tenants; guarded by the app.current_tenant_id GUC.';

-- Verify (commented for live apply):
--
--   SELECT staff_notification_email FROM tenant_lookup LIMIT 1;
--   -- expect: NULL (feature off for every existing tenant)
--
--   BEGIN;
--   SELECT set_config('app.current_tenant_id',
--     (SELECT id::text FROM tenants LIMIT 1), true);
--   SELECT set_tenant_staff_notification_email(
--     current_setting('app.current_tenant_id')::uuid, 'frontdesk@example.com');
--   SELECT staff_notification_email FROM tenant_lookup
--     WHERE id = current_setting('app.current_tenant_id')::uuid;
--   -- expect: 'frontdesk@example.com'
--   ROLLBACK;
--
--   -- CHECK rejects un-normalized input (must error):
--   BEGIN;
--   SELECT set_config('app.current_tenant_id',
--     (SELECT id::text FROM tenants LIMIT 1), true);
--   SELECT set_tenant_staff_notification_email(
--     current_setting('app.current_tenant_id')::uuid, 'Bad Email@Example.com');
--   ROLLBACK;
--
--   -- Wrong tenant in the GUC is refused (must error 'tenant mismatch'):
--   BEGIN;
--   SELECT set_config('app.current_tenant_id',
--     '00000000-0000-0000-0000-000000000000', true);
--   SELECT set_tenant_staff_notification_email(
--     (SELECT id FROM tenants LIMIT 1), 'frontdesk@example.com');
--   ROLLBACK;
