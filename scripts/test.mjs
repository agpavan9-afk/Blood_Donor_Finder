import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

import { createDatabase, loadLocalEnvironment, logDatabaseError } from "../service/database.mjs";
import { isVerifier, runAuth } from "../service/auth-engine.mjs";
import { seedLegacyTestFixtures } from "./legacy-test-fixtures.mjs";

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const executableSuffix = process.platform === "win32" ? ".exe" : "";
const matcherPath = path.join(projectDirectory, "core", `bdf_matcher_cli${executableSuffix}`);
const demoPath = path.join(projectDirectory, `blood_donor_finder${executableSuffix}`);
const demoPassword = "BloodLinkDemo!2026";
const registeredDonor = { username: "test.donor", password: "Synthetic long passphrase", name: "Synthetic Profile", city: "Bengaluru", blood_group: "A+" };

function runExecutable(executable, argumentsList = [], input = "") {
  return spawnSync(executable, argumentsList, {
    cwd: projectDirectory,
    input,
    encoding: "utf8",
    windowsHide: true
  });
}

async function availablePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => probe.close(resolve));
  assert.ok(port > 0, "Could not reserve a local test port");
  return port;
}

async function waitForHealth(baseUrl, serverProcess, logs) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null || !serverProcess.pid) {
      throw new Error(`Test service exited early.\n${logs.join("")}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return response.json();
    } catch {
      // The service may still be connecting to PostgreSQL.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for the test service.\n${logs.join("")}`);
}

function testMatcherCli() {
  const now = Math.floor(Date.now() / 1000);
  const request = `3\t12.9600\t77.5900\t75\t90\t${now}\t86400\t3600\t1800\t0.6`;
  const donors = [
    `101\t0\t12.9610\t77.5910\t18\t1\t1\t1\t1\t${now}\t${now}\t${now}`,
    `102\t4\t12.9620\t77.5920\t10\t1\t1\t1\t1\t${now}\t${now}\t${now}`,
    `103\t3\t12.9630\t77.5930\t25\t1\t1\t1\t1\t${now}\t${now - 7200}\t${now}`,
    `104\t2\t12.9700\t77.6000\t15\t1\t1\t1\t1\t${now}\t${now}\t${now}`
  ];
  const ranked = runExecutable(matcherPath, [], `${request}\n${donors.join("\n")}\n`);
  assert.equal(ranked.status, 0, ranked.stderr);
  assert.deepEqual(ranked.stdout.trim().split(/\r?\n/).map((line) => line.split("\t")[0]), ["104", "101"]);

  const priority = runExecutable(matcherPath, ["--priority"], "3\t1\t2\t4\t5\t6\n");
  assert.equal(priority.status, 0, priority.stderr);
  assert.equal(priority.stdout.trim(), "29.000000");

  const antimeridian = runExecutable(
    matcherPath,
    [],
    `0\t0\t179.9\t50\t90\t${now}\t86400\t3600\t1800\t0.5\n201\t0\t0\t-179.9\t15\t1\t1\t1\t1\t${now}\t${now}\t${now}\n`
  );
  assert.equal(antimeridian.status, 0, antimeridian.stderr);
  assert.match(antimeridian.stdout, /^201\t/);

  const invalid = runExecutable(
    matcherPath,
    [],
    `0\t0\t0\t50\t90\t${now}\t86400\t3600\t1800\t0.5\n-1\t0\t0\t0\t15\t1\t1\t1\t1\t${now}\t${now}\t${now}\n`
  );
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /invalid candidate input/);

  const demo = runExecutable(demoPath, [], "0\n");
  assert.equal(demo.status, 0, demo.stderr);
  assert.match(demo.stdout, /Goodbye/);
}

async function testBrowserSyntax() {
  const html = await readFile(path.join(projectDirectory, "service", "index.html"), "utf8");
  const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(inlineScript, "The UI inline script could not be found");
  new Script(inlineScript[1], { filename: "service/index.html" });
  new Script(await readFile(path.join(projectDirectory, "service", "donor-management.js"), "utf8"), { filename: "service/donor-management.js" });
  new Script(await readFile(path.join(projectDirectory, "service", "request-management.js"), "utf8"), { filename: "service/request-management.js" });
  new Script(await readFile(path.join(projectDirectory, "service", "bank-management.js"), "utf8"), { filename: "service/bank-management.js" });
  for (const file of ["presentation.js", "admin-management.js", "location-map.js", "status.js"]) {
    new Script(await readFile(path.join(projectDirectory, "service", file), "utf8"), { filename: "service/" + file });
  }
  const maps = await readFile(path.join(projectDirectory, "service", "location-map.js"), "utf8");
  assert.match(maps, /<details class="management-proposal"><summary>/, "Institution details must start collapsed");
}

async function startTestService(connectionString, demoMode = true) {
  const port = await availablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];
  const serverProcess = spawn(process.execPath, [path.join(projectDirectory, "service", "server.mjs")], {
    cwd: projectDirectory,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      LOCAL_DEMO_MODE: demoMode ? "1" : "0",
      DATABASE_URL: connectionString,
      MATCHER_BINARY: matcherPath
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  serverProcess.stdout.on("data", (chunk) => logs.push(chunk.toString()));
  serverProcess.stderr.on("data", (chunk) => logs.push(chunk.toString()));
  const stopped = new Promise((resolve) => {
    serverProcess.once("exit", resolve);
    serverProcess.once("error", (error) => {
      logs.push(`Could not start the service (${error.code}).`);
      resolve();
    });
  });

  async function stop() {
    if (serverProcess.exitCode === null && serverProcess.signalCode === null) serverProcess.kill();
    await stopped;
  }

  let sessionCookie = "";
  function http(endpoint, options = {}) {
    return fetch(`${baseUrl}${endpoint}`, {
      ...options,
      signal: AbortSignal.timeout(15_000),
      headers: { cookie: sessionCookie, ...options.headers }
    });
  }
  async function request(endpoint, options) {
    const response = await http(endpoint, options);
    return { response, body: await response.json() };
  }

  async function login(username, portal = username.startsWith("donor") ? "donor" : "organization", password = demoPassword) {
    const result = await request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password, portal })
    });
    assert.equal(result.response.status, 200);
    sessionCookie = result.response.headers.get("set-cookie").split(";")[0];
    return result.body;
  }

  try {
    const health = await waitForHealth(baseUrl, serverProcess, logs);
    assert.deepEqual(health, { status: "ok", database: "postgresql", matcher: "c", syntheticData: true });
    return { baseUrl, http, request, login, stop, session: () => sessionCookie, logs: () => logs.join("") };
  } catch (error) {
    await stop();
    throw error;
  }
}

function runDatabaseCommand(command, connectionString) {
  const result = spawnSync(process.execPath, [path.join(projectDirectory, "scripts", "database.mjs"), command], {
    cwd: projectDirectory,
    env: { ...process.env, DATABASE_URL: connectionString, LOCAL_DEMO_MODE: "1", DEMO_LOGIN_PASSWORD: demoPassword },
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000
  });
  assert.equal(result.status, 0, `Database ${command} failed.\n${result.stdout}${result.stderr}`);
}

function jsonPost(body) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function testAuthEngine() {
  const verifier = await runAuth("hash", [registeredDonor.password]);
  assert.ok(isVerifier(verifier));
  assert.notEqual(verifier, await runAuth("hash", [registeredDonor.password]));
  assert.match(await runAuth("login", [registeredDonor.password, verifier, "donor", "donor", "0", "0"]), /^[0-9a-f]{64}$/);
  assert.equal(await runAuth("login", ["wrong", verifier, "donor", "donor", "0", "0"]), "denied");
  assert.equal(await runAuth("login", [registeredDonor.password, verifier, "organization", "donor", "0", "0"]), "denied");
  assert.equal(await runAuth("access", ["hospital", "0", "0", "hospital-record", "1", "2"]), "denied");
  assert.equal(await runAuth("access", ["blood-bank", "0", "0", "hospital", "", ""]), "denied");
  const seeded = await runAuth("hash", ["Bengaluru-stjohns-26!"]);
  assert.equal(await runAuth("demo", [seeded, "1", "stjohns", "stjohns"]), "Bengaluru-stjohns-26!");
  assert.equal(await runAuth("demo", [seeded, "1", "stjohns"]), "Bengaluru-stjohns-26!");
  assert.equal(await runAuth("demo", [seeded, "0", "stjohns", "stjohns"]), "");
  const fresh = await runAuth("hash", ["Bengaluru-new.demo.hospital-26!"]);
  assert.equal(await runAuth("demo", [fresh, "1", "new.demo.hospital", "new.demo.hospital"]), "Bengaluru-new.demo.hospital-26!");
  assert.equal(await runAuth("demo", [fresh, "1", "", "new.demo.hospital"]), "Bengaluru-new.demo.hospital-26!");
  assert.equal(await runAuth("demo", [await runAuth("hash", [demoPassword]), "1", "", "bank.temporary"]), demoPassword);
  assert.equal(await runAuth("demo", [verifier, "1", "", "test.donor"]), "");
  assert.equal(await runAuth("demo", [verifier, "1", "test.donor", "test.donor"]), "");
}

