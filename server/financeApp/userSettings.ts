import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

export async function ensureUserSettingsTable(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.UserSettings', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.UserSettings (
        userId INT NOT NULL,
        settings NVARCHAR(MAX) NOT NULL CONSTRAINT DF_UserSettings_settings DEFAULT N'{}',
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_UserSettings_created DEFAULT SYSDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_UserSettings_updated DEFAULT SYSDATETIME(),
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_UserSettings_id DEFAULT NEWSEQUENTIALID(),
        CONSTRAINT PK_UserSettings PRIMARY KEY (userId)
      );
    END
  `);
}

async function loadSettingsJson(
  pool: sql.ConnectionPool,
  userId: number
): Promise<Record<string, unknown>> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT settings FROM dbo.UserSettings WHERE userId = @userId
  `);
  const raw = result.recordset?.[0]?.settings;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function saveSettingsJson(
  pool: sql.ConnectionPool,
  userId: number,
  settings: Record<string, unknown>
): Promise<void> {
  const json = JSON.stringify(settings);
  await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('settings', sql.NVarChar(sql.MAX), json).query(`
      MERGE dbo.UserSettings AS target
      USING (SELECT @userId AS userId) AS source
        ON target.userId = source.userId
      WHEN MATCHED THEN UPDATE SET
        settings = @settings,
        updatedAt = SYSDATETIME()
      WHEN NOT MATCHED THEN INSERT (userId, settings, createdAt, updatedAt)
        VALUES (@userId, @settings, SYSDATETIME(), SYSDATETIME());
    `);
}

function asStringIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x).trim()).filter(Boolean).slice(0, 500);
}

function asBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === 'boolean') return raw;
  if (raw === 0 || raw === '0' || raw === 'false') return false;
  if (raw === 1 || raw === '1' || raw === 'true') return true;
  return fallback;
}

function asDay(raw: unknown, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(28, Math.max(1, Math.round(n)));
}

export type TransactionBudgetPrefs = {
  payCycleStartDay: number;
  includeCreditLimitInStats: boolean;
  savingsCategoryIds: string[];
  taxCategoryIds: string[];
  incomeCategoryIds: string[];
  matchCategoriesToTransactionType: boolean;
  showUpcomingTransactions: boolean;
  defaultPaymentType: string;
  optionalExternalUrl: boolean;
  optionalExternalReference: boolean;
  optionalLocation: boolean;
  optionalMapPicker: boolean;
  optionalOriginalAmount: boolean;
  defaultAccountId: string | null;
  iphoneShowBankConnectedAccounts: boolean;
  iphoneHiddenCategoryIds: string[];
};

export const DEFAULT_TX_BUDGET_PREFS: TransactionBudgetPrefs = {
  payCycleStartDay: 1,
  includeCreditLimitInStats: true,
  savingsCategoryIds: [],
  taxCategoryIds: [],
  incomeCategoryIds: [],
  matchCategoriesToTransactionType: true,
  showUpcomingTransactions: true,
  defaultPaymentType: 'credit_card',
  optionalExternalUrl: true,
  optionalExternalReference: true,
  optionalLocation: true,
  optionalMapPicker: true,
  optionalOriginalAmount: true,
  defaultAccountId: null,
  iphoneShowBankConnectedAccounts: false,
  iphoneHiddenCategoryIds: [],
};

