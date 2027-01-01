import { randomUUID } from 'crypto';
import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

function noStore(res: Response) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
}

function str(v: unknown, max = 200): string {
  return String(v ?? '').trim().slice(0, max);
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function money(v: unknown, fallback = 0): number {
  return Math.round(num(v, fallback) * 100) / 100;
}

function bool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function isoDate(v: unknown): string {
  if (!v) return '';
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-${String(v.getUTCDate()).padStart(2, '0')}`;
  }
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function isoDateTime(v: unknown): string {
  const d = v ? new Date(String(v)) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addMonths(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00`);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const CATEGORIES = new Set(['utility', 'subscription', 'household', 'insurance', 'membership', 'other']);
const SCHEDULES = new Set(['daily', 'weekly', 'monthly', 'yearly']);
const STATUSES = new Set(['active', 'paused', 'cancelled']);

function nextDueAfter(iso: string, schedule: string): string {
  if (schedule === 'daily') return addDays(iso, 1);
  if (schedule === 'weekly') return addDays(iso, 7);
  if (schedule === 'yearly') return addMonths(iso, 12);
  return addMonths(iso, 1);
}

function chargeStatus(dueDate: string, today: string, snoozedUntil: string): string {
  if (snoozedUntil && snoozedUntil > today) return 'snoozed';
  if (dueDate < today) return 'overdue';
  return 'due';
}

export async function ensurePaymentSchema(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.PaymentSubscriptions', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.PaymentSubscriptions (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_PaymentSubscriptions PRIMARY KEY,
        userId INT NOT NULL,
        name NVARCHAR(160) NOT NULL,
        provider NVARCHAR(160) NULL,
        accountRef NVARCHAR(80) NULL,
        category NVARCHAR(40) NOT NULL CONSTRAINT DF_PaySub_category DEFAULT N'subscription',
        schedule NVARCHAR(20) NOT NULL CONSTRAINT DF_PaySub_schedule DEFAULT N'monthly',
        amount DECIMAL(18,2) NOT NULL,
        currencyCode NVARCHAR(16) NOT NULL CONSTRAINT DF_PaySub_currency DEFAULT N'INR',
        nextDueDate DATE NOT NULL,
        autopay BIT NOT NULL CONSTRAINT DF_PaySub_autopay DEFAULT 0,
        featured BIT NOT NULL CONSTRAINT DF_PaySub_featured DEFAULT 0,
        reminderEnabled BIT NOT NULL CONSTRAINT DF_PaySub_reminder DEFAULT 1,
        reminderDaysBefore INT NOT NULL CONSTRAINT DF_PaySub_days DEFAULT 3,
        reminderInApp BIT NOT NULL CONSTRAINT DF_PaySub_inapp DEFAULT 1,
        reminderEmail BIT NOT NULL CONSTRAINT DF_PaySub_email DEFAULT 0,
        status NVARCHAR(20) NOT NULL CONSTRAINT DF_PaySub_status DEFAULT N'active',
        notes NVARCHAR(500) NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_PaySub_created DEFAULT SYSUTCDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_PaySub_updated DEFAULT SYSUTCDATETIME(),
        deletedAt DATETIME2 NULL
      );
      CREATE INDEX IX_PaymentSubscriptions_user ON dbo.PaymentSubscriptions (userId, status);
    END

    IF OBJECT_ID(N'dbo.PaymentCharges', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.PaymentCharges (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_PaymentCharges PRIMARY KEY,
        userId INT NOT NULL,
        subscriptionId UNIQUEIDENTIFIER NOT NULL,
        dueDate DATE NOT NULL,
        amount DECIMAL(18,2) NOT NULL,
        currencyCode NVARCHAR(16) NOT NULL,
        status NVARCHAR(20) NOT NULL CONSTRAINT DF_PayCharge_status DEFAULT N'due',
        snoozedUntil DATE NULL,
        paidAt DATETIME2 NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_PayCharge_created DEFAULT SYSUTCDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_PayCharge_updated DEFAULT SYSUTCDATETIME()
      );
      CREATE INDEX IX_PaymentCharges_user_due ON dbo.PaymentCharges (userId, dueDate, status);
      CREATE INDEX IX_PaymentCharges_subscription ON dbo.PaymentCharges (subscriptionId, dueDate);
    END

    IF OBJECT_ID(N'dbo.PaymentRecords', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.PaymentRecords (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_PaymentRecords PRIMARY KEY,
        userId INT NOT NULL,
        subscriptionId UNIQUEIDENTIFIER NOT NULL,
        chargeId UNIQUEIDENTIFIER NULL,
        amount DECIMAL(18,2) NOT NULL,
        currencyCode NVARCHAR(16) NOT NULL,
        paidAmount DECIMAL(18,2) NOT NULL,
        paidCurrencyCode NVARCHAR(16) NOT NULL,
        paidAt DATETIME2 NOT NULL CONSTRAINT DF_PayRec_paid DEFAULT SYSUTCDATETIME(),
        note NVARCHAR(500) NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_PayRec_created DEFAULT SYSUTCDATETIME()
      );
      CREATE INDEX IX_PaymentRecords_user_paid ON dbo.PaymentRecords (userId, paidAt);
      CREATE INDEX IX_PaymentRecords_subscription ON dbo.PaymentRecords (subscriptionId, paidAt);
    END

    IF OBJECT_ID(N'dbo.PaymentReminderRules', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.PaymentReminderRules (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_PaymentReminderRules PRIMARY KEY,
        userId INT NOT NULL,
        name NVARCHAR(120) NOT NULL,
        daysBefore INT NOT NULL CONSTRAINT DF_PayRule_days DEFAULT 3,
        channelInApp BIT NOT NULL CONSTRAINT DF_PayRule_inapp DEFAULT 1,
        channelEmail BIT NOT NULL CONSTRAINT DF_PayRule_email DEFAULT 0,
        enabled BIT NOT NULL CONSTRAINT DF_PayRule_enabled DEFAULT 1,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_PayRule_created DEFAULT SYSUTCDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_PayRule_updated DEFAULT SYSUTCDATETIME()
      );
      CREATE INDEX IX_PaymentReminderRules_user ON dbo.PaymentReminderRules (userId);
    END

    IF COL_LENGTH(N'dbo.PaymentSubscriptions', N'accountId') IS NULL
    BEGIN
      ALTER TABLE dbo.PaymentSubscriptions ADD accountId UNIQUEIDENTIFIER NULL;
    END
  `);
}

type SubscriptionRow = {
  id: string;
  name: string;
  provider: string;
  accountRef: string;
  category: string;
  schedule: string;
  amount: number;
  currencyCode: string;
  nextDueDate: string;
  autopay: boolean;
  featured: boolean;
  reminderEnabled: boolean;
  reminderDaysBefore: number;
  reminderInApp: boolean;
  reminderEmail: boolean;
  status: string;
  notes: string;
  accountId: string;
};

function mapSubscription(row: Record<string, unknown>): SubscriptionRow {
  return {
    id: String(row.id).toLowerCase(),
    name: str(row.name, 160),
    provider: str(row.provider, 160),
    accountRef: str(row.accountRef, 80),
    category: str(row.category, 40) || 'subscription',
    schedule: str(row.schedule, 20) || 'monthly',
    amount: money(row.amount),
    currencyCode: str(row.currencyCode, 16).toUpperCase() || 'INR',
    nextDueDate: isoDate(row.nextDueDate),
    autopay: Boolean(row.autopay),
    featured: Boolean(row.featured),
    reminderEnabled: Boolean(row.reminderEnabled),
    reminderDaysBefore: Math.max(0, Math.round(num(row.reminderDaysBefore, 3))),
    reminderInApp: Boolean(row.reminderInApp),
    reminderEmail: Boolean(row.reminderEmail),
    status: str(row.status, 20) || 'active',
    notes: str(row.notes, 500),
    accountId: row.accountId ? String(row.accountId).toLowerCase() : '',
  };
}

function readSubscription(body: unknown) {
  const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (!raw) return null;
  const name = str(raw.name, 160);
  const amount = money(raw.amount);
  const nextDueDate = isoDate(raw.nextDueDate);
  const currencyCode = str(raw.currencyCode, 16).toUpperCase();
  if (!name || !(amount > 0) || !nextDueDate || !currencyCode) return null;
  const category = str(raw.category, 40).toLowerCase();
  const schedule = str(raw.schedule, 20).toLowerCase();
  const status = str(raw.status, 20).toLowerCase();
  return {
    name,
    provider: str(raw.provider, 160),
    accountRef: str(raw.accountRef, 80),
    category: CATEGORIES.has(category) ? category : 'subscription',
    schedule: SCHEDULES.has(schedule) ? schedule : 'monthly',
    amount,
    currencyCode,
    nextDueDate,
    autopay: bool(raw.autopay),
    featured: bool(raw.featured),
    reminderEnabled: raw.reminderEnabled == null ? true : bool(raw.reminderEnabled),
    reminderDaysBefore: Math.min(60, Math.max(0, Math.round(num(raw.reminderDaysBefore, 3)))),
    reminderInApp: raw.reminderInApp == null ? true : bool(raw.reminderInApp),
    reminderEmail: bool(raw.reminderEmail),
    status: STATUSES.has(status) ? status : 'active',
    notes: str(raw.notes, 500),
  };
}

async function loadSubscriptions(pool: sql.ConnectionPool, userId: number): Promise<SubscriptionRow[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, name, provider, accountRef, category, schedule, amount, currencyCode, nextDueDate,
           autopay, featured, reminderEnabled, reminderDaysBefore, reminderInApp, reminderEmail, status, notes, accountId
    FROM dbo.PaymentSubscriptions
    WHERE userId = @userId AND deletedAt IS NULL
    ORDER BY featured DESC, nextDueDate ASC, name ASC
  `);
  return (result.recordset || []).map((row: Record<string, unknown>) => mapSubscription(row));
}

export async function ensureOpenPaymentCharges(pool: sql.ConnectionPool, userId?: number): Promise<void> {
  await ensurePaymentSchema(pool);
  if (userId) {
    const subscriptions = await loadSubscriptions(pool, userId);
    await syncCharges(pool, userId, subscriptions);
    return;
  }
  const users = await pool.request().query(`
    SELECT DISTINCT userId FROM dbo.PaymentSubscriptions WHERE deletedAt IS NULL
  `);
  for (const row of users.recordset || []) {
    const id = Number(row.userId);
    if (!id) continue;
    const subscriptions = await loadSubscriptions(pool, id);
    await syncCharges(pool, id, subscriptions);
  }
}

async function syncCharges(pool: sql.ConnectionPool, userId: number, subscriptions: SubscriptionRow[]) {
  const today = todayIso();
  for (const sub of subscriptions) {
    if (sub.status !== 'active') continue;
    const open = await pool
      .request()
      .input('userId', sql.Int, userId)
      .input('subscriptionId', sql.UniqueIdentifier, sub.id)
      .query(`
        SELECT TOP 1 id, dueDate, snoozedUntil, status
        FROM dbo.PaymentCharges
        WHERE userId = @userId AND subscriptionId = @subscriptionId AND status <> N'paid'
        ORDER BY dueDate ASC
      `);
    const row = open.recordset?.[0];
    if (!row) {
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, randomUUID())
        .input('userId', sql.Int, userId)
        .input('subscriptionId', sql.UniqueIdentifier, sub.id)
        .input('dueDate', sql.Date, sub.nextDueDate)
        .input('amount', sql.Decimal(18, 2), sub.amount)
        .input('currencyCode', sql.NVarChar(16), sub.currencyCode)
        .input('status', sql.NVarChar(20), chargeStatus(sub.nextDueDate, today, ''))
        .query(`
          INSERT INTO dbo.PaymentCharges (id, userId, subscriptionId, dueDate, amount, currencyCode, status)
          VALUES (@id, @userId, @subscriptionId, @dueDate, @amount, @currencyCode, @status)
        `);
      continue;
    }
    const dueDate = isoDate(row.dueDate);
    const snoozedUntil = isoDate(row.snoozedUntil);
    const status = chargeStatus(dueDate, today, snoozedUntil);
    if (status !== str(row.status, 20)) {
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, String(row.id))
        .input('status', sql.NVarChar(20), status)
        .query(`UPDATE dbo.PaymentCharges SET status = @status, updatedAt = SYSUTCDATETIME() WHERE id = @id`);
    }
  }
}

