/**
 * Streamable HTTP MCP client (initialize → tools/list → tools/call).
 * Shared by connection test, agent run, and tool listing endpoints.
 */

const MCP_PROTOCOL = '2025-06-18';
const FETCH_TIMEOUT_MS = 45_000;

let globalRpcId = 1;

function nextRpcId() {
  globalRpcId += 1;
  return globalRpcId;
}

function bearerHeader(raw) {
  const t = normalizeOAuthAccessToken(raw);
  if (!t) return null;
  return `Bearer ${t}`;
}

/** Strip Bearer prefix, quotes, and whitespace from pasted OAuth tokens. */
export function normalizeOAuthAccessToken(raw) {
  let t = String(raw ?? '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    t = t.slice(1, -1).trim();
  }
  t = t.replace(/^Bearer\s+/i, '').trim();
  t = t.replace(/\s+/g, '');
  return t;
}

/** Trailing slash on path often yields 404 on Google MCP (e.g. /mcp/v1/). */
export function normalizeMcpUrl(urlString) {
  const raw = String(urlString ?? '').trim();
  if (!raw) return raw;
  try {
    const u = new URL(raw);
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.replace(/\/+$/, '');
    }
    return u.toString();
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

function parseSseJsonEvents(text) {
  /** @type {unknown[]} */
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      out.push(JSON.parse(payload));
    } catch {
      /* ignore partial lines */
    }
  }
  return out;
}

function pickRpcMessage(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && typeof m === 'object' && ('result' in m || 'error' in m)) return m;
  }
  return messages[messages.length - 1] ?? null;
}

/**
 * @param {Response} response
 * @returns {Promise<{ json: unknown, sessionId: string | null, status: number }>}
 */
async function readMcpResponse(response) {
  const sessionId =
    response.headers.get('mcp-session-id') ||
    response.headers.get('Mcp-Session-Id') ||
    response.headers.get('MCP-Session-Id') ||
    null;
  const ct = response.headers.get('content-type') || '';

  if (ct.includes('text/event-stream')) {
    const text = await response.text().catch(() => '');
    const json = pickRpcMessage(parseSseJsonEvents(text));
    return { json, sessionId, status: response.status };
  }

  const text = await response.text().catch(() => '');
  const trimmed = text.trim();
  /** @type {unknown} */
  let json = null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = null;
    }
  }
  return { json, sessionId, status: response.status };
}

function rpcErrorMessage(json, status) {
  if (json && typeof json === 'object' && json.error != null) {
    const err = json.error;
    if (typeof err === 'object' && err) {
      if (err.message != null) {
        const msg = String(err.message);
        if (/invalid value/i.test(msg)) {
          return (
            'Google MCP rejected the request (Invalid Value). Check that your OAuth access token is fresh (ya29.… only, no Bearer prefix) ' +
            'and includes drive.readonly / drive.file scopes.'
          );
        }
        return msg;
      }
      if (err.data != null && typeof err.data === 'object' && err.data.message != null) {
        return String(err.data.message);
      }
    }
    if (typeof err === 'string') return err;
  }
  return `MCP request failed (HTTP ${status}).`;
}

