import { isVerifier, runAuth } from "./auth-engine.mjs";
import { inTransaction } from "./database.mjs";
import { applicationDate } from "./application-date.mjs";
import {
  coordinateFields, createDonor, DonorError, ensure, lockDonor, profileKeys, text, updateDonorProfile, validateContacts,
  validateCoordinates, validateIdentity, validateLocation, values
} from "./donors.mjs";

const contact = ["address", "mobile", "email"];
export const institutionKeys = ["username", "institution_name", ...contact, "website"];
const accountFields = `a.id, a.username, a.role, a.donor_ref, a.disabled_at, a.demo_archived_at, a.is_demo,
  a.institution_name, a.institution_address AS address, a.institution_mobile AS mobile, a.institution_email AS email,
  a.institution_website AS website, a.institution_latitude AS latitude, a.institution_longitude AS longitude, a.location_precision`;

export async function validateInstitution(data) {
  ensure(await runAuth("institution-profile", [data.username, data.institution_name]));
  ensure(await runAuth("institution-website", [data.website]));
  await validateContacts(data);
}

export { validateCoordinates };

export async function createInstitution(client, role, data, password, demoKey = null) {
  if (typeof password !== "string") throw new DonorError(400, "password");
  ensure(await runAuth("admin-target", [role, role, "0"]));
  await validateInstitution(data);
  const verifier = await runAuth("admin-password", [password]);
  if (!isVerifier(verifier)) ensure(verifier);
  const { rows: [account] } = await client.query(`
    INSERT INTO account (username, institution_name, institution_address, institution_mobile, institution_email,
      institution_website, role, password_hash, is_demo, demo_key)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text IS NOT NULL, $9) RETURNING id, username, role
  `, [...institutionKeys.map((key) => data[key]), role, verifier, demoKey]);
  return account;
}

function route(asyncRoute, handler) {
  return asyncRoute(async (request, response) => {
    try { await handler(request, response); }
    catch (error) {
      if (error instanceof DonorError) return response.status(error.status).json({ error: error.message, code: error.code });
      if (error.code === "23505" && error.constraint === "account_username_key") {
        return response.status(409).json({ error: "This username is unavailable." });
      }
      throw error;
    }
  });
}

async function audit(client, actor, operation, details) {
  await client.query("INSERT INTO audit_event (event_type, details) VALUES ($1, $2)", [
    operation, JSON.stringify({ actorId: actor.id, actor: actor.username, ...details })
  ]);
}

async function accountRecord(client, id, lock = false) {
  const { rows: [account] } = await client.query(`
    SELECT ${accountFields} FROM account a WHERE a.id::text = $1 ${lock ? "FOR UPDATE" : ""}
  `, [id]);
  if (!account) throw new DonorError(404, "not-found", "Account not found.");
  return account;
}

