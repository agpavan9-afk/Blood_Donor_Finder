import path from "node:path";
import { access } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import express from "express";

import { createDatabase, inTransaction, loadLocalEnvironment, logDatabaseError } from "./database.mjs";
import { installAuth } from "./auth.mjs";
import { authBinary, runAuth } from "./auth-engine.mjs";
import { installDonors, summaries } from "./donors.mjs";
import { installRequests } from "./requests.mjs";
import { installAdmin } from "./admin.mjs";
import { installAdminRecords } from "./admin-records.mjs";
import { applicationDate, installApplicationDate } from "./application-date.mjs";

let database;
try {
  loadLocalEnvironment();
  database = createDatabase(process.env.DATABASE_URL);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const serviceDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(serviceDirectory, "..");
const parsedPort = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
  throw new Error("PORT must be an integer from 1 to 65535");
}

const PORT = parsedPort;
const HOST = process.env.HOST || "127.0.0.1";
const DEMO_MODE = process.env.LOCAL_DEMO_MODE === "1";
if (DEMO_MODE && !["127.0.0.1", "::1", "localhost"].includes(HOST)) {
  throw new Error("Local demo mode requires a loopback HOST.");
}
const MATCHER_BINARY = path.resolve(
  projectDirectory,
  process.env.MATCHER_BINARY || (process.platform === "win32" ? "core/bdf_matcher_cli.exe" : "core/bdf_matcher_cli")
);

const BLOOD_GROUPS = Object.freeze(["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"]);
const BLOOD_GROUP_CODE = new Map(BLOOD_GROUPS.map((group, index) => [group, index]));
BLOOD_GROUP_CODE.set("ALL", BLOOD_GROUPS.length);
const HOSPITALS = Object.freeze([
  { id: 1, name: "Bengaluru Pilot Hospital – Central", city: "Bengaluru", latitude: 12.9634, longitude: 77.5739 },
  { id: 2, name: "Bengaluru Pilot Hospital – South", city: "Bengaluru", latitude: 12.9299, longitude: 77.5908 },
  { id: 3, name: "Bengaluru Pilot Hospital – East", city: "Bengaluru", latitude: 12.9784, longitude: 77.6408 }
]);

function asyncRoute(handler) {
  return (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);
}

function validDonorRef(ref) {
  return typeof ref === "string" && /^D\d{3,15}$/.test(ref);
}

function publicDonor(row) {
  return { ref: row.ref, name: row.name, blood_group: row.blood_group, city: row.city, available: row.available };
}

function numericDonorReference(ref) {
  return Number(ref.slice(1));
}

function parseMatcherOutput(stdout, donorRefs) {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  return trimmed.split(/\r?\n/).map((line) => {
    const fields = line.split("\t");
    if (fields.length !== 4) throw new Error("The C matcher returned a malformed row");
    const [numericRef, distanceKm, etaMinutes, score] = fields;
    const ref = donorRefs.get(numericRef);
    const parsed = { donorRef: ref, distanceKm: Number(distanceKm), etaMinutes: Number(etaMinutes), score: Number(score) };
    if (!ref || !Number.isFinite(parsed.distanceKm) || !Number.isFinite(parsed.etaMinutes) || !Number.isFinite(parsed.score)) {
      throw new Error("The C matcher returned invalid data");
    }
    return parsed;
  });
}

