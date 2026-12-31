import crypto from "crypto";
import jwt from "jsonwebtoken";
import sql from "mssql";
import { getPool as getCheckoutPool } from "./db/pool.js";
import {
  buildFrontendRedirect,
  consumeOAuthState,
  createGoogleAuthUrl,
  createGoogleMailSetupUrl,
  exchangeGoogleAuthCode,
  getFrontendOrigin,
  isGoogleOAuthConfigured,
  sanitizeReturnTo
} from "./googleOAuth.js";

const USER_COOKIE_NAME = "checkout_user_session";
/** One-time codes for CheckOut-Frontend Google sign-in handoff */
const appExchangeCodes = /* @__PURE__ */ new Map();
const APP_EXCHANGE_TTL_MS = 5 * 60 * 1000;

function setSessionCookie(res, cookieName, payload, getJwtSecret, isProduction) {
  const token = jwt.sign(payload, getJwtSecret(), { expiresIn: "8h" });
  res.cookie(cookieName, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    maxAge: 8 * 60 * 60 * 1e3
  });
}

const USER_SELECT = `
  id, username, firstName, lastName, middleName, avatar, totalBalance,
  authUserId, role, createdAt, [plan], trialEndsAt
`;

function splitName(fullName) {
  const parts = String(fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return { firstName: "", lastName: "" };
  if (parts.length === 1) return { firstName: parts[0], lastName: "" };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

function joinName(row) {
  return [row.firstName, row.middleName, row.lastName]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ");
}

async function dropLegacyAppUsers(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_users', N'U') IS NOT NULL
      DROP TABLE dbo.app_users;
  `);
}

async function nextUserId(pool) {
  try {
    const sequenced = await pool.request().query(`SELECT NEXT VALUE FOR dbo.UsersIdSeq AS nextId`);
    const id = Number(sequenced.recordset?.[0]?.nextId);
    if (Number.isFinite(id) && id > 0) return id;
  } catch {
    /* sequence is created by finance scale migrations */
  }
  const result = await pool.request().query(`SELECT ISNULL(MAX(id), 0) + 1 AS nextId FROM dbo.Users`);
  return Number(result.recordset?.[0]?.nextId) || 1;
}

/** Upsert Google sign-in into checkout.dbo.Users (username=email, authUserId=sub). */
async function upsertAppUserFromGoogle(profile) {
  const pool = await getCheckoutPool();
  await dropLegacyAppUsers(pool);

  const email = String(profile.email || "").trim().toLowerCase();
  const fullName = String(profile.name || email).trim();
  const sub = String(profile.sub || "").trim();
  const avatarUrl = String(profile.picture || "").trim() || null;
  const { firstName, lastName } = splitName(fullName);

  if (!email) {
    throw new Error("Google account did not return an email address.");
  }

  let existing = await pool.request().input("sub", sql.NVarChar, sub).query(`
    SELECT TOP 1 ${USER_SELECT}
    FROM dbo.Users WHERE authUserId = @sub
  `);
  if (!existing.recordset?.length) {
    existing = await pool.request().input("email", sql.NVarChar, email).query(`
      SELECT TOP 1 ${USER_SELECT}
      FROM dbo.Users WHERE username = @email
    `);
  }

  if (!existing.recordset?.length) {
    const id = await nextUserId(pool);
    const inserted = await pool
      .request()
      .input("id", sql.Int, id)
      .input("username", sql.NVarChar, email)
      .input("firstName", sql.NVarChar, firstName || null)
      .input("lastName", sql.NVarChar, lastName || null)
      .input("avatar", sql.NVarChar, avatarUrl)
      .input("authUserId", sql.NVarChar, sub || email)
      .input("role", sql.NVarChar, "common")
      .input("plan", sql.NVarChar, "plus").query(`
        INSERT INTO dbo.Users (
          id, username, firstName, lastName, middleName, password, avatar, totalBalance,
          authUserId, role, createdAt, defaultCategoryId, [plan], trialEndsAt, firstBudgetPlanAt, appStoreAccountToken
        )
        OUTPUT INSERTED.id, INSERTED.username, INSERTED.firstName, INSERTED.lastName, INSERTED.middleName,
               INSERTED.avatar, INSERTED.totalBalance, INSERTED.authUserId, INSERTED.role,
               INSERTED.createdAt, INSERTED.[plan], INSERTED.trialEndsAt
        VALUES (
          @id, @username, @firstName, @lastName, NULL, NULL, @avatar, 0,
          @authUserId, @role, SYSDATETIME(), NULL, @plan, NULL, NULL, NEWID()
        )
      `);
    return inserted.recordset?.[0] || null;
  }

  const row = existing.recordset[0];
  await pool
    .request()
    .input("id", sql.Int, Number(row.id))
    .input("username", sql.NVarChar, email)
    .input("firstName", sql.NVarChar, firstName || null)
    .input("lastName", sql.NVarChar, lastName || null)
    .input("avatar", sql.NVarChar, avatarUrl)
    .input("authUserId", sql.NVarChar, sub || email).query(`
      UPDATE dbo.Users
      SET username = @username,
          firstName = CASE
            WHEN LTRIM(RTRIM(ISNULL(firstName,''))) = '' AND LTRIM(RTRIM(ISNULL(lastName,''))) = ''
            THEN @firstName ELSE firstName END,
          lastName = CASE
            WHEN LTRIM(RTRIM(ISNULL(firstName,''))) = '' AND LTRIM(RTRIM(ISNULL(lastName,''))) = ''
            THEN @lastName ELSE lastName END,
          authUserId = COALESCE(NULLIF(authUserId, ''), @authUserId),
          avatar = COALESCE(@avatar, avatar)
      WHERE id = @id
    `);
  const fresh = await pool.request().input("id", sql.Int, Number(row.id)).query(`
    SELECT TOP 1 ${USER_SELECT}
    FROM dbo.Users WHERE id = @id
  `);
  return fresh.recordset?.[0] || row;
}

function mapAppUser(row) {
  const username = String(row.username || "");
  const mobileDigits = username.replace(/\D/g, "").slice(-10);
  const mobile = /^[6-9]\d{9}$/.test(mobileDigits) ? mobileDigits : "";
  const email = username.includes("@") ? username.toLowerCase() : null;
  return {
    id: Number(row.id) || 0,
    mobile,
    fullName: joinName(row) || username || "User",
    email,
    username,
    role: String(row.role || "common"),
    accountStatus: row.plan != null ? String(row.plan) : "active",
    avatarUrl: row.avatar != null ? String(row.avatar) : null,
    lastLoginAt: null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null
  };
}

function redirectAuthResult(res, pending, params) {
  if (pending?.client === "mobile") {
    const target = new URL("checkout://google-auth");
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") target.searchParams.set(key, String(value));
    }
    res.redirect(target.toString());
    return;
  }
  res.redirect(buildFrontendRedirect(pending?.returnTo || "/", params));
}

function issueAppExchangeCode(user) {
  const code = crypto.randomBytes(24).toString("hex");
  appExchangeCodes.set(code, { user, expiresAt: Date.now() + APP_EXCHANGE_TTL_MS });
  return code;
}

function consumeAppExchangeCode(code) {
  const record = appExchangeCodes.get(code);
  appExchangeCodes.delete(code);
  if (!record || record.expiresAt < Date.now()) return null;
  return record.user;
}

function registerGoogleAuthRoutes(app, options) {
  app.get("/auth/google/mail-setup", (req, res) => {
    if (!isGoogleOAuthConfigured()) {
      res.status(503).json({ error: "Google OAuth is not configured on the server." });
      return;
    }
    try {
      const url = createGoogleMailSetupUrl();
      res.redirect(url);
    } catch (error) {
      console.error("Failed to start Google mail setup:", error);
      res.status(500).json({ error: "Unable to start Gmail OAuth setup." });
    }
  });

  app.get("/auth/google", (req, res) => {
    if (!isGoogleOAuthConfigured()) {
      res.status(503).json({ error: "Google OAuth is not configured on the server." });
      return;
    }
    const purpose = String(req.query.purpose ?? "user");
    if (purpose !== "admin" && purpose !== "user" && purpose !== "app") {
      res.status(400).json({ error: "Invalid OAuth purpose." });
      return;
    }
    const returnTo = sanitizeReturnTo(
      String(req.query.returnTo ?? (purpose === "admin" ? "/admin" : "/"))
    );
    const client = String(req.query.client ?? "") === "mobile" ? "mobile" : "web";
    try {
      const url = createGoogleAuthUrl({ purpose, returnTo, client });
      res.redirect(url);
    } catch (error) {
      console.error("Failed to start Google OAuth:", error);
      res.status(500).json({ error: "Unable to start Google sign-in." });
    }
  });

  app.get("/auth/google/callback", async (req, res) => {
    const error = String(req.query.error ?? "");
    const state = String(req.query.state ?? "");
    const code = String(req.query.code ?? "");
    const pending = consumeOAuthState(state);
    if (!pending) {
      res.redirect(buildFrontendRedirect("/", { auth: "error", reason: "invalid_state" }));
      return;
    }
    if (error) {
      redirectAuthResult(res, pending, { auth: "error", reason: error || "access_denied" });
      return;
    }
    if (!code) {
      redirectAuthResult(res, pending, { auth: "error", reason: "missing_code" });
      return;
    }
    try {
      const { profile, refreshToken } = await exchangeGoogleAuthCode(code);
      if (pending.mailSetup) {
        if (!refreshToken) {
          res.status(400).send(
            renderMailSetupPage({
              error:
                "No refresh token returned. Revoke CheckOut app access in your Google Account and try again."
            })
          );
          return;
        }
        res.send(
          renderMailSetupPage({
            email: profile.email,
            refreshToken
          })
        );
        return;
      }

      if (pending.purpose === "admin") {
        if (profile.email !== options.adminEmail) {
          res.redirect(
            buildFrontendRedirect("/admin", {
              auth: "error",
              reason: "unauthorized_email"
            })
          );
          return;
        }
        setSessionCookie(
          res,
          options.cmsCookieName,
          { email: profile.email, method: "google" },
          options.getJwtSecret,
          options.isProduction
        );
        res.redirect(buildFrontendRedirect(pending.returnTo, { auth: "google_success" }));
        return;
      }

      if (pending.purpose === "app") {
        const row = await upsertAppUserFromGoogle(profile);
        if (!row) {
          redirectAuthResult(res, pending, { auth: "error", reason: "user_create_failed" });
          return;
        }
        const exchangeCode = issueAppExchangeCode(mapAppUser(row));
        if (pending.client === "mobile") {
          redirectAuthResult(res, pending, { auth: "google_success", code: exchangeCode });
          return;
        }
        const target = new URL(pending.returnTo || "/", getFrontendOrigin());
        target.searchParams.set("auth", "google_success");
        target.searchParams.set("code", exchangeCode);
        res.redirect(target.toString());
        return;
      }

      setSessionCookie(
        res,
        USER_COOKIE_NAME,
        {
          email: profile.email,
          name: profile.name,
          sub: profile.sub,
          method: "google"
        },
        options.getJwtSecret,
        options.isProduction
      );
      res.redirect(buildFrontendRedirect(pending.returnTo, { auth: "google_success" }));
    } catch (callbackError) {
      console.error("Google OAuth callback failed:", callbackError);
      redirectAuthResult(res, pending, { auth: "error", reason: "oauth_exchange_failed" });
    }
  });

  app.post("/auth/google/app-exchange", (req, res) => {
    const code = String(req.body?.code ?? "").trim();
    if (!code) {
      res.status(400).json({ ok: false, message: "Missing Google exchange code." });
      return;
    }
    const user = consumeAppExchangeCode(code);
    if (!user) {
      res.status(400).json({ ok: false, message: "Invalid or expired Google sign-in code." });
      return;
    }
    res.json({ ok: true, user });
  });

  app.get("/auth/user/me", (req, res) => {
    const token = req.cookies?.[USER_COOKIE_NAME];
    if (!token) {
      res.status(401).json({ error: "Not signed in." });
      return;
    }
    try {
      const payload = jwt.verify(token, options.getJwtSecret());
      if (!payload.email) {
        res.status(401).json({ error: "Invalid session." });
        return;
      }
      res.json({
        authenticated: true,
        email: payload.email,
        name: payload.name ?? payload.email,
        sub: payload.sub
      });
    } catch {
      res.status(401).json({ error: "Invalid or expired session." });
    }
  });
}

function renderMailSetupPage(options) {
  if (options.error) {
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Google mail setup</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem;">
  <h1>Gmail OAuth setup failed</h1>
  <p style="color: #b91c1c;">${options.error}</p>
</body>
</html>`;
  }
  const token = options.refreshToken ?? "";
  const email = options.email ?? "";
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Google mail setup</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem;">
  <h1>Gmail OAuth authorized</h1>
  <p>Account: <strong>${email}</strong></p>
  <p>Add this line to <code>CheckOut-Backend/.env</code>, then restart the backend:</p>
  <pre style="background: #f1f5f9; padding: 1rem; overflow-x: auto; border-radius: 8px;">GOOGLE_REFRESH_TOKEN=${token}</pre>
  <p>Verify with <code>GET /api/health</code> — <code>mail.mode</code> should be <code>"google-oauth"</code>.</p>
</body>
</html>`;
}

export { USER_COOKIE_NAME, registerGoogleAuthRoutes };
