import { getPool, sql } from './db.js';
import { ensureGoalSchema } from './goals.js';
import { ensureNotificationsTable } from './notifications.js';
import { notifyUser } from './notificationDispatch.js';
import { ensureOpenPaymentCharges } from './payments.js';
import { formatDdMmYyyy } from './dateFormat.js';

const LOSS_PCT = -10;
const GOAL_SOON_DAYS = 7;
const SUBSCRIPTION_ENDING_DAYS = 7;
const scanCache = new Map<number, number>();

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function isoDate(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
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

function userFilter(userId?: number): string {
  return userId ? ' AND c.userId = @userId' : '';
}

async function scanPaymentReminders(pool: sql.ConnectionPool, userId?: number): Promise<void> {
  await ensureOpenPaymentCharges(pool, userId);
  const request = pool.request();
  if (userId) request.input('userId', sql.Int, userId);
  const result = await request.query(`
    SELECT c.id, c.userId, c.dueDate, c.amount, c.currencyCode, c.snoozedUntil, c.status,
           s.name, s.category, s.reminderEnabled, s.reminderDaysBefore, s.reminderInApp, s.reminderEmail
    FROM dbo.PaymentCharges c
    INNER JOIN dbo.PaymentSubscriptions s ON s.id = c.subscriptionId
    WHERE s.deletedAt IS NULL AND c.status <> N'paid' AND s.reminderEnabled = 1
      AND s.status = N'active'${userFilter(userId)}
  `);
  for (const row of result.recordset || []) {
    const dueDate = isoDate(row.dueDate);
    if (!dueDate) continue;
    if (row.snoozedUntil && isoDate(row.snoozedUntil) > isoDate(new Date())) continue;
    const daysBefore = Math.max(7, Math.round(num(row.reminderDaysBefore, 3)));
    const remaining = daysUntil(dueDate);
    const name = String(row.name || 'Payment');
    const amount = `${num(row.amount).toFixed(2)} ${String(row.currencyCode || 'INR')}`;
    const inApp = row.reminderInApp == null ? undefined : Boolean(row.reminderInApp);
    const email = row.reminderEmail == null ? undefined : Boolean(row.reminderEmail);
    if (remaining < 0) {
      const overdueDays = Math.abs(remaining);
      await notifyUser({
        userId: Number(row.userId),
        type: 'payment_reminders',
        title: `${name} is overdue`,
        message: `${name} of ${amount} was due on ${formatDdMmYyyy(dueDate)} and is ${overdueDays} day${overdueDays === 1 ? '' : 's'} overdue.`,
        eventKey: `payment-overdue:${String(row.id).toLowerCase()}:${dueDate}`,
        href: '/payments',
        inApp,
        email,
      });
      continue;
    }
    if (remaining > daysBefore) continue;
    const when = remaining === 0 ? 'today' : remaining === 1 ? 'tomorrow' : `in ${remaining} days`;
    await notifyUser({
      userId: Number(row.userId),
      type: 'payment_reminders',
      title: `${name} is due ${when}`,
      message: `${name} of ${amount} is due on ${formatDdMmYyyy(dueDate)}.`,
      eventKey: `payment:${String(row.id).toLowerCase()}:${dueDate}`,
      href: '/payments',
      inApp,
      email,
    });
  }
}

async function scanSubscriptions(pool: sql.ConnectionPool, userId?: number): Promise<void> {
  const request = pool.request();
  if (userId) request.input('userId', sql.Int, userId);
  const result = await request.query(`
    SELECT id, userId, name, category, amount, currencyCode, nextDueDate, status, reminderEnabled, reminderInApp, reminderEmail
    FROM dbo.PaymentSubscriptions
    WHERE deletedAt IS NULL${userId ? ' AND userId = @userId' : ''}
  `);
  for (const row of result.recordset || []) {
    const name = String(row.name || 'Subscription');
    const nextDueDate = isoDate(row.nextDueDate);
    const status = String(row.status || 'active');
    const inApp = row.reminderInApp == null ? undefined : Boolean(row.reminderInApp);
    const email = row.reminderEmail == null ? undefined : Boolean(row.reminderEmail);
    if (status === 'active') {
      await notifySubscriptionAdded(Number(row.userId), {
        id: String(row.id),
        name,
        nextDueDate,
        category: String(row.category || ''),
      });
    }
    if (status === 'cancelled') {
      await notifyUser({
        userId: Number(row.userId),
        type: 'payment_reminders',
        title: `${name} ended`,
        message: `${name} is cancelled and will not create new bills.`,
        eventKey: `subscription-ended:${String(row.id).toLowerCase()}`,
        href: '/payments',
        inApp,
        email,
      });
      continue;
    }
    if (status !== 'active' || !nextDueDate || String(row.category || '') !== 'subscription') continue;
    const remaining = daysUntil(nextDueDate);
    if (remaining < 0 || remaining > SUBSCRIPTION_ENDING_DAYS) continue;
    const when = remaining === 0 ? 'today' : remaining === 1 ? 'tomorrow' : `in ${remaining} days`;
    await notifyUser({
      userId: Number(row.userId),
      type: 'payment_reminders',
      title: `${name} ends ${when}`,
      message: `${name} of ${num(row.amount).toFixed(2)} ${String(row.currencyCode || 'INR')} renews on ${formatDdMmYyyy(nextDueDate)}.`,
      eventKey: `subscription-ending:${String(row.id).toLowerCase()}:${nextDueDate}`,
      href: '/payments',
      inApp,
      email,
    });
  }
}

async function scanGoals(pool: sql.ConnectionPool, userId?: number): Promise<void> {
  await ensureGoalSchema(pool);
  const request = pool.request();
  if (userId) request.input('userId', sql.Int, userId);
  const result = await request.query(`
    SELECT id, userId, name, targetAmount, currencyCode, targetDate, status, achievedAmount, frontendId
    FROM dbo.Goals
    WHERE 1 = 1${userId ? ' AND userId = @userId' : ''}
  `);
  for (const row of result.recordset || []) {
    const name = String(row.name || 'Goal');
    const goalId = String(row.frontendId || row.id).toLowerCase();
    const status = String(row.status || 'active');
    const targetDate = isoDate(row.targetDate);
    const targetAmount = num(row.targetAmount);
    const currency = String(row.currencyCode || 'INR');
    await notifyGoalAdded(Number(row.userId), { id: goalId, name, targetDate });
    if (status === 'reached') {
      await notifyUser({
        userId: Number(row.userId),
        type: 'goal_alerts',
        title: `${name} reached`,
        message: `${name} reached its target of ${targetAmount.toFixed(2)} ${currency}.`,
        eventKey: `goal-reached:${goalId}`,
        href: '/goals',
      });
      continue;
    }
    if (status !== 'active' || !targetDate) continue;
    const remaining = daysUntil(targetDate);
    if (remaining < 0) {
      await notifyUser({
        userId: Number(row.userId),
        type: 'goal_alerts',
        title: `${name} is overdue`,
        message: `${name} passed its target date of ${formatDdMmYyyy(targetDate)} and is still open.`,
        eventKey: `goal-overdue:${goalId}:${targetDate}`,
        href: '/goals',
      });
      continue;
    }
    if (remaining > GOAL_SOON_DAYS) continue;
    const when = remaining === 0 ? 'today' : remaining === 1 ? 'tomorrow' : `in ${remaining} days`;
    await notifyUser({
      userId: Number(row.userId),
      type: 'goal_alerts',
      title: `${name} is due ${when}`,
      message: `${name} has a target date of ${formatDdMmYyyy(targetDate)} for ${targetAmount.toFixed(2)} ${currency}.`,
      eventKey: `goal-due:${goalId}:${targetDate}`,
      href: '/goals',
    });
  }
}

async function scanWatchlist(pool: sql.ConnectionPool, userId?: number): Promise<void> {
  const request = pool.request();
  if (userId) request.input('userId', sql.Int, userId);
  const result = await request.query(`
    SELECT w.id, w.securityId, w.targetPrice, p.userId, s.symbol, s.name
    FROM dbo.WatchlistItems w
    INNER JOIN dbo.Portfolios p ON p.id = w.portfolioId
    INNER JOIN dbo.Securities s ON s.id = w.securityId
    WHERE p.deletedAt IS NULL AND w.targetPrice IS NOT NULL${userId ? ' AND p.userId = @userId' : ''}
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

async function scanUnrealizedLoss(pool: sql.ConnectionPool, userId?: number): Promise<void> {
  const request = pool.request();
  if (userId) request.input('userId', sql.Int, userId);
  const result = await request.query(`
    SELECT h.securityId, h.quantity, h.costBasis, p.userId, s.symbol, s.name
    FROM dbo.Holdings h
    INNER JOIN dbo.Portfolios p ON p.id = h.portfolioId
    INNER JOIN dbo.Securities s ON s.id = h.securityId
    WHERE p.deletedAt IS NULL AND h.excluded = 0 AND ISNULL(s.isBrokerageCash, 0) = 0
      ${userId ? ' AND p.userId = @userId' : ''}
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

async function runScans(pool: sql.ConnectionPool, userId?: number): Promise<void> {
  const jobs: Array<[string, () => Promise<void>]> = [
    ['payments', () => scanPaymentReminders(pool, userId)],
    ['subscriptions', () => scanSubscriptions(pool, userId)],
    ['goals', () => scanGoals(pool, userId)],
    ['watchlist', () => scanWatchlist(pool, userId)],
    ['loss', () => scanUnrealizedLoss(pool, userId)],
  ];
  if (!userId) jobs.push(['app-updates', () => scanAppUpdates(pool)]);
  for (const [name, job] of jobs) {
    try {
      await job();
    } catch (error) {
      console.error(`[notify-jobs] ${name}`, error instanceof Error ? error.message : error);
    }
  }
}

export async function runNotificationJobs(): Promise<void> {
  const pool = await getPool();
  await ensureNotificationsTable(pool);
  await runScans(pool);
}

export async function scanUserNotifications(userId: number, force = false): Promise<void> {
  const now = Date.now();
  const last = scanCache.get(userId) || 0;
  if (!force && now - last < 20_000) return;
  scanCache.set(userId, now);
  const pool = await getPool();
  await ensureNotificationsTable(pool);
  await runScans(pool, userId);
}

export async function notifyGoalAdded(userId: number, goal: { id: string; name: string; targetDate?: string }): Promise<void> {
  await notifyUser({
    userId,
    type: 'goal_alerts',
    title: `${goal.name} added`,
    message: goal.targetDate
      ? `${goal.name} was added with a target date of ${formatDdMmYyyy(goal.targetDate)}.`
      : `${goal.name} was added to your goals.`,
    eventKey: `goal-added:${String(goal.id).toLowerCase()}`,
    href: '/goals',
  });
}

export async function notifySubscriptionAdded(
  userId: number,
  subscription: { id: string; name: string; nextDueDate?: string; category?: string }
): Promise<void> {
  const kind = subscription.category === 'subscription' ? 'Subscription' : 'Payment';
  await notifyUser({
    userId,
    type: 'payment_reminders',
    title: `${subscription.name} added`,
    message: subscription.nextDueDate
      ? `${kind} ${subscription.name} was added. Next due date is ${formatDdMmYyyy(subscription.nextDueDate)}.`
      : `${kind} ${subscription.name} was added.`,
    eventKey: `subscription-added:${String(subscription.id).toLowerCase()}`,
    href: '/payments',
  });
}

let started = false;

export function startNotificationJobs(): void {
  if (started) return;
  started = true;
  console.log('[notify-jobs] started');
  const intervalMs = Math.max(60_000, Number(process.env.NOTIFICATION_JOB_INTERVAL_MS || 300_000) || 300_000);
  const tick = () => {
    void runNotificationJobs().catch((error) => {
      console.error('[notify-jobs]', error instanceof Error ? error.message : error);
    });
  };
  setTimeout(tick, 8_000);
  setInterval(tick, intervalMs);
}
