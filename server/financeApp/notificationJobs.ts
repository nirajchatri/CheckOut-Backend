import { getPool, sql } from './db.js';
import { ensureNotificationsTable } from './notifications.js';
import { notifyUser } from './notificationDispatch.js';

const LOSS_PCT = -10;

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function isoDate(value: unknown): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  return date.toISOString().slice(0, 10);
}

function daysUntil(dueDate: string): number {
  const due = new Date(`${dueDate}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((due.getTime() - today.getTime()) / 86400000);
}

async function latestPrice(pool: sql.ConnectionPool, securityId: string): Promise<number> {
  const result = await pool.request().input('securityId', sql.UniqueIdentifier, securityId).query(`
    SELECT TOP 1 priceClose FROM dbo.SecurityPricings
    WHERE securityId = @securityId
    ORDER BY date DESC, createdAt DESC
  `);
  return num(result.recordset?.[0]?.priceClose, 0);
}

async function scanPaymentReminders(pool: sql.ConnectionPool): Promise<void> {
  const result = await pool.request().query(`
    SELECT c.id, c.userId, c.dueDate, c.amount, c.currencyCode, c.snoozedUntil,
           s.name, s.reminderEnabled, s.reminderDaysBefore, s.reminderInApp, s.reminderEmail
    FROM dbo.PaymentCharges c
    INNER JOIN dbo.PaymentSubscriptions s ON s.id = c.subscriptionId
    WHERE s.deletedAt IS NULL AND c.status <> N'paid' AND s.reminderEnabled = 1
  `);
  for (const row of result.recordset || []) {
    const dueDate = isoDate(row.dueDate);
    if (!dueDate) continue;
    if (row.snoozedUntil && isoDate(row.snoozedUntil) > isoDate(new Date())) continue;
    const daysBefore = Math.max(0, Math.round(num(row.reminderDaysBefore, 3)));
    const remaining = daysUntil(dueDate);
    if (remaining < 0 || remaining > daysBefore) continue;
    const name = String(row.name || 'Payment');
    const when = remaining === 0 ? 'today' : remaining === 1 ? 'tomorrow' : `in ${remaining} days`;
    await notifyUser({
      userId: Number(row.userId),
      type: 'payment_reminders',
      title: `${name} is due ${when}`,
      message: `${name} of ${num(row.amount).toFixed(2)} ${String(row.currencyCode || 'INR')} is due on ${dueDate}.`,
      eventKey: `payment:${String(row.id).toLowerCase()}:${dueDate}`,
      href: '/payments',
      inApp: row.reminderInApp == null ? undefined : Boolean(row.reminderInApp),
      email: row.reminderEmail == null ? undefined : Boolean(row.reminderEmail),
    });
  }
}

async function scanWatchlist(pool: sql.ConnectionPool): Promise<void> {
  const result = await pool.request().query(`
    SELECT w.id, w.securityId, w.targetPrice, p.userId, s.symbol, s.name
    FROM dbo.WatchlistItems w
    INNER JOIN dbo.Portfolios p ON p.id = w.portfolioId
    INNER JOIN dbo.Securities s ON s.id = w.securityId
    WHERE p.deletedAt IS NULL AND w.targetPrice IS NOT NULL
  `);
  for (const row of result.recordset || []) {
    const target = num(row.targetPrice, 0);
    if (target <= 0) continue;
    const price = await latestPrice(pool, String(row.securityId));
    if (price <= 0 || price > target) continue;
    const symbol = String(row.symbol || row.name || 'Watchlist item');
    await notifyUser({
      userId: Number(row.userId),
      type: 'watchlist_alerts',
      title: `${symbol} reached your target`,
      message: `${symbol} is at ${price.toFixed(2)}, at or below your target of ${target.toFixed(2)}.`,
      eventKey: `watchlist:${String(row.id).toLowerCase()}:${target}`,
      href: '/investments',
    });
  }
}

async function scanUnrealizedLoss(pool: sql.ConnectionPool): Promise<void> {
  const result = await pool.request().query(`
    SELECT h.securityId, h.quantity, h.costBasis, p.userId, s.symbol, s.name
    FROM dbo.Holdings h
    INNER JOIN dbo.Portfolios p ON p.id = h.portfolioId
    INNER JOIN dbo.Securities s ON s.id = h.securityId
    WHERE p.deletedAt IS NULL AND h.excluded = 0 AND ISNULL(s.isBrokerageCash, 0) = 0
  `);
  for (const row of result.recordset || []) {
    const quantity = num(row.quantity);
    const costBasis = num(row.costBasis);
    if (quantity <= 0 || costBasis <= 0) continue;
    const price = await latestPrice(pool, String(row.securityId));
    if (price <= 0) continue;
    const gainPct = ((quantity * price - costBasis) / costBasis) * 100;
    const eventKey = `loss:${Number(row.userId)}:${String(row.securityId).toLowerCase()}`;
    if (gainPct > LOSS_PCT) {
      await pool
        .request()
        .input('userId', sql.Int, Number(row.userId))
        .input('eventKey', sql.NVarChar(200), eventKey)
        .query(`
          UPDATE dbo.Notifications
          SET eventKey = CONCAT(eventKey, N':recovered:', CONVERT(NVARCHAR(30), SYSDATETIME(), 126))
          WHERE userId = @userId AND eventKey = @eventKey
        `);
      continue;
    }
    const symbol = String(row.symbol || row.name || 'Holding');
    await notifyUser({
      userId: Number(row.userId),
      type: 'unrealized_loss_alerts',
      title: `${symbol} is down ${Math.abs(gainPct).toFixed(1)}%`,
      message: `${symbol} has an unrealized loss of ${gainPct.toFixed(1)}%. This alert will not repeat until the holding recovers.`,
      eventKey,
      href: '/investments',
    });
  }
}

async function scanAppUpdates(pool: sql.ConnectionPool): Promise<void> {
  const key = String(process.env.APP_UPDATE_KEY || '').trim();
  const title = String(process.env.APP_UPDATE_TITLE || 'CheckOut.pe update').trim();
  const message = String(process.env.APP_UPDATE_MESSAGE || '').trim();
  if (!key || !message) return;
  const users = await pool.request().query(`SELECT id FROM dbo.Users`);
  for (const row of users.recordset || []) {
    await notifyUser({
      userId: Number(row.id),
      type: 'app_updates',
      title,
      message,
      eventKey: `app-update:${key}:${Number(row.id)}`,
      href: '/',
      inApp: true,
      email: false,
      push: false,
    });
  }
}

export async function runNotificationJobs(): Promise<void> {
  const pool = await getPool();
  await ensureNotificationsTable(pool);
  try {
    await scanPaymentReminders(pool);
  } catch (error) {
    console.error('[notify-jobs] payments', error instanceof Error ? error.message : error);
  }
  try {
    await scanWatchlist(pool);
  } catch (error) {
    console.error('[notify-jobs] watchlist', error instanceof Error ? error.message : error);
  }
  try {
    await scanUnrealizedLoss(pool);
  } catch (error) {
    console.error('[notify-jobs] loss', error instanceof Error ? error.message : error);
  }
  try {
    await scanAppUpdates(pool);
  } catch (error) {
    console.error('[notify-jobs] app-updates', error instanceof Error ? error.message : error);
  }
}

let started = false;

export function startNotificationJobs(): void {
  if (started) return;
  const enabled =
    String(process.env.NOTIFICATION_JOBS || '').toLowerCase() === 'true' ||
    process.env.NODE_ENV === 'production';
  if (!enabled) return;
  started = true;
  const intervalMs = Math.max(60_000, Number(process.env.NOTIFICATION_JOB_INTERVAL_MS || 300_000) || 300_000);
  const tick = () => {
    void runNotificationJobs().catch((error) => {
      console.error('[notify-jobs]', error instanceof Error ? error.message : error);
    });
  };
  setTimeout(tick, 8_000);
  setInterval(tick, intervalMs);
}
