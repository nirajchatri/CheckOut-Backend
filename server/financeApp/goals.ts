import { createHash } from 'crypto';
import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asObj(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  return raw as Record<string, unknown>;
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
  return Boolean(v);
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

function isGuid(id: string): boolean {
  return GUID_RE.test(id);
}

function keyId(id: unknown): string {
  return String(id || '')
    .replace(/[{}]/g, '')
    .trim()
    .toLowerCase();
}

function toGuid(id: string, salt: string): string {
  const raw = String(id || '').trim();
  if (isGuid(raw)) return raw.toLowerCase();
  const h = createHash('sha1').update(`${salt}:${raw}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const STATUSES = new Set(['active', 'paused', 'reached']);

function sanitizeShare(raw: unknown) {
  const o = asObj(raw);
  if (!o) return null;
  const accountId = str(o.accountId, 64);
  if (!accountId) return null;
  const mode = o.mode === 'amount' ? 'amount' : 'percent';
  const value = Math.max(0, num(o.value));
  return {
    accountId,
    mode,
    value: mode === 'percent' ? Math.min(100, money(value)) : money(value),
  };
}

function sanitizeGoal(raw: unknown, userId: number) {
  const o = asObj(raw);
  if (!o) return null;
  const id = str(o.id, 64);
  const name = str(o.name, 100);
  if (!id || !name) return null;
  const rawStatus = String(o.status) === 'archived' ? 'active' : String(o.status);
  const status = STATUSES.has(rawStatus) ? rawStatus : 'active';
  return {
    id,
    userId,
    name,
    targetAmount: Math.max(0, money(o.targetAmount)),
    currency: str(o.currency, 16) || 'INR',
    targetDate: isoDate(o.targetDate),
    accounts: Array.isArray(o.accounts)
      ? o.accounts.map(sanitizeShare).filter((s): s is NonNullable<ReturnType<typeof sanitizeShare>> => !!s).slice(0, 80)
      : [],
    setMonthlyAmount: bool(o.setMonthlyAmount),
    monthlyAmount: Math.max(0, money(o.monthlyAmount)),
    keepReachedDays: Math.max(0, Math.round(num(o.keepReachedDays, 30))),
    status,
    reachedAt: o.reachedAt ? isoDateTime(o.reachedAt) : null,
    achievedAmount: o.achievedAmount == null || o.achievedAmount === '' ? null : Math.max(0, money(o.achievedAmount)),
    createdAt: isoDateTime(o.createdAt),
    updatedAt: isoDateTime(o.updatedAt),
  };
}

type SanitizedGoal = NonNullable<ReturnType<typeof sanitizeGoal>>;

export async function ensureGoalSchema(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF COL_LENGTH(N'dbo.Goals', N'frontendId') IS NULL
      ALTER TABLE dbo.Goals ADD frontendId NVARCHAR(64) NULL;
    IF COL_LENGTH(N'dbo.Goals', N'extrasJson') IS NULL
      ALTER TABLE dbo.Goals ADD extrasJson NVARCHAR(MAX) NULL;
    IF COL_LENGTH(N'dbo.GoalAccounts', N'frontendAccountId') IS NULL
      ALTER TABLE dbo.GoalAccounts ADD frontendAccountId NVARCHAR(64) NULL;
    IF COL_LENGTH(N'dbo.GoalAccounts', N'shareMode') IS NULL
      ALTER TABLE dbo.GoalAccounts ADD shareMode NVARCHAR(16) NULL;
  `);

  await pool.request().query(`
    ;WITH ranked AS (
      SELECT
        *,
        ROW_NUMBER() OVER (
          PARTITION BY id
          ORDER BY updatedAt DESC, createdAt DESC
        ) AS rn
      FROM dbo.Goals
    )
    DELETE FROM ranked WHERE rn > 1;

    ;WITH rankedShares AS (
      SELECT
        *,
        ROW_NUMBER() OVER (
          PARTITION BY goalId, accountId
          ORDER BY CASE WHEN sharePercent IS NULL THEN 1 ELSE 0 END, sharePercent DESC
        ) AS rn
      FROM dbo.GoalAccounts
    )
    DELETE FROM rankedShares WHERE rn > 1;

    IF NOT EXISTS (
      SELECT 1 FROM sys.indexes
      WHERE name = N'UX_Goals_id' AND object_id = OBJECT_ID(N'dbo.Goals')
    )
      CREATE UNIQUE INDEX UX_Goals_id ON dbo.Goals(id);

    IF NOT EXISTS (
      SELECT 1 FROM sys.indexes
      WHERE name = N'UX_Goals_user_frontendId' AND object_id = OBJECT_ID(N'dbo.Goals')
    )
      CREATE UNIQUE INDEX UX_Goals_user_frontendId
        ON dbo.Goals(userId, frontendId)
        WHERE frontendId IS NOT NULL;

    IF NOT EXISTS (
      SELECT 1 FROM sys.indexes
      WHERE name = N'UX_GoalAccounts_goal_account' AND object_id = OBJECT_ID(N'dbo.GoalAccounts')
    )
      CREATE UNIQUE INDEX UX_GoalAccounts_goal_account ON dbo.GoalAccounts(goalId, accountId);
  `);
}

async function deleteGoalChildren(tx: sql.Transaction, goalId: string) {
  await new sql.Request(tx)
    .input('goalId', sql.UniqueIdentifier, goalId)
    .query(`DELETE FROM dbo.GoalAccounts WHERE goalId = @goalId`);
}

async function findGoalDbIds(
  pool: sql.ConnectionPool,
  userId: number,
  frontendId: string
): Promise<string[]> {
  const guid = toGuid(frontendId, `goal:${userId}`);
  const result = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('frontendId', sql.NVarChar(64), frontendId)
    .input('id', sql.UniqueIdentifier, guid)
    .query(`
      SELECT DISTINCT id
      FROM dbo.Goals
      WHERE userId = @userId AND (frontendId = @frontendId OR id = @id)
    `);
  return (result.recordset || []).map((row: { id: string }) => String(row.id));
}

async function deleteGoalForUser(
  pool: sql.ConnectionPool,
  userId: number,
  frontendId: string
): Promise<boolean> {
  const ids = await findGoalDbIds(pool, userId, frontendId);
  if (!ids.length) return false;
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    for (const goalId of ids) {
      await deleteGoalChildren(tx, goalId);
      await new sql.Request(tx)
        .input('id', sql.UniqueIdentifier, goalId)
        .input('userId', sql.Int, userId)
        .query(`DELETE FROM dbo.Goals WHERE id = @id AND userId = @userId`);
    }
    await new sql.Request(tx)
      .input('userId', sql.Int, userId)
      .input('frontendId', sql.NVarChar(64), frontendId)
      .query(`DELETE FROM dbo.Goals WHERE userId = @userId AND frontendId = @frontendId`);
    await tx.commit();
    return true;
  } catch (error) {
    try {
      await tx.rollback();
    } catch {
      /* ignore */
    }
    throw error;
  }
}

