ALTER TABLE account
  ADD COLUMN institution_latitude DOUBLE PRECISION,
  ADD COLUMN institution_longitude DOUBLE PRECISION,
  ADD CONSTRAINT account_institution_coordinates CHECK (
    (institution_latitude IS NULL AND institution_longitude IS NULL) OR
    (institution_latitude IS NOT NULL AND institution_longitude IS NOT NULL
     AND institution_latitude BETWEEN -90 AND 90 AND institution_longitude BETWEEN -180 AND 180)
  );

ALTER TABLE request_contribution
  ADD COLUMN actual_blood_group TEXT CHECK (actual_blood_group IN ('O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+')),
  ADD COLUMN source_name TEXT,
  ADD COLUMN submission_key TEXT;

CREATE UNIQUE INDEX request_contribution_bank_submission
  ON request_contribution (request_id, source_account_id, submission_key)
  WHERE source_kind = 'blood-bank' AND submission_key IS NOT NULL;

CREATE TABLE bank_stock (
  bank_id INTEGER NOT NULL REFERENCES account(id),
  blood_group TEXT NOT NULL CHECK (blood_group IN ('O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+')),
  available_units INTEGER NOT NULL DEFAULT 0 CHECK (available_units >= 0),
  PRIMARY KEY (bank_id, blood_group)
);

CREATE TABLE bank_stock_transaction (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bank_id INTEGER NOT NULL,
  blood_group TEXT NOT NULL,
  actor_id INTEGER NOT NULL REFERENCES account(id),
  actor_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('manual', 'donor-credit', 'request-transfer')),
  quantity_change INTEGER NOT NULL CHECK (quantity_change <> 0),
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  reason TEXT NOT NULL,
  transaction_date DATE NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  request_id INTEGER REFERENCES hospital_request(id),
  donation_id INTEGER UNIQUE REFERENCES donor_donation(id),
  contribution_id INTEGER UNIQUE REFERENCES request_contribution(id),
  FOREIGN KEY (bank_id, blood_group) REFERENCES bank_stock(bank_id, blood_group),
  CHECK (
    (kind = 'manual' AND request_id IS NULL AND donation_id IS NULL AND contribution_id IS NULL)
    OR (kind = 'donor-credit' AND quantity_change = 1 AND request_id IS NOT NULL AND donation_id IS NOT NULL AND contribution_id IS NOT NULL)
    OR (kind = 'request-transfer' AND quantity_change < 0 AND request_id IS NOT NULL AND donation_id IS NULL AND contribution_id IS NOT NULL)
  )
);

CREATE INDEX bank_stock_transaction_history ON bank_stock_transaction (bank_id, transaction_date DESC, id DESC);

CREATE TABLE bank_invitation (
  request_id INTEGER NOT NULL REFERENCES hospital_request(id),
  bank_id INTEGER NOT NULL REFERENCES account(id),
  invited_by INTEGER NOT NULL REFERENCES account(id),
  requested_units INTEGER NOT NULL CHECK (requested_units BETWEEN 1 AND 100),
  contributed_units INTEGER NOT NULL DEFAULT 0 CHECK (contributed_units BETWEEN 0 AND requested_units),
  invited_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  responded_at TIMESTAMPTZ,
  rejected_at TIMESTAMPTZ,
  seen_revision BIGINT,
  PRIMARY KEY (request_id, bank_id)
);

CREATE INDEX bank_invitation_recipient ON bank_invitation (bank_id, request_id DESC);
