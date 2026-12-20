ALTER TABLE bank_stock_transaction
  DROP CONSTRAINT bank_stock_transaction_kind_check,
  DROP CONSTRAINT bank_stock_transaction_check,
  ADD COLUMN removed_request_id INTEGER,
  ADD COLUMN removed_donation_id INTEGER,
  ADD COLUMN removed_contribution_id INTEGER,
  ADD COLUMN reverses_transaction_id BIGINT UNIQUE REFERENCES bank_stock_transaction(id),
  ADD CHECK (kind IN ('manual', 'donor-credit', 'request-transfer', 'donor-credit-reversal')),
  ADD CHECK (
    (request_id IS NULL OR removed_request_id IS NULL)
    AND (donation_id IS NULL OR removed_donation_id IS NULL)
    AND (contribution_id IS NULL OR removed_contribution_id IS NULL)
  ),
  ADD CHECK (
    (kind = 'manual' AND reverses_transaction_id IS NULL
       AND COALESCE(request_id, removed_request_id, donation_id, removed_donation_id, contribution_id, removed_contribution_id) IS NULL)
    OR (kind = 'donor-credit' AND quantity_change = 1 AND reverses_transaction_id IS NULL
       AND COALESCE(request_id, removed_request_id) IS NOT NULL
       AND COALESCE(donation_id, removed_donation_id) IS NOT NULL
       AND COALESCE(contribution_id, removed_contribution_id) IS NOT NULL)
    OR (kind = 'request-transfer' AND quantity_change < 0 AND reverses_transaction_id IS NULL
       AND COALESCE(request_id, removed_request_id) IS NOT NULL AND donation_id IS NULL AND removed_donation_id IS NULL
       AND COALESCE(contribution_id, removed_contribution_id) IS NOT NULL)
    OR (kind = 'donor-credit-reversal' AND quantity_change = -1 AND reverses_transaction_id IS NOT NULL
       AND COALESCE(request_id, removed_request_id, donation_id, removed_donation_id, contribution_id, removed_contribution_id) IS NULL)
  );

CREATE INDEX bank_stock_transaction_request ON bank_stock_transaction (request_id) WHERE request_id IS NOT NULL;

DROP TRIGGER donor_profile_changed ON donor;
CREATE TRIGGER donor_profile_changed BEFORE UPDATE OF name, city, blood_group, birth_date, gender, address, mobile, email, latitude, longitude
ON donor FOR EACH ROW WHEN (
  (OLD.name, OLD.city, OLD.blood_group, OLD.birth_date, OLD.gender, OLD.address, OLD.mobile, OLD.email, OLD.latitude, OLD.longitude)
  IS DISTINCT FROM
  (NEW.name, NEW.city, NEW.blood_group, NEW.birth_date, NEW.gender, NEW.address, NEW.mobile, NEW.email, NEW.latitude, NEW.longitude)
)
EXECUTE FUNCTION bump_donor_profile_revision();
