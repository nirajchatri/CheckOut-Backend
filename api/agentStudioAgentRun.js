import sql from 'mssql';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import {
  formatMcpToolResult,
  mcpCallTool,
  mcpConnect,
  mcpFunctionName,
  mcpListTools,
  mcpToolResultIsError,
  normalizeMcpUrl,
  normalizeOAuthAccessToken,
  parseMcpFunctionName,
} from './lib/mcpHttpClient.js';
import { googlePermissionErrorHint as buildGooglePermissionHint } from './lib/mcpGoogleOAuth.js';
import {
  analyzeGoogleMcpScopes,
  googleMcpDisplayName,
  inspectGoogleAccessToken,
  isLikelyGoogleRefreshToken,
  resolveGoogleAccessToken,
  validateGoogleMcpCredentialShape,
} from './lib/mcpGoogleOAuth.js';
import {
  runEmailSheetAutomation,
} from './lib/mcpAutomationRunner.js';
import {
  executeGoogleDriveToolViaRestFallback,
  isHostedMcpPermissionError,
  probeGoogleDriveApiAccess,
  runFolderEmailSheetBatchViaDriveApi,
} from './lib/googleDriveRestClient.js';
import { executeGmailToolViaRestFallback } from './lib/gmailRestClient.js';
import { executeGoogleSheetsToolViaRestFallback } from './lib/googleSheetsRestClient.js';
import { runGmailIntroSheetLogBatch } from './lib/workflowGmailSheetLog.js';
import {
  detectFolderEmailSheetAutomation,
  detectGmailSheetLogWorkflow,
  instructionsNeedGmailOrSheetUpdate,
  parseFolderNameFromInstructions,
  parseWorkflowEmailsFromRunMessage,
  extractEmailFromRecord,
} from './lib/workflowEmails.js';
import { fetchOpenAiChatCompletions, openAiErrorMessage } from './lib/openAiFetch.js';

const MAX_TOOL_ROUNDS = 30;

const GOOGLE_MCP_CATALOG_IDS = new Set(['google_drive', 'google_sheets', 'google_calendar', 'gmail']);

function isGoogleMcpCatalogId(catalogId) {
  const id = String(catalogId ?? '').toLowerCase();
  return GOOGLE_MCP_CATALOG_IDS.has(id) || id.startsWith('google_');
}

/** Probe Drive API; sync working token only onto Drive/Sheets nodes — never overwrite Gmail/Calendar tokens. */
async function syncWorkingGoogleTokens(prepared, rawServers = []) {
  /** @type {string[]} */
  const candidates = [];
  for (const s of rawServers) {
    if (!isGoogleMcpCatalogId(s.catalogId)) continue;
    const t = normalizeOAuthAccessToken(s.accessToken);
    if (t && !candidates.includes(t)) candidates.push(t);
  }
  for (const srv of prepared) {
    if (!isGoogleMcpCatalogId(srv.catalogId)) continue;
    const t = normalizeOAuthAccessToken(srv.accessToken);
    if (t && !candidates.includes(t)) candidates.push(t);
  }
  for (const token of candidates) {
    const probe = await probeGoogleDriveApiAccess(token);
    if (probe.ok) {
      for (const srv of prepared) {
        const id = String(srv.catalogId ?? '').toLowerCase();
        if (id === 'google_drive' || id === 'google_sheets') {
          srv.accessToken = token;
        }
      }
      return token;
    }
  }
  return null;
}

/** Prefer Gmail MCP token; fall back to any valid ya29 Google token on the workflow. */
function resolveGmailSendToken(prepared, rawServers = []) {
  const fromGmail = pickTokenForCatalog(prepared, rawServers, 'gmail');
  if (fromGmail) return fromGmail;
  for (const catalogId of ['google_sheets', 'google_drive']) {
    const t = pickTokenForCatalog(prepared, rawServers, catalogId);
    if (t) return t;
  }
  return '';
}

