import nodemailer from 'nodemailer';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEBSITE_LOGO_CID = 'xerocode-logo@xerocode.ai';
const WEBSITE_LOGO_PATH = path.resolve(__dirname, '../../../website/public/xerocode-logo-dark.png');

function getWebsiteEmailLogoAttachment() {
  return {
    filename: 'xerocode-logo-dark.png',
    path: WEBSITE_LOGO_PATH,
    cid: WEBSITE_LOGO_CID,
  };
}

export const getSmtpConfig = (env = process.env) => {
  const host = String(env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = Number(env.SMTP_PORT || 465) || 465;
  const secure = String(env.SMTP_SECURE || '').trim() === 'true' || port === 465;
  const user = String(env.SMTP_USER || 'xerocode.ai@gmail.com').trim();
  // Gmail app passwords are often pasted with spaces — strip them for SMTP auth.
  const pass = String(env.SMTP_PASS || env.GMAIL_APP_PASSWORD || '')
    .trim()
    .replace(/\s+/g, '');
  const from = String(env.SMTP_FROM || user).trim();
  return { host, port, secure, user, pass, from, isConfigured: Boolean(pass) };
};

export const formatSmtpSendError = (error) => {
  const raw = error instanceof Error ? error.message : String(error);
  if (/application-specific password required/i.test(raw) || /534-5\.7\.9/i.test(raw)) {
    return 'Gmail rejected the SMTP login. Set SMTP_PASS to a Google app password for SMTP_USER, not your normal Gmail password.';
  }
  if (/invalid login|authentication failed|username and password not accepted/i.test(raw)) {
    return 'SMTP login failed. Verify SMTP_USER and SMTP_PASS. For Gmail, use an app password.';
  }
  return raw || 'Unable to send email.';
};

export const getStudioLoginUrl = (env = process.env) => {
  const url = String(env.STUDIO_APP_URL || env.APP_PUBLIC_URL || 'https://apps.xerocode.ai').trim();
  return url.replace(/\/$/, '');
};

export async function sendMail({ to, subject, text, html, attachments, smtp = getSmtpConfig() }) {
  if (!smtp.isConfigured) {
    throw new Error('SMTP password is missing. Set SMTP_PASS (or GMAIL_APP_PASSWORD).');
  }
  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
  });
  try {
    await transporter.sendMail({
      from: smtp.from,
      to,
      subject,
      text,
      html,
      attachments,
    });
  } catch (error) {
    throw new Error(formatSmtpSendError(error));
  }
}

