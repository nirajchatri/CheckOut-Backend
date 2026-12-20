/** Google Workspace MCP — credential helpers (shape checks only; MCP handshake validates auth). */

export const GOOGLE_MCP_SCOPE_DRIVE_READONLY = 'https://www.googleapis.com/auth/drive.readonly';
export const GOOGLE_MCP_SCOPE_DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
export const GOOGLE_MCP_SCOPE_DRIVE = 'https://www.googleapis.com/auth/drive';
export const GOOGLE_MCP_SCOPE_SPREADSHEETS = 'https://www.googleapis.com/auth/spreadsheets';
export const GOOGLE_MCP_SCOPE_GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
export const GOOGLE_MCP_SCOPE_GMAIL_SEND = 'https://www.googleapis.com/auth/gmail.send';
export const GOOGLE_MCP_SCOPE_CALENDAR = 'https://www.googleapis.com/auth/calendar';

const GOOGLE_MCP_HOSTS = new Set([
  'drivemcp.googleapis.com',
  'sheetsmcp.googleapis.com',
  'gmailmcp.googleapis.com',
  'calendarmcp.googleapis.com',
]);

const GOOGLE_MCP_LABELS = {
  google_drive: 'Google Drive',
  google_sheets: 'Google Sheets',
  google_calendar: 'Google Calendar',
  gmail: 'Gmail',
};

/** @param {string} catalogId @param {string} [label] */
export function googleMcpDisplayName(catalogId, label) {
  const lab = String(label ?? '').trim();
  if (lab && !lab.includes('_')) return lab;
  const id = String(catalogId ?? '').trim().toLowerCase();
  return GOOGLE_MCP_LABELS[id] || lab || id || 'MCP server';
}

