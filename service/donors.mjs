import { isVerifier, runAuth } from "./auth-engine.mjs";
import { inTransaction } from "./database.mjs";
import { applicationDate } from "./application-date.mjs";

const contacts = ["address", "mobile", "email"];
export const profileKeys = ["name", "city", "blood_group", "gender", "birth_date", ...contacts];
const projection = `d.ref, d.name, d.city, d.blood_group, d.gender, to_char(d.birth_date, 'YYYY-MM-DD') AS birth_date,
  d.address, d.mobile, d.email, d.latitude, d.longitude, d.location_precision,
  d.available, d.verified, d.medical_restriction, d.deactivated_at, d.profile_revision`;
const messages = {
  incomplete: "A valid birth date and supported gender are needed to evaluate the donation interval.",
  interval: "This date violates the minimum donation interval.",
  "history-conflict": "The existing history conflicts with these profile details or dates.",
  "invalid-date": "Enter a valid donation date on or after the donor's birth date.",
  "future-date": "A donation date cannot be in the future.",
  "duplicate-date": "A donation already exists on this date.",
  chronology: "A new donation must be later than the most recent donation.",
  stale: "This proposal is no longer current. Request a new proposal or reject it.",
  profile: "Enter a valid name and city.",
  "blood-group": "Select a valid blood group.",
  address: "Enter an address of up to 240 bytes.",
  mobile: "Use 7–15 digits, optionally starting with +.",
  email: "Enter a valid email address.",
  username: "Use 3–32 letters, digits, dots, underscores or hyphens. Start with a letter or digit.",
  password: "Use a password of 12–128 UTF-8 bytes.",
  "current-password": "The current password is incorrect.",
  restriction: "Enter a restriction reason of up to 240 bytes, or clear it to remove the restriction.",
  institution: "Enter an institution name of up to 100 bytes.",
  decision: "Choose to accept or reject the proposal.",
  flag: "Use 0 or 1.",
  invalid: "Invalid input."
};

