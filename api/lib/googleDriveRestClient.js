/**
 * Google Drive / Sheets REST fallback when hosted *mcp.googleapis.com rejects data calls.
 */

import { normalizeOAuthAccessToken } from './mcpHttpClient.js';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';

/** @param {string} token @param {string} path @param {RequestInit} [init] */
async function driveFetch(token, path, init = {}) {
  const t = normalizeOAuthAccessToken(token);
  if (!t) {
    throw new Error(
      'OAuth access token is missing. Paste a fresh Google access token (ya29.…) on the Google Drive MCP node or under MCP Servers.'
    );
  }
  const url = path.startsWith('http') ? path : `${DRIVE_API}${path}`;
  const r = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${t}`,
      Accept: 'application/json',
      ...(init.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg =
      j?.error?.message ||
      j?.error?.errors?.[0]?.message ||
      `Drive API failed (HTTP ${r.status}).`;
    if (r.status === 401 || /invalid credentials|unauthorized|invalid_token|auth/i.test(msg)) {
      throw new Error(
        `${msg} — OAuth access token expired or invalid. Paste a refresh token (1//…) in the MCP node Refresh token field (server auto-refreshes), or generate a fresh ya29.… token in OAuth Playground (drive.readonly + drive.file + spreadsheets).`
      );
    }
    throw new Error(msg);
  }
  return j;
}

/** @param {string} token */
export async function probeGoogleDriveApiAccess(token) {
  try {
    await driveFetch(token, '/files?pageSize=1&fields=files(id,name)');
    return { ok: true, detail: 'Drive API v3 access OK.' };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : 'Drive API probe failed.',
    };
  }
}

function escapeDriveQueryValue(raw) {
  return String(raw ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function isEmailLikeFileName(raw) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(raw ?? '').trim());
}

/** True when the term is Drive `q` syntax — not a plain file/folder/email name. */
function looksLikeDriveQuerySyntax(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return false;
  if (isEmailLikeFileName(s)) return false;
  if (/[=<>]/.test(s)) return true;
  if (/\bcontains\b/i.test(s)) return true;
  if (/\bparents\b/i.test(s)) return true;
  if (/\bin\s+parents\b/i.test(s)) return true;
  return false;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

/** @param {string} token @param {string} q @param {{ sharedDrives?: boolean }} [opts] */
async function runDriveFilesList(token, q, opts = {}) {
  const params = new URLSearchParams({
    q,
    pageSize: '50',
    fields: 'files(id,name,mimeType,webViewLink,createdTime)',
  });
  if (opts.sharedDrives) {
    params.set('corpora', 'allDrives');
    params.set('supportsAllDrives', 'true');
    params.set('includeItemsFromAllDrives', 'true');
  } else {
    params.set('corpora', 'user');
  }
  const j = await driveFetch(token, `/files?${params.toString()}`);
  return Array.isArray(j.files) ? j.files : [];
}

/** @param {string} token @param {string} q */
async function runDriveFilesListWithRetry(token, q) {
  try {
    return await runDriveFilesList(token, q, { sharedDrives: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/invalid value|shared drive|all drives|corpora/i.test(msg)) {
      return await runDriveFilesList(token, q, { sharedDrives: true });
    }
    throw err;
  }
}

/** @param {unknown} value */
function coerceArgString(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    const o = value;
    for (const k of ['name', 'title', 'query', 'q', 'folder', 'folder_name', 'folderName', 'filename']) {
      const inner = o[k];
      if (typeof inner === 'string' && inner.trim()) return inner.trim();
    }
  }
  return '';
}

/** @param {string} token @param {string} queryTerm — plain name or Drive `q` syntax */
export async function searchDriveFilesByQuery(token, queryTerm) {
  const raw = String(queryTerm ?? '').trim();
  if (!raw) {
    return runDriveFilesListWithRetry(token, 'trashed = false');
  }

  if (looksLikeDriveQuerySyntax(raw)) {
    const q = /trashed\s*=/.test(raw) ? raw : `${raw} and trashed = false`;
    try {
      return await runDriveFilesListWithRetry(token, q);
    } catch (err) {
      const quoted = raw.match(/['"]([^'"]+)['"]/);
      if (quoted?.[1]) {
        return searchDriveFilesByQuery(token, quoted[1]);
      }
      throw err;
    }
  }

  const escaped = escapeDriveQueryValue(raw);

  if (isEmailLikeFileName(raw)) {
    const sheetExactQ = `name = '${escaped}' and mimeType = '${SHEET_MIME}' and trashed = false`;
    try {
      const sheets = await runDriveFilesListWithRetry(token, sheetExactQ);
      if (sheets.length > 0) return sheets;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/invalid value/i.test(msg)) throw err;
    }
    const sheetContainsQ = `name contains '${escaped}' and mimeType = '${SHEET_MIME}' and trashed = false`;
    try {
      const partial = await runDriveFilesListWithRetry(token, sheetContainsQ);
      if (partial.length > 0) return partial;
    } catch {
      /* fall through */
    }
  }

  const exactQ = `name = '${escaped}' and trashed = false`;
  try {
    const exact = await runDriveFilesListWithRetry(token, exactQ);
    if (exact.length > 0) return exact;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/invalid value/i.test(msg)) throw err;
    // Fall through to contains search when exact match query is rejected.
  }

  const containsQ = `name contains '${escaped}' and trashed = false`;
  try {
    const partial = await runDriveFilesListWithRetry(token, containsQ);
    if (partial.length > 0) return partial;
  } catch {
    /* ignore */
  }

  const mimeFolder = FOLDER_MIME;
  const folderQ = `name = '${escaped}' and mimeType = '${mimeFolder}' and trashed = false`;
  try {
    const folders = await runDriveFilesListWithRetry(token, folderQ);
    if (folders.length > 0) return folders;
  } catch {
    /* ignore */
  }

  return [];
}

