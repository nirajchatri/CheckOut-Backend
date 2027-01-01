import type { Express, NextFunction, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

export const NOTIFICATION_TYPES = [
  'watchlist_alerts',
  'unrealized_loss_alerts',
  'payment_reminders',
  'goal_alerts',
  'invitations',
  'app_updates',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export type NotificationPreference = {
  type: NotificationType;
  enabled: boolean;
  inApp: boolean;
  push: boolean;
  email: boolean;
  updatedAt: string | null;
};

const PREF_STATUS = 'preference';
const PREF_PRIORITY = 'normal';

const DEFAULTS: Record<
  NotificationType,
  { enabled: boolean; inApp: boolean; push: boolean; email: boolean; hasChannels: boolean; title: string }
> = {
  watchlist_alerts: {
    enabled: true,
    inApp: true,
    push: true,
    email: true,
    hasChannels: true,
    title: 'Watchlist alerts',
  },
  unrealized_loss_alerts: {
    enabled: false,
    inApp: true,
    push: true,
    email: true,
    hasChannels: true,
    title: 'Unrealized loss alerts',
  },
  payment_reminders: {
    enabled: true,
    inApp: true,
    push: true,
    email: true,
    hasChannels: true,
    title: 'Payment reminders',
  },
  goal_alerts: {
    enabled: true,
    inApp: true,
    push: true,
    email: true,
    hasChannels: true,
    title: 'Goal alerts',
  },
  invitations: {
    enabled: true,
    inApp: true,
    push: true,
    email: true,
    hasChannels: true,
    title: 'Invitations',
  },
  app_updates: {
    enabled: true,
    inApp: true,
    push: false,
    email: false,
    hasChannels: false,
    title: 'App updates',
  },
};

export function notificationHasChannels(type: NotificationType): boolean {
  return DEFAULTS[type].hasChannels;
}

/** Ensure dbo.Notifications exists (inbox + preference rows share this table). */
export async function ensureNotificationsTable(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Notifications', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.Notifications (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_Notifications PRIMARY KEY DEFAULT NEWID(),
        userId INT NOT NULL,
        type NVARCHAR(64) NOT NULL,
        title NVARCHAR(200) NOT NULL,
        message NVARCHAR(MAX) NULL,
        payload NVARCHAR(MAX) NOT NULL CONSTRAINT DF_Notifications_payload DEFAULT N'{}',
        status NVARCHAR(32) NOT NULL CONSTRAINT DF_Notifications_status DEFAULT N'unread',
        priority NVARCHAR(32) NOT NULL CONSTRAINT DF_Notifications_priority DEFAULT N'normal',
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_Notifications_created DEFAULT SYSDATETIME(),
        readAt DATETIME2 NULL,
        expiresAt DATETIME2 NULL,
        eventKey NVARCHAR(200) NULL
      );
      CREATE INDEX IX_Notifications_userId ON dbo.Notifications(userId);
      CREATE INDEX IX_Notifications_user_type_status ON dbo.Notifications(userId, type, status);
    END
  `);
  await pool.request().query(`
    IF COL_LENGTH(N'dbo.Notifications', N'eventKey') IS NULL
      ALTER TABLE dbo.Notifications ADD eventKey NVARCHAR(200) NULL;
  `);
  await pool.request().query(`
    IF NOT EXISTS (
      SELECT 1 FROM sys.indexes
      WHERE name = N'UX_Notifications_user_event' AND object_id = OBJECT_ID(N'dbo.Notifications')
    )
      CREATE UNIQUE INDEX UX_Notifications_user_event
      ON dbo.Notifications(userId, eventKey)
      WHERE eventKey IS NOT NULL;
  `);
}

export async function ensureNotificationDevicesTable(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.NotificationDevices', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.NotificationDevices (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_NotificationDevices PRIMARY KEY DEFAULT NEWID(),
        userId INT NOT NULL,
        platform NVARCHAR(16) NOT NULL,
        token NVARCHAR(512) NULL,
        endpoint NVARCHAR(1000) NULL,
        p256dh NVARCHAR(255) NULL,
        auth NVARCHAR(255) NULL,
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_NotificationDevices_updated DEFAULT SYSDATETIME()
      );
      CREATE INDEX IX_NotificationDevices_userId ON dbo.NotificationDevices(userId);
    END
  `);
}