export class DonorError extends Error {
  constructor(status, code, message = messages[code] || messages.invalid) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function ensure(result) {
  if (result === "ok") return;
  const status = ["stale", "duplicate-date", "history-conflict"].includes(result) ? 409
    : result === "current-password" ? 403 : 400;
  throw new DonorError(status, result);
}

export function text(value) {
  if (typeof value !== "string") throw new DonorError(400, "invalid");
  return value.trim();
}

export function values(body, keys, initial = {}) {
  if (Object.keys(body ?? {}).some((key) => !keys.includes(key))) throw new DonorError(400, "invalid-fields", "This operation contains unsupported fields.");
  return Object.fromEntries(keys.map((key) => [key, Object.hasOwn(body ?? {}, key) ? text(body[key]) : initial[key] ?? ""]));
}

function profile(row) {
  return Object.fromEntries(profileKeys.map((key) => [key, row[key] ?? ""]));
}

export async function validateContacts(data) {
  ensure(await runAuth("donor-contact", contacts.map((key) => data[key])));
}

export async function validateCoordinates(latitude, longitude) {
  if (await runAuth("bank-location", [latitude, longitude]) !== "ok") {
    throw new DonorError(400, "coordinates", "Enter both valid coordinates, or clear both.");
  }
}

export function coordinateFields(latitude, longitude) {
  const coordinate = (value) => value == null ? "" : typeof value === "number" && Number.isFinite(value) ? String(value) : text(value);
  return { latitude: coordinate(latitude), longitude: coordinate(longitude) };
}

export async function validateLocation(address, latitude, longitude) {
  await validateCoordinates(latitude, longitude);
  if (latitude && await runAuth("admin-note", [address]) !== "ok") {
    throw new DonorError(400, "address", "Enter an address for the map pin.");
  }
}

export async function validateIdentity(data, client, optional = true) {
  const { date: today } = await applicationDate(client, true);
  ensure(await runAuth("donor-identity", [
    data.name, data.city, data.blood_group, data.gender, data.birth_date, today, optional ? "optional" : "required"
  ]));
}

export async function validateHistory(client, donor, date, mode, excluded = null, previous = null, effectiveDay = null) {
  const { rows } = await client.query(`
    SELECT to_char(donation_date, 'YYYY-MM-DD') AS date
    FROM donor_donation WHERE donor_ref = $1 AND ($2::integer IS NULL OR id <> $2) ORDER BY donation_date
  `, [donor.ref, excluded]);
  const today = effectiveDay ?? (await applicationDate(client, true)).date;
  const fields = [today, donor.gender, donor.birth_date, date, mode];
  if (previous) fields.push(previous.gender, previous.birth_date);
  ensure(await runAuth("donor-history", [...fields, ...rows.map((row) => row.date)]));
}

export async function lockDonor(client, ref, includeInactive = false) {
  const { rows: [row] } = await client.query(`SELECT ${projection} FROM donor d WHERE ref = $1 AND ($2 OR deactivated_at IS NULL) FOR UPDATE`, [ref, includeInactive]);
  if (!row) throw new DonorError(404, "not-found", "Donor not found.");
  return row;
}

export async function createDonor(client, username, password, data, demoKey = null) {
  if (typeof password !== "string") throw new DonorError(400, "password");
  const verifier = await runAuth("register", [text(username), password, data.name, data.blood_group, data.city]);
  if (verifier === "reserved") throw new DonorError(409, "reserved", "This username is unavailable.");
  if (!isVerifier(verifier)) ensure(verifier);
  await validateContacts(data);
  await validateIdentity(data, client, false);
  const { rows: [{ ref }] } = await client.query(`
    INSERT INTO donor (ref, name, city, blood_group, gender, birth_date, address, mobile, email,
                       consent_current, blood_group_verified, profile_active)
    VALUES ('D' || nextval('donor_registration_ref'), $1, $2, $3, $4, $5::date, $6, $7, $8, 0, 0, 0)
    RETURNING ref
  `, profileKeys.map((key) => data[key]));
  const { rows: [account] } = await client.query(`
    INSERT INTO account (username, password_hash, role, donor_ref, is_demo, demo_key)
    VALUES ($1, $2, 'donor', $3, $4::text IS NOT NULL, $4) RETURNING id, username, role, donor_ref
  `, [username, verifier, ref, demoKey]);
  return account;
}

export async function updateDonorProfile(client, row, data) {
  await validateHistory(client, { ...data, ref: row.ref }, "", "profile", null, row);
  const hasPin = Object.hasOwn(data, "latitude");
  if (hasPin) await validateLocation(data.address, data.latitude, data.longitude);
  await client.query(`
    UPDATE donor SET name = $1, city = $2, blood_group = $3, gender = NULLIF($4, ''),
      birth_date = NULLIF($5, '')::date, address = $6, mobile = $7, email = $8,
      latitude = CASE WHEN $10 THEN $11::double precision WHEN (address, city) = ($6, $2) THEN latitude END,
      longitude = CASE WHEN $10 THEN $12::double precision WHEN (address, city) = ($6, $2) THEN longitude END,
      location_precision = CASE
        WHEN $10 AND (address, latitude, longitude) IS DISTINCT FROM ($6, $11::double precision, $12::double precision)
          THEN CASE WHEN $11::double precision IS NOT NULL THEN 'user-pin' END
        WHEN $10 OR (address, city) = ($6, $2) THEN location_precision END WHERE ref = $9
  `, [...profileKeys.map((key) => data[key]), row.ref, hasPin, data.latitude || null, data.longitude || null]);
}

export async function recordDonation(client, donor, date, actor, institution, effectiveDay = null) {
  await validateHistory(client, donor, date, "append", null, null, effectiveDay);
  const { rows: [{ id }] } = await client.query(`
    INSERT INTO donor_donation (donor_ref, donation_date, recorded_by, recorder_name, recorder_role, institution)
    VALUES ($1, $2::date, $3, $4, $5, $6) RETURNING id
  `, [donor.ref, date, actor.id, actor.username, actor.role, institution]);
  return id;
}

export async function summaries(client, query = "", ref = null, day = null, includeInactive = false) {
  const today = day ?? (await applicationDate(client)).date;
  const { rows } = await client.query(`
    SELECT ${projection},
           (SELECT CASE
              WHEN MAX(donation_date) IS NULL THEN NULL
              WHEN MIN(donation_date) < DATE '0001-01-01' OR MAX(donation_date) > DATE '9999-12-31' THEN 'invalid'
              ELSE to_char(MAX(donation_date), 'YYYY-MM-DD') END
            FROM donor_donation WHERE donor_ref = d.ref) AS last_donation
    FROM donor d WHERE ($2 OR d.deactivated_at IS NULL) AND ($1::text IS NULL OR d.ref = $1) ORDER BY d.ref
  `, [ref, includeInactive]);
  if (!rows.length) return [];
  const computed = await runAuth("donor-summary", [query, ...rows.flatMap((row) => [
    today, row.gender, row.birth_date, row.last_donation, row.medical_restriction, row.ref, row.name, row.city,
    row.deactivated_at ? 0 : row.available
  ])], { raw: true });
  if (computed === "invalid") throw new DonorError(400, "invalid");
  const results = computed.split(/\r?\n/);
  if (results.length !== rows.length) throw new Error("C donor summary returned an incomplete result");
  return rows.flatMap(({ profile_revision, ...row }, index) => {
    const [match, age, eligibility, wait, next, reason, restriction, available] = results[index].split("\t");
    return match === "1" ? [{
      ...row, availability_preference: row.available, available: Number(available), application_date: today,
      age: age ? Number(age) : null, eligibility, waiting_days: Number(wait), next_eligible_date: next || null,
      reasons: [reason, restriction].filter(Boolean)
    }] : [];
  });
}

async function audit(client, event, request, details) {
  await client.query("INSERT INTO audit_event (event_type, details) VALUES ($1, $2)", [
    event, JSON.stringify({ actorId: request.user.id, actor: request.user.username, ...details })
  ]);
}

export function installDonors(app, { database, allowed, requirePermission, asyncRoute, hospitals }) {
  const route = (handler) => asyncRoute(async (request, response) => {
    try { await handler(request, response); }
    catch (error) {
      if (error instanceof DonorError) return response.status(error.status).json({ error: error.message, code: error.code });
      if (error.code === "23505" && error.constraint === "account_username_key") {
        return response.status(409).json({ error: "This username is unavailable." });
      }
      throw error;
    }
  });
  const scope = (request) => [request.user.donor_ref, request.params.ref];
  const maintain = requirePermission("maintenance");
  const view = requirePermission("donor-record", scope);
  const self = requirePermission("donor-self", scope);
  const institutionSelf = requirePermission("institution-self");
  const root = "/api/donor-management";
  const donor = root + "/:ref";

  async function institution(client, user) {
    const { rows: [account] } = await client.query(`
      SELECT username, institution_name, institution_address AS address, institution_mobile AS mobile,
             institution_email AS email FROM account WHERE id = $1
    `, [user.id]);
    return {
      ...account,
      institution_name: account.institution_name || hospitals.find((item) => item.id === user.hospital_id)?.name || account.username
    };
  }

  app.get(root, maintain, route(async (request, response) => {
    const query = request.query.q === undefined ? "" : text(request.query.q);
    response.json(await summaries(database, query));
  }));

  app.get(donor, view, route(async (request, response) => {
    const includeInactive = await allowed(request.user, "admin");
    const result = await inTransaction(database, async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const [record] = await summaries(client, "", request.params.ref, null, includeInactive);
      if (!record) throw new DonorError(404, "not-found", "Donor not found.");
      const { rows: history } = await client.query(`
        SELECT id, to_char(donation_date, 'YYYY-MM-DD') AS date, recorder_name, recorder_role, institution,
               recorded_at, corrected_at, corrected_by
          FROM donor_donation WHERE donor_ref = $1 ORDER BY donation_date DESC
      `, [record.ref]);
      const { rows: proposals } = await client.query(`
        SELECT id, old_values, new_values, proposer_name, institution, proposed_at
          FROM donor_profile_proposal WHERE donor_ref = $1 AND status = 'pending' ORDER BY id DESC
      `, [record.ref]);
      return { ...record, history, donation_count: history.length, proposals };
    });
    response.json(result);
  }));

