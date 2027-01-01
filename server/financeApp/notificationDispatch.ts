import { google } from 'googleapis';
import { getPool, sql } from './db.js';
import {
  ensureNotificationDevicesTable,
  ensureNotificationsTable,
  loadUserPreferences,
  notificationHasChannels,
  type NotificationType,
} from './notifications.js';
import { sendFinanceEmail, sendFinanceWelcomeEmail } from './notificationMail.js';
import { sendSms } from './smsSend.js';

export type NotifyInput = {
  userId: number;
  type: NotificationType | 'welcome';
  title: string;
  message: string;
  eventKey?: string;
  payload?: Record<string, unknown>;
  href?: string;
  sms?: boolean;
  email?: boolean;
  push?: boolean;
  inApp?: boolean;
  forceSms?: boolean;
};

type Contact = {
  id: number;
  fullName: string;
  mobile: string;
  email: string | null;
};

function preferenceType(type: NotifyInput['type']): NotificationType {
  return type === 'welcome' ? 'app_updates' : type;
}

function isDuplicateError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unique|duplicate|2627|2601/i.test(message);
}

async function loadContact(userId: number): Promise<Contact | null> {
  const pool = await getPool();
  const result = await pool.request().input('id', sql.Int, userId).query(`
    SELECT TOP 1 id, username, firstName, lastName, mobile, authUserId
    FROM dbo.Users
    WHERE id = @id
  `);
  const row = result.recordset?.[0];
  if (!row) return null;
  const username = String(row.username || '');
  const authUserId = String(row.authUserId || '');
  const email = username.includes('@')
    ? username.toLowerCase()
    : authUserId.includes('@')
      ? authUserId.toLowerCase()
      : null;
  const mobile = String(row.mobile || (!username.includes('@') ? username : '')).replace(/\D/g, '').slice(-10);
  const fullName =
    [row.firstName, row.lastName].map((part) => String(part || '').trim()).filter(Boolean).join(' ') || 'there';
  return { id: Number(row.id), fullName, mobile, email };
}

async function alreadySent(userId: number, eventKey: string): Promise<boolean> {
  if (!eventKey) return false;
  const pool = await getPool();
  await ensureNotificationsTable(pool);
  const found = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('eventKey', sql.NVarChar(200), eventKey)
    .query(`
      SELECT TOP 1 id
      FROM dbo.Notifications
      WHERE userId = @userId AND eventKey = @eventKey AND status <> N'preference'
    `);
  return Boolean(found.recordset?.[0]);
}

function fcmConfigured(): boolean {
  return Boolean(
    String(process.env.FIREBASE_PROJECT_ID || '').trim() &&
      String(process.env.FIREBASE_CLIENT_EMAIL || '').trim() &&
      String(process.env.FIREBASE_PRIVATE_KEY || '').trim()
  );
}

