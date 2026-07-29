/**
 * Google Sheets API v4 REST — append rows when hosted sheets MCP is blocked.
 */

import { normalizeOAuthAccessToken } from './mcpHttpClient.js';

const SHEETS_API = 'https://sheets.googleapis.com/v4';

/** @param {string} token @param {string} path @param {RequestInit} [init] */
async function sheetsFetch(token, path, init = {}) {
  const t = normalizeOAuthAccessToken(token);
  const url = path.startsWith('http') ? path : `${SHEETS_API}${path}`;
  const r = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${t}`,
      Accept: 'application/json',
      ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j?.error?.message || `Sheets API failed (HTTP ${r.status}).`;
    if (/403|401|permission|insufficient/i.test(String(r.status)) || /permission|insufficient/i.test(msg)) {
      throw new Error(
        `${msg} — Ensure spreadsheets scope is on your OAuth token and the spreadsheet was created with the same token.`
      );
    }
    throw new Error(msg);
  }
  return j;
}

/** @param {string} token @param {string} spreadsheetId */
export async function getFirstSheetTitle(token, spreadsheetId) {
  const id = String(spreadsheetId ?? '').trim();
  const meta = await sheetsFetch(
    token,
    `/spreadsheets/${encodeURIComponent(id)}?fields=sheets(properties(title))`
  );
  return String(meta?.sheets?.[0]?.properties?.title ?? 'Sheet1').trim() || 'Sheet1';
}

/** @param {string} title @param {number} columnCount */
function columnEndLetter(columnCount) {
  const n = Math.max(1, Math.min(columnCount, 26));
  return String.fromCharCode(64 + n);
}

/**
 * Append one row to the first sheet of a spreadsheet.
 * @param {string} token
 * @param {string} spreadsheetId
 * @param {readonly string[]} rowValues
 * @param {string} [range]
 */
export async function appendRowToSpreadsheet(token, spreadsheetId, rowValues, range) {
  const id = String(spreadsheetId ?? '').trim();
  if (!id) throw new Error('spreadsheetId is required.');
  const values = rowValues.map((v) => String(v ?? ''));
  const sheetTitle = range ? '' : await getFirstSheetTitle(token, id);
  const endCol = columnEndLetter(values.length);
  const tries = range
    ? [range]
    : [
        `${sheetTitle}!A1:${endCol}1`,
        `${sheetTitle}!A:${endCol}`,
        `${sheetTitle}`,
        'Sheet1!A1:C1',
        'Sheet1!A:C',
      ];

  let lastErr = null;
  for (const useRange of tries) {
    try {
      const params = new URLSearchParams({
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
      });
      return await sheetsFetch(
        token,
        `/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(useRange)}:append?${params.toString()}`,
        {
          method: 'POST',
          body: JSON.stringify({ values: [values] }),
        }
      );
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (!/unable to parse|invalid value|not found/i.test(msg)) throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'Sheets append failed.'));
}

/** @param {string} token @param {string} toolName @param {Record<string, unknown>} args */
export async function executeGoogleSheetsToolViaRestFallback(token, toolName, args) {
  const tn = String(toolName ?? '').toLowerCase();
  const a = args && typeof args === 'object' ? args : {};
  if (!/append|insert|add|update|write|row|values/.test(tn)) return null;

  const spreadsheetId = String(
    a.spreadsheetId ?? a.spreadsheet_id ?? a.sheetId ?? a.sheet_id ?? a.fileId ?? a.file_id ?? ''
  ).trim();
  if (!spreadsheetId) {
    throw new Error('Sheets append requires spreadsheetId / fileId in tool arguments.');
  }

  /** @type {string[]} */
  let row = [];
  if (Array.isArray(a.values)) {
    row = a.values.flat().map((v) => String(v ?? ''));
  } else if (Array.isArray(a.row)) {
    row = a.row.map((v) => String(v ?? ''));
  } else {
    const date = String(a.date ?? a.sent_date ?? a.sentDate ?? new Date().toISOString()).trim();
    const content = String(a.content ?? a.body ?? a.email_content ?? a.emailContent ?? a.text ?? '').trim();
    row = [date, content].filter(Boolean);
  }
  if (!row.length) throw new Error('Sheets append requires values/row or date+content in arguments.');

  const range = String(a.range ?? a.sheet_range ?? '').trim();
  const result = await appendRowToSpreadsheet(token, spreadsheetId, row, range || undefined);
  return JSON.stringify(
    {
      viaSheetsApi: true,
      note: 'Appended row via Sheets API v4.',
      spreadsheetId,
      updatedRange: result.updates?.updatedRange,
      updatedRows: result.updates?.updatedRows,
      values: row,
    },
    null,
    2
  );
}
