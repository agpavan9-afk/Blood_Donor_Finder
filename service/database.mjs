import path from "node:path";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

import pg from "pg";

const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".env");

export function loadLocalEnvironment() {
  try {
    loadEnvFile(envFile);
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("Could not read the local .env file.");
  }
}

export function logDatabaseError(message, error) {
  if (error?.code === "ENOTFOUND" || error?.code === "EAI_AGAIN") {
    console.error(`PostgreSQL hostname lookup failed (${error.code}). Check the network and copy the current connection string for the intended branch and database from Neon Console → Connect into .env. A DATABASE_URL set in PowerShell takes precedence.`);
    return;
  }
  const code = typeof error?.code === "string" && /^[A-Z0-9_]{2,40}$/.test(error.code) ? ` (${error.code})` : "";
  console.error(`${message}${code}.`);
}

export function createDatabase(connectionString) {
  if (!connectionString) throw new Error("Set DATABASE_URL to the PostgreSQL connection URL.");

  let config;
  try {
    const url = new URL(connectionString);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.username || url.pathname.length < 2) {
      throw new Error();
    }
    config = {
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port || 5432),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.slice(1)),
      options: url.searchParams.get("options") ?? undefined
    };
  } catch {
    throw new Error("DATABASE_URL must be a PostgreSQL URL with a host, role, and database.");
  }

  // Passing connection fields explicitly keeps URL parameters from overriding TLS verification.
  const pool = new pg.Pool({
    ...config,
    ssl: { rejectUnauthorized: true },
    enableChannelBinding: true,
    max: 5,
    connectionTimeoutMillis: 10_000
  });
  pool.on("error", (error) => logDatabaseError("Idle PostgreSQL connection failed", error));
  return pool;
}

export async function inTransaction(pool, operation) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
