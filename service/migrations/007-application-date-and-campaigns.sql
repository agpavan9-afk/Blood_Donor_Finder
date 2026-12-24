CREATE TABLE application_calendar (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  custom_date DATE CHECK (custom_date BETWEEN DATE '0001-01-01' AND DATE '9999-12-31')
);
INSERT INTO application_calendar (id) VALUES (true);

ALTER TABLE hospital_request ALTER COLUMN units_needed DROP NOT NULL,
  ADD COLUMN purpose TEXT,
  ADD COLUMN opened_on DATE,
  ADD COLUMN activity_on DATE,
  ADD COLUMN closed_on DATE,
  ADD COLUMN withdrawn_on DATE;

UPDATE hospital_request r SET
  purpose = CASE WHEN urgency IN ('urgent', 'emergency') OR EXISTS (
    SELECT 1 FROM bank_invitation i WHERE i.request_id = r.id
  ) THEN 'emergency' ELSE 'normal' END,
  opened_on = (created_at AT TIME ZONE 'Asia/Kolkata')::date,
  activity_on = GREATEST((created_at AT TIME ZONE 'Asia/Kolkata')::date,
    (withdrawn_at AT TIME ZONE 'Asia/Kolkata')::date,
    (SELECT max(c.contributed_on) FROM request_contribution c WHERE c.request_id = r.id),
    (SELECT max(GREATEST(n.targeted_at, n.responded_at) AT TIME ZONE 'Asia/Kolkata')::date
       FROM request_response n WHERE n.request_id = r.id),
    (SELECT max(GREATEST(i.invited_at, i.responded_at) AT TIME ZONE 'Asia/Kolkata')::date
       FROM bank_invitation i WHERE i.request_id = r.id)),
  withdrawn_on = (withdrawn_at AT TIME ZONE 'Asia/Kolkata')::date;

ALTER TABLE hospital_request
  ALTER COLUMN purpose SET NOT NULL,
  ALTER COLUMN opened_on SET NOT NULL,
  ALTER COLUMN activity_on SET NOT NULL,
  ADD CHECK (purpose IN ('emergency', 'normal', 'camp')),
  ADD CHECK (units_needed IS NOT NULL OR purpose = 'camp'),
  ADD CHECK (blood_group <> 'ALL' OR (purpose = 'camp' AND audience = 'general')),
  ADD CHECK (purpose <> 'camp' OR audience = 'general'),
  ADD CHECK (activity_on >= opened_on);

ALTER TABLE request_response ADD COLUMN targeted_on DATE, ADD COLUMN responded_on DATE;
UPDATE request_response SET targeted_on = (targeted_at AT TIME ZONE 'Asia/Kolkata')::date,
  responded_on = (responded_at AT TIME ZONE 'Asia/Kolkata')::date;

ALTER TABLE bank_invitation ADD COLUMN invited_on DATE, ADD COLUMN responded_on DATE;
UPDATE bank_invitation SET invited_on = (invited_at AT TIME ZONE 'Asia/Kolkata')::date,
  responded_on = (responded_at AT TIME ZONE 'Asia/Kolkata')::date;

CREATE INDEX bank_stock_transaction_group_date ON bank_stock_transaction (bank_id, blood_group, transaction_date DESC);