async function saveGoalRow(
  pool: sql.ConnectionPool,
  userId: number,
  goal: SanitizedGoal,
  sortOrder: number
): Promise<void> {
  const goalId = toGuid(goal.id, `goal:${userId}`);
  const extras = {
    frontendId: goal.id,
    setMonthlyAmount: goal.setMonthlyAmount,
    monthlyAmount: goal.monthlyAmount,
    accounts: goal.accounts,
  };

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input('id', sql.UniqueIdentifier, goalId)
      .input('userId', sql.Int, userId)
      .input('name', sql.NVarChar(100), goal.name)
      .input('currencyCode', sql.NVarChar(16), goal.currency)
      .input('targetAmount', sql.Decimal(18, 2), goal.targetAmount)
      .input('targetDate', sql.Date, goal.targetDate || null)
      .input('plannedMonthly', sql.Decimal(18, 2), goal.setMonthlyAmount ? goal.monthlyAmount : null)
      .input('status', sql.NVarChar(20), goal.status)
      .input('achievedAt', sql.DateTime2, goal.reachedAt ? new Date(goal.reachedAt) : null)
      .input(
        'achievedAmount',
        sql.Decimal(18, 2),
        goal.status === 'reached' ? goal.achievedAmount || goal.targetAmount : null
      )
      .input('sortOrder', sql.Int, sortOrder)
      .input('createdAt', sql.DateTime2, new Date(goal.createdAt))
      .input('updatedAt', sql.DateTime2, new Date(goal.updatedAt))
      .input('reachedHoldDays', sql.Int, goal.keepReachedDays)
      .input('frontendId', sql.NVarChar(64), goal.id)
      .input('extrasJson', sql.NVarChar(sql.MAX), JSON.stringify(extras))
      .query(`
        UPDATE dbo.Goals SET
          name = @name, currencyCode = @currencyCode, targetAmount = @targetAmount,
          targetDate = @targetDate, plannedMonthly = @plannedMonthly, status = @status,
          achievedAt = @achievedAt, achievedAmount = @achievedAmount, sortOrder = @sortOrder,
          updatedAt = @updatedAt, reachedHoldDays = @reachedHoldDays,
          frontendId = @frontendId, extrasJson = @extrasJson
        WHERE id = @id AND userId = @userId;
        IF @@ROWCOUNT = 0
          INSERT INTO dbo.Goals (
            id, userId, name, currencyCode, targetAmount, targetDate, plannedMonthly, status,
            achievedAt, achievedAmount, sortOrder, createdAt, updatedAt, reachedHoldDays,
            frontendId, extrasJson
          ) VALUES (
            @id, @userId, @name, @currencyCode, @targetAmount, @targetDate, @plannedMonthly, @status,
            @achievedAt, @achievedAmount, @sortOrder, @createdAt, @updatedAt, @reachedHoldDays,
            @frontendId, @extrasJson
          );
      `);

    await deleteGoalChildren(tx, goalId);

    let amountPos = 0;
    for (const share of goal.accounts) {
      if (!isGuid(share.accountId)) continue;
      await new sql.Request(tx)
        .input('goalId', sql.UniqueIdentifier, goalId)
        .input('accountId', sql.UniqueIdentifier, share.accountId)
        .input('sharePercent', sql.Decimal(5, 2), share.mode === 'percent' ? share.value : null)
        .input('fixedAmount', sql.Decimal(18, 2), share.mode === 'amount' ? share.value : null)
        .input('fixedPosition', sql.Int, share.mode === 'amount' ? amountPos++ : null)
        .input('frontendAccountId', sql.NVarChar(64), share.accountId)
        .input('shareMode', sql.NVarChar(16), share.mode)
        .query(`
          INSERT INTO dbo.GoalAccounts (
            goalId, accountId, sharePercent, fixedAmount, fixedPosition, frontendAccountId, shareMode
          ) VALUES (
            @goalId, @accountId, @sharePercent, @fixedAmount, @fixedPosition, @frontendAccountId, @shareMode
          )
        `);
    }

    await tx.commit();
  } catch (error) {
    try {
      await tx.rollback();
    } catch {
      /* ignore */
    }
    throw error;
  }
}

