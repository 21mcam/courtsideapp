# Live Supabase — applied migrations record

Migrations are applied to the live Supabase project **by hand** via
the SQL editor (CLAUDE.md gotcha #1). Nothing runs on deploy. This
file is the repo's only record of how far the live DB has been
brought forward — update it every time you apply a migration.

| Environment | Applied through | Date | Notes |
|---|---|---|---|
| Production (live Supabase) | **037** | 2026-11-10 | 001–019 during initial phases; 020–025 at PR #51 merge (025 = platform billing); 026–029 with walk-in checkout v2 (PR #53, live 2026-07-27); 030 theme; 031 booking import provenance applied by hand 2026-08-08; 032 platform console (PR #57), 033 booking reminders (PR #63), 034 family accounts (PR #64) and 035 tenant visibility applied by hand 2026-10-08; 036 slot interval (PR #67) and 037 front desk (PR #68) applied by hand 2026-11-10. |

**In the repo but NOT yet applied to live:**

| Migration | What | Status |
|---|---|---|
| 039 `039_staff_notifications.sql` | Staff booking notifications: `tenants.staff_notification_email`, appended to `tenant_lookup`, setter `set_tenant_staff_notification_email` | **NOT applied.** Safe to deploy the code first — the feature reads as "off" and only the Settings save fails until the migration is run. (038 is reserved by the marketing-consent migration on an open branch; 039 does not depend on it and the two can be applied in either order — 038 doesn't touch `tenant_lookup`.) |

After applying 039, spot-check:

```sql
-- 039 → staff notifications (expect 1 row, NULL for every tenant)
SELECT DISTINCT staff_notification_email FROM tenant_lookup;
```

To verify what's actually live, run this in the SQL editor and
compare against `ls db/migrations/`:

```sql
-- spot-check the newest migration's artifacts:
-- 037 → front desk (expect 2 rows)
SELECT conname FROM pg_constraint
 WHERE conrelid = 'bookings'::regclass
   AND conname IN ('bookings_member_xor_customer', 'bookings_in_person_payment_consistent');
```

pg_cron status: **not enabled**. The Node scheduler in
`src/server.js` (on unless `SCHEDULER_ENABLED=false`) is the only
thing running weekly credit resets, cleanup sweeps, and class-horizon
extension. If you enable pg_cron later, re-run migration 022's `DO`
block so the cron job registers.