function bit(value: unknown, fallback = false): boolean {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function parsePayload(raw: unknown, type: NotificationType): Pick<
  NotificationPreference,
  'enabled' | 'inApp' | 'push' | 'email'
> {
  const d = DEFAULTS[type];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: bit((parsed as Record<string, unknown>).enabled, d.enabled),
      inApp: bit((parsed as Record<string, unknown>).inApp, d.inApp),
      push: bit((parsed as Record<string, unknown>).push, d.push),
      email: bit((parsed as Record<string, unknown>).email, d.email),
    };
  } catch {
    return { enabled: d.enabled, inApp: d.inApp, push: d.push, email: d.email };
  }
}

function mergeDefaults(rows: NotificationPreference[]): NotificationPreference[] {
  const byType = new Map(rows.map((r) => [r.type, r]));
  return NOTIFICATION_TYPES.map((type) => {
    const existing = byType.get(type);
    if (existing) return existing;
    const d = DEFAULTS[type];
    return {
      type,
      enabled: d.enabled,
      inApp: d.inApp,
      push: d.push,
      email: d.email,
      updatedAt: null,
    };
  });
}

export async function loadUserPreferences(pool: sql.ConnectionPool, userId: number): Promise<NotificationPreference[]> {
  const result = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('status', sql.NVarChar, PREF_STATUS).query(`
      SELECT type, payload, createdAt, readAt
      FROM dbo.Notifications
      WHERE userId = @userId AND status = @status
    `);

  const mapped: NotificationPreference[] = [];
  for (const row of result.recordset || []) {
    const type = String(row.type || '') as NotificationType;
    if (!NOTIFICATION_TYPES.includes(type)) continue;
    const channels = parsePayload(row.payload, type);
    mapped.push({
      type,
      ...channels,
      updatedAt: row.readAt
        ? new Date(String(row.readAt)).toISOString()
        : row.createdAt
          ? new Date(String(row.createdAt)).toISOString()
          : null,
    });
  }
  return mergeDefaults(mapped);
}

async function upsertPreference(
  pool: sql.ConnectionPool,
  userId: number,
  pref: {
    type: NotificationType;
    enabled: boolean;
    inApp: boolean;
    push: boolean;
    email: boolean;
  }
): Promise<NotificationPreference> {
  const hasChannels = notificationHasChannels(pref.type);
  const inApp = hasChannels ? pref.inApp : true;
  const push = hasChannels ? pref.push : false;
  const email = hasChannels ? pref.email : false;
  const payload = JSON.stringify({ enabled: pref.enabled, inApp, push, email });
  const title = DEFAULTS[pref.type].title;

  const existing = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('type', sql.NVarChar, pref.type)
    .input('status', sql.NVarChar, PREF_STATUS).query(`
      SELECT TOP 1 id
      FROM dbo.Notifications
      WHERE userId = @userId AND type = @type AND status = @status
      ORDER BY createdAt DESC
    `);

  if (existing.recordset?.length) {
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, existing.recordset[0].id)
      .input('title', sql.NVarChar, title)
      .input('payload', sql.NVarChar, payload).query(`
        UPDATE dbo.Notifications
        SET title = @title,
            payload = @payload,
            readAt = SYSDATETIME()
        WHERE id = @id
      `);
  } else {
    await pool
      .request()
      .input('userId', sql.Int, userId)
      .input('type', sql.NVarChar, pref.type)
      .input('title', sql.NVarChar, title)
      .input('message', sql.NVarChar, 'User notification preference')
      .input('payload', sql.NVarChar, payload)
      .input('status', sql.NVarChar, PREF_STATUS)
      .input('priority', sql.NVarChar, PREF_PRIORITY).query(`
        INSERT INTO dbo.Notifications (
          id, userId, type, title, message, payload, status, priority, createdAt, readAt, expiresAt
        )
        VALUES (
          NEWID(), @userId, @type, @title, @message, @payload, @status, @priority, SYSDATETIME(), SYSDATETIME(), NULL
        )
      `);
  }

  const all = await loadUserPreferences(pool, userId);
  return all.find((p) => p.type === pref.type)!;
}

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