async function firebaseAccessToken(): Promise<string | null> {
  if (!fcmConfigured()) return null;
  const client = new google.auth.JWT({
    email: String(process.env.FIREBASE_CLIENT_EMAIL),
    key: String(process.env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
  });
  const token = await client.getAccessToken();
  return token.token || null;
}

async function unreadBadgeCount(userId: number): Promise<number> {
  const pool = await getPool();
  await ensureNotificationsTable(pool);
  const unread = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT eventKey, title, message, type
    FROM dbo.Notifications
    WHERE userId = @userId AND status = N'unread'
  `);
  let events = 0;
  for (const row of unread.recordset || []) {
    const key = String(row.eventKey || '');
    if (
      key.startsWith('payment:') ||
      key.startsWith('payment-overdue:') ||
      key.startsWith('goal-due:') ||
      key.startsWith('goal-overdue:') ||
      key.startsWith('goal-reached:') ||
      key.startsWith('subscription-ending:')
    ) {
      continue;
    }
    events += 1;
  }
  try {
    const { collectFinanceAlerts } = await import('./alerts.js');
    const alerts = await collectFinanceAlerts(userId);
    return events + alerts.length;
  } catch {
    return events;
  }
}

async function sendFcm(token: string, title: string, message: string, href?: string, badge = 0): Promise<void> {
  const accessToken = await firebaseAccessToken();
  if (!accessToken) return;
  const projectId = String(process.env.FIREBASE_PROJECT_ID);
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      message: {
        token,
        notification: { title, body: message },
        data: { href: href || '/', title, body: message, badge: String(Math.max(0, badge)) },
        android: { notification: { notificationCount: Math.max(0, badge) } },
        apns: { payload: { aps: { badge: Math.max(0, badge), sound: 'default' } } },
      },
    }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(text || `FCM send failed (${response.status})`);
  }
}

async function sendPush(userId: number, title: string, message: string, href?: string): Promise<void> {
  const pool = await getPool();
  await ensureNotificationDevicesTable(pool);
  const devices = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT token, platform, endpoint, p256dh, auth
    FROM dbo.NotificationDevices
    WHERE userId = @userId
  `);
  const badge = await unreadBadgeCount(userId).catch(() => 0);
  for (const row of devices.recordset || []) {
    const platform = String(row.platform || '');
    try {
      if ((platform === 'android' || platform === 'ios') && row.token) {
        await sendFcm(String(row.token), title, message, href, badge);
      }
      if (platform === 'web' && row.endpoint && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
        const webpush = await import('web-push');
        webpush.setVapidDetails(
          String(process.env.VAPID_SUBJECT || 'mailto:checkout.pe@gmail.com'),
          String(process.env.VAPID_PUBLIC_KEY),
          String(process.env.VAPID_PRIVATE_KEY)
        );
        await webpush.sendNotification(
          {
            endpoint: String(row.endpoint),
            keys: { p256dh: String(row.p256dh || ''), auth: String(row.auth || '') },
          },
          JSON.stringify({ title, body: message, href: href || '/', badge })
        );
      }
    } catch (error) {
      console.error('[notify-push]', error instanceof Error ? error.message : error);
    }
  }
}