function extractPrefs(all: Record<string, unknown>): TransactionBudgetPrefs {
  const optional =
    all.optionalFields && typeof all.optionalFields === 'object'
      ? (all.optionalFields as Record<string, unknown>)
      : {};
  const iphone =
    all.iphoneAddExpense && typeof all.iphoneAddExpense === 'object'
      ? (all.iphoneAddExpense as Record<string, unknown>)
      : {};

  return {
    payCycleStartDay: asDay(all.payCycleStartDay, DEFAULT_TX_BUDGET_PREFS.payCycleStartDay),
    includeCreditLimitInStats: asBool(
      all.includeCreditLimitInStats,
      DEFAULT_TX_BUDGET_PREFS.includeCreditLimitInStats
    ),
    savingsCategoryIds: asStringIds(all.savingsCategoryIds ?? all.countAsSavingsCategoryIds),
    taxCategoryIds: asStringIds(all.taxCategoryIds),
    incomeCategoryIds: asStringIds(all.incomeCategoryIds),
    matchCategoriesToTransactionType: asBool(
      all.matchCategoriesToTransactionType,
      DEFAULT_TX_BUDGET_PREFS.matchCategoriesToTransactionType
    ),
    showUpcomingTransactions: asBool(
      all.showUpcomingTransactions,
      DEFAULT_TX_BUDGET_PREFS.showUpcomingTransactions
    ),
    defaultPaymentType: String(
      all.defaultPaymentType || DEFAULT_TX_BUDGET_PREFS.defaultPaymentType
    ).slice(0, 64),
    optionalExternalUrl: asBool(
      optional.externalUrl ?? all.optionalExternalUrl,
      DEFAULT_TX_BUDGET_PREFS.optionalExternalUrl
    ),
    optionalExternalReference: asBool(
      optional.externalReference ?? all.optionalExternalReference,
      DEFAULT_TX_BUDGET_PREFS.optionalExternalReference
    ),
    optionalLocation: asBool(
      optional.location ?? all.optionalLocation,
      DEFAULT_TX_BUDGET_PREFS.optionalLocation
    ),
    optionalMapPicker: asBool(
      optional.mapPicker ?? all.optionalMapPicker,
      DEFAULT_TX_BUDGET_PREFS.optionalMapPicker
    ),
    optionalOriginalAmount: asBool(
      optional.originalAmount ?? all.optionalOriginalAmount,
      DEFAULT_TX_BUDGET_PREFS.optionalOriginalAmount
    ),
    defaultAccountId: all.defaultAccountId ? String(all.defaultAccountId).slice(0, 64) : null,
    iphoneShowBankConnectedAccounts: asBool(
      iphone.showBankConnectedAccounts ?? all.iphoneShowBankConnectedAccounts,
      DEFAULT_TX_BUDGET_PREFS.iphoneShowBankConnectedAccounts
    ),
    iphoneHiddenCategoryIds: asStringIds(
      iphone.hiddenCategoryIds ?? all.iphoneHiddenCategoryIds
    ),
  };
}

function mergePrefs(
  all: Record<string, unknown>,
  prefs: TransactionBudgetPrefs
): Record<string, unknown> {
  return {
    ...all,
    payCycleStartDay: prefs.payCycleStartDay,
    includeCreditLimitInStats: prefs.includeCreditLimitInStats,
    savingsCategoryIds: prefs.savingsCategoryIds,
    taxCategoryIds: prefs.taxCategoryIds,
    incomeCategoryIds: prefs.incomeCategoryIds,
    matchCategoriesToTransactionType: prefs.matchCategoriesToTransactionType,
    showUpcomingTransactions: prefs.showUpcomingTransactions,
    defaultPaymentType: prefs.defaultPaymentType,
    optionalFields: {
      externalUrl: prefs.optionalExternalUrl,
      externalReference: prefs.optionalExternalReference,
      location: prefs.optionalLocation,
      mapPicker: prefs.optionalMapPicker,
      originalAmount: prefs.optionalOriginalAmount,
    },
    defaultAccountId: prefs.defaultAccountId,
    iphoneAddExpense: {
      showBankConnectedAccounts: prefs.iphoneShowBankConnectedAccounts,
      hiddenCategoryIds: prefs.iphoneHiddenCategoryIds,
    },
  };
}

function sanitizeIncoming(raw: unknown): TransactionBudgetPrefs {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return extractPrefs({
    ...DEFAULT_TX_BUDGET_PREFS,
    ...body,
    optionalFields: {
      externalUrl: body.optionalExternalUrl,
      externalReference: body.optionalExternalReference,
      location: body.optionalLocation,
      mapPicker: body.optionalMapPicker,
      originalAmount: body.optionalOriginalAmount,
    },
    iphoneAddExpense: {
      showBankConnectedAccounts: body.iphoneShowBankConnectedAccounts,
      hiddenCategoryIds: body.iphoneHiddenCategoryIds,
    },
  });
}

export type BankSyncPrefs = {
  matchTransfersWithManualAccounts: boolean;
  importPendingBankTransactions: boolean;
  syncScheduleTime1: string;
  syncScheduleTime2: string;
};

export const DEFAULT_BANK_SYNC_PREFS: BankSyncPrefs = {
  matchTransfersWithManualAccounts: false,
  importPendingBankTransactions: false,
  syncScheduleTime1: '11:30',
  syncScheduleTime2: '23:30',
};

function asTimeHHMM(raw: unknown, fallback: string): string {
  const s = String(raw || '').trim();
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) return s;
  return fallback;
}