export async function sendWelcomeUserEmail({
  toEmail,
  fullName,
  email,
  password,
  invitedByName,
  smtp = getSmtpConfig(),
}) {
  const loginUrl = getStudioLoginUrl();
  const displayName = String(fullName || email).trim() || 'there';
  const inviter = String(invitedByName || 'Your workspace admin').trim();
  const subject = 'Welcome to XeroCode.ai — your workspace account is ready';

  const text = [
    `Hi ${displayName},`,
    '',
    `${inviter} created an account for you on XeroCode.ai.`,
    '',
    'XeroCode.ai is a no-code platform to build and run:',
    '• Agentic applications from your data',
    '• AI agents and workflows',
    '• Interactive dashboards',
    '• Automations across your stack',
    '',
    'Your login details:',
    `Login URL: ${loginUrl}`,
    `Email: ${email}`,
    `Password: ${password}`,
    '',
    'Sign in with the email and password above. We recommend changing your password after your first login.',
    '',
    'If you did not expect this email, contact your workspace administrator.',
    '',
    '— The XeroCode.ai team',
  ].join('\n');

  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;line-height:1.55;color:#0f172a;max-width:560px;">
      <p>Hi ${escapeHtml(displayName)},</p>
      <p><strong>${escapeHtml(inviter)}</strong> created an account for you on <strong>XeroCode.ai</strong>.</p>
      <p>XeroCode.ai is a no-code platform to build and run agentic applications, AI agents, interactive dashboards, and automations — without writing code.</p>
      <div style="margin:20px 0;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc;">
        <p style="margin:0 0 10px;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;">Login details</p>
        <p style="margin:0 0 8px;"><strong>Login URL:</strong> <a href="${escapeHtml(loginUrl)}">${escapeHtml(loginUrl)}</a></p>
        <p style="margin:0 0 8px;"><strong>Email:</strong> ${escapeHtml(email)}</p>
        <p style="margin:0;"><strong>Password:</strong> ${escapeHtml(password)}</p>
      </div>
      <p style="margin:0 0 16px;">
        <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:600;">Sign in to XeroCode.ai</a>
      </p>
      <p style="font-size:13px;color:#64748b;">We recommend changing your password after your first login. If you did not expect this email, contact your workspace administrator.</p>
      <p style="font-size:13px;color:#64748b;">— The XeroCode.ai team</p>
    </div>
  `;

  await sendMail({ to: toEmail, subject, text, html, smtp });
}

export async function sendOtpEmail({ toEmail, otpCode, smtp = getSmtpConfig() }) {
  const code = String(otpCode ?? '').trim();
  await sendMail({
    to: toEmail,
    subject: 'Your OTP for password reset',
    text: `Your OTP is ${code}. It is valid for 10 minutes.`,
    html: `<p>Your OTP is <strong>${escapeHtml(code)}</strong>.</p><p>It is valid for 10 minutes.</p>`,
    smtp,
  });
}

export async function sendSignupMobileVerificationOtp({
  toEmail,
  mobile,
  otpCode,
  smtp = getSmtpConfig(),
}) {
  const code = String(otpCode ?? '').trim();
  const phone = String(mobile ?? '').trim();
  const subject = 'Verify your mobile number for XeroCode.ai signup';
  const text = [
    'Use this verification code to confirm your mobile number and complete signup on XeroCode.ai:',
    '',
    `Verification code: ${code}`,
    `Mobile number: ${phone}`,
    '',
    'This code is valid for 10 minutes.',
    '',
    'If you did not request this, you can ignore this email.',
  ].join('\n');
  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;line-height:1.55;color:#0f172a;max-width:560px;">
      <p>Enter this verification code to confirm your mobile number and complete signup on <strong>XeroCode.ai</strong>.</p>
      <p style="margin:20px 0;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc;text-align:center;">
        <span style="display:block;font-size:13px;color:#64748b;margin-bottom:8px;">Verification code</span>
        <strong style="font-size:28px;letter-spacing:0.2em;">${escapeHtml(code)}</strong>
      </p>
      <p><strong>Mobile number:</strong> ${escapeHtml(phone)}</p>
      <p style="font-size:13px;color:#64748b;">This code is valid for 10 minutes.</p>
    </div>
  `;
  await sendMail({ to: toEmail, subject, text, html, smtp });
}