export async function notifyUser(input: NotifyInput): Promise<{ created: boolean; id?: string }> {
  const pool = await getPool();
  await ensureNotificationsTable(pool);
  const eventKey = String(input.eventKey || '').trim();
  if (eventKey && (await alreadySent(input.userId, eventKey))) {
    return { created: false };
  }

  const prefType = preferenceType(input.type);
  const prefs = await loadUserPreferences(pool, input.userId);
  const pref = prefs.find((row) => row.type === prefType);
  const enabled = input.type === 'welcome' ? true : Boolean(pref?.enabled);
  if (!enabled) return { created: false };

  const hasChannels = input.type === 'welcome' ? true : notificationHasChannels(prefType);
  const prefInApp = input.type === 'welcome' || !hasChannels ? true : Boolean(pref?.inApp);
  const prefEmail = input.type === 'welcome' ? false : hasChannels && Boolean(pref?.email);
  const prefPush = input.type === 'welcome' ? true : hasChannels && Boolean(pref?.push);
  const wantInApp = prefInApp && input.inApp !== false;
  const wantEmail = prefEmail && input.email !== false;
  const wantPush = prefPush && input.push !== false;
  const wantSms = Boolean(input.forceSms || input.sms);

  let id: string | undefined;
  if (wantInApp) {
    try {
      const inserted = await pool
        .request()
        .input('userId', sql.Int, input.userId)
        .input('type', sql.NVarChar(64), input.type)
        .input('title', sql.NVarChar(200), input.title.slice(0, 200))
        .input('message', sql.NVarChar(sql.MAX), input.message)
        .input(
          'payload',
          sql.NVarChar(sql.MAX),
          JSON.stringify({ ...(input.payload || {}), href: input.href || '', eventKey })
        )
        .input('eventKey', sql.NVarChar(200), eventKey || null)
        .query(`
          INSERT INTO dbo.Notifications (
            id, userId, type, title, message, payload, status, priority, createdAt, eventKey
          )
          OUTPUT INSERTED.id
          VALUES (
            NEWID(), @userId, @type, @title, @message, @payload, N'unread', N'normal', SYSDATETIME(), @eventKey
          )
        `);
      id = inserted.recordset?.[0]?.id ? String(inserted.recordset[0].id) : undefined;
    } catch (error) {
      if (isDuplicateError(error)) return { created: false };
      throw error;
    }
  } else if (eventKey) {
    try {
      await pool
        .request()
        .input('userId', sql.Int, input.userId)
        .input('type', sql.NVarChar(64), input.type)
        .input('title', sql.NVarChar(200), input.title.slice(0, 200))
        .input('message', sql.NVarChar(sql.MAX), input.message)
        .input('payload', sql.NVarChar(sql.MAX), JSON.stringify({ ...(input.payload || {}), eventKey }))
        .input('eventKey', sql.NVarChar(200), eventKey)
        .query(`
          INSERT INTO dbo.Notifications (
            id, userId, type, title, message, payload, status, priority, createdAt, readAt, eventKey
          )
          VALUES (
            NEWID(), @userId, @type, @title, @message, @payload, N'read', N'normal', SYSDATETIME(), SYSDATETIME(), @eventKey
          )
        `);
    } catch (error) {
      if (isDuplicateError(error)) return { created: false };
      throw error;
    }
  }

  const liveSend =
    process.env.NODE_ENV === 'production' || String(process.env.NOTIFY_LIVE_SEND || '').toLowerCase() === 'true';
  const contact = await loadContact(input.userId);
  if (liveSend && wantEmail && contact?.email) {
    void sendFinanceEmail({
      to: contact.email,
      subject: input.title,
      text: input.message,
    });
  }
  if (liveSend && wantPush) {
    void sendPush(input.userId, input.title, input.message, input.href);
  }
  if (liveSend && wantSms && contact?.mobile) {
    void sendSms(
      contact.mobile,
      `${input.title}: ${input.message}`.slice(0, 300),
      input.type === 'welcome' ? 'welcome' : 'invite'
    );
  }
  return { created: true, id };
}

export async function notifyWelcome(
  userId: number,
  extras?: { email?: string | null; mobile?: string | null; fullName?: string }
): Promise<void> {
  const contact = await loadContact(userId);
  const fullName = extras?.fullName || contact?.fullName || 'there';
  await notifyUser({
    userId,
    type: 'welcome',
    title: 'Welcome to CheckOut.pe',
    message: `Hi ${fullName}, your account is ready. Track accounts, cards, loans, and payments, and ask Nia when you need help.`,
    eventKey: `welcome:${userId}`,
    href: '/',
    inApp: true,
    email: false,
    push: true,
    forceSms: true,
  });
  const email = extras?.email || contact?.email;
  const liveSend =
    process.env.NODE_ENV === 'production' || String(process.env.NOTIFY_LIVE_SEND || '').toLowerCase() === 'true';
  if (liveSend && email) {
    void sendFinanceWelcomeEmail({ to: email, fullName });
  }
}

export async function notifyInvitation(opts: {
  inviteId: string;
  inviteeUserId: number | null;
  inviteeEmail: string;
  ownerName: string;
  resourceLabel: string;
}): Promise<void> {
  const title = 'You have a CheckOut.pe invitation';
  const message = `${opts.ownerName} invited you to ${opts.resourceLabel}. Open CheckOut.pe to accept.`;
  if (opts.inviteeUserId) {
    await notifyUser({
      userId: opts.inviteeUserId,
      type: 'invitations',
      title,
      message,
      eventKey: `invite:${opts.inviteId}`,
      href: '/settings',
      payload: { inviteId: opts.inviteId },
      forceSms: true,
      email: true,
    });
  }
  const liveSend =
    process.env.NODE_ENV === 'production' || String(process.env.NOTIFY_LIVE_SEND || '').toLowerCase() === 'true';
  if (liveSend) {
    void sendFinanceEmail({
      to: opts.inviteeEmail,
      subject: title,
      text: message,
    });
  }
}
