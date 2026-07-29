/**
 * POST /api/agent-studio/mcp/inspect-token
 * Returns OAuth scopes granted on a Google access token (tokeninfo).
 */

import {
  analyzeGoogleMcpScopes,
  formatGoogleScopeDiagnostics,
  inspectGoogleAccessToken,
  normalizeOAuthAccessToken,
} from './lib/mcpGoogleOAuth.js';

export async function postAgentStudioMcpInspectToken(req, res) {
  const token = normalizeOAuthAccessToken(String(req.body?.accessToken ?? ''));
  if (!token) {
    return res.status(422).json({ ok: false, error: 'Paste an OAuth access token first.' });
  }

  const inspection = await inspectGoogleAccessToken(token);
  if (!inspection.ok) {
    return res.status(422).json({
      ok: false,
      error: inspection.error || 'Token introspection failed.',
    });
  }

  const analysis = analyzeGoogleMcpScopes(inspection.scopes);
  const readyForAutomation = analysis.hasDriveRead && analysis.hasDriveWrite && analysis.hasSheetsWrite;

  return res.json({
    ok: true,
    scopes: analysis.granted,
    email: inspection.email,
    expiresInSec: inspection.expiresInSec,
    hasDriveRead: analysis.hasDriveRead,
    hasDriveWrite: analysis.hasDriveWrite,
    hasSheetsWrite: analysis.hasSheetsWrite,
    readyForAutomation,
    detail: formatGoogleScopeDiagnostics(inspection),
  });
}
