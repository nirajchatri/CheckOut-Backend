import crypto from 'crypto';
import sql from 'mssql';
import { getSmtpConfig, sendMail } from './lib/smtpMail.js';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import { ensureSqlServerAuthTables } from './controlDb/sqlserverAuth.js';
import { isPlatformSuperAdminEmail } from './lib/platformSuperAdmin.js';

const CMS_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const hashPassword = (password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.createHash('sha256').update(`${salt}:${String(password)}`, 'utf8').digest('hex');
  return `${salt}:${digest}`;
};

const verifyPassword = (password, storedHash) => {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, expected] = parts;
  const digest = crypto.createHash('sha256').update(`${salt}:${String(password)}`, 'utf8').digest('hex');
  return digest === expected;
};

const generateNumericOtp = () => String(Math.floor(100000 + Math.random() * 900000));

const cmsSessionSecret = () =>
  String(process.env.WEBSITE_CMS_SESSION_SECRET || process.env.SESSION_SECRET || 'checkout-cms-dev-secret').trim();

const parseAllowlist = () =>
  String(process.env.WEBSITE_CMS_ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

export const ensureWebsiteCmsAuthTables = async (pool) => {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.website_cms_admin', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.website_cms_admin (
        email NVARCHAR(255) NOT NULL PRIMARY KEY,
        full_name NVARCHAR(255) NOT NULL DEFAULT '',
        password_hash NVARCHAR(255) NULL,
        updated_at BIGINT NOT NULL
      );
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.website_cms_otp', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.website_cms_otp (
        id INT IDENTITY(1,1) PRIMARY KEY,
        email NVARCHAR(255) NOT NULL,
        otp_code NVARCHAR(10) NOT NULL,
        expires_at DATETIME2 NOT NULL,
        used BIT NOT NULL DEFAULT 0,
        created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME()
      );
      CREATE INDEX idx_website_cms_otp_email ON dbo.website_cms_otp(email);
    END
  `);
};

async function isEmailAllowedForCms(pool, email) {
  const allowlist = parseAllowlist();
  if (allowlist.length > 0) {
    return allowlist.includes(email);
  }
  const cmsRs = await pool.request().input('email', sql.NVarChar, email).query(`
    SELECT TOP 1 email FROM dbo.website_cms_admin WHERE email = @email
  `);
  if (cmsRs.recordset?.length) return true;
  const userRs = await pool.request().input('email', sql.NVarChar, email).query(`
    SELECT TOP 1 email FROM dbo.user_profile WHERE email = @email
  `);
  return Boolean(userRs.recordset?.length);
}

async function getCmsAdminRow(pool, email) {
  const rs = await pool.request().input('email', sql.NVarChar, email).query(`
    SELECT TOP 1 email, full_name, password_hash, updated_at
    FROM dbo.website_cms_admin
    WHERE email = @email
  `);
  return rs.recordset?.[0] || null;
}

async function insertCmsOtp(pool, email, otpCode) {
  await pool
    .request()
    .input('email', sql.NVarChar, email)
    .input('otp', sql.NVarChar, otpCode)
    .query(`
      INSERT INTO dbo.website_cms_otp (email, otp_code, expires_at, used, created_at)
      VALUES (@email, @otp, DATEADD(MINUTE, 10, SYSDATETIME()), 0, SYSDATETIME())
    `);
}

async function sendCmsOtpEmail(toEmail, otpCode, smtp) {
  const code = String(otpCode ?? '').trim();
  const subject = 'Your CheckOut website CMS verification code';
  const text = `Your CMS verification code is ${code}. It is valid for 10 minutes.`;
  const html = `<p>Your CMS verification code is <strong>${code}</strong>.</p><p>It is valid for 10 minutes.</p>`;
  await sendMail({ to: toEmail, subject, text, html, smtp });
}

export function createCmsSessionToken(email, fullName) {
  const exp = Date.now() + CMS_SESSION_TTL_MS;
  const payload = `${email}|${fullName}|${exp}`;
  const sig = crypto.createHmac('sha256', cmsSessionSecret()).update(payload).digest('hex');
  return Buffer.from(`${payload}|${sig}`).toString('base64url');
}

export function verifyCmsSessionToken(token) {
  try {
    const decoded = Buffer.from(String(token || ''), 'base64url').toString('utf8');
    const parts = decoded.split('|');
    if (parts.length !== 4) return null;
    const [email, fullName, expRaw, sig] = parts;
    const exp = Number(expRaw);
    if (!email || !Number.isFinite(exp) || Date.now() > exp) return null;
    const payload = `${email}|${fullName}|${exp}`;
    const expected = crypto.createHmac('sha256', cmsSessionSecret()).update(payload).digest('hex');
    if (sig !== expected) return null;
    return { email: email.toLowerCase(), fullName: fullName || email };
  } catch {
    return null;
  }
}

export function verifyCmsSessionFromRequest(req) {
  const header = req.headers['x-cms-session'] || req.headers['x-cms-token'];
  return verifyCmsSessionToken(String(header || '').trim());
}

export function requireCmsAdmin(req, res) {
  const admin = verifyCmsSessionFromRequest(req);
  if (admin) return admin;

  // CheckOut Admin studio session — platform super-admin may manage website CMS.
  const studioEmail = String(req.context?.email || req.headers['x-user-email'] || '')
    .trim()
    .toLowerCase();
  if (studioEmail && isPlatformSuperAdminEmail(studioEmail)) {
    return {
      email: studioEmail,
      fullName: String(req.context?.fullName || studioEmail.split('@')[0]),
      viaStudio: true,
    };
  }

  res.status(401).json({ ok: false, message: 'CMS admin sign-in required.' });
  return null;
}

/** POST /api/website/cms/auth/status */
export const getCmsAuthStatus = async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!email) return res.status(400).json({ ok: false, message: 'Email is required.' });

  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureSqlServerAuthTables(pool);
    await ensureWebsiteCmsAuthTables(pool);

    const allowed = await isEmailAllowedForCms(pool, email);
    if (!allowed) {
      return res.status(403).json({ ok: false, message: 'This email is not authorized for website CMS admin.' });
    }

    const admin = await getCmsAdminRow(pool, email);
    const profile = await pool.request().input('email', sql.NVarChar, email).query(`
      SELECT TOP 1 full_name FROM dbo.user_profile WHERE email = @email
    `);
    const fullName = String(admin?.full_name || profile.recordset?.[0]?.full_name || '').trim();

    return res.json({
      ok: true,
      hasPassword: Boolean(admin?.password_hash),
      fullName,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to check CMS auth status.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** POST /api/website/cms/auth/request-otp */
export const requestCmsAuthOtp = async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!email) return res.status(400).json({ ok: false, message: 'Email is required.' });

  const isProduction = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const smtp = getSmtpConfig();
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureSqlServerAuthTables(pool);
    await ensureWebsiteCmsAuthTables(pool);

    const allowed = await isEmailAllowedForCms(pool, email);
    if (!allowed) {
      return res.status(403).json({ ok: false, message: 'This email is not authorized for website CMS admin.' });
    }

    if (isProduction && !smtp.isConfigured) {
      return res.status(503).json({
        ok: false,
        message: 'CMS OTP email is not configured on the API server. Set SMTP_PASS (or GMAIL_APP_PASSWORD).',
      });
    }

    const otpCode = generateNumericOtp();
    await insertCmsOtp(pool, email, otpCode);

    if (!smtp.isConfigured) {
      return res.json({
        ok: true,
        message: 'OTP generated for development. Email delivery is not configured.',
        otp: otpCode,
      });
    }

    await sendCmsOtpEmail(email, otpCode, smtp);
    return res.json({ ok: true, message: 'OTP sent to your email. It is valid for 10 minutes.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to send OTP.';
    const status = /smtp|mail|email/i.test(message) ? 503 : 500;
    return res.status(status).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** POST /api/website/cms/auth/set-password */
export const setCmsPasswordWithOtp = async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const otp = String(req.body?.otp ?? '').trim();
  const password = String(req.body?.password ?? '');
  const fullName = String(req.body?.fullName ?? '').trim();
  if (!email || !otp || !password) {
    return res.status(400).json({ ok: false, message: 'Email, OTP, and password are required.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ ok: false, message: 'Password must be at least 6 characters.' });
  }

  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureSqlServerAuthTables(pool);
    await ensureWebsiteCmsAuthTables(pool);

    const allowed = await isEmailAllowedForCms(pool, email);
    if (!allowed) {
      return res.status(403).json({ ok: false, message: 'This email is not authorized for website CMS admin.' });
    }

    const otpRows = await pool
      .request()
      .input('email', sql.NVarChar, email)
      .input('otp', sql.NVarChar, otp)
      .query(`
        SELECT TOP 1 id
        FROM dbo.website_cms_otp
        WHERE email = @email AND otp_code = @otp AND used = 0 AND expires_at >= SYSDATETIME()
        ORDER BY id DESC
      `);
    if (!otpRows.recordset?.length) {
      return res.status(400).json({ ok: false, message: 'Invalid or expired OTP.' });
    }

    const profile = await pool.request().input('email', sql.NVarChar, email).query(`
      SELECT TOP 1 full_name FROM dbo.user_profile WHERE email = @email
    `);
    const resolvedName = fullName || String(profile.recordset?.[0]?.full_name || '').trim() || email.split('@')[0];
    const passwordHash = hashPassword(password);
    const updatedAt = Date.now();

    await pool
      .request()
      .input('email', sql.NVarChar, email)
      .input('fullName', sql.NVarChar, resolvedName)
      .input('passwordHash', sql.NVarChar, passwordHash)
      .input('updated', sql.BigInt, updatedAt)
      .query(`
        MERGE dbo.website_cms_admin AS tgt
        USING (SELECT @email AS email) AS src ON tgt.email = src.email
        WHEN MATCHED THEN UPDATE SET full_name = @fullName, password_hash = @passwordHash, updated_at = @updated
        WHEN NOT MATCHED THEN INSERT (email, full_name, password_hash, updated_at)
          VALUES (@email, @fullName, @passwordHash, @updated);
      `);

    await pool.request().input('id', sql.Int, Number(otpRows.recordset[0].id)).query(`
      UPDATE dbo.website_cms_otp SET used = 1 WHERE id = @id
    `);

    const sessionToken = createCmsSessionToken(email, resolvedName);
    return res.json({
      ok: true,
      message: 'Password set successfully.',
      sessionToken,
      email,
      fullName: resolvedName,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to set password.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** POST /api/website/cms/auth/login */
export const loginCmsAdmin = async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const password = String(req.body?.password ?? '');
  if (!email || !password) {
    return res.status(400).json({ ok: false, message: 'Email and password are required.' });
  }

  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureSqlServerAuthTables(pool);
    await ensureWebsiteCmsAuthTables(pool);

    const admin = await getCmsAdminRow(pool, email);
    if (!admin?.password_hash || !verifyPassword(password, admin.password_hash)) {
      return res.status(401).json({ ok: false, message: 'Invalid email or password.' });
    }

    const fullName = String(admin.full_name || email.split('@')[0]).trim();
    const sessionToken = createCmsSessionToken(email, fullName);
    return res.json({
      ok: true,
      message: 'Signed in to website CMS.',
      sessionToken,
      email,
      fullName,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to sign in.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
