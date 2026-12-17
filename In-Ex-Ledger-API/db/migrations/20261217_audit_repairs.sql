-- Existing inconsistencies are retained for reconciliation. New references
-- must agree on both the owner and the direction of the money.
CREATE UNIQUE INDEX categories_business_kind_key ON categories (business_id, id, kind);
ALTER TABLE transactions ADD CONSTRAINT transaction_category_kind
  FOREIGN KEY (business_id, category_id, type) REFERENCES categories(business_id,id,kind) NOT VALID;
ALTER TABLE recurring_transactions ADD CONSTRAINT recurring_category_kind
  FOREIGN KEY (business_id, category_id, type) REFERENCES categories(business_id,id,kind) NOT VALID;
ALTER TABLE invoices_v1 ALTER COLUMN tax_rate TYPE numeric(8,5);
ALTER TABLE invoices_v1 ADD CONSTRAINT invoice_rate_range CHECK (tax_rate BETWEEN 0 AND 1) NOT VALID;

-- Quarantine templates predating the cutover until the owner confirms
-- the next date by editing the template. Never auto-post a legacy backlog.
ALTER TABLE recurring_transactions ADD COLUMN schedule_confirmed boolean NOT NULL DEFAULT false;
ALTER TABLE recurring_transactions ALTER COLUMN schedule_confirmed SET DEFAULT true;
ALTER TABLE recurring_transactions ADD COLUMN currency text CHECK (currency IN ('CAD','USD'));

CREATE TABLE ledger_amount_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses ON DELETE CASCADE,
  transaction_id uuid NOT NULL REFERENCES transactions ON DELETE CASCADE,
  changed_by uuid REFERENCES users ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  previous_amount numeric NOT NULL, new_amount numeric NOT NULL,
  previous_converted numeric, new_converted numeric
);
CREATE INDEX ledger_amount_history ON ledger_amount_changes(transaction_id,changed_at);

CREATE FUNCTION maintain_claim_and_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.amount IS DISTINCT FROM OLD.amount OR NEW.converted_amount IS DISTINCT FROM OLD.converted_amount THEN
    INSERT INTO ledger_amount_changes(business_id,transaction_id,changed_by,previous_amount,new_amount,previous_converted,new_converted)
      VALUES (NEW.business_id,NEW.id,NEW.adjusted_by_id,OLD.amount,NEW.amount,OLD.converted_amount,NEW.converted_amount);
  END IF;
  IF EXISTS (SELECT FROM vehicle_expense_details WHERE transaction_id=NEW.id
             AND (NEW.type <> 'expense' OR tax_year <> extract(year FROM NEW.date))) THEN
    RAISE EXCEPTION 'Resolve the vehicle claim before changing type or year' USING ERRCODE='23514';
  END IF;
  UPDATE vehicle_expense_details SET calculated_deduction =
    round(coalesce(nullif(NEW.converted_amount,0),NEW.amount)*business_use_pct/100,2), updated_at=now()
    WHERE transaction_id=NEW.id AND claim_method='actual' AND business_use_pct IS NOT NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER maintain_claim_and_history AFTER UPDATE OF amount,converted_amount,type,date ON transactions
  FOR EACH ROW EXECUTE FUNCTION maintain_claim_and_history();

-- Serialize publication against source changes without keeping a database
-- transaction open while rendering the document.
CREATE TABLE ledger_revisions (
  business_id uuid PRIMARY KEY REFERENCES businesses ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 0,
  notice_pending boolean NOT NULL DEFAULT false
);
CREATE TABLE pending_file_cleanup (
  path text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER imported_ledger_change ON transactions;
CREATE OR REPLACE FUNCTION invalidate_ledger_exports() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner_id uuid;
  before_date date;
  after_date date;
BEGIN
  IF TG_TABLE_NAME='businesses' THEN
    owner_id := NEW.id;
  ELSE
    owner_id := coalesce(NEW.business_id,OLD.business_id);
  END IF;
  IF NOT EXISTS (SELECT FROM businesses WHERE id=owner_id) THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME='transactions' THEN
    before_date := OLD.date;
    after_date := NEW.date;
  END IF;
  INSERT INTO ledger_revisions(business_id,revision) VALUES(owner_id,1)
    ON CONFLICT(business_id) DO UPDATE SET revision=ledger_revisions.revision+1;
  UPDATE export_snapshots SET status='invalidated', invalidated_at=now(),
    invalidation_reason='Ledger data changed after export.'
    WHERE business_id=owner_id AND status <> 'invalidated'
      AND (TG_TABLE_NAME <> 'transactions' OR before_date BETWEEN start_date AND end_date
           OR after_date BETWEEN start_date AND end_date);
  IF FOUND THEN
    UPDATE ledger_revisions SET notice_pending=true WHERE business_id=owner_id;
  END IF;
  RETURN NULL;
END $$;
DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['transactions','accounts','categories','receipts','support_artifacts',
      'transaction_review_states','vehicle_expense_details','capital_assets','vehicle_costs','mileage','home_office_worksheets']
  LOOP
    EXECUTE format('CREATE TRIGGER ledger_changed AFTER INSERT OR UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION invalidate_ledger_exports()',relation_name);
  END LOOP;
END $$;
CREATE TRIGGER ledger_profile_changed AFTER UPDATE ON businesses FOR EACH ROW EXECUTE FUNCTION invalidate_ledger_exports();
