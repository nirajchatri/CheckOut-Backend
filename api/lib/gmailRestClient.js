/**
 * Gmail API v1 REST helpers when hosted gmailmcp.googleapis.com blocks or for direct send.
 */

import { normalizeOAuthAccessToken } from './mcpHttpClient.js';

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1';

/** @param {number} status @param {string} msg */
function formatGmailApiError(status, msg) {
  const text = String(msg ?? '').trim();
  if (/has not been used in project|is disabled|accessNotConfigured|SERVICE_DISABLED/i.test(text)) {
    const projectMatch = text.match(/project[=\s](\d+)/i);
    const project = projectMatch ? projectMatch[1] : '';
    const enableUrl = project
      ? `https://console.developers.google.com/apis/api/gmail.googleapis.com/overview?project=${project}`
      : 'https://console.cloud.google.com/apis/library/gmail.googleapis.com';
    return (
      `${text} Enable Gmail API (and Gmail MCP API if listed) in Google Cloud Console: ${enableUrl} ` +
      'Wait a few minutes after enabling, then Connect and Run again.'
    );
  }
  if (
    status === 401 ||
    status === 403 ||
    /insufficient|forbidden|invalid credentials|unauthorized/i.test(text)
  ) {
    if (/insufficient|scope|send|readonly|permission/i.test(text)) {
      return (
        `${text} — Sending email requires gmail.send or gmail.compose scope (not gmail.readonly alone). ` +
        'Re-authorize in OAuth Playground with https://www.googleapis.com/auth/gmail.send'
      );
    }
  }
  return text || `Gmail API failed (HTTP ${status}).`;
}

/** @param {string} token @param {string} path @param {RequestInit} [init] */
async function gmailFetch(token, path, init = {}) {
  const t = normalizeOAuthAccessToken(token);
  const url = path.startsWith('http') ? path : `${GMAIL_API}${path}`;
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
    const msg = j?.error?.message || `Gmail API failed (HTTP ${r.status}).`;
    throw new Error(formatGmailApiError(r.status, msg));
  }
  return j;
}

/** Verify Gmail API is enabled and the token can call it (used by Connect + workflow preflight). */
export async function probeGmailApiAccess(token) {
  try {
    const t = normalizeOAuthAccessToken(token);
    if (!t) {
      return { ok: false, detail: 'OAuth access token is missing.' };
    }
    const profile = await gmailFetch(t, '/users/me/profile');
    const email = String(profile?.emailAddress ?? '').trim();
    return {
      ok: true,
      detail: email ? `Gmail API access OK (${email}).` : 'Gmail API access OK.',
      email,
    };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function toBase64Url(str) {
  return Buffer.from(String(str), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * @param {string} token
 * @param {{
 *   to: string,
 *   subject: string,
 *   body: string,
 *   htmlBody?: string,
 *   from?: string,
 *   inlineAttachments?: Array<{ cid: string, filename: string, mimeType: string, contentBase64: string }>
 * }} opts
 */
export async function sendEmailViaGmailApi(token, { to, subject, body, htmlBody, from, inlineAttachments }) {
  const toAddr = String(to ?? '').trim();
  if (!toAddr) throw new Error('Recipient email (to) is required.');
  const subj = String(subject ?? '').trim() || 'Welcome to XeroCode.ai, Your AI Platform for Agents, Apps & Automations';
  const textBody = String(body ?? '').trim();
  const html = String(htmlBody ?? '').trim();
  if (!textBody && !html) throw new Error('Email body is required.');

  let fromAddr = String(from ?? '').trim();
  if (!fromAddr) {
    try {
      const profile = await gmailFetch(token, '/users/me/profile');
      fromAddr = String(profile?.emailAddress ?? '').trim();
    } catch {
      /* optional */
    }
  }

  const plainPart = textBody || html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const inline = Array.isArray(inlineAttachments)
    ? inlineAttachments.filter((a) => a?.cid && a?.contentBase64)
    : [];

  let mimeBody;
  let topContentType;

  if (html && inline.length) {
    const altBoundary = `alt_${Date.now().toString(36)}`;
    const relBoundary = `rel_${Date.now().toString(36)}`;
    const relatedParts = [
      `--${relBoundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      html,
      ...inline.flatMap((asset) => [
        `--${relBoundary}`,
        `Content-Type: ${asset.mimeType || 'image/png'}; name="${asset.filename || 'logo.png'}"`,
        'Content-Transfer-Encoding: base64',
        `Content-ID: <${asset.cid}>`,
        `Content-Disposition: inline; filename="${asset.filename || 'logo.png'}"`,
        '',
        asset.contentBase64,
      ]),
      `--${relBoundary}--`,
    ];
    mimeBody = [
      `--${altBoundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      plainPart,
      `--${altBoundary}`,
      `Content-Type: multipart/related; boundary="${relBoundary}"`,
      '',
      ...relatedParts,
      `--${altBoundary}--`,
    ].join('\r\n');
    topContentType = `multipart/alternative; boundary="${altBoundary}"`;
  } else if (html) {
    const boundary = `xerocode_${Date.now().toString(36)}`;
    mimeBody = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      plainPart,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      html,
      `--${boundary}--`,
    ].join('\r\n');
    topContentType = `multipart/alternative; boundary="${boundary}"`;
  } else {
    mimeBody = plainPart;
    topContentType = 'text/plain; charset=utf-8';
  }

  const lines = [
    fromAddr ? `From: ${fromAddr}` : null,
    `To: ${toAddr}`,
    `Subject: ${subj}`,
    'MIME-Version: 1.0',
    `Content-Type: ${topContentType}`,
    '',
    mimeBody,
  ].filter((l) => l != null);

  const raw = toBase64Url(lines.join('\r\n'));
  const j = await gmailFetch(token, '/users/me/messages/send', {
    method: 'POST',
    body: JSON.stringify({ raw }),
  });
  return j;
}

/** @param {string} token @param {string} toolName @param {Record<string, unknown>} args */
export async function executeGmailToolViaRestFallback(token, toolName, args) {
  const tn = String(toolName ?? '').toLowerCase();
  const a = args && typeof args === 'object' ? args : {};
  if (!/send|compose|draft|mail/.test(tn)) return null;

  const to =
    String(a.to ?? a.recipient ?? a.email ?? a.destination ?? '').trim() ||
    (Array.isArray(a.to) ? String(a.to[0] ?? '').trim() : '');
  const subject = String(a.subject ?? a.title ?? '').trim();
  const body = String(a.body ?? a.message ?? a.text ?? a.content ?? '').trim();
  const htmlBody = String(a.html ?? a.htmlBody ?? '').trim();

  if (!to) throw new Error('Gmail send requires to/recipient/email in tool arguments.');
  if (!body && !htmlBody) throw new Error('Gmail send requires body/message/text or html in tool arguments.');

  const sent = await sendEmailViaGmailApi(token, { to, subject, body, htmlBody: htmlBody || undefined });
  return JSON.stringify(
    {
      viaGmailApi: true,
      note: 'Sent via Gmail API v1.',
      messageId: sent.id,
      threadId: sent.threadId,
      to,
      subject: subject || 'Introduction to XeroCode.ai',
    },
    null,
    2
  );
}
