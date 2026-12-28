import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';
import { randomUUID } from 'crypto';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asGuid(value: unknown): string | null {
  const s = String(value || '')
    .replace(/[{}]/g, '')
    .trim();
  return GUID_RE.test(s) ? s.toLowerCase() : null;
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asBool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null) return fallback;
  return Boolean(value);
}

function asString(value: unknown, max = 255): string {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

function keyId(value: unknown): string | null {
  const guid = asGuid(value);
  if (guid) return guid;
  const s = String(value || '').trim();
  return s || null;
}

type CreateBody = {
  transactionType?: string;
  amount?: number | string;
  currencyCode?: string;
  accountId?: string | null;
  accountType?: string;
  paymentType?: string;
  categoryId?: string | null;
  appCategoryId?: string | null;
  categoryName?: string | null;
  categoryIcon?: string | null;
  categoryColor?: string | null;
  payeeId?: string | null;
  payeeName?: string | null;
  note?: string | null;
  time?: string | null;
  isPlanned?: boolean;
  excludeFromStats?: boolean;
  externalUrl?: string | null;
  externalReference?: string | null;
  location?: { lat?: number | null; lng?: number | null; label?: string | null } | null;
  originalAmount?: number | string | null;
  originalCurrencyCode?: string | null;
  transferNature?: string | null;
  toAccountId?: string | null;
  toPortfolioId?: string | null;
  targetAmount?: number | string | null;
  tagIds?: string[];
  tagNames?: string[];
  paidFrom?: Array<{ accountId: string; amount: number | string }>;
  splits?: Array<{ categoryId: string; amount: number | string; note?: string }>;
  refundLinked?: boolean;
  attachments?: unknown[];
};

type AccountInfo = {
  id: string;
  name: string;
  type: string;
  currencyCode: string;
};

type TxnFields = {
  id: string;
  amount: number;
  note: string | null;
  time: Date;
  userId: number;
  accountType: string;
  paymentType: string;
  transactionType: string;
  currencyCode: string;
  transferId: string | null;
  externalData: Record<string, unknown>;
  transferNature: string;
  refundLinked: boolean;
  categoryId: string | null;
  accountId: string | null;
  payeeId: string | null;
  isPlanned: boolean;
  originalAmount: number | null;
  originalCurrencyCode: string | null;
  externalUrl: string | null;
  externalReference: string | null;
  locationJson: string | null;
  excludeFromStats: boolean;
};

function parseExternalData(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function transferRoleOf(row: Record<string, unknown>): string {
  return String(parseExternalData(row.externalData).transferRole || '');
}

function transferPairIdOf(row: Record<string, unknown>): string {
  return String(parseExternalData(row.externalData).transferPairId || '');
}

function isAccountTransfer(row: Record<string, unknown>): boolean {
  return (
    String(row.transactionType || '').toLowerCase() === 'transfer' &&
    String(row.transferNature || '') === 'account'
  );
}

function isPortfolioTransfer(row: Record<string, unknown>): boolean {
  return (
    String(row.transactionType || '').toLowerCase() === 'transfer' &&
    String(row.transferNature || '') === 'portfolio'
  );
}

function mapRow(row: Record<string, unknown>) {
  let externalData: Record<string, unknown> | null = null;
  if (row.externalData) {
    const parsed = parseExternalData(row.externalData);
    externalData = Object.keys(parsed).length ? parsed : null;
  }
  let location: unknown = null;
  if (row.location) {
    try {
      location = JSON.parse(String(row.location));
    } catch {
      location = String(row.location);
    }
  }
  return {
    id: keyId(row.id) || String(row.id),
    amount: Number(row.amount),
    note: row.note ? String(row.note) : null,
    time: row.time ? new Date(row.time as Date).toISOString() : null,
    userId: row.userId == null ? null : Number(row.userId),
    accountType: String(row.accountType || ''),
    paymentType: String(row.paymentType || ''),
    transactionType: String(row.transactionType || ''),
    currencyCode: String(row.currencyCode || 'INR'),
    transferId: keyId(row.transferId),
    transferNature: String(row.transferNature || ''),
    refundLinked: Boolean(row.refundLinked),
    accountId: keyId(row.accountId),
    categoryId: keyId(row.categoryId),
    payeeId: keyId(row.payeeId),
    isPlanned: Boolean(row.isPlanned),
    excludeFromStats: Boolean(row.excludeFromStats),
    externalUrl: row.externalUrl ? String(row.externalUrl) : null,
    externalReference: row.externalReference ? String(row.externalReference) : null,
    originalAmount: row.originalAmount == null ? null : Number(row.originalAmount),
    originalCurrencyCode: row.originalCurrencyCode ? String(row.originalCurrencyCode) : null,
    location,
    externalData,
    createdAt: row.createdAt ? new Date(row.createdAt as Date).toISOString() : null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt as Date).toISOString() : null,
  };
}

async function adjustAccountBalance(
  runner: sql.ConnectionPool | sql.Transaction,
  accountId: string,
  delta: number
): Promise<void> {
  if (!accountId || !Number.isFinite(delta) || delta === 0) return;
  const request = new sql.Request(runner as sql.ConnectionPool);
  await request
    .input('id', sql.UniqueIdentifier, accountId)
    .input('delta', sql.Decimal(18, 4), delta).query(`
      UPDATE dbo.Accounts
      SET currentBalance = ISNULL(currentBalance, 0) + @delta,
          refCurrentBalance = ISNULL(refCurrentBalance, 0) + @delta
      WHERE id = @id
    `);
}

async function loadAccount(
  runner: sql.ConnectionPool | sql.Transaction,
  userId: number,
  accountId: string | null
): Promise<AccountInfo | null> {
  if (!accountId) return null;
  const result = await new sql.Request(runner as sql.ConnectionPool)
    .input('id', sql.UniqueIdentifier, accountId)
    .input('userId', sql.Int, userId)
    .query(`
      SELECT id, name, [type], currencyCode
      FROM dbo.Accounts
      WHERE id = @id AND userId = @userId
    `);
  const row = result.recordset?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: asGuid(row.id) || accountId,
    name: String(row.name || ''),
    type: String(row.type || 'Cash'),
    currencyCode: String(row.currencyCode || 'INR').toUpperCase() || 'INR',
  };
}