/** Pick first valid ya29 token for a catalog (handles duplicate MCP nodes on parallel legs). */
function pickTokenForCatalog(prepared, rawServers, catalogId) {
  const id = String(catalogId ?? '').toLowerCase();
  const raws = rawServers.filter((s) => String(s.catalogId ?? '').toLowerCase() === id);
  for (const s of raws) {
    const t = normalizeOAuthAccessToken(String(s.accessToken ?? ''));
    if (/^ya29\./i.test(t)) return t;
  }
  const preps = prepared.filter((s) => String(s.catalogId ?? '').toLowerCase() === id);
  for (const s of preps) {
    const t = normalizeOAuthAccessToken(String(s.accessToken ?? ''));
    if (/^ya29\./i.test(t)) return t;
  }
  return '';
}

/** Prefer Gmail token (usually has all scopes), then Sheets, then Drive. */
function resolveDriveSheetsToken(prepared, rawServers = []) {
  for (const catalogId of ['gmail', 'google_sheets', 'google_drive']) {
    const t = pickTokenForCatalog(prepared, rawServers, catalogId);
    if (t) return t;
  }
  return '';
}

/** One token for folder create + gmail send + sheet append (must be same OAuth session). */
function resolveUnifiedGoogleToken(prepared, rawServers = []) {
  return resolveGmailSendToken(prepared, rawServers) || resolveDriveSheetsToken(prepared, rawServers);
}

const GOOGLE_TOKEN_RUN_HINT =
  'Google OAuth credentials are missing or invalid. On the Google Drive MCP node, paste a refresh token (1//…) in Refresh token (auto-renews each run) or a fresh ya29.… access token from OAuth Playground (scopes: drive.readonly, drive.file, spreadsheets), click Connect until it says "Drive API v3 access OK", then Run again.';

function sanitizeServerKey(raw) {
  const s = String(raw ?? 'mcp')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return s || 'mcp';
}

/** @param {unknown[]} mcpServers */
function normalizeMcpServersInput(mcpServers) {
  if (!Array.isArray(mcpServers)) return [];
  return mcpServers
    .map((s) => {
      if (!s || typeof s !== 'object') return null;
      const url = normalizeMcpUrl(String(s.url ?? '').trim());
      if (!url) return null;
      return {
        nodeId: String(s.nodeId ?? '').trim(),
        label: String(s.label ?? s.mcpServerLabel ?? '').trim(),
        catalogId: String(s.catalogId ?? s.mcpCatalogId ?? '').trim(),
        url,
        accessToken: normalizeOAuthAccessToken(String(s.accessToken ?? s.mcpAccessToken ?? '')),
        refreshToken: normalizeOAuthAccessToken(String(s.refreshToken ?? s.mcpRefreshToken ?? '')),
      };
    })
    .filter(Boolean);
}

