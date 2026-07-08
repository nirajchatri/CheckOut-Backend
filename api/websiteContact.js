import sql from 'mssql';
import { PLATFORM_SUPER_ADMIN_EMAIL } from './lib/platformSuperAdmin.js';
import { sendWebsiteContactEmails } from './lib/smtpMail.js';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Public marketing contact / demo form.
 * POST /api/website/contact
 * Body: { name, email, mobile, address, message, intent? }
 */
export async function submitWebsiteContact(req, res) {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const mobile = String(body.mobile || '').trim();
    const address = String(body.address || '').trim();
    const message = String(body.message || '').trim();
    const intentRaw = String(body.intent || 'contact').trim().toLowerCase();
    const intent = intentRaw === 'demo' ? 'demo' : 'contact';

    if (!name) {
      return res.status(400).json({ ok: false, message: 'Name is required.' });
    }
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ ok: false, message: 'A valid email is required.' });
    }
    if (!mobile) {
      return res.status(400).json({ ok: false, message: 'Mobile is required.' });
    }
    if (!address) {
      return res.status(400).json({ ok: false, message: 'Address is required.' });
    }
    if (!message || message.length < 5) {
      return res.status(400).json({ ok: false, message: 'Please include a short message.' });
    }

    // Persist lead in control SQL Server (xc_lead table).
    let pool;
    try {
      pool = await connectToControlSqlServer();
      await ensureXcLeadTable(pool);
      const now = Date.now();
      const insert = await pool
        .request()
        .input('name', sql.NVarChar, name)
        .input('email', sql.NVarChar, email)
        .input('mobile', sql.NVarChar, mobile)
        .input('address', sql.NVarChar, address)
        .input('intent', sql.NVarChar, intent)
        .input('message', sql.NVarChar(sql.MAX), message)
        .input('createdAt', sql.BigInt, now)
        .query(`
          INSERT INTO dbo.xc_lead (name, email, mobile, address, intent, message, created_at)
          OUTPUT INSERTED.id
          VALUES (@name, @email, @mobile, @address, @intent, @message, @createdAt)
        `);
      const leadId = Number(insert.recordset?.[0]?.id) || 0;

      const salesEmail =
        String(process.env.WEBSITE_CONTACT_TO || PLATFORM_SUPER_ADMIN_EMAIL).trim() || PLATFORM_SUPER_ADMIN_EMAIL;
      const emailNote = await sendWebsiteContactEmails({
        name,
        email,
        mobile,
        address,
        message: `Lead #${leadId}\n\n${message}`,
        intent,
        salesEmail,
      });

      if (emailNote) {
        return res.status(502).json({
          ok: false,
          message: emailNote,
          emailNote,
        });
      }

      return res.json({
        ok: true,
        message: 'Request sent. Check your email for confirmation.',
        leadId,
      });
    } finally {
      await closeControlSqlServer(pool);
    }

  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to send request.',
    });
  }
}

async function ensureXcLeadTable(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.xc_lead', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.xc_lead (
        id INT IDENTITY(1,1) PRIMARY KEY,
        name NVARCHAR(255) NOT NULL,
        email NVARCHAR(255) NOT NULL,
        mobile NVARCHAR(64) NOT NULL,
        address NVARCHAR(512) NOT NULL,
        intent NVARCHAR(32) NOT NULL,
        message NVARCHAR(MAX) NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX idx_xc_lead_created ON dbo.xc_lead (created_at DESC);
    END
  `);
}
