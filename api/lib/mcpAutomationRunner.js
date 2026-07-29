/**
 * Direct MCP automation + Drive API v3 fallback — one spreadsheet per user email in workflow data.
 */

import {
  formatMcpToolResult,
  mcpCallTool,
  mcpToolResultIsError,
} from './mcpHttpClient.js';
import {
  HOSTED_GOOGLE_MCP_PREVIEW_NOTE,
  isHostedMcpPermissionError,
  probeGoogleDriveApiAccess,
  runEmailSheetBatchViaDriveApi,
} from './googleDriveRestClient.js';
import { googlePermissionErrorHint } from './mcpGoogleOAuth.js';
import { parseWorkflowEmailsFromRunMessage } from './workflowEmails.js';

const GOOGLE_SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

/** @param {object[]} tools @param {RegExp[]} patterns */
function pickTool(tools, patterns) {
  if (!Array.isArray(tools)) return null;
  for (const pattern of patterns) {
    const hit = tools.find((t) => t && typeof t === 'object' && pattern.test(String(t.name ?? '')));
    if (hit) return hit;
  }
  return null;
}

/** @param {object | undefined} inputSchema @param {{ email: string, title?: string, query?: string }} intent */
function buildArgsForIntent(inputSchema, intent) {
  const props =
    inputSchema && typeof inputSchema === 'object' && inputSchema.properties && typeof inputSchema.properties === 'object'
      ? inputSchema.properties
      : {};
  /** @type {Record<string, unknown>} */
  const args = {};
  const email = intent.email;
  const title = intent.title || email;
  const query = intent.query || email;

  for (const key of Object.keys(props)) {
    const kl = key.toLowerCase();
    if (/query|q|search|term|keyword|filter/.test(kl)) args[key] = query;
    else if (/title|name|filename|file_name|spreadsheet|label/.test(kl)) args[key] = title;
    else if (/mime|contenttype|content_type|filetype|type/.test(kl)) args[key] = GOOGLE_SHEET_MIME;
  }

  const required = Array.isArray(inputSchema?.required) ? inputSchema.required : [];
  for (const req of required) {
    if (args[req] != null) continue;
    const rl = String(req).toLowerCase();
    if (/query|search|q|term|filter/.test(rl)) args[req] = query;
    else if (/title|name|filename|file_name|spreadsheet|label/.test(rl)) args[req] = title;
    else if (/mime|contenttype|content_type|filetype|type/.test(rl)) args[req] = GOOGLE_SHEET_MIME;
    else args[req] = title;
  }

  if (!Object.keys(args).length) {
    args.query = query;
    args.title = title;
  }
  return args;
}

function buildCreateSpreadsheetArgs(inputSchema, email) {
  const args = buildArgsForIntent(inputSchema, { email, title: email });
  const props =
    inputSchema && typeof inputSchema === 'object' && inputSchema.properties && typeof inputSchema.properties === 'object'
      ? inputSchema.properties
      : {};
  let hasMime = false;
  for (const key of Object.keys(props)) {
    if (/mime|contenttype|content_type|filetype/.test(key.toLowerCase())) {
      args[key] = GOOGLE_SHEET_MIME;
      hasMime = true;
    }
  }
  if (!hasMime) {
    if ('mimeType' in props) args.mimeType = GOOGLE_SHEET_MIME;
    else if ('mime_type' in props) args.mime_type = GOOGLE_SHEET_MIME;
    else args.mimeType = GOOGLE_SHEET_MIME;
  }
  return args;
}

function resultIndicatesExistingAsset(text, email) {
  const t = String(text ?? '');
  const lower = t.toLowerCase();
  const e = email.toLowerCase();
  if (mcpToolResultIsError(null, t)) return false;
  if (!lower.includes(e)) return false;
  if (/no (files|results|matches|items)|not found|0 results|empty/i.test(lower)) return false;
  if (/"(?:files|items|results)"\s*:\s*\[\s*\]/i.test(t)) return false;
  return true;
}