function offsetDate(date, days) {
  return new Date(Date.parse(date + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);
}

async function testEligibilityEngine() {
  const summarize = async (today, gender, previous, reason = "", born = "1990-01-01") => {
    const output = await runAuth("donor-summary", ["", today, gender, born, previous, reason, "D001", "Donor", "Bengaluru", 1], { raw: true });
    return output.split("\t");
  };
  for (const [gender, interval] of [["male", 90], ["female", 120]]) {
    const previous = "2024-02-29";
    const due = offsetDate(previous, interval);
    assert.deepEqual((await summarize(offsetDate(due, -1), gender, previous)).slice(2, 6), ["ineligible", "1", due, "interval"]);
    assert.deepEqual((await summarize(due, gender, previous)).slice(2, 6), ["eligible", "0", due, ""]);
    assert.equal((await summarize(due, gender, previous, "Medical restriction"))[2], "ineligible");
  }
  assert.equal((await summarize("2026-12-17", "female", ""))[2], "eligible");
  assert.equal((await summarize("2026-12-17", "", ""))[2], "unknown");
  assert.equal((await summarize("2026-12-17", "male", "2024-02-30"))[2], "unknown");
  assert.equal((await summarize("2026-12-17", "male", "", "", ""))[2], "unknown");
}

async function testDonorManagement(hospital, bank, database, connectionString) {
  const request = (portal, url, method, body = {}) => portal.request(url, { ...jsonPost(body), method });
  const root = "/api/donor-management";
  const { rows: [{ today }] } = await database.query("SELECT to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS today");
  const date = (daysAgo) => offsetDate(today, -daysAgo);
  let donorClient = await startTestService(connectionString);
  try {
    await hospital.login("central.staff");
    await bank.login("bloodbank.demo");
    assert.equal((await hospital.request(root + "/D001")).body.verified, true);
    assert.equal((await hospital.request(root + "/D003")).body.history[0].date, "2024-01-20");
    const profile = {
      username: "phase2.donor", password: "Temporary donor passphrase", name: "Phase Two Donor", city: "Bengaluru",
      blood_group: "O+", gender: "male", birth_date: "1995-06-15", email: "phase2@example.test", mobile: "+919999999999", address: "Sample road"
    };
    const created = await request(bank, root, "POST", profile);
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    const ref = created.body.ref;
    const record = root + "/" + ref;
    const detail = async (portal = hospital) => (await portal.request(record)).body;
    assert.equal((await hospital.request(root + "?q=pHASE%20tWO")).body[0].ref, ref);
    assert.equal((await detail()).eligibility, "eligible");
    assert.equal((await detail()).verified, false);
    await donorClient.login(profile.username, "donor", profile.password);
    assert.equal((await donorClient.request(root + "/D001")).response.status, 403);
    assert.equal((await request(donorClient, record + "/contact", "PATCH", { name: "Forbidden" })).response.status, 400);
    assert.equal((await request(donorClient, record + "/restriction", "PUT", { reason: "" })).response.status, 403);
    assert.equal((await request(donorClient, root, "POST", profile)).response.status, 403);
    assert.equal((await request(donorClient, record + "/contact", "PATCH", { mobile: "bad" })).response.status, 400);
    assert.equal((await request(donorClient, record + "/contact", "PATCH", { address: "New address" })).response.status, 200);
    assert.equal((await detail(bank)).address, "New address");
    assert.equal((await request(donorClient, "/api/donors/" + ref + "/availability", "PUT", { available: 1 })).response.status, 200);
    assert.equal((await request(bank, record + "/verification", "PUT", { verified: true })).response.status, 200);
    assert.equal((await detail()).available, 1);
    assert.equal((await detail()).verified, true);

    for (const invalid of ["2026-02-30", date(-1), "1990-01-01"]) {
      assert.equal((await request(donorClient, record + "/donations", "POST", { date: invalid })).response.status, 400);
    }
    const first = await request(donorClient, record + "/donations", "POST", { date: date(89) });
    assert.equal(first.response.status, 201);
    assert.equal((await detail()).waiting_days, 1);
    assert.equal((await request(bank, record + "/donations", "POST", { date: date(89) })).response.status, 409);
    assert.equal((await request(bank, record + "/donations", "POST", { date: date(90) })).response.status, 400);
    assert.equal((await request(bank, record + "/restriction", "PUT", { reason: "Temporary medical restriction" })).response.status, 200);
    assert.deepEqual((await detail()).reasons, ["interval", "restricted"]);
    assert.equal((await request(hospital, record + "/restriction", "PUT", { reason: "" })).response.status, 200);
    assert.equal((await detail(bank)).eligibility, "ineligible");
    assert.equal((await request(hospital, record + "/donations", "POST", { date: today, override: true })).response.status, 400);
    const firstUrl = record + "/donations/" + first.body.id;
    assert.equal((await request(donorClient, firstUrl, "PATCH", { date: date(120), reason: "Correction" })).response.status, 403);
    assert.equal((await request(bank, firstUrl, "PATCH", { date: date(90), reason: "Corrected source record" })).response.status, 200);
    assert.equal((await detail()).eligibility, "eligible");
    const second = await request(hospital, record + "/donations", "POST", { date: today });
    assert.equal(second.response.status, 201);
    assert.equal((await request(bank, firstUrl, "PATCH", { date: date(89), reason: "Too close to next record" })).response.status, 400);
    const history = (await detail()).history;
    assert.deepEqual(history.map((row) => row.date), [today, date(90)]);
    assert.equal(history[0].institution.includes("Central"), true);
    assert.equal(history[1].corrected_by, "bloodbank.demo");

    const propose = (portal, body) => request(portal, record + "/proposals", "POST", body);
    const decide = (portal, id, decision) => request(portal, record + "/proposals/" + id, "PATCH", { decision });
    assert.equal((await propose(bank, { gender: "female" })).response.status, 409);
    const proposal = (await propose(bank, { name: "Reviewed donor" })).body.id;
    const conflict = (await propose(hospital, { name: "Competing change" })).body.id;
    assert.equal((await detail()).name, profile.name);
    assert.equal((await decide(bank, proposal, "accepted")).response.status, 403);
    assert.equal((await decide(donorClient, proposal, "accepted")).response.status, 200);
    assert.equal((await decide(donorClient, conflict, "accepted")).response.status, 409);
    assert.equal((await decide(donorClient, conflict, "rejected")).response.status, 200);
    const outdated = (await propose(bank, { city: "New city" })).body.id;
    assert.equal((await request(donorClient, record + "/contact", "PATCH", { email: "updated@example.test" })).response.status, 200);
    assert.equal((await decide(donorClient, outdated, "accepted")).response.status, 409);
    assert.equal((await detail(bank)).name, "Reviewed donor");
    assert.equal((await request(bank, "/api/institution-profile", "PATCH", { username: "central.staff" })).response.status, 409);
    assert.equal((await request(bank, "/api/institution-profile", "PATCH", { institution_name: "Updated Blood Bank", email: "bank@example.test" })).response.status, 200);
    assert.equal((await bank.request("/api/institution-profile")).body.institution_name, "Updated Blood Bank");
    assert.notEqual((await hospital.request("/api/institution-profile")).body.institution_name, "Updated Blood Bank");
    const bankPassword = "Replacement institution password";
    assert.equal((await request(bank, "/api/account/password", "PUT", { current_password: demoPassword, new_password: bankPassword })).response.status, 200);
    assert.equal((await bank.request("/api/auth/me")).response.status, 401);
    await bank.login("bloodbank.demo", "organization", bankPassword);
    assert.equal((await request(donorClient, "/api/account/password", "PUT", { current_password: "mistake", new_password: "Replacement donor password" })).response.status, 403);
    assert.equal((await request(donorClient, "/api/account/password", "PUT", { current_password: profile.password, new_password: "Replacement donor password" })).response.status, 200);
    assert.equal((await donorClient.request("/api/auth/me")).response.status, 401);
    await donorClient.login(profile.username, "donor", "Replacement donor password");
    const replay = donorClient.session();
    await donorClient.stop();
    donorClient = await startTestService(connectionString);
    const persisted = await donorClient.request(record, { headers: { cookie: replay } });
    assert.equal(persisted.body.history.length, 2);
    assert.equal(persisted.body.name, "Reviewed donor");
    assert.equal((await request(hospital, record, "DELETE")).response.status, 200);
    assert.equal((await donorClient.request("/api/auth/me", { headers: { cookie: replay } })).response.status, 401);
    assert.equal((await bank.request(record)).response.status, 404);
    assert.equal((await donorClient.request("/api/auth/login", jsonPost({
      username: profile.username, password: "Replacement donor password", portal: "donor"
    }))).response.status, 401);
    const { rows: [stored] } = await database.query(`
      SELECT d.deactivated_at, (SELECT count(*)::integer FROM donor_donation WHERE donor_ref = d.ref) AS donations,
        (SELECT count(*)::integer FROM audit_event WHERE event_type = 'donation_corrected' AND details::jsonb->>'ref' = d.ref) AS corrections
      FROM donor d WHERE d.ref = $1
    `, [ref]);
    assert.ok(stored.deactivated_at);
    assert.deepEqual([stored.donations, stored.corrections], [2, 1]);
  } finally {
    await donorClient.stop();
  }
}

async function testAccountFlows(primary, database, connectionString) {
  const { http, login, request } = primary;
  const signIn = (username, password, portal) => request("/api/auth/login", jsonPost({ username, password, portal }));
  const credentials = async (portal) => (await request(`/api/auth/demo-accounts?portal=${portal}`)).body;
  const logout = () => request("/api/auth/logout", { method: "POST" });

  await logout();
  for (const [asset, type] of [["workspace.css", /text\/css/], ["presentation.js", /javascript/]]) {
    const response = await http('/' + asset);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), type);
  }
  for (const page of ["/login/donor", "/login/organization", "/register/donor"]) {
    const response = await http(page, { redirect: "manual" });
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /BloodLinkDemo!2026/);
  }
  const anonymousAdmin = await http("/dashboard/admin", { redirect: "manual" });
  assert.equal(anonymousAdmin.status, 302);
  assert.equal(anonymousAdmin.headers.get("location"), "/login/organization");
  assert.equal((await signIn("donor1", "wrong", "donor")).response.status, 401);
  assert.equal((await signIn("donor1", demoPassword, "organization")).response.status, 401);
  assert.equal((await signIn("central.staff", demoPassword, "donor")).response.status, 401);

  for (const [username, portal, password, role, forbidden] of [
    ["donor1", "donor", demoPassword, "donor", "/api/requests"],
    ["central.staff", "organization", demoPassword, "hospital", "/dashboard/admin"],
    ["bloodbank.demo", "organization", demoPassword, "blood-bank", "/api/donors"],
    ["admin", "donor", "admin", "admin", "/api/donors"],
    ["admin", "organization", "admin", "admin", "/dashboard/blood-bank"]
  ]) {
    const user = await login(username, portal, password);
    assert.equal(user.role, role);
    assert.equal(user.dashboard, `/dashboard/${role}`);
    assert.equal((await http(user.dashboard, { redirect: "manual" })).status, 200);
    assert.equal((await http(forbidden, { redirect: "manual" })).status, 403);
  }
  assert.match(primary.session(), /^bdf_session=[a-f0-9]{64}$/);
  const oldCookie = primary.session();
  await logout();
  assert.equal((await http("/api/auth/me", { headers: { cookie: oldCookie } })).status, 401);

  assert.equal((await request("/api/auth/register", jsonPost({ ...registeredDonor, blood_group: "X" }))).response.status, 400);
  assert.equal((await request("/api/auth/register", jsonPost({ ...registeredDonor, password: "short" }))).response.status, 400);
  assert.equal((await request("/api/auth/register", jsonPost({ ...registeredDonor, username: "ADMIN" }))).response.status, 409);
  const result = await request("/api/auth/register", jsonPost({ ...registeredDonor, role: "hospital" }));
  assert.equal(result.response.status, 201);
  assert.equal(result.body.verified, false);
  assert.equal((await request("/api/auth/register", jsonPost({ ...registeredDonor, username: "TEST.DONOR" }))).response.status, 409);
  const { rows: [stored] } = await database.query(`
    SELECT a.password_hash, a.verified, a.role, d.blood_group_verified, d.profile_active, d.latitude
      FROM account a JOIN donor d ON a.donor_ref = d.ref WHERE a.username = $1
  `, [registeredDonor.username]);
  assert.deepEqual({ ...stored, password_hash: isVerifier(stored.password_hash) }, {
    password_hash: true, verified: false, role: "donor", blood_group_verified: 0, profile_active: 0, latitude: null
  });
  const donor = await login(registeredDonor.username, "donor", registeredDonor.password);
  assert.equal(donor.donorRef, result.body.donorRef);
  assert.equal((await request("/api/donors")).body.length, 1);
  assert.equal((await request(`/api/donors/${donor.donorRef}`)).body.ref, donor.donorRef);

  assert.deepEqual((await credentials("donor")).map((entry) => entry.username), ["donor1", "donor2"]);
  let entries = await credentials("organization");
  assert.deepEqual([...new Set(entries.map((entry) => entry.role))].sort(), ["blood-bank", "hospital"]);
  assert.ok(entries.every((entry) => entry.password === demoPassword));
  const { rows: [{ password_hash: hash }] } = await database.query("SELECT password_hash FROM account WHERE username = 'bloodbank.demo'");
  await database.query("INSERT INTO account (username, password_hash, role, is_demo) VALUES ('bank.temporary', $1, 'blood-bank', true)", [hash]);
  assert.equal((await credentials("organization")).find((entry) => entry.username === "bank.temporary").password, demoPassword);
  await database.query("UPDATE account SET username = 'bank.renamed', password_hash = $1 WHERE username = 'bank.temporary'", [stored.password_hash]);
  entries = await credentials("organization");
  assert.equal(entries.some((entry) => entry.username === "bank.temporary"), false);
  assert.equal(entries.find((entry) => entry.username === "bank.renamed").password, null);
  await database.query("DELETE FROM account WHERE username = 'bank.renamed'");
  assert.equal((await credentials("organization")).some((entry) => entry.username === "bank.renamed"), false);

  const freshPassword = "Bengaluru-new.demo.hospital-26!";
  await database.query("INSERT INTO account (username, password_hash, role, is_demo, demo_key) VALUES ('new.demo.hospital', $1, 'hospital', true, 'new.demo.hospital')",
    [await runAuth("hash", [freshPassword])]);
  await database.query("INSERT INTO account (username, password_hash, role, is_demo) VALUES ('new.demo.bank', $1, 'blood-bank', true)",
    [await runAuth("hash", ["Bengaluru-new.demo.bank-26!"])]);
  await database.query("INSERT INTO account (username, password_hash, role) VALUES ('new.private.hospital', $1, 'hospital')",
    [await runAuth("hash", [freshPassword])]);
  entries = await credentials("organization");
  assert.equal(entries.find((entry) => entry.username === "new.demo.hospital").password, freshPassword);
  assert.equal(entries.find((entry) => entry.username === "new.demo.bank").password, "Bengaluru-new.demo.bank-26!");
  assert.equal(entries.some((entry) => entry.username === "new.private.hospital"), false);
  assert.equal((await login("new.demo.hospital", "organization", freshPassword)).role, "hospital");
  await database.query("UPDATE account SET password_hash = $1 WHERE username = 'new.demo.bank'", [stored.password_hash]);
  assert.equal((await credentials("organization")).find((entry) => entry.username === "new.demo.bank").password, null);

  const regular = await startTestService(connectionString, false);
  try {
    assert.deepEqual((await regular.request("/api/auth/config")).body, { demoMode: false });
    assert.equal((await regular.http("/api/auth/demo-accounts?portal=donor")).status, 404);
    assert.equal((await regular.request("/api/auth/login", jsonPost({ username: "admin", password: "admin", portal: "donor" }))).response.status, 401);
    await regular.login(registeredDonor.username, "donor", registeredDonor.password);
    assert.equal((await regular.request("/api/auth/me")).body.verified, false);
  } finally {
    await regular.stop();
  }
  return donor.donorRef;
}

