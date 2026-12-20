import { applicationDate } from "./application-date.mjs";
import { runAuth } from "./auth-engine.mjs";
import { applyMovement, movementPlan } from "./banks.mjs";
import { inTransaction } from "./database.mjs";
import { DonorError, lockDonor } from "./donors.mjs";

const missing = (record) => new DonorError(404, "not-found", record + " not found.");

export function installAdminRecords(app, { database, requirePermission, asyncRoute }) {
  const admin = requirePermission("admin");
  const route = (handler) => asyncRoute(async (request, response) => {
    try { await handler(request, response); }
    catch (error) {
      if (!(error instanceof DonorError)) throw error;
      response.status(error.status).json({ error: error.message, code: error.code });
    }
  });

  async function confirm(request) {
    const value = request.body?.confirmation;
    const result = await runAuth("admin-delete-confirm", [request.params.id, typeof value === "string" ? value : ""]);
    if (result !== "ok") throw new DonorError(400, result, result === "id" ? "Invalid record number." : "Confirm this permanent deletion.");
  }

  async function snapshot(client, actor, event, details) {
    await client.query("INSERT INTO audit_event (event_type, details) VALUES ($1, $2)", [
      event, JSON.stringify({ actorId: actor.id, actor: actor.username, ...details })
    ]);
  }

  app.delete("/api/requests/:id", admin, route(async (request, response) => {
    await confirm(request);
    const id = request.params.id;
    await inTransaction(database, async (client) => {
      const { rows: [record] } = await client.query("SELECT to_jsonb(r) AS request FROM hospital_request r WHERE id = $1 FOR UPDATE", [id]);
      if (!record) throw missing("Request");
      const { rows: [dependents] } = await client.query(`
        SELECT (SELECT jsonb_agg(n) FROM request_response n WHERE n.request_id = $1) AS responses,
          (SELECT jsonb_agg(i) FROM bank_invitation i WHERE i.request_id = $1) AS invitations,
          (SELECT jsonb_agg(c) FROM request_contribution c WHERE c.request_id = $1) AS contributions,
          (SELECT jsonb_agg(a) FROM contribution_annotation a JOIN request_contribution c ON c.id = a.contribution_id
            WHERE c.request_id = $1) AS annotations
      `, [id]);
      await snapshot(client, request.user, "admin_request_deleted", { ...record, ...dependents });
      await client.query(`
        UPDATE bank_stock_transaction SET removed_request_id = request_id, request_id = NULL,
          removed_contribution_id = COALESCE(contribution_id, removed_contribution_id), contribution_id = NULL
        WHERE request_id = $1
      `, [id]);
      await client.query("DELETE FROM contribution_annotation WHERE contribution_id IN (SELECT id FROM request_contribution WHERE request_id = $1)", [id]);
      await client.query("DELETE FROM request_contribution WHERE request_id = $1", [id]);
      await client.query("DELETE FROM request_response WHERE request_id = $1", [id]);
      await client.query("DELETE FROM bank_invitation WHERE request_id = $1", [id]);
      await client.query("DELETE FROM hospital_request WHERE id = $1", [id]);
    });
    response.json({ ok: true });
  }));

  app.delete("/api/donor-management/:ref/donations/:id", admin, route(async (request, response) => {
    await confirm(request);
    const { id, ref } = request.params;
    await inTransaction(database, async (client) => {
      const { date } = await applicationDate(client, true);
      const { rows: [link] } = await client.query("SELECT request_id FROM request_contribution WHERE donation_id = $1 AND donor_ref = $2", [id, ref]);
      // Match the order used by contribution recording. The link can disappear while the request lock is acquired.
      const { rows: [requestRow] } = link ? await client.query(`
        SELECT id, fulfilled_units, to_char(activity_on, 'YYYY-MM-DD') AS activity_on
          FROM hospital_request WHERE id = $1 FOR UPDATE
      `, [link.request_id]) : { rows: [] };
      await lockDonor(client, ref, true);
      const { rows: [{ donation } = {}] } = await client.query(
        "SELECT to_jsonb(d) AS donation FROM donor_donation d WHERE id = $1 AND donor_ref = $2 FOR UPDATE", [id, ref]
      );
      if (!donation) throw missing("Donation");
      const { rows: [{ contribution } = {}] } = await client.query(
        "SELECT to_jsonb(c) AS contribution FROM request_contribution c WHERE donation_id = $1", [id]
      );
      const { rows: [credit] } = await client.query(`
        SELECT id, bank_id, blood_group FROM bank_stock_transaction WHERE donation_id = $1 AND kind = 'donor-credit'
      `, [id]);
      let unitsAfter = null;
      let annotations = [];
      if (contribution) {
        const [verdict, units] = (await runAuth("admin-donation-reconcile", [
          requestRow?.fulfilled_units, contribution.source_kind, contribution.units, date, requestRow?.activity_on
        ])).split("\t");
        if (verdict !== "ok") throw new DonorError(409, verdict, verdict === "chronology"
          ? "Move the application date forward to the request's latest activity before deleting this donation."
          : "This donation cannot be reconciled with its linked request.");
        unitsAfter = Number(units);
        ({ rows: annotations } = await client.query("SELECT * FROM contribution_annotation WHERE contribution_id = $1", [contribution.id]));
      }
      if (credit) {
        const plan = await movementPlan(client, { bank: credit.bank_id, group: credit.blood_group,
          actor: request.user, direction: "remove", quantity: 1, kind: "donor-credit-reversal", today: date,
          reason: "Compensating adjustment for deleted donation", reversesId: credit.id });
        await applyMovement(client, plan);
        await client.query(`
          UPDATE bank_stock_transaction SET removed_donation_id = donation_id, donation_id = NULL,
            removed_contribution_id = COALESCE(contribution_id, removed_contribution_id), contribution_id = NULL WHERE id = $1
        `, [credit.id]);
      }
      if (contribution) {
        await client.query("DELETE FROM contribution_annotation WHERE contribution_id = $1", [contribution.id]);
        await client.query("DELETE FROM request_contribution WHERE id = $1", [contribution.id]);
        await client.query(`
          UPDATE hospital_request SET fulfilled_units = $2, activity_on = $3::date, request_revision = request_revision + 1 WHERE id = $1
        `, [requestRow.id, unitsAfter, date]);
        await client.query(`
          UPDATE request_response SET decision = NULL, responded_at = NULL, responded_on = NULL, seen_revision = NULL
            WHERE request_id = $1 AND donor_ref = $2 AND decision = 'accepted'
        `, [requestRow.id, ref]);
      }
      await snapshot(client, request.user, "admin_donation_deleted", { donation, contribution, annotations, credit,
        requestUnitsBefore: requestRow?.fulfilled_units, requestUnitsAfter: unitsAfter });
      await client.query("DELETE FROM donor_donation WHERE id = $1", [id]);
      await client.query("UPDATE donor SET last_donation = (SELECT MAX(donation_date) FROM donor_donation WHERE donor_ref = $1) WHERE ref = $1", [ref]);
    });
    response.json({ ok: true });
  }));
}
