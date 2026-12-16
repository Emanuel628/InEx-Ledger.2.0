-- Historical payment dates are unknown. Do not substitute issue or edit dates.
ALTER TABLE invoices_v1 ADD COLUMN IF NOT EXISTS paid_at timestamptz;
CREATE OR REPLACE FUNCTION record_invoice_payment_date() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'paid' THEN
    NEW.paid_at := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'paid' THEN
    NEW.paid_at := now();
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS invoice_payment_date ON invoices_v1;
CREATE TRIGGER invoice_payment_date BEFORE INSERT OR UPDATE OF status ON invoices_v1
FOR EACH ROW EXECUTE FUNCTION record_invoice_payment_date();

-- Protect both dates of bank corrections, including soft removals. A rejected
-- sync row goes through the normal failure path, keeping the previous cursor.
CREATE OR REPLACE FUNCTION enforce_bank_period() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE cutoff date;
BEGIN
  SELECT locked_through_date INTO cutoff FROM businesses
    WHERE id = NEW.business_id FOR SHARE;
  IF NEW.date <= cutoff OR (TG_OP = 'UPDATE' AND OLD.date <= cutoff) THEN
    RAISE EXCEPTION 'Bank transaction falls in a locked accounting period'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS bank_period ON transactions;
CREATE TRIGGER bank_period BEFORE INSERT OR UPDATE OF date, amount, type, deleted_at, posted_date
ON transactions FOR EACH ROW WHEN (NEW.import_source = 'plaid')
EXECUTE FUNCTION enforce_bank_period();

-- Include batch writes, reversals and scheduled entries in the same commit.
CREATE OR REPLACE FUNCTION invalidate_ledger_exports() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE export_snapshots SET status = 'invalidated', invalidated_at = now(),
    invalidation_reason = 'Transactions changed after export.'
    WHERE business_id = NEW.business_id AND status <> 'invalidated';
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS imported_ledger_change ON transactions;
CREATE TRIGGER imported_ledger_change AFTER INSERT OR UPDATE ON transactions
FOR EACH ROW WHEN (NEW.import_source IN ('csv','plaid') OR NEW.recurring_transaction_id IS NOT NULL)
EXECUTE FUNCTION invalidate_ledger_exports();

-- Existing webhook rows are completed deliveries. Only new reservations have a lease.
ALTER TABLE stripe_webhook_events ADD COLUMN IF NOT EXISTS lease_id uuid,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz;
