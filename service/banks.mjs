import { runAuth } from "./auth-engine.mjs";
import { inTransaction } from "./database.mjs";
import { DonorError } from "./donors.mjs";

const groups = ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"];
const todaySql = "to_char(clock_timestamp() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')";
const api = "/api/bank";
const conflict = new Set(["closed", "capacity", "already-invited", "invitation-closed", "submission-conflict", "insufficient-stock", "stock-overflow"]);
const messages = {
  "bank-role": "Only Hospitals can invite Blood Banks to contribute.",
  "blood-group": "Select a supported blood group.",
  quantity: "Enter a positive whole number within the allowed range.",
  closed: "This request is fulfilled or withdrawn.",
  capacity: "The quantity exceeds the remaining request or invitation.",
  incompatible: "This stock group is incompatible with the requested blood group.",
  "already-invited": "This Blood Bank already has an invitation for this request.",
  "invitation-closed": "This invitation has been completed or declined.",
  "submission-key": "A valid submission key is required.",
  "submission-conflict": "This submission key was already used for a different group or quantity.",
  "insufficient-stock": "There is not enough compatible stock for this operation.",
  "stock-overflow": "This adjustment exceeds the stock limit for the group.",
  "stock-reason": "Enter a reason of up to 240 UTF-8 bytes.",
  "stock-date": "Enter a valid transaction date no later than today.",
  "stock-direction": "Choose to add or remove stock.",
  coordinates: "Enter both valid coordinates, or clear both.",
  invalid: "Invalid Blood Bank data."
};

function ensure(code) {
  if (code === "ok") return;
  throw new DonorError(conflict.has(code) ? 409 : code === "bank-role" ? 403 : 400, code, messages[code]);
}

function field(value) {
  return typeof value === "string" || typeof value === "number" && Number.isFinite(value) ? String(value).trim() : "";
}

const bit = (value) => value ? "1" : "0";
const counts = (object) => groups.map((group) => object?.[group] ?? 0);
const stockRows = (units) => groups.map((blood_group, index) => ({ blood_group, available_units: Number(units[index]) }));
const compatibleRows = (units) => stockRows(units).filter((entry) => entry.available_units > 0);

async function balanceForUpdate(client, bank, group) {
  await client.query(`
    INSERT INTO bank_stock (bank_id, blood_group) VALUES ($1, $2) ON CONFLICT DO NOTHING
  `, [bank, group]);
  const { rows: [{ available_units }] } = await client.query(`
    SELECT available_units FROM bank_stock WHERE bank_id = $1 AND blood_group = $2 FOR UPDATE
  `, [bank, group]);
  return available_units;
}

export async function movementPlan(client, change) {
  const today = change.today ?? (await client.query(`SELECT ${todaySql} AS today`)).rows[0].today;
  const date = change.date ?? today;
  const current = change.current ?? await balanceForUpdate(client, change.bank, change.group);
  const answer = await runAuth("bank-movement", [change.group, change.direction, change.quantity, current, change.reason, date, today]);
  const [verdict, delta, after] = answer.split("\t");
  ensure(verdict);
  return { ...change, date, delta, after };
}

export async function applyMovement(client, plan) {
  await client.query(`
    UPDATE bank_stock SET available_units = $1 WHERE bank_id = $2 AND blood_group = $3
  `, [plan.after, plan.bank, plan.group]);
  await client.query(`
    INSERT INTO bank_stock_transaction (bank_id, blood_group, actor_id, actor_name, kind, quantity_change,
      balance_after, reason, transaction_date, request_id, donation_id, contribution_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11, $12)
  `, [plan.bank, plan.group, plan.actor.id, plan.actor.username, plan.kind, plan.delta,
    plan.after, plan.reason, plan.date, plan.requestId ?? null, plan.donationId ?? null, plan.contributionId ?? null]);
}

export async function creditBankDonation(client, row, actor, group, donationId, contributionId, date) {
  if (await runAuth("bank-credit-source", [row.owner_role]) !== "credit") return;
  const plan = await movementPlan(client, {
    bank: row.requester_id, actor, group, quantity: 1, direction: "add",
    reason: "Donor contribution", kind: "donor-credit", date, today: date,
    requestId: row.id, donationId, contributionId
  });
  await applyMovement(client, plan);
}

async function bankBalance(client, bank) {
  const { rows: [{ stock }] } = await client.query(
    "SELECT jsonb_object_agg(blood_group, available_units) AS stock FROM bank_stock WHERE bank_id = $1", [bank]
  );
  return counts(stock);
}

