import { isVerifier, runAuth } from "./auth-engine.mjs";
import { inTransaction } from "./database.mjs";
import { applicationDate } from "./application-date.mjs";

const sessionHours = 8;
const cookieName = "bdf_session";
const tokenPattern = /^[0-9a-f]{64}$/;
const organizationRoles = ["hospital", "blood-bank"];
const dashboards = ["donor", ...organizationRoles, "admin"];
const registrationErrors = {
  username: "Use 3–32 letters, digits, dots, underscores or hyphens. Start with a letter or digit.",
  password: "Use a password of 12–128 UTF-8 bytes.",
  profile: "Enter a name and city within the field limits.",
  "blood-group": "Select a valid blood group.",
  invalid: "Registration fields contain invalid data."
};

function cookieOptions(request) {
  return { httpOnly: true, sameSite: "strict", secure: request.secure };
}

function publicAccount(row, expiresAt) {
  return {
    username: row.username,
    role: row.role,
    donorRef: row.donor_ref,
    hospitalId: row.hospital_id,
    verified: row.verified,
    dashboard: `/dashboard/${row.role}`,
    expires: expiresAt.getTime()
  };
}

export function installAuth(app, { database, demoMode, sendPage, asyncRoute }) {
  const demo = demoMode ? "1" : "0";
  async function allowed(user, action, owner, target) {
    if (!user) return false;
    return (await runAuth("access", [user.role, user.is_demo ? "1" : "0", demo, action, owner, target])) === "allowed";
  }

  function requirePermission(action, scope = () => []) {
    return asyncRoute(async (request, response, next) => {
      if (!request.user) return response.status(401).json({ error: "Please sign in." });
      if (!await allowed(request.user, action, ...scope(request))) {
        return response.status(403).json({ error: "Your account does not have access to this resource." });
      }
      next();
    });
  }

  const readSession = asyncRoute(async (request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    const token = (request.headers.cookie || "").split(";").map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    if (token && tokenPattern.test(token)) {
      request.sessionToken = token;
      const { rows: [user] } = await database.query(`
        SELECT a.id, a.username, a.role, a.donor_ref, a.hospital_id, a.verified, a.is_demo, s.expires_at
          FROM account_session s JOIN account a ON a.id = s.account_id
         WHERE s.token_hash = sha256(decode($1, 'hex')) AND s.expires_at > CURRENT_TIMESTAMP AND a.disabled_at IS NULL
      `, [token]);
      request.user = user;
    }
    next();
  });

  app.get("/", (request, response) => response.redirect("/login/donor"));
  app.get(["/login/donor", "/login/organization", "/register/donor"], readSession, asyncRoute(async (request, response) => {
    if (await allowed(request.user, "session")) {
      return response.redirect(publicAccount(request.user, request.user.expires_at).dashboard);
    }
    sendPage(request, response);
  }));
  app.get("/dashboard/:role", readSession, asyncRoute(async (request, response) => {
    if (!dashboards.includes(request.params.role)) return response.sendStatus(404);
    if (!request.user) return response.redirect(request.params.role === "donor" ? "/login/donor" : "/login/organization");
    if (!await allowed(request.user, "dashboard", "", request.params.role)) return response.sendStatus(403);
    sendPage(request, response);
  }));

  app.use("/api", (request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    if (request.headers.origin && request.headers.origin !== `${request.protocol}://${request.get("host")}`) {
      return response.status(403).json({ error: "Cross-site request denied." });
    }
    next();
  });
  app.use("/api", readSession);

  app.get("/api/auth/config", (request, response) => response.json({ demoMode }));
  app.get("/api/auth/demo-accounts", asyncRoute(async (request, response) => {
    if (!demoMode) return response.sendStatus(404);
    const roles = request.query.portal === "donor" ? ["donor"]
      : request.query.portal === "organization" ? organizationRoles : null;
    if (!roles) return response.status(400).json({ error: "Select a sign-in page." });
    const { rows } = await database.query(`
      SELECT username, role, password_hash, demo_key FROM account
       WHERE is_demo AND disabled_at IS NULL AND role = ANY($1::text[]) ORDER BY username
    `, [roles]);
    const accounts = [];
    for (const row of rows) {
      const password = await runAuth("demo", [row.password_hash, demo, row.demo_key, row.username]);
      accounts.push({ username: row.username, role: row.role, password: password || null });
    }
    response.json(accounts);
  }));

  app.post("/api/auth/login", asyncRoute(async (request, response) => {
    const { username, password, portal } = request.body ?? {};
    let account;
    if (typeof username === "string" && username.length <= 32 && !username.includes("\0")) {
      const result = await database.query(`
        SELECT id, username, password_hash, role, donor_ref, hospital_id, is_demo, verified
          FROM account WHERE lower(username COLLATE "C") = lower($1::text COLLATE "C") AND disabled_at IS NULL
      `, [username]);
      account = result.rows[0];
    }
    const invalid = () => response.status(401).json({ error: "Incorrect username or password for this sign-in page." });
    const token = await runAuth("login", [
      typeof password === "string" ? password : "",
      account?.password_hash,
      typeof portal === "string" ? portal : "",
      account?.role,
      account?.is_demo ? "1" : "0",
      demo
    ]);
    if (!tokenPattern.test(token) || !account) return invalid();

    const session = await inTransaction(database, async (client) => {
      const { rows: [current] } = await client.query(`
        SELECT id FROM account
         WHERE id = $1 AND password_hash = $2 AND role = $3 AND is_demo = $4 AND disabled_at IS NULL FOR SHARE
      `, [account.id, account.password_hash, account.role, account.is_demo]);
      if (!current) return undefined;
      await client.query("DELETE FROM account_session WHERE expires_at <= CURRENT_TIMESTAMP OR token_hash = sha256(decode($1, 'hex'))", [
        request.sessionToken ?? null
      ]);
      const { rows: [created] } = await client.query(`
        INSERT INTO account_session (token_hash, account_id, expires_at)
        VALUES (sha256(decode($1, 'hex')), $2, CURRENT_TIMESTAMP + $3::integer * INTERVAL '1 hour') RETURNING expires_at
      `, [token, account.id, sessionHours]);
      return created;
    });
    if (!session) return invalid();
    response.cookie(cookieName, token, { ...cookieOptions(request), maxAge: sessionHours * 60 * 60 * 1000 });
    response.json(publicAccount(account, session.expires_at));
  }));

  app.post("/api/auth/register", asyncRoute(async (request, response) => {
    const fields = ["username", "password", "name", "blood_group", "city"].map((key) => {
      const value = request.body?.[key];
      return typeof value === "string" ? (key === "password" ? value : value.trim()) : "";
    });
    const verifier = await runAuth("register", fields);
    const duplicate = () => response.status(409).json({ error: "This username is unavailable." });
    if (verifier === "reserved") return duplicate();
    if (!isVerifier(verifier)) return response.status(400).json({ error: registrationErrors[verifier] || registrationErrors.invalid });
    const date = typeof request.body?.birth_date === "string" ? request.body.birth_date : "";
    const gender = typeof request.body?.gender === "string" ? request.body.gender : "";
    try {
      const [username, , name, bloodGroup, city] = fields;
      const ref = await inTransaction(database, async (client) => {
        const { date: today } = await applicationDate(client, true);
        const identity = await runAuth("donor-identity", [name, city, bloodGroup, gender, date, today, "optional"]);
        if (identity !== "ok") return null;
        const { rows: [row] } = await client.query(`
        WITH profile AS (
          INSERT INTO donor (ref, name, blood_group, city, birth_date, gender, consent_current, blood_group_verified, profile_active)
          VALUES ('D' || nextval('donor_registration_ref'), $1, $2, $3, NULLIF($6, '')::date, NULLIF($7, ''), 0, 0, 0) RETURNING ref
        ), registered AS (
          INSERT INTO account (username, password_hash, role, donor_ref)
          SELECT $4, $5, 'donor', ref FROM profile RETURNING donor_ref
        )
        SELECT donor_ref AS ref FROM registered
        `, [name, bloodGroup, city, username, verifier, date, gender]);
        return row.ref;
      });
      if (!ref) return response.status(400).json({ error: "Enter a valid date of birth and gender." });
      response.status(201).json({ username, donorRef: ref, verified: false });
    } catch (error) {
      if (error.code === "23505" && error.constraint === "account_username_key") return duplicate();
      throw error;
    }
  }));

  app.post("/api/auth/logout", asyncRoute(async (request, response) => {
    if (request.sessionToken) await database.query("DELETE FROM account_session WHERE token_hash = sha256(decode($1, 'hex'))", [request.sessionToken]);
    response.clearCookie(cookieName, cookieOptions(request)).json({ ok: true });
  }));
  app.get("/api/auth/me", requirePermission("session"), (request, response) => {
    response.json(publicAccount(request.user, request.user.expires_at));
  });
  return { allowed, requirePermission };
}
