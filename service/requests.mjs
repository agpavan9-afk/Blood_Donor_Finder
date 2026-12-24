import { runAuth } from "./auth-engine.mjs";
import { inTransaction } from "./database.mjs";
import { DonorError, lockDonor, recordDonation } from "./donors.mjs";
import { bankResponses, creditBankDonation, installBanks } from "./banks.mjs";
import { applicationDate } from "./application-date.mjs";

const root = "/api/requests";
const requestFields = `r.id, r.requester_id, r.requester_name, r.legacy_hospital_id, r.hospital_name, r.location_city,
  r.blood_group, r.units_needed, r.fulfilled_units, r.purpose, r.urgency, r.audience, r.latitude, r.longitude, r.withdrawn_at,
  to_char(r.opened_on, 'YYYY-MM-DD') AS opened_on, to_char(r.activity_on, 'YYYY-MM-DD') AS activity_on,
  to_char(r.closed_on, 'YYYY-MM-DD') AS closed_on, to_char(r.withdrawn_on, 'YYYY-MM-DD') AS withdrawn_on,
  r.request_revision, r.status AS legacy_status, to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
  (SELECT jsonb_build_object(
      'latitude', CASE WHEN a.hospital_id IS NOT NULL THEN COALESCE(a.institution_latitude, r.latitude) ELSE a.institution_latitude END,
      'longitude', CASE WHEN a.hospital_id IS NOT NULL THEN COALESCE(a.institution_longitude, r.longitude) ELSE a.institution_longitude END)
    FROM account a WHERE a.id = r.requester_id) AS institution_pin,
  COALESCE((SELECT role FROM account WHERE id = r.requester_id),
           CASE WHEN r.requester_id IS NULL AND r.legacy_hospital_id IS NOT NULL THEN 'hospital' END) AS owner_role,
  CASE WHEN r.requester_id IS NOT NULL THEN EXISTS (SELECT 1 FROM account owner WHERE owner.id = r.requester_id AND owner.disabled_at IS NULL)
       WHEN r.legacy_hospital_id IS NOT NULL THEN EXISTS (SELECT 1 FROM account owner WHERE owner.hospital_id = r.legacy_hospital_id AND owner.disabled_at IS NULL)
       ELSE true END AS owner_active`;
const screeningFields = `d.ref, d.name, d.city, d.blood_group, d.gender, to_char(d.birth_date, 'YYYY-MM-DD') AS birth_date,
  d.medical_restriction, d.verified, d.available, d.latitude, d.longitude, d.eta_minutes, d.consent_current,
  d.consent_checked_at, d.availability_checked_at, (d.deactivated_at IS NULL AND a.disabled_at IS NULL) AS active,
  COALESCE(to_char(last.donation_date, 'YYYY-MM-DD'), last.donation_date::text) AS last_donation`;
const screeningJoins = `JOIN account a ON a.donor_ref = d.ref LEFT JOIN LATERAL (
  SELECT donation_date FROM donor_donation WHERE donor_ref = d.ref ORDER BY donation_date DESC LIMIT 1
) last ON true`;
const notice = "Academic demo. Acceptance records a completed one-unit donation. Recommendations do not establish clinical compatibility.";
const messages = {
  "blood-group": "Select a supported blood group. All Blood Groups is available for donation camps.",
  units: "Enter between 1 and 100 whole units, or choose No Limit for a donation camp.",
  purpose: "Choose a supported request purpose.",
  "invitation-purpose": "This request purpose does not allow that invitation.",
  urgency: "Select a supported urgency.",
  audience: "Choose General or Targeted.",
  coordinates: "Enter both coordinates within their valid ranges, or leave both blank.",
  closed: "This request is closed or unavailable on the application date.",
  "contributions-exist": "Keep the original purpose and group where contributions exist, and keep at least the units already collected. Invitations also protect the request purpose.",
  "already-contributed": "This donor has already contributed to this request.",
  "already-responded": "A response has already been recorded.",
  incompatible: "The donor's blood group is incompatible with this request.",
  inactive: "This donor account is inactive.",
  unverified: "The donor must be verified.",
  unavailable: "The donor must be marked available.",
  incomplete: "The donor's eligibility information is incomplete or invalid.",
  interval: "The donor has not completed the required waiting interval.",
  restricted: "A medical restriction is active.",
  "not-invited": "This request is not available to this donor.",
  decision: "Choose an action available for this request.",
  id: "Invalid request reference.",
  invalid: "Invalid request data."
};

