ALTER TABLE account DROP CONSTRAINT account_check1, DROP CONSTRAINT account_hospital_id_check;
ALTER TABLE account ADD CHECK (hospital_id IS NULL OR role = 'hospital');
ALTER TABLE account
  ADD COLUMN demo_key TEXT UNIQUE CHECK (demo_key IS NULL OR is_demo),
  ADD COLUMN demo_archived_at TIMESTAMPTZ,
  ADD COLUMN institution_website TEXT NOT NULL DEFAULT '',
  ADD COLUMN location_precision TEXT CHECK (location_precision IN ('published', 'approximate', 'user-pin'));
ALTER TABLE donor ADD COLUMN location_precision TEXT CHECK (location_precision IN ('approximate', 'user-pin'));

-- Match seed identities and relationships. Keep every historical foreign key intact.
UPDATE account SET demo_archived_at = CURRENT_TIMESTAMP, disabled_at = COALESCE(disabled_at, CURRENT_TIMESTAMP)
 WHERE is_demo AND demo_key IS NULL AND (
   (role = 'donor' AND donor_ref IN ('D001', 'D002')) OR
   (role = 'hospital' AND hospital_id IN (1, 2, 3)) OR
   -- Through migration 005 the only seeded is_demo Blood Bank was bloodbank.demo.
   role = 'blood-bank'
 );
DELETE FROM account_session WHERE account_id IN (SELECT id FROM account WHERE demo_archived_at IS NOT NULL);

WITH legacy(ref, name) AS (VALUES
  ('D001','Aisha Khan'), ('D002','Rohan Patel'), ('D003','Meera Singh'), ('D004','Kavita Rao'),
  ('D005','Sanjay Kumar'), ('D006','Lina Liu'), ('D007','Arun Das'), ('D008','Priya Nair'),
  ('D009','Vikram Shah'), ('D010','Neha Joshi'), ('D011','Rita Patel'), ('D012','Siddharth Verma'),
  ('D013','Anita Ghosh'), ('D014','Manoj Kulkarni'), ('D015','Fatima Begum'), ('D016','Rahul Singh'),
  ('D017','Shweta Desai'), ('D018','Kiran Rao'), ('D019','Anil Mehta'), ('D020','Jyoti Sharma')
)
UPDATE donor d SET deactivated_at = COALESCE(d.deactivated_at, CURRENT_TIMESTAMP), profile_active = 0, available = 0
 FROM legacy l WHERE d.ref = l.ref AND (
   EXISTS (SELECT 1 FROM account a WHERE a.donor_ref = d.ref AND a.demo_archived_at IS NOT NULL) OR
   (d.name = l.name AND NOT EXISTS (SELECT 1 FROM account a WHERE a.donor_ref = d.ref))
 );

CREATE TABLE contribution_annotation (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contribution_id INTEGER NOT NULL REFERENCES request_contribution(id),
  actor_id INTEGER NOT NULL REFERENCES account(id),
  actor_name TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (octet_length(reason) BETWEEN 1 AND 240),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX contribution_annotation_history ON contribution_annotation (contribution_id, id);
