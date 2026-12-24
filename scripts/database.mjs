import { readFile } from "node:fs/promises";

import { createDatabase, inTransaction, loadLocalEnvironment, logDatabaseError } from "../service/database.mjs";
import { seedBengaluru } from "./bengaluru-seed.mjs";

async function migrate(pool) {
  const migrations = [[1, "001-initial.sql"], [2, "002-accounts.sql"], [3, "003-donor-management.sql"], [4, "004-blood-requests.sql"], [5, "005-bank-inventory.sql"], [6, "006-bengaluru.sql"], [7, "007-application-date-and-campaigns.sql"], [8, "008-admin-records-and-location.sql"]];
  await inTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('blood_donor_finder:migrate'), hashtext(current_schema()))");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migration (version INTEGER PRIMARY KEY)");
    const { rows } = await client.query("SELECT version FROM schema_migration");
    const applied = new Set(rows.map((row) => row.version));
    for (const [version, filename] of migrations) {
      if (applied.has(version)) continue;
      const sql = await readFile(new URL(`../service/migrations/${filename}`, import.meta.url), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO schema_migration (version) VALUES ($1)", [version]);
    }
  });
  console.log("PostgreSQL migrations are up to date.");
}

const command = process.argv[2];
if (!["check", "migrate", "seed"].includes(command)) {
  console.error("Run npm run db:check, npm run db:migrate, or npm run db:seed.");
  process.exit(1);
}

let database;
try {
  loadLocalEnvironment();
  database = createDatabase(process.env.DATABASE_URL);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

try {
  if (command === "check") {
    await database.query("SELECT 1");
    console.log("PostgreSQL connection succeeded with verified TLS.");
  } else if (command === "migrate") await migrate(database);
  else if (process.env.LOCAL_DEMO_MODE === "1") {
    const count = await seedBengaluru(database);
    console.log(`Bengaluru demo seed complete. Inserted ${count} accounts.`);
  } else {
    console.log("Demo seed skipped. Enable LOCAL_DEMO_MODE=1 to populate the Bengaluru fixtures.");
  }
} catch (error) {
  const message = command === "seed" && error.code === "42P01"
    ? "Seed requires an initialized database. Run npm run db:migrate first"
    : `PostgreSQL ${command} failed. Check DATABASE_URL, connectivity, and role permissions`;
  logDatabaseError(message, error);
  process.exitCode = 1;
} finally {
  await database.end();
}
