/**
 * Gmail intro email + log sent mail to user spreadsheet in a Drive folder.
 */

import { sendEmailViaGmailApi } from './gmailRestClient.js';
import {
  ensureDriveFolder,
  searchDriveFilesInFolder,
  createGoogleSpreadsheetViaDriveApi,
} from './googleDriveRestClient.js';
import { appendRowToSpreadsheet } from './googleSheetsRestClient.js';
import { parseDisplayNameForEmail, extractEmailFromRecord, extractNameFromRecord } from './workflowEmails.js';
import { buildXeroCodeIntroEmail } from './xerocodeIntroEmail.js';

const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

/** @param {string} token @param {string} email @param {string} folderId */
async function ensureUserSpreadsheetInFolder(token, email, folderId) {
  const existing = await searchDriveFilesInFolder(token, email, folderId);
  const sheet = existing.find((f) => f.mimeType === SHEET_MIME);
  if (sheet?.id) return sheet;
  return createGoogleSpreadsheetViaDriveApi(token, email, folderId);
}

/**
 * @param {{ gmailToken: string, driveSheetsToken?: string, folderName: string, emails: readonly string[], userMessage: string, dataFeedRecords?: readonly unknown[], scopeWarnings?: readonly { server: string, tool: string, ok: boolean, preview: string }[] }} opts
 */
export async function runGmailIntroSheetLogBatch(opts) {
  const gmailToken = String(opts.gmailToken ?? '').trim();
  const driveSheetsToken = String(opts.driveSheetsToken ?? opts.gmailToken ?? '').trim();
  const folderName = String(opts.folderName ?? '').trim() || undefined;
  const userMessage = String(opts.userMessage ?? '');
  const dataFeedRecords = Array.isArray(opts.dataFeedRecords) ? opts.dataFeedRecords : [];

  if (!gmailToken) {
    return {
      ok: true,
      reply: 'Gmail token missing — paste ya29.… with gmail.send on the Gmail MCP node.',
      toolTrace: [{ server: 'Gmail MCP', tool: 'token', ok: false, preview: 'Missing gmail token' }],
      directAutomation: 'gmail_sheet_log',
    };
  }

  /** @type {{ email: string, name: string }[]} */
  const targets = [];
  if (dataFeedRecords.length) {
    for (const record of dataFeedRecords) {
      const email = extractEmailFromRecord(record);
      if (!email) continue;
      targets.push({ email, name: extractNameFromRecord(record) });
    }
  }
  if (!targets.length) {
    for (const email of opts.emails ?? []) {
      const e = String(email).trim().toLowerCase();
      if (!e) continue;
      targets.push({
        email: e,
        name: parseDisplayNameForEmail(userMessage, e, dataFeedRecords),
      });
    }
  }

  /** @type {Array<{ server: string, tool: string, ok: boolean, preview: string }>} */
  const toolTrace = [...(opts.scopeWarnings ?? [])];
  /** @type {string[]} */
  const summaryLines = [];

  if (!targets.length) {
    return {
      ok: true,
      reply: 'No email records in Data List feed. Map an email field from API → Data List, then Run again.',
      toolTrace,
      directAutomation: 'gmail_sheet_log',
    };
  }

  /** @type {string | undefined} */
  let folderId;
  if (folderName) {
    try {
      const folder = await ensureDriveFolder(driveSheetsToken, folderName);
      folderId = String(folder.id ?? '');
      toolTrace.push({
        server: 'Google Drive API',
        tool: 'ensure folder',
        ok: true,
        preview: `Folder "${folderName}" (${folderId})`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: true,
        reply: `Could not open folder "${folderName}": ${msg}`,
        toolTrace,
        directAutomation: 'gmail_sheet_log',
      };
    }
  }

  let sent = 0;
  let logged = 0;
  let failed = 0;

  for (const { email, name: displayName } of targets) {
    const mail = buildXeroCodeIntroEmail({ recipientName: displayName, recipientEmail: email });
    const sentAt = new Date().toISOString();
    let mailSent = false;

    try {
      const gmailResult = await sendEmailViaGmailApi(gmailToken, {
        to: mail.to,
        subject: mail.subject,
        body: mail.bodyText,
        htmlBody: mail.bodyHtml,
        inlineAttachments: mail.inlineAttachments,
      });
      mailSent = true;
      sent++;
      toolTrace.push({
        server: 'Gmail API',
        tool: 'messages.send',
        ok: true,
        preview: `Sent intro to ${email} (id: ${gmailResult.id})`,
      });
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      toolTrace.push({
        server: 'Gmail API',
        tool: 'messages.send',
        ok: false,
        preview: `${email}: ${msg}`,
      });
      summaryLines.push(`✗ ${email}: Gmail send failed — ${msg}`);
    }

    if (!folderId) {
      if (mailSent) {
        summaryLines.push(`✓ ${email}: formatted intro email sent.`);
      }
      continue;
    }

    try {
      const sheet = await ensureUserSpreadsheetInFolder(driveSheetsToken, email, folderId);
      if (!sheet?.id) {
        throw new Error(`Could not find or create spreadsheet "${email}" in folder "${folderName}".`);
      }

      toolTrace.push({
        server: 'Google Drive API',
        tool: 'ensure spreadsheet',
        ok: true,
        preview: `Using spreadsheet ${sheet.name} (${sheet.id}) in "${folderName}"`,
      });

      // Row: Email | Sent date | Email content (per agent instructions)
      await appendRowToSpreadsheet(driveSheetsToken, String(sheet.id), [
        email,
        sentAt,
        mail.bodyText,
      ]);
      logged++;
      toolTrace.push({
        server: 'Google Sheets API',
        tool: 'values.append',
        ok: true,
        preview: `Logged ${email} + content to ${sheet.name} (${sheet.id})`,
      });
      if (mailSent) {
        summaryLines.push(`✓ ${email}: intro sent and logged to spreadsheet in "${folderName}".`);
      } else {
        summaryLines.push(`✓ ${email}: logged to spreadsheet (email send failed — row still written).`);
      }
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      toolTrace.push({
        server: 'Google Sheets API',
        tool: 'values.append',
        ok: false,
        preview: `${email}: ${msg}`,
      });
      summaryLines.push(`✗ ${email}: sheet log failed — ${msg}`);
    }
  }

  return {
    ok: true,
    reply: [
      folderName
        ? `Gmail intro workflow: ${sent} sent, ${logged} logged to sheets, ${failed} failed (folder: "${folderName}", ${targets.length} record(s)).`
        : `Gmail intro workflow: ${sent} sent, ${failed} failed (${targets.length} record(s), no Drive folder — sheet logging skipped).`,
      '',
      ...summaryLines,
    ].join('\n'),
    toolTrace,
    directAutomation: 'gmail_sheet_log',
    viaRestApi: true,
  };
}