/** @param {string} token @param {{ name: string, mimeType?: string, parents?: string[] }} opts */
export async function createDriveFileViaApi(token, { name, mimeType, parents }) {
  /** @type {Record<string, unknown>} */
  const body = {
    name: String(name).trim(),
    mimeType: mimeType || 'application/vnd.google-apps.spreadsheet',
  };
  if (Array.isArray(parents) && parents.length) {
    body.parents = parents.filter(Boolean);
  }
  const j = await driveFetch(token, '/files?fields=id,name,mimeType,webViewLink,parents', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return j;
}

/** @param {Record<string, unknown>} args */
function pickParentIdsFromArgs(args) {
  if (!args || typeof args !== 'object') return [];
  /** @type {string[]} */
  const ids = [];
  for (const k of ['parentId', 'parent_id', 'folderId', 'folder_id']) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) ids.push(v.trim());
  }
  if (Array.isArray(args.parents)) {
    for (const p of args.parents) {
      if (typeof p === 'string' && p.trim()) ids.push(p.trim());
    }
  }
  return [...new Set(ids)];
}

/** @param {Record<string, unknown>} args */
function pickFolderNameFromArgs(args) {
  if (!args || typeof args !== 'object') return '';
  for (const k of [
    'folder_name',
    'folderName',
    'parent_folder_name',
    'parentFolderName',
    'parent_folder',
    'parentFolder',
    'folder',
  ]) {
    const s = coerceArgString(args[k]);
    if (s && !/^[\w-]{25,}$/.test(s)) return s;
  }
  return '';
}

