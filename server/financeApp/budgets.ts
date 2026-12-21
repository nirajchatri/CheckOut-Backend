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

function bool(v: unknown): boolean {
  return Boolean(v);
}

function isoDate(v: unknown): string {
  const m = String(v || '').match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const d = v ? new Date(String(v)) : new Date();
  if (Number.isNaN(d.getTime())) {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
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

/** Stable uniqueidentifier for frontend string ids such as budget-… / line-…. */
function toGuid(id: string, salt: string): string {
  const raw = String(id || '').trim();
  if (isGuid(raw)) return raw.toLowerCase();
  const h = createHash('sha1').update(`${salt}:${raw}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function periodEnd(startIso: string, reset: string): string {
  const [y, m, d] = startIso.split('-').map(Number);
  const start = new Date(y, (m || 1) - 1, d || 1);
  const end = new Date(start);
  if (reset === 'weekly') end.setDate(end.getDate() + 6);
  else if (reset === 'yearly') {
    end.setFullYear(end.getFullYear() + 1);
    end.setDate(end.getDate() - 1);
  } else {
    end.setMonth(end.getMonth() + 1);
    end.setDate(end.getDate() - 1);
  }
  return `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;
}

type BudgetExtras = {
  frontendId: string;
  fundFromPool: boolean;
  keepReadyAtZero: boolean;
  smartPrefill: boolean;
  askQuestions: boolean;
  detail: string;
  housing?: string;
  transport?: string;
  hasPets?: boolean;
  eatOut?: string;
  subscriptions?: string;
  focusAreas?: string[];
  accountIds?: string[];
  note: string;
  rollover: string;
  reset: string;
  lines: Record<
    string,
    {
      frontendId: string;
      group: string;
      categories: string[];
      assigned: number;
      rollover?: string | null;
      coverOverspend?: boolean;
    }
  >;
  groupIds: Record<string, string>;
  periodIds: Record<string, string>;
};

export async function ensureBudgetSchema(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF COL_LENGTH(N'dbo.BudgetPlans', N'extrasJson') IS NULL
      ALTER TABLE dbo.BudgetPlans ADD extrasJson NVARCHAR(MAX) NULL;
    IF COL_LENGTH(N'dbo.BudgetPlans', N'frontendId') IS NULL
      ALTER TABLE dbo.BudgetPlans ADD frontendId NVARCHAR(64) NULL;
    IF COL_LENGTH(N'dbo.BudgetLines', N'frontendId') IS NULL
      ALTER TABLE dbo.BudgetLines ADD frontendId NVARCHAR(64) NULL;
    IF COL_LENGTH(N'dbo.BudgetLines', N'categoryIdsJson') IS NULL
      ALTER TABLE dbo.BudgetLines ADD categoryIdsJson NVARCHAR(MAX) NULL;
    IF COL_LENGTH(N'dbo.BudgetLines', N'groupName') IS NULL
      ALTER TABLE dbo.BudgetLines ADD groupName NVARCHAR(200) NULL;
  `);

  await pool.request().query(`
    ;WITH ranked AS (
      SELECT
        *,
        ROW_NUMBER() OVER (
          PARTITION BY id
          ORDER BY updatedAt DESC, createdAt DESC
        ) AS rn
      FROM dbo.BudgetPlans
    )
    DELETE FROM ranked WHERE rn > 1;

    IF NOT EXISTS (
      SELECT 1 FROM sys.indexes
      WHERE name = N'UX_BudgetPlans_id' AND object_id = OBJECT_ID(N'dbo.BudgetPlans')
    )
      CREATE UNIQUE INDEX UX_BudgetPlans_id ON dbo.BudgetPlans(id);
  `);
}

function sanitizeGoal(raw: unknown) {
  const o = asObj(raw);
  if (!o) return null;
  const frequency = str(o.frequency, 20) || 'monthly';
  const mode = o.mode === 'refill' ? 'refill' : 'budget_another';
  return {
    frequency,
    mode,
    amount: Math.max(0, num(o.amount)),
    stopAtBalance: bool(o.stopAtBalance),
  };
}

function sanitizeLine(raw: unknown) {
  const o = asObj(raw);
  if (!o) return null;
  const id = str(o.id, 64);
  const name = str(o.name, 200);
  if (!id || !name) return null;
  const periods: Record<string, { assigned: number; activity: number }> = {};
  const rawPeriods = asObj(o.periods);
  if (rawPeriods) {
    for (const [k, v] of Object.entries(rawPeriods)) {
      const snap = asObj(v);
      if (!snap) continue;
      const key = isoDate(k);
      periods[key] = { assigned: num(snap.assigned), activity: 0 };
    }
  }
  return {
    id,
    name,
    group: str(o.group, 200) || 'EVERYDAY',
    assigned: num(o.assigned),
    activity: 0,
    categories: Array.isArray(o.categories) ? o.categories.map((c) => str(c, 64)).filter(Boolean).slice(0, 80) : [],
    goal: sanitizeGoal(o.goal),
    rollover:
      o.rollover === 'surplus' || o.rollover === 'surplus_deficit' || o.rollover === 'fresh'
        ? o.rollover
        : null,
    coverOverspend: bool(o.coverOverspend),
    periods,
  };
}

function sanitizeBudget(raw: unknown, userId: number) {
  const o = asObj(raw);
  if (!o) return null;
  const id = str(o.id, 64);
  if (!id) return null;
  const reset = o.reset === 'weekly' || o.reset === 'yearly' ? o.reset : 'monthly';
  const rollover =
    o.rollover === 'surplus_deficit' || o.rollover === 'fresh' ? o.rollover : 'surplus';
  const detail = o.detail === 'compact' || o.detail === 'detailed' ? o.detail : 'balanced';
  const periodFlags: Record<string, { resetRollover?: boolean }> = {};
  const rawFlags = asObj(o.periodFlags);
  if (rawFlags) {
    for (const [k, v] of Object.entries(rawFlags)) {
      const f = asObj(v);
      periodFlags[isoDate(k)] = { resetRollover: Boolean(f?.resetRollover) };
    }
  }
  return {
    id,
    name: str(o.name, 200) || 'Budget',
    userId,
    reset,
    startsOn: isoDate(o.startsOn),
    accountIds: Array.isArray(o.accountIds)
      ? o.accountIds.map((x) => str(x, 64)).filter(Boolean).slice(0, 80)
      : [],
    rollover,
    fundFromPool: bool(o.fundFromPool),
    keepReadyAtZero: bool(o.keepReadyAtZero),
    smartPrefill: o.smartPrefill !== false,
    askQuestions: o.askQuestions !== false,
    detail,
    housing: str(o.housing, 40) || undefined,
    transport: str(o.transport, 40) || undefined,
    hasPets: o.hasPets == null ? undefined : bool(o.hasPets),
    eatOut: str(o.eatOut, 40) || undefined,
    subscriptions: str(o.subscriptions, 40) || undefined,
    focusAreas: Array.isArray(o.focusAreas) ? o.focusAreas.map((x) => str(x, 40)).filter(Boolean) : [],
    note: str(o.note, 1000),
    lines: Array.isArray(o.lines)
      ? o.lines.map(sanitizeLine).filter((l): l is NonNullable<ReturnType<typeof sanitizeLine>> => !!l).slice(0, 200)
      : [],
    periodFlags,
    createdAt: isoDateTime(o.createdAt),
    updatedAt: isoDateTime(o.updatedAt),
    trashedAt: o.trashedAt ? isoDateTime(o.trashedAt) : null,
  };
}

type SanitizedBudget = NonNullable<ReturnType<typeof sanitizeBudget>>;

async function deletePlanChildren(tx: sql.Transaction, planId: string) {
  const req = () => new sql.Request(tx).input('planId', sql.UniqueIdentifier, planId);
  await req().query(`
    DELETE a FROM dbo.BudgetAssignments a
    INNER JOIN dbo.BudgetPeriods p ON p.id = a.periodId
    WHERE p.planId = @planId
  `);
  await req().query(`
    DELETE n FROM dbo.BudgetLineNotes n
    INNER JOIN dbo.BudgetPeriods p ON p.id = n.periodId
    WHERE p.planId = @planId
  `);
  await req().query(`
    DELETE g FROM dbo.BudgetLineGoals g
    INNER JOIN dbo.BudgetLines l ON l.id = g.lineId
    WHERE l.planId = @planId
  `);
  await req().query(`
    DELETE c FROM dbo.BudgetLineCategories c
    INNER JOIN dbo.BudgetLines l ON l.id = c.lineId
    WHERE l.planId = @planId
  `);
  await req().query(`DELETE FROM dbo.BudgetLines WHERE planId = @planId`);
  await req().query(`DELETE FROM dbo.BudgetLineGroups WHERE planId = @planId`);
  await req().query(`DELETE FROM dbo.BudgetPeriods WHERE planId = @planId`);
  await req().query(`DELETE FROM dbo.BudgetPlanAccounts WHERE planId = @planId`);
}

async function saveBudgetPlan(
  pool: sql.ConnectionPool,
  userId: number,
  budget: SanitizedBudget
): Promise<void> {
  const planId = toGuid(budget.id, `plan:${userId}`);
  const extras: BudgetExtras = {
    frontendId: budget.id,
    fundFromPool: budget.fundFromPool,
    keepReadyAtZero: Boolean(budget.keepReadyAtZero),
    smartPrefill: budget.smartPrefill,
    askQuestions: budget.askQuestions,
    detail: budget.detail,
    housing: budget.housing,
    transport: budget.transport,
    hasPets: budget.hasPets,
    eatOut: budget.eatOut,
    subscriptions: budget.subscriptions,
    focusAreas: budget.focusAreas,
    accountIds: budget.accountIds,
    note: budget.note,
    rollover: budget.rollover,
    reset: budget.reset,
    lines: {},
    groupIds: {},
    periodIds: {},
  };

  const groupNames = [...new Set(budget.lines.map((l) => l.group || 'EVERYDAY'))];
  const periodKeys = new Set<string>([budget.startsOn]);
  for (const line of budget.lines) {
    for (const key of Object.keys(line.periods || {})) periodKeys.add(key);
  }
  for (const key of Object.keys(budget.periodFlags || {})) periodKeys.add(key);

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input('id', sql.UniqueIdentifier, planId)
      .input('userId', sql.Int, userId)
      .input('name', sql.NVarChar(200), budget.name)
      .input('type', sql.NVarChar(50), 'envelope')
      .input('currencyCode', sql.NVarChar(16), 'INR')
      .input('cadence', sql.NVarChar(20), budget.reset)
      .input('intervalN', sql.Int, 1)
      .input('anchorDate', sql.Date, budget.startsOn)
      .input('epochDate', sql.Date, budget.startsOn)
      .input('carryPolicy', sql.NVarChar(20), budget.rollover)
      .input('autoAttachAccounts', sql.Bit, 0)
      .input('poolFrom', sql.Date, budget.fundFromPool ? budget.startsOn : null)
      .input('zeroSum', sql.Bit, Boolean(budget.keepReadyAtZero))
      .input('createdAt', sql.DateTime2, new Date(budget.createdAt))
      .input('updatedAt', sql.DateTime2, new Date(budget.updatedAt))
      .input('deletedAt', sql.DateTime2, budget.trashedAt ? new Date(budget.trashedAt) : null)
      .input('ignoredCategoryIds', sql.NVarChar(sql.MAX), '[]')
      .input('frontendId', sql.NVarChar(64), budget.id)
      .input('extrasJson', sql.NVarChar(sql.MAX), JSON.stringify(extras))
      .query(`
        UPDATE dbo.BudgetPlans SET
          name = @name, type = @type, currencyCode = @currencyCode, cadence = @cadence,
          intervalN = @intervalN, anchorDate = @anchorDate, epochDate = @epochDate,
          carryPolicy = @carryPolicy, autoAttachAccounts = @autoAttachAccounts,
          poolFrom = @poolFrom, zeroSum = @zeroSum, updatedAt = @updatedAt,
          deletedAt = @deletedAt, ignoredCategoryIds = @ignoredCategoryIds,
          frontendId = @frontendId, extrasJson = @extrasJson
        WHERE id = @id AND userId = @userId;
        IF @@ROWCOUNT = 0
          INSERT INTO dbo.BudgetPlans (
            id, userId, name, type, currencyCode, cadence, intervalN, anchorDate, epochDate,
            carryPolicy, autoAttachAccounts, poolFrom, zeroSum, expectedIncome, createdAt, updatedAt,
            deletedAt, ignoredCategoryIds, frontendId, extrasJson
          ) VALUES (
            @id, @userId, @name, @type, @currencyCode, @cadence, @intervalN, @anchorDate, @epochDate,
            @carryPolicy, @autoAttachAccounts, @poolFrom, @zeroSum, NULL, @createdAt, @updatedAt,
            @deletedAt, @ignoredCategoryIds, @frontendId, @extrasJson
          );
      `);

    await deletePlanChildren(tx, planId);

    for (const accountId of budget.accountIds) {
      if (!isGuid(accountId)) continue;
      await new sql.Request(tx)
        .input('planId', sql.UniqueIdentifier, planId)
        .input('accountId', sql.UniqueIdentifier, accountId)
        .query(`INSERT INTO dbo.BudgetPlanAccounts (planId, accountId) VALUES (@planId, @accountId)`);
    }

    const groupIdByName = new Map<string, string>();
    let groupOrder = 0;
    for (const name of groupNames) {
      const groupId = toGuid(`${budget.id}:${name}`, `group:${userId}`);
      groupIdByName.set(name, groupId);
      extras.groupIds[name] = groupId;
      await new sql.Request(tx)
        .input('id', sql.UniqueIdentifier, groupId)
        .input('planId', sql.UniqueIdentifier, planId)
        .input('name', sql.NVarChar(200), name)
        .input('sortOrder', sql.Int, groupOrder++)
        .query(`
          INSERT INTO dbo.BudgetLineGroups (id, planId, name, sortOrder, createdAt, updatedAt)
          VALUES (@id, @planId, @name, @sortOrder, SYSDATETIME(), SYSDATETIME())
        `);
    }

    const periodIdByKey = new Map<string, string>();
    for (const key of [...periodKeys].sort()) {
      const periodId = toGuid(`${budget.id}:${key}`, `period:${userId}`);
      periodIdByKey.set(key, periodId);
      extras.periodIds[key] = periodId;
      const flags = budget.periodFlags?.[key];
      await new sql.Request(tx)
        .input('id', sql.UniqueIdentifier, periodId)
        .input('planId', sql.UniqueIdentifier, planId)
        .input('startDate', sql.Date, key)
        .input('endDate', sql.Date, periodEnd(key, budget.reset))
        .input('carryReset', sql.Bit, Boolean(flags?.resetRollover))
        .input('note', sql.NVarChar(sql.MAX), key === budget.startsOn ? budget.note : null)
        .query(`
          INSERT INTO dbo.BudgetPeriods (id, planId, startDate, endDate, createdAt, updatedAt, carryReset, note)
          VALUES (@id, @planId, @startDate, @endDate, SYSDATETIME(), SYSDATETIME(), @carryReset, @note)
        `);
    }

    let lineOrder = 0;
    for (const line of budget.lines) {
      const lineId = toGuid(line.id, `line:${userId}:${budget.id}`);
      extras.lines[keyId(lineId)] = {
        frontendId: line.id,
        group: line.group,
        categories: line.categories,
        assigned: line.assigned,
        rollover: line.rollover,
        coverOverspend: line.coverOverspend,
      };
      await new sql.Request(tx)
        .input('id', sql.UniqueIdentifier, lineId)
        .input('planId', sql.UniqueIdentifier, planId)
        .input('name', sql.NVarChar(200), line.name)
        .input('groupId', sql.UniqueIdentifier, groupIdByName.get(line.group) || null)
        .input('sortOrder', sql.Int, lineOrder++)
        .input('activeFrom', sql.Date, budget.startsOn)
        .input('archivedCategoryIds', sql.NVarChar(sql.MAX), '[]')
        .input('origin', sql.NVarChar(16), 'user')
        .input('frontendId', sql.NVarChar(64), line.id)
        .input('categoryIdsJson', sql.NVarChar(sql.MAX), JSON.stringify(line.categories))
        .input('groupName', sql.NVarChar(200), line.group)
        .query(`
          INSERT INTO dbo.BudgetLines (
            id, planId, name, groupId, sortOrder, activeFrom, activeUntil, archivedCategoryIds,
            origin, createdAt, updatedAt, frontendId, categoryIdsJson, groupName
          ) VALUES (
            @id, @planId, @name, @groupId, @sortOrder, @activeFrom, NULL, @archivedCategoryIds,
            @origin, SYSDATETIME(), SYSDATETIME(), @frontendId, @categoryIdsJson, @groupName
          )
        `);

      for (const categoryId of line.categories) {
        if (!isGuid(categoryId)) continue;
        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, toGuid(`${line.id}:${categoryId}`, `linecat:${userId}`))
          .input('lineId', sql.UniqueIdentifier, lineId)
          .input('categoryId', sql.UniqueIdentifier, categoryId)
          .input('fromDate', sql.Date, budget.startsOn)
          .query(`
            INSERT INTO dbo.BudgetLineCategories (id, lineId, categoryId, fromDate, untilDate, createdAt, updatedAt)
            VALUES (@id, @lineId, @categoryId, @fromDate, NULL, SYSDATETIME(), SYSDATETIME())
          `);
      }

      if (line.goal) {
        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, toGuid(`${line.id}:goal`, `goal:${userId}`))
          .input('lineId', sql.UniqueIdentifier, lineId)
          .input('frequency', sql.NVarChar(20), line.goal.frequency)
          .input('behavior', sql.NVarChar(20), line.goal.mode)
          .input('amount', sql.Decimal(18, 2), line.goal.amount)
          .input('stopAtBalance', sql.Decimal(18, 2), line.goal.stopAtBalance ? 1 : 0)
          .input('startPeriodStart', sql.Date, budget.startsOn)
          .query(`
            INSERT INTO dbo.BudgetLineGoals (
              id, lineId, frequency, behavior, amount, stopAtBalance, startPeriodStart, createdAt, updatedAt
            ) VALUES (
              @id, @lineId, @frequency, @behavior, @amount, @stopAtBalance, @startPeriodStart, SYSDATETIME(), SYSDATETIME()
            )
          `);
      }

      const assignedByPeriod = new Map<string, number>();
      assignedByPeriod.set(budget.startsOn, line.assigned);
      for (const [key, snap] of Object.entries(line.periods || {})) {
        assignedByPeriod.set(key, snap.assigned);
      }
      for (const [key, assigned] of assignedByPeriod) {
        const periodId = periodIdByKey.get(key);
        if (!periodId) continue;
        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, toGuid(`${line.id}:${key}`, `asg:${userId}`))
          .input('periodId', sql.UniqueIdentifier, periodId)
          .input('lineId', sql.UniqueIdentifier, lineId)
          .input('baselineAmount', sql.Decimal(18, 2), assigned)
          .input('carryPolicy', sql.NVarChar(20), line.rollover || budget.rollover)
          .input('autoCover', sql.Bit, Boolean(line.coverOverspend))
          .query(`
            INSERT INTO dbo.BudgetAssignments (
              id, periodId, lineId, baselineAmount, overrideAmount, carryPolicy, createdAt, updatedAt, autoCover
            ) VALUES (
              @id, @periodId, @lineId, @baselineAmount, NULL, @carryPolicy, SYSDATETIME(), SYSDATETIME(), @autoCover
            )
          `);
      }
    }

    await new sql.Request(tx)
      .input('id', sql.UniqueIdentifier, planId)
      .input('extrasJson', sql.NVarChar(sql.MAX), JSON.stringify(extras))
      .query(`UPDATE dbo.BudgetPlans SET extrasJson = @extrasJson WHERE id = @id`);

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

async function loadBudgetsForUser(pool: sql.ConnectionPool, userId: number) {
  const plans = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT * FROM dbo.BudgetPlans WHERE userId = @userId ORDER BY updatedAt DESC
  `);

  const out: SanitizedBudget[] = [];
  const seen = new Set<string>();
  for (const plan of plans.recordset || []) {
    const frontendKey = String(plan.frontendId || plan.id || '').toLowerCase();
    if (!frontendKey || seen.has(frontendKey)) continue;
    seen.add(frontendKey);
    const planId = String(plan.id);
    let extras: Partial<BudgetExtras> = {};
    try {
      extras = plan.extrasJson ? (JSON.parse(String(plan.extrasJson)) as BudgetExtras) : {};
    } catch {
      extras = {};
    }

    const accounts = await pool.request().input('planId', sql.UniqueIdentifier, planId).query(`
      SELECT accountId FROM dbo.BudgetPlanAccounts WHERE planId = @planId
    `);
    const groups = await pool.request().input('planId', sql.UniqueIdentifier, planId).query(`
      SELECT id, name FROM dbo.BudgetLineGroups WHERE planId = @planId ORDER BY sortOrder
    `);
    const groupName = new Map<string, string>(
      (groups.recordset || []).map((g: { id: string; name: string }) => [keyId(g.id), String(g.name)])
    );
    const lines = await pool.request().input('planId', sql.UniqueIdentifier, planId).query(`
      SELECT * FROM dbo.BudgetLines WHERE planId = @planId ORDER BY sortOrder
    `);
    const periods = await pool.request().input('planId', sql.UniqueIdentifier, planId).query(`
      SELECT id, startDate, carryReset, note FROM dbo.BudgetPeriods WHERE planId = @planId
    `);
    const periodKeyById = new Map<string, string>();
    const periodFlags: Record<string, { resetRollover?: boolean }> = {};
    let periodNote = '';
    for (const p of periods.recordset || []) {
      const key = isoDate(p.startDate);
      periodKeyById.set(keyId(p.id), key);
      if (p.carryReset) periodFlags[key] = { resetRollover: true };
      if (p.note) periodNote = String(p.note);
    }

    const lineRows = [];
    for (const line of lines.recordset || []) {
      const lineId = String(line.id);
      const meta = extras.lines?.[lineId] || extras.lines?.[keyId(lineId)];
      let categories: string[] = meta?.categories || [];
      if (!categories.length && line.categoryIdsJson) {
        try {
          const parsed = JSON.parse(String(line.categoryIdsJson));
          if (Array.isArray(parsed)) categories = parsed.map(String);
        } catch {
          categories = [];
        }
      }
      if (!categories.length) {
        const cats = await pool.request().input('lineId', sql.UniqueIdentifier, lineId).query(`
          SELECT categoryId FROM dbo.BudgetLineCategories WHERE lineId = @lineId
        `);
        categories = (cats.recordset || []).map((c: { categoryId: string }) => String(c.categoryId));
      }

      const goals = await pool.request().input('lineId', sql.UniqueIdentifier, lineId).query(`
        SELECT TOP 1 * FROM dbo.BudgetLineGoals WHERE lineId = @lineId ORDER BY updatedAt DESC
      `);
      const goalRow = goals.recordset?.[0];
      const assignments = await pool.request().input('lineId', sql.UniqueIdentifier, lineId).query(`
        SELECT periodId, baselineAmount, overrideAmount, carryPolicy, autoCover
        FROM dbo.BudgetAssignments WHERE lineId = @lineId
      `);
      const periodMap: Record<string, { assigned: number; activity: number }> = {};
      let assigned = meta?.assigned ?? 0;
      for (const a of assignments.recordset || []) {
        const key = periodKeyById.get(keyId(a.periodId));
        if (!key) continue;
        const amount = a.overrideAmount != null ? num(a.overrideAmount) : num(a.baselineAmount);
        periodMap[key] = { assigned: amount, activity: 0 };
        if (key === isoDate(plan.anchorDate)) assigned = amount;
      }

      const rollover =
        meta?.rollover === 'surplus' || meta?.rollover === 'surplus_deficit' || meta?.rollover === 'fresh'
          ? meta.rollover
          : null;

      lineRows.push({
        id: String(line.frontendId || meta?.frontendId || lineId),
        name: String(line.name),
        group: String(line.groupName || meta?.group || groupName.get(keyId(line.groupId)) || 'EVERYDAY'),
        assigned,
        activity: 0,
        categories,
        goal: goalRow
          ? {
              frequency: String(goalRow.frequency || 'monthly'),
              mode: goalRow.behavior === 'refill' ? 'refill' : 'budget_another',
              amount: num(goalRow.amount),
              stopAtBalance: num(goalRow.stopAtBalance) > 0,
            }
          : null,
        rollover,
        coverOverspend: Boolean(meta?.coverOverspend),
        periods: periodMap,
      });
    }

    const reset =
      extras.reset === 'weekly' || extras.reset === 'yearly' || plan.cadence === 'weekly' || plan.cadence === 'yearly'
        ? ((extras.reset || plan.cadence) as 'weekly' | 'yearly' | 'monthly')
        : 'monthly';
    const rollover =
      extras.rollover === 'surplus_deficit' || extras.rollover === 'fresh' || plan.carryPolicy === 'surplus_deficit' || plan.carryPolicy === 'fresh'
        ? ((extras.rollover || plan.carryPolicy) as 'surplus' | 'surplus_deficit' | 'fresh')
        : 'surplus';

    out.push({
      id: String(plan.frontendId || extras.frontendId || planId),
      name: String(plan.name || 'Budget'),
      userId,
      reset: reset === 'weekly' || reset === 'yearly' ? reset : 'monthly',
      startsOn: isoDate(plan.anchorDate),
      accountIds:
        Array.isArray(extras.accountIds) && extras.accountIds.length
          ? extras.accountIds.map(String)
          : (accounts.recordset || []).map((a: { accountId: string }) => String(a.accountId)),
      rollover: rollover === 'surplus_deficit' || rollover === 'fresh' ? rollover : 'surplus',
      fundFromPool: extras.fundFromPool ?? Boolean(plan.poolFrom),
      keepReadyAtZero: extras.keepReadyAtZero ?? Boolean(plan.zeroSum),
      smartPrefill: extras.smartPrefill !== false,
      askQuestions: extras.askQuestions !== false,
      detail: extras.detail === 'compact' || extras.detail === 'detailed' ? extras.detail : 'balanced',
      housing: extras.housing,
      transport: extras.transport,
      hasPets: extras.hasPets,
      eatOut: extras.eatOut,
      subscriptions: extras.subscriptions,
      focusAreas: extras.focusAreas || [],
      note: extras.note || periodNote || '',
      lines: lineRows,
      periodFlags,
      createdAt: isoDateTime(plan.createdAt),
      updatedAt: isoDateTime(plan.updatedAt),
      trashedAt: plan.deletedAt ? isoDateTime(plan.deletedAt) : null,
    });
  }
  return out;
}

async function saveBudgetsForUser(
  pool: sql.ConnectionPool,
  userId: number,
  budgets: SanitizedBudget[]
): Promise<void> {
  const keep = new Set(budgets.map((b) => toGuid(b.id, `plan:${userId}`).toLowerCase()));
  const existing = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id FROM dbo.BudgetPlans WHERE userId = @userId
  `);
  for (const row of existing.recordset || []) {
    const planId = String(row.id);
    if (keep.has(planId.toLowerCase())) continue;
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      await deletePlanChildren(tx, planId);
      await new sql.Request(tx)
        .input('id', sql.UniqueIdentifier, planId)
        .query(`DELETE FROM dbo.BudgetPlans WHERE id = @id`);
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
  for (const budget of budgets) {
    await saveBudgetPlan(pool, userId, budget);
  }
}

async function deleteBudgetForUser(
  pool: sql.ConnectionPool,
  userId: number,
  frontendId: string
): Promise<boolean> {
  const guid = toGuid(frontendId, `plan:${userId}`);
  const existing = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('frontendId', sql.NVarChar(64), frontendId)
    .input('id', sql.UniqueIdentifier, guid)
    .query(`
      SELECT DISTINCT id
      FROM dbo.BudgetPlans
      WHERE userId = @userId AND (frontendId = @frontendId OR id = @id)
    `);
  const ids = (existing.recordset || []).map((row: { id: string }) => String(row.id));
  if (!ids.length) return false;
  for (const planId of ids) {
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      await deletePlanChildren(tx, planId);
      await new sql.Request(tx)
        .input('id', sql.UniqueIdentifier, planId)
        .input('userId', sql.Int, userId)
        .query(`DELETE FROM dbo.BudgetPlans WHERE id = @id AND userId = @userId`);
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
  return true;
}

function readBudgetBody(body: unknown, userId: number) {
  const raw =
    body && typeof body === 'object' && 'budget' in (body as object)
      ? (body as { budget: unknown }).budget
      : body;
  return sanitizeBudget(raw, userId);
}

export function registerBudgetRoutes(app: Express) {
  app.get('/api/budgets', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureBudgetSchema(pool);
      const budgets = await loadBudgetsForUser(pool, user.id);
      return res.json({ ok: true, budgets });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load budgets.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/budgets/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureBudgetSchema(pool);
      const budgets = await loadBudgetsForUser(pool, user.id);
      const budget = budgets.find((b) => b.id === String(req.params.id));
      if (!budget) return res.status(404).json({ ok: false, message: 'Budget not found.' });
      return res.json({ ok: true, budget, budgets });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load budget.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/budgets', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const budget = readBudgetBody(req.body, user.id);
      if (!budget) return res.status(400).json({ ok: false, message: 'Valid budget required.' });
      const pool = await getPool();
      await ensureBudgetSchema(pool);
      await saveBudgetPlan(pool, user.id, budget);
      const budgets = await loadBudgetsForUser(pool, user.id);
      const saved = budgets.find((b) => b.id === budget.id) || budget;
      return res.status(201).json({ ok: true, budget: saved, budgets });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create budget.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/budgets/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const incoming = readBudgetBody(req.body, user.id);
      const id = String(req.params.id || '').trim();
      if (!incoming || !id) return res.status(400).json({ ok: false, message: 'Valid budget required.' });
      const budget = { ...incoming, id };
      const pool = await getPool();
      await ensureBudgetSchema(pool);
      const existing = await loadBudgetsForUser(pool, user.id);
      if (!existing.some((b) => b.id === id)) {
        return res.status(404).json({ ok: false, message: 'Budget not found.' });
      }
      await saveBudgetPlan(pool, user.id, budget);
      const budgets = await loadBudgetsForUser(pool, user.id);
      const saved = budgets.find((b) => b.id === id) || budget;
      return res.json({ ok: true, budget: saved, budgets });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update budget.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/budgets/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ ok: false, message: 'Budget id required.' });
      const pool = await getPool();
      await ensureBudgetSchema(pool);
      await deleteBudgetForUser(pool, user.id, id);
      const budgets = await loadBudgetsForUser(pool, user.id);
      return res.json({ ok: true, deleted: true, id, budgets });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete budget.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/budgets', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const incoming = Array.isArray(req.body?.budgets) ? req.body.budgets : req.body;
      if (!Array.isArray(incoming)) {
        return res.status(400).json({ ok: false, message: 'budgets array required.' });
      }
      const budgets = incoming
        .map((b: unknown) => sanitizeBudget(b, user.id))
        .filter((b): b is SanitizedBudget => !!b)
        .slice(0, 50);
      const pool = await getPool();
      await ensureBudgetSchema(pool);
      await saveBudgetsForUser(pool, user.id, budgets);
      const saved = await loadBudgetsForUser(pool, user.id);
      return res.json({ ok: true, budgets: saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save budgets.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