async function bumpPortfolioCash(
  runner: sql.ConnectionPool | sql.Transaction,
  portfolioId: string | null,
  currencyCode: string,
  delta: number
): Promise<void> {
  const id = asGuid(portfolioId);
  if (!id || !Number.isFinite(delta) || delta === 0) return;
  const code = (currencyCode || 'INR').toUpperCase();
  await new sql.Request(runner as sql.ConnectionPool)
    .input('portfolioId', sql.UniqueIdentifier, id)
    .input('currencyCode', sql.NVarChar(16), code)
    .query(`
      IF OBJECT_ID(N'dbo.PortfolioBalances', N'U') IS NOT NULL
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM dbo.PortfolioBalances
          WHERE portfolioId = @portfolioId AND currencyCode = @currencyCode
        )
        INSERT INTO dbo.PortfolioBalances (
          availableCash, totalCash, refAvailableCash, refTotalCash,
          createdAt, updatedAt, currencyCode, portfolioId
        ) VALUES (0, 0, 0, 0, SYSUTCDATETIME(), SYSUTCDATETIME(), @currencyCode, @portfolioId)
      END
    `);
  await new sql.Request(runner as sql.ConnectionPool)
    .input('portfolioId', sql.UniqueIdentifier, id)
    .input('currencyCode', sql.NVarChar(16), code)
    .input('delta', sql.Decimal(18, 4), delta)
    .query(`
      IF OBJECT_ID(N'dbo.PortfolioBalances', N'U') IS NOT NULL
      UPDATE dbo.PortfolioBalances
      SET availableCash = availableCash + @delta,
          totalCash = totalCash + @delta,
          refAvailableCash = refAvailableCash + @delta,
          refTotalCash = refTotalCash + @delta,
          updatedAt = SYSUTCDATETIME()
      WHERE portfolioId = @portfolioId AND currencyCode = @currencyCode
    `);
}

async function insertTransaction(
  runner: sql.ConnectionPool | sql.Transaction,
  fields: TxnFields
): Promise<void> {
  await new sql.Request(runner as sql.ConnectionPool)
    .input('id', sql.UniqueIdentifier, fields.id)
    .input('amount', sql.Decimal(18, 4), fields.amount)
    .input('note', sql.NVarChar(2000), fields.note)
    .input('time', sql.DateTime2, fields.time)
    .input('userId', sql.Int, fields.userId)
    .input('accountType', sql.NVarChar(255), fields.accountType)
    .input('paymentType', sql.NVarChar(255), fields.paymentType)
    .input('transactionType', sql.NVarChar(255), fields.transactionType)
    .input('refAmount', sql.Decimal(18, 4), fields.amount)
    .input('currencyCode', sql.NVarChar(16), fields.currencyCode)
    .input('transferId', sql.NVarChar(255), fields.transferId)
    .input('externalData', sql.NVarChar(sql.MAX), JSON.stringify(fields.externalData))
    .input('commissionRate', sql.Decimal(18, 4), 0)
    .input('refCommissionRate', sql.Decimal(18, 4), 0)
    .input('cashbackAmount', sql.Decimal(18, 4), 0)
    .input('transferNature', sql.NVarChar(50), fields.transferNature)
    .input('refundLinked', sql.Bit, fields.refundLinked)
    .input('categoryId', sql.UniqueIdentifier, fields.categoryId)
    .input('accountId', sql.UniqueIdentifier, fields.accountId)
    .input('payeeId', sql.UniqueIdentifier, fields.payeeId)
    .input('payeeLocked', sql.Bit, false)
    .input('isPlanned', sql.Bit, fields.isPlanned)
    .input('originalAmount', sql.Decimal(18, 4), fields.originalAmount)
    .input('originalCurrencyCode', sql.NVarChar(16), fields.originalCurrencyCode)
    .input('externalUrl', sql.NVarChar(2048), fields.externalUrl)
    .input('externalReference', sql.NVarChar(255), fields.externalReference)
    .input('location', sql.NVarChar(sql.MAX), fields.locationJson)
    .input('excludeFromStats', sql.Bit, fields.excludeFromStats)
    .input('excludeFromAssetTotals', sql.Bit, false)
    .input('countPrincipalAsSpending', sql.Bit, false).query(`
      INSERT INTO dbo.Transactions (
        id, amount, note, [time], userId, accountType, paymentType, transactionType,
        refAmount, currencyCode, transferId, externalData,
        commissionRate, refCommissionRate, cashbackAmount, transferNature, refundLinked,
        createdAt, updatedAt, categoryId, accountId, payeeId, payeeLocked, isPlanned,
        originalAmount, originalCurrencyCode, externalUrl, externalReference, location,
        excludeFromStats, excludeFromAssetTotals, countPrincipalAsSpending
      ) VALUES (
        @id, @amount, @note, @time, @userId, @accountType, @paymentType, @transactionType,
        @refAmount, @currencyCode, @transferId, @externalData,
        @commissionRate, @refCommissionRate, @cashbackAmount, @transferNature, @refundLinked,
        SYSDATETIME(), SYSDATETIME(), @categoryId, @accountId, @payeeId, @payeeLocked, @isPlanned,
        @originalAmount, @originalCurrencyCode, @externalUrl, @externalReference, @location,
        @excludeFromStats, @excludeFromAssetTotals, @countPrincipalAsSpending
      )
    `);
}

