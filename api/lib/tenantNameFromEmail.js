/** Personal / public email providers — each user gets their own workspace (tenant name = full email). */
const GENERIC_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'ymail.com',
  'yahoo.co.in',
  'yahoo.co.uk',
  'yahoo.in',
  'yahoo.ca',
  'yahoo.com.au',
  'outlook.com',
  'hotmail.com',
  'hotmail.co.uk',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'protonmail.com',
  'proton.me',
  'pm.me',
  'mail.com',
  'email.com',
  'gmx.com',
  'gmx.net',
  'gmx.de',
  'zoho.com',
  'rediffmail.com',
  'inbox.com',
  'fastmail.com',
  'tutanota.com',
  'hey.com',
  'qq.com',
  '163.com',
  '126.com',
  'sina.com',
  'rocketmail.com',
  'att.net',
  'comcast.net',
  'verizon.net',
]);

export function isGenericEmailDomain(domainRaw) {
  const domain = String(domainRaw || '').trim().toLowerCase();
  if (!domain) return false;
  return GENERIC_EMAIL_DOMAINS.has(domain);
}

/**
 * Corporate domains → tenant name is the domain (shared workspace per org).
 * Generic providers → tenant name is the full email (one workspace per user).
 */
export function resolveTenantNameFromEmail(emailRaw) {
  const email = String(emailRaw || '').trim().toLowerCase();
  if (!email) return 'default';
  const at = email.indexOf('@');
  if (at < 0) return email;
  const domain = email.slice(at + 1).trim();
  if (!domain) return email;
  if (isGenericEmailDomain(domain)) return email;
  return domain;
}