/** @param {string} url @param {string} catalogId */
export function isGoogleOfficialMcpServer(url, catalogId) {
  const id = String(catalogId ?? '').trim().toLowerCase();
  if (id.startsWith('google_') || id === 'gmail') return true;
  try {
    return GOOGLE_MCP_HOSTS.has(new URL(String(url ?? '')).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** @param {string} raw */
export function normalizeOAuthAccessToken(raw) {
  let t = String(raw ?? '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    t = t.slice(1, -1).trim();
  }
  t = t.replace(/^Bearer\s+/i, '').trim();
  t = t.replace(/\s+/g, '');
  return t;
}

/** @param {string} raw */
export function isLikelyGoogleRefreshToken(raw) {
  const t = normalizeOAuthAccessToken(raw);
  if (!t || /^ya29\./i.test(t)) return false;
  if (/^1\//.test(t) || /^g1\//.test(t)) return true;
  if (t.length > 120 && !t.includes('.')) return true;
  return false;
}

/** @param {string} raw */
export function isLikelyGoogleIdToken(raw) {
  const t = normalizeOAuthAccessToken(raw);
  return /^eyJ[a-zA-Z0-9_-]+\./.test(t);
}

/** @param {string} token */
export function describeOAuthTokenDebug(token) {
  const t = normalizeOAuthAccessToken(token);
  if (!t) return 'missing (length 0)';
  return `length ${t.length}, starts with ${t.slice(0, Math.min(12, t.length))}…`;
}

/** OAuth client for refresh-token exchange (same client as OAuth Playground gear settings). */
export function getGoogleOAuthClientConfig() {
  const clientId = String(
    process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || ''
  ).trim();
  const clientSecret = String(process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();
  return { clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
}

/**
 * Exchange a long-lived refresh token for a fresh access token.
 * @param {string} refreshToken
 * @param {string} clientId
 * @param {string} clientSecret
 */
export async function exchangeGoogleRefreshToken(refreshToken, clientId, clientSecret) {
  const refresh = normalizeOAuthAccessToken(refreshToken);
  if (!refresh || !isLikelyGoogleRefreshToken(refresh)) {
    throw new Error('Valid Google refresh token (1//…) is required.');
  }
  if (!clientId || !clientSecret) {
    throw new Error(
      'GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET must be set on the API server (.env) — use the same OAuth client as OAuth Playground (gear icon).'
    );
  }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refresh,
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = String(j?.error_description || j?.error || 'Refresh token exchange failed.');
    throw new Error(msg);
  }
  const accessToken = normalizeOAuthAccessToken(String(j?.access_token ?? ''));
  if (!/^ya29\./i.test(accessToken)) {
    throw new Error('Google did not return a valid access token from refresh.');
  }
  return {
    accessToken,
    expiresInSec: j?.expires_in != null ? Number(j.expires_in) : null,
    scope: j?.scope ? String(j.scope) : null,
  };
}

/**
 * Resolve a usable access token — refresh automatically when expired if refresh token is available.
 * @param {{ accessToken?: string, refreshToken?: string }} creds
 */
export async function resolveGoogleAccessToken(creds = {}) {
  const cfg = getGoogleOAuthClientConfig();
  let access = normalizeOAuthAccessToken(String(creds.accessToken ?? ''));
  let refresh = normalizeOAuthAccessToken(String(creds.refreshToken ?? ''));

  if (isLikelyGoogleRefreshToken(access) && !refresh) {
    refresh = access;
    access = '';
  }

  // Prefer refresh when configured — stale ya29 can pass tokeninfo but still fail Drive/Gmail API calls.
  if (refresh && isLikelyGoogleRefreshToken(refresh) && cfg.configured) {
    const exchanged = await exchangeGoogleRefreshToken(refresh, cfg.clientId, cfg.clientSecret);
    return {
      accessToken: exchanged.accessToken,
      refreshed: true,
      expiresInSec: exchanged.expiresInSec,
    };
  }

  if (/^ya29\./i.test(access)) {
    const inspection = await inspectGoogleAccessToken(access);
    if (inspection.ok && (inspection.expiresInSec == null || inspection.expiresInSec > 120)) {
      return { accessToken: access, refreshed: false, expiresInSec: inspection.expiresInSec };
    }
  }

  if (refresh && isLikelyGoogleRefreshToken(refresh)) {
    const exchanged = await exchangeGoogleRefreshToken(refresh, cfg.clientId, cfg.clientSecret);
    return {
      accessToken: exchanged.accessToken,
      refreshed: true,
      expiresInSec: exchanged.expiresInSec,
    };
  }

  if (/^ya29\./i.test(access)) {
    throw new Error(
      'OAuth access token expired or invalid. Paste a refresh token (1//…) in the Refresh token field — the server auto-refreshes on each run — or generate a fresh ya29.… token in OAuth Playground.'
    );
  }

  if (isLikelyGoogleRefreshToken(refresh) && !cfg.configured) {
    throw new Error(
      'Refresh token is saved but GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET are missing on the API server. Add them to CheckOut-Backend/.env (same OAuth client as OAuth Playground).'
    );
  }

  throw new Error(
    'OAuth access token is missing or expired. Paste a refresh token (1//…) once — the server will auto-refresh — or generate a fresh ya29.… access token in OAuth Playground.'
  );
}

/**
 * Local shape validation only — Google MCP initialize/tools/list is the real auth check.
 * @param {string} catalogId @param {string} url @param {string} accessToken @param {string} [refreshToken]
 * @returns {string | null}
 */
export function validateGoogleMcpCredentialShape(catalogId, url, accessToken, refreshToken = '') {
  const token = normalizeOAuthAccessToken(accessToken);
  const refresh = normalizeOAuthAccessToken(refreshToken);
  const cfg = getGoogleOAuthClientConfig();
  const effectiveRefresh =
    (refresh && isLikelyGoogleRefreshToken(refresh) ? refresh : '') ||
    (isLikelyGoogleRefreshToken(token) ? token : '');

  if (!token && !effectiveRefresh) {
    return 'OAuth credential is missing. Paste a refresh token (1//…) for auto-renewal, or an access token (ya29.…) from OAuth Playground.';
  }
  if (!isGoogleOfficialMcpServer(url, catalogId)) return null;

  if (effectiveRefresh && cfg.configured) {
    return null;
  }

  if (isLikelyGoogleRefreshToken(token)) {
    return (
      'This is a refresh token. Add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET to the API server .env (same OAuth client as OAuth Playground gear settings), then paste the refresh token in the Refresh token field.'
    );
  }
  if (isLikelyGoogleIdToken(token)) {
    return 'This looks like an ID token (eyJ…), not an access token. Copy Access token (ya29.…) from OAuth Playground.';
  }
  if (!/^ya29\./i.test(token)) {
    return (
      `Access token format looks wrong (${describeOAuthTokenDebug(token)}). ` +
      'Use OAuth 2.0 Playground with your own Google Cloud OAuth client (gear icon), authorize drive.readonly + drive.file + spreadsheets, then copy Access token or Refresh token.'
    );
  }
  return null;
}

/** @param {string} message */
function humanizeTokeninfoError(message) {
  const msg = String(message ?? '').trim();
  if (/invalid value/i.test(msg)) {
    return 'scope introspection unavailable (token may still work — MCP handshake is the real check)';
  }
  if (/invalid_token/i.test(msg)) {
    return 'token expired or invalid';
  }
  return msg || 'token introspection failed';
}

/** @param {string} token */
async function fetchGoogleTokeninfo(token) {
  const attempts = [
    () => fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`),
    () =>
      fetch('https://oauth2.googleapis.com/tokeninfo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ access_token: token }),
      }),
  ];
  /** @type {unknown} */
  let lastJson = {};
  for (const attempt of attempts) {
    try {
      const r = await attempt();
      const j = await r.json().catch(() => ({}));
      if (r.ok) return { ok: true, json: j };
      lastJson = j;
    } catch {
      /* try next */
    }
  }
  const errMsg = String(
    /** @type {{ error_description?: string, error?: string }} */ (lastJson)?.error_description ||
      /** @type {{ error?: string }} */ (lastJson)?.error ||
      'Token introspection failed.'
  );
  return { ok: false, error: errMsg };
}

/** Optional client-side scope hints — not used for blocking server auth. */
export async function inspectGoogleAccessToken(accessToken) {
  const token = normalizeOAuthAccessToken(accessToken);
  if (!token) {
    return { ok: false, scopes: [], expiresInSec: null, email: null, error: 'OAuth access token is missing.' };
  }
  try {
    const result = await fetchGoogleTokeninfo(token);
    if (!result.ok) {
      return {
        ok: false,
        scopes: [],
        expiresInSec: null,
        email: null,
        error: humanizeTokeninfoError(result.error),
      };
    }
    const j = result.json;
    const scopes = String(j?.scope ?? '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const expiresInSec = j?.expires_in != null ? Number(j.expires_in) : null;
    return {
      ok: true,
      scopes,
      expiresInSec: Number.isFinite(expiresInSec) ? expiresInSec : null,
      email: j?.email ? String(j.email) : null,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      scopes: [],
      expiresInSec: null,
      email: null,
      error: err instanceof Error ? err.message : 'Could not verify token.',
    };
  }
}

/** @param {readonly string[]} scopes */
export function analyzeGoogleMcpScopes(scopes) {
  const full = scopes.map((s) => String(s).trim()).filter(Boolean);
  const short = full.map((s) => s.replace('https://www.googleapis.com/auth/', ''));
  const has = (...candidates) =>
    candidates.some(
      (c) => full.includes(`https://www.googleapis.com/auth/${c}`) || short.includes(c)
    );
  return {
    granted: short,
    hasDriveRead: has('drive.readonly', 'drive'),
    hasDriveWrite: has('drive.file', 'drive'),
    hasSheetsWrite: has('spreadsheets'),
    hasGmail: has('gmail.readonly', 'gmail.modify', 'gmail.compose', 'gmail.send', 'gmail'),
    hasGmailSend: has('gmail.send', 'gmail.compose', 'gmail.modify', 'gmail'),
    hasCalendar: has('calendar', 'calendar.events', 'calendar.readonly'),
  };
}

/**
 * @param {Awaited<ReturnType<typeof inspectGoogleAccessToken>>} inspection
 * @param {string} [catalogId]
 * @param {{ mcpConnected?: boolean }} [opts]
 */
export function formatGoogleScopeDiagnostics(inspection, catalogId = '', opts = {}) {
  const cat = String(catalogId ?? '').trim().toLowerCase();
  const mcpConnected = opts.mcpConnected === true;

  if (!inspection.ok) {
    if (mcpConnected) {
      const hint =
        cat === 'gmail'
          ? ' MCP Connect OK only confirms the server handshake — to SEND email you must also authorize gmail.send in OAuth Playground (gmail.readonly alone cannot send).'
          : cat === 'google_calendar'
            ? ' Ensure OAuth Playground includes calendar (full access).'
            : '';
      return `MCP authentication OK.${hint} (Optional scope introspection was unavailable — this does not block Connect.)`;
    }
    return `Could not read token scopes (${humanizeTokeninfoError(inspection.error)}). Paste a fresh ya29.… access token from OAuth Playground.`;
  }

  const a = analyzeGoogleMcpScopes(inspection.scopes);
  const email = inspection.email ? ` Token account: ${inspection.email}.` : '';

  if (cat === 'gmail') {
    const missing = [];
    if (!a.hasGmail && !a.hasGmailSend) missing.push('gmail.readonly or gmail.send');
    else if (!a.hasGmailSend) missing.push('gmail.send (required to send email — readonly alone is not enough)');
    return `Scopes on this token: ${a.granted.length ? a.granted.join(', ') : '(none)'}.${missing.length ? ` Missing: ${missing.join(', ')}.` : ' Gmail scopes OK.'}${email}`;
  }

  if (cat === 'google_calendar') {
    const missing = a.hasCalendar ? [] : ['calendar'];
    return `Scopes on this token: ${a.granted.length ? a.granted.join(', ') : '(none)'}.${missing.length ? ` Missing: ${missing.join(', ')}.` : ' Calendar scope present.'}${email}`;
  }

  const missing = [];
  if (!a.hasDriveRead) missing.push('drive.readonly');
  if (!a.hasDriveWrite) missing.push('drive.file');
  if (!a.hasSheetsWrite) missing.push('spreadsheets');
  return (
    `Scopes on this token: ${a.granted.length ? a.granted.join(', ') : '(none)'}.${
      missing.length ? ` Missing: ${missing.join(', ')}.` : ' All required scopes present.'
    }${email}`
  );
}

export function googlePermissionErrorHint(accessToken) {
  const base =
    'Your OAuth scopes look correct, but Google’s hosted drivemcp.googleapis.com MCP is a restricted developer preview — it often blocks search/create even when Drive API works. CheckOut now uses Drive API v3 automatically for automations. ';
  if (!accessToken) return `${base}Restart the API server and Run again.`;
  return `${base}Click Connect — it should say "Drive API v3 access OK".`;
}