async function updateTransactionRow(
  runner: sql.ConnectionPool | sql.Transaction,
  userId: number,
  fields: TxnFields
): Promise<void> {
  await new sql.Request(runner as sql.ConnectionPool)
    .input('id', sql.UniqueIdentifier, fields.id)
    .input('userId', sql.Int, userId)
    .input('amount', sql.Decimal(18, 4), fields.amount)
    .input('note', sql.NVarChar(2000), fields.note)
    .input('time', sql.DateTime2, fields.time)
    .input('accountType', sql.NVarChar(255), fields.accountType)
    .input('paymentType', sql.NVarChar(255), fields.paymentType)
    .input('transactionType', sql.NVarChar(255), fields.transactionType)
    .input('refAmount', sql.Decimal(18, 4), fields.amount)
    .input('currencyCode', sql.NVarChar(16), fields.currencyCode)
    .input('transferId', sql.NVarChar(255), fields.transferId)
    .input('externalData', sql.NVarChar(sql.MAX), JSON.stringify(fields.externalData))
    .input('transferNature', sql.NVarChar(50), fields.transferNature)
    .input('refundLinked', sql.Bit, fields.refundLinked)
    .input('categoryId', sql.UniqueIdentifier, fields.categoryId)
    .input('accountId', sql.UniqueIdentifier, fields.accountId)
    .input('payeeId', sql.UniqueIdentifier, fields.payeeId)
    .input('isPlanned', sql.Bit, fields.isPlanned)
    .input('originalAmount', sql.Decimal(18, 4), fields.originalAmount)
    .input('originalCurrencyCode', sql.NVarChar(16), fields.originalCurrencyCode)
    .input('externalUrl', sql.NVarChar(2048), fields.externalUrl)
    .input('externalReference', sql.NVarChar(255), fields.externalReference)
    .input('location', sql.NVarChar(sql.MAX), fields.locationJson)
    .input('excludeFromStats', sql.Bit, fields.excludeFromStats).query(`
      UPDATE dbo.Transactions SET
        amount = @amount, note = @note, [time] = @time, accountType = @accountType,
        paymentType = @paymentType, transactionType = @transactionType, refAmount = @refAmount,
        currencyCode = @currencyCode, transferId = @transferId, externalData = @externalData,
        transferNature = @transferNature, refundLinked = @refundLinked,
        categoryId = @categoryId, accountId = @accountId, payeeId = @payeeId,
        isPlanned = @isPlanned, originalAmount = @originalAmount,
        originalCurrencyCode = @originalCurrencyCode, externalUrl = @externalUrl,
        externalReference = @externalReference, location = @location,
        excludeFromStats = @excludeFromStats, updatedAt = SYSDATETIME()
      WHERE id = @id AND userId = @userId AND deletedAt IS NULL
    `);
}

async function softDeleteTransaction(
  runner: sql.ConnectionPool | sql.Transaction,
  userId: number,
  id: string
): Promise<void> {
  await new sql.Request(runner as sql.ConnectionPool)
    .input('id', sql.UniqueIdentifier, id)
    .input('userId', sql.Int, userId).query(`
      UPDATE dbo.Transactions
      SET deletedAt = SYSDATETIME(), deletionReason = N'user', updatedAt = SYSDATETIME()
      WHERE id = @id AND userId = @userId AND deletedAt IS NULL
    `);
}

async function listUserTransfers(
  runner: sql.ConnectionPool | sql.Transaction,
  userId: number
): Promise<Record<string, unknown>[]> {
  const result = await new sql.Request(runner as sql.ConnectionPool)
    .input('userId', sql.Int, userId)
    .query(`
      SELECT * FROM dbo.Transactions
      WHERE userId = @userId AND deletedAt IS NULL AND LOWER(transactionType) = N'transfer'
    `);
  return (result.recordset || []) as Record<string, unknown>[];
}

async function findPairMate(
  runner: sql.ConnectionPool | sql.Transaction,
  userId: number,
  row: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  if (!isAccountTransfer(row)) return null;
  const pairId = transferPairIdOf(row);
  const selfId = asGuid(row.id);
  const transfers = await listUserTransfers(runner, userId);
  if (pairId) {
    const mate = transfers.find(
      (item) => asGuid(item.id) !== selfId && transferPairIdOf(item) === pairId
    );
    if (mate) return mate;
  }
  const accountId = asGuid(row.accountId);
  const otherId = asGuid(row.transferId);
  if (!accountId || !otherId) return null;
  return (
    transfers.find((item) => {
      if (asGuid(item.id) === selfId) return false;
      if (!isAccountTransfer(item)) return false;
      return asGuid(item.accountId) === otherId && asGuid(item.transferId) === accountId;
    }) || null
  );
}

async function canonicalTransferRow(
  runner: sql.ConnectionPool | sql.Transaction,
  userId: number,
  row: Record<string, unknown>
): Promise<Record<string, unknown>> {
  if (!isAccountTransfer(row)) return row;
  if (transferRoleOf(row) !== 'to') {
    const mate = await findPairMate(runner, userId, row);
    if (mate && transferRoleOf(mate) === 'from') return mate;
    return row;
  }
  const mate = await findPairMate(runner, userId, row);
  return mate || row;
}

function targetAmountOf(row: Record<string, unknown>, fallback: number): number {
  const ed = parseExternalData(row.externalData);
  if (ed.targetAmount != null && ed.targetAmount !== '') {
    return Math.abs(asNumber(ed.targetAmount, fallback));
  }
  return fallback;
}