function fail(code, status = 400) {
  throw new DonorError(status, code, messages[code]);
}

function ensure(code, status) {
  if (code !== "ok") fail(code, status ?? (["closed", "contributions-exist", "already-contributed", "already-responded"].includes(code) ? 409 : 400));
}

const isClosed = (row) => Boolean(row.withdrawn_at || row.legacy_status === "cancelled");
const bit = (value) => value ? "1" : "0";
const flag = (value) => bit(value === true || value === 1);

function input(value, fallback = "") {
  if (value === undefined) return fallback === null ? "" : String(fallback);
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

async function lines(command, records) {
  if (!records.length) return [];
  const result = await runAuth(command, records.flat(), { raw: true });
  if (result === "invalid") fail(result);
  const rows = result.split(/\r?\n/);
  if (rows.length !== records.length) throw new Error("The C request helper returned an incomplete result");
  return rows.map((row) => row.split("\t"));
}

async function withProgress(rows, day) {
  const results = await lines("request-states", rows.map((row) => [
    row.units_needed, row.fulfilled_units, bit(isClosed(row)), bit(row.closed_on), day, row.activity_on
  ]));
  return rows.map((row, i) => ({ ...row, application_date: day, status: results[i][0],
    remaining_units: results[i][1] === "" ? null : Number(results[i][1]) }));
}

function publicRequest(row) {
  const { id, requester_name, hospital_name, location_city, blood_group, units_needed, fulfilled_units, remaining_units,
    purpose, urgency, audience, status, legacy_status, created_at, opened_on, withdrawn_at, withdrawn_on, closed_on } = row;
  const { latitude, longitude } = row.institution_pin ?? row;
  return { id, requester_name, hospital_name, location_city, blood_group, units_needed, fulfilled_units, remaining_units,
    purpose, urgency, audience, status, legacy_status, created_at, opened_on, withdrawn_at, withdrawn_on, closed_on, latitude, longitude };
}

function screening(row, donor) {
  return [
    row.blood_group, donor.blood_group, donor.today, donor.gender, donor.birth_date, donor.last_donation,
    donor.medical_restriction, flag(donor.verified), flag(donor.available), flag(donor.active), bit(row.contributed),
    row.owner_active === false && row.status === "pending" ? "withdrawn" : row.status,
    row.audience, bit(row.targeted_at), row.decision, row.request_revision, row.seen_revision
  ];
}

async function screen(row, donor) {
  const [[visibility, gate]] = await lines("request-screens", [screening(row, donor)]);
  return { visibility, gate };
}

async function readRequest(client, id, lock = false, day = null) {
  ensure(await runAuth("request-id", [id]));
  const date = day ?? (await applicationDate(client, lock)).date;
  const { rows } = await client.query(
    `SELECT ${requestFields} FROM hospital_request r WHERE r.id = $1 ${lock ? "FOR UPDATE" : ""}`, [id]
  );
  if (!rows.length) throw new DonorError(404, "not-found", "Request not found.");
  return (await withProgress(rows, date))[0];
}

async function donorFacts(client, ref, today) {
  const { rows: [donor] } = await client.query(`
    SELECT ${screeningFields} FROM donor d ${screeningJoins} WHERE d.ref = $1
  `, [ref]);
  if (!donor) throw new DonorError(404, "not-found", "Donor not found.");
  return { ...donor, today };
}

async function readResponse(client, row, ref) {
  const { rows: [reply] } = await client.query(`
    SELECT targeted_at, decision, seen_revision, responded_at, to_char(responded_on, 'YYYY-MM-DD') AS responded_on,
           EXISTS (SELECT 1 FROM request_contribution WHERE request_id = $1 AND donor_ref = $2) AS contributed
      FROM (SELECT 1) AS q LEFT JOIN request_response ON request_id = $1 AND donor_ref = $2
  `, [row.id, ref]);
  return { ...row, ...reply };
}

async function audit(client, event, actor, details) {
  await client.query("INSERT INTO audit_event (event_type, details) VALUES ($1, $2)", [
    event, JSON.stringify({ actorId: actor.id, ...details })
  ]);
}

async function countFulfilment(client, previous, current) {
  if (previous.status !== "pending" || current.status !== "fulfilled") return;
  await client.query(`
    INSERT INTO daily_stats (date, matches_made) VALUES ($1::date, 1)
    ON CONFLICT (date) DO UPDATE SET matches_made = daily_stats.matches_made + 1
  `, [previous.application_date]);
}

export function installRequests(app, { database, allowed, requirePermission, asyncRoute, hospitals, runMatcher, demoMode }) {
  const institution = requirePermission("request-institution");
  const management = requirePermission("request-management");
  const admin = requirePermission("admin");
  const donorAccess = requirePermission("request-donor", (request) => [request.user.donor_ref]);
  const route = (handler) => asyncRoute(async (request, response) => {
    try { await handler(request, response); }
    catch (error) {
      if (error instanceof DonorError) return response.status(error.status).json({ error: error.message, code: error.code });
      throw error;
    }
  });

  function ownsRequest(user, row) {
    return row.requester_id
      ? allowed(user, "request-owner", row.requester_id, user.id)
      : allowed(user, "hospital-record", row.legacy_hospital_id, user.hospital_id);
  }

  async function owned(client, request, lock = false) {
    const row = await readRequest(client, request.params.id, lock);
    if (!await ownsRequest(request.user, row)) throw new DonorError(403, "owner", "Only the request owner can access this request.");
    return row;
  }

  async function managed(client, request, lock = false) {
    if (await allowed(request.user, "admin")) return readRequest(client, request.params.id, lock);
    return owned(client, request, lock);
  }

  async function requestInput(body, previous = {}, place = {}, hasInvitations = false) {
    const quantity = body?.units_needed === undefined ? previous.units_needed : body.units_needed;
    const fields = [
      input(body?.blood_group, previous.blood_group).toUpperCase(), quantity === null ? "" : input(quantity) || "invalid",
      input(body?.urgency), input(body?.audience, previous.audience ?? "general"),
      input(previous.latitude ?? place.latitude), input(previous.longitude ?? place.longitude)
    ];
    const purposeInput = body?.purpose === undefined ? "" : input(body.purpose) || "invalid";
    const answer = await runAuth("request-form", [...fields, purposeInput, previous.blood_group,
      previous.fulfilled_units, previous.status, previous.purpose, previous.urgency, bit(hasInvitations)]);
    const [code, purpose, urgency] = answer.split("\t");
    ensure(code);
    fields[2] = urgency;
    fields.push(purpose);
    return fields;
  }

  async function invite(client, row, ref, actor) {
    ensure(await runAuth("request-invitation-kind", [row.purpose, "donor", actor.role]), 403);
    if (row.status !== "pending") fail("closed", 409);
    await lockDonor(client, ref);
    const details = await readResponse(client, row, ref);
    const record = await donorFacts(client, ref, row.application_date);
    const result = await screen({ ...details, targeted_at: true }, record);
    const verdict = await runAuth("request-invite", [row.status, bit(details.targeted_at), details.decision, result.gate]);
    if (verdict === "repeat") return;
    ensure(verdict);
    await client.query(`
      INSERT INTO request_response (request_id, donor_ref, targeted_at, targeted_on)
      VALUES ($1, $2, CURRENT_TIMESTAMP, $3)
      ON CONFLICT (request_id, donor_ref) DO UPDATE SET targeted_at = EXCLUDED.targeted_at,
        targeted_on = EXCLUDED.targeted_on, seen_revision = NULL
    `, [row.id, ref, row.application_date]);
    await client.query("UPDATE hospital_request SET activity_on = $2::date WHERE id = $1", [row.id, row.application_date]);
    await audit(client, "request_invited", actor, { requestId: row.id, ref });
  }

  app.get(root, management, route(async (request, response) => {
    const { rows } = await database.query(`
      SELECT ${requestFields} FROM hospital_request r
       WHERE $3 OR r.requester_id = $1 OR (r.requester_id IS NULL AND r.legacy_hospital_id = $2) ORDER BY r.id DESC
    `, [request.user.id, request.user.hospital_id, await allowed(request.user, "admin")]);
    response.json((await withProgress(rows, (await applicationDate(database)).date)).map(publicRequest));
  }));

  app.post(root, institution, route(async (request, response) => {
    const place = hospitals.find((item) => item.id === request.user.hospital_id);
    const selected = request.body?.hospital_id ?? request.body?.hospital_name;
    if (selected !== undefined) {
      const named = hospitals.find((item) => String(item.id) === String(selected) || item.name === selected);
      if (!named) throw new DonorError(400, "location", "Select a configured hospital.");
      if (!await allowed(request.user, "hospital-record", request.user.hospital_id, named.id)) {
        throw new DonorError(403, "location", "This hospital is not assigned to your account.");
      }
    }
    const row = await inTransaction(database, async (client) => {
      const { date } = await applicationDate(client, true);
      const { rows: [account] } = await client.query(
        `SELECT institution_name, institution_address, institution_latitude AS latitude, institution_longitude AS longitude
           FROM account WHERE id = $1`, [request.user.id]
      );
      const location = account.latitude === null && place ? place : account;
      const fields = await requestInput(request.body, {}, location);
      const { rows: [{ id }] } = await client.query(`
        INSERT INTO hospital_request (blood_group, units_needed, urgency, audience, latitude, longitude, purpose,
                                      requester_id, requester_name, hospital_name, location_city, opened_on, activity_on)
        VALUES ($1, NULLIF($2, '')::integer, $3, $4, NULLIF($5, '')::double precision, NULLIF($6, '')::double precision,
                $7, $8, $9, $10, $11, $12::date, $12::date)
        RETURNING id
      `, [
        ...fields, request.user.id, request.user.username, account.institution_name || place?.name || request.user.username,
        account.institution_address || place?.city || "Bengaluru", date
      ]);
      const record = await readRequest(client, String(id), false, date);
      if (request.body?.donor_ref !== undefined) await invite(client, record, input(request.body.donor_ref), request.user);
      await audit(client, "request_created", request.user, { requestId: id, audience: record.audience });
      await client.query(`
        INSERT INTO daily_stats (date, requests_created) VALUES ($1::date, 1)
        ON CONFLICT (date) DO UPDATE SET requests_created = daily_stats.requests_created + 1
      `, [date]);
      return record;
    });
    response.status(201).json({ requestId: row.id, status: row.status });
  }));

  app.get(root + "/:id", management, route(async (request, response) => {
    const result = await inTransaction(database, async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const row = await managed(client, request);
      const { rows: responses } = await client.query(`
        SELECT n.donor_ref, d.name, n.targeted_at, n.decision, n.responded_at,
               to_char(n.targeted_on, 'YYYY-MM-DD') AS targeted_on, to_char(n.responded_on, 'YYYY-MM-DD') AS responded_on
          FROM request_response n JOIN donor d ON d.ref = n.donor_ref
         WHERE n.request_id = $1 AND (n.decision IS NOT NULL OR n.targeted_at IS NOT NULL)
         ORDER BY COALESCE(n.responded_at, n.targeted_at) DESC, n.donor_ref
      `, [row.id]);
      const { rows: contributions } = await client.query(`
        SELECT c.id, c.source_kind, c.donor_ref, COALESCE(c.source_name, d.name, a.institution_name, a.username) AS name,
               c.units, c.actual_blood_group, c.donation_id, to_char(c.contributed_on, 'YYYY-MM-DD') AS donation_date,
               COALESCE((SELECT jsonb_agg(jsonb_build_object('reason', n.reason, 'actor', n.actor_name, 'date', n.recorded_at)
                          ORDER BY n.id DESC) FROM contribution_annotation n WHERE n.contribution_id = c.id), '[]') AS annotations
          FROM request_contribution c JOIN account a ON a.id = c.source_account_id LEFT JOIN donor d ON d.ref = c.donor_ref
         WHERE c.request_id = $1 ORDER BY c.id DESC
      `, [row.id]);
      return { ...publicRequest(row), responses, contributions, bank_invitations: await bankResponses(client, row) };
    });
    response.json(result);
  }));

  app.post(root + "/:id/contributions/:contributionId/annotations", admin, route(async (request, response) => {
    const reason = input(request.body?.reason);
    ensure(await runAuth("admin-note", [reason]));
    await inTransaction(database, async (client) => {
      const row = await readRequest(client, request.params.id, true);
      const { rowCount } = await client.query(`
        INSERT INTO contribution_annotation (contribution_id, actor_id, actor_name, reason)
        SELECT id, $3, $4, $5 FROM request_contribution WHERE request_id = $1 AND id::text = $2
      `, [row.id, request.params.contributionId, request.user.id, request.user.username, reason]);
      if (!rowCount) fail("id", 404);
      await audit(client, "contribution_annotated", request.user, { requestId: row.id, contributionId: request.params.contributionId });
    });
    response.status(201).json({ ok: true });
  }));

  app.patch(root + "/:id", management, route(async (request, response) => {
    const row = await inTransaction(database, async (client) => {
      const previous = await managed(client, request, true);
      const { rows: [{ invited }] } = await client.query(`
        SELECT EXISTS (SELECT 1 FROM bank_invitation WHERE request_id = $1) OR
               EXISTS (SELECT 1 FROM request_response WHERE request_id = $1 AND targeted_at IS NOT NULL) AS invited
      `, [previous.id]);
      const fields = await requestInput(request.body, previous, {}, invited);
      const changed = await client.query(`
        UPDATE hospital_request SET blood_group = $1, units_needed = NULLIF($2, '')::integer, urgency = $3, audience = $4,
          latitude = NULLIF($5, '')::double precision, longitude = NULLIF($6, '')::double precision,
          purpose = $7, activity_on = $9::date, request_revision = request_revision + 1 WHERE id = $8 AND
          (blood_group, units_needed, urgency, audience, latitude, longitude, purpose) IS DISTINCT FROM
          ($1, NULLIF($2, '')::integer, $3, $4, NULLIF($5, '')::double precision, NULLIF($6, '')::double precision, $7)
      `, [...fields, previous.id, previous.application_date]);
      if (changed.rowCount) await audit(client, "request_edited", request.user, { requestId: previous.id });
      const updated = await readRequest(client, String(previous.id), false, previous.application_date);
      await countFulfilment(client, previous, updated);
      return updated;
    });
    response.json(publicRequest(row));
  }));

  app.post(root + "/:id/:finish(withdraw|close)", management, route(async (request, response) => {
    const row = await inTransaction(database, async (client) => {
      const previous = await managed(client, request, true);
      const action = request.params.finish;
      ensure(await runAuth("request-finish", [previous.status, action, previous.purpose]));
      await client.query(`
        UPDATE hospital_request SET closed_on = CASE WHEN $3 THEN $2::date END,
          withdrawn_on = CASE WHEN NOT $3 THEN $2::date END,
          withdrawn_at = CASE WHEN NOT $3 THEN CURRENT_TIMESTAMP END,
          activity_on = $2::date, request_revision = request_revision + 1 WHERE id = $1
      `, [previous.id, previous.application_date, action === "close"]);
      await audit(client, action === "close" ? "campaign_closed" : "request_withdrawn", request.user, { requestId: previous.id });
      return readRequest(client, String(previous.id), false, previous.application_date);
    });
    response.json(publicRequest(row));
  }));

  app.post(root + "/:id/invitations", institution, route(async (request, response) => {
    await inTransaction(database, async (client) => {
      const row = await owned(client, request, true);
      await invite(client, row, input(request.body?.donor_ref), request.user);
    });
    response.status(201).json({ ok: true });
  }));

  async function recommendations(request) {
    const row = await owned(database, request);
    const origin = row.institution_pin ?? row;
    if (row.status !== "pending") fail("closed", 409);
    const { rows: candidates } = await database.query(`
      SELECT ${screeningFields}, n.targeted_at, n.decision,
             EXISTS (SELECT 1 FROM request_contribution WHERE request_id = $1 AND donor_ref = d.ref) AS contributed
        FROM donor d ${screeningJoins}
        LEFT JOIN request_response n ON n.request_id = $1 AND n.donor_ref = d.ref
       ORDER BY d.ref
    `, [row.id]);
    const results = await lines("request-screens", candidates.map((candidate) => screening({
      ...row, targeted_at: true, contributed: candidate.contributed, decision: candidate.decision
    }, { ...candidate, today: row.application_date })));
    const eligible = candidates.filter((candidate, index) => results[index][0] === "offer" && results[index][1] === "ok");
    const located = (item) => item.latitude !== null && item.longitude !== null;
    const candidateInput = eligible.filter((candidate) => located(origin) && located(candidate))
      .map((candidate) => ({ ...candidate, blood_group_verified: 1, profile_active: 1 }));
    const maximum = Number(await runAuth("request-limit", [row.units_needed]));
    const ranks = (candidateInput.length ? await runMatcher({ ...row, ...origin }, candidateInput) : []).slice(0, maximum);
    const byRef = new Map(eligible.map((candidate) => [candidate.ref, candidate]));
    const matches = [
      ...ranks,
      ...eligible.filter((candidate) => !located(origin) || !located(candidate))
        .map((candidate) => ({ donorRef: candidate.ref, distanceKm: null, etaMinutes: null, score: null }))
    ];
    return { requestId: row.id, status: row.status, matcherEngine: "c-kd-tree-bounded-heap", notice,
      matches: matches.map((match) => {
        const { name, city, blood_group, targeted_at, latitude, longitude } = byRef.get(match.donorRef);
        return { ...match, name, city, blood_group,
          latitude: latitude === null ? null : Number(latitude.toFixed(2)),
          longitude: longitude === null ? null : Number(longitude.toFixed(2)),
          invited: Boolean(targeted_at), eligibility: "eligible" };
      }) };
  }

  app.get(root + "/:id/recommendations", institution, route(async (request, response) => {
    response.json(await recommendations(request));
  }));
  app.get("/api/match/:id", institution, route(async (request, response) => {
    const result = await recommendations(request);
    response.json({ ...result, matches: result.matches.map(({ donorRef, distanceKm, etaMinutes, score }) => ({ donorRef, distanceKm, etaMinutes, score })) });
  }));

  app.get("/api/stats", institution, route(async (request, response) => {
    const { rows } = await database.query(`
      SELECT to_char(opened_on, 'YYYY-MM-DD') AS date,
        COUNT(*)::integer AS requests_created,
        (COUNT(*) FILTER (WHERE status = 'matched' OR fulfilled_units = units_needed))::integer AS matches_made
      FROM hospital_request WHERE requester_id = $1 OR (requester_id IS NULL AND legacy_hospital_id = $2)
      GROUP BY 1 ORDER BY 1 DESC LIMIT 30
    `, [request.user.id, request.user.hospital_id]);
    response.json(rows);
  }));

  const inbox = "/api/request-notifications";
  app.get("/api/map/institutions", requirePermission("map-directory"), route(async (request, response) => {
    const result = await inTransaction(database, async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const ref = request.user.donor_ref;
      const { date } = await applicationDate(client);
      const donor = await donorFacts(client, ref, date);
      const { rows: institutions } = await client.query(`
        SELECT id, role, is_demo, COALESCE(institution_name, username) AS name, institution_address AS address,
          institution_latitude AS latitude, institution_longitude AS longitude, location_precision,
          institution_website AS website, institution_mobile AS mobile, institution_email AS email
          FROM account WHERE disabled_at IS NULL AND role IN ('hospital', 'blood-bank') AND ($1 OR NOT is_demo)
          ORDER BY role, name, id
      `, [demoMode]);
      const { rows: records } = await client.query(`
        SELECT ${requestFields}, n.targeted_at, n.decision, n.seen_revision, (c.id IS NOT NULL) AS contributed
          FROM hospital_request r JOIN account owner ON owner.id = r.requester_id
          LEFT JOIN request_response n ON n.request_id = r.id AND n.donor_ref = $1
          LEFT JOIN request_contribution c ON c.request_id = r.id AND c.donor_ref = $1
         WHERE owner.disabled_at IS NULL AND ($2 OR NOT owner.is_demo) AND
               r.withdrawn_at IS NULL AND r.closed_on IS NULL AND r.status <> 'cancelled' AND
               (r.units_needed IS NULL OR r.fulfilled_units < r.units_needed)
      `, [ref, demoMode]);
      const rows = await withProgress(records, date);
      const checks = await lines("request-screens", rows.map((row) => screening(row, donor)));
      const offers = new Map();
      rows.forEach((row, i) => {
        if (checks[i][0] !== "offer" || checks[i][1] !== "ok") return;
        if (!offers.has(row.requester_id)) offers.set(row.requester_id, []);
        offers.get(row.requester_id).push(publicRequest(row));
      });
      const distances = institutions.length ? (await runAuth("map-distances", [donor.latitude, donor.longitude,
        ...institutions.flatMap((row) => [row.latitude, row.longitude])], { raw: true })).split(/\r?\n/) : [];
      if (distances.length !== institutions.length) throw new Error("Incomplete C location distances");
      return { donor: { latitude: donor.latitude, longitude: donor.longitude }, institutions: institutions.map((site, i) => ({
        ...site, distance_km: distances[i] === "-" ? null : Number(distances[i]), compatible_requests: offers.get(site.id) ?? []
      })) };
    });
    response.json(result);
  }));

  app.get(inbox, donorAccess, route(async (request, response) => {
    const ref = request.user.donor_ref;
    const { date } = await applicationDate(database);
    const { rows } = await database.query(`
      SELECT ${requestFields}, n.targeted_at, n.decision, n.responded_at, n.seen_revision,
             to_char(n.responded_on, 'YYYY-MM-DD') AS responded_on,
             c.donation_id, to_char(c.contributed_on, 'YYYY-MM-DD') AS donation_date, (c.id IS NOT NULL) AS contributed
        FROM hospital_request r LEFT JOIN request_response n ON n.request_id = r.id AND n.donor_ref = $1
        LEFT JOIN request_contribution c ON c.request_id = r.id AND c.donor_ref = $1
       WHERE n.request_id IS NOT NULL OR (r.audience = 'general' AND r.withdrawn_at IS NULL AND r.closed_on IS NULL AND
             r.status <> 'cancelled' AND (r.units_needed IS NULL OR r.fulfilled_units < r.units_needed))
       ORDER BY n.targeted_at IS NOT NULL DESC, r.created_at DESC, r.id DESC
    `, [ref]);
    const requests = await withProgress(rows, date);
    const facts = await donorFacts(database, ref, date);
    const screens = await lines("request-screens", requests.map((row) => screening(row, facts)));
    const notifications = requests.flatMap((row, i) => {
      const [visibility, gate, unread] = screens[i];
      return visibility === "hidden" ? [] : [{
        ...publicRequest(row), visibility, targeted: Boolean(row.targeted_at), decision: row.decision, responded_at: row.responded_at,
        responded_on: row.responded_on,
        unread: unread === "1", donation_id: row.donation_id, donation_date: row.donation_date,
        can_accept: visibility === "offer" && gate === "ok", reason: gate === "ok" ? null : messages[gate]
      }];
    });
    const unread = notifications.filter((entry) => entry.unread).length;
    response.json(request.query.summary === "1" ? { unread } : { unread, notifications });
  }));

  app.post(inbox + "/:id/read", donorAccess, route(async (request, response) => {
    await inTransaction(database, async (client) => {
      const ref = request.user.donor_ref;
      const row = await readResponse(client, await readRequest(client, request.params.id, true), ref);
      if ((await screen(row, await donorFacts(client, ref, row.application_date))).visibility === "hidden") fail("not-invited", 403);
      await client.query(`
        INSERT INTO request_response (request_id, donor_ref, seen_revision) VALUES ($1, $2, $3)
        ON CONFLICT (request_id, donor_ref) DO UPDATE SET seen_revision = EXCLUDED.seen_revision
      `, [row.id, ref, row.request_revision]);
    });
    response.json({ ok: true });
  }));

  app.post(inbox + "/:id/respond", donorAccess, route(async (request, response) => {
    const decision = input(request.body?.decision);
    const result = await inTransaction(database, async (client) => {
      const ref = request.user.donor_ref;
      const row = await readResponse(client, await readRequest(client, request.params.id, true), ref);
      const donor = await lockDonor(client, ref);
      const facts = await donorFacts(client, ref, row.application_date);
      const { visibility, gate } = await screen(row, facts);
      const permission = await runAuth("request-decision", [decision, row.decision, visibility, gate, bit(row.targeted_at)]);
      if (permission === "repeat") {
        const { rows: [contribution] } = await client.query(
          "SELECT donation_id FROM request_contribution WHERE request_id = $1 AND donor_ref = $2", [row.id, ref]
        );
        return { decision, status: row.status, donationId: contribution?.donation_id ?? null };
      }
      ensure(permission, permission === "not-invited" ? 403 : undefined);
      let donationId = null;
      let updated = row;
      if (decision === "accepted") {
        donationId = await recordDonation(client, donor, facts.today, request.user, row.hospital_name, facts.today);
        const { rows: [{ id: contributionId }] } = await client.query(`
          INSERT INTO request_contribution (request_id, source_kind, source_account_id, donor_ref, donation_id,
            contributed_on, units, actual_blood_group, source_name)
          VALUES ($1, 'donor', $2, $3, $4, $5::date, 1, $6, $7) RETURNING id
        `, [row.id, request.user.id, ref, donationId, facts.today, facts.blood_group, facts.name]);
        await creditBankDonation(client, row, request.user, facts.blood_group, donationId, contributionId, facts.today);
        const change = await client.query(`
          UPDATE hospital_request SET fulfilled_units = fulfilled_units + 1, activity_on = $2::date,
            request_revision = request_revision + 1
           WHERE id = $1 AND fulfilled_units < 2147483647 AND (units_needed IS NULL OR fulfilled_units < units_needed)
             AND withdrawn_at IS NULL AND closed_on IS NULL AND status <> 'cancelled'
        `, [row.id, facts.today]);
        if (!change.rowCount) fail("closed", 409);
        updated = await readRequest(client, String(row.id), false, facts.today);
        await countFulfilment(client, row, updated);
      } else {
        await client.query("UPDATE hospital_request SET activity_on = $2::date WHERE id = $1", [row.id, facts.today]);
      }
      await client.query(`
        INSERT INTO request_response (request_id, donor_ref, decision, responded_at, seen_revision, responded_on)
        VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5::date)
        ON CONFLICT (request_id, donor_ref) DO UPDATE
          SET decision = EXCLUDED.decision, responded_at = EXCLUDED.responded_at,
              responded_on = EXCLUDED.responded_on, seen_revision = EXCLUDED.seen_revision
      `, [row.id, ref, decision, updated.request_revision, facts.today]);
      await audit(client, "request_response", request.user, { requestId: row.id, ref, decision, donationId });
      return { decision, status: updated.status, donationId };
    });
    response.json(result);
  }));

  installBanks(app, { database, allowed, requirePermission, route, owned, ownsRequest, readRequest, requestFields,
    withProgress, publicRequest, countFulfilment, audit, demoMode });
}