async function ensureDefaultRule(pool: sql.ConnectionPool, userId: number) {
  const existing = await pool
    .request()
    .input('userId', sql.Int, userId)
    .query(`SELECT TOP 1 id FROM dbo.PaymentReminderRules WHERE userId = @userId`);
  if (existing.recordset?.length) return;
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, randomUUID())
    .input('userId', sql.Int, userId)
    .query(`
      INSERT INTO dbo.PaymentReminderRules (id, userId, name, daysBefore, channelInApp, channelEmail, enabled)
      VALUES (@id, @userId, N'Bill due reminder', 3, 1, 0, 1)
    `);
}

async function accountStillExists(pool: sql.ConnectionPool, userId: number, accountId: string): Promise<boolean> {
  if (!accountId) return false;
  const result = await pool
    .request()
    .input('id', sql.UniqueIdentifier, accountId)
    .input('userId', sql.Int, userId)
    .query(`SELECT TOP 1 id FROM dbo.Accounts WHERE id = @id AND userId = @userId`);
  return Boolean(result.recordset?.length);
}

async function insertSubscriptionAccount(
  pool: sql.ConnectionPool,
  userId: number,
  subscriptionId: string,
  name: string,
  currencyCode: string
): Promise<string> {
  const inserted = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('name', sql.NVarChar, name.slice(0, 160))
    .input('currencyCode', sql.NVarChar, currencyCode || 'INR')
    .input('externalId', sql.NVarChar, `subscription:${subscriptionId}`)
    .query(`
      INSERT INTO dbo.Accounts (
        id, userId, name, [type], accountCategory, currencyCode,
        initialBalance, refInitialBalance, currentBalance, refCurrentBalance,
        creditLimit, refCreditLimit, defaultPaymentType, externalUrl, logoIcon,
        externalId, externalData, status, excludeFromStats
      )
      OUTPUT INSERTED.id
      VALUES (
        NEWID(), @userId, @name, N'Subscription', N'Everyday money', @currencyCode,
        0, 0, 0, 0,
        0, 0, N'none', NULL, N'receipt',
        @externalId, NULL, N'active', 0
      )
    `);
  return String(inserted.recordset?.[0]?.id || '').toLowerCase();
}