function extractBankSyncPrefs(all: Record<string, unknown>): BankSyncPrefs {
  const nested =
    all.bankSync && typeof all.bankSync === 'object'
      ? (all.bankSync as Record<string, unknown>)
      : {};
  return {
    matchTransfersWithManualAccounts: asBool(
      nested.matchTransfersWithManualAccounts ?? all.matchTransfersWithManualAccounts,
      DEFAULT_BANK_SYNC_PREFS.matchTransfersWithManualAccounts
    ),
    importPendingBankTransactions: asBool(
      nested.importPendingBankTransactions ?? all.importPendingBankTransactions,
      DEFAULT_BANK_SYNC_PREFS.importPendingBankTransactions
    ),
    syncScheduleTime1: asTimeHHMM(
      nested.syncScheduleTime1 ?? all.syncScheduleTime1,
      DEFAULT_BANK_SYNC_PREFS.syncScheduleTime1
    ),
    syncScheduleTime2: asTimeHHMM(
      nested.syncScheduleTime2 ?? all.syncScheduleTime2,
      DEFAULT_BANK_SYNC_PREFS.syncScheduleTime2
    ),
  };
}

function mergeBankSyncPrefs(
  all: Record<string, unknown>,
  prefs: BankSyncPrefs
): Record<string, unknown> {
  return {
    ...all,
    bankSync: {
      matchTransfersWithManualAccounts: prefs.matchTransfersWithManualAccounts,
      importPendingBankTransactions: prefs.importPendingBankTransactions,
      syncScheduleTime1: prefs.syncScheduleTime1,
      syncScheduleTime2: prefs.syncScheduleTime2,
    },
  };
}

function sanitizeBankSyncIncoming(raw: unknown): BankSyncPrefs {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return extractBankSyncPrefs({ ...DEFAULT_BANK_SYNC_PREFS, bankSync: body, ...body });
}

export type LinkedBankPrefs = {
  bankId: number | null;
  upiId: string;
  upiQrDataUrl: string;
};

export const DEFAULT_LINKED_BANK: LinkedBankPrefs = {
  bankId: null,
  upiId: '',
  upiQrDataUrl: '',
};

function extractLinkedBankPrefs(all: Record<string, unknown>): LinkedBankPrefs {
  const nested =
    all.linkedBank && typeof all.linkedBank === 'object'
      ? (all.linkedBank as Record<string, unknown>)
      : {};
  const bankIdRaw = nested.bankId ?? all.linkedBankId;
  const bankIdNum = Number(bankIdRaw);
  const qr = String(nested.upiQrDataUrl ?? all.upiQrDataUrl ?? '').trim();
  return {
    bankId: Number.isFinite(bankIdNum) && bankIdNum > 0 ? bankIdNum : null,
    upiId: String(nested.upiId ?? all.linkedUpiId ?? '')
      .trim()
      .toLowerCase()
      .slice(0, 120),
    upiQrDataUrl: qr.startsWith('data:image/') ? qr.slice(0, 1_500_000) : '',
  };
}

function mergeLinkedBankPrefs(
  all: Record<string, unknown>,
  prefs: LinkedBankPrefs
): Record<string, unknown> {
  return {
    ...all,
    linkedBank: {
      bankId: prefs.bankId,
      upiId: prefs.upiId,
      upiQrDataUrl: prefs.upiQrDataUrl,
    },
  };
}

function sanitizeLinkedBankIncoming(raw: unknown): LinkedBankPrefs {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return extractLinkedBankPrefs({ linkedBank: body, ...body });
}

export type PivotSavedView = {
  id: string;
  name: string;
  rowDim: string;
  colDim: string;
  measure: string;
  heatmap: boolean;
  pctChange: boolean;
  period: { grain: string; start: string; end: string; label: string } | null;
  categoryIds: string[];
  payeeKeys: string[];
  accountIds: string[];
};

export type PivotPrefs = {
  heatmap: boolean;
  pctChange: boolean;
  views: PivotSavedView[];
  current: Omit<PivotSavedView, 'id' | 'name'> | null;
};

const PIVOT_ROW = new Set(['category', 'subcategory', 'payee', 'tag']);
const PIVOT_COL = new Set(['years', 'quarters', 'months', 'weeks']);
const PIVOT_MEASURE = new Set(['expenses', 'income']);

function asIso(raw: unknown): string {
  const d = new Date(String(raw || ''));
  return Number.isFinite(d.getTime()) ? d.toISOString() : '';
}