  app.post(root, maintain, route(async (request, response) => {
    const { username, password, ...body } = request.body ?? {};
    if (typeof password !== "string") throw new DonorError(400, "password");
    const data = values(body, profileKeys);
    const ref = await inTransaction(database, async (client) => {
      const { donor_ref: ref } = await createDonor(client, text(username), password, data);
      await audit(client, "donor_created", request, { ref });
      return ref;
    });
    response.status(201).json({ ref });
  }));

  app.delete(donor, maintain, route(async (request, response) => {
    await inTransaction(database, async (client) => {
      const { ref } = await lockDonor(client, request.params.ref);
      await client.query("UPDATE donor SET deactivated_at = CURRENT_TIMESTAMP, profile_active = 0 WHERE ref = $1", [ref]);
      const { rows: [account] } = await client.query("UPDATE account SET disabled_at = CURRENT_TIMESTAMP WHERE donor_ref = $1 RETURNING id", [ref]);
      if (account) await client.query("DELETE FROM account_session WHERE account_id = $1", [account.id]);
      await audit(client, "donor_deactivated", request, { ref });
    });
    response.json({ ok: true });
  }));

  app.patch(donor + "/contact", self, route(async (request, response) => {
    await inTransaction(database, async (client) => {
      const row = await lockDonor(client, request.params.ref);
      const data = values(request.body, contacts, row);
      await validateContacts(data);
      await client.query(`UPDATE donor SET
        latitude = CASE WHEN address = $1 THEN latitude END, longitude = CASE WHEN address = $1 THEN longitude END,
        location_precision = CASE WHEN address = $1 THEN location_precision END,
        address = $1, mobile = $2, email = $3 WHERE ref = $4`, [
        ...contacts.map((key) => data[key]), row.ref
      ]);
    });
    response.json({ ok: true });
  }));