async function reverseTransactionBalances(
  runner: sql.ConnectionPool | sql.Transaction,
  row: Record<string, unknown>
): Promise<void> {
  if (Boolean(row.isPlanned)) return;
  const type = String(row.transactionType || '').toLowerCase();
  const abs = Math.abs(asNumber(row.amount, 0));
  const accountId = asGuid(row.accountId);
  let paidFrom: Array<{ accountId: string; amount: number }> = [];
  const ed = parseExternalData(row.externalData);
  if (Array.isArray(ed.paidFrom)) {
    paidFrom = ed.paidFrom
      .map((p: { accountId?: string; amount?: number }) => ({
        accountId: asGuid(p.accountId) || '',
        amount: Math.abs(asNumber(p.amount, 0)),
      }))
      .filter((p: { accountId: string; amount: number }) => p.accountId && p.amount > 0);
  }
  if (paidFrom.length && type === 'expense') {
    for (const p of paidFrom) {
      await adjustAccountBalance(runner, p.accountId, p.amount);
    }
    return;
  }
  if (type === 'transfer' && transferRoleOf(row) === 'to') {
    return;
  }
  if (!accountId || abs <= 0) return;
  if (type === 'expense') await adjustAccountBalance(runner, accountId, abs);
  else if (type === 'income') await adjustAccountBalance(runner, accountId, -abs);
  else if (type === 'transfer') {
    await adjustAccountBalance(runner, accountId, abs);
    const nature = String(row.transferNature || '');
    const toId = asGuid(row.transferId);
    if (nature === 'account' && toId) {
      const role = transferRoleOf(row);
      if (role === 'to') return;
      await adjustAccountBalance(runner, toId, -targetAmountOf(row, abs));
    } else if (nature === 'portfolio' && Boolean(ed.portfolioCashApplied)) {
      await bumpPortfolioCash(
        runner,
        String(row.transferId || ''),
        String(row.currencyCode || 'INR'),
        -abs
      );
    }
  }
}

async function applyTransferBalances(
  runner: sql.ConnectionPool | sql.Transaction,
  fromAccountId: string,
  toAccountId: string | null,
  amount: number,
  targetAmount: number,
  nature: string,
  portfolioId: string | null,
  currencyCode: string
): Promise<void> {
  await adjustAccountBalance(runner, fromAccountId, -amount);
  if (nature === 'account' && toAccountId) {
    await adjustAccountBalance(runner, toAccountId, targetAmount);
  } else if (nature === 'portfolio') {
    await bumpPortfolioCash(runner, portfolioId, currencyCode, amount);
  }
}

function withPortfolioCashFlag(
  externalData: Record<string, unknown>,
  nature: string,
  portfolioId: string | null
): Record<string, unknown> {
  if (nature === 'portfolio' && asGuid(portfolioId)) {
    return { ...externalData, portfolioCashApplied: true };
  }
  return externalData;
}

function buildCommonExternal(body: CreateBody, extras: Record<string, unknown> = {}) {
  const tagIds = Array.isArray(body.tagIds)
    ? body.tagIds.map((t) => asString(t, 64)).filter(Boolean).slice(0, 50)
    : [];
  const tagNames = Array.isArray(body.tagNames)
    ? body.tagNames.map((t) => asString(t, 80)).filter(Boolean).slice(0, 50)
    : [];
  const paidFrom = Array.isArray(body.paidFrom)
    ? body.paidFrom
        .map((row) => ({
          accountId: asGuid(row.accountId),
          amount: Math.abs(asNumber(row.amount, 0)),
        }))
        .filter((row) => row.accountId && row.amount > 0)
    : [];
  const splits = Array.isArray(body.splits)
    ? body.splits
        .map((row) => ({
          categoryId: asString(row.categoryId, 64),
          amount: Math.abs(asNumber(row.amount, 0)),
          note: row.note ? asString(row.note, 500) : '',
        }))
        .filter((row) => row.categoryId && row.amount > 0)
    : [];
  return {
    appCategoryId: body.appCategoryId ? asString(body.appCategoryId, 64) : null,
    categoryName: body.categoryName ? asString(body.categoryName, 120) : null,
    categoryIcon: body.categoryIcon ? asString(body.categoryIcon, 32) : null,
    categoryColor: body.categoryColor ? asString(body.categoryColor, 16) : null,
    appPayeeId: body.payeeId && !asGuid(body.payeeId) ? asString(body.payeeId, 64) : null,
    payeeName: body.payeeName ? asString(body.payeeName, 200) : null,
    tagIds,
    tagNames,
    paidFrom: paidFrom.length
      ? paidFrom.map((p) => ({ accountId: p.accountId, amount: p.amount }))
      : undefined,
    splits: splits.length ? splits : undefined,
    attachments: Array.isArray(body.attachments) ? body.attachments.slice(0, 20) : undefined,
    ...extras,
  };
}

async function resolveTargetAmount(
  runner: sql.ConnectionPool | sql.Transaction,
  userId: number,
  fromAccountId: string,
  toAccountId: string,
  amount: number,
  rawTarget: unknown
): Promise<{ targetAmount: number; from: AccountInfo; to: AccountInfo } | { error: string }> {
  const from = await loadAccount(runner, userId, fromAccountId);
  const to = await loadAccount(runner, userId, toAccountId);
  if (!from) return { error: 'Select a source account.' };
  if (!to) return { error: 'Select a destination account.' };
  if (from.id === to.id) return { error: 'From and To accounts must differ.' };
  if (from.currencyCode === to.currencyCode) {
    return { targetAmount: amount, from, to };
  }
  const target = Math.abs(asNumber(rawTarget, 0));
  if (!(target > 0)) return { error: 'Target amount is required when currencies differ.' };
  return { targetAmount: target, from, to };
}