async function loadGoalsForUser(pool: sql.ConnectionPool, userId: number): Promise<SanitizedGoal[]> {
  const goals = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT * FROM dbo.Goals WHERE userId = @userId ORDER BY sortOrder, updatedAt DESC
  `);

  const out: SanitizedGoal[] = [];
  const seen = new Set<string>();
  for (const row of goals.recordset || []) {
    const frontendKey = String(row.frontendId || row.id || '').toLowerCase();
    if (!frontendKey || seen.has(frontendKey)) continue;
    seen.add(frontendKey);
    let extras: {
      frontendId?: string;
      setMonthlyAmount?: boolean;
      monthlyAmount?: number;
      accounts?: SanitizedGoal['accounts'];
    } = {};
    try {
      extras = row.extrasJson ? JSON.parse(String(row.extrasJson)) : {};
    } catch {
      extras = {};
    }

    let accounts = Array.isArray(extras.accounts) ? extras.accounts : [];
    if (!accounts.length) {
      const shares = await pool.request().input('goalId', sql.UniqueIdentifier, String(row.id)).query(`
        SELECT accountId, sharePercent, fixedAmount, frontendAccountId, shareMode, fixedPosition
        FROM dbo.GoalAccounts WHERE goalId = @goalId
        ORDER BY CASE WHEN fixedPosition IS NULL THEN 1 ELSE 0 END, fixedPosition
      `);
      accounts = (shares.recordset || []).map(
        (s: {
          accountId: string;
          sharePercent: number | null;
          fixedAmount: number | null;
          frontendAccountId?: string | null;
          shareMode?: string | null;
        }) => {
          const mode = s.shareMode === 'amount' || (s.fixedAmount != null && s.sharePercent == null) ? 'amount' : 'percent';
          return {
            accountId: String(s.frontendAccountId || s.accountId),
            mode,
            value: mode === 'amount' ? money(s.fixedAmount) : money(s.sharePercent ?? 100),
          };
        }
      );
    }

    const planned = row.plannedMonthly != null ? money(row.plannedMonthly) : 0;
    const setMonthlyAmount = extras.setMonthlyAmount ?? row.plannedMonthly != null;
    out.push({
      id: String(row.frontendId || extras.frontendId || row.id),
      userId,
      name: String(row.name || 'Goal'),
      targetAmount: money(row.targetAmount),
      currency: String(row.currencyCode || 'INR'),
      targetDate: isoDate(row.targetDate),
      accounts,
      setMonthlyAmount: Boolean(setMonthlyAmount),
      monthlyAmount: extras.monthlyAmount ?? planned,
      keepReachedDays: Math.max(0, Math.round(num(row.reachedHoldDays, 30))),
      status: (() => {
        const rawStatus = String(row.status) === 'archived' ? 'active' : String(row.status);
        return STATUSES.has(rawStatus) ? rawStatus : 'active';
      })(),
      reachedAt: row.achievedAt ? isoDateTime(row.achievedAt) : null,
      achievedAmount: row.achievedAmount != null ? money(row.achievedAmount) : null,
      createdAt: isoDateTime(row.createdAt),
      updatedAt: isoDateTime(row.updatedAt),
    });
  }
  return out;
}

async function saveGoalsForUser(
  pool: sql.ConnectionPool,
  userId: number,
  goals: SanitizedGoal[]
): Promise<void> {
  const keep = new Set(goals.map((g) => toGuid(g.id, `goal:${userId}`).toLowerCase()));
  const existing = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id FROM dbo.Goals WHERE userId = @userId
  `);
  for (const row of existing.recordset || []) {
    const goalId = String(row.id);
    if (keep.has(keyId(goalId))) continue;
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      await deleteGoalChildren(tx, goalId);
      await new sql.Request(tx)
        .input('id', sql.UniqueIdentifier, goalId)
        .query(`DELETE FROM dbo.Goals WHERE id = @id`);
      await tx.commit();
    } catch (error) {
      try {
        await tx.rollback();
      } catch {
        /* ignore */
      }
      throw error;
    }
  }
  let order = 0;
  for (const goal of goals) {
    await saveGoalRow(pool, userId, goal, order++);
  }
}