  app.put(donor + "/verification", maintain, route(async (request, response) => {
    const verified = request.body?.verified;
    ensure(await runAuth("donor-flag", [verified === true ? "1" : verified === false ? "0" : ""]));
    await inTransaction(database, async (client) => {
      const { ref } = await lockDonor(client, request.params.ref);
      await client.query("UPDATE donor SET verified = $1 WHERE ref = $2", [verified, ref]);
      await client.query("UPDATE account SET verified = $1 WHERE donor_ref = $2", [verified, ref]);
      await audit(client, "donor_verification", request, { ref, verified });
    });
    response.json({ ok: true });
  }));

  app.put(donor + "/restriction", maintain, route(async (request, response) => {
    const reason = text(request.body?.reason);
    ensure(await runAuth("donor-restriction", [reason]));
    await inTransaction(database, async (client) => {
      const row = await lockDonor(client, request.params.ref);
      await client.query("UPDATE donor SET medical_restriction = NULLIF($1, '') WHERE ref = $2", [reason, row.ref]);
      await audit(client, "donor_restriction", request, { ref: row.ref, previous: row.medical_restriction, reason });
    });
    response.json({ ok: true });
  }));

  app.post(donor + "/donations", view, route(async (request, response) => {
    const id = await inTransaction(database, async (client) => {
      const { date: today } = await applicationDate(client, true);
      const date = request.body?.date === undefined ? today : text(request.body.date);
      const row = await lockDonor(client, request.params.ref);
      const recordedInstitution = request.user.donor_ref ? null : (await institution(client, request.user)).institution_name;
      const id = await recordDonation(client, row, date, request.user, recordedInstitution, today);
      await audit(client, "donation_recorded", request, { ref: row.ref, donationId: id });
      return id;
    });
    response.status(201).json({ id });
  }));

  app.patch(donor + "/donations/:id", maintain, route(async (request, response) => {
    const date = text(request.body?.date);
    const reason = text(request.body?.reason);
    ensure(await runAuth("donor-restriction", [reason]));
    await inTransaction(database, async (client) => {
      const { date: today } = await applicationDate(client, true);
      const row = await lockDonor(client, request.params.ref);
      const { rows: [entry] } = await client.query(`
        SELECT id, to_char(donation_date, 'YYYY-MM-DD') AS date,
               (EXISTS (SELECT 1 FROM request_contribution WHERE donation_id = donor_donation.id)
                OR EXISTS (SELECT 1 FROM bank_stock_transaction WHERE donation_id = donor_donation.id)) AS linked
          FROM donor_donation WHERE donor_ref = $1 AND id::text = $2
      `, [row.ref, request.params.id]);
      if (!entry) throw new DonorError(404, "not-found", "Donation not found.");
      if (await runAuth("request-donation-correction", [entry.linked ? "1" : "0", entry.date, date]) === "linked-donation") {
        throw new DonorError(409, "linked-donation", "This donation date is tied to a completed contribution or inventory credit.");
      }
      await validateHistory(client, row, date, "correct", entry.id, null, today);
      await client.query("UPDATE donor_donation SET donation_date = $1::date, corrected_at = CURRENT_TIMESTAMP, corrected_by = $2 WHERE id = $3", [
        date, request.user.username, entry.id
      ]);
      await audit(client, "donation_corrected", request, {
        ref: row.ref, donationId: entry.id, previousDate: entry.date, date, reason, institution: (await institution(client, request.user)).institution_name
      });
    });
    response.json({ ok: true });
  }));

