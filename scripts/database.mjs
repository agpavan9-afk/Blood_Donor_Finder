import { readFile } from "node:fs/promises";

import { createDatabase, inTransaction, loadLocalEnvironment, logDatabaseError } from "../service/database.mjs";
import { isVerifier, runAuth } from "../service/auth-engine.mjs";

const DEMO_DONORS = [
  ["D001", "Aisha Khan", "A+", 12.9716, 77.5946, 18, 1],
  ["D002", "Rohan Patel", "O-", 12.9352, 77.6245, 25, 1],
  ["D003", "Meera Singh", "B+", 12.9101, 77.6100, 30, 0],
  ["D004", "Kavita Rao", "AB+", 12.9500, 77.6200, 22, 1],
  ["D005", "Sanjay Kumar", "A-", 12.9600, 77.5900, 16, 1],
  ["D006", "Lina Liu", "O+", 12.9450, 77.6050, 21, 1],
  ["D007", "Arun Das", "B-", 12.9300, 77.5800, 24, 0],
  ["D008", "Priya Nair", "AB-", 12.9750, 77.6300, 26, 1],
  ["D009", "Vikram Shah", "A+", 12.9400, 77.6100, 23, 1],
  ["D010", "Neha Joshi", "O-", 12.9505, 77.5950, 17, 1],
  ["D011", "Rita Patel", "B+", 12.9250, 77.5850, 29, 1],
  ["D012", "Siddharth Verma", "AB+", 12.9605, 77.6105, 19, 0],
  ["D013", "Anita Ghosh", "A-", 12.9700, 77.6000, 15, 1],
  ["D014", "Manoj Kulkarni", "O+", 12.9355, 77.6175, 27, 1],
  ["D015", "Fatima Begum", "B-", 12.9455, 77.5955, 20, 1],
  ["D016", "Rahul Singh", "AB-", 12.9520, 77.6200, 21, 1],
  ["D017", "Shweta Desai", "A+", 12.9380, 77.5880, 28, 1],
  ["D018", "Kiran Rao", "O-", 12.9602, 77.6032, 18, 0],
  ["D019", "Anil Mehta", "B+", 12.9702, 77.6272, 24, 1],
  ["D020", "Jyoti Sharma", "AB+", 12.9285, 77.5795, 31, 1]
];

async function migrate(pool) {
  const migrations = [[1, "001-initial.sql"], [2, "002-accounts.sql"], [3, "003-donor-management.sql"], [4, "004-blood-requests.sql"], [5, "005-bank-inventory.sql"]];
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

async function seed(pool) {
  const now = Math.floor(Date.now() / 1000);
  const inserted = await inTransaction(pool, async (client) => {
    let count = 0;
    for (const donor of DEMO_DONORS) {
      const result = await client.query(`
        INSERT INTO donor (
          ref, name, blood_group, city, latitude, longitude, eta_minutes, available,
          consent_checked_at, availability_checked_at, eta_checked_at, verified
        ) VALUES ($1, $2, $3, 'Bengaluru', $4, $5, $6, $7, $8, $8, $8, true)
        ON CONFLICT (ref) DO NOTHING
      `, [...donor, now]);
      count += result.rowCount;
    }
    return count;
  });
  console.log(`Inserted ${inserted} synthetic donor fixtures.`);
  if (process.env.LOCAL_DEMO_MODE === "1") await seedDemoAccounts(pool);
}

async function seedDemoAccounts(pool) {
  const fixtures = [
    ["donor1", "donor", "D001", null], ["donor2", "donor", "D002", null],
    ["central.staff", "hospital", null, 1], ["south.staff", "hospital", null, 2], ["east.staff", "hospital", null, 3],
    ["bloodbank.demo", "blood-bank", null, null], ["admin", "admin", null, null]
  ];
  const { rows } = await pool.query("SELECT lower(username COLLATE \"C\") AS username FROM account");
  const existing = new Set(rows.map((row) => row.username));
  const accounts = [];
  for (const [username, role, donorRef, hospitalId] of fixtures) {
    if (existing.has(username)) continue;
    const hash = await runAuth("hash", [role === "admin" ? "admin" : process.env.DEMO_LOGIN_PASSWORD]);
    if (!isVerifier(hash)) throw new Error("Could not hash the demonstration credential");
    accounts.push([username, hash, role, donorRef, hospitalId]);
  }
  const inserted = await inTransaction(pool, async (client) => {
    let count = 0;
    for (const account of accounts) {
      const result = await client.query(`
        INSERT INTO account (username, password_hash, role, donor_ref, hospital_id, verified, is_demo)
        VALUES ($1, $2, $3, $4, $5, COALESCE((SELECT verified FROM donor WHERE ref = $4), true), true)
        ON CONFLICT DO NOTHING
      `, account);
      count += result.rowCount;
    }
    return count;
  });
  console.log(`Inserted ${inserted} local demonstration accounts.`);
}

const command = process.argv[2];
if (command !== "migrate" && command !== "seed") {
  console.error("Run npm run db:migrate or npm run db:seed.");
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
  await (command === "migrate" ? migrate(database) : seed(database));
} catch (error) {
  const message = command === "seed" && error.code === "42P01"
    ? "Seed requires an initialized database. Run npm run db:migrate first"
    : `PostgreSQL ${command} failed. Check DATABASE_URL, connectivity, and role permissions`;
  logDatabaseError(message, error);
  process.exitCode = 1;
} finally {
  await database.end();
}