/** @param {string} token @param {string} name */
export async function searchDriveFolderByName(token, name) {
  const escaped = escapeDriveQueryValue(name);
  const q = `name = '${escaped}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
  return runDriveFilesListWithRetry(token, q);
}

/** @param {string} token @param {string} name @param {string} parentId */
export async function searchDriveFilesInFolder(token, name, parentId) {
  const escaped = escapeDriveQueryValue(name);
  const pid = escapeDriveQueryValue(parentId);
  const tries = [
    `'${pid}' in parents and name = '${escaped}' and trashed = false`,
    `'${pid}' in parents and name contains '${escaped}' and trashed = false`,
    `'${pid}' in parents and mimeType = '${SHEET_MIME}' and name contains '${escaped}' and trashed = false`,
  ];
  for (const q of tries) {
    try {
      const hits = await runDriveFilesListWithRetry(token, q);
      if (hits.length > 0) return hits;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/invalid value/i.test(msg)) throw err;
    }
  }
  return [];
}

/** Find folder by name or create it at Drive root. */
export async function ensureDriveFolder(token, folderName) {
  const name = String(folderName ?? '').trim();
  if (!name) throw new Error('Folder name is required.');
  const existing = await searchDriveFolderByName(token, name);
  if (existing.length > 0) return existing[0];
  return createDriveFileViaApi(token, { name, mimeType: FOLDER_MIME });
}

/** @param {string} token @param {string} title @param {string} [parentId] */
export async function createGoogleSpreadsheetViaDriveApi(token, title, parentId) {
  return createDriveFileViaApi(token, {
    name: title,
    mimeType: SHEET_MIME,
    parents: parentId ? [parentId] : undefined,
  });
}

/** @param {Record<string, unknown>} args */
function pickSearchTermFromArgs(args) {
  if (!args || typeof args !== 'object') return '';
  const keys = [
    'query',
    'q',
    'search',
    'term',
    'title',
    'name',
    'keyword',
    'folder_name',
    'folderName',
    'file_name',
    'fileName',
    'folder',
    'filename',
    'label',
  ];
  for (const k of keys) {
    const s = coerceArgString(args[k]);
    if (s) return s;
  }
  for (const v of Object.values(args)) {
    const s = coerceArgString(v);
    if (s && !/^\[object /i.test(s)) return s;
  }
  return '';
}

/** @param {Record<string, unknown>} args @param {string} toolName */
function pickCreateFieldsFromArgs(args, toolName) {
  const name =
    coerceArgString(args?.name) ||
    coerceArgString(args?.title) ||
    coerceArgString(args?.filename) ||
    coerceArgString(args?.file_name) ||
    coerceArgString(args?.folder_name) ||
    coerceArgString(args?.folderName) ||
    coerceArgString(args?.label) ||
    '';
  let mimeType = coerceArgString(args?.mimeType) || coerceArgString(args?.mime_type) || coerceArgString(args?.type);
  const tn = String(toolName ?? '').toLowerCase();
  if (!mimeType && /folder/i.test(tn)) {
    mimeType = 'application/vnd.google-apps.folder';
  }
  if (!mimeType && /spreadsheet|sheet/i.test(tn)) {
    mimeType = 'application/vnd.google-apps.spreadsheet';
  }
  return { name, mimeType };
}

/**
 * When hosted drivemcp.googleapis.com blocks a tool, run the equivalent Drive API v3 call.
 * @param {string} token
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @returns {Promise<string | null>} JSON text for the LLM, or null if unsupported
 */
export async function executeGoogleDriveToolViaRestFallback(token, toolName, args) {
  const tn = String(toolName ?? '').toLowerCase();
  const a = args && typeof args === 'object' ? args : {};

  const probe = await probeGoogleDriveApiAccess(token);
  if (!probe.ok) {
    throw new Error(probe.detail);
  }

  if (/search/.test(tn)) {
    const term = pickSearchTermFromArgs(a);
    let parentIds = pickParentIdsFromArgs(a);
    let folderName = pickFolderNameFromArgs(a);
    if (!parentIds.length && folderName && term && term.toLowerCase() !== folderName.toLowerCase()) {
      const folders = await searchDriveFolderByName(token, folderName);
      if (folders[0]?.id) parentIds = [folders[0].id];
    }
    let files;
    try {
      if (parentIds[0] && term) {
        files = await searchDriveFilesInFolder(token, term, parentIds[0]);
      } else if (parentIds[0] && !term && /folder/i.test(String(a?.mimeType ?? a?.mime_type ?? ''))) {
        files = await searchDriveFolderByName(token, folderName || term);
      } else if (/folder/i.test(tn) || (term && !parentIds.length && /folder/.test(String(a?.mimeType ?? a?.mime_type ?? '')))) {
        files = await searchDriveFolderByName(token, term || folderName);
      } else {
        files = await searchDriveFilesByQuery(token, term);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/invalid value/i.test(msg) && term) {
        files = await searchDriveFilesByQuery(token, term.replace(/[=<>]/g, ' ').trim());
      } else {
        throw err;
      }
    }
    return JSON.stringify(
      {
        viaDriveApi: true,
        note: 'Executed via Drive API v3.',
        searchTerm: term || folderName || '(list recent)',
        parentFolderId: parentIds[0] || null,
        files,
        count: files.length,
      },
      null,
      2
    );
  }

  if (/create|make|new/.test(tn)) {
    const { name, mimeType } = pickCreateFieldsFromArgs(a, toolName);
    if (!name) {
      throw new Error('create requires name/title in tool arguments.');
    }
    let parentIds = pickParentIdsFromArgs(a);
    const folderName = pickFolderNameFromArgs(a);
    const isFolder = (mimeType || '').includes('folder') || /folder/i.test(tn);
    if (!isFolder && !parentIds.length && folderName) {
      const folder = await ensureDriveFolder(token, folderName);
      if (folder?.id) parentIds = [String(folder.id)];
    }
    const file = await createDriveFileViaApi(token, {
      name,
      mimeType: mimeType || 'application/vnd.google-apps.spreadsheet',
      parents: parentIds.length ? parentIds : undefined,
    });
    return JSON.stringify(
      {
        viaDriveApi: true,
        note: parentIds.length
          ? `Created inside folder (parent id: ${parentIds[0]}).`
          : 'Executed via Drive API v3.',
        file,
        parentFolderId: parentIds[0] || null,
      },
      null,
      2
    );
  }

  return null;
}

/** Exact title match search (used by batch email automation). */
export async function searchDriveFilesByTitle(token, title, parentId) {
  if (parentId) return searchDriveFilesInFolder(token, title, parentId);
  return searchDriveFilesByQuery(token, title);
}

/**
 * Folder-aware batch: ensure folder → search/create spreadsheets by email inside folder only.
 * @param {string} accessToken
 * @param {string} folderName
 * @param {readonly string[]} emails
 */
export async function runFolderEmailSheetBatchViaDriveApi(accessToken, folderName, emails) {
  /** @type {Array<{ server: string, tool: string, ok: boolean, preview: string }>} */
  const toolTrace = [];
  const list = [...new Set(emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  const folderLabel = String(folderName ?? '').trim();
  if (!folderLabel) {
    return {
      ok: true,
      reply:
        'No folder name found in Agent Instructions. Specify it explicitly, e.g. folder named "My Project Files" or create folder "Customer Data".',
      toolTrace,
      directAutomation: 'folder_email_sheets',
      viaDriveApi: true,
    };
  }

  if (!list.length) {
    return {
      ok: true,
      reply: 'No email records found in the Data List feed.',
      toolTrace,
      directAutomation: 'folder_email_sheets',
      viaDriveApi: true,
    };
  }

  const probe = await probeGoogleDriveApiAccess(accessToken);
  if (!probe.ok) {
    toolTrace.push({ server: 'Google Drive API', tool: 'files.list', ok: false, preview: probe.detail });
    return {
      ok: true,
      reply: `Drive API access failed: ${probe.detail}`,
      toolTrace,
      directAutomation: 'folder_email_sheets',
      viaDriveApi: true,
    };
  }

  /** @type {string[]} */
  const summaryLines = [];
  let created = 0;
  let existed = 0;
  let failed = 0;

  try {
    const folder = await ensureDriveFolder(accessToken, folderLabel);
    const folderId = String(folder.id ?? '');
    toolTrace.push({
      server: 'Google Drive API',
      tool: 'ensure folder',
      ok: true,
      preview: `Folder "${folderLabel}" ready (id: ${folderId})`,
    });
    summaryLines.push(`✓ Folder "${folderLabel}" is ready (id: ${folderId}).`);

    for (const email of list) {
      try {
        const existing = await searchDriveFilesInFolder(accessToken, email, folderId);
        const sheetMatch = existing.find((f) => f.mimeType === SHEET_MIME);
        toolTrace.push({
          server: 'Google Drive API',
          tool: 'search in folder',
          ok: true,
          preview: sheetMatch
            ? `${email}: found in "${folderLabel}"`
            : `${email}: not in "${folderLabel}"`,
        });

        if (sheetMatch) {
          existed++;
          const link = sheetMatch.webViewLink ? ` — ${sheetMatch.webViewLink}` : '';
          summaryLines.push(`✓ ${email}: already exists in "${folderLabel}"${link}`);
          continue;
        }

        const createdFile = await createGoogleSpreadsheetViaDriveApi(accessToken, email, folderId);
        created++;
        toolTrace.push({
          server: 'Google Drive API',
          tool: 'create spreadsheet in folder',
          ok: true,
          preview: `Created ${createdFile.name} in "${folderLabel}" (${createdFile.id})`,
        });
        summaryLines.push(
          `✓ ${email}: created in "${folderLabel}"${createdFile.webViewLink ? ` — ${createdFile.webViewLink}` : ''}`
        );
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : String(err);
        toolTrace.push({
          server: 'Google Drive API',
          tool: 'folder email sheet',
          ok: false,
          preview: `${email}: ${msg}`,
        });
        summaryLines.push(`✗ ${email}: ${msg}`);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toolTrace.push({ server: 'Google Drive API', tool: 'ensure folder', ok: false, preview: msg });
    return {
      ok: true,
      reply: `Could not prepare folder "${folderLabel}": ${msg}`,
      toolTrace,
      directAutomation: 'folder_email_sheets',
      viaDriveApi: true,
    };
  }

  return {
    ok: true,
    reply: [
      `Processed ${list.length} email(s) in folder "${folderLabel}": ${created} created, ${existed} already existed, ${failed} failed.`,
      '',
      ...summaryLines,
    ].join('\n'),
    toolTrace,
    directAutomation: 'folder_email_sheets',
    viaDriveApi: true,
  };
}

/**
 * Search Drive → create spreadsheet for one email.
 * @param {string} accessToken
 * @param {string} email
 */
export async function runEmailSheetAutomationViaDriveApi(accessToken, email) {
  const batch = await runEmailSheetBatchViaDriveApi(accessToken, [email]);
  return batch;
}

/**
 * Process every email in the workflow list (one spreadsheet per user email).
 * @param {string} accessToken
 * @param {readonly string[]} emails
 */
export async function runEmailSheetBatchViaDriveApi(accessToken, emails) {
  /** @type {Array<{ server: string, tool: string, ok: boolean, preview: string }>} */
  const toolTrace = [];
  const list = [...new Set(emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];

  if (!list.length) {
    return {
      ok: true,
      reply: 'No user emails found in workflow data.',
      toolTrace,
      directAutomation: 'email_sheet',
      viaDriveApi: true,
    };
  }

  const probe = await probeGoogleDriveApiAccess(accessToken);
  if (!probe.ok) {
    toolTrace.push({
      server: 'Google Drive API',
      tool: 'files.list',
      ok: false,
      preview: probe.detail,
    });
    return {
      ok: true,
      reply: `Drive API access failed: ${probe.detail}`,
      toolTrace,
      directAutomation: 'email_sheet',
      viaDriveApi: true,
    };
  }

  /** @type {string[]} */
  const summaryLines = [];
  let created = 0;
  let existed = 0;
  let failed = 0;

  for (const email of list) {
    try {
      const existing = await searchDriveFilesByTitle(accessToken, email);
      toolTrace.push({
        server: 'Google Drive API',
        tool: 'files.list (search by title)',
        ok: true,
        preview:
          existing.length > 0
            ? `${email}: found ${existing.length} file(s)`
            : `${email}: no file with this title`,
      });

      const sheetMatch = existing.find((f) => f.mimeType === SHEET_MIME);
      if (sheetMatch) {
        existed++;
        const link = sheetMatch.webViewLink ? ` — ${sheetMatch.webViewLink}` : '';
        summaryLines.push(`✓ ${email}: already exists${link}`);
        continue;
      }

      const createdFile = await createGoogleSpreadsheetViaDriveApi(accessToken, email);
      created++;
      toolTrace.push({
        server: 'Google Drive API',
        tool: 'files.create (spreadsheet)',
        ok: true,
        preview: `Created ${createdFile.name} (${createdFile.id})`,
      });
      summaryLines.push(
        `✓ ${email}: created${createdFile.webViewLink ? ` — ${createdFile.webViewLink}` : ''}`
      );
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      toolTrace.push({
        server: 'Google Drive API',
        tool: 'files.create/search',
        ok: false,
        preview: `${email}: ${msg}`,
      });
      summaryLines.push(`✗ ${email}: ${msg}`);
    }
  }

  return {
    ok: true,
    reply: [
      `Processed ${list.length} user email(s) from workflow data: ${created} created, ${existed} already existed, ${failed} failed.`,
      '',
      ...summaryLines,
    ].join('\n'),
    toolTrace,
    directAutomation: 'email_sheet',
    viaDriveApi: true,
  };
}

export function isHostedMcpPermissionError(text) {
  return /does not have permission/i.test(String(text ?? ''));
}

export const HOSTED_GOOGLE_MCP_PREVIEW_NOTE =
  'Google’s hosted drivemcp.googleapis.com is a restricted developer preview — Connect works but search/create often returns "caller does not have permission" even with correct OAuth scopes. XeroCode uses the standard Drive API v3 automatically when that happens.';
