/**
 * POST /api/agent-studio/mcp/test
 * MCP handshake + Drive API v3 probe (hosted MCP data plane is often blocked).
 */

import {
  mcpConnect,
  mcpListTools,
  normalizeMcpUrl,
  normalizeOAuthAccessToken,
} from './lib/mcpHttpClient.js';
import {
  HOSTED_GOOGLE_MCP_PREVIEW_NOTE,
  probeGoogleDriveApiAccess,
} from './lib/googleDriveRestClient.js';
import { probeGmailApiAccess } from './lib/gmailRestClient.js';
import {
  analyzeGoogleMcpScopes,
  formatGoogleScopeDiagnostics,
  getGoogleOAuthClientConfig,
  googleMcpDisplayName,
  inspectGoogleAccessToken,
  isGoogleOfficialMcpServer,
  resolveGoogleAccessToken,
  validateGoogleMcpCredentialShape,
} from './lib/mcpGoogleOAuth.js';

export async function postAgentStudioMcpTest(req, res) {
  const { url: urlRaw, transport, accessToken, refreshToken, catalogId, label } = req.body || {};
  const transportId = String(transport || 'http').toLowerCase();
  const urlString = String(urlRaw ?? '').trim();
  let token = normalizeOAuthAccessToken(String(accessToken ?? ''));
  const refresh = normalizeOAuthAccessToken(String(refreshToken ?? ''));
  const catId = String(catalogId ?? '').trim().toLowerCase();
  const displayName = googleMcpDisplayName(catId, label);
  let tokenRefreshed = false;

  try {
    if (transportId === 'stdio') {
      return res.status(422).json({
        ok: false,
        error:
          'stdio transports cannot be tested from here — start your MCP locally and use Streamable HTTP (HTTP/SSE URL) when you want a connection check.',
      });
    }
    if (!urlString) {
      return res.status(422).json({ ok: false, error: 'Enter a server URL.' });
    }
    const fetchUrl = normalizeMcpUrl(urlString);
    try {
      const u = new URL(fetchUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return res.status(422).json({ ok: false, error: 'Only HTTP and HTTPS URLs can be tested.' });
      }
    } catch {
      return res.status(422).json({ ok: false, error: 'URL must be valid (e.g. https://host/path).' });
    }

    const shapeErr = validateGoogleMcpCredentialShape(catId, fetchUrl, token, refresh);
    if (shapeErr) {
      return res.status(422).json({ ok: false, error: `${displayName}: ${shapeErr}` });
    }

    if (isGoogleOfficialMcpServer(fetchUrl, catId)) {
      const resolved = await resolveGoogleAccessToken({ accessToken: token, refreshToken: refresh });
      token = resolved.accessToken;
      tokenRefreshed = resolved.refreshed === true;
    }

    const connected = await mcpConnect({ url: fetchUrl, accessToken: token });
    const listed = await mcpListTools({
      url: fetchUrl,
      accessToken: token,
      sessionId: connected.sessionId,
    });
    const toolCount = Array.isArray(listed.tools) ? listed.tools.length : 0;
    if (!toolCount) {
      const scopeInspection = await inspectGoogleAccessToken(token);
      const scopeDetail = formatGoogleScopeDiagnostics(scopeInspection, catId, { mcpConnected: false });
      return res.status(422).json({
        ok: false,
        error: `${displayName}: Connected but no MCP tools returned. ${scopeDetail}`,
      });
    }

    const scopeInspection = await inspectGoogleAccessToken(token);
    const scopeDetail = formatGoogleScopeDiagnostics(scopeInspection, catId, { mcpConnected: true });
    const refreshNote = tokenRefreshed ? ' Access token auto-refreshed from refresh token.' : '';

    if (catId === 'google_drive' || catId === 'google_sheets') {
      const driveProbe = await probeGoogleDriveApiAccess(token);
      if (driveProbe.ok) {
        return res.json({
          ok: true,
          detail: `Connected — ${toolCount} MCP tool(s). Drive API v3 access OK (automations use Drive API directly).${refreshNote} ${scopeDetail}`,
          status: 200,
          toolCount,
          driveApiOk: true,
          accessToken: token,
          tokenRefreshed,
        });
      }
      return res.status(422).json({
        ok: false,
        error: `${displayName}: MCP handshake OK but Drive API failed — ${driveProbe.detail}. ${scopeDetail} ${HOSTED_GOOGLE_MCP_PREVIEW_NOTE}`,
        toolCount,
        driveApiOk: false,
      });
    }

    if (catId === 'gmail') {
      const gmailProbe = await probeGmailApiAccess(token);
      const scopeAnalysis = analyzeGoogleMcpScopes(scopeInspection.scopes);
      if (!gmailProbe.ok) {
        return res.status(422).json({
          ok: false,
          error: `${displayName}: MCP handshake OK but Gmail API failed — ${gmailProbe.detail} ${scopeDetail}`,
          toolCount,
          gmailApiOk: false,
        });
      }
      if (!scopeAnalysis.hasGmailSend) {
        return res.status(422).json({
          ok: false,
          error: `${displayName}: Gmail API OK but gmail.send scope is missing (granted: ${scopeAnalysis.granted.join(', ') || 'none'}). Workflow email send will fail. Re-authorize in OAuth Playground with https://www.googleapis.com/auth/gmail.send (plus drive.file and spreadsheets for sheet logging). ${scopeDetail}`,
          toolCount,
          gmailApiOk: true,
          gmailSendScopeOk: false,
        });
      }
      return res.json({
        ok: true,
        detail: `Connected — ${toolCount} MCP tool(s). ${gmailProbe.detail} gmail.send scope OK — email send should work.${refreshNote} ${scopeDetail}`,
        status: 200,
        toolCount,
        gmailApiOk: true,
        gmailSendScopeOk: true,
        accessToken: token,
        tokenRefreshed,
      });
    }

    return res.json({
      ok: true,
      detail: `Connected — ${toolCount} MCP tool(s) available.${refreshNote} ${scopeDetail}`,
      status: 200,
      toolCount,
      accessToken: token,
      tokenRefreshed,
    });
  } catch (err) {
    if (String(err?.name || '') === 'AbortError') {
      return res.status(422).json({ ok: false, error: 'Request timed out — host did not reply in time.' });
    }
    const msg =
      typeof err?.cause?.code === 'string' && err.cause.code === 'ENOTFOUND'
        ? 'DNS lookup failed — check the hostname.'
        : err instanceof Error
          ? err.message
          : 'Connection test failed.';
    return res.status(422).json({ ok: false, error: msg });
  }
}

/** GET /api/agent-studio/mcp/google-oauth-status — whether refresh-token auto-exchange is configured. */
export function getGoogleMcpOAuthStatus(_req, res) {
  const cfg = getGoogleOAuthClientConfig();
  return res.json({
    ok: true,
    configured: cfg.configured,
    hasClientId: Boolean(cfg.clientId),
    hasClientSecret: Boolean(cfg.clientSecret),
  });
}