async function testRequestManagement(hospital, bank, database, connectionString) {
  const root = "/api/requests";
  const inbox = "/api/request-notifications";
  const config = { blood_group: "O-", units_needed: 2, urgency: "urgent", audience: "general" };
  const send = (portal, url, method, body = {}) => portal.request(url, { ...jsonPost(body), method });
  const create = async (portal, fields = {}) => {
    const result = await send(portal, root, "POST", { ...config, ...fields });
    assert.equal(result.response.status, 201, JSON.stringify(result.body));
    return result.body.requestId;
  };
  const detail = async (portal, id) => (await portal.request(root + "/" + id)).body;
  const invite = (portal, id, ref) => send(portal, root + "/" + id + "/invitations", "POST", { donor_ref: ref });
  const reply = (portal, id, decision = "accepted") => send(portal, inbox + "/" + id + "/respond", "POST", { decision });
  const item = async (portal, id) => {
    const result = await portal.request(inbox);
    assert.equal(result.response.status, 200, `${JSON.stringify(result.body)}\n${portal.logs?.() ?? ""}`);
    return result.body.notifications.find((row) => row.id === id);
  };
  const password = "Synthetic request-flow passphrase";
  const verifier = await runAuth("hash", [password]);
  const donorServer = await startTestService(connectionString);
  let restarted;
  try {
    async function loginDonor(username, secret = password) {
      const result = await donorServer.request("/api/auth/login", jsonPost({ username, password: secret, portal: "donor" }));
      assert.equal(result.response.status, 200, JSON.stringify(result.body));
      const cookie = result.response.headers.get("set-cookie").split(";")[0];
      const wrap = (server) => ({
        request: (endpoint, options = {}) => server.request(endpoint, { ...options, headers: { ...options.headers, cookie } }),
        logs: server.logs
      });
      return { ...wrap(donorServer), on: wrap, ref: result.body.donorRef };
    }

    const donors = {};
    for (const [name, group, verified, available, waiting] of [
      ["a", "O-", true, 1, false], ["b", "O-", true, 1, false],
      ["race1", "O-", true, 1, false], ["race2", "O-", true, 1, false], ["cross", "O-", true, 1, false],
      ["unverified", "O-", false, 1, false], ["unavailable", "O-", true, 0, false],
      ["incompatible", "B+", true, 1, false], ["waiting", "O-", true, 1, true], ["reject", "O-", true, 1, false]
    ]) {
      const username = "request." + name;
      const { rows: [{ ref }] } = await database.query(`
        INSERT INTO donor (ref, name, blood_group, city, gender, birth_date, verified, available)
        VALUES ('D' || nextval('donor_registration_ref'), $1, $2, 'Bengaluru', 'female', DATE '1990-01-01', $3, $4)
        RETURNING ref
      `, [username, group, verified, available]);
      const { rows: [{ id }] } = await database.query(`
        INSERT INTO account (username, password_hash, role, donor_ref, verified) VALUES ($1, $2, 'donor', $3, $4) RETURNING id
      `, [username, verifier, ref, verified]);
      if (waiting) await database.query(`
        INSERT INTO donor_donation (donor_ref, donation_date, recorded_by, recorder_name, recorder_role)
        VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - 1, $2, $3, 'donor')
      `, [ref, id, username]);
      donors[name] = await loginDonor(username);
    }
    const donor2 = await loginDonor("donor2", demoPassword);
    const { rows: [{ count: priorDonations }] } = await database.query("SELECT count(*)::integer FROM donor_donation WHERE donor_ref = $1", [donor2.ref]);
    const general = await create(hospital);
    const targeted = await create(bank, { audience: "targeted", donor_ref: donors.b.ref });
    assert.equal((await bank.request(root + "/" + general)).response.status, 403);
    assert.equal((await donor2.request(root)).response.status, 403);
    assert.equal((await invite(bank, targeted, donors.a.ref)).response.status, 201);
    assert.equal((await invite(bank, targeted, donors.a.ref)).response.status, 201);
    assert.equal((await detail(bank, targeted)).responses.length, 2);
    assert.equal((await detail(bank, targeted)).units_needed, 2);
    assert.equal(await item(donors.race1, targeted), undefined);
    assert.equal((await reply(donors.race1, targeted)).response.status, 403);
    assert.equal((await invite(hospital, general, donor2.ref)).response.status, 201);
    const offers = (await donor2.request(inbox)).body.notifications.filter((row) => row.visibility === "offer");
    assert.equal(offers[0].id, general);
    assert.equal(offers[0].targeted, true);
    assert.equal((await send(donor2, inbox + "/" + general + "/read", "POST")).response.status, 200);
    assert.equal((await item(donor2, general)).unread, false);
    assert.equal((await send(hospital, root + "/" + general, "PATCH", { urgency: "emergency" })).response.status, 200);
    assert.equal((await item(donor2, general)).unread, true);
    assert.equal((await item(donor2, general)).urgency, "emergency");

    const ranked = (await hospital.request(root + "/" + general + "/recommendations")).body.matches;
    assert.ok(ranked.find((match) => match.donorRef === donor2.ref && match.distanceKm > 0));
    assert.ok(ranked.find((match) => match.donorRef === donors.a.ref && match.distanceKm === null));
    for (const key of ["unverified", "unavailable", "incompatible", "waiting"]) {
      assert.ok(!ranked.some((match) => match.donorRef === donors[key].ref));
      assert.equal((await reply(donors[key], general)).response.status, key === "incompatible" ? 403 : 400);
    }
    assert.equal((await send(donors.a, inbox + "/" + targeted + "/respond", "POST", { decision: "ignored" })).response.status, 400);
    assert.equal((await reply(donors.reject, general, "rejected")).body.decision, "rejected");
    const ignored = await create(hospital);
    assert.equal((await reply(donors.reject, ignored, "ignored")).body.decision, "ignored");
    assert.equal((await reply(donors.reject, general)).response.status, 409);

    await database.query("ALTER TABLE audit_event ADD CONSTRAINT fail_response_audit CHECK (event_type <> 'request_response') NOT VALID");
    assert.equal((await reply(donor2, general)).response.status, 500);
    assert.equal((await detail(hospital, general)).fulfilled_units, 0);
    assert.equal((await detail(hospital, general)).contributions.length, 0);
    assert.equal((await item(donor2, general)).decision, null);
    const { rows: [{ count }] } = await database.query("SELECT count(*)::integer FROM donor_donation WHERE donor_ref = $1", [donor2.ref]);
    assert.equal(count, priorDonations);
    await database.query("ALTER TABLE audit_event DROP CONSTRAINT fail_response_audit");

    const accepted = await reply(donor2, general);
    assert.equal(accepted.body.status, "pending", JSON.stringify(accepted.body));
    assert.equal((await detail(hospital, general)).fulfilled_units, 1);
    assert.equal((await reply(donor2, general)).body.donationId, accepted.body.donationId);
    assert.equal((await send(hospital, root + "/" + general, "PATCH", { blood_group: "AB+" })).response.status, 409);
    assert.ok(!(await hospital.request(root + "/" + general + "/recommendations")).body.matches.some((row) => row.donorRef === donor2.ref));
    const donorDetail = (await donor2.request("/api/donor-management/" + donor2.ref)).body;
    assert.equal(donorDetail.history[0].id, accepted.body.donationId);
    assert.equal(donorDetail.waiting_days, 90);
    assert.equal(donorDetail.available, 0);
    assert.equal(donorDetail.availability_preference, 1);
    assert.equal(donorDetail.verified, true);
    assert.equal((await send(hospital, "/api/donor-management/" + donor2.ref + "/donations/" + accepted.body.donationId,
      "PATCH", { date: offsetDate(donorDetail.last_donation, -1), reason: "Conflicting date" })).response.status, 409);
    assert.equal((await reply(donors.a, general)).body.status, "fulfilled");
    const fulfilled = await detail(hospital, general);
    assert.deepEqual([fulfilled.fulfilled_units, fulfilled.remaining_units, fulfilled.contributions.length], [2, 0, 2]);
    assert.equal((await reply(donors.b, general)).response.status, 409);
    assert.equal((await reply(donors.b, targeted)).body.status, "pending");
    assert.equal((await send(bank, root + "/" + targeted + "/withdraw", "POST")).body.status, "withdrawn");
    assert.equal((await reply(donors.a, targeted)).response.status, 409);
    assert.equal((await detail(bank, targeted)).contributions.length, 1);

    const lastUnit = await create(hospital, { units_needed: 1 });
    const competing = await Promise.all([reply(donors.race1, lastUnit), reply(donors.race2.on(bank), lastUnit)]);
    assert.deepEqual(competing.map((result) => result.response.status).sort(), [200, 409]);
    assert.equal((await detail(hospital, lastUnit)).contributions.length, 1);
    const cross1 = await create(hospital);
    const cross2 = await create(bank);
    const cross = await Promise.all([reply(donors.cross, cross1), reply(donors.cross.on(bank), cross2)]);
    assert.deepEqual(cross.map((result) => result.response.status).sort(), [200, 400]);
    assert.equal((await detail(hospital, cross1)).fulfilled_units + (await detail(bank, cross2)).fulfilled_units, 1);
    const [crossOwner, crossId] = cross[0].response.status === 200 ? [hospital, cross1] : [bank, cross2];
    const reduced = await send(crossOwner, root + "/" + crossId, "PATCH", { units_needed: 1 });
    assert.deepEqual([reduced.body.status, reduced.body.fulfilled_units], ["fulfilled", 1]);
    assert.equal(await runAuth("request-form", ["O-", 1, "", "general", "", "", "", "O-", 2, "pending", "normal", "routine", 0]), "contributions-exist");

    restarted = await startTestService(connectionString);
    const persisted = await restarted.request(root + "/" + general, { headers: { cookie: hospital.session() } });
    assert.equal(persisted.body.status, "fulfilled");
    assert.equal(persisted.body.contributions.length, 2);
    assert.equal((await item(donor2.on(restarted), general)).donation_id, accepted.body.donationId);
  } finally {
    await Promise.all([donorServer.stop(), restarted?.stop()]);
  }
}

