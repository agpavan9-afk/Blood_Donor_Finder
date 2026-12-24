ALTER TABLE donor
  ADD COLUMN birth_date DATE,
  ADD COLUMN gender TEXT CHECK (gender IN ('male', 'female')),
  ADD COLUMN address TEXT NOT NULL DEFAULT '',
  ADD COLUMN mobile TEXT NOT NULL DEFAULT '',
  ADD COLUMN email TEXT NOT NULL DEFAULT '',
  ADD COLUMN verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN medical_restriction TEXT,
  ADD COLUMN deactivated_at TIMESTAMPTZ,
  ADD COLUMN profile_revision BIGINT NOT NULL DEFAULT 0;

UPDATE donor d SET verified = COALESCE(
  (SELECT a.verified FROM account a WHERE a.donor_ref = d.ref), d.blood_group_verified = 1);

ALTER TABLE account
  ADD COLUMN disabled_at TIMESTAMPTZ,
  ADD COLUMN institution_name TEXT,
  ADD COLUMN institution_address TEXT NOT NULL DEFAULT '',
  ADD COLUMN institution_mobile TEXT NOT NULL DEFAULT '',
  ADD COLUMN institution_email TEXT NOT NULL DEFAULT '';

CREATE TABLE donor_donation (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  donor_ref TEXT NOT NULL REFERENCES donor(ref),
  donation_date DATE NOT NULL,
  recorded_by INTEGER REFERENCES account(id),
  recorder_name TEXT NOT NULL,
  recorder_role TEXT NOT NULL,
  institution TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  corrected_at TIMESTAMPTZ,
  corrected_by TEXT,
  UNIQUE (donor_ref, donation_date)
);

INSERT INTO donor_donation (donor_ref, donation_date, recorder_name, recorder_role)
SELECT ref, last_donation, 'Legacy record', 'legacy' FROM donor WHERE last_donation IS NOT NULL
ON CONFLICT (donor_ref, donation_date) DO NOTHING;

CREATE TABLE donor_profile_proposal (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  donor_ref TEXT NOT NULL REFERENCES donor(ref),
  proposed_by INTEGER NOT NULL REFERENCES account(id),
  proposer_name TEXT NOT NULL,
  institution TEXT NOT NULL,
  base_revision BIGINT NOT NULL,
  old_values JSONB NOT NULL,
  new_values JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at TIMESTAMPTZ
);

CREATE INDEX donor_profile_proposal_pending ON donor_profile_proposal (donor_ref, id DESC) WHERE status = 'pending';

CREATE FUNCTION bump_donor_profile_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.profile_revision := OLD.profile_revision + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER donor_profile_changed BEFORE UPDATE OF name, city, blood_group, birth_date, gender, address, mobile, email
ON donor FOR EACH ROW WHEN (
  (OLD.name, OLD.city, OLD.blood_group, OLD.birth_date, OLD.gender, OLD.address, OLD.mobile, OLD.email)
  IS DISTINCT FROM
  (NEW.name, NEW.city, NEW.blood_group, NEW.birth_date, NEW.gender, NEW.address, NEW.mobile, NEW.email)
)
EXECUTE FUNCTION bump_donor_profile_revision();
