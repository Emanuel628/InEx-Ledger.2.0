# Ledger integrity rollout

Apply both 20261217 migrations after 20261216_ledger_integrity.sql. Deploy the API and rebuilt V3 assets together. Test the upgrade against a backup first. The category indexes and invoice precision change can take table locks.

## Changes requiring review

- Existing recurring schedules are held until the owner reviews the next date and saves the template. Compare any missing occurrences against manual entries. New active templates starting in the past require explicit confirmation. The scheduler skips closed dates.
- Ledger reset retains the account, business profile and subscription. Account erasure removes credentials and the contact name. It retains business and financial records and supporting files, which can include identifying information. Neither action closes external subscriptions.
- Amount corrections are recorded separately in ledger_amount_changes. That history starts on upgrade. Old snapshots without verification data need regeneration. Distributed reports and historic invoices are never silently rewritten.
- A provider error during business deletion rolls back the local deletion. Check provider state if the request timed out or compensation failed. Monitor billing_notices, pending_file_cleanup and stale reminders. Each API instance needs access to the managed storage volume.
- A missing mileage rate now blocks that calculation. The fiscal start must be valid every year. Odometer-only submissions default to miles unless odometer_unit is km.

## Reconciliation

Run the following read-only checks with an authorized reporting account. Inspect the source evidence for each exception before changing historical records. Regenerate affected reports after corrections.

```sql
SELECT t.business_id,t.id,t.type,c.kind FROM transactions t JOIN categories c ON c.id=t.category_id
 WHERE c.kind<>t.type OR c.business_id<>t.business_id;
SELECT r.business_id,r.id,r.next_run_date FROM recurring_transactions r
 WHERE r.active AND r.deleted_at IS NULL AND NOT r.schedule_confirmed;
SELECT v.business_id,v.transaction_id FROM vehicle_expense_details v JOIN transactions t ON t.id=v.transaction_id
 WHERE v.tax_year<>extract(year FROM t.date) OR t.type<>'expense'
 OR (v.claim_method='actual' AND v.calculated_deduction IS DISTINCT FROM
     round(coalesce(nullif(t.converted_amount,0),t.amount)*v.business_use_pct/100,2));
SELECT business_id,id FROM invoices_v1 WHERE tax_rate NOT BETWEEN 0 AND 1
 OR tax_amount<>round(subtotal*tax_rate,2) OR jsonb_array_length(line_items::jsonb)=0;
SELECT business_id,id FROM export_snapshots s WHERE status='snapshotted'
 AND NOT EXISTS (SELECT FROM export_snapshot_items i WHERE i.snapshot_id=s.id);
SELECT business_id,id FROM mileage WHERE miles IS NULL OR km IS NULL OR abs(miles*1.609344-km)>0.02;
```

Zero-item snapshots can be legitimate for empty periods. Compare the date range to the original export before marking any exception. Verify current provider subscription IDs independently for customers who previously reset a ledger.

## Validation

Use a disposable local PostgreSQL database. Run the commands below from In-Ex-Ledger-API with DATABASE_URL set to that database. The persisted test creates and removes synthetic records. Use separate staging accounts for actual provider and delivery checks.

```sh
INEX_TEST_DATABASE_URL="$DATABASE_URL" node --test tests/ledgerIntegrity.postgres.test.js
node --test frontend-v3/ledger-integrity.test.mjs
npm run build:frontend-v3
npm --prefix frontend-v3 run lint
npm run test:all
```