async function testBankManagement(database, connectionString) {
  const hospital = await startTestService(connectionString);
  let bankServer;
  const groups = ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"];
  const requestRoot = "/api/requests", bankRoot = "/api/bank";
  const stock = bankRoot + "/inventory", inbox = bankRoot + "/notifications";
  const password = "Synthetic inventory passphrase";
  const fixtureHash = await runAuth("hash", [password]);
  const send = (portal, endpoint, method, body = {}) => portal.request(endpoint, { ...jsonPost(body), method });
  const roster = async (portal) => (await portal.request(stock)).body;
  const units = async (portal, group) => (await roster(portal)).stock.find((row) => row.blood_group === group).available_units;
  const adjust = (portal, blood_group, direction, quantity, reason = "Test recount", transaction_date) =>
    send(portal, stock + "/adjustments", "POST", { blood_group, direction, quantity, reason, transaction_date });
  const detail = async (portal, id) => (await portal.request(requestRoot + "/" + id)).body;
  const notify = async (portal, id) => (await portal.request(inbox)).body.notifications.find((row) => row.id === id);
  const transfer = (portal, id, blood_group, quantity, submission_key) => send(portal, inbox + "/" + id + "/transfer", "POST", {
    blood_group, quantity, submission_key
  });
  const invite = (portal, id, bank_id, quantity) => send(portal, requestRoot + "/" + id + "/bank-invitations", "POST", { bank_id, quantity });
  async function create(portal, blood_group, units_needed) {
    const created = await send(portal, requestRoot, "POST", { blood_group, units_needed, urgency: "urgent", audience: "general" });
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    return created.body.requestId;
  }
  try {
    bankServer = await startTestService(connectionString);
    await hospital.login("central.staff");
    async function session(username, portal) {
      const login = await hospital.request("/api/auth/login", {
        ...jsonPost({ username, password, portal }), headers: { "content-type": "application/json", cookie: "" }
      });
      assert.equal(login.response.status, 200, JSON.stringify(login.body));
      const cookie = login.response.headers.get("set-cookie").split(";")[0];
      const on = (server) => ({
        request: (endpoint, options = {}) => server.request(endpoint, { ...options, headers: { ...options.headers, cookie } })
      });
      return { ...on(bankServer), on, donorRef: login.body.donorRef };
    }
    async function bank(username, institution) {
      const { rows: [{ id }] } = await database.query(`
        INSERT INTO account (username, password_hash, role, institution_name, institution_address, institution_email)
        VALUES ($1, $2, 'blood-bank', $3, 'Bengaluru', $4) RETURNING id
      `, [username, fixtureHash, institution, username + "@example.test"]);
      return { ...await session(username, "organization"), id };
    }
    async function donor(username, group) {
      const { rows: [{ ref }] } = await database.query(`
        INSERT INTO donor (ref, name, blood_group, city, gender, birth_date, verified, available)
        VALUES ('D' || nextval('donor_registration_ref'), $1, $2, 'Bengaluru', 'male', DATE '1990-01-01', true, 1) RETURNING ref
      `, [username, group]);
      await database.query("INSERT INTO account (username, password_hash, role, donor_ref, verified) VALUES ($1, $2, 'donor', $3, true)",
        [username, fixtureHash, ref]);
      return session(username, "donor");
    }
    const alpha = await bank("inventory.alpha", "Alpha Blood Bank");
    const beta = await bank("inventory.beta", "Beta Blood Bank");
    const donorToBank = await donor("inventory.donor-bank", "O-");
    const donorToHospital = await donor("inventory.donor-hospital", "A+");
    const invitedDonor = await donor("inventory.donor-invited", "A-");
    assert.equal((await hospital.request(stock)).response.status, 403);
    assert.equal((await donorToBank.request(stock)).response.status, 403);
    assert.deepEqual((await roster(alpha)).stock.map((row) => [row.blood_group, row.available_units]), groups.map((group) => [group, 0]));
    assert.equal((await roster(beta)).history.length, 0);
    for (const group of groups) assert.equal((await adjust(alpha, group, "add", 2)).response.status, 201);
    assert.deepEqual((await roster(alpha)).stock.map((row) => row.available_units), groups.map(() => 2));
    assert.deepEqual((await roster(beta)).stock.map((row) => row.available_units), groups.map(() => 0));
    assert.equal((await adjust(beta, "O-", "add", 3)).response.status, 201);
    assert.equal((await adjust(beta, "B+", "add", 2)).response.status, 201);
    assert.equal((await adjust(alpha, "O+", "remove", 1)).response.status, 201);
    assert.equal(await units(alpha, "O+"), 1);
    assert.equal(await units(beta, "O+"), 0);
    for (const bad of [0, -1, 1.5, "2147483648"]) {
      assert.equal((await adjust(alpha, "AB+", "add", bad)).response.status, 400);
    }
    assert.equal((await adjust(alpha, "X", "add", 1)).response.status, 400);
    assert.equal((await adjust(alpha, "AB-", "add", 1, " ", undefined)).response.status, 400);
    assert.equal((await adjust(alpha, "AB-", "add", 1, "Wrong date", "2026-02-30")).response.status, 400);
    assert.equal((await adjust(alpha, "AB+", "add", 2147483645)).response.status, 201);
    assert.equal((await adjust(alpha, "AB+", "add", 1)).response.status, 409);
    assert.equal((await adjust(alpha, "AB+", "remove", 2147483647)).response.status, 201);
    assert.equal((await adjust(alpha, "AB+", "remove", 1)).response.status, 409);
    assert.equal((await send(alpha, stock + "/location", "PUT", { latitude: 91, longitude: 77 })).response.status, 400);
    assert.equal((await send(alpha, stock + "/location", "PUT", { latitude: 12.975, longitude: 77.59 })).response.status, 200);

    const bankRequest = await create(alpha, "A+", 1);
    assert.equal((await invite(alpha, bankRequest, beta.id, 1)).response.status, 403);
    assert.equal((await invite(hospital, bankRequest, beta.id, 1)).response.status, 403);
    const creditUrl = "/api/request-notifications/" + bankRequest + "/respond";
    await database.query("ALTER TABLE bank_stock_transaction ADD CONSTRAINT reject_test_credit CHECK (kind <> 'donor-credit') NOT VALID");
    assert.equal((await send(donorToBank, creditUrl, "POST", { decision: "accepted" })).response.status, 500);
    assert.equal((await detail(alpha, bankRequest)).fulfilled_units, 0);
    assert.equal(await units(alpha, "O-"), 2);
    assert.equal((await donorToBank.request("/api/donor-management/" + donorToBank.donorRef)).body.history.length, 0);
    await database.query("ALTER TABLE bank_stock_transaction DROP CONSTRAINT reject_test_credit");
    const credited = await send(donorToBank, creditUrl, "POST", { decision: "accepted" });
    assert.equal(credited.body.status, "fulfilled", JSON.stringify(credited.body));
    assert.equal((await send(donorToBank, creditUrl, "POST", { decision: "accepted" })).body.donationId, credited.body.donationId);
    assert.equal(await units(alpha, "O-"), 3);
    assert.equal(await units(alpha, "A+"), 2);
    const creditLedger = (await roster(alpha)).history.filter((entry) => entry.kind === "donor-credit");
    assert.equal(creditLedger.length, 1);
    assert.deepEqual([creditLedger[0].donation_id, creditLedger[0].request_id, creditLedger[0].blood_group], [credited.body.donationId, bankRequest, "O-"]);
    assert.equal((await send(hospital, "/api/donor-management/" + donorToBank.donorRef + "/donations/" + credited.body.donationId, "PATCH", {
      date: "2020-01-01", reason: "Attempt to move a linked donation"
    })).response.status, 409);

    const mixed = await create(hospital, "A+", 7);
    const recommendations = (await hospital.request(requestRoot + "/" + mixed + "/bank-recommendations")).body;
    const alphaRank = recommendations.find((entry) => entry.id === alpha.id), betaRank = recommendations.find((entry) => entry.id === beta.id);
    assert.equal(recommendations[0].id, alpha.id);
    assert.ok(alphaRank.distance_km > 0);
    assert.equal(alphaRank.email, "inventory.alpha@example.test");
    assert.equal(betaRank.distance_km, null);
    assert.ok(!alphaRank.compatible_stock.some((entry) => entry.blood_group === "B+"));
    assert.equal((await invite(hospital, mixed, alpha.id, 3)).response.status, 201);
    assert.equal((await invite(hospital, mixed, alpha.id, 3)).response.status, 201);
    assert.equal((await invite(hospital, mixed, beta.id, 4)).response.status, 201);
    assert.equal((await send(hospital, requestRoot + "/" + mixed + "/invitations", "POST", {
      donor_ref: invitedDonor.donorRef
    })).response.status, 201);
    assert.equal((await invite(hospital, mixed, alpha.id, 2)).response.status, 409);
    assert.equal((await notify(alpha, mixed)).unread, true);
    assert.equal((await send(alpha, inbox + "/" + mixed + "/read", "POST")).response.status, 200);
    assert.equal((await notify(alpha, mixed)).unread, false);
    const direct = await send(donorToHospital, "/api/request-notifications/" + mixed + "/respond", "POST", { decision: "accepted" });
    assert.equal(direct.body.status, "pending");
    assert.equal(await units(alpha, "A+"), 2);
    assert.equal(await units(beta, "O-"), 3);
    assert.equal((await notify(alpha, mixed)).unread, true);
    assert.equal((await transfer(alpha, mixed, "B+", 1, "mixed-incompatible")).response.status, 400);
    assert.equal((await transfer(alpha, mixed, "O+", 2, "mixed-over-stock")).response.status, 409);
    assert.equal((await transfer(alpha, mixed, "O-", 4, "mixed-over-invite")).response.status, 409);

    await database.query("ALTER TABLE bank_stock_transaction ADD CONSTRAINT reject_test_transfer CHECK (kind <> 'request-transfer') NOT VALID");
    assert.equal((await transfer(alpha, mixed, "O-", 1, "mixed-first-transfer")).response.status, 500);
    assert.equal(await units(alpha, "O-"), 3);
    assert.equal((await detail(hospital, mixed)).contributions.length, 1);
    assert.equal((await notify(alpha, mixed)).contributed_units, 0);
    await database.query("ALTER TABLE bank_stock_transaction DROP CONSTRAINT reject_test_transfer");
    const duplicates = await Promise.all([
      transfer(alpha, mixed, "O-", 1, "mixed-first-transfer"),
      transfer(alpha.on(hospital), mixed, "O-", 1, "mixed-first-transfer")
    ]);
    assert.equal(duplicates[0].response.status, 200, JSON.stringify(duplicates[0].body));
    assert.deepEqual(duplicates[0].body, duplicates[1].body);
    assert.equal(await units(alpha, "O-"), 2);
    assert.equal((await transfer(alpha, mixed, "A+", 1, "mixed-first-transfer")).response.status, 409);
    assert.equal((await notify(alpha, mixed)).invitation_status, "partial");
    assert.equal((await transfer(alpha, mixed, "A+", 1, "mixed-second-transfer")).body.status, "pending");
    const invitedContribution = await send(invitedDonor, "/api/request-notifications/" + mixed + "/respond", "POST", { decision: "accepted" });
    assert.equal(invitedContribution.body.status, "pending");
    assert.equal((await transfer(beta, mixed, "O-", 3, "mixed-third-transfer")).body.status, "fulfilled");
    const complete = await detail(hospital, mixed);
    assert.equal(complete.fulfilled_units, 7);
    assert.deepEqual(complete.contributions.map((row) => [row.source_kind, row.actual_blood_group, row.units]),
      [["blood-bank", "O-", 3], ["donor", "A-", 1], ["blood-bank", "A+", 1], ["blood-bank", "O-", 1], ["donor", "A+", 1]]);
    assert.ok(complete.contributions.filter((row) => row.source_kind === "blood-bank").every((row) => row.donation_id === null));
    assert.equal((await transfer(alpha, mixed, "O-", 1, "mixed-closed-transfer")).response.status, 409);

    const rejection = await create(hospital, "AB+", 2);
    assert.equal((await invite(hospital, rejection, alpha.id, 2)).response.status, 201);
    const { rows: [{ requester_id }] } = await database.query("SELECT requester_id FROM hospital_request WHERE id = $1", [rejection]);
    await database.query("UPDATE hospital_request SET requester_id = (SELECT id FROM account WHERE username = 'south.staff') WHERE id = $1", [rejection]);
    assert.equal((await transfer(alpha, rejection, "O-", 1, "stale-owner-transfer")).response.status, 403);
    await database.query("UPDATE hospital_request SET requester_id = $1 WHERE id = $2", [requester_id, rejection]);
    assert.equal((await send(alpha, inbox + "/" + rejection + "/reject", "POST")).response.status, 200);
    assert.equal((await notify(alpha, rejection)).invitation_status, "rejected");
    assert.equal((await transfer(alpha, rejection, "O-", 1, "rejected-transfer")).response.status, 409);
    assert.equal((await detail(hospital, rejection)).contributions.length, 0);

    const stockRace1 = await create(hospital, "B-", 2), stockRace2 = await create(hospital, "B-", 2);
    await invite(hospital, stockRace1, alpha.id, 2);
    await invite(hospital, stockRace2, alpha.id, 2);
    const stockRace = await Promise.all([
      transfer(alpha, stockRace1, "B-", 2, "race-stock-one"),
      transfer(alpha.on(hospital), stockRace2, "B-", 2, "race-stock-two")
    ]);
    assert.deepEqual(stockRace.map((entry) => entry.response.status).sort(), [200, 409]);
    assert.equal(await units(alpha, "B-"), 0);
    const lastUnit = await create(hospital, "AB+", 1);
    await invite(hospital, lastUnit, alpha.id, 1);
    await invite(hospital, lastUnit, beta.id, 1);
    const capacityRace = await Promise.all([
      transfer(alpha, lastUnit, "O-", 1, "race-capacity-one"),
      transfer(beta.on(hospital), lastUnit, "B+", 1, "race-capacity-two")
    ]);
    assert.deepEqual(capacityRace.map((entry) => entry.response.status).sort(), [200, 409]);
    assert.equal((await detail(hospital, lastUnit)).fulfilled_units, 1);
    assert.equal(await units(alpha, "O-") + await units(beta, "B+"), 3);

    const withdrawn = await create(hospital, "AB+", 1);
    await invite(hospital, withdrawn, alpha.id, 1);
    assert.equal((await send(hospital, requestRoot + "/" + withdrawn + "/withdraw", "POST")).body.status, "withdrawn");
    assert.equal((await transfer(alpha, withdrawn, "O-", 1, "withdrawn-transfer")).response.status, 409);
    assert.equal((await detail(hospital, withdrawn)).contributions.length, 0);
    const beforeRestart = await roster(alpha);
    await bankServer.stop();
    bankServer = await startTestService(connectionString);
    assert.deepEqual((await roster(alpha.on(bankServer))).stock, beforeRestart.stock);
    assert.deepEqual((await roster(alpha.on(bankServer))).history, beforeRestart.history);
    assert.equal((await notify(alpha.on(bankServer), mixed)).status, "fulfilled");
  } finally {
    await Promise.all([hospital.stop(), bankServer?.stop()]);
  }
}