/** Refresh expired Google access tokens before MCP connect / REST automations. */
async function resolveGoogleTokensForServers(servers) {
  /** @type {Map<string, string>} */
  const cache = new Map();
  /** @type {string[]} */
  const sharedRefreshes = [];
  for (const s of servers) {
    if (!isGoogleMcpCatalogId(s.catalogId)) continue;
    const r = normalizeOAuthAccessToken(String(s.refreshToken ?? ''));
    if (r && isLikelyGoogleRefreshToken(r) && !sharedRefreshes.includes(r)) {
      sharedRefreshes.push(r);
    }
  }

  const out = [];
  for (const s of servers) {
    if (!isGoogleMcpCatalogId(s.catalogId)) {
      out.push(s);
      continue;
    }
    const ownRefresh = normalizeOAuthAccessToken(String(s.refreshToken ?? ''));
    const refreshToken =
      (ownRefresh && isLikelyGoogleRefreshToken(ownRefresh) ? ownRefresh : '') ||
      sharedRefreshes[0] ||
      '';
    const cacheKey = `${s.accessToken}|${refreshToken}`;
    if (cache.has(cacheKey)) {
      out.push({
        ...s,
        accessToken: cache.get(cacheKey),
        ...(refreshToken ? { refreshToken } : {}),
      });
      continue;
    }
    try {
      const resolved = await resolveGoogleAccessToken({
        accessToken: s.accessToken,
        refreshToken,
      });
      cache.set(cacheKey, resolved.accessToken);
      out.push({
        ...s,
        accessToken: resolved.accessToken,
        ...(refreshToken ? { refreshToken } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`${googleMcpDisplayName(s.catalogId, s.label)}: ${msg}`);
    }
  }
  return out;
}

async function normalizeAndResolveMcpServers(mcpServers) {
  const normalized = normalizeMcpServersInput(mcpServers);
  return resolveGoogleTokensForServers(normalized);
}

/** @param {Awaited<ReturnType<typeof prepareMcpServers>>} prepared */
function openAiToolsFromPrepared(prepared) {
  /** @type {object[]} */
  const out = [];
  /** @type {Map<string, { srv: (typeof prepared)[number], toolName: string }>} */
  const route = new Map();
  for (const srv of prepared) {
    for (const tool of srv.tools) {
      if (!tool || typeof tool !== 'object') continue;
      const name = String(tool.name ?? '').trim();
      if (!name) continue;
      const fn = mcpFunctionName(srv.serverKey, name);
      route.set(fn, { srv, toolName: name });
      out.push({
        type: 'function',
        function: {
          name: fn,
          description:
            String(tool.description ?? '').trim() ||
            `MCP tool "${name}" on ${srv.displayName} (${srv.catalogId || 'custom'})`,
          parameters:
            tool.inputSchema && typeof tool.inputSchema === 'object'
              ? tool.inputSchema
              : { type: 'object', properties: {}, additionalProperties: true },
        },
      });
    }
  }
  return { tools: out, route };
}

/** @param {ReturnType<typeof normalizeMcpServersInput>} servers */
async function prepareMcpServers(servers) {
  /** @type {Array<{ nodeId: string, displayName: string, catalogId: string, url: string, accessToken: string, serverKey: string, sessionId: string | null, tools: object[] }>} */
  const prepared = [];

  for (const s of servers) {
    const serverKey = sanitizeServerKey(s.nodeId || s.catalogId || s.label);
    const displayName = googleMcpDisplayName(s.catalogId, s.label);
    const token = normalizeOAuthAccessToken(s.accessToken);
    let sessionId = null;
    /** @type {object[]} */
    let tools = [];

    try {
      const shapeErr = validateGoogleMcpCredentialShape(s.catalogId, s.url, token, s.refreshToken);
      if (shapeErr) {
        throw new Error(shapeErr);
      }
      const connected = await mcpConnect({ url: s.url, accessToken: token });
      sessionId = connected.sessionId;
      const listed = await mcpListTools({ url: s.url, accessToken: token, sessionId });
      sessionId = listed.sessionId || sessionId;
      tools = listed.tools;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`${displayName}: ${msg}`);
    }

    prepared.push({
      nodeId: s.nodeId,
      displayName,
      catalogId: s.catalogId,
      url: s.url,
      accessToken: token,
      serverKey,
      sessionId,
      tools,
    });
  }

  return prepared;
}

async function loadLlmConfig(provider) {
  let configuredModel = '';
  let configuredApiKey = '';
  let configuredBaseUrl = '';
  let connection;
  try {
    connection = await connectToControlSqlServer();
    const result = await connection
      .request()
      .input('provider', sql.NVarChar, provider)
      .query(`SELECT TOP 1 model_name, api_key, base_url FROM LLM_Config WHERE provider = @provider`);
    const row = Array.isArray(result.recordset) && result.recordset.length > 0 ? result.recordset[0] : null;
    if (row) {
      configuredModel = String(row.model_name || '').trim();
      configuredApiKey = String(row.api_key || '').trim();
      configuredBaseUrl = String(row.base_url || '').trim();
    }
  } catch {
    /* optional */
  } finally {
    await closeControlSqlServer(connection);
  }
  return { configuredModel, configuredApiKey, configuredBaseUrl };
}

/** @param {Map<string, { srv: object, toolName: string }>} toolRoute @param {Array<{ server: string, tool: string, ok: boolean, preview: string }>} toolTrace */
async function dispatchMcpToolCall(fnName, args, toolRoute, toolTrace) {
  const route = toolRoute.get(fnName);
  const srv = route?.srv;
  const toolName = route?.toolName || fnName;
  if (!srv) {
    const errText = `Unknown MCP server for tool ${fnName}.`;
    toolTrace.push({ server: fnName, tool: toolName, ok: false, preview: errText });
    return errText;
  }
  const callArgs = args && typeof args === 'object' ? args : {};
  const catId = String(srv.catalogId ?? '').toLowerCase();
  const tn = String(toolName).toLowerCase();
  const driveRestPrimary =
    catId === 'google_drive' && (/search/.test(tn) || /create|make|new/.test(tn));
  const gmailRestPrimary = catId === 'gmail' && /send|compose|mail|draft/.test(tn);
  const sheetsRestPrimary =
    catId === 'google_sheets' && /append|insert|add|update|write|row|values/.test(tn);

  if (gmailRestPrimary) {
    try {
      const restText = await executeGmailToolViaRestFallback(srv.accessToken, toolName, callArgs);
      if (restText) {
        toolTrace.push({
          server: 'Gmail API',
          tool: `${toolName} (Gmail API)`,
          ok: true,
          preview: restText.slice(0, 400),
        });
        return restText;
      }
    } catch (restErr) {
      const restMsg = restErr instanceof Error ? restErr.message : String(restErr);
      toolTrace.push({
        server: 'Gmail API',
        tool: `${toolName} (Gmail API)`,
        ok: false,
        preview: restMsg.slice(0, 400),
      });
      return `Gmail API failed: ${restMsg}`;
    }
  }

  if (sheetsRestPrimary) {
    try {
      const restText = await executeGoogleSheetsToolViaRestFallback(srv.accessToken, toolName, callArgs);
      if (restText) {
        toolTrace.push({
          server: 'Google Sheets API',
          tool: `${toolName} (Sheets API)`,
          ok: true,
          preview: restText.slice(0, 400),
        });
        return restText;
      }
    } catch (restErr) {
      const restMsg = restErr instanceof Error ? restErr.message : String(restErr);
      toolTrace.push({
        server: 'Google Sheets API',
        tool: `${toolName} (Sheets API)`,
        ok: false,
        preview: restMsg.slice(0, 400),
      });
      return `Sheets API failed: ${restMsg}`;
    }
  }

  if (driveRestPrimary) {
    try {
      const restText = await executeGoogleDriveToolViaRestFallback(
        srv.accessToken,
        toolName,
        callArgs
      );
      if (restText) {
        toolTrace.push({
          server: 'Google Drive API',
          tool: `${toolName} (Drive API)`,
          ok: true,
          preview: restText.slice(0, 400),
        });
        return restText;
      }
    } catch (restErr) {
      const restMsg = restErr instanceof Error ? restErr.message : String(restErr);
      toolTrace.push({
        server: 'Google Drive API',
        tool: `${toolName} (Drive API)`,
        ok: false,
        preview: restMsg.slice(0, 400),
      });
      return `Drive API failed: ${restMsg}`;
    }
  }

  try {
    const { result, sessionId } = await mcpCallTool({
      url: srv.url,
      accessToken: srv.accessToken,
      sessionId: srv.sessionId,
      name: toolName,
      arguments: callArgs,
    });
    if (sessionId) srv.sessionId = sessionId;
    const text = formatMcpToolResult(result);
    const failed = mcpToolResultIsError(result, text);
    if (!failed) {
      toolTrace.push({
        server: srv.displayName,
        tool: toolName,
        ok: true,
        preview: text.slice(0, 400),
      });
      return text;
    }

    const tryDriveRest =
      catId === 'google_drive' &&
      (isHostedMcpPermissionError(text) || /invalid value/i.test(text));
    const tryGmailRest =
      catId === 'gmail' && (isHostedMcpPermissionError(text) || /invalid value|permission/i.test(text));
    const trySheetsRest =
      catId === 'google_sheets' &&
      (isHostedMcpPermissionError(text) || /invalid value|permission/i.test(text));

    if (tryGmailRest) {
      try {
        const fallbackText = await executeGmailToolViaRestFallback(srv.accessToken, toolName, callArgs);
        if (fallbackText) {
          toolTrace.push({
            server: 'Gmail API',
            tool: `${toolName} (REST fallback)`,
            ok: true,
            preview: fallbackText.slice(0, 400),
          });
          return fallbackText;
        }
      } catch (fbErr) {
        const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
        toolTrace.push({
          server: 'Gmail API',
          tool: `${toolName} (REST fallback)`,
          ok: false,
          preview: fbMsg.slice(0, 400),
        });
        return `Gmail API fallback failed: ${fbMsg}`;
      }
    }

    if (trySheetsRest) {
      try {
        const fallbackText = await executeGoogleSheetsToolViaRestFallback(
          srv.accessToken,
          toolName,
          callArgs
        );
        if (fallbackText) {
          toolTrace.push({
            server: 'Google Sheets API',
            tool: `${toolName} (REST fallback)`,
            ok: true,
            preview: fallbackText.slice(0, 400),
          });
          return fallbackText;
        }
      } catch (fbErr) {
        const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
        toolTrace.push({
          server: 'Google Sheets API',
          tool: `${toolName} (REST fallback)`,
          ok: false,
          preview: fbMsg.slice(0, 400),
        });
        return `Sheets API fallback failed: ${fbMsg}`;
      }
    }

    if (tryDriveRest) {
      try {
        const fallbackText = await executeGoogleDriveToolViaRestFallback(
          srv.accessToken,
          toolName,
          callArgs
        );
        if (fallbackText) {
          toolTrace.push({
            server: 'Google Drive API',
            tool: `${toolName} (REST fallback)`,
            ok: true,
            preview: fallbackText.slice(0, 400),
          });
          return fallbackText;
        }
      } catch (fbErr) {
        const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
        toolTrace.push({
          server: 'Google Drive API',
          tool: `${toolName} (REST fallback)`,
          ok: false,
          preview: fbMsg.slice(0, 400),
        });
        return `MCP blocked (${text.slice(0, 120)}). Drive API fallback failed: ${fbMsg}`;
      }
    }

    toolTrace.push({
      server: srv.displayName,
      tool: toolName,
      ok: false,
      preview: text.slice(0, 400),
    });
    const hint =
      /permission/i.test(text) && catId === 'google_drive'
        ? ' Hosted MCP preview blocked this call; Drive API fallback was unavailable or unsupported for this tool.'
        : /permission/i.test(text)
          ? ` ${buildGooglePermissionHint(srv.accessToken)}`
          : '';
    return `MCP tool error: ${text.slice(0, 280)}${hint}`;
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    toolTrace.push({ server: srv.displayName, tool: toolName, ok: false, preview: errText });
    return `MCP tool error: ${errText}`;
  }
}

async function runOpenAiMcpAgentLoop({
  useModel,
  key,
  base,
  maxTokens,
  systemPrompt,
  userMessage,
  openAiTools,
  toolRoute,
}) {
  /** @type {object[]} */
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userMessage },
  ];
  /** @type {Array<{ server: string, tool: string, ok: boolean, preview: string }>} */
  const toolTrace = [];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    /** @type {Record<string, unknown>} */
    const payload = {
      model: useModel,
      messages,
      temperature: 0.2,
      max_tokens: maxTokens,
    };
    if (openAiTools.length) {
      payload.tools = openAiTools;
      if (round === 0) payload.tool_choice = 'required';
    }

    const { response: r, json: j } = await fetchOpenAiChatCompletions(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      throw new Error(
        openAiErrorMessage(j, r.status, 'OpenAI model failed during MCP agent run.')
      );
    }

    const choice = j?.choices?.[0]?.message;
    if (!choice) throw new Error('OpenAI returned an empty message.');

    const toolCalls = Array.isArray(choice.tool_calls) ? choice.tool_calls : [];
    if (!toolCalls.length) {
      const reply = String(choice.content ?? '').trim();
      return {
        ok: true,
        reply: reply || 'Done.',
        toolTrace,
        mcpToolsAvailable: openAiTools.map((t) => t.function?.name).filter(Boolean),
      };
    }

    messages.push({
      role: 'assistant',
      content: choice.content ?? null,
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const fnName = String(tc?.function?.name ?? '').trim();
      const callId = String(tc?.id ?? '').trim() || `call_${round}_${fnName}`;
      let args = {};
      try {
        args = JSON.parse(String(tc?.function?.arguments ?? '{}'));
      } catch {
        args = {};
      }
      const text = await dispatchMcpToolCall(fnName, args, toolRoute, toolTrace);
      messages.push({ role: 'tool', tool_call_id: callId, content: text });
    }
  }

  throw new Error('MCP agent run exceeded maximum tool rounds.');
}