async function options(entries, stock) {
  if (!entries.length) return [];
  const result = await runAuth("bank-options", entries.flatMap((row) => [
    row.blood_group, row.requested_units, row.contributed_units, bit(row.rejected_at),
    row.owner_active === false && row.status === "pending" ? "withdrawn" : row.status,
    row.request_revision, row.seen_revision, row.remaining_units, ...stock
  ]), { raw: true });
  const lines = result.split(/\r?\n/);
  if (lines.length !== entries.length || result === "invalid") throw new Error("The C Bank inbox returned an incomplete result");
  return lines.map((line) => {
    const [invitation_status, unread, can_respond, max_transfer, ...units] = line.split("\t");
    return { invitation_status, unread: unread === "1", can_respond: can_respond === "1",
      max_transfer: Number(max_transfer), compatible_stock: compatibleRows(units) };
  });
}

export async function bankResponses(client, row) {
  const { rows } = await client.query(`
    SELECT i.bank_id, COALESCE(a.institution_name, a.username) AS name, i.requested_units, i.contributed_units,
           i.invited_at, i.responded_at, i.rejected_at
      FROM bank_invitation i JOIN account a ON a.id = i.bank_id WHERE i.request_id = $1
     ORDER BY i.invited_at DESC, i.bank_id
  `, [row.id]);
  const views = await options(rows.map((entry) => ({ ...row, ...entry })), counts());
  return rows.map((entry, i) => ({ ...entry, invitation_status: views[i].invitation_status }));
}

