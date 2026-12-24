ALTER TABLE donor ALTER COLUMN latitude DROP NOT NULL, ALTER COLUMN longitude DROP NOT NULL;

CREATE SEQUENCE donor_registration_ref START WITH 1000 MAXVALUE 999999999999999;
SELECT setval('donor_registration_ref',
              GREATEST(999, COALESCE(MAX(substring(ref FROM 2)::bigint), 0)) + 1,
              false)
  FROM donor WHERE ref ~ '^D[0-9]{3,15}$';

CREATE TABLE account (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL CHECK (password_hash ~ '^[0-9a-f]{32}:[0-9a-f]{64}$'),
  role TEXT NOT NULL CHECK (role IN ('donor', 'hospital', 'blood-bank', 'admin')),
  donor_ref TEXT UNIQUE REFERENCES donor(ref),
  hospital_id INTEGER,
  verified BOOLEAN NOT NULL DEFAULT false,
  is_demo BOOLEAN NOT NULL DEFAULT false,
  CHECK ((role = 'donor') = (donor_ref IS NOT NULL)),
  CHECK ((role = 'hospital') = (hospital_id IS NOT NULL)),
  CHECK (hospital_id IN (1, 2, 3))
);

CREATE UNIQUE INDEX account_username_key ON account (lower(username COLLATE "C"));

CREATE TABLE account_session (
  token_hash BYTEA PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX account_session_account ON account_session (account_id);
CREATE INDEX account_session_expiry ON account_session (expires_at);

CREATE FUNCTION revoke_account_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM account_session WHERE account_id = NEW.id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER account_credentials_changed
AFTER UPDATE OF password_hash, role, donor_ref, hospital_id, is_demo ON account
FOR EACH ROW WHEN ((OLD.password_hash, OLD.role, OLD.donor_ref, OLD.hospital_id, OLD.is_demo)
               IS DISTINCT FROM
                   (NEW.password_hash, NEW.role, NEW.donor_ref, NEW.hospital_id, NEW.is_demo))
EXECUTE FUNCTION revoke_account_sessions();