async function runOneEmailSheetViaMcp(prepared, email) {
  const driveSrv = prepared.find((s) => String(s.catalogId ?? '').toLowerCase() === 'google_drive');
  if (!driveSrv) return null;

  /** @type {Array<{ server: string, tool: string, ok: boolean, preview: string }>} */
  const toolTrace = [];

  const searchTool = pickTool(driveSrv.tools, [/^search_files$/i, /search_files/i, /search.*file/i]);
  const createTool = pickTool(driveSrv.tools, [/^create_file$/i, /create_file/i, /create.*file/i]);
  if (!searchTool) return null;

  async function callSrvTool(srv, tool, args) {
    const toolName = String(tool.name ?? '');
    const { result, sessionId } = await mcpCallTool({
      url: srv.url,
      accessToken: srv.accessToken,
      sessionId: srv.sessionId,
      name: toolName,
      arguments: args,
    });
    if (sessionId) srv.sessionId = sessionId;
    const text = formatMcpToolResult(result);
    const failed = mcpToolResultIsError(result, text);
    toolTrace.push({
      server: srv.displayName,
      tool: toolName,
      ok: !failed,
      preview: text.slice(0, 400),
    });
    if (failed) {
      const hint = /permission/i.test(text) ? ` ${googlePermissionErrorHint(srv.accessToken)}` : '';
      const err = new Error(`${text.slice(0, 280)}${hint}`);
      err.hostedMcpPermission = isHostedMcpPermissionError(text);
      throw err;
    }
    return text;
  }

  const searchArgs = buildArgsForIntent(searchTool.inputSchema, { email, query: email, title: email });
  const searchText = await callSrvTool(driveSrv, searchTool, searchArgs);

  if (resultIndicatesExistingAsset(searchText, email)) {
    return {
      summaryLine: `✓ ${email}: already exists in Drive`,
      toolTrace,
      hostedMcpPermission: false,
    };
  }

  if (!createTool) {
    return {
      summaryLine: `✗ ${email}: create_file tool missing on Drive MCP`,
      toolTrace,
      hostedMcpPermission: false,
    };
  }

  const createArgs = buildCreateSpreadsheetArgs(createTool.inputSchema, email);
  await callSrvTool(driveSrv, createTool, createArgs);
  return {
    summaryLine: `✓ ${email}: created spreadsheet`,
    toolTrace,
    hostedMcpPermission: false,
  };
}

async function runEmailSheetBatchViaMcp(prepared, emails) {
  /** @type {Array<{ server: string, tool: string, ok: boolean, preview: string }>} */
  const toolTrace = [];
  /** @type {string[]} */
  const summaryLines = [];
  let hostedMcpPermission = false;

  for (const email of emails) {
    try {
      const one = await runOneEmailSheetViaMcp(prepared, email);
      if (!one) return null;
      toolTrace.push(...one.toolTrace);
      summaryLines.push(one.summaryLine);
    } catch (err) {
      if (err.hostedMcpPermission || isHostedMcpPermissionError(err.message)) {
        hostedMcpPermission = true;
        break;
      }
      summaryLines.push(`✗ ${email}: ${err instanceof Error ? err.message : String(err)}`);
      if (err.toolTrace) toolTrace.push(...err.toolTrace);
    }
  }

  if (hostedMcpPermission) {
    const err = new Error('Hosted MCP permission error');
    err.hostedMcpPermission = true;
    err.toolTrace = toolTrace;
    throw err;
  }

  return {
    ok: true,
    reply: [`Processed ${emails.length} user email(s) via MCP:`, '', ...summaryLines].join('\n'),
    toolTrace,
    directAutomation: 'email_sheet',
    viaDriveApi: false,
  };
}

/**
 * @param {Array<{ displayName: string, catalogId: string, url: string, accessToken: string, sessionId: string | null, tools: object[] }>} prepared
 * @param {string} userMessage
 */
export async function runEmailSheetAutomation(prepared, userMessage) {
  const emails = parseWorkflowEmailsFromRunMessage(userMessage);
  if (!emails.length) return null;

  const driveSrv = prepared.find((s) => String(s.catalogId ?? '').toLowerCase() === 'google_drive');
  const sheetsSrv = prepared.find((s) => String(s.catalogId ?? '').toLowerCase() === 'google_sheets');
  if (!driveSrv || !sheetsSrv) return null;

  const token = driveSrv.accessToken || sheetsSrv.accessToken;

  const apiProbe = await probeGoogleDriveApiAccess(token);
  if (apiProbe.ok) {
    const viaApi = await runEmailSheetBatchViaDriveApi(token, emails);
    if (viaApi.toolTrace.some((t) => t.ok)) {
      return viaApi;
    }
  }

  try {
    const viaMcp = await runEmailSheetBatchViaMcp(prepared, emails);
    if (viaMcp) return viaMcp;
  } catch (err) {
    const toolTrace = err.toolTrace || [];
    if (err.hostedMcpPermission || isHostedMcpPermissionError(err.message)) {
      const viaApi = await runEmailSheetBatchViaDriveApi(token, emails);
      viaApi.reply = `${HOSTED_GOOGLE_MCP_PREVIEW_NOTE}\n\n${viaApi.reply}`;
      viaApi.toolTrace = [...toolTrace, ...viaApi.toolTrace];
      return viaApi;
    }
    return {
      ok: true,
      reply: `Automation failed: ${err instanceof Error ? err.message : String(err)}`,
      toolTrace,
      directAutomation: 'email_sheet',
    };
  }

  return await runEmailSheetBatchViaDriveApi(token, emails);
}

/** @param {string} userMessage @param {Array<{ catalogId: string }>} prepared */
export function shouldAutoRunEmailSheetAutomation(userMessage, prepared) {
  const emails = parseWorkflowEmailsFromRunMessage(userMessage);
  if (!emails.length) return false;
  const ids = new Set(prepared.map((s) => String(s.catalogId ?? '').toLowerCase()));
  return ids.has('google_drive') && ids.has('google_sheets');
}

/** @deprecated Use parseWorkflowEmailsFromRunMessage */
export function extractPrimaryEmail(userMessage) {
  const emails = parseWorkflowEmailsFromRunMessage(userMessage);
  return emails[0] || null;
}