export function installBanks(app, {
  database, allowed, requirePermission, route, owned, ownsRequest, readRequest, requestFields, withProgress,
  publicRequest, countFulfilment, audit, demoMode
}) {
  const bankAccess = requirePermission("bank-inventory");
  const hospitalAccess = requirePermission("bank-hospital");

  const admin = requirePermission("admin");
  async function bankTarget(client, request) {
    if (!request.params.bankId) return request.user.id;
    const { rows: [target] } = await client.query("SELECT id, role FROM account WHERE id::text = $1", [request.params.bankId]);
    if (!target || await runAuth("admin-target", [target.role, "blood-bank", "0"]) !== "ok") {
      throw new DonorError(404, "not-found", "Blood Bank not found.");
    }
    return target.id;
  }

  const inventory = route(async (request, response) => {
    const result = await inTransaction(database, async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const bank = await bankTarget(client, request);
      const stock = stockRows(await bankBalance(client, bank));
      const { rows: history } = await client.query(`
        SELECT id, blood_group, kind, quantity_change, balance_after, reason, actor_name, recorded_at,
               to_char(transaction_date, 'YYYY-MM-DD') AS transaction_date, request_id, donation_id, contribution_id
          FROM bank_stock_transaction WHERE bank_id = $1 ORDER BY transaction_date DESC, id DESC
      `, [bank]);
      const { rows: [location] } = await client.query(`
        SELECT institution_latitude AS latitude, institution_longitude AS longitude, ${todaySql} AS today
          FROM account WHERE id = $1
      `, [bank]);
      return { stock, history, ...location };
    });
    response.json(result);
  });
  app.get(api + "/inventory", bankAccess, inventory);
  app.get("/api/admin/banks/:bankId/inventory", admin, inventory);

  const adjustment = route(async (request, response) => {
    const group = field(request.body?.blood_group).toUpperCase();
    ensure(await runAuth("bank-group", [group]));
    await inTransaction(database, async (client) => {
      const plan = await movementPlan(client, {
        bank: await bankTarget(client, request), actor: request.user, group, kind: "manual",
        quantity: field(request.body?.quantity), direction: field(request.body?.direction),
        reason: field(request.body?.reason), date: request.body?.transaction_date === undefined ? null : field(request.body.transaction_date)
      });
      await applyMovement(client, plan);
    });
    response.status(201).json({ ok: true });
  });
  app.post(api + "/inventory/adjustments", bankAccess, adjustment);
  app.post("/api/admin/banks/:bankId/inventory/adjustments", admin, adjustment);

  app.put(api + "/inventory/location", bankAccess, route(async (request, response) => {
    const latitude = field(request.body?.latitude), longitude = field(request.body?.longitude);
    ensure(await runAuth("bank-location", [latitude, longitude]));
    await database.query(`
      UPDATE account SET institution_latitude = NULLIF($1, '')::double precision,
                         institution_longitude = NULLIF($2, '')::double precision,
                         location_precision = CASE WHEN $1 = '' THEN NULL ELSE 'user-pin' END WHERE id = $3
    `, [latitude, longitude, request.user.id]);
    response.json({ ok: true });
  }));

  app.get("/api/requests/:id/bank-recommendations", hospitalAccess, route(async (request, response) => {
    const row = await owned(database, request);
    if (row.status !== "pending") ensure("closed");
    const { rows } = await database.query(`
      SELECT a.id, COALESCE(a.institution_name, a.username) AS name, a.institution_address AS address,
             a.institution_mobile AS mobile, a.institution_email AS email,
             a.institution_latitude AS latitude, a.institution_longitude AS longitude,
             i.requested_units AS invited_units,
             (SELECT jsonb_object_agg(blood_group, available_units) FROM bank_stock WHERE bank_id = a.id) AS stock
        FROM account a LEFT JOIN bank_invitation i ON i.bank_id = a.id AND i.request_id = $1
       WHERE a.role = 'blood-bank' AND a.disabled_at IS NULL AND ($2 OR NOT a.is_demo)
    `, [row.id, demoMode]);
    const ranked = await runAuth("bank-rank", [row.blood_group, row.remaining_units, row.latitude, row.longitude,
      ...rows.flatMap((entry) => [entry.id, entry.latitude, entry.longitude, ...counts(entry.stock)])
    ], { raw: true });
    if (ranked === "invalid") ensure("invalid");
    const byId = new Map(rows.map(({ stock, ...entry }) => [entry.id, entry]));
    response.json(ranked ? ranked.split(/\r?\n/).map((line) => {
      const [id, distance, ...units] = line.split("\t");
      return { ...byId.get(Number(id)), distance_km: distance === "" ? null : Number(distance), compatible_stock: compatibleRows(units) };
    }) : []);
  }));

  app.post("/api/requests/:id/bank-invitations", hospitalAccess, route(async (request, response) => {
    const bank = field(request.body?.bank_id), quantity = field(request.body?.quantity);
    await inTransaction(database, async (client) => {
      const row = await owned(client, request, true);
      const { rows: [recipient] } = await client.query(
        "SELECT id, role, is_demo FROM account WHERE id::text = $1 AND disabled_at IS NULL", [bank]
      );
      if (!recipient || !await allowed(recipient, "bank-inventory")) ensure("bank-role");
      const { rows: [existing] } = await client.query(
        "SELECT requested_units FROM bank_invitation WHERE request_id = $1 AND bank_id = $2", [row.id, recipient.id]
      );
      const verdict = await runAuth("bank-invite", [row.owner_role, recipient.role, row.status, quantity,
        row.remaining_units, existing?.requested_units, row.blood_group, ...await bankBalance(client, recipient.id)]);
      if (verdict === "repeat") return;
      ensure(verdict);
      await client.query(`
        INSERT INTO bank_invitation (request_id, bank_id, invited_by, requested_units) VALUES ($1, $2, $3, $4)
      `, [row.id, recipient.id, request.user.id, quantity]);
      await audit(client, "bank_invited", request.user, { requestId: row.id, bankId: recipient.id, quantity: Number(quantity) });
    });
    response.status(201).json({ ok: true });
  }));

  app.get(api + "/notifications", bankAccess, route(async (request, response) => {
    const result = await inTransaction(database, async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const bank = request.user.id;
      const { rows } = await client.query(`
        SELECT ${requestFields}, i.requested_units, i.contributed_units, i.invited_at, i.responded_at, i.rejected_at, i.seen_revision
          FROM bank_invitation i JOIN hospital_request r ON r.id = i.request_id
         WHERE i.bank_id = $1 ORDER BY i.invited_at DESC, i.request_id DESC
      `, [bank]);
      const requests = await withProgress(rows);
      const screen = await options(requests, await bankBalance(client, bank));
      const notifications = requests.map((row, i) => ({
        ...publicRequest(row), requested_units: row.requested_units, contributed_units: row.contributed_units,
        invited_at: row.invited_at, responded_at: row.responded_at, ...screen[i]
      }));
      return { unread: notifications.filter((row) => row.unread).length, notifications };
    });
    response.json(request.query.summary === "1" ? { unread: result.unread } : result);
  }));

  async function lockInvitation(client, request) {
    const row = await readRequest(client, request.params.id, true);
    const { rows: [invitation] } = await client.query(`
      SELECT i.requested_units, i.contributed_units, i.rejected_at, a.id, a.role, a.is_demo, a.hospital_id, a.disabled_at
        FROM bank_invitation i JOIN account a ON a.id = i.invited_by
       WHERE i.request_id = $1 AND i.bank_id = $2 FOR UPDATE OF i
    `, [row.id, request.user.id]);
    if (!invitation) throw new DonorError(404, "not-invited", "This invitation is not available to your Blood Bank.");
    if (invitation.disabled_at || !await ownsRequest(invitation, row)) {
      throw new DonorError(403, "owner", "This invitation is no longer authorized by the request owner.");
    }
    return { row, invitation };
  }

  async function markRead(client, row, bank) {
    await client.query("UPDATE bank_invitation SET seen_revision = $1 WHERE request_id = $2 AND bank_id = $3", [
      row.request_revision, row.id, bank
    ]);
  }

  app.post(api + "/notifications/:id/read", bankAccess, route(async (request, response) => {
    await inTransaction(database, async (client) => {
      const { row } = await lockInvitation(client, request);
      await markRead(client, row, request.user.id);
    });
    response.json({ ok: true });
  }));

  function decisionFields(row, actor, invitation) {
    return [row.owner_role, actor.role, row.status, row.remaining_units, invitation.requested_units,
      invitation.contributed_units, bit(invitation.rejected_at)];
  }

  app.post(api + "/notifications/:id/reject", bankAccess, route(async (request, response) => {
    await inTransaction(database, async (client) => {
      const { row, invitation } = await lockInvitation(client, request);
      const verdict = await runAuth("bank-reject", decisionFields(row, request.user, invitation));
      if (verdict === "repeat") return;
      ensure(verdict);
      await client.query(`
        UPDATE bank_invitation SET rejected_at = CURRENT_TIMESTAMP, responded_at = CURRENT_TIMESTAMP, seen_revision = $1
         WHERE request_id = $2 AND bank_id = $3
      `, [row.request_revision, row.id, request.user.id]);
      await audit(client, "bank_invitation_rejected", request.user, { requestId: row.id });
    });
    response.json({ ok: true });
  }));

  app.post(api + "/notifications/:id/transfer", bankAccess, route(async (request, response) => {
    const group = field(request.body?.blood_group).toUpperCase();
    const quantity = field(request.body?.quantity), key = field(request.body?.submission_key);
    ensure(await runAuth("bank-group", [group]));
    ensure(await runAuth("bank-key", [key]));
    const result = await inTransaction(database, async (client) => {
      const { row, invitation } = await lockInvitation(client, request);
      const bank = request.user.id;
      const { rows: [already] } = await client.query(`
        SELECT id, actual_blood_group, units FROM request_contribution
         WHERE request_id = $1 AND source_account_id = $2 AND source_kind = 'blood-bank' AND submission_key = $3
      `, [row.id, bank, key]);
      if (already) {
        const verdict = await runAuth("bank-replay", [group, quantity, already.actual_blood_group, already.units]);
        if (verdict === "repeat") return { contributionId: already.id, status: row.status };
        ensure(verdict);
      }
      const balance = await balanceForUpdate(client, bank, group);
      ensure(await runAuth("bank-transfer", [...decisionFields(row, request.user, invitation),
        row.blood_group, group, quantity, balance, key]));
      const plan = await movementPlan(client, {
        bank, group, quantity, current: balance, direction: "remove", reason: "Hospital request contribution",
        kind: "request-transfer", requestId: row.id, actor: request.user
      });
      const { rows: [{ id }] } = await client.query(`
        INSERT INTO request_contribution (request_id, source_kind, source_account_id, actual_blood_group,
          contributed_on, units, submission_key, source_name)
        SELECT $1, 'blood-bank', id, $2, $3::date, $4, $5, COALESCE(institution_name, username)
          FROM account WHERE id = $6 RETURNING request_contribution.id
      `, [row.id, group, plan.date, quantity, key, bank]);
      await applyMovement(client, { ...plan, contributionId: id });
      const updated = await client.query(`
        UPDATE hospital_request SET fulfilled_units = fulfilled_units + $1, request_revision = request_revision + 1
         WHERE id = $2 AND fulfilled_units + $1 <= units_needed AND withdrawn_at IS NULL AND status <> 'cancelled'
        RETURNING request_revision
      `, [quantity, row.id]);
      if (!updated.rowCount) ensure("closed");
      const change = await client.query(`
        UPDATE bank_invitation SET contributed_units = contributed_units + $1, responded_at = CURRENT_TIMESTAMP, seen_revision = $2
         WHERE request_id = $3 AND bank_id = $4 AND contributed_units + $1 <= requested_units AND rejected_at IS NULL
      `, [quantity, updated.rows[0].request_revision, row.id, bank]);
      if (!change.rowCount) ensure("invitation-closed");
      const next = await readRequest(client, String(row.id));
      await countFulfilment(client, row, next);
      await audit(client, "bank_contribution", request.user, { requestId: row.id, contributionId: id, group, quantity: Number(quantity) });
      return { contributionId: id, status: next.status };
    });
    response.json(result);
  }));
}