async function runGeminiMcpAgentLoop({
  useModel,
  key,
  maxTokens,
  systemPrompt,
  userMessage,
  openAiTools,
  toolRoute,
}) {
  const functionDeclarations = openAiTools.map((t) => ({
    name: t.function?.name,
    description: t.function?.description,
    parameters: t.function?.parameters,
  }));

  /** @type {object[]} */
  const contents = [{ role: 'user', parts: [{ text: userMessage }] }];
  /** @type {Array<{ server: string, tool: string, ok: boolean, preview: string }>} */
  const toolTrace = [];

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(useModel)}:generateContent?key=${encodeURIComponent(key)}`;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      tools: functionDeclarations.length ? [{ functionDeclarations }] : undefined,
      generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2 },
    };
    if (functionDeclarations.length && round === 0) {
      body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    }

    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(String(j?.error?.message || 'Google Gemini failed during MCP agent run.'));
    }

    const parts = j?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts) || !parts.length) {
      throw new Error('Gemini returned an empty response.');
    }

    const functionCalls = parts.filter((p) => p?.functionCall?.name);
    if (!functionCalls.length) {
      const reply = parts.map((p) => p?.text || '').join('').trim();
      return {
        ok: true,
        reply: reply || 'Done.',
        toolTrace,
        mcpToolsAvailable: functionDeclarations.map((f) => f.name).filter(Boolean),
      };
    }

    contents.push({ role: 'model', parts });

    /** @type {object[]} */
    const responseParts = [];
    for (const part of functionCalls) {
      const fnName = String(part.functionCall.name ?? '').trim();
      const args = part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {};
      const text = await dispatchMcpToolCall(fnName, args, toolRoute, toolTrace);
      responseParts.push({
        functionResponse: {
          name: fnName,
          response: { content: text },
        },
      });
    }
    contents.push({ role: 'user', parts: responseParts });
  }

  throw new Error('MCP agent run exceeded maximum tool rounds.');
}

/**
 * REST-only Google automations — run before MCP connect so a broken Drive/Sheets MCP
 * node on another parallel leg cannot block Gmail send + sheet append.
 * @param {object} opts
 */
async function tryRunDirectGoogleAutomation(opts) {
  const systemPrompt = String(opts.systemPrompt ?? '').trim();
  const userMessage = String(opts.userMessage ?? '').trim();
  const mcpServers = await normalizeAndResolveMcpServers(opts.mcpServers);
  const dataFeedRecords = Array.isArray(opts.dataFeedRecords) ? opts.dataFeedRecords : [];
  const directMode = String(opts.directAutomation ?? '').trim().toLowerCase();
  if (!mcpServers.length) return null;

  if (directMode === 'folder_email_sheets') {
    const driveToken = resolveUnifiedGoogleToken([], mcpServers);
    const emails = parseWorkflowEmailsFromRunMessage(userMessage, dataFeedRecords);
    const folderName = parseFolderNameFromInstructions(`${systemPrompt}\n${userMessage}`);
    if (driveToken && emails.length && folderName) {
      return runFolderEmailSheetBatchViaDriveApi(driveToken, folderName, emails);
    }
    return null;
  }

  const gmailLogAuto = detectGmailSheetLogWorkflow(userMessage, systemPrompt, dataFeedRecords);
  const systemLower = systemPrompt.toLowerCase();
  const wantsGmailSend =
    directMode === 'gmail_sheet_log' ||
    /gmail|send.*email|compose.*email|introduction email|send the email|gmail mcp|email composer/.test(
      systemLower
    );
  const wantsGmailSheetLog =
    wantsGmailSend ||
    Boolean(gmailLogAuto) ||
    instructionsNeedGmailOrSheetUpdate(systemPrompt, userMessage);

  if (wantsGmailSheetLog && directMode !== 'folder_email_sheets') {
    const sendToken = resolveGmailSendToken([], mcpServers);
    if (!sendToken) {
      return {
        ok: true,
        reply:
          'Gmail send requires an OAuth access token on the Gmail MCP node. Paste a ya29.… token with gmail.send in Credential, Connect, then Run again.',
        toolTrace: [
          {
            server: 'Gmail MCP',
            tool: 'token',
            ok: false,
            preview: 'No access token found on Gmail MCP node',
          },
        ],
        directAutomation: 'gmail_sheet_log',
      };
    }

    const driveSheetsToken = resolveDriveSheetsToken([], mcpServers) || sendToken;
    const inspected = await inspectGoogleAccessToken(sendToken);
    /** @type {Array<{ server: string, tool: string, ok: boolean, preview: string }>} */
    const scopeWarnings = [];
    if (inspected.ok) {
      const scopeAnalysis = analyzeGoogleMcpScopes(inspected.scopes);
      if (!scopeAnalysis.hasGmailSend) {
        scopeWarnings.push({
          server: 'Gmail API',
          tool: 'scope check',
          ok: true,
          preview: `Tokeninfo missing gmail.send (has: ${scopeAnalysis.granted.join(', ') || 'none'}) — attempting send anyway.`,
        });
      }
    }

    const emails =
      gmailLogAuto?.emails?.length
        ? gmailLogAuto.emails
        : parseWorkflowEmailsFromRunMessage(userMessage, dataFeedRecords);
    const records = gmailLogAuto?.dataFeedRecords?.length
      ? gmailLogAuto.dataFeedRecords
      : dataFeedRecords;

    const hasExtractableEmails =
      emails.length > 0 ||
      records.some((r) => extractEmailFromRecord(r));

    if (!hasExtractableEmails) {
      return null;
    }

    if (!emails.length && !records.length) {
      return null;
    }

    const parsedFolder =
      gmailLogAuto?.folderName ??
      parseFolderNameFromInstructions(`${systemPrompt}\n${userMessage}`);
    if (!parsedFolder) return null;

    return runGmailIntroSheetLogBatch({
      gmailToken: sendToken,
      driveSheetsToken,
      folderName: parsedFolder,
      emails,
      userMessage,
      dataFeedRecords: records,
      scopeWarnings,
    });
  }

  return null;
}

/**
 * Run LLM with MCP tool loop (OpenAI or Google Gemini).
 * @param {object} opts
 */
export async function runAgentWithMcpTools(opts) {
  const provider = String(opts.provider ?? '').trim().toLowerCase();
  const model = String(opts.model ?? '').trim();
  const systemPrompt = String(opts.systemPrompt ?? '').trim() || 'You are a helpful assistant.';
  const userMessage = String(opts.userMessage ?? '').trim();
  const maxTokens =
    Number.isFinite(Number(opts.maxTokens)) && Number(opts.maxTokens) > 0
      ? Math.min(Math.floor(Number(opts.maxTokens)), 8192)
      : 4096;

  if (!provider || !model || !userMessage) {
    throw new Error('provider, model, and userMessage are required.');
  }

  if (provider !== 'openai' && provider !== 'google') {
    throw new Error(
      `MCP tool execution supports OpenAI or Google (Gemini). Set the Agent node LLM provider to openai or google (current: ${provider}).`
    );
  }

  const directEarly = await tryRunDirectGoogleAutomation(opts);
  if (directEarly) return directEarly;

  const mcpServers = await normalizeAndResolveMcpServers(opts.mcpServers);
  const prepared = mcpServers.length ? await prepareMcpServers(mcpServers) : [];
  const needsGoogleSync = prepared.some((s) => {
    const id = String(s.catalogId ?? '').toLowerCase();
    return id === 'google_drive' || id === 'google_sheets';
  });
  if (needsGoogleSync) {
    const working = await syncWorkingGoogleTokens(prepared, mcpServers);
    if (!working) {
      throw new Error(GOOGLE_TOKEN_RUN_HINT);
    }
  }
  const { tools: openAiTools, route: toolRoute } = openAiToolsFromPrepared(prepared);

  if (mcpServers.length && !openAiTools.length) {
    throw new Error('Connected MCP servers returned no tools. Check credentials and Google API scopes.');
  }

  const dataFeedRecords = Array.isArray(opts.dataFeedRecords) ? opts.dataFeedRecords : [];
  const directMode = String(opts.directAutomation ?? '').trim().toLowerCase();

  if (prepared.length && directMode === 'email_sheet') {
    if (!instructionsNeedGmailOrSheetUpdate(systemPrompt, userMessage)) {
      const direct = await runEmailSheetAutomation(prepared, userMessage);
      if (direct) return direct;
    }
  }

  const folderAuto = detectFolderEmailSheetAutomation(userMessage, systemPrompt, dataFeedRecords);
  if (folderAuto && prepared.some((s) => String(s.catalogId ?? '').toLowerCase() === 'google_drive')) {
    const driveSrv = prepared.find((s) => String(s.catalogId ?? '').toLowerCase() === 'google_drive');
    const token = driveSrv?.accessToken;
    if (token) {
      return runFolderEmailSheetBatchViaDriveApi(token, folderAuto.folderName, folderAuto.emails);
    }
  }

  const { configuredModel, configuredApiKey, configuredBaseUrl } = await loadLlmConfig(provider);
  const useModel = configuredModel || model;

  if (provider === 'openai') {
    const key = configuredApiKey || process.env.OPENAI_API_KEY;
    if (!key) throw new Error('OPENAI_API_KEY is missing. Configure OpenAI in LLM settings.');
    const base = (configuredBaseUrl || 'https://api.openai.com').replace(/\/+$/, '');
    return runOpenAiMcpAgentLoop({
      useModel,
      key,
      base,
      maxTokens,
      systemPrompt,
      userMessage,
      openAiTools,
      toolRoute,
    });
  }

  const key = configuredApiKey || process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY is missing. Configure Google in LLM settings.');
  return runGeminiMcpAgentLoop({
    useModel,
    key,
    maxTokens,
    systemPrompt,
    userMessage,
    openAiTools,
    toolRoute,
  });
}

/**
 * POST /api/agent-studio/agent/run
 * Body: { provider, model, systemPrompt, userMessage, maxTokens?, mcpServers?[] }
 */
export async function postAgentStudioAgentRun(req, res) {
  try {
    const out = await runAgentWithMcpTools(req.body || {});
    return res.json(out);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Agent run failed.';
    return res.status(422).json({ ok: false, message });
  }
}