  app.post(donor + "/proposals", maintain, route(async (request, response) => {
    const id = await inTransaction(database, async (client) => {
      await applicationDate(client, true);
      const row = await lockDonor(client, request.params.ref);
      const before = profile(row);
      const { latitude, longitude, ...profileInput } = request.body ?? {};
      const after = values(profileInput, profileKeys, before);
      if (latitude !== undefined || longitude !== undefined) {
        const pin = coordinateFields(latitude, longitude);
        await validateLocation(after.address, pin.latitude, pin.longitude);
        Object.assign(before, { latitude: row.latitude?.toString() ?? "", longitude: row.longitude?.toString() ?? "" });
        Object.assign(after, pin);
      }
      await validateIdentity(after, client);
      await validateContacts(after);
      await validateHistory(client, { ...after, ref: row.ref }, "", "profile", null, row);
      const { rows: [{ id }] } = await client.query(`
        INSERT INTO donor_profile_proposal (donor_ref, proposed_by, proposer_name, institution, base_revision, old_values, new_values)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id
      `, [row.ref, request.user.id, request.user.username, (await institution(client, request.user)).institution_name,
        row.profile_revision, before, after]);
      return id;
    });
    response.status(201).json({ id });
  }));

  app.patch(donor + "/proposals/:id", self, route(async (request, response) => {
    const decision = text(request.body?.decision);
    await inTransaction(database, async (client) => {
      await applicationDate(client, true);
      const row = await lockDonor(client, request.params.ref);
      const { rows: [proposal] } = await client.query(
        "SELECT id, status, base_revision, new_values FROM donor_profile_proposal WHERE donor_ref = $1 AND id::text = $2",
        [row.ref, request.params.id]
      );
      if (!proposal) throw new DonorError(404, "not-found", "Proposal not found.");
      ensure(await runAuth("donor-decision", [decision, proposal.status, proposal.base_revision, row.profile_revision]));
      if (decision === "accepted") {
        await updateDonorProfile(client, row, proposal.new_values);
      }
      await client.query("UPDATE donor_profile_proposal SET status = $1, decided_at = CURRENT_TIMESTAMP WHERE id = $2", [decision, proposal.id]);
      await audit(client, "donor_proposal_decided", request, { ref: row.ref, proposalId: proposal.id, decision });
    });
    response.json({ ok: true });
  }));

  app.get("/api/institution-profile", institutionSelf, route(async (request, response) => {
    response.json(await institution(database, request.user));
  }));
  app.patch("/api/institution-profile", institutionSelf, route(async (request, response) => {
    await inTransaction(database, async (client) => {
      await client.query("SELECT id FROM account WHERE id = $1 FOR UPDATE", [request.user.id]);
      const keys = ["username", "institution_name", ...contacts];
      const data = values(request.body, keys, await institution(client, request.user));
      const result = await runAuth("institution-profile", [data.username, data.institution_name]);
      if (result === "reserved") throw new DonorError(409, "reserved", "This username is unavailable.");
      ensure(result);
      await validateContacts(data);
      await client.query(`
        UPDATE account SET username = $1, institution_name = $2,
                           institution_latitude = CASE WHEN institution_address = $3 THEN institution_latitude END,
                           institution_longitude = CASE WHEN institution_address = $3 THEN institution_longitude END,
                           location_precision = CASE WHEN institution_address = $3 THEN location_precision END, institution_address = $3,
                           institution_mobile = $4, institution_email = $5 WHERE id = $6
      `, [...keys.map((key) => data[key]), request.user.id]);
    });
    response.json({ ok: true });
  }));
  app.put("/api/account/password", requirePermission("account-password"), route(async (request, response) => {
    const { current_password, new_password } = request.body ?? {};
    if (typeof current_password !== "string" || typeof new_password !== "string") throw new DonorError(400, "password");
    await inTransaction(database, async (client) => {
      const { rows: [account] } = await client.query("SELECT password_hash FROM account WHERE id = $1 AND disabled_at IS NULL FOR UPDATE", [request.user.id]);
      if (!account) throw new DonorError(403, "current-password");
      const verifier = await runAuth("change-password", [current_password, new_password, account.password_hash]);
      if (!isVerifier(verifier)) ensure(verifier);
      await client.query("UPDATE account SET password_hash = $2 WHERE id = $1", [request.user.id, verifier]);
    });
    response.json({ ok: true });
  }));
}
