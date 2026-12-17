CREATE TABLE billing_notices (
  event_id text NOT NULL,
  kind text NOT NULL,
  business_id uuid NOT NULL REFERENCES businesses ON DELETE CASCADE,
  payload jsonb NOT NULL,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id,kind)
);