export async function sendSignupWelcomeEmail({
  toEmail,
  fullName,
  email,
  password,
  smtp = getSmtpConfig(),
}) {
  const loginUrl = getStudioLoginUrl();
  const displayName = String(fullName || email).trim() || 'there';
  const subject = 'Welcome to XeroCode.ai — your account is ready';

  const text = [
    `Hi ${displayName},`,
    '',
    'Thanks for signing up on XeroCode.ai.',
    '',
    'Your login details:',
    `Login URL: ${loginUrl}`,
    `Email: ${email}`,
    `Password: ${password}`,
    '',
    'Sign in with the email and password above. We recommend changing your password after your first login.',
    '',
    'If you did not create this account, contact support.',
    '',
    '— The XeroCode.ai team',
  ].join('\n');

  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;line-height:1.55;color:#0f172a;max-width:560px;">
      <p>Hi ${escapeHtml(displayName)},</p>
      <p>Thanks for signing up on <strong>XeroCode.ai</strong>.</p>
      <div style="margin:20px 0;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc;">
        <p style="margin:0 0 10px;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;">Login details</p>
        <p style="margin:0 0 8px;"><strong>Login URL:</strong> <a href="${escapeHtml(loginUrl)}">${escapeHtml(loginUrl)}</a></p>
        <p style="margin:0 0 8px;"><strong>Email:</strong> ${escapeHtml(email)}</p>
        <p style="margin:0;"><strong>Password:</strong> ${escapeHtml(password)}</p>
      </div>
      <p style="margin:0 0 16px;">
        <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:600;">Sign in to XeroCode.ai</a>
      </p>
      <p style="font-size:13px;color:#64748b;">We recommend changing your password after your first login.</p>
      <p style="font-size:13px;color:#64748b;">— The XeroCode.ai team</p>
    </div>
  `;

  await sendMail({ to: toEmail, subject, text, html, smtp });
}

export async function sendPasswordChangedEmail({ toEmail, fullName, smtp = getSmtpConfig() }) {
  const loginUrl = getStudioLoginUrl();
  const displayName = String(fullName || toEmail).trim() || 'there';
  const subject = 'Your XeroCode.ai password was changed';

  const text = [
    `Hi ${displayName},`,
    '',
    'This confirms that the password for your XeroCode.ai account was changed successfully.',
    '',
    `Registered email: ${toEmail}`,
    `Login URL: ${loginUrl}`,
    '',
    'If you did not make this change, reset your password immediately or contact your workspace administrator.',
    '',
    '— The XeroCode.ai team',
  ].join('\n');

  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;line-height:1.55;color:#0f172a;max-width:560px;">
      <p>Hi ${escapeHtml(displayName)},</p>
      <p>The password for your <strong>XeroCode.ai</strong> account was changed successfully.</p>
      <p style="margin:12px 0;"><strong>Registered email:</strong> ${escapeHtml(toEmail)}</p>
      <p style="margin:0 0 16px;">
        <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:600;">Sign in to XeroCode.ai</a>
      </p>
      <p style="font-size:13px;color:#64748b;">If you did not make this change, reset your password immediately or contact your workspace administrator.</p>
      <p style="font-size:13px;color:#64748b;">— The XeroCode.ai team</p>
    </div>
  `;

  await sendMail({ to: toEmail, subject, text, html, smtp });
}