async function runMatcher(requestRecord, donors) {
  await access(MATCHER_BINARY);
  const now = Math.floor(Date.now() / 1000);
  const donorRefs = new Map();
  const lines = [[
    BLOOD_GROUP_CODE.get(requestRecord.blood_group),
    requestRecord.latitude,
    requestRecord.longitude,
    75,
    90,
    now,
    90 * 24 * 60 * 60,
    30 * 24 * 60 * 60,
    15 * 60,
    0.6
  ].join("\t")];

  for (const donor of donors) {
    const numericRef = numericDonorReference(donor.ref);
    donorRefs.set(String(numericRef), donor.ref);
    lines.push([
      numericRef,
      BLOOD_GROUP_CODE.get(donor.blood_group),
      donor.latitude,
      donor.longitude,
      donor.eta_minutes,
      donor.consent_current,
      donor.available,
      donor.blood_group_verified,
      donor.profile_active,
      donor.consent_checked_at,
      donor.availability_checked_at,
      // The demo has no routing provider, so its clearly labelled fixture ETA is refreshed here.
      now
    ].join("\t"));
  }

  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    delete env.TEST_DATABASE_URL;
    const child = spawn(MATCHER_BINARY, [], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill();
      if (!settled) {
        settled = true;
        reject(new Error("The C matcher timed out"));
      }
    }, 5000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 1_000_000) child.kill();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 32_000) child.kill();
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new Error(`The C matcher failed${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
        return;
      }
      try {
        resolve(parseMatcherOutput(stdout, donorRefs));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(`${lines.join("\n")}\n`);
  });
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb", strict: true }));
app.use((request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:* http://localhost:*"
  );
  next();
});

const requestBuckets = new Map();
app.use("/api", (request, response, next) => {
  const now = Date.now();
  const key = request.ip;
  const prior = requestBuckets.get(key);
  const bucket = !prior || now - prior.startedAt >= 60_000 ? { startedAt: now, count: 0 } : prior;
  bucket.count += 1;
  requestBuckets.set(key, bucket);
  if (bucket.count > 120) {
    response.status(429).json({ error: "Too many requests. Please wait and try again." });
    return;
  }
  next();
});

app.get("/api/health", (request, response) => {
  response.json({ status: "ok", database: "postgresql", matcher: "c", syntheticData: true });
});
app.get("/donor-management.js", (request, response) => response.sendFile(path.join(serviceDirectory, "donor-management.js")));
app.get("/request-management.js", (request, response) => response.sendFile(path.join(serviceDirectory, "request-management.js")));
app.get("/bank-management.js", (request, response) => response.sendFile(path.join(serviceDirectory, "bank-management.js")));
app.get("/status.js", (request, response) => response.sendFile(path.join(serviceDirectory, "status.js")));
app.get("/workspace.css", (request, response) => response.sendFile(path.join(serviceDirectory, "workspace.css")));
app.get("/presentation.js", (request, response) => response.sendFile(path.join(serviceDirectory, "presentation.js")));
app.get("/location-map.js", (request, response) => response.sendFile(path.join(serviceDirectory, "location-map.js")));
app.get("/admin-management.js", (request, response) => response.sendFile(path.join(serviceDirectory, "admin-management.js")));
for (const asset of ["leaflet.js", "leaflet.css"]) {
  app.get("/" + asset, (request, response) => response.sendFile(path.join(projectDirectory, "node_modules", "leaflet", "dist", asset)));
}
const { allowed, requirePermission } = installAuth(app, {
  database,
  demoMode: DEMO_MODE,
  sendPage: (request, response) => response.sendFile(path.join(serviceDirectory, "index.html")),
  asyncRoute
});
const hospitalAccess = requirePermission("hospital");
const donorProfileAccess = requirePermission("donor-profile", (request) => [request.user.donor_ref, request.params.ref]);
installApplicationDate(app, { database, allowed, requirePermission, asyncRoute });
installDonors(app, { database, allowed, requirePermission, asyncRoute, hospitals: HOSPITALS });
installRequests(app, { database, allowed, requirePermission, asyncRoute, hospitals: HOSPITALS, runMatcher, demoMode: DEMO_MODE });
installAdmin(app, { database, asyncRoute, requirePermission });
installAdminRecords(app, { database, asyncRoute, requirePermission });

app.get("/api/blood-groups", hospitalAccess, (request, response) => response.json(BLOOD_GROUPS));
app.get("/api/hospitals", hospitalAccess, asyncRoute(async (request, response) => {
  const { rows: [account] } = await database.query(`
    SELECT id, institution_name AS name, institution_address AS city, institution_latitude AS latitude,
           institution_longitude AS longitude FROM account WHERE id = $1`, [request.user.id]);
  response.json(account.name ? [account] : HOSPITALS.filter((hospital) => hospital.id === request.user.hospital_id));
}));

app.get("/api/donors", requirePermission("directory"), asyncRoute(async (request, response) => {
  const rows = await summaries(database, "", request.user.donor_ref);
  response.json(rows.map(publicDonor));
}));

app.get("/api/donors/:ref", donorProfileAccess, asyncRoute(async (request, response) => {
  if (!validDonorRef(request.params.ref)) {
    response.status(400).json({ error: "Invalid donor reference." });
    return;
  }
  const [row] = await summaries(database, "", request.params.ref);
  if (!row) {
    response.status(404).json({ error: "Donor not found." });
    return;
  }
  response.json(publicDonor(row));
}));

app.put("/api/donors/:ref/availability", donorProfileAccess, asyncRoute(async (request, response) => {
  if (!validDonorRef(request.params.ref)) {
    response.status(400).json({ error: "Invalid donor reference." });
    return;
  }
  const input = request.body?.available;
  if (await runAuth("donor-flag", [typeof input === "number" ? input : ""]) !== "ok") {
    response.status(400).json({ error: "Availability must be 0 or 1." });
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const { ref } = request.params;
  const { available } = request.body;
  const updated = await inTransaction(database, async (client) => {
    const { date } = await applicationDate(client, true);
    const result = await client.query(
      "UPDATE donor SET available = $1, availability_checked_at = $2 WHERE ref = $3 AND deactivated_at IS NULL", [available, now, ref]
    );
    if (result.rowCount === 0) return null;

    await client.query("INSERT INTO audit_event (event_type, details) VALUES ('availability_updated', $1)", [
      JSON.stringify({ donorRef: ref, available })
    ]);
    return (await summaries(client, "", ref, date))[0];
  });
  if (!updated) {
    response.status(404).json({ error: "Donor not found." });
    return;
  }
  response.json({ donorRef: ref, available: updated.available, availability_preference: available });
}));

app.get("/api/staff/notifications/:staffId", hospitalAccess, (request, response) => response.json([]));

app.use("/api", (request, response) => response.status(404).json({ error: "API route not found." }));
app.use((error, request, response, next) => {
  if (response.headersSent) return next(error);
  if (error?.type === "entity.parse.failed") {
    response.status(400).json({ error: "Request body must contain valid JSON." });
    return;
  }
  if (error?.code === "AUTH_BUSY") return response.status(503).json({ error: "Sign-in service is busy. Try again shortly." });
  const matcherUnavailable = error?.code === "ENOENT" && error?.path === MATCHER_BINARY;
  if (matcherUnavailable) {
    response.status(503).json({ error: "The C matching engine is not built. Run npm run build:c, then try again." });
    return;
  }
  logDatabaseError("The service could not complete a request", error);
  response.status(500).json({ error: "The service could not complete the request." });
});

try {
  await access(authBinary);
  await database.query("SELECT 1 FROM account_session CROSS JOIN contribution_annotation CROSS JOIN application_calendar CROSS JOIN bank_stock_transaction b WHERE b.reverses_transaction_id IS NULL LIMIT 0");
} catch (error) {
  const message = error.code === "ENOENT" ? "Build the C authentication helper with npm run build:c" : error.code === "42P01"
    ? "PostgreSQL schema is missing. Run npm run db:migrate and npm run db:seed"
    : "Could not connect to PostgreSQL. Check DATABASE_URL, connectivity, and role permissions";
  logDatabaseError(message, error);
  await database.end();
  process.exit(1);
}

const server = app.listen(PORT, HOST, () => {
  console.log(`Blood Donor Finder listening on http://${HOST}:${PORT}`);
  console.log("Synthetic demonstration data only — do not enter real donor or patient information.");
});

async function shutdown(signal) {
  console.log(`\n${signal} received; closing the local service.`);
  server.close(async () => {
    await database.end();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
