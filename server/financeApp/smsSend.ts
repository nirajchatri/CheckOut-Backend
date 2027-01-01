type SmsKind = 'otp' | 'welcome' | 'invite' | 'alert';

function env(name: string): string {
  return String(process.env[name] || '').trim();
}

export function smsConfigured(): boolean {
  const provider = (env('SMS_PROVIDER') || 'msg91').toLowerCase();
  if (provider === 'twilio') {
    return Boolean(env('TWILIO_ACCOUNT_SID') && env('TWILIO_AUTH_TOKEN') && env('TWILIO_FROM'));
  }
  return Boolean(env('MSG91_AUTH_KEY'));
}

function indiaMobile(mobile: string): string {
  const digits = String(mobile || '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  return digits;
}

async function sendMsg91(mobile: string, message: string, kind: SmsKind): Promise<void> {
  const authkey = env('MSG91_AUTH_KEY');
  const sender = env('MSG91_SENDER_ID') || 'CHKOUT';
  const templateId =
    kind === 'otp'
      ? env('MSG91_OTP_TEMPLATE_ID')
      : kind === 'welcome'
        ? env('MSG91_WELCOME_TEMPLATE_ID')
        : env('MSG91_ALERT_TEMPLATE_ID');
  const mobiles = indiaMobile(mobile);

  if (templateId) {
    const response = await fetch('https://control.msg91.com/api/v5/flow/', {
      method: 'POST',
      headers: {
        authkey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        template_id: templateId,
        recipients: [{ mobiles, var: message, otp: message }],
      }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(text || `MSG91 flow failed (${response.status})`);
    }
    return;
  }

  const url = new URL('https://api.msg91.com/api/sendhttp.php');
  url.searchParams.set('authkey', authkey);
  url.searchParams.set('mobiles', mobiles);
  url.searchParams.set('message', message);
  url.searchParams.set('sender', sender);
  url.searchParams.set('route', '4');
  url.searchParams.set('country', '91');
  const response = await fetch(url);
  const text = await response.text().catch(() => '');
  if (!response.ok || /error/i.test(text)) {
    throw new Error(text || `MSG91 send failed (${response.status})`);
  }
}

async function sendTwilio(mobile: string, message: string): Promise<void> {
  const sid = env('TWILIO_ACCOUNT_SID');
  const token = env('TWILIO_AUTH_TOKEN');
  const from = env('TWILIO_FROM');
  const to = `+${indiaMobile(mobile)}`;
  const body = new URLSearchParams({ To: to, From: from, Body: message });
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(text || `Twilio send failed (${response.status})`);
  }
}

export async function sendSms(mobile: string, message: string, kind: SmsKind = 'alert'): Promise<{ sent: boolean; skipped?: boolean; error?: string }> {
  if (!smsConfigured()) return { sent: false, skipped: true };
  try {
    const provider = (env('SMS_PROVIDER') || 'msg91').toLowerCase();
    if (provider === 'twilio') await sendTwilio(mobile, message);
    else await sendMsg91(mobile, message, kind);
    return { sent: true };
  } catch (error) {
    const text = error instanceof Error ? error.message : 'Unable to send SMS.';
    console.error('[sms]', text);
    return { sent: false, error: text };
  }
}
