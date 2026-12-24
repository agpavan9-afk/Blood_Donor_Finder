import { runAuth } from "./auth-engine.mjs";
import { inTransaction } from "./database.mjs";

async function resolveDate(customDate) {
  const result = await runAuth("application-date", [customDate]);
  if (result === "invalid") return null;
  const [date, today] = result.split("\t");
  if (!date || !today) throw new Error("The C calendar returned an incomplete date");
  return { date, today, custom: customDate !== null };
}

export async function applicationDate(client, lock = false) {
  const { rows: [{ custom_date }] } = await client.query(`
    SELECT to_char(custom_date, 'YYYY-MM-DD') AS custom_date FROM application_calendar WHERE id
    ${lock ? "FOR SHARE" : ""}
  `);
  const state = await resolveDate(custom_date);
  if (!state) throw new Error("The stored application date is invalid");
  return state;
}

export function installApplicationDate(app, { database, allowed, requirePermission, asyncRoute }) {
  app.get("/api/application-date", requirePermission("session"), asyncRoute(async (request, response) => {
    response.json({ ...await applicationDate(database), can_edit: await allowed(request.user, "application-date-write") });
  }));
  app.put("/api/application-date", requirePermission("application-date-write"), asyncRoute(async (request, response) => {
    const date = request.body?.date;
    const state = date === null || (typeof date === "string" && date) ? await resolveDate(date) : null;
    if (!state) return response.status(400).json({ error: "Enter a valid calendar date or reset to today." });
    await inTransaction(database, async (client) => {
      await client.query("UPDATE application_calendar SET custom_date = $1::date WHERE id", [date]);
      await client.query("INSERT INTO audit_event (event_type, details) VALUES ('application_date_updated', $1)", [
        JSON.stringify({ actorId: request.user.id, customDate: date })
      ]);
    });
    response.json({ ...state, can_edit: true });
  }));
}
