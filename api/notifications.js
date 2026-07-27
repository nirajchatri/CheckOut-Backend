import crypto from 'node:crypto';
import sql from 'mssql';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import { PLATFORM_SUPER_ADMIN_EMAIL } from './lib/platformSuperAdmin.js';
import { getSmtpConfig, sendUserNotificationEmail } from './lib/smtpMail.js';

let notificationsTableReady = false;

export async function ensureUserNotificationsTable(pool) {
  if (notificationsTableReady) return;
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.user_notifications', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.user_notifications (
        id NVARCHAR(64) NOT NULL PRIMARY KEY,
        tenant_id INT NOT NULL,
        user_id INT NOT NULL,
        title NVARCHAR(512) NOT NULL,
        body NVARCHAR(MAX) NOT NULL,
        kind NVARCHAR(64) NOT NULL,
        from_role NVARCHAR(32) NULL,
        is_read BIT NOT NULL CONSTRAINT DF_user_notifications_is_read DEFAULT 0,
        metadata_json NVARCHAR(MAX) NULL,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX idx_user_notifications_inbox
        ON dbo.user_notifications (tenant_id, user_id, created_at DESC);
      CREATE INDEX idx_user_notifications_unread
        ON dbo.user_notifications (tenant_id, user_id, is_read, created_at DESC);
    END
  `);
  notificationsTableReady = true;
}

export function newNotificationId() {
  return `ntf-${crypto.randomBytes(12).toString('hex')}`;
}

const rowToNotification = (row) => ({
  id: String(row.id),
  tenantId: Number(row.tenant_id),
  userId: Number(row.user_id),
  title: String(row.title || ''),
  body: String(row.body || ''),
  kind: String(row.kind || ''),
  fromRole: row.from_role != null ? String(row.from_role) : null,
  isRead: Boolean(row.is_read),
  metadata: row.metadata_json ? safeParseJson(row.metadata_json) : null,
  createdAt: Number(row.created_at || Date.now()),
});

function safeParseJson(raw) {
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

function requireUserContext(ctx, res) {
  const tenantId = ctx?.tenantId ?? null;
  const userId = ctx?.userId ?? null;
  if (tenantId == null || userId == null) {
    res.status(400).json({ ok: false, message: 'Sign in to view notifications.' });
    return null;
  }
  return { tenantId: Number(tenantId), userId: Number(userId) };
}

export async function findUserProfileByAccount(pool, { tenantId, userId }) {
  const result = await pool
    .request()
    .input('tenantId', sql.Int, Number(tenantId))
    .input('userId', sql.Int, Number(userId))
    .query(`
      SELECT TOP 1 email, full_name
      FROM dbo.user_profile
      WHERE tenant_id = @tenantId AND id = @userId
    `);
  const row = result.recordset?.[0];
  if (!row) return null;
  const email = String(row.email || '')
    .trim()
    .toLowerCase();
  if (!email) return null;
  return {
    email,
    fullName: row.full_name != null ? String(row.full_name).trim() : '',
  };
}

async function trySendNotificationEmail(pool, { tenantId, userId, title, body }) {
  try {
    const profile = await findUserProfileByAccount(pool, { tenantId, userId });
    if (!profile?.email) return;
    const smtp = getSmtpConfig();
    const result = await sendUserNotificationEmail({
      toEmail: profile.email,
      fullName: profile.fullName,
      title,
      body,
      smtp,
    });
    if (!result.sent && result.error && smtp.isConfigured) {
      console.error('notification email failed:', profile.email, result.error);
    }
  } catch (error) {
    console.error('notification email error:', error);
  }
}

export async function insertUserNotification(
  pool,
  { tenantId, userId, title, body, kind, fromRole = 'system', metadata = null, sendEmail = true }
) {
  await ensureUserNotificationsTable(pool);
  const id = newNotificationId();
  const now = Date.now();
  await pool
    .request()
    .input('id', sql.NVarChar, id)
    .input('tenantId', sql.Int, Number(tenantId))
    .input('userId', sql.Int, Number(userId))
    .input('title', sql.NVarChar, String(title || '').slice(0, 512))
    .input('body', sql.NVarChar(sql.MAX), String(body || ''))
    .input('kind', sql.NVarChar, String(kind || 'general').slice(0, 64))
    .input('fromRole', sql.NVarChar, fromRole ? String(fromRole).slice(0, 32) : null)
    .input('metadataJson', sql.NVarChar(sql.MAX), metadata ? JSON.stringify(metadata) : null)
    .input('createdAt', sql.BigInt, now)
    .query(`
      INSERT INTO dbo.user_notifications (
        id, tenant_id, user_id, title, body, kind, from_role, is_read, metadata_json, created_at
      ) VALUES (
        @id, @tenantId, @userId, @title, @body, @kind, @fromRole, 0, @metadataJson, @createdAt
      )
    `);
  if (sendEmail) {
    await trySendNotificationEmail(pool, { tenantId, userId, title, body });
  }
  return { id, createdAt: now };
}

export async function findUserAccountsByEmail(pool, email) {
  const normalized = String(email || '')
    .trim()
    .toLowerCase();
  if (!normalized) return [];
  const result = await pool.request().input('email', sql.NVarChar, normalized).query(`
    SELECT id, tenant_id
    FROM dbo.user_profile
    WHERE LOWER(LTRIM(RTRIM(email))) = @email
  `);
  return (result.recordset || []).map((row) => ({
    userId: Number(row.id),
    tenantId: Number(row.tenant_id),
  }));
}

export async function notifyPlatformSuperAdmins(pool, { title, body, kind, metadata = null }) {
  const accounts = await findUserAccountsByEmail(pool, PLATFORM_SUPER_ADMIN_EMAIL);
  for (const account of accounts) {
    await insertUserNotification(pool, {
      tenantId: account.tenantId,
      userId: account.userId,
      title,
      body,
      kind,
      fromRole: 'user',
      metadata,
    });
  }
}

/** GET /api/notifications/recent?limit=5 */
export const listRecentNotifications = async (req, res) => {
  let pool;
  try {
    const ctx = req.context || {};
    const user = requireUserContext(ctx, res);
    if (!user) return;
    const limit = Math.min(Math.max(Number(req.query?.limit) || 5, 1), 20);
    pool = await connectToControlSqlServer();
    await ensureUserNotificationsTable(pool);
    const result = await pool
      .request()
      .input('tenantId', sql.Int, user.tenantId)
      .input('userId', sql.Int, user.userId)
      .input('limit', sql.Int, limit)
      .query(`
        SELECT TOP (@limit)
          id, tenant_id, user_id, title, body, kind, from_role, is_read, metadata_json, created_at
        FROM dbo.user_notifications
        WHERE tenant_id = @tenantId AND user_id = @userId
        ORDER BY created_at DESC
      `);
    const notifications = (result.recordset || []).map(rowToNotification);
    return res.json({ ok: true, notifications });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load notifications.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** GET /api/notifications/unread-count */
export const getUnreadNotificationCount = async (req, res) => {
  let pool;
  try {
    const ctx = req.context || {};
    const user = requireUserContext(ctx, res);
    if (!user) return;
    pool = await connectToControlSqlServer();
    await ensureUserNotificationsTable(pool);
    const result = await pool
      .request()
      .input('tenantId', sql.Int, user.tenantId)
      .input('userId', sql.Int, user.userId)
      .query(`
        SELECT COUNT(1) AS cnt
        FROM dbo.user_notifications
        WHERE tenant_id = @tenantId AND user_id = @userId AND is_read = 0
      `);
    const count = Number(result.recordset?.[0]?.cnt || 0);
    return res.json({ ok: true, count });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load notification count.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** GET /api/notifications?offset=0&limit=50 */
export const listAllNotifications = async (req, res) => {
  let pool;
  try {
    const ctx = req.context || {};
    const user = requireUserContext(ctx, res);
    if (!user) return;
    const offset = Math.max(Number(req.query?.offset) || 0, 0);
    const limit = Math.min(Math.max(Number(req.query?.limit) || 50, 1), 100);
    pool = await connectToControlSqlServer();
    await ensureUserNotificationsTable(pool);
    const result = await pool
      .request()
      .input('tenantId', sql.Int, user.tenantId)
      .input('userId', sql.Int, user.userId)
      .input('offset', sql.Int, offset)
      .input('limit', sql.Int, limit)
      .query(`
        SELECT
          id, tenant_id, user_id, title, body, kind, from_role, is_read, metadata_json, created_at
        FROM dbo.user_notifications
        WHERE tenant_id = @tenantId AND user_id = @userId
        ORDER BY created_at DESC
        OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
      `);
    const countResult = await pool
      .request()
      .input('tenantId', sql.Int, user.tenantId)
      .input('userId', sql.Int, user.userId)
      .query(`
        SELECT COUNT(1) AS cnt
        FROM dbo.user_notifications
        WHERE tenant_id = @tenantId AND user_id = @userId
      `);
    const notifications = (result.recordset || []).map(rowToNotification);
    const total = Number(countResult.recordset?.[0]?.cnt || 0);
    return res.json({ ok: true, notifications, total, offset, limit });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load notifications.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** POST /api/notifications/:id/read */
export const markNotificationRead = async (req, res) => {
  let pool;
  try {
    const ctx = req.context || {};
    const user = requireUserContext(ctx, res);
    if (!user) return;
    const id = String(req.params?.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, message: 'Notification id is required.' });
    pool = await connectToControlSqlServer();
    await ensureUserNotificationsTable(pool);
    await pool
      .request()
      .input('id', sql.NVarChar, id)
      .input('tenantId', sql.Int, user.tenantId)
      .input('userId', sql.Int, user.userId)
      .query(`
        UPDATE dbo.user_notifications
        SET is_read = 1
        WHERE id = @id AND tenant_id = @tenantId AND user_id = @userId
      `);
    return res.json({ ok: true, id });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to mark notification as read.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** POST /api/notifications/read-all */
export const markAllNotificationsRead = async (req, res) => {
  let pool;
  try {
    const ctx = req.context || {};
    const user = requireUserContext(ctx, res);
    if (!user) return;
    pool = await connectToControlSqlServer();
    await ensureUserNotificationsTable(pool);
    await pool
      .request()
      .input('tenantId', sql.Int, user.tenantId)
      .input('userId', sql.Int, user.userId)
      .query(`
        UPDATE dbo.user_notifications
        SET is_read = 1
        WHERE tenant_id = @tenantId AND user_id = @userId AND is_read = 0
      `);
    return res.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to mark notifications as read.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
