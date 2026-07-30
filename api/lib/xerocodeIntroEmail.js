/**
 * Branded XeroCode.ai introduction email (HTML + plain text).
 * Content references Help Center / platform overview copy.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_URL = 'https://apps.xerocode.ai';
export const XEROCODE_EMAIL_LOGO_CID = 'xerocode-logo-light@xerocode.ai';
export const XEROCODE_INTRO_EMAIL_SUBJECT =
  'Welcome to XeroCode.ai, Your AI Platform for Agents, Apps & Automations';

/** @param {string} value */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** @returns {string | null} */
function resolveLogoPath() {
  const candidates = [
    path.resolve(__dirname, '../../../XeroCode-Frontend/public/xerocode-logo-light.png'),
    path.resolve(__dirname, '../../../website/public/xerocode-logo-light.png'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** @returns {{ cid: string, filename: string, mimeType: string, contentBase64: string } | null} */
export function loadXeroCodeEmailLogoInline() {
  const logoPath = resolveLogoPath();
  if (!logoPath) return null;
  return {
    cid: XEROCODE_EMAIL_LOGO_CID,
    filename: 'xerocode-logo-light.png',
    mimeType: 'image/png',
    contentBase64: fs.readFileSync(logoPath).toString('base64'),
  };
}

const PLATFORM_FEATURES = [
  {
    title: 'Agents',
    description:
      'Visual workflows with LLM, API, MCP, and data nodes — design on the canvas, test with Run, and publish a public chat link.',
  },
  {
    title: 'Applications',
    description:
      'Turn connected data into agentic experiences — dashboards, forms, chat, and workflows — without writing code.',
  },
  {
    title: 'Dashboards',
    description:
      'Design Studio combines AI chat with a visual canvas for KPIs, charts, filters, and embeddable live dashboards.',
  },
  {
    title: 'APIs & Automations',
    description:
      'Expose REST endpoints from your data, orchestrate scheduled jobs, and connect Google Drive, Gmail, Sheets, and more via MCP.',
  },
];

/**
 * @param {{ recipientName?: string, recipientEmail: string }} opts
 * @returns {{
 *   subject: string,
 *   bodyText: string,
 *   bodyHtml: string,
 *   to: string,
 *   inlineAttachments: Array<{ cid: string, filename: string, mimeType: string, contentBase64: string }>
 * }}
 */
export function buildXeroCodeIntroEmail(opts) {
  const email = String(opts.recipientEmail ?? '').trim().toLowerCase();
  const name = String(opts.recipientName ?? '').trim();
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const subject = XEROCODE_INTRO_EMAIL_SUBJECT;
  const logoInline = loadXeroCodeEmailLogoInline();
  const logoSrc = logoInline ? `cid:${logoInline.cid}` : `${STUDIO_URL}/xerocode-logo-light.png`;

  const introParagraphs = [
    'Thank you for connecting with us. We are excited to introduce you to XeroCode.ai — an agentic development platform that helps teams build data-backed applications, workflows, dashboards, and APIs from one unified workspace.',
    'With XeroCode.ai you can connect databases and files (MySQL, SQL Server, PostgreSQL, MongoDB, Excel), design agents and automations on visual canvases, build applications and dashboards with AI assistance, and expose REST APIs — all without heavy coding.',
    'Most teams begin with Data Sources, then choose Applications, Agents, Dashboards, or Automations depending on the outcome they need. Data Sources feed Applications, Dashboards, and API Builder, while Agents and Automations orchestrate LLM, API, and MCP nodes to automate work end to end.',
    'Whether you want to publish a customer-facing agent, ship an internal dashboard, or automate repetitive tasks with Google Drive, Gmail, and Sheets, XeroCode.ai gives you the tools to move from idea to production faster.',
    'If you have any questions, simply reply to this email — our team is here to help you get started.',
  ];

  const featureLines = PLATFORM_FEATURES.map((f) => `- ${f.title}: ${f.description}`);

  const bodyText = [
    greeting,
    '',
    ...introParagraphs.map((p) => `${p}\n`),
    'What you can build with XeroCode.ai:',
    ...featureLines,
    '',
    `Open XeroCode Studio: ${STUDIO_URL}`,
    '',
    'Best regards,',
    'The XeroCode.ai Team',
  ].join('\n');

  const featureRows = PLATFORM_FEATURES.map(
    (f) => `
      <tr>
        <td style="padding:12px 0;border-bottom:1px solid rgba(29,29,27,0.08);">
          <div style="font-weight:700;color:#1d1d1b;font-size:15px;line-height:1.35;">${escapeHtml(f.title)}</div>
          <div style="color:#666663;font-size:14px;margin-top:6px;line-height:1.55;">${escapeHtml(f.description)}</div>
        </td>
      </tr>`
  ).join('');

  const bodyParagraphsHtml = introParagraphs
    .map(
      (p) =>
        `<p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#1d1d1b;">${escapeHtml(p)}</p>`
    )
    .join('\n');

  const bodyHtml = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f2ef;font-family:'Segoe UI',Helvetica Neue,Arial,sans-serif;">
  <div style="background:#ffffff;border-bottom:1px solid #e0e0dc;padding:14px 24px;">
    <img src="${logoSrc}" alt="XeroCode.ai" width="160" height="38" style="display:block;height:38px;width:auto;max-width:160px;border:0;" />
  </div>
  <div style="max-width:640px;margin:0 auto;padding:24px 20px 32px;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:20px;">
      <tr>
        <td style="vertical-align:middle;">
          <div style="font-size:13px;font-weight:700;color:#1d1d1b;">XeroCode Platform Update</div>
          <div style="font-size:12px;color:#666663;margin-top:4px;line-height:1.4;">
            One introduction to the agent platform for applications, agents, dashboards, and APIs
          </div>
        </td>
      </tr>
    </table>

    <div style="background:#1d1d1b;color:#f9f8f6;border-radius:10px;padding:28px 24px;text-align:center;margin-bottom:24px;">
      <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:rgba(249,248,246,0.72);margin-bottom:10px;">
        Welcome
      </div>
      <h1 style="margin:0 0 12px;font-size:24px;line-height:1.3;font-weight:700;color:#ffffff;">
        Welcome to XeroCode.ai
      </h1>
      <p style="margin:0;font-size:15px;line-height:1.55;color:rgba(249,248,246,0.88);">
        The agent platform for building data-backed applications, workflows, dashboards, and APIs without heavy coding.
      </p>
    </div>

    <p style="margin:0 0 20px;font-size:15px;line-height:1.55;color:#1d1d1b;font-weight:600;">
      ${escapeHtml(greeting)}
    </p>

    <div style="background:#f3f2ef;border-radius:10px;padding:18px 20px;text-align:center;margin-bottom:28px;border:1px solid rgba(29,29,27,0.08);">
      <p style="margin:0 0 14px;font-size:14px;line-height:1.5;color:#666663;">
        Get started with your first agent, dashboard, or automation today.
      </p>
      <a href="${STUDIO_URL}" style="display:inline-block;background:#0a66c2;color:#ffffff;padding:12px 22px;border-radius:24px;text-decoration:none;font-weight:700;font-size:14px;">
        Open XeroCode Studio
      </a>
    </div>

    ${bodyParagraphsHtml}

    <div style="margin:28px 0 8px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#d97757;">
      What you can build
    </div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:28px;">
      ${featureRows}
    </table>

    <p style="margin:0 0 4px;font-size:15px;line-height:1.55;color:#1d1d1b;">
      Best regards,<br />
      <strong>The XeroCode.ai Team</strong>
    </p>
    <p style="margin:20px 0 0;font-size:12px;line-height:1.5;color:#666663;">
      <a href="${STUDIO_URL}" style="color:#0a66c2;text-decoration:none;">${STUDIO_URL}</a>
    </p>
  </div>
</body>
</html>`;

  return {
    subject,
    bodyText,
    bodyHtml,
    to: email,
    inlineAttachments: logoInline ? [logoInline] : [],
  };
}
