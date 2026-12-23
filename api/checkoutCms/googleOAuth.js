import crypto from "crypto";
import { google } from "googleapis";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1e3;
const pendingOAuthStates = /* @__PURE__ */ new Map();
const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const USERINFO_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile"
];
function getGoogleClientId() {
  return String(
    process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || ""
  ).trim();
}
function getGoogleClientSecret() {
  return String(
    process.env.GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET || ""
  ).trim();
}
function getGoogleRedirectUri() {
  return (
    process.env.GOOGLE_REDIRECT_URI ??
    `http://127.0.0.1:${process.env.PORT ?? process.env.API_PORT ?? 9696}/api/auth/google/callback`
  );
}
function getGoogleMailUser() {
  return (process.env.GOOGLE_MAIL_USER ?? process.env.SMTP_USER ?? "").trim();
}
function isGoogleOAuthConfigured() {
  return Boolean(getGoogleClientId() && getGoogleClientSecret() && getGoogleRedirectUri());
}
function isGoogleMailConfigured() {
  return Boolean(
    isGoogleOAuthConfigured() && process.env.GOOGLE_REFRESH_TOKEN && getGoogleMailUser()
  );
}
function getFrontendOrigin() {
  const raw = String(
    process.env.FRONTEND_APP_ORIGIN ||
      process.env.APP_PUBLIC_ORIGIN ||
      process.env.CMS_CORS_ORIGIN ||
      "http://localhost:3000"
  );
  const first = raw.split(",").map((value) => value.trim()).find(Boolean) ?? "http://localhost:3000";
  return first.replace(/\/$/, "");
}
function sanitizeReturnTo(returnTo) {
  if (!returnTo || !returnTo.startsWith("/") || returnTo.startsWith("//")) {
    return "/";
  }
  return returnTo;
}
function createOAuthClient() {
  if (!isGoogleOAuthConfigured()) {
    throw new Error("Google OAuth is not configured.");
  }
  return new google.auth.OAuth2(
    getGoogleClientId(),
    getGoogleClientSecret(),
    getGoogleRedirectUri()
  );
}
function getGoogleSignInScopes(purpose) {
  if (purpose === "admin") {
    return [...USERINFO_SCOPES];
  }
  return [...USERINFO_SCOPES];
}
function getGoogleMailScopes() {
  return [GMAIL_SEND_SCOPE, ...USERINFO_SCOPES];
}
function createGoogleAuthUrl(options) {
  const oauth2Client = createOAuthClient();
  const state = crypto.randomBytes(24).toString("hex");
  const returnTo = sanitizeReturnTo(options.returnTo);
  pendingOAuthStates.set(state, {
    purpose: options.purpose,
    returnTo,
    client: options.client === "mobile" ? "mobile" : "web",
    expiresAt: Date.now() + OAUTH_STATE_TTL_MS
  });
  return oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    scope: options.scopes ?? getGoogleSignInScopes(options.purpose),
    state
  });
}
function createGoogleMailSetupUrl() {
  const oauth2Client = createOAuthClient();
  const state = crypto.randomBytes(24).toString("hex");
  pendingOAuthStates.set(state, {
    purpose: "admin",
    returnTo: "/admin",
    mailSetup: true,
    expiresAt: Date.now() + OAUTH_STATE_TTL_MS
  });
  return oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    scope: getGoogleMailScopes(),
    state
  });
}
function consumeOAuthState(state) {
  const record = pendingOAuthStates.get(state);
  pendingOAuthStates.delete(state);
  if (!record || record.expiresAt < Date.now()) {
    return null;
  }
  return record;
}
async function exchangeGoogleAuthCode(code) {
  const oauth2Client = createOAuthClient();
  const { tokens } = await oauth2Client.getToken(code);
  oauth2Client.setCredentials(tokens);
  const oauth2 = google.oauth2({ version: "v2", auth: oauth2Client });
  const { data } = await oauth2.userinfo.get();
  const email = (data.email ?? "").trim().toLowerCase();
  if (!email || !data.id) {
    throw new Error("Google account did not return a valid email address.");
  }
  return {
    profile: {
      sub: data.id,
      email,
      name: data.name ?? email,
      picture: data.picture ?? void 0
    },
    refreshToken: tokens.refresh_token ?? void 0,
    accessToken: tokens.access_token ?? void 0
  };
}
async function getGoogleAccessToken() {
  if (!isGoogleMailConfigured()) {
    throw new Error("Google mail OAuth is not configured.");
  }
  const oauth2Client = createOAuthClient();
  oauth2Client.setCredentials({
    refresh_token: process.env.GOOGLE_REFRESH_TOKEN
  });
  const tokenResponse = await oauth2Client.getAccessToken();
  const accessToken = typeof tokenResponse === "string" ? tokenResponse : tokenResponse?.token ?? void 0;
  if (!accessToken) {
    throw new Error("Unable to obtain Google access token for Gmail.");
  }
  return accessToken;
}
function buildFrontendRedirect(returnTo, params) {
  const url = new URL(returnTo, getFrontendOrigin());
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}
export {
  buildFrontendRedirect,
  consumeOAuthState,
  createGoogleAuthUrl,
  createGoogleMailSetupUrl,
  exchangeGoogleAuthCode,
  getFrontendOrigin,
  getGoogleAccessToken,
  getGoogleMailScopes,
  getGoogleMailUser,
  getGoogleRedirectUri,
  getGoogleSignInScopes,
  isGoogleMailConfigured,
  isGoogleOAuthConfigured,
  sanitizeReturnTo
};