async function writeAccountTransferPair(
  runner: sql.ConnectionPool | sql.Transaction,
  args: {
    userId: number;
    fromId: string;
    toId: string;
    fromAccount: AccountInfo;
    toAccount: AccountInfo;
    amount: number;
    targetAmount: number;
    note: string | null;
    time: Date;
    paymentType: string;
    isPlanned: boolean;
    excludeFromStats: boolean;
    refundLinked: boolean;
    originalAmount: number | null;
    originalCurrencyCode: string | null;
    externalUrl: string | null;
    externalReference: string | null;
    locationJson: string | null;
    fromExternal: Record<string, unknown>;
    existingFromId?: string | null;
    existingToId?: string | null;
    pairId?: string | null;
  }
): Promise<string> {
  const pairId = args.pairId || randomUUID();
  const fromTxnId = args.existingFromId || randomUUID();
  const toTxnId = args.existingToId || randomUUID();
  const shared = {
    transferPairId: pairId,
    fromAccountId: args.fromAccount.id,
    toAccountId: args.toAccount.id,
    sourceAmount: args.amount,
    targetAmount: args.targetAmount,
  };
  const fromExternal = {
    ...args.fromExternal,
    ...shared,
    transferRole: 'from',
  };
  const toExternal = {
    appCategoryId: null,
    categoryName: null,
    categoryIcon: null,
    categoryColor: null,
    appPayeeId: null,
    payeeName: null,
    tagIds: [],
    tagNames: [],
    attachments: args.fromExternal.attachments,
    ...shared,
    transferRole: 'to',
  };
  const fromFields: TxnFields = {
    id: fromTxnId,
    amount: -args.amount,
    note: args.note,
    time: args.time,
    userId: args.userId,
    accountType: args.fromAccount.type,
    paymentType: args.paymentType,
    transactionType: 'transfer',
    currencyCode: args.fromAccount.currencyCode,
    transferId: args.toAccount.id,
    externalData: fromExternal,
    transferNature: 'account',
    refundLinked: args.refundLinked,
    categoryId: null,
    accountId: args.fromAccount.id,
    payeeId: null,
    isPlanned: args.isPlanned,
    originalAmount: args.originalAmount,
    originalCurrencyCode: args.originalCurrencyCode,
    externalUrl: args.externalUrl,
    externalReference: args.externalReference,
    locationJson: args.locationJson,
    excludeFromStats: args.excludeFromStats,
  };
  const toFields: TxnFields = {
    ...fromFields,
    id: toTxnId,
    amount: args.targetAmount,
    accountType: args.toAccount.type,
    currencyCode: args.toAccount.currencyCode,
    transferId: args.fromAccount.id,
    externalData: toExternal,
    accountId: args.toAccount.id,
  };
  if (args.existingFromId) await updateTransactionRow(runner, args.userId, fromFields);
  else await insertTransaction(runner, fromFields);
  if (args.existingToId) await updateTransactionRow(runner, args.userId, toFields);
  else await insertTransaction(runner, toFields);
  return fromTxnId;
}

async function pairUnpairedAccountTransfers(
  pool: sql.ConnectionPool,
  userId: number
): Promise<void> {
  const transfers = await listUserTransfers(pool, userId);
  const unpaired = transfers.filter((row) => {
    if (!isAccountTransfer(row)) return false;
    if (transferRoleOf(row) === 'to') return false;
    if (transferPairIdOf(row)) return false;
    return Boolean(asGuid(row.accountId) && asGuid(row.transferId));
  });
  if (!unpaired.length) return;

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    for (const row of unpaired) {
      const fromId = asGuid(row.accountId);
      const toId = asGuid(row.transferId);
      const rowId = asGuid(row.id);
      if (!fromId || !toId || !rowId) continue;
      const existingMate = transfers.find(
        (item) =>
          asGuid(item.id) !== rowId &&
          isAccountTransfer(item) &&
          asGuid(item.accountId) === toId &&
          asGuid(item.transferId) === fromId
      );
      const fromAccount = await loadAccount(tx, userId, fromId);
      const toAccount = await loadAccount(tx, userId, toId);
      if (!fromAccount || !toAccount) continue;
      const amount = Math.abs(asNumber(row.amount, 0));
      const targetAmount =
        fromAccount.currencyCode === toAccount.currencyCode
          ? amount
          : targetAmountOf(row, amount);
      const pairId = randomUUID();
      const ed = parseExternalData(row.externalData);
      const fromExternal = {
        ...ed,
        transferPairId: pairId,
        transferRole: 'from',
        fromAccountId: fromId,
        toAccountId: toId,
        sourceAmount: amount,
        targetAmount,
      };
      await new sql.Request(tx)
        .input('id', sql.UniqueIdentifier, rowId)
        .input('amount', sql.Decimal(18, 4), -amount)
        .input('currencyCode', sql.NVarChar(16), fromAccount.currencyCode)
        .input('transferId', sql.NVarChar(255), toId)
        .input('externalData', sql.NVarChar(sql.MAX), JSON.stringify(fromExternal))
        .query(`
          UPDATE dbo.Transactions
          SET amount = @amount, refAmount = @amount, currencyCode = @currencyCode,
              transferId = @transferId, externalData = @externalData, updatedAt = SYSDATETIME()
          WHERE id = @id
        `);
      if (existingMate) {
        const mateId = asGuid(existingMate.id);
        if (mateId) {
          const mateExternal = {
            ...parseExternalData(existingMate.externalData),
            transferPairId: pairId,
            transferRole: 'to',
            fromAccountId: fromId,
            toAccountId: toId,
            sourceAmount: amount,
            targetAmount,
            tagIds: [],
            tagNames: [],
          };
          await new sql.Request(tx)
            .input('id', sql.UniqueIdentifier, mateId)
            .input('amount', sql.Decimal(18, 4), targetAmount)
            .input('externalData', sql.NVarChar(sql.MAX), JSON.stringify(mateExternal))
            .query(`
              UPDATE dbo.Transactions
              SET amount = @amount, refAmount = @amount, externalData = @externalData,
                  updatedAt = SYSDATETIME()
              WHERE id = @id
            `);
        }
      } else {
        await insertTransaction(tx, {
          id: randomUUID(),
          amount: targetAmount,
          note: row.note ? String(row.note) : null,
          time: row.time ? new Date(row.time as Date) : new Date(),
          userId,
          accountType: toAccount.type,
          paymentType: String(row.paymentType || 'cash'),
          transactionType: 'transfer',
          currencyCode: toAccount.currencyCode,
          transferId: fromId,
          externalData: {
            appCategoryId: null,
            categoryName: null,
            categoryIcon: null,
            categoryColor: null,
            appPayeeId: null,
            payeeName: null,
            tagIds: [],
            tagNames: [],
            transferPairId: pairId,
            transferRole: 'to',
            fromAccountId: fromId,
            toAccountId: toId,
            sourceAmount: amount,
            targetAmount,
          },
          transferNature: 'account',
          refundLinked: Boolean(row.refundLinked),
          categoryId: null,
          accountId: toId,
          payeeId: null,
          isPlanned: Boolean(row.isPlanned),
          originalAmount: null,
          originalCurrencyCode: null,
          externalUrl: row.externalUrl ? String(row.externalUrl) : null,
          externalReference: row.externalReference ? String(row.externalReference) : null,
          locationJson: row.location ? String(row.location) : null,
          excludeFromStats: Boolean(row.excludeFromStats),
        });
      }
    }
    await tx.commit();
  } catch (err) {
    await tx.rollback();
    throw err;
  }
}