async function ensureSubscriptionAccount(
  pool: sql.ConnectionPool,
  userId: number,
  subscription: SubscriptionRow
): Promise<string> {
  if (subscription.accountId && (await accountStillExists(pool, userId, subscription.accountId))) {
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, subscription.accountId)
      .input('userId', sql.Int, userId)
      .input('name', sql.NVarChar, subscription.name)
      .input('currencyCode', sql.NVarChar, subscription.currencyCode || 'INR')
      .query(`
        UPDATE dbo.Accounts
        SET name = @name, currencyCode = @currencyCode
        WHERE id = @id AND userId = @userId
      `);
    return subscription.accountId;
  }
  const accountId = await insertSubscriptionAccount(
    pool,
    userId,
    subscription.id,
    subscription.name,
    subscription.currencyCode
  );
  if (!accountId) return '';
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, subscription.id)
    .input('userId', sql.Int, userId)
    .input('accountId', sql.UniqueIdentifier, accountId)
    .query(`
      UPDATE dbo.PaymentSubscriptions
      SET accountId = @accountId, updatedAt = SYSUTCDATETIME()
      WHERE id = @id AND userId = @userId
    `);
  subscription.accountId = accountId;
  return accountId;
}

async function loadOverview(pool: sql.ConnectionPool, userId: number) {
  await ensureDefaultRule(pool, userId);
  const subscriptions = await loadSubscriptions(pool, userId);
  for (const subscription of subscriptions) {
    await ensureSubscriptionAccount(pool, userId, subscription);
  }
  await syncCharges(pool, userId, subscriptions);

  const charges = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT c.id, c.subscriptionId, c.dueDate, c.amount, c.currencyCode, c.status, c.snoozedUntil, c.paidAt,
           s.name, s.provider, s.category, s.reminderEnabled, s.reminderDaysBefore, s.reminderInApp, s.reminderEmail
    FROM dbo.PaymentCharges c
    INNER JOIN dbo.PaymentSubscriptions s ON s.id = c.subscriptionId
    WHERE c.userId = @userId AND s.deletedAt IS NULL AND c.status <> N'paid'
    ORDER BY c.dueDate ASC
  `);

  const payments = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT TOP 200 p.id, p.subscriptionId, p.chargeId, p.amount, p.currencyCode, p.paidAmount, p.paidCurrencyCode,
           p.paidAt, p.note, s.name, s.category
    FROM dbo.PaymentRecords p
    INNER JOIN dbo.PaymentSubscriptions s ON s.id = p.subscriptionId
    WHERE p.userId = @userId AND s.deletedAt IS NULL
    ORDER BY p.paidAt DESC
  `);

  const rules = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, name, daysBefore, channelInApp, channelEmail, enabled
    FROM dbo.PaymentReminderRules
    WHERE userId = @userId
    ORDER BY createdAt ASC
  `);

  return {
    subscriptions,
    charges: (charges.recordset || []).map((row: Record<string, unknown>) => ({
      id: String(row.id).toLowerCase(),
      subscriptionId: String(row.subscriptionId).toLowerCase(),
      dueDate: isoDate(row.dueDate),
      amount: money(row.amount),
      currencyCode: str(row.currencyCode, 16).toUpperCase(),
      status: str(row.status, 20),
      snoozedUntil: isoDate(row.snoozedUntil),
      name: str(row.name, 160),
      provider: str(row.provider, 160),
      category: str(row.category, 40),
      reminderEnabled: Boolean(row.reminderEnabled),
      reminderDaysBefore: Math.max(0, Math.round(num(row.reminderDaysBefore, 3))),
      reminderInApp: Boolean(row.reminderInApp),
      reminderEmail: Boolean(row.reminderEmail),
    })),
    payments: (payments.recordset || []).map((row: Record<string, unknown>) => ({
      id: String(row.id).toLowerCase(),
      subscriptionId: String(row.subscriptionId).toLowerCase(),
      chargeId: row.chargeId ? String(row.chargeId).toLowerCase() : '',
      amount: money(row.amount),
      currencyCode: str(row.currencyCode, 16).toUpperCase(),
      paidAmount: money(row.paidAmount),
      paidCurrencyCode: str(row.paidCurrencyCode, 16).toUpperCase(),
      paidAt: isoDateTime(row.paidAt),
      note: str(row.note, 500),
      name: str(row.name, 160),
      category: str(row.category, 40),
    })),
    rules: (rules.recordset || []).map((row: Record<string, unknown>) => ({
      id: String(row.id).toLowerCase(),
      name: str(row.name, 120),
      daysBefore: Math.max(0, Math.round(num(row.daysBefore, 3))),
      channelInApp: Boolean(row.channelInApp),
      channelEmail: Boolean(row.channelEmail),
      enabled: Boolean(row.enabled),
    })),
  };
}

export function registerPaymentRoutes(app: Express) {
  app.get('/api/payments', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensurePaymentSchema(pool);
      const overview = await loadOverview(pool, user.id);
      void import('./notificationJobs.js')
        .then(({ scanUserNotifications }) => scanUserNotifications(user.id))
        .catch((error) => console.error('[notify-payments]', error instanceof Error ? error.message : error));
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load payments.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/payments/subscriptions', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const body = readSubscription(req.body);
      if (!body) return res.status(400).json({ ok: false, message: 'Name, amount, currency, and due date are required.' });
      const pool = await getPool();
      await ensurePaymentSchema(pool);
      const id = randomUUID();
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .input('name', sql.NVarChar(160), body.name)
        .input('provider', sql.NVarChar(160), body.provider || null)
        .input('accountRef', sql.NVarChar(80), body.accountRef || null)
        .input('category', sql.NVarChar(40), body.category)
        .input('schedule', sql.NVarChar(20), body.schedule)
        .input('amount', sql.Decimal(18, 2), body.amount)
        .input('currencyCode', sql.NVarChar(16), body.currencyCode)
        .input('nextDueDate', sql.Date, body.nextDueDate)
        .input('autopay', sql.Bit, body.autopay)
        .input('featured', sql.Bit, body.featured)
        .input('reminderEnabled', sql.Bit, body.reminderEnabled)
        .input('reminderDaysBefore', sql.Int, body.reminderDaysBefore)
        .input('reminderInApp', sql.Bit, body.reminderInApp)
        .input('reminderEmail', sql.Bit, body.reminderEmail)
        .input('status', sql.NVarChar(20), body.status)
        .input('notes', sql.NVarChar(500), body.notes || null)
        .query(`
          INSERT INTO dbo.PaymentSubscriptions (
            id, userId, name, provider, accountRef, category, schedule, amount, currencyCode, nextDueDate,
            autopay, featured, reminderEnabled, reminderDaysBefore, reminderInApp, reminderEmail, status, notes
          ) VALUES (
            @id, @userId, @name, @provider, @accountRef, @category, @schedule, @amount, @currencyCode, @nextDueDate,
            @autopay, @featured, @reminderEnabled, @reminderDaysBefore, @reminderInApp, @reminderEmail, @status, @notes
          )
        `);
      const accountId = await insertSubscriptionAccount(pool, user.id, id, body.name, body.currencyCode);
      if (!accountId) throw new Error('Unable to create subscription account.');
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .input('accountId', sql.UniqueIdentifier, accountId)
        .query(`
          UPDATE dbo.PaymentSubscriptions
          SET accountId = @accountId, updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId
        `);
      const overview = await loadOverview(pool, user.id);
      void import('./notificationJobs.js')
        .then(({ notifySubscriptionAdded, scanUserNotifications }) =>
          notifySubscriptionAdded(user.id, {
            id,
            name: body.name,
            nextDueDate: body.nextDueDate,
            category: body.category,
          }).then(() => scanUserNotifications(user.id, true))
        )
        .catch((error) => console.error('[notify-subscription]', error instanceof Error ? error.message : error));
      return res.json({ ok: true, id, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save subscription.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/payments/subscriptions/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const body = readSubscription(req.body);
      if (!body) return res.status(400).json({ ok: false, message: 'Name, amount, currency, and due date are required.' });
      const pool = await getPool();
      await ensurePaymentSchema(pool);
      const updated = await pool
        .request()
        .input('id', sql.UniqueIdentifier, String(req.params.id))
        .input('userId', sql.Int, user.id)
        .input('name', sql.NVarChar(160), body.name)
        .input('provider', sql.NVarChar(160), body.provider || null)
        .input('accountRef', sql.NVarChar(80), body.accountRef || null)
        .input('category', sql.NVarChar(40), body.category)
        .input('schedule', sql.NVarChar(20), body.schedule)
        .input('amount', sql.Decimal(18, 2), body.amount)
        .input('currencyCode', sql.NVarChar(16), body.currencyCode)
        .input('nextDueDate', sql.Date, body.nextDueDate)
        .input('autopay', sql.Bit, body.autopay)
        .input('featured', sql.Bit, body.featured)
        .input('reminderEnabled', sql.Bit, body.reminderEnabled)
        .input('reminderDaysBefore', sql.Int, body.reminderDaysBefore)
        .input('reminderInApp', sql.Bit, body.reminderInApp)
        .input('reminderEmail', sql.Bit, body.reminderEmail)
        .input('status', sql.NVarChar(20), body.status)
        .input('notes', sql.NVarChar(500), body.notes || null)
        .query(`
          UPDATE dbo.PaymentSubscriptions
          SET name = @name, provider = @provider, accountRef = @accountRef, category = @category, schedule = @schedule,
              amount = @amount, currencyCode = @currencyCode, nextDueDate = @nextDueDate, autopay = @autopay,
              featured = @featured, reminderEnabled = @reminderEnabled, reminderDaysBefore = @reminderDaysBefore,
              reminderInApp = @reminderInApp, reminderEmail = @reminderEmail, status = @status, notes = @notes,
              updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      if (!updated.rowsAffected?.[0]) return res.status(404).json({ ok: false, message: 'Subscription not found.' });
      await pool
        .request()
        .input('subscriptionId', sql.UniqueIdentifier, String(req.params.id))
        .input('userId', sql.Int, user.id)
        .input('amount', sql.Decimal(18, 2), body.amount)
        .input('currencyCode', sql.NVarChar(16), body.currencyCode)
        .input('dueDate', sql.Date, body.nextDueDate)
        .query(`
          UPDATE dbo.PaymentCharges
          SET amount = @amount, currencyCode = @currencyCode, dueDate = @dueDate, updatedAt = SYSUTCDATETIME()
          WHERE subscriptionId = @subscriptionId AND userId = @userId AND status <> N'paid'
        `);
      const overview = await loadOverview(pool, user.id);
      void import('./notificationJobs.js')
        .then(({ scanUserNotifications }) => scanUserNotifications(user.id, true))
        .catch((error) => console.error('[notify-subscription]', error instanceof Error ? error.message : error));
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update subscription.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/payments/subscriptions/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensurePaymentSchema(pool);
      const updated = await pool
        .request()
        .input('id', sql.UniqueIdentifier, String(req.params.id))
        .input('userId', sql.Int, user.id)
        .query(`
          UPDATE dbo.PaymentSubscriptions
          SET deletedAt = SYSUTCDATETIME(), status = N'cancelled', updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      if (!updated.rowsAffected?.[0]) return res.status(404).json({ ok: false, message: 'Subscription not found.' });
      void import('./notificationDispatch.js')
        .then(({ notifyUser }) =>
          notifyUser({
            userId: user.id,
            type: 'payment_reminders',
            title: 'Subscription ended',
            message: 'A payment or subscription was cancelled and will not create new bills.',
            eventKey: `subscription-ended:${String(req.params.id).toLowerCase()}`,
            href: '/payments',
          })
        )
        .catch((error) => console.error('[notify-subscription]', error instanceof Error ? error.message : error));
      const overview = await loadOverview(pool, user.id);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to remove subscription.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/payments/subscriptions/:id/pay', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensurePaymentSchema(pool);
      const subResult = await pool
        .request()
        .input('id', sql.UniqueIdentifier, String(req.params.id))
        .input('userId', sql.Int, user.id)
        .query(`
          SELECT id, schedule, amount, currencyCode, nextDueDate, status
          FROM dbo.PaymentSubscriptions
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      const sub = subResult.recordset?.[0];
      if (!sub) return res.status(404).json({ ok: false, message: 'Subscription not found.' });

      const chargeResult = await pool
        .request()
        .input('subscriptionId', sql.UniqueIdentifier, String(req.params.id))
        .input('userId', sql.Int, user.id)
        .query(`
          SELECT TOP 1 id, dueDate, amount, currencyCode
          FROM dbo.PaymentCharges
          WHERE subscriptionId = @subscriptionId AND userId = @userId AND status <> N'paid'
          ORDER BY dueDate ASC
        `);
      const charge = chargeResult.recordset?.[0];
      if (!charge) return res.status(400).json({ ok: false, message: 'No open bill to pay.' });

      const paidCurrencyCode = str(req.body?.paidCurrencyCode, 16).toUpperCase() || str(charge.currencyCode, 16).toUpperCase();
      const paidAmount = money(req.body?.paidAmount, money(charge.amount));
      if (!(paidAmount > 0) || !paidCurrencyCode) {
        return res.status(400).json({ ok: false, message: 'Payment amount and currency are required.' });
      }

      const paymentId = randomUUID();
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, paymentId)
        .input('userId', sql.Int, user.id)
        .input('subscriptionId', sql.UniqueIdentifier, String(req.params.id))
        .input('chargeId', sql.UniqueIdentifier, String(charge.id))
        .input('amount', sql.Decimal(18, 2), money(charge.amount))
        .input('currencyCode', sql.NVarChar(16), str(charge.currencyCode, 16).toUpperCase())
        .input('paidAmount', sql.Decimal(18, 2), paidAmount)
        .input('paidCurrencyCode', sql.NVarChar(16), paidCurrencyCode)
        .input('note', sql.NVarChar(500), str(req.body?.note, 500) || null)
        .query(`
          INSERT INTO dbo.PaymentRecords (
            id, userId, subscriptionId, chargeId, amount, currencyCode, paidAmount, paidCurrencyCode, note
          ) VALUES (
            @id, @userId, @subscriptionId, @chargeId, @amount, @currencyCode, @paidAmount, @paidCurrencyCode, @note
          )
        `);

      await pool
        .request()
        .input('id', sql.UniqueIdentifier, String(charge.id))
        .query(`
          UPDATE dbo.PaymentCharges
          SET status = N'paid', paidAt = SYSUTCDATETIME(), snoozedUntil = NULL, updatedAt = SYSUTCDATETIME()
          WHERE id = @id
        `);

      const nextDue = nextDueAfter(isoDate(charge.dueDate) || isoDate(sub.nextDueDate), str(sub.schedule, 20));
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, String(req.params.id))
        .input('nextDueDate', sql.Date, nextDue)
        .query(`
          UPDATE dbo.PaymentSubscriptions
          SET nextDueDate = @nextDueDate, updatedAt = SYSUTCDATETIME()
          WHERE id = @id
        `);

      const overview = await loadOverview(pool, user.id);
      return res.json({ ok: true, paymentId, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to record payment.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/payments/charges/:id/snooze', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensurePaymentSchema(pool);
      const until = addDays(todayIso(), Math.min(14, Math.max(1, Math.round(num(req.body?.days, 1)))));
      const updated = await pool
        .request()
        .input('id', sql.UniqueIdentifier, String(req.params.id))
        .input('userId', sql.Int, user.id)
        .input('snoozedUntil', sql.Date, until)
        .query(`
          UPDATE dbo.PaymentCharges
          SET status = N'snoozed', snoozedUntil = @snoozedUntil, updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId AND status <> N'paid'
        `);
      if (!updated.rowsAffected?.[0]) return res.status(404).json({ ok: false, message: 'Bill not found.' });
      const overview = await loadOverview(pool, user.id);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to snooze reminder.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/payments/reminder-rules', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const rules = Array.isArray(req.body?.rules) ? req.body.rules : [];
      const pool = await getPool();
      await ensurePaymentSchema(pool);
      await pool.request().input('userId', sql.Int, user.id).query(`DELETE FROM dbo.PaymentReminderRules WHERE userId = @userId`);
      for (const raw of rules.slice(0, 20)) {
        const name = str(raw?.name, 120);
        if (!name) continue;
        await pool
          .request()
          .input('id', sql.UniqueIdentifier, randomUUID())
          .input('userId', sql.Int, user.id)
          .input('name', sql.NVarChar(120), name)
          .input('daysBefore', sql.Int, Math.min(60, Math.max(0, Math.round(num(raw?.daysBefore, 3)))))
          .input('channelInApp', sql.Bit, raw?.channelInApp == null ? true : bool(raw.channelInApp))
          .input('channelEmail', sql.Bit, bool(raw?.channelEmail))
          .input('enabled', sql.Bit, raw?.enabled == null ? true : bool(raw.enabled))
          .query(`
            INSERT INTO dbo.PaymentReminderRules (id, userId, name, daysBefore, channelInApp, channelEmail, enabled)
            VALUES (@id, @userId, @name, @daysBefore, @channelInApp, @channelEmail, @enabled)
          `);
      }
      await ensureDefaultRule(pool, user.id);
      const overview = await loadOverview(pool, user.id);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save reminder rules.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