function sanitizePivotView(raw: unknown, named: boolean): PivotSavedView | Omit<PivotSavedView, 'id' | 'name'> | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const periodRaw = row.period && typeof row.period === 'object' ? (row.period as Record<string, unknown>) : null;
  const start = periodRaw ? asIso(periodRaw.start) : '';
  const end = periodRaw ? asIso(periodRaw.end) : '';
  const base = {
    rowDim: PIVOT_ROW.has(String(row.rowDim)) ? String(row.rowDim) : 'category',
    colDim: PIVOT_COL.has(String(row.colDim)) ? String(row.colDim) : 'months',
    measure: PIVOT_MEASURE.has(String(row.measure)) ? String(row.measure) : 'expenses',
    heatmap: asBool(row.heatmap, false),
    pctChange: asBool(row.pctChange, true),
    period:
      start && end
        ? {
            grain: String(periodRaw?.grain || 'year'),
            start,
            end,
            label: String(periodRaw?.label || '').slice(0, 80) || 'Period',
          }
        : null,
    categoryIds: asStringIds(row.categoryIds),
    payeeKeys: asStringIds(row.payeeKeys),
    accountIds: asStringIds(row.accountIds),
  };
  if (!named) return base;
  const id = String(row.id || '').trim().slice(0, 80);
  const name = String(row.name || '').trim().slice(0, 80);
  if (!id || !name) return null;
  return { id, name, ...base };
}

export function extractPivotPrefs(all: Record<string, unknown>): PivotPrefs {
  const raw = all.pivot && typeof all.pivot === 'object' ? (all.pivot as Record<string, unknown>) : {};
  const views = Array.isArray(raw.views)
    ? raw.views.map((v) => sanitizePivotView(v, true)).filter((v): v is PivotSavedView => !!v && 'id' in v).slice(0, 40)
    : [];
  return {
    heatmap: asBool(raw.heatmap, false),
    pctChange: asBool(raw.pctChange, true),
    views,
    current: (sanitizePivotView(raw.current, false) as PivotPrefs['current']) || null,
  };
}

function mergePivotPrefs(all: Record<string, unknown>, prefs: PivotPrefs): Record<string, unknown> {
  return { ...all, pivot: prefs };
}

function sanitizePivotIncoming(raw: unknown): PivotPrefs {
  return extractPivotPrefs({ pivot: raw && typeof raw === 'object' ? raw : {} });
}

export function registerUserSettingsRoutes(app: Express) {
  app.get('/api/user-settings/transactions-budget', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureUserSettingsTable(pool);
      const all = await loadSettingsJson(pool, user.id);
      return res.json({ ok: true, prefs: extractPrefs(all) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load settings.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/user-settings/transactions-budget', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const prefs = sanitizeIncoming(req.body?.prefs ?? req.body);
      const pool = await getPool();
      await ensureUserSettingsTable(pool);
      const all = await loadSettingsJson(pool, user.id);
      const next = mergePrefs(all, prefs);
      await saveSettingsJson(pool, user.id, next);
      return res.json({ ok: true, prefs: extractPrefs(next) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save settings.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/user-settings/bank-sync', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureUserSettingsTable(pool);
      const all = await loadSettingsJson(pool, user.id);
      return res.json({ ok: true, prefs: extractBankSyncPrefs(all) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load bank sync settings.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/user-settings/bank-sync', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const prefs = sanitizeBankSyncIncoming(req.body?.prefs ?? req.body);
      const pool = await getPool();
      await ensureUserSettingsTable(pool);
      const all = await loadSettingsJson(pool, user.id);
      const next = mergeBankSyncPrefs(all, prefs);
      await saveSettingsJson(pool, user.id, next);
      return res.json({ ok: true, prefs: extractBankSyncPrefs(next) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save bank sync settings.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/user-settings/linked-bank', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureUserSettingsTable(pool);
      const all = await loadSettingsJson(pool, user.id);
      return res.json({ ok: true, prefs: extractLinkedBankPrefs(all) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load linked bank.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/user-settings/linked-bank', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const prefs = sanitizeLinkedBankIncoming(req.body?.prefs ?? req.body);
      const pool = await getPool();
      await ensureUserSettingsTable(pool);
      const all = await loadSettingsJson(pool, user.id);
      const next = mergeLinkedBankPrefs(all, prefs);
      await saveSettingsJson(pool, user.id, next);
      return res.json({ ok: true, prefs: extractLinkedBankPrefs(next) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save linked bank.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/user-settings/pivot', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureUserSettingsTable(pool);
      const all = await loadSettingsJson(pool, user.id);
      return res.json({ ok: true, prefs: extractPivotPrefs(all) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load pivot settings.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/user-settings/pivot', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const prefs = sanitizePivotIncoming(req.body?.prefs ?? req.body);
      const pool = await getPool();
      await ensureUserSettingsTable(pool);
      const all = await loadSettingsJson(pool, user.id);
      const next = mergePivotPrefs(all, prefs);
      await saveSettingsJson(pool, user.id, next);
      return res.json({ ok: true, prefs: extractPivotPrefs(next) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save pivot settings.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