async function testService(testDatabaseUrl) {
  const admin = createDatabase(testDatabaseUrl);
  // The generated identifier contains only lowercase ASCII letters, digits, and underscores.
  const schema = `bdf_test_${randomBytes(8).toString("hex")}`;
  const scopedUrl = new URL(testDatabaseUrl);
  scopedUrl.searchParams.set("options", `-c search_path=${schema}`);
  const connectionString = scopedUrl.toString();
  const database = createDatabase(connectionString);
  let schemaCreated = false;
  let primary;
  let secondary;

  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    const { rows: [scope] } = await database.query("SELECT current_schema() AS name");
    assert.equal(scope.name, schema, "Use a direct TEST_DATABASE_URL so PostgreSQL can set the test search_path");
    for (const file of ["001-initial.sql", "002-accounts.sql"]) {
      await database.query(await readFile(new URL("../service/migrations/" + file, import.meta.url), "utf8"));
    }
    await database.query("CREATE TABLE schema_migration (version INTEGER PRIMARY KEY); INSERT INTO schema_migration VALUES (1), (2)");
    await database.query(`
      INSERT INTO donor (ref, name, blood_group, city, latitude, longitude, last_donation, eta_minutes)
      VALUES ('D003', 'Meera Singh', 'B+', 'Bengaluru', 12.9101, 77.6100, DATE '2024-01-20', 30)
    `);
    await database.query(`
      INSERT INTO hospital_request (hospital_name, blood_group, units_needed, location_city, latitude, longitude, created_at, status)
      VALUES ('Bengaluru Pilot Hospital – Central', 'O+', 3, 'Bengaluru', 12.9634, 77.5739, '2024-01-20', 'matched'),
             ('Bengaluru Pilot Hospital – Central', 'AB+', 1, 'Bengaluru', 12.9634, 77.5739, '2024-01-19', 'cancelled')
    `);
    for (const file of ["003-donor-management.sql", "004-blood-requests.sql"]) {
      await database.query(await readFile(new URL("../service/migrations/" + file, import.meta.url), "utf8"));
    }
    await database.query("INSERT INTO schema_migration VALUES (3), (4)");
    const historicalVerifier = await runAuth("hash", ["Synthetic migration fixture"]);
    await database.query(`
      INSERT INTO account (username, password_hash, role, donor_ref)
      VALUES ('historical.bank', $1, 'blood-bank', NULL), ('historical.donor', $1, 'donor', 'D003')
    `, [historicalVerifier]);
    const { rows: [{ id: historicalRequest }] } = await database.query(`
      INSERT INTO hospital_request (hospital_name, requester_id, blood_group, units_needed, fulfilled_units, location_city)
      SELECT 'Historical Bank', id, 'B+', 1, 1, 'Bengaluru' FROM account WHERE username = 'historical.bank' RETURNING id
    `);
    await database.query(`
      INSERT INTO request_contribution (request_id, source_kind, source_account_id, donor_ref, donation_id, contributed_on, units)
      SELECT $1, 'donor', a.id, a.donor_ref, d.id, d.donation_date, 1 FROM account a
      JOIN donor_donation d ON d.donor_ref = a.donor_ref WHERE a.username = 'historical.donor'
    `, [historicalRequest]);
    runDatabaseCommand("migrate", connectionString);
    const { rows: [preserved] } = await database.query(`
      SELECT c.units, c.actual_blood_group, (SELECT count(*)::integer FROM bank_stock) AS stock_rows,
             (SELECT count(*)::integer FROM bank_stock_transaction) AS ledger_rows
        FROM request_contribution c WHERE c.request_id = $1
    `, [historicalRequest]);
    assert.deepEqual(preserved, { units: 1, actual_blood_group: null, stock_rows: 0, ledger_rows: 0 });
    await seedLegacyTestFixtures(database);
    primary = await startTestService(connectionString);
    secondary = await startTestService(connectionString);
    const { baseUrl, request: jsonRequest, login } = primary;

    assert.equal((await jsonRequest('/api/donors')).response.status, 401);
    await login('donor1');
    assert.equal((await jsonRequest('/api/donors')).body.length, 1);
    assert.equal((await jsonRequest('/api/donors/D002')).response.status, 403);
    assert.equal((await jsonRequest('/api/requests')).response.status, 403);
    await jsonRequest('/api/auth/logout', { method: 'POST' });
    assert.equal((await jsonRequest('/api/auth/me')).response.status, 401);
    await login('central.staff');

    const hospitals = await jsonRequest("/api/hospitals");
    const groups = await jsonRequest("/api/blood-groups");
    const donors = await jsonRequest("/api/donors");
    assert.equal(hospitals.body.length, 1);
    assert.equal(groups.body.length, 8);
    assert.equal(donors.body.length, 20);
    assert.ok(donors.body.every((donor) => !("latitude" in donor) && !("longitude" in donor) && !("eta_minutes" in donor)));

    const availability = await jsonRequest("/api/donors/D001/availability", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ available: 0 })
    });
    assert.equal(availability.response.status, 200);
    assert.equal(availability.body.available, 0);
    await secondary.login("central.staff");
    assert.equal((await secondary.request("/api/donors/D001")).body.available, 0);

    const invalidHospital = await jsonRequest("/api/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hospital_id: 999, blood_group: "A+", units_needed: 2 })
    });
    assert.equal(invalidHospital.response.status, 400);

    const created = await jsonRequest("/api/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hospital_id: 1, blood_group: "A+", units_needed: 2, latitude: 0, longitude: 0 })
    });
    assert.equal(created.response.status, 201);
    assert.equal(created.body.status, "pending");
    assert.ok(Number.isInteger(created.body.requestId));
    const { requestId } = created.body;
    const matchRoute = `/api/match/${requestId}`;
    const listed = (await secondary.request("/api/requests")).body[0];
    assert.equal(listed.id, requestId);
    assert.equal(listed.units_needed, 2);
    assert.match(listed.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    await login('south.staff');
    assert.equal((await jsonRequest('/api/requests')).body.length, 0);
    assert.equal((await jsonRequest(matchRoute)).response.status, 403);
    await login('central.staff');
    const legacy = (await jsonRequest("/api/requests/1")).body;
    assert.deepEqual([legacy.status, legacy.fulfilled_units, legacy.contributions.length], ["pending", 0, 0]);
    assert.equal((await jsonRequest("/api/requests/2")).body.status, "withdrawn");
    await database.query("UPDATE donor SET gender = 'male', birth_date = DATE '1990-01-01' WHERE ref = 'D002'");

    async function counters() {
      const { rows: [totals] } = await database.query(`
        SELECT SUM(requests_created)::integer AS requests, SUM(matches_made)::integer AS matches FROM daily_stats
      `);
      return totals;
    }

    const results = await Promise.all([jsonRequest(matchRoute), secondary.request(matchRoute)]);
    for (const matched of results) {
      assert.equal(matched.response.status, 200);
      assert.equal(matched.body.status, "pending");
      assert.equal(matched.body.matcherEngine, "c-kd-tree-bounded-heap");
      assert.ok(matched.body.matches.length > 0);
      assert.ok(matched.body.matches.some((match) => match.donorRef === "D002" && match.distanceKm > 0));
      assert.ok(matched.body.matches.every((match) => !("name" in match) && !("latitude" in match) && !("longitude" in match)));
    }
    assert.deepEqual(await counters(), { requests: 1, matches: 0 });

    const statsBeforeRepeat = await jsonRequest("/api/stats");
    assert.equal(statsBeforeRepeat.body[0].matches_made, 0);
    assert.equal(statsBeforeRepeat.body[0].requests_created, 1);
    assert.match(statsBeforeRepeat.body[0].date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal((await jsonRequest(matchRoute)).response.status, 200);
    assert.deepEqual(await counters(), { requests: 1, matches: 0 });

    const malformed = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json"
    });
    assert.equal(malformed.status, 400);
    const page = await fetch(baseUrl);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Blood Donor Finder/);

    const donorRef = await testAccountFlows(primary, database, connectionString);
    const donorSession = primary.session();
    runDatabaseCommand("migrate", connectionString);
    await seedLegacyTestFixtures(database);
    await primary.stop();
    primary = await startTestService(connectionString);
    assert.equal((await primary.request("/api/auth/me", { headers: { cookie: donorSession } })).body.donorRef, donorRef);
    assert.equal((await primary.login(registeredDonor.username, "donor", registeredDonor.password)).donorRef, donorRef);
    await primary.login("central.staff");
    assert.equal((await primary.request("/api/donors")).body.length, 21);
    assert.equal((await primary.request("/api/donors/D001")).body.available, 0);
    assert.deepEqual((await primary.request("/api/requests")).body[0], listed);
    assert.deepEqual((await primary.request("/api/stats")).body, statsBeforeRepeat.body);
    await testDonorManagement(primary, secondary, database, connectionString);
    await testRequestManagement(primary, secondary, database, connectionString);
    await testBankManagement(database, connectionString);
  } finally {
    try {
      await Promise.all([primary?.stop(), secondary?.stop(), database.end()]);
      if (schemaCreated) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
}

async function testPhase5(testDatabaseUrl) {
  const adminDatabase = createDatabase(testDatabaseUrl);
  const schema = `bdf_test_${randomBytes(8).toString("hex")}`;
  const scopedUrl = new URL(testDatabaseUrl);
  scopedUrl.searchParams.set("options", "-c search_path=" + schema);
  const connection = scopedUrl.toString(), database = createDatabase(connection);
  const groups = [
    ["hospital", "organization", ["stjohns", "manipal", "baptist"]],
    ["blood-bank", "organization", ["rotaryttk", "redcross", "sankalp"]],
    ["donor", "donor", ["aditya", "ananya", "rahul", "sneha", "karthik", "nisha", "arjun", "meghana",
      "vikram", "priya", "akash", "kavya", "rohan", "divya", "nikhil"]],
    ["admin", "organization", ["admin"]]
  ];
  const password = (name) => name === "admin" ? "admin" : "Bengaluru-" + name + "-26!";
  const send = (service, url, method, data = {}) => service.request(url, { ...jsonPost(data), method });
  let service, anonymous;
  try {
    await adminDatabase.query(`CREATE SCHEMA ${schema}`);
    for (const file of ["001-initial.sql", "002-accounts.sql", "003-donor-management.sql", "004-blood-requests.sql", "005-bank-inventory.sql"]) {
      await database.query(await readFile(new URL("../service/migrations/" + file, import.meta.url), "utf8"));
    }
    await database.query("CREATE TABLE schema_migration (version INTEGER PRIMARY KEY); INSERT INTO schema_migration VALUES (1),(2),(3),(4),(5)");
    await seedLegacyTestFixtures(database);
    const genuine = await runAuth("hash", ["Actual test passphrase"]);
    await database.query("UPDATE account SET username = 'renamed.legacy.bank' WHERE username = 'bloodbank.demo'");
    await database.query("INSERT INTO account (username,password_hash,role,hospital_id) VALUES ('genuine.hospital',$1,'hospital',2)", [genuine]);
    await database.query(`
      INSERT INTO account_session (token_hash, account_id, expires_at)
      SELECT sha256(decode(repeat('1',64), 'hex')), id, CURRENT_TIMESTAMP + interval '1 hour' FROM account WHERE username = 'south.staff'
    `);
    await database.query(`
      INSERT INTO hospital_request (hospital_name, requester_id, blood_group, units_needed, location_city)
      SELECT 'Legacy owner', id, 'A+', 2, 'Bengaluru' FROM account WHERE username = 'south.staff'
    `);
    runDatabaseCommand("migrate", connection);
    runDatabaseCommand("seed", connection);
    const { rows: counts } = await database.query("SELECT role, count(*)::int AS total FROM account WHERE is_demo AND disabled_at IS NULL GROUP BY role ORDER BY role");
    assert.deepEqual(counts.map(({ role, total }) => [role, total]), [["admin", 1], ["blood-bank", 3], ["donor", 15], ["hospital", 3]]);
    assert.equal((await database.query("SELECT count(*)::int AS n FROM donor WHERE location_precision = 'approximate' AND latitude IS NOT NULL AND longitude IS NOT NULL")).rows[0].n, 15);
    assert.equal((await database.query("SELECT count(*)::int AS n FROM account_session")).rows[0].n, 0);
    assert.equal((await database.query("SELECT disabled_at FROM account WHERE username='genuine.hospital'")).rows[0].disabled_at, null);
    assert.equal((await database.query("SELECT count(*)::int AS n FROM hospital_request WHERE hospital_name = 'Legacy owner'")).rows[0].n, 1);
    const snapshot = async () => (await database.query(`
      SELECT (SELECT count(*) FROM donor_donation) AS donations, (SELECT count(*) FROM bank_stock_transaction) AS ledger,
        (SELECT sum(available_units) FROM bank_stock) AS stock, (SELECT count(*) FROM account) AS accounts
    `)).rows[0];
    const seeded = await snapshot();
    assert.ok(Number(seeded.donations) > 0 && Number(seeded.ledger) > 0);
    runDatabaseCommand("migrate", connection);
    runDatabaseCommand("seed", connection);
    assert.deepEqual(await snapshot(), seeded);
    service = await startTestService(connection);
    anonymous = await startTestService(connection, false);
    for (const [role, portal, names] of groups) {
      for (const name of names) {
        assert.equal((await service.login(name, portal, password(name))).role, role);
      }
    }
    assert.equal((await service.login("admin", "donor", "admin")).role, "admin");
    const independentAdmin = await service.request("/api/auth/login", {
      ...jsonPost({ username: "admin", password: "admin", portal: "organization" }),
      headers: { "content-type": "application/json", cookie: "" }
    });
    assert.equal(independentAdmin.response.status, 200);
    const adminCookie = independentAdmin.response.headers.get("set-cookie").split(";")[0];
    const asAdmin = { request: (url, init = {}) => service.request(url, { ...init, headers: { ...init.headers, cookie: adminCookie } }) };
    const org = await service.request("/api/auth/demo-accounts?portal=organization");
    const donorCreds = await service.request("/api/auth/demo-accounts?portal=donor");
    assert.equal(org.body.length, 6);
    assert.equal(donorCreds.body.length, 15);
    assert.ok([...org.body, ...donorCreds.body].every((row) => row.password === password(row.username)));
    assert.equal((await send(anonymous, "/api/auth/login", "POST", { username: "admin", password: "admin", portal: "donor" })).response.status, 401);
    assert.equal((await anonymous.http("/api/auth/demo-accounts?portal=donor")).status, 404);
    for (const name of ["south.staff", "central.staff", "east.staff", "bloodbank.demo", "renamed.legacy.bank", "donor1", "donor2"]) {
      assert.equal((await send(service, "/api/auth/login", "POST", { username: name, password: demoPassword,
        portal: name.startsWith("donor") ? "donor" : "organization" })).response.status, 401);
    }
    await service.login("stjohns", "organization", password("stjohns"));
    assert.equal((await service.request("/api/admin/accounts")).response.status, 403);
    const hospital = (await send(service, "/api/requests", "POST", { blood_group: "A+", units_needed: 3, purpose: "emergency" })).body.requestId;
    const recommendations = (await service.request("/api/requests/" + hospital + "/bank-recommendations")).body;
    const bankId = recommendations.find((row) => row.name.includes("Rotary")).id;
    assert.equal((await send(service, "/api/requests/" + hospital + "/bank-invitations", "POST", { bank_id: bankId, quantity: 2 })).response.status, 201);
    await service.login("aditya", "donor", password("aditya"));
    const map = (await service.request("/api/map/institutions")).body;
    assert.equal(map.institutions.filter((row) => row.is_demo && row.latitude !== null && row.longitude !== null).length, 6);
    assert.ok(map.donor.latitude);
    assert.deepEqual(map.institutions.flatMap((row) => row.compatible_requests.map((entry) => entry.id)), [hospital]);
    assert.equal((await send(service, "/api/request-notifications/" + hospital + "/respond", "POST", { decision: "accepted" })).body.status, "pending");
    assert.equal((await send(service, "/api/location", "PUT", { address: "Synthetic pin check", latitude: "12.91", longitude: "77.58" })).response.status, 200);
    assert.equal((await service.request("/api/location")).body.address, "Synthetic pin check");
    await service.login("rahul", "donor", password("rahul"));
    assert.ok((await service.request("/api/map/institutions")).body.institutions.every((row) => row.compatible_requests.length === 0));
    await service.login("rotaryttk", "organization", password("rotaryttk"));
    const transfer = (await send(service, "/api/bank/notifications/" + hospital + "/transfer", "POST",
      { blood_group: "O-", quantity: 2, submission_key: "phase-five-combined" })).body;
    assert.equal(transfer.status, "fulfilled");
    const bankRequest = (await send(service, "/api/requests", "POST", { blood_group: "O+", units_needed: 1 })).body.requestId;
    await service.login("karthik", "donor", password("karthik"));
    assert.equal((await send(service, "/api/request-notifications/" + bankRequest + "/respond", "POST", { decision: "accepted" })).body.status, "fulfilled");

    const newProfile = { username: "phase5.hospital", password: "An isolated test credential", role: "hospital",
      institution_name: "Synthetic Hospital", address: "Synthetic Lane" };
    const created = await send(asAdmin, "/api/admin/accounts", "POST", newProfile);
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    const endpoint = "/api/admin/accounts/" + created.body.id;
    assert.equal((await send(asAdmin, endpoint, "PATCH", { institution_name: "Corrected Hospital" })).response.status, 200);
    assert.equal((await asAdmin.request(endpoint)).body.institution_name, "Corrected Hospital");
    assert.equal((await send(asAdmin, endpoint + "/state", "PUT", { action: "deactivate" })).response.status, 200);
    assert.equal((await send(service, "/api/auth/login", "POST", { ...newProfile, portal: "organization" })).response.status, 401);
    assert.equal((await send(asAdmin, endpoint + "/state", "PUT", { action: "restore" })).response.status, 200);
    assert.equal((await send(asAdmin, endpoint + "/password", "PUT", { password: "A reset test credential" })).response.status, 200);
    assert.equal((await service.login("phase5.hospital", "organization", "A reset test credential")).role, "hospital");
    assert.equal((await send(asAdmin, "/api/admin/accounts", "POST", {
      ...newProfile, username: "phase5.bank", role: "blood-bank", institution_name: "Synthetic Bank"
    })).response.status, 201);
    assert.equal((await send(asAdmin, "/api/admin/accounts", "POST", {
      username: "phase5.donor", password: newProfile.password, role: "donor", name: "Synthetic Admin Donor",
      city: "Bengaluru", blood_group: "O+", gender: "female", birth_date: "1995-01-01"
    })).response.status, 201);
    assert.equal((await send(asAdmin, "/api/admin/banks/" + bankId + "/inventory/adjustments", "POST",
      { blood_group: "O-", direction: "remove", quantity: 2147483647, reason: "Rejected adjustment" })).response.status, 409);
    assert.equal((await send(asAdmin, "/api/requests/" + hospital + "/contributions/" + transfer.contributionId + "/annotations", "POST",
      { reason: "Synthetic audit review" })).response.status, 201);
    const combined = (await asAdmin.request("/api/requests/" + hospital)).body;
    assert.equal(combined.fulfilled_units, 3);
    assert.equal(combined.contributions[0].annotations[0].reason, "Synthetic audit review");
    const aditya = (await asAdmin.request("/api/admin/accounts?q=aditya")).body[0];
    assert.equal((await send(asAdmin, "/api/admin/accounts/" + aditya.id, "PATCH", { name: "Aditya Phase Five" })).response.status, 200);
    assert.equal((await send(asAdmin, "/api/admin/accounts/" + aditya.id + "/password", "PUT",
      { password: "A modified seeded password" })).response.status, 200);
    runDatabaseCommand("seed", connection);
    await service.stop();
    service = await startTestService(connection);
    const login = await service.login("aditya", "donor", "A modified seeded password");
    assert.equal((await service.request("/api/donor-management/" + login.donorRef)).body.name, "Aditya Phase Five");
    assert.equal((await service.request("/api/location")).body.latitude, 12.91);
    assert.equal((await service.request("/api/auth/demo-accounts?portal=donor")).body.find((entry) => entry.username === "aditya").password, null);
    await testStep6A(database, connection);
    await testStep6B(database, connection);
  } finally {
    await Promise.all([service?.stop(), anonymous?.stop(), database.end()]);
    try { await adminDatabase.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await adminDatabase.end(); }
  }
}

async function testStep6A(database, connection) {
  let primary = await startTestService(connection);
  const second = await startTestService(connection);
  const nonDemo = await startTestService(connection, false);
  const calendar = "/api/application-date", requests = "/api/requests", inventory = "/api/bank/inventory";
  const change = (account, url, method, body = {}) => account.request(url, { ...jsonPost(body), method });
  const setDate = async (account, date) => {
    const result = await change(account, calendar, "PUT", { date });
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const authenticate = async (name, portal, server = primary, password = name === "admin" ? "admin" : `Bengaluru-${name}-26!`) => {
    const auth = await server.request("/api/auth/login", { ...jsonPost({ username: name, portal, password }),
      headers: { "content-type": "application/json", cookie: "" } });
    assert.equal(auth.response.status, 200);
    const cookie = auth.response.headers.get("set-cookie").split(";")[0];
    const on = (getServer) => ({
      request: (url, init = {}) => getServer().request(url, { ...init, headers: { ...init.headers, cookie } })
    });
    return { ...on(() => server), on, ref: auth.body.donorRef, expires: auth.body.expires };
  };
  const requestBody = (purpose, blood_group = "A+", units_needed = 2) => ({ purpose, blood_group, units_needed });
  const create = async (role, body) => {
    const result = await change(role, requests, "POST", body);
    assert.equal(result.response.status, 201, JSON.stringify(result.body));
    return result.body.requestId;
  };
  const record = (donor) => donor.request("/api/donor-management/" + donor.ref).then((r) => r.body);
  const view = (role, id) => role.request(requests + "/" + id).then((r) => r.body);
  const reply = (donor, id) => change(donor, "/api/request-notifications/" + id + "/respond", "POST", { decision: "accepted" });
  const invite = (role, id, ref) => change(role, requests + "/" + id + "/invitations", "POST", { donor_ref: ref });
  const inviteBank = (role, id, bank_id) => change(role, requests + "/" + id + "/bank-invitations", "POST", { bank_id, quantity: 1 });
  const units = async (bank, group) => (await bank.request(inventory)).body.stock.find((row) => row.blood_group === group).available_units;
  try {
    const admin = await authenticate("admin", "organization");
    const staff = await authenticate("stjohns", "organization");
    const bank = await authenticate("rotaryttk", "organization", second);
    const male = await authenticate("vikram", "donor", second);
    const female = await authenticate("ananya", "donor", second);
    const another = await authenticate("divya", "donor", second);
    const genuine = await authenticate("genuine.hospital", "organization", nonDemo, "Actual test passphrase");
    assert.equal((await primary.request(calendar)).response.status, 401);
    const actual = (await admin.request(calendar)).body;
    assert.deepEqual(actual, { date: actual.today, today: actual.today, custom: false, can_edit: true });
    const day = offsetDate(actual.today, 3650);
    assert.equal((await change(genuine, calendar, "PUT", { date: day })).response.status, 403);
    assert.equal((await change(admin, calendar, "PUT", { date: "2036-02-30" })).response.status, 400);
    for (const role of [male, staff, bank, admin]) assert.equal((await setDate(role, day)).date, day);
    for (const role of [female, staff, bank, admin]) assert.equal((await role.request(calendar)).body.date, day);
    assert.equal((await genuine.request(calendar)).body.can_edit, false);
    assert.equal((await male.request("/api/auth/me")).body.expires, male.expires);

    assert.equal((await change(staff, requests, "POST", requestBody("normal", "ALL"))).response.status, 400);
    assert.equal((await change(staff, requests, "POST", requestBody("normal", "A+", null))).response.status, 400);
    assert.equal((await change(staff, requests, "POST", { ...requestBody("camp", "ALL", null), audience: "targeted" })).response.status, 400);
    const emergency = await create(staff, requestBody("emergency"));
    const normal = await create(staff, requestBody("normal"));
    const bankEmergency = await create(bank, requestBody("emergency"));
    const unlimited = await create(bank, requestBody("camp", "ALL", null));
    const finite = await create(staff, requestBody("camp", "A+", 1));
    const { rows: [{ id: bankId }] } = await database.query("SELECT id FROM account WHERE username = 'rotaryttk'");
    assert.equal((await inviteBank(staff, emergency, bankId)).response.status, 201);
    assert.equal((await inviteBank(staff, normal, bankId)).response.status, 403);
    assert.equal((await inviteBank(staff, finite, bankId)).response.status, 403);
    assert.equal((await inviteBank(bank, bankEmergency, bankId)).response.status, 403);
    assert.equal((await invite(staff, emergency, male.ref)).response.status, 201);
    assert.equal((await invite(staff, normal, male.ref)).response.status, 201);
    assert.equal((await invite(bank, unlimited, male.ref)).response.status, 403);
    assert.equal((await view(staff, normal)).audience, "general");
    assert.equal((await view(bank, unlimited)).opened_on, day);
    assert.equal((await view(bank, unlimited)).remaining_units, null);
    assert.ok((await bank.request(requests + "/" + unlimited + "/recommendations")).body.matches.some((row) => row.donorRef === female.ref));
    assert.ok((await female.request("/api/map/institutions")).body.institutions
      .some((site) => site.compatible_requests.some((row) => row.id === unlimited && row.remaining_units === null)));

    const beforeFemale = await units(bank, "A+"), beforeMale = await units(bank, "A-");
    const first = await reply(female, unlimited);
    assert.equal(first.body.status, "pending", JSON.stringify(first.body));
    assert.equal((await reply(female, unlimited)).body.donationId, first.body.donationId);
    const contribution = await reply(male, unlimited);
    assert.equal(contribution.body.status, "pending", JSON.stringify(contribution.body));
    assert.equal(await units(bank, "A+"), beforeFemale + 1);
    assert.equal(await units(bank, "A-"), beforeMale + 1);
    assert.equal((await view(bank, unlimited)).fulfilled_units, 2);
    assert.equal((await record(male)).last_donation, day);
    assert.equal((await record(male)).available, 0);
    assert.equal((await change(male, "/api/donors/" + male.ref + "/availability", "PUT", { available: 1 })).body.available, 0);
    assert.equal((await reply(male, normal)).response.status, 400);
    assert.equal((await reply(another, finite)).body.status, "fulfilled");

    await setDate(admin, offsetDate(day, -1));
    assert.equal((await view(bank, unlimited)).status, "scheduled");
    assert.equal((await change(bank, requests + "/" + unlimited + "/close", "POST")).response.status, 409);
    assert.equal((await record(male)).eligibility, "unknown");
    assert.equal((await change(male, "/api/donor-management/" + male.ref + "/donations", "POST")).response.status, 409);
    assert.equal(await units(bank, "A-"), beforeMale);
    assert.equal((await change(bank, inventory + "/adjustments", "POST",
      { blood_group: "A-", direction: "add", quantity: 1, reason: "Chronology check" })).response.status, 409);
    for (const [account, interval] of [[male, 90], [female, 120]]) {
      await setDate(admin, offsetDate(day, interval - 1));
      assert.deepEqual([(await record(account)).available, (await record(account)).waiting_days], [0, 1]);
      await setDate(admin, offsetDate(day, interval));
      assert.deepEqual([(await record(account)).available, (await record(account)).eligibility], [1, "eligible"]);
    }
    const restriction = "/api/donor-management/" + male.ref + "/restriction";
    assert.equal((await change(staff, restriction, "PUT", { reason: "Synthetic restriction" })).response.status, 200);
    assert.equal((await record(male)).available, 0);
    await change(male, "/api/donors/" + male.ref + "/availability", "PUT", { available: 0 });
    await change(staff, restriction, "PUT", { reason: "" });
    assert.equal((await record(male)).available, 0);
    assert.equal((await record(male)).eligibility, "eligible");
    assert.equal((await change(male, "/api/donors/" + male.ref + "/availability", "PUT", { available: 1 })).body.available, 1);
    const closed = await change(bank, requests + "/" + unlimited + "/close", "POST");
    assert.equal(closed.body.status, "closed");
    assert.equal(closed.body.closed_on, offsetDate(day, 120));
    assert.equal(closed.body.fulfilled_units, 2);
    const { rows: [{ real_time }] } = await database.query(`
      SELECT abs(extract(epoch FROM CURRENT_TIMESTAMP - recorded_at)) < 600 AS real_time
        FROM donor_donation WHERE id = $1
    `, [first.body.donationId]);
    assert.equal(real_time, true);
    await primary.stop();
    primary = await startTestService(connection);
    const recovered = admin.on(() => primary);
    assert.equal((await recovered.request(calendar)).body.date, offsetDate(day, 120));
    const reset = await setDate(recovered, null);
    assert.equal(reset.date, reset.today);
    assert.equal(reset.custom, false);
    assert.equal((await bank.request(calendar)).body.date, reset.today);
    assert.equal((await view(bank, unlimited)).status, "closed");
    assert.equal((await view(bank, unlimited)).fulfilled_units, 2);
  } finally {
    await Promise.all([primary.stop(), second.stop(), nonDemo.stop()]);
  }
}

async function testStep6B(database, connection) {
  const first = await startTestService(connection);
  const second = await startTestService(connection);
  const accounts = "/api/admin/accounts", requests = "/api/requests", roster = "/api/donor-management";
  const inventory = "/api/bank/inventory", notifications = "/api/bank/notifications";
  const password = "Synthetic Step 6B passphrase";
  const send = (role, url, method, body = {}) => role.request(url, { ...jsonPost(body), method });
  async function login(server, username, portal, pass = `Bengaluru-${username}-26!`) {
    const result = await server.request("/api/auth/login", { ...jsonPost({ username, password: pass, portal }),
      headers: { "content-type": "application/json", cookie: "" } });
    assert.equal(result.response.status, 200);
    const cookie = result.response.headers.get("set-cookie").split(";")[0];
    return { ref: result.body.donorRef, request: (url, init = {}) => server.request(url, {
      ...init, headers: { ...init.headers, cookie }
    }) };
  }
  const view = (role, url) => role.request(url).then((result) => result.body);
  const respond = (donor, id) => send(donor, "/api/request-notifications/" + id + "/respond", "POST", { decision: "accepted" });
  const balance = async (bank, group) => (await view(bank, inventory)).stock.find((item) => item.blood_group === group).available_units;
  async function createRequest(role, purpose, blood_group, units_needed) {
    const result = await send(role, requests, "POST", { purpose, blood_group, units_needed, latitude: 0, longitude: 0 });
    assert.equal(result.response.status, 201, JSON.stringify(result.body));
    return result.body.requestId;
  }
  const removeRequest = (role, id) => send(role, requests + "/" + id, "DELETE", { confirmation: String(id) });
  const donationUrl = (donor, id) => roster + "/" + donor.ref + "/donations/" + id;
  const removeDonation = (role, donor, id) => send(role, donationUrl(donor, id), "DELETE", { confirmation: String(id) });
  try {
    const admin = await login(first, "admin", "organization", "admin");
    const hospital = await login(first, "stjohns", "organization");
    const rotary = await login(second, "rotaryttk", "organization");
    const redcross = await login(second, "redcross", "organization");
    const calendar = await view(admin, "/api/application-date");
    const day = offsetDate(calendar.today, 4000);
    assert.equal((await send(admin, "/api/application-date", "PUT", { date: day })).response.status, 200);
    const hospitals = await view(rotary, "/api/institutions/hospital");
    assert.ok(hospitals.some((row) => row.name.includes("St. John") && row.mobile && row.latitude));
    const banks = await view(hospital, "/api/institutions/blood-bank");
    assert.equal(banks.filter((row) => row.is_demo).length, 3);
    assert.ok(banks.some((row) => row.name === "Synthetic Bank" && !row.is_demo));
    assert.ok(banks.every((row) => row.stock.length === 8));
    assert.equal((await hospital.request("/api/bank/inventory")).response.status, 403);
    assert.equal((await hospital.request("/api/institutions/hospital")).response.status, 403);
    assert.equal((await rotary.request("/api/institutions/blood-bank")).response.status, 403);
    assert.ok((await view(hospital, "/api/donors")).filter((row) => row.available === 1).length > 5);
    const rotarySite = banks.find((row) => row.name.includes("Rotary"));
    const types = ["hospital", "blood-bank"];
    for (const role of types) {
      const result = await send(admin, accounts, "POST", { username: `step6b.${role}`, role, password,
        institution_name: "Synthetic test institution", latitude: "12.85", longitude: "77.65" });
      assert.equal(result.response.status, 201, JSON.stringify(result.body));
      assert.equal((await view(admin, accounts + "/" + result.body.id)).latitude, 12.85);
    }
    assert.equal((await send(admin, accounts, "POST", { username: "step6b.invalid", role: "hospital", password,
      institution_name: "Invalid location", latitude: "12.8" })).response.status, 400);

    async function donor(name, blood_group, pin = {}) {
      const username = "step6b." + name;
      const result = await send(admin, accounts, "POST", { username, role: "donor", password, name: "Synthetic " + name,
        birth_date: "1995-01-01", gender: "female", city: "Bengaluru", blood_group, ...pin });
      assert.equal(result.response.status, 201, JSON.stringify(result.body));
      const role = await login(second, username, "donor", password);
      assert.equal((await send(hospital, roster + "/" + role.ref + "/verification", "PUT", { verified: true })).response.status, 200);
      assert.equal((await send(role, "/api/donors/" + role.ref + "/availability", "PUT", { available: 1 })).body.available, 1);
      return role;
    }
    const linked = await donor("linked", "O-", { address: "Synthetic Lane", latitude: "12.91", longitude: "77.61" });
    const mixed = await donor("mixed", "A+");
    const detached = await donor("detached", "B+");
    assert.equal((await view(linked, "/api/location")).latitude, 12.91);
    assert.equal((await view(mixed, "/api/location")).latitude, null);
    const proposal = await send(hospital, roster + "/" + linked.ref + "/proposals", "POST", {
      address: "Synthetic New Lane", latitude: "12.92", longitude: "77.62"
    });
    assert.equal(proposal.response.status, 201, JSON.stringify(proposal.body));
    assert.equal((await view(linked, "/api/location")).latitude, 12.91);
    assert.equal((await send(linked, roster + "/" + linked.ref + "/proposals/" + proposal.body.id, "PATCH",
      { decision: "accepted" })).response.status, 200);
    assert.deepEqual(await view(linked, "/api/location"), {
      address: "Synthetic New Lane", latitude: 12.92, longitude: 77.62, location_precision: "user-pin"
    });

    const hospitalRequest = await createRequest(hospital, "emergency", "A+", 4);
    const bankRequest = await createRequest(rotary, "camp", "ALL", 1);
    const opened = await view(rotary, requests + "/" + bankRequest);
    assert.equal(opened.latitude, rotarySite.latitude);
    const { rows: [stored] } = await database.query("SELECT latitude, longitude FROM hospital_request WHERE id = $1", [bankRequest]);
    assert.deepEqual(stored, { latitude: rotarySite.latitude, longitude: rotarySite.longitude });
    const invite = (id, bank_id, quantity) => send(hospital, requests + "/" + id + "/bank-invitations", "POST", { bank_id, quantity });
    assert.equal((await invite(hospitalRequest, rotarySite.id, 2)).response.status, 201);
    assert.equal((await invite(hospitalRequest, banks.find((row) => row.name.includes("Red Cross")).id, 1)).response.status, 201);
    const mixedDonation = (await respond(mixed, hospitalRequest)).body.donationId;
    assert.ok(mixedDonation);
    const transfer = (role, key) => send(role, notifications + "/" + hospitalRequest + "/transfer", "POST",
      { blood_group: "O-", quantity: 1, submission_key: key });
    assert.equal((await transfer(rotary, "step6b-rotary-1")).response.status, 200);
    assert.equal((await transfer(redcross, "step6b-redcross")).response.status, 200);
    const progress = (await view(rotary, notifications)).notifications.find((row) => row.id === hospitalRequest);
    assert.deepEqual([progress.units_needed, progress.fulfilled_units, progress.remaining_units, progress.requested_units, progress.contributed_units], [4, 3, 1, 2, 1]);
    const finalTransfer = await transfer(rotary, "step6b-rotary-2");
    assert.equal(finalTransfer.body.status, "fulfilled", JSON.stringify(finalTransfer.body));
    const annotation = await send(admin, requests + "/" + hospitalRequest + "/contributions/" + finalTransfer.body.contributionId + "/annotations",
      "POST", { reason: "Synthetic deletion audit" });
    assert.equal(annotation.response.status, 201);
    assert.equal((await removeRequest(hospital, hospitalRequest)).response.status, 403);
    assert.equal((await send(admin, requests + "/" + hospitalRequest, "DELETE")).response.status, 400);
    const beforeDeletion = await balance(rotary, "O-");
    await database.query("ALTER TABLE bank_stock_transaction ADD CONSTRAINT step6b_test_detachment CHECK (removed_request_id IS NULL) NOT VALID");
    try {
      assert.equal((await removeRequest(admin, hospitalRequest)).response.status, 500);
      assert.equal((await view(hospital, requests + "/" + hospitalRequest)).contributions.length, 4);
      assert.equal(await balance(rotary, "O-"), beforeDeletion);
      assert.ok((await view(rotary, notifications)).notifications.some((row) => row.id === hospitalRequest));
      assert.equal((await database.query("SELECT count(*)::int AS n FROM audit_event WHERE event_type = 'admin_request_deleted'")).rows[0].n, 0);
    } finally {
      await database.query("ALTER TABLE bank_stock_transaction DROP CONSTRAINT step6b_test_detachment");
    }
    assert.equal((await removeRequest(admin, hospitalRequest)).response.status, 200);
    assert.equal(await balance(rotary, "O-"), beforeDeletion);
    assert.equal((await hospital.request(requests + "/" + hospitalRequest)).response.status, 404);
    assert.equal((await view(rotary, notifications)).notifications.some((row) => row.id === hospitalRequest), false);
    assert.equal((await view(mixed, "/api/request-notifications")).notifications.some((row) => row.id === hospitalRequest), false);
    assert.equal((await view(mixed, roster + "/" + mixed.ref)).history[0].id, mixedDonation);
    const { rows: [cleanup] } = await database.query(`
      SELECT (SELECT count(*)::int FROM bank_invitation WHERE request_id = $1) AS invitations,
             (SELECT count(*)::int FROM request_response WHERE request_id = $1) AS responses,
             (SELECT count(*)::int FROM request_contribution WHERE request_id = $1) AS contributions,
             (SELECT count(*)::int FROM contribution_annotation WHERE contribution_id = $2) AS annotations,
             (SELECT count(*)::int FROM bank_stock_transaction WHERE removed_request_id = $1 AND request_id IS NULL) AS retained
    `, [hospitalRequest, finalTransfer.body.contributionId]);
    assert.deepEqual(cleanup, { invitations: 0, responses: 0, contributions: 0, annotations: 0, retained: 3 });

    const linkedResult = await respond(linked, bankRequest);
    assert.equal(linkedResult.body.status, "fulfilled");
    const linkedId = linkedResult.body.donationId;
    assert.equal((await view(linked, roster + "/" + linked.ref)).available, 0);
    const adjust = (direction, quantity) => send(rotary, inventory + "/adjustments", "POST",
      { blood_group: "O-", direction, quantity, reason: "Synthetic balance check" });
    assert.equal((await adjust("remove", await balance(rotary, "O-"))).response.status, 201);
    assert.equal((await removeDonation(hospital, linked, linkedId)).response.status, 403);
    const blocked = await removeDonation(admin, linked, linkedId);
    assert.equal(blocked.body.code, "insufficient-stock", JSON.stringify(blocked.body));
    assert.equal((await view(rotary, requests + "/" + bankRequest)).status, "fulfilled");
    assert.equal((await view(linked, roster + "/" + linked.ref)).donation_count, 1);
    assert.equal((await adjust("add", 1)).response.status, 201);
    assert.equal((await send(admin, donationUrl(linked, linkedId), "DELETE", { confirmation: "0" })).response.status, 400);
    await database.query("ALTER TABLE audit_event ADD CONSTRAINT step6b_test_donation_audit CHECK (event_type <> 'admin_donation_deleted') NOT VALID");
    try {
      assert.equal((await removeDonation(admin, linked, linkedId)).response.status, 500);
      assert.equal(await balance(rotary, "O-"), 1);
      const unchanged = await view(rotary, requests + "/" + bankRequest);
      assert.deepEqual([unchanged.status, unchanged.fulfilled_units, unchanged.contributions.length], ["fulfilled", 1, 1]);
      assert.equal((await view(linked, roster + "/" + linked.ref)).donation_count, 1);
      const movements = (await view(rotary, inventory)).history;
      assert.ok(movements.some((row) => row.donation_id === linkedId));
      assert.ok(!movements.some((row) => row.kind === "donor-credit-reversal"));
    } finally {
      await database.query("ALTER TABLE audit_event DROP CONSTRAINT step6b_test_donation_audit");
    }
    assert.equal((await removeDonation(admin, linked, linkedId)).response.status, 200);
    assert.equal((await removeDonation(admin, linked, linkedId)).response.status, 404);
    const reopened = await view(rotary, requests + "/" + bankRequest);
    assert.deepEqual([reopened.status, reopened.fulfilled_units, reopened.contributions.length], ["pending", 0, 0]);
    const restored = await view(linked, roster + "/" + linked.ref);
    assert.deepEqual([restored.donation_count, restored.last_donation, restored.next_eligible_date, restored.eligibility, restored.available],
      [0, null, day, "eligible", 1]);
    assert.equal(await balance(rotary, "O-"), 0);
    const ledger = (await view(rotary, inventory)).history;
    const credit = ledger.find((row) => row.removed_donation_id === linkedId);
    assert.ok(credit && ledger.some((row) => row.reverses_transaction_id === credit.id && row.quantity_change === -1));
    const standalone = await send(linked, roster + "/" + linked.ref + "/donations", "POST");
    assert.equal(standalone.response.status, 201);
    const linkedAccount = (await view(admin, accounts + "?q=step6b.linked"))[0];
    assert.equal((await send(admin, accounts + "/" + linkedAccount.id + "/state", "PUT", { action: "deactivate" })).response.status, 200);
    assert.equal((await hospital.request(roster + "/" + linked.ref)).response.status, 404);
    assert.equal((await view(admin, roster + "/" + linked.ref)).donation_count, 1);
    assert.equal((await removeDonation(admin, linked, standalone.body.id)).response.status, 200);
    assert.equal((await view(admin, roster + "/" + linked.ref)).donation_count, 0);
    assert.equal((await send(admin, accounts + "/" + linkedAccount.id + "/state", "PUT", { action: "restore" })).response.status, 200);

    const detachedRequest = await createRequest(rotary, "normal", "B+", 1);
    const detachedId = (await respond(detached, detachedRequest)).body.donationId;
    const before = await balance(rotary, "B+");
    assert.equal((await removeRequest(admin, detachedRequest)).response.status, 200);
    assert.equal((await view(detached, roster + "/" + detached.ref)).donation_count, 1);
    assert.equal(await balance(rotary, "B+"), before);
    const correction = await send(admin, donationUrl(detached, detachedId), "PATCH", {
      date: offsetDate(day, -1), reason: "Cannot change the date of a retained stock credit"
    });
    assert.equal(correction.response.status, 409);
    assert.equal(correction.body.code, "linked-donation");
    assert.equal((await removeDonation(admin, detached, detachedId)).response.status, 200);
    assert.equal(await balance(rotary, "B+"), before - 1);
    const { rows: [audit] } = await database.query(`
      SELECT count(*) FILTER (WHERE event_type = 'admin_request_deleted')::int AS requests,
             count(*) FILTER (WHERE event_type = 'admin_donation_deleted')::int AS donations FROM audit_event
    `);
    assert.deepEqual(audit, { requests: 2, donations: 3 });
    assert.equal((await send(admin, "/api/application-date", "PUT", { date: null })).response.status, 200);
  } finally {
    await Promise.all([first.stop(), second.stop()]);
  }
}

loadLocalEnvironment();
await testBrowserSyntax();
testMatcherCli();
await testAuthEngine();
await testEligibilityEngine();
console.log("C authentication, matcher, priority, standalone demo, and browser syntax checks passed.");
if (process.env.TEST_DATABASE_URL) {
  try {
    await testService(process.env.TEST_DATABASE_URL);
    await testPhase5(process.env.TEST_DATABASE_URL);
    console.log("Phases 1–5 and Steps 6A–6B PostgreSQL integration, calendar, directory access, campaigns, and administration checks passed.");
  } catch (error) {
    if (error instanceof assert.AssertionError || !error.code) throw error;
    logDatabaseError("PostgreSQL integration checks failed. Check TEST_DATABASE_URL and test database permissions", error);
    process.exitCode = 1;
  }
} else {
  console.log("PostgreSQL integration checks skipped. Set TEST_DATABASE_URL to a separate test database.");
}