function financeSessionPresent(req: Request): boolean {
  const cookie = String(req.headers.cookie || '');
  const authorization = String(req.headers.authorization || '');
  return cookie.includes('checkout_app_session=') || /^Bearer\s+\S+/i.test(authorization);
}

function financeGate(req: Request, res: Response, next: NextFunction) {
  if (!financeSessionPresent(req)) return next('route');
  return requireAuth(req, res, next);
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapInboxRow(row: Record<string, unknown>) {
  let payload: Record<string, unknown> = {};
  try {
    payload = row.payload ? (JSON.parse(String(row.payload)) as Record<string, unknown>) : {};
  } catch {
    payload = {};
  }
  return {
    id: String(row.id),
    type: String(row.type || ''),
    title: String(row.title || ''),
    message: String(row.message || ''),
    status: String(row.status || 'unread'),
    href: String(payload.href || ''),
    payload,
    createdAt: row.createdAt ? new Date(String(row.createdAt)).toISOString() : null,
    readAt: row.readAt ? new Date(String(row.readAt)).toISOString() : null,
  };
}

export function registerNotificationRoutes(app: Express) {
  app.get('/api/notifications/inbox', financeGate, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureNotificationsTable(pool);
      const { scanUserNotifications } = await import('./notificationJobs.js');
      await scanUserNotifications(user.id);
      const result = await pool.request().input('userId', sql.Int, user.id).query(`
        SELECT TOP 80 id, type, title, message, payload, status, createdAt, readAt
        FROM dbo.Notifications
        WHERE userId = @userId AND status IN (N'unread', N'read')
        ORDER BY createdAt DESC
      `);
      const items = (result.recordset || []).map((row: Record<string, unknown>) => mapInboxRow(row));
      return res.json({
        ok: true,
        items,
        unreadCount: items.filter((item) => item.status === 'unread').length,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load inbox.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/notifications/unread-count', financeGate, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureNotificationsTable(pool);
      const { scanUserNotifications } = await import('./notificationJobs.js');
      await scanUserNotifications(user.id);
      const result = await pool.request().input('userId', sql.Int, user.id).query(`
        SELECT COUNT(1) AS unreadCount
        FROM dbo.Notifications
        WHERE userId = @userId AND status = N'unread'
      `);
      return res.json({ ok: true, unreadCount: Number(result.recordset?.[0]?.unreadCount || 0) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load unread count.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/notifications/push-config', financeGate, async (_req, res) => {
    return res.json({
      ok: true,
      vapidPublicKey: String(process.env.VAPID_PUBLIC_KEY || '').trim() || null,
    });
  });

  app.post('/api/notifications/read-all', financeGate, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureNotificationsTable(pool);
      await pool.request().input('userId', sql.Int, user.id).query(`
        UPDATE dbo.Notifications
        SET status = N'read', readAt = SYSDATETIME()
        WHERE userId = @userId AND status = N'unread'
      `);
      return res.json({ ok: true, unreadCount: 0 });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to mark notifications read.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/notifications/devices', financeGate, async (req, res) => {
    const platform = String(req.body?.platform || '').trim().toLowerCase();
    if (!['android', 'ios', 'web'].includes(platform)) {
      return res.status(400).json({ ok: false, message: 'platform must be android, ios, or web.' });
    }
    const token = String(req.body?.token || '').trim() || null;
    const endpoint = String(req.body?.endpoint || req.body?.subscription?.endpoint || '').trim() || null;
    const p256dh = String(req.body?.p256dh || req.body?.subscription?.keys?.p256dh || '').trim() || null;
    const auth = String(req.body?.auth || req.body?.subscription?.keys?.auth || '').trim() || null;
    if (platform === 'web' && !endpoint) {
      return res.status(400).json({ ok: false, message: 'Web push subscription endpoint is required.' });
    }
    if (platform !== 'web' && !token) {
      return res.status(400).json({ ok: false, message: 'Device token is required.' });
    }
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureNotificationDevicesTable(pool);
      const existing = await pool
        .request()
        .input('userId', sql.Int, user.id)
        .input('platform', sql.NVarChar(16), platform)
        .input('token', sql.NVarChar(512), token)
        .input('endpoint', sql.NVarChar(1000), endpoint)
        .query(`
          SELECT TOP 1 id
          FROM dbo.NotificationDevices
          WHERE userId = @userId AND platform = @platform
            AND ((@token IS NOT NULL AND token = @token) OR (@endpoint IS NOT NULL AND endpoint = @endpoint))
        `);
      if (existing.recordset?.[0]?.id) {
        await pool
          .request()
          .input('id', sql.UniqueIdentifier, existing.recordset[0].id)
          .input('token', sql.NVarChar(512), token)
          .input('endpoint', sql.NVarChar(1000), endpoint)
          .input('p256dh', sql.NVarChar(255), p256dh)
          .input('auth', sql.NVarChar(255), auth)
          .query(`
            UPDATE dbo.NotificationDevices
            SET token = @token, endpoint = @endpoint, p256dh = @p256dh, auth = @auth, updatedAt = SYSDATETIME()
            WHERE id = @id
          `);
      } else {
        await pool
          .request()
          .input('userId', sql.Int, user.id)
          .input('platform', sql.NVarChar(16), platform)
          .input('token', sql.NVarChar(512), token)
          .input('endpoint', sql.NVarChar(1000), endpoint)
          .input('p256dh', sql.NVarChar(255), p256dh)
          .input('auth', sql.NVarChar(255), auth)
          .query(`
            INSERT INTO dbo.NotificationDevices (id, userId, platform, token, endpoint, p256dh, auth, updatedAt)
            VALUES (NEWID(), @userId, @platform, @token, @endpoint, @p256dh, @auth, SYSDATETIME())
          `);
      }
      return res.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to register device.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/notifications/:id/read', financeGate, async (req, res, next) => {
    const id = String(req.params.id || '');
    if (!GUID.test(id)) return next('route');
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureNotificationsTable(pool);
      const result = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .query(`
          UPDATE dbo.Notifications
          SET status = N'read', readAt = SYSDATETIME()
          WHERE id = @id AND userId = @userId AND status IN (N'unread', N'read')
        `);
      if (!result.rowsAffected?.[0]) {
        return res.status(404).json({ ok: false, message: 'Notification not found.' });
      }
      return res.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to mark notification read.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/notifications', financeGate, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureNotificationsTable(pool);
      const preferences = await loadUserPreferences(pool, user.id);
      return res.json({
        ok: true,
        preferences,
        meta: Object.fromEntries(
          NOTIFICATION_TYPES.map((type) => [type, { hasChannels: notificationHasChannels(type) }])
        ),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load notifications.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/notifications/:type', requireAuth, async (req, res) => {
    const type = String(req.params.type || '') as NotificationType;
    if (!NOTIFICATION_TYPES.includes(type)) {
      return res.status(400).json({ ok: false, message: 'Unknown notification type.' });
    }

    const body = req.body || {};
    const enabled = bit(body.enabled, DEFAULTS[type].enabled);
    const inApp = bit(body.inApp, DEFAULTS[type].inApp);
    const push = bit(body.push, DEFAULTS[type].push);
    const email = bit(body.email, DEFAULTS[type].email);

    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureNotificationsTable(pool);
      const preference = await upsertPreference(pool, user.id, {
        type,
        enabled,
        inApp,
        push,
        email,
      });
      return res.json({ ok: true, preference });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save notification.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/notifications', requireAuth, async (req, res) => {
    const items = Array.isArray(req.body?.preferences) ? req.body.preferences : null;
    if (!items) {
      return res.status(400).json({ ok: false, message: 'preferences array required.' });
    }

    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureNotificationsTable(pool);

      for (const item of items) {
        const type = String(item?.type || '') as NotificationType;
        if (!NOTIFICATION_TYPES.includes(type)) continue;
        await upsertPreference(pool, user.id, {
          type,
          enabled: bit(item.enabled, DEFAULTS[type].enabled),
          inApp: bit(item.inApp, DEFAULTS[type].inApp),
          push: bit(item.push, DEFAULTS[type].push),
          email: bit(item.email, DEFAULTS[type].email),
        });
      }

      const preferences = await loadUserPreferences(pool, user.id);
      return res.json({ ok: true, preferences });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save notifications.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
