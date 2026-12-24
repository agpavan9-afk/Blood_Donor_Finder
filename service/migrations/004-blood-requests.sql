ALTER TABLE hospital_request
  ALTER COLUMN latitude DROP NOT NULL,
  ALTER COLUMN longitude DROP NOT NULL,
  ADD COLUMN requester_id INTEGER REFERENCES account(id),
  ADD COLUMN requester_name TEXT,
  ADD COLUMN legacy_hospital_id INTEGER,
  ADD COLUMN audience TEXT NOT NULL DEFAULT 'general' CHECK (audience IN ('general', 'targeted')),
  ADD COLUMN urgency TEXT NOT NULL DEFAULT 'routine' CHECK (urgency IN ('routine', 'urgent', 'emergency')),
  ADD COLUMN fulfilled_units INTEGER NOT NULL DEFAULT 0 CHECK (fulfilled_units >= 0 AND fulfilled_units <= units_needed),
  ADD COLUMN withdrawn_at TIMESTAMPTZ,
  ADD COLUMN request_revision BIGINT NOT NULL DEFAULT 0;

UPDATE hospital_request SET legacy_hospital_id = CASE hospital_name
  WHEN 'Bengaluru Pilot Hospital – Central' THEN 1
  WHEN 'Bengaluru Pilot Hospital – South' THEN 2
  WHEN 'Bengaluru Pilot Hospital – East' THEN 3
END WHERE requester_id IS NULL;

CREATE INDEX hospital_request_requester ON hospital_request (requester_id, id DESC);
CREATE INDEX hospital_request_legacy_owner ON hospital_request (legacy_hospital_id, id DESC) WHERE requester_id IS NULL;

CREATE TABLE request_response (
  request_id INTEGER NOT NULL REFERENCES hospital_request(id),
  donor_ref TEXT NOT NULL REFERENCES donor(ref),
  targeted_at TIMESTAMPTZ,
  decision TEXT CHECK (decision IN ('accepted', 'rejected', 'ignored')),
  responded_at TIMESTAMPTZ,
  seen_revision BIGINT,
  PRIMARY KEY (request_id, donor_ref),
  CHECK ((decision IS NULL) = (responded_at IS NULL))
);

CREATE INDEX request_response_donor ON request_response (donor_ref, request_id);

ALTER TABLE donor_donation ADD CONSTRAINT donor_donation_request_identity UNIQUE (id, donor_ref, donation_date);

CREATE TABLE request_contribution (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES hospital_request(id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('donor', 'blood-bank')),
  source_account_id INTEGER NOT NULL REFERENCES account(id),
  donor_ref TEXT REFERENCES donor(ref),
  donation_id INTEGER UNIQUE,
  contributed_on DATE NOT NULL,
  units INTEGER NOT NULL CHECK (units > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (donation_id, donor_ref, contributed_on) REFERENCES donor_donation(id, donor_ref, donation_date),
  CHECK ((source_kind = 'donor' AND donor_ref IS NOT NULL AND donation_id IS NOT NULL AND units = 1)
      OR (source_kind = 'blood-bank' AND donor_ref IS NULL AND donation_id IS NULL)),
  UNIQUE (request_id, donor_ref)
);

CREATE INDEX request_contribution_request ON request_contribution (request_id, id);