/** @param {object} opts @param {string} opts.url @param {string} [opts.accessToken] @param {string} opts.method @param {unknown} [opts.params] @param {string | null} [opts.sessionId] @param {boolean} [opts.notification] */
async function mcpJsonRpcRequest({ url, accessToken, method, params, sessionId, notification = false }) {
  const fetchUrl = normalizeMcpUrl(url);
  if (!fetchUrl) throw new Error('MCP server URL is required.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const auth = bearerHeader(accessToken);
  if (auth) headers.Authorization = auth;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  /** @type {Record<string, unknown>} */
  const rpcBody = {
    jsonrpc: '2.0',
    method,
    params: params ?? {},
  };
  if (!notification) rpcBody.id = nextRpcId();

  /** @type {Response} */
  let response;
  try {
    response = await fetch(fetchUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(rpcBody),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  const parsed = await readMcpResponse(response);
  const json = parsed.json;
  const nextSession = parsed.sessionId || sessionId || null;

  if (!notification && json && typeof json === 'object' && json.error != null) {
    throw new Error(rpcErrorMessage(json, parsed.status));
  }
  if (
    !notification &&
    !response.ok &&
    !(json && typeof json === 'object' && 'result' in json)
  ) {
    if (parsed.status === 401 || parsed.status === 403) {
      throw new Error(
        `Unauthorized (HTTP ${parsed.status}). Your Google OAuth access token was rejected by the MCP server — generate a fresh ya29. access token using OAuth Playground with your own Cloud OAuth client and scopes drive.readonly, drive.file, spreadsheets.`
      );
    }
    throw new Error(rpcErrorMessage(json, parsed.status));
  }

  return {
    result: json && typeof json === 'object' && 'result' in json ? json.result : json,
    sessionId: nextSession,
    status: parsed.status,
  };
}

/** @param {object} opts @param {string} opts.url @param {string} [opts.accessToken] @param {string} opts.method @param {unknown} [opts.params] @param {string | null} [opts.sessionId] */
export async function mcpJsonRpc(opts) {
  return mcpJsonRpcRequest({ ...opts, notification: false });
}

/** @param {{ url: string, accessToken?: string }} cfg */
export async function mcpConnect(cfg) {
  const { result, sessionId } = await mcpJsonRpc({
    url: cfg.url,
    accessToken: cfg.accessToken,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'xerocode-agent-studio', version: '1.0.0' },
    },
  });

  try {
    await mcpJsonRpcRequest({
      url: cfg.url,
      accessToken: cfg.accessToken,
      sessionId,
      method: 'notifications/initialized',
      params: {},
      notification: true,
    });
  } catch {
    /* some servers accept initialize without explicit notification */
  }

  return { sessionId, serverInfo: result };
}

/** @param {{ url: string, accessToken?: string, sessionId?: string | null }} cfg */
export async function mcpListTools(cfg) {
  const { result, sessionId } = await mcpJsonRpc({
    url: cfg.url,
    accessToken: cfg.accessToken,
    sessionId: cfg.sessionId,
    method: 'tools/list',
    params: {},
  });
  const tools = result && typeof result === 'object' && Array.isArray(result.tools) ? result.tools : [];
  return { tools, sessionId };
}

/** @param {{ url: string, accessToken?: string, sessionId?: string | null, name: string, arguments?: Record<string, unknown> }} cfg */
export async function mcpCallTool(cfg) {
  const { result, sessionId } = await mcpJsonRpc({
    url: cfg.url,
    accessToken: cfg.accessToken,
    sessionId: cfg.sessionId,
    method: 'tools/call',
    params: {
      name: cfg.name,
      arguments: cfg.arguments ?? {},
    },
  });
  return { result, sessionId };
}

/** Sanitize MCP tool name for OpenAI function calling (serverKey__toolName). */
export function mcpFunctionName(serverKey, toolName) {
  const raw = `${serverKey}__${toolName}`;
  return raw.replace(/[^a-zA-Z0-9_]/g, '_').replace(/_+/g, '_').slice(0, 64);
}

export function parseMcpFunctionName(fnName, serverKeys) {
  for (const key of serverKeys) {
    const prefix = `${key}__`;
    if (fnName.startsWith(prefix)) {
      return { serverKey: key, toolName: fnName.slice(prefix.length) };
    }
  }
  const idx = fnName.indexOf('__');
  if (idx > 0) {
    return { serverKey: fnName.slice(0, idx), toolName: fnName.slice(idx + 2) };
  }
  return { serverKey: serverKeys[0] || 'mcp', toolName: fnName };
}

/** Convert MCP tool result to assistant-readable text. */
export function formatMcpToolResult(result) {
  if (result == null) return '(empty result)';
  if (typeof result === 'string') return result;
  if (typeof result === 'object') {
    if (Array.isArray(result.content)) {
      const parts = result.content
        .map((c) => {
          if (c && typeof c === 'object' && typeof c.text === 'string') return c.text;
          return JSON.stringify(c);
        })
        .filter(Boolean);
      if (parts.length) return parts.join('\n');
    }
    try {
      return JSON.stringify(result, null, 2);
    } catch {
      return String(result);
    }
  }
  return String(result);
}

/** MCP tools often return HTTP 200 with error text or isError:true in the result body. */
export function mcpToolResultIsError(result, text) {
  if (result && typeof result === 'object' && result.isError === true) return true;
  const t = String(text ?? formatMcpToolResult(result)).toLowerCase();
  return (
    /does not have permission/.test(t) ||
    /insufficient permissions?/.test(t) ||
    /permission denied/.test(t) ||
    (/oauth token/.test(t) && /invalid|expired|revoked/.test(t)) ||
    /request had insufficient authentication scopes/.test(t) ||
    /access not configured/.test(t) ||
    /\b403\b/.test(t) ||
    /\b401\b/.test(t) ||
    /"error"\s*:\s*\{/.test(t)
  );
}