export async function sendUserNotificationEmail({
  toEmail,
  fullName,
  title,
  body,
  smtp = getSmtpConfig(),
}) {
  if (!smtp.isConfigured) {
    return { sent: false, error: 'SMTP not configured.' };
  }
  const loginUrl = getStudioLoginUrl();
  const displayName = String(fullName || toEmail).trim() || 'there';
  const subject = String(title || 'XeroCode.ai notification').trim();
  const messageBody = String(body || '').trim();

  const text = [
    `Hi ${displayName},`,
    '',
    subject,
    '',
    messageBody,
    '',
    `Sign in to view all notifications: ${loginUrl}`,
    '',
    '— The XeroCode.ai team',
  ].join('\n');

  const html = `
    <div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;line-height:1.55;color:#0f172a;max-width:560px;">
      <p>Hi ${escapeHtml(displayName)},</p>
      <div style="margin:20px 0;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc;">
        <p style="margin:0 0 10px;font-size:15px;font-weight:600;color:#0f172a;">${escapeHtml(subject)}</p>
        <p style="margin:0;color:#334155;white-space:pre-wrap;">${escapeHtml(messageBody)}</p>
      </div>
      <p style="margin:0 0 16px;">
        <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:600;">Open XeroCode.ai</a>
      </p>
      <p style="font-size:13px;color:#64748b;">You can also view this and other updates from the notification bell in the studio header.</p>
      <p style="font-size:13px;color:#64748b;">— The XeroCode.ai team</p>
    </div>
  `;

  try {
    await sendMail({ to: toEmail, subject, text, html, smtp });
    return { sent: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to send notification email.';
    return { sent: false, error: message };
  }
}

const PLAN_LABELS = {
  builder: 'Builder',
  professional: 'Professional',
  enterprise: 'Enterprise',
};

function planLabel(planId) {
  return PLAN_LABELS[planId] || String(planId || 'Plan');
}

export async function sendPricingUpgradeRequestEmails({
  requestId,
  userEmail,
  userName,
  planId,
  billingPeriod,
  userCount,
  currency,
  amountUsd,
  amountDisplay,
  notifyEmail,
  smtp = getSmtpConfig(),
}) {
  const displayName = String(userName || userEmail).trim() || 'there';
  const periodLabel = billingPeriod === 'annual' ? 'Annual' : 'Monthly';
  const plan = planLabel(planId);
  let emailNote = '';

  const userSubject = `XeroCode.ai — ${plan} plan upgrade request #${requestId}`;
  const userText = [
    `Hi ${displayName},`,
    '',
    `We received your request to upgrade to the ${plan} plan.`,
    '',
    `Request #${requestId}`,
    `Plan: ${plan}`,
    `Billing: ${periodLabel}`,
    `Users: ${userCount}`,
    `Estimated total: ${currency} ${amountDisplay} (USD $${amountUsd})`,
    '',
    'Our billing team will contact you shortly with payment instructions.',
    '',
    '— The XeroCode.ai team',
  ].join('\n');

  const userHtml = `
    <div style="font-family:system-ui,sans-serif;line-height:1.55;max-width:560px;">
      <p>Hi ${escapeHtml(displayName)},</p>
      <p>We received your request to upgrade to the <strong>${escapeHtml(plan)}</strong> plan.</p>
      <ul>
        <li><strong>Request #</strong>${requestId}</li>
        <li><strong>Billing:</strong> ${escapeHtml(periodLabel)}</li>
        <li><strong>Users:</strong> ${userCount}</li>
        <li><strong>Estimated total:</strong> ${escapeHtml(currency)} ${escapeHtml(amountDisplay)} (USD $${escapeHtml(amountUsd)})</li>
      </ul>
      <p>Our billing team will contact you shortly with payment instructions.</p>
      <p>— The XeroCode.ai team</p>
    </div>
  `;

  if (smtp.isConfigured) {
    try {
      await sendMail({ to: userEmail, subject: userSubject, text: userText, html: userHtml, smtp });
      if (notifyEmail) {
        await sendMail({
          to: notifyEmail,
          subject: `[Upgrade request #${requestId}] ${plan} — ${userEmail}`,
          text: userText,
          html: userHtml,
          smtp,
        });
      }
    } catch (e) {
      emailNote = e instanceof Error ? e.message : 'Confirmation email could not be sent.';
    }
  } else {
    emailNote = 'SMTP not configured; request saved without email.';
  }
  return emailNote;
}

export async function sendEnterpriseLeadEmails({
  leadId,
  userEmail,
  userName,
  billingPeriod,
  userCount,
  currency,
  message,
  teamEmail,
  adminEmail,
  smtp = getSmtpConfig(),
}) {
  const displayName = String(userName || userEmail).trim() || 'there';
  const periodLabel = billingPeriod === 'annual' ? 'Annual' : 'Monthly';
  let emailNote = '';

  const userSubject = `XeroCode.ai — Enterprise inquiry received (#${leadId})`;
  const userText = [
    `Hi ${displayName},`,
    '',
    'Thank you for your Enterprise plan inquiry. Our team has received your message and will respond shortly.',
    '',
    `Reference #${leadId}`,
    `Preferred billing: ${periodLabel}`,
    `Users: ${userCount}`,
    `Currency preference: ${currency}`,
    '',
    'Your message:',
    message,
    '',
    `We copied ${teamEmail} on this inquiry.`,
    '',
    '— The XeroCode.ai team',
  ].join('\n');

  const userHtml = `
    <div style="font-family:system-ui,sans-serif;line-height:1.55;max-width:560px;">
      <p>Hi ${escapeHtml(displayName)},</p>
      <p>Thank you for your <strong>Enterprise</strong> plan inquiry. Our team will respond shortly.</p>
      <p><strong>Reference #${leadId}</strong></p>
      <p><strong>Billing:</strong> ${escapeHtml(periodLabel)} · <strong>Users:</strong> ${userCount} · <strong>Currency:</strong> ${escapeHtml(currency)}</p>
      <p style="white-space:pre-wrap;background:#f8fafc;padding:12px;border-radius:8px;">${escapeHtml(message)}</p>
      <p>— The XeroCode.ai team</p>
    </div>
  `;

  const teamSubject = `[Enterprise lead #${leadId}] ${userEmail}`;
  const teamText = [
    `Enterprise lead #${leadId}`,
    `From: ${displayName} <${userEmail}>`,
    `Billing: ${periodLabel}`,
    `Users: ${userCount}`,
    `Currency: ${currency}`,
    '',
    message,
  ].join('\n');

  const teamHtml = `
    <div style="font-family:system-ui,sans-serif;line-height:1.55;max-width:640px;">
      <h2>Enterprise lead #${leadId}</h2>
      <p><strong>From:</strong> ${escapeHtml(displayName)} &lt;${escapeHtml(userEmail)}&gt;</p>
      <p><strong>Billing:</strong> ${escapeHtml(periodLabel)} · <strong>Users:</strong> ${userCount} · <strong>Currency:</strong> ${escapeHtml(currency)}</p>
      <p style="white-space:pre-wrap;background:#f8fafc;padding:12px;border-radius:8px;">${escapeHtml(message)}</p>
    </div>
  `;

  if (smtp.isConfigured) {
    try {
      await sendMail({ to: userEmail, subject: userSubject, text: userText, html: userHtml, smtp });
      const recipients = [teamEmail, adminEmail].filter(Boolean).join(',');
      await sendMail({ to: recipients, subject: teamSubject, text: teamText, html: teamHtml, smtp });
    } catch (e) {
      emailNote = e instanceof Error ? e.message : 'Email could not be sent.';
    }
  } else {
    emailNote = 'SMTP not configured; lead saved without email.';
  }
  return emailNote;
}

const WEBSITE_FEATURES = [
  {
    title: 'Automation Studio',
    description: 'Orchestrate webhooks, APIs, LLMs, MCP tools, and guardrails on a live workflow canvas.',
  },
  {
    title: 'API Builder',
    description: 'Generate REST blueprints from your database, publish slugs, and test with Bearer JWT.',
  },
  {
    title: 'Agent Builder',
    description: 'Standalone and managerial agents with chat, tools, and publishable public links.',
  },
  {
    title: 'Design Studio',
    description: 'Ship dashboards and UI when you do not want to write everything by hand.',
  },
  {
    title: 'Connectors & MCP',
    description: 'Plug into repos, tickets, cloud, and messaging so work moves end to end.',
  },
];

function websiteEmailShell({ title, bodyHtml }) {
  const featureRows = WEBSITE_FEATURES.map(
    (f) => `
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid rgba(29,29,27,0.08);">
          <div style="font-weight:700;color:#1d1d1b;font-size:15px;">${escapeHtml(f.title)}</div>
          <div style="color:#666663;font-size:13px;margin-top:4px;line-height:1.45;">${escapeHtml(f.description)}</div>
        </td>
      </tr>`
  ).join('');

  return `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f9f8f6;">
  <div style="font-family:'Open Sauce Sans',Segoe UI,Helvetica Neue,Arial,sans-serif;background:#f9f8f6;color:#1d1d1b;padding:32px 16px;">
    <div style="max-width:580px;margin:0 auto;background:#ffffff;border:1px solid rgba(29,29,27,0.12);border-radius:14px;overflow:hidden;">
      <div style="padding:22px 28px;background:#1d1d1b;color:#f9f8f6;">
        <img src="cid:${WEBSITE_LOGO_CID}" alt="xerocode.ai" width="180" height="42" style="display:block;height:42px;width:auto;max-width:180px;border:0;outline:none;text-decoration:none;" />
        <div style="margin-top:10px;font-size:13px;color:rgba(249,248,246,0.78);">The AI platform to automate, integrate, and ship faster.</div>
      </div>
      <div style="padding:28px;">
        <h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;font-weight:700;">${escapeHtml(title)}</h1>
        ${bodyHtml}
        <div style="margin:28px 0 8px;font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#d97757;">
          What you can build with XeroCode
        </div>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
          ${featureRows}
        </table>
        <div style="margin-top:28px;">
          <a href="https://apps.xerocode.ai" style="display:inline-block;background:#1d1d1b;color:#f9f8f6;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px;">
            Open XeroCode Studio
          </a>
        </div>
        <p style="margin:24px 0 0;color:#666663;font-size:13px;line-height:1.5;">— The XeroCode.ai team</p>
      </div>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Send branded website contact / demo request emails to the sales inbox and the customer.
 * @returns {Promise<string>} emailNote (empty when both sends succeed)
 */
export async function sendWebsiteContactEmails({
  name,
  email,
  mobile,
  address,
  message,
  intent = 'contact',
  salesEmail = 'niraj@xerocode.ai',
  smtp = getSmtpConfig(),
}) {
  const displayName = String(name || '').trim() || 'there';
  const userEmail = String(email || '').trim().toLowerCase();
  const intentLabel = intent === 'demo' ? 'Book a Demo' : 'Contact Sales';
  let emailNote = '';

  const detailRows = [
    ['Name', displayName],
    ['Email', userEmail],
    ['Mobile', String(mobile || '').trim() || '—'],
    ['Address', String(address || '').trim() || '—'],
  ]
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 0;width:110px;color:#666663;font-size:13px;vertical-align:top;">${escapeHtml(label)}</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#1d1d1b;">${escapeHtml(value)}</td></tr>`
    )
    .join('');

  const messageBlock = `
    <div style="margin:16px 0 0;padding:14px 16px;background:#f0eeeb;border-radius:10px;border:1px solid rgba(29,29,27,0.08);">
      <div style="font-size:12px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;color:#666663;margin-bottom:8px;">Message</div>
      <div style="white-space:pre-wrap;font-size:14px;line-height:1.55;color:#1d1d1b;">${escapeHtml(message)}</div>
    </div>`;

  const customerSubject = `XeroCode.ai — We received your ${intentLabel} request`;
  const customerText = [
    `Hi ${displayName},`,
    '',
    `Thanks for your ${intentLabel} request. Our team will follow up shortly.`,
    '',
    'XeroCode.ai is the AI platform to automate, integrate, and ship faster.',
    '',
    'Features:',
    ...WEBSITE_FEATURES.map((f) => `- ${f.title}: ${f.description}`),
    '',
    'Open Studio: https://apps.xerocode.ai',
    '',
    '— The XeroCode.ai team',
  ].join('\n');

  const customerHtml = websiteEmailShell({
    title: `Thanks, ${displayName}`,
    bodyHtml: `
      <p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#1d1d1b;">
        We received your <strong>${escapeHtml(intentLabel)}</strong> request and will get back to you soon.
      </p>
      <p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#1d1d1b;">
        XeroCode helps teams automate workflows, build APIs and agents, and ship faster — with code when you need it, and UI when you don't.
      </p>
      ${messageBlock}`,
  });

  const salesSubject = `[Website ${intentLabel}] ${displayName} <${userEmail}>`;
  const salesText = [
    `New website ${intentLabel} request`,
    '',
    `Name: ${displayName}`,
    `Email: ${userEmail}`,
    `Mobile: ${String(mobile || '').trim() || '—'}`,
    `Address: ${String(address || '').trim() || '—'}`,
    '',
    'Message:',
    String(message || ''),
  ].join('\n');

  const salesHtml = websiteEmailShell({
    title: `New ${intentLabel} request`,
    bodyHtml: `
      <p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#1d1d1b;">
        A visitor submitted the website form. Reply to the customer at <a href="mailto:${escapeHtml(userEmail)}" style="color:#d97757;">${escapeHtml(userEmail)}</a>.
      </p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:8px;">
        ${detailRows}
      </table>
      ${messageBlock}`,
  });

  if (!smtp.isConfigured) {
    return 'SMTP not configured; contact request was not emailed.';
  }

  const logoAttachment = getWebsiteEmailLogoAttachment();

  try {
    await sendMail({
      to: userEmail,
      subject: customerSubject,
      text: customerText,
      html: customerHtml,
      attachments: [logoAttachment],
      smtp,
    });
    await sendMail({
      to: salesEmail,
      subject: salesSubject,
      text: salesText,
      html: salesHtml,
      attachments: [logoAttachment],
      smtp,
    });
  } catch (e) {
    emailNote = e instanceof Error ? e.message : 'Email could not be sent.';
  }
  return emailNote;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