function locationJsonOf(body: CreateBody): string | null {
  if (!body.location || typeof body.location !== 'object') return null;
  return JSON.stringify({
    lat: body.location.lat == null || !Number.isFinite(Number(body.location.lat)) ? null : Number(body.location.lat),
    lng: body.location.lng == null || !Number.isFinite(Number(body.location.lng)) ? null : Number(body.location.lng),
    label: body.location.label ? asString(body.location.label, 500) : null,
  });
}

function originalAmountOf(body: CreateBody): number | null {
  return body.originalAmount === null || body.originalAmount === undefined || body.originalAmount === ''
    ? null
    : asNumber(body.originalAmount);
}

async function loadTxnById(
  pool: sql.ConnectionPool,
  userId: number,
  id: string
): Promise<Record<string, unknown> | undefined> {
  const result = await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .query(`SELECT * FROM dbo.Transactions WHERE id = @id`);
  const row = result.recordset?.[0] as Record<string, unknown> | undefined;
  if (!row || Number(row.userId) !== userId) return undefined;
  return row;
}

export function registerTransactionRoutes(app: Express) {
  app.get('/api/transactions', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await pairUnpairedAccountTransfers(pool, user.id);
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 10000);
      const accountId = asGuid(req.query.accountId);
      const request = pool
        .request()
        .input('userId', sql.Int, user.id)
        .input('limit', sql.Int, limit);
      let sqlText = `
          SELECT TOP (@limit) *
          FROM dbo.Transactions
          WHERE userId = @userId AND deletedAt IS NULL
      `;
      if (accountId) {
        request.input('accountId', sql.UniqueIdentifier, accountId);
        sqlText += ` AND accountId = @accountId`;
      }
      sqlText += ` ORDER BY [time] DESC, createdAt DESC`;
      const result = await request.query(sqlText);
      return res.json({
        ok: true,
        transactions: (result.recordset || []).map((r: Record<string, unknown>) => mapRow(r)),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load transactions.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/transactions/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = asGuid(req.params.id);
      if (!id) return res.status(400).json({ ok: false, message: 'Invalid transaction id.' });
      const pool = await getPool();
      await pairUnpairedAccountTransfers(pool, user.id);
      const result = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id).query(`
          SELECT * FROM dbo.Transactions
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      const row = result.recordset?.[0] as Record<string, unknown> | undefined;
      if (!row) return res.status(404).json({ ok: false, message: 'Transaction not found.' });
      const canonical = await canonicalTransferRow(pool, user.id, row);
      return res.json({ ok: true, transaction: mapRow(canonical) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load transaction.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/transactions', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as CreateBody;

      const transactionType = asString(body.transactionType || 'expense', 32).toLowerCase();
      if (!['expense', 'income', 'transfer'].includes(transactionType)) {
        return res.status(400).json({ ok: false, message: 'Invalid transaction type.' });
      }

      const absAmount = Math.abs(asNumber(body.amount, 0));
      if (absAmount <= 0) {
        return res.status(400).json({ ok: false, message: 'Amount is required.' });
      }

      const signedAmount = transactionType === 'expense' ? -absAmount : absAmount;
      const currencyCode = asString(body.currencyCode || 'INR', 16) || 'INR';
      const paymentType = asString(body.paymentType || 'cash', 255) || 'cash';
      const accountType = asString(body.accountType || 'Cash', 255) || 'Cash';
      const accountId = asGuid(body.accountId);
      const categoryGuid = asGuid(body.categoryId);
      const payeeGuid = asGuid(body.payeeId);
      const isPlanned = asBool(body.isPlanned, false);
      const excludeFromStats = asBool(body.excludeFromStats, false);
      const refundLinked = asBool(body.refundLinked, false);
      const note = body.note ? asString(body.note, 2000) : null;
      const externalUrl = body.externalUrl ? asString(body.externalUrl, 2048) : null;
      const externalReference = body.externalReference
        ? asString(body.externalReference, 255)
        : null;
      const originalAmount = originalAmountOf(body);
      const originalCurrencyCode = body.originalCurrencyCode
        ? asString(body.originalCurrencyCode, 16)
        : null;

      let transferNature = '';
      let transferId: string | null = null;
      const toAccountId = asGuid(body.toAccountId);
      if (transactionType === 'transfer') {
        transferNature = asString(body.transferNature || 'account', 50) || 'account';
        if (transferNature === 'portfolio') {
          transferId = asString(body.toPortfolioId || 'none', 255) || 'none';
        } else {
          transferId = toAccountId;
          if (!toAccountId) {
            return res.status(400).json({ ok: false, message: 'Select a destination account.' });
          }
          if (accountId && toAccountId === accountId) {
            return res.status(400).json({ ok: false, message: 'From and To accounts must differ.' });
          }
        }
      }

      const timeRaw = body.time ? new Date(String(body.time)) : new Date();
      const time = Number.isNaN(timeRaw.getTime()) ? new Date() : timeRaw;
      const locationJson = locationJsonOf(body);
      const paidFrom = Array.isArray(body.paidFrom)
        ? body.paidFrom
            .map((row) => ({
              accountId: asGuid(row.accountId),
              amount: Math.abs(asNumber(row.amount, 0)),
            }))
            .filter((row) => row.accountId && row.amount > 0)
        : [];

      const pool = await getPool();
      const tx = new sql.Transaction(pool);
      await tx.begin();
      let createdId = randomUUID();

      try {
        if (transactionType === 'transfer' && transferNature === 'account') {
          if (!accountId || !toAccountId) {
            await tx.rollback();
            return res.status(400).json({ ok: false, message: 'Select a destination account.' });
          }
          const resolved = await resolveTargetAmount(
            tx,
            user.id,
            accountId,
            toAccountId,
            absAmount,
            body.targetAmount
          );
          if ('error' in resolved) {
            await tx.rollback();
            return res.status(400).json({ ok: false, message: resolved.error });
          }
          const fromExternal = buildCommonExternal(body, {
            targetAmount: resolved.targetAmount,
            sourceAmount: absAmount,
          });
          createdId = await writeAccountTransferPair(tx, {
            userId: user.id,
            fromId: accountId,
            toId: toAccountId,
            fromAccount: resolved.from,
            toAccount: resolved.to,
            amount: absAmount,
            targetAmount: resolved.targetAmount,
            note,
            time,
            paymentType,
            isPlanned,
            excludeFromStats,
            refundLinked,
            originalAmount,
            originalCurrencyCode,
            externalUrl,
            externalReference,
            locationJson,
            fromExternal,
          });
          if (!isPlanned) {
            await applyTransferBalances(
              tx,
              accountId,
              toAccountId,
              absAmount,
              resolved.targetAmount,
              'account',
              null,
              resolved.from.currencyCode
            );
          }
        } else {
          const externalData = withPortfolioCashFlag(
            buildCommonExternal(body, {
              targetAmount:
                body.targetAmount === null || body.targetAmount === undefined || body.targetAmount === ''
                  ? null
                  : asNumber(body.targetAmount),
            }),
            transferNature,
            transferId
          );
          const amount =
            transactionType === 'transfer' && transferNature === 'portfolio' ? -absAmount : signedAmount;
          await insertTransaction(tx, {
            id: createdId,
            amount,
            note,
            time,
            userId: user.id,
            accountType,
            paymentType,
            transactionType,
            currencyCode,
            transferId,
            externalData,
            transferNature,
            refundLinked,
            categoryId: categoryGuid,
            accountId,
            payeeId: payeeGuid,
            isPlanned,
            originalAmount,
            originalCurrencyCode,
            externalUrl,
            externalReference,
            locationJson,
            excludeFromStats,
          });

          if (!isPlanned) {
            if (paidFrom.length > 0 && transactionType === 'expense') {
              for (const row of paidFrom) {
                if (row.accountId) {
                  await adjustAccountBalance(tx, row.accountId, -row.amount);
                }
              }
            } else if (accountId) {
              if (transactionType === 'expense') {
                await adjustAccountBalance(tx, accountId, -absAmount);
              } else if (transactionType === 'income') {
                await adjustAccountBalance(tx, accountId, absAmount);
              } else if (transactionType === 'transfer') {
                await applyTransferBalances(
                  tx,
                  accountId,
                  null,
                  absAmount,
                  absAmount,
                  transferNature,
                  transferId,
                  currencyCode
                );
              }
            }
          }
        }

        await tx.commit();
      } catch (err) {
        await tx.rollback();
        throw err;
      }

      const created = await loadTxnById(pool, user.id, createdId);
      return res.status(201).json({
        ok: true,
        transaction: mapRow((created || {}) as Record<string, unknown>),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create transaction.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.patch('/api/transactions/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = asGuid(req.params.id);
      if (!id) return res.status(400).json({ ok: false, message: 'Invalid transaction id.' });
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as CreateBody;
      const pool = await getPool();
      await pairUnpairedAccountTransfers(pool, user.id);

      const existing = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id).query(`
          SELECT * FROM dbo.Transactions
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      const clicked = existing.recordset?.[0] as Record<string, unknown> | undefined;
      if (!clicked) return res.status(404).json({ ok: false, message: 'Transaction not found.' });
      const oldRow = await canonicalTransferRow(pool, user.id, clicked);
      const oldMate = await findPairMate(pool, user.id, oldRow);
      const canonicalId = asGuid(oldRow.id) || id;

      const transactionType = asString(body.transactionType || 'expense', 32).toLowerCase();
      if (!['expense', 'income', 'transfer'].includes(transactionType)) {
        return res.status(400).json({ ok: false, message: 'Invalid transaction type.' });
      }
      const absAmount = Math.abs(asNumber(body.amount, 0));
      if (absAmount <= 0) {
        return res.status(400).json({ ok: false, message: 'Amount is required.' });
      }
      const signedAmount = transactionType === 'expense' ? -absAmount : absAmount;
      const currencyCode = asString(body.currencyCode || 'INR', 16) || 'INR';
      const paymentType = asString(body.paymentType || 'cash', 255) || 'cash';
      const accountType = asString(body.accountType || 'Cash', 255) || 'Cash';
      const accountId = asGuid(body.accountId);
      const categoryGuid = asGuid(body.categoryId);
      const payeeGuid = asGuid(body.payeeId);
      const isPlanned = asBool(body.isPlanned, false);
      const excludeFromStats = asBool(body.excludeFromStats, false);
      const refundLinked = asBool(body.refundLinked, false);
      const note = body.note ? asString(body.note, 2000) : null;
      const externalUrl = body.externalUrl ? asString(body.externalUrl, 2048) : null;
      const externalReference = body.externalReference
        ? asString(body.externalReference, 255)
        : null;
      const originalAmount = originalAmountOf(body);
      const originalCurrencyCode = body.originalCurrencyCode
        ? asString(body.originalCurrencyCode, 16)
        : null;

      let transferNature = '';
      let transferId: string | null = null;
      const toAccountId = asGuid(body.toAccountId);
      if (transactionType === 'transfer') {
        transferNature = asString(body.transferNature || 'account', 50) || 'account';
        if (transferNature === 'portfolio') {
          transferId = asString(body.toPortfolioId || 'none', 255) || 'none';
        } else {
          transferId = toAccountId;
          if (!toAccountId) {
            return res.status(400).json({ ok: false, message: 'Select a destination account.' });
          }
        }
      }

      const timeRaw = body.time ? new Date(String(body.time)) : new Date();
      const time = Number.isNaN(timeRaw.getTime()) ? new Date() : timeRaw;
      const locationJson = locationJsonOf(body);
      const paidFrom = Array.isArray(body.paidFrom)
        ? body.paidFrom
            .map((row) => ({
              accountId: asGuid(row.accountId),
              amount: Math.abs(asNumber(row.amount, 0)),
            }))
            .filter((row) => row.accountId && row.amount > 0)
        : [];

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await reverseTransactionBalances(tx, oldRow);

        if (transactionType === 'transfer' && transferNature === 'account') {
          if (!accountId || !toAccountId) {
            await tx.rollback();
            return res.status(400).json({ ok: false, message: 'Select a destination account.' });
          }
          const resolved = await resolveTargetAmount(
            tx,
            user.id,
            accountId,
            toAccountId,
            absAmount,
            body.targetAmount
          );
          if ('error' in resolved) {
            await tx.rollback();
            return res.status(400).json({ ok: false, message: resolved.error });
          }
          const fromExternal = buildCommonExternal(body, {
            targetAmount: resolved.targetAmount,
            sourceAmount: absAmount,
          });
          const existingToId =
            oldMate && transferRoleOf(oldMate) === 'to' ? asGuid(oldMate.id) : asGuid(oldMate?.id);
          await writeAccountTransferPair(tx, {
            userId: user.id,
            fromId: accountId,
            toId: toAccountId,
            fromAccount: resolved.from,
            toAccount: resolved.to,
            amount: absAmount,
            targetAmount: resolved.targetAmount,
            note,
            time,
            paymentType,
            isPlanned,
            excludeFromStats,
            refundLinked,
            originalAmount,
            originalCurrencyCode,
            externalUrl,
            externalReference,
            locationJson,
            fromExternal,
            existingFromId: canonicalId,
            existingToId: existingToId && existingToId !== canonicalId ? existingToId : null,
            pairId: transferPairIdOf(oldRow) || randomUUID(),
          });
          if (!isPlanned) {
            await applyTransferBalances(
              tx,
              accountId,
              toAccountId,
              absAmount,
              resolved.targetAmount,
              'account',
              null,
              resolved.from.currencyCode
            );
          }
        } else {
          if (oldMate) {
            const mateId = asGuid(oldMate.id);
            if (mateId) await softDeleteTransaction(tx, user.id, mateId);
          }
          const externalData = withPortfolioCashFlag(
            buildCommonExternal(body, {
              targetAmount:
                body.targetAmount === null || body.targetAmount === undefined || body.targetAmount === ''
                  ? null
                  : asNumber(body.targetAmount),
            }),
            transferNature,
            transferId
          );
          const amount =
            transactionType === 'transfer' && transferNature === 'portfolio' ? -absAmount : signedAmount;
          await updateTransactionRow(tx, user.id, {
            id: canonicalId,
            amount,
            note,
            time,
            userId: user.id,
            accountType,
            paymentType,
            transactionType,
            currencyCode,
            transferId,
            externalData,
            transferNature,
            refundLinked,
            categoryId: categoryGuid,
            accountId,
            payeeId: payeeGuid,
            isPlanned,
            originalAmount,
            originalCurrencyCode,
            externalUrl,
            externalReference,
            locationJson,
            excludeFromStats,
          });

          if (!isPlanned) {
            if (paidFrom.length > 0 && transactionType === 'expense') {
              for (const row of paidFrom) {
                if (row.accountId) await adjustAccountBalance(tx, row.accountId, -row.amount);
              }
            } else if (accountId) {
              if (transactionType === 'expense') await adjustAccountBalance(tx, accountId, -absAmount);
              else if (transactionType === 'income') await adjustAccountBalance(tx, accountId, absAmount);
              else if (transactionType === 'transfer') {
                await applyTransferBalances(
                  tx,
                  accountId,
                  null,
                  absAmount,
                  absAmount,
                  transferNature,
                  transferId,
                  currencyCode
                );
              }
            }
          }
        }

        await tx.commit();
      } catch (err) {
        await tx.rollback();
        throw err;
      }

      const updated = await loadTxnById(pool, user.id, canonicalId);
      return res.json({
        ok: true,
        transaction: mapRow((updated || {}) as Record<string, unknown>),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update transaction.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/transactions/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = asGuid(req.params.id);
      if (!id) return res.status(400).json({ ok: false, message: 'Invalid transaction id.' });
      const pool = await getPool();
      await pairUnpairedAccountTransfers(pool, user.id);
      const existing = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id).query(`
          SELECT * FROM dbo.Transactions
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      const clicked = existing.recordset?.[0] as Record<string, unknown> | undefined;
      if (!clicked) return res.status(404).json({ ok: false, message: 'Transaction not found.' });
      const oldRow = await canonicalTransferRow(pool, user.id, clicked);
      const mate = await findPairMate(pool, user.id, oldRow);

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await reverseTransactionBalances(tx, oldRow);
        const canonicalId = asGuid(oldRow.id);
        if (canonicalId) await softDeleteTransaction(tx, user.id, canonicalId);
        const mateId = mate ? asGuid(mate.id) : null;
        if (mateId && mateId !== canonicalId) await softDeleteTransaction(tx, user.id, mateId);
        const clickedId = asGuid(clicked.id);
        if (clickedId && clickedId !== canonicalId && clickedId !== mateId) {
          await softDeleteTransaction(tx, user.id, clickedId);
        }
        await tx.commit();
      } catch (err) {
        await tx.rollback();
        throw err;
      }
      return res.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete transaction.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