function readGoalBody(body: unknown, userId: number): SanitizedGoal | null {
  const raw = body && typeof body === 'object' && 'goal' in (body as object)
    ? (body as { goal: unknown }).goal
    : body;
  return sanitizeGoal(raw, userId);
}

export function registerGoalRoutes(app: Express) {
  app.get('/api/goals', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureGoalSchema(pool);
      const goals = await loadGoalsForUser(pool, user.id);
      void import('./notificationJobs.js')
        .then(({ scanUserNotifications }) => scanUserNotifications(user.id))
        .catch((error) => console.error('[notify-goal]', error instanceof Error ? error.message : error));
      return res.json({ ok: true, goals });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load goals.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/goals/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureGoalSchema(pool);
      const goals = await loadGoalsForUser(pool, user.id);
      const goal = goals.find((g) => g.id === String(req.params.id));
      if (!goal) return res.status(404).json({ ok: false, message: 'Goal not found.' });
      return res.json({ ok: true, goal, goals });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load goal.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/goals', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const goal = readGoalBody(req.body, user.id);
      if (!goal) return res.status(400).json({ ok: false, message: 'Valid goal required.' });
      const pool = await getPool();
      await ensureGoalSchema(pool);
      const existing = await loadGoalsForUser(pool, user.id);
      await saveGoalRow(pool, user.id, goal, existing.length);
      const goals = await loadGoalsForUser(pool, user.id);
      const saved = goals.find((g) => g.id === goal.id) || goal;
      void import('./notificationJobs.js')
        .then(({ notifyGoalAdded, scanUserNotifications }) =>
          notifyGoalAdded(user.id, saved).then(() => scanUserNotifications(user.id, true))
        )
        .catch((error) => console.error('[notify-goal]', error instanceof Error ? error.message : error));
      return res.status(201).json({ ok: true, goal: saved, goals });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create goal.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/goals/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const incoming = readGoalBody(req.body, user.id);
      const id = String(req.params.id || '').trim();
      if (!incoming || !id) return res.status(400).json({ ok: false, message: 'Valid goal required.' });
      const goal = { ...incoming, id };
      const pool = await getPool();
      await ensureGoalSchema(pool);
      const existing = await loadGoalsForUser(pool, user.id);
      const index = existing.findIndex((g) => g.id === id);
      if (index < 0) return res.status(404).json({ ok: false, message: 'Goal not found.' });
      await saveGoalRow(pool, user.id, goal, index);
      const goals = await loadGoalsForUser(pool, user.id);
      const saved = goals.find((g) => g.id === id) || goal;
      void import('./notificationJobs.js')
        .then(({ scanUserNotifications }) => scanUserNotifications(user.id, true))
        .catch((error) => console.error('[notify-goal]', error instanceof Error ? error.message : error));
      return res.json({ ok: true, goal: saved, goals });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update goal.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/goals/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ ok: false, message: 'Goal id required.' });
      const pool = await getPool();
      await ensureGoalSchema(pool);
      const removed = await deleteGoalForUser(pool, user.id, id);
      const goals = await loadGoalsForUser(pool, user.id);
      if (!removed && goals.some((g) => g.id === id)) {
        return res.status(500).json({ ok: false, message: 'Unable to delete goal.' });
      }
      return res.json({ ok: true, deleted: true, id, goals });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete goal.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/goals', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const incoming = Array.isArray(req.body?.goals) ? req.body.goals : req.body;
      if (!Array.isArray(incoming)) {
        return res.status(400).json({ ok: false, message: 'goals array required.' });
      }
      const goals = incoming
        .map((g: unknown) => sanitizeGoal(g, user.id))
        .filter((g): g is SanitizedGoal => !!g)
        .slice(0, 200);
      const pool = await getPool();
      await ensureGoalSchema(pool);
      const beforeIds = new Set((await loadGoalsForUser(pool, user.id)).map((goal) => goal.id));
      await saveGoalsForUser(pool, user.id, goals);
      const saved = await loadGoalsForUser(pool, user.id);
      void import('./notificationJobs.js')
        .then(async ({ notifyGoalAdded, scanUserNotifications }) => {
          for (const goal of saved) {
            if (!beforeIds.has(goal.id)) await notifyGoalAdded(user.id, goal);
          }
          await scanUserNotifications(user.id, true);
        })
        .catch((error) => console.error('[notify-goal]', error instanceof Error ? error.message : error));
      return res.json({ ok: true, goals: saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save goals.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