export function installAdmin(app, { database, asyncRoute, requirePermission }) {
  const admin = requirePermission("admin");
  const location = requirePermission("location");
  const wrap = (handler) => route(asyncRoute, handler);
  const accounts = "/api/admin/accounts";
  const item = accounts + "/:id";

  app.get("/api/admin/statistics", admin, wrap(async (request, response) => {
    const { rows: [result] } = await database.query(`
      SELECT (SELECT count(*)::integer FROM account WHERE disabled_at IS NULL) AS accounts,
        (SELECT count(*)::integer FROM donor WHERE deactivated_at IS NULL) AS donors,
        (SELECT count(*)::integer FROM account WHERE role = 'hospital' AND disabled_at IS NULL) AS hospitals,
        (SELECT count(*)::integer FROM account WHERE role = 'blood-bank' AND disabled_at IS NULL) AS blood_banks,
        (SELECT count(*)::integer FROM hospital_request) AS requests,
        (SELECT count(*)::integer FROM request_contribution) AS contributions,
        (SELECT COALESCE(sum(s.available_units), 0)::text FROM bank_stock s JOIN account a ON a.id = s.bank_id
           WHERE a.disabled_at IS NULL) AS inventory_units
    `);
    response.json(result);
  }));
  app.get(accounts, admin, wrap(async (request, response) => {
    const q = request.query.q === undefined ? "" : text(request.query.q);
    const { rows } = await database.query(`
      SELECT ${accountFields}, d.name
        FROM account a LEFT JOIN donor d ON d.ref = a.donor_ref
       WHERE $1 = '' OR strpos(lower(concat_ws(' ', a.username, a.role, a.institution_name, d.name)), lower($1)) > 0
       ORDER BY a.disabled_at NULLS FIRST, a.role, a.username, a.id
    `, [q]);
    response.json(rows);
  }));

  app.get(item, admin, wrap(async (request, response) => {
    const account = await accountRecord(database, request.params.id);
    if (account.donor_ref) {
      const { rows: [donor] } = await database.query(`
        SELECT name, city, blood_group, gender, to_char(birth_date, 'YYYY-MM-DD') AS birth_date, address, mobile, email,
               latitude, longitude, location_precision FROM donor WHERE ref = $1
      `, [account.donor_ref]);
      Object.assign(account, donor);
    }
    response.json(account);
  }));

  app.post(accounts, admin, wrap(async (request, response) => {
    const { role, username, password, latitude = "", longitude = "", ...profile } = request.body ?? {};
    const decision = await runAuth("admin-target", [role, "", "0"]);
    if (decision !== "ok") throw new DonorError(400, "role", "Choose Donor, Hospital, or Blood Bank.");
    const pin = coordinateFields(latitude, longitude);
    await validateCoordinates(pin.latitude, pin.longitude);
    const { id } = await inTransaction(database, async (client) => {
      const account = role === "donor"
        ? await createDonor(client, text(username), password, values(profile, profileKeys))
        : await createInstitution(client, role, values({ ...profile, username }, institutionKeys), password);
      if (pin.latitude) await saveLocation(client, account, profile.address ?? "", pin.latitude, pin.longitude);
      await audit(client, request.user, "admin_account_created", { accountId: account.id, role });
      return account;
    });
    response.status(201).json({ id });
  }));

  async function mutable(client, request, action = "admin-target", targetRole = "") {
    const record = await accountRecord(client, request.params.id);
    // Donor workflows lock donor first and account second.
    const donor = record.donor_ref ? await lockDonor(client, record.donor_ref, true) : null;
    const account = await accountRecord(client, record.id, true);
    if (await runAuth(action, [account.role, targetRole, account.demo_archived_at ? "1" : "0"]) !== "ok") {
      throw new DonorError(403, "account", "This account or operation is protected.");
    }
    return { account, donor };
  }

  app.patch(item, admin, wrap(async (request, response) => {
    await inTransaction(database, async (client) => {
      await applicationDate(client, true);
      const { account, donor } = await mutable(client, request);
      const { username, ...details } = request.body ?? {};
      const handle = username === undefined ? account.username : text(username);
      ensure(await runAuth("account-name", [handle]));
      if (donor) {
        const data = values(details, profileKeys, donor);
        await validateIdentity(data, client);
        await validateContacts(data);
        await updateDonorProfile(client, donor, data);
        await client.query("UPDATE account SET username = $1 WHERE id = $2", [handle, account.id]);
      } else {
        const data = values({ ...details, username: handle }, institutionKeys, account);
        await validateInstitution(data);
        await client.query(`
          UPDATE account SET username = $1, institution_name = $2, institution_address = $3,
            institution_mobile = $4, institution_email = $5, institution_website = $6,
            institution_latitude = CASE WHEN institution_address = $3 THEN institution_latitude END,
            institution_longitude = CASE WHEN institution_address = $3 THEN institution_longitude END,
            location_precision = CASE WHEN institution_address = $3 THEN location_precision END WHERE id = $7
        `, [...institutionKeys.map((key) => data[key]), account.id]);
      }
      await audit(client, request.user, "admin_profile_corrected", { accountId: account.id, fields: Object.keys(request.body ?? {}) });
    });
    response.json({ ok: true });
  }));

  app.put(item + "/state", admin, wrap(async (request, response) => {
    const state = text(request.body?.action);
    await inTransaction(database, async (client) => {
      const { account, donor } = await mutable(client, request, "admin-state", state);
      const inactive = state === "deactivate";
      await client.query("UPDATE account SET disabled_at = CASE WHEN $2 THEN COALESCE(disabled_at, CURRENT_TIMESTAMP) END WHERE id = $1",
        [account.id, inactive]);
      if (donor) await client.query(`
        UPDATE donor SET deactivated_at = CASE WHEN $2 THEN COALESCE(deactivated_at, CURRENT_TIMESTAMP) END,
          profile_active = CASE WHEN $2 THEN 0 ELSE 1 END WHERE ref = $1
      `, [donor.ref, inactive]);
      await client.query("DELETE FROM account_session WHERE account_id = $1", [account.id]);
      await audit(client, request.user, "admin_account_state", { accountId: account.id, state });
    });
    response.json({ ok: true });
  }));

  app.put(item + "/password", admin, wrap(async (request, response) => {
    if (typeof request.body?.password !== "string") throw new DonorError(400, "password");
    const verifier = await runAuth("admin-password", [request.body?.password]);
    if (!isVerifier(verifier)) ensure(verifier);
    await inTransaction(database, async (client) => {
      const { account } = await mutable(client, request);
      await client.query("UPDATE account SET password_hash = $1 WHERE id = $2", [verifier, account.id]);
      await audit(client, request.user, "admin_password_reset", { accountId: account.id });
    });
    response.json({ ok: true });
  }));

  app.get("/api/location", location, wrap(async (request, response) => {
    const account = await accountRecord(database, request.user.id);
    if (!account.donor_ref) {
      const { address, latitude, longitude, location_precision } = account;
      return response.json({ address, latitude, longitude, location_precision });
    }
    const { rows: [row] } = await database.query("SELECT address, latitude, longitude, location_precision FROM donor WHERE ref = $1", [account.donor_ref]);
    response.json(row);
  }));

  async function saveLocation(client, account, address, latitude, longitude) {
    const precision = latitude ? "user-pin" : null;
    const parameters = [address, latitude || null, longitude || null, precision];
    if (account.donor_ref) {
      await client.query("UPDATE donor SET address = $1, latitude = $2, longitude = $3, location_precision = $4 WHERE ref = $5",
        [...parameters, account.donor_ref]);
    } else {
      await client.query(`UPDATE account SET institution_address = $1, institution_latitude = $2, institution_longitude = $3,
        location_precision = $4 WHERE id = $5`, [...parameters, account.id]);
    }
  }

  const updateLocation = wrap(async (request, response) => {
    const data = values(request.body, ["address", "latitude", "longitude"]);
    const { address, latitude, longitude } = data;
    await validateLocation(address, latitude, longitude);
    await validateContacts({ address, mobile: "", email: "" });
    await inTransaction(database, async (client) => {
      const { account } = request.params.id ? await mutable(client, request) : { account: request.user };
      if (!request.params.id && account.donor_ref) await lockDonor(client, account.donor_ref);
      await saveLocation(client, account, address, latitude, longitude);
      await audit(client, request.user, "location_updated", { accountId: account.id, hasPin: Boolean(latitude) });
    });
    response.json({ ok: true });
  });
  app.put("/api/location", location, updateLocation);
  app.put(item + "/location", admin, updateLocation);
}
