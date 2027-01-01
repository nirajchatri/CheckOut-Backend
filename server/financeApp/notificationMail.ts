import { getSmtpConfig, sendMail } from '../../api/lib/smtpMail.js';

function appOrigin(): string {
  return String(process.env.APP_PUBLIC_ORIGIN || 'https://app.checkout.pe').replace(/\/$/, '');
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function smtpReady(): boolean {
  return getSmtpConfig().isConfigured;
}

export async function sendFinanceEmail(opts: {
  to: string;
  subject: string;
  text: string;
  html?: string;
}): Promise<{ sent: boolean; skipped?: boolean; error?: string }> {
  if (!smtpReady()) return { sent: false, skipped: true };
  try {
    await sendMail({
      to: opts.to,
      subject: opts.subject,
      text: opts.text,
      html:
        opts.html ||
        `<div style="font-family:Arial,sans-serif;line-height:1.5;color:#0f172a">
          <p>${escapeHtml(opts.text).replace(/\n/g, '<br/>')}</p>
          <p><a href="${appOrigin()}">Open CheckOut.pe</a></p>
        </div>`,
    });
    return { sent: true };
  } catch (error) {
    const text = error instanceof Error ? error.message : 'Unable to send email.';
    console.error('[finance-mail]', text);
    return { sent: false, error: text };
  }
}

export async function sendFinanceWelcomeEmail(opts: {
  to: string;
  fullName: string;
}): Promise<{ sent: boolean; skipped?: boolean; error?: string }> {
  const name = String(opts.fullName || 'there').trim() || 'there';
  const loginUrl = appOrigin();
  const text = [
    `Welcome to CheckOut.pe, ${name}.`,
    '',
    'Your account is ready. Sign in to track accounts, cards, loans, payments, and ask Nia for help.',
    loginUrl,
    '',
    'If you did not create this account, ignore this email.',
  ].join('\n');
  return sendFinanceEmail({
    to: opts.to,
    subject: 'Welcome to CheckOut.pe',
    text,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.5;color:#0f172a">
      <h2>Welcome to CheckOut.pe</h2>
      <p>Hi ${escapeHtml(name)},</p>
      <p>Your account is ready. Sign in to track accounts, cards, loans, payments, and ask Nia for help.</p>
      <p><a href="${loginUrl}">Open CheckOut.pe</a></p>
    </div>`,
  });
}
