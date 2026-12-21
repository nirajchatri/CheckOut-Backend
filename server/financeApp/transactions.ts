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
  const s = String(value || '').trim();
  return GUID_RE.test(s) ? s : null;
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

function mapRow(row: Record<string, unknown>) {
  let externalData: Record<string, unknown> | null = null;
  if (row.externalData) {
    try {
      externalData = JSON.parse(String(row.externalData));
    } catch {
      externalData = null;
    }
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
    id: String(row.id),
    amount: Number(row.amount),
    note: row.note ? String(row.note) : null,
    time: row.time ? new Date(row.time as Date).toISOString() : null,
    userId: row.userId == null ? null : Number(row.userId),
    accountType: String(row.accountType || ''),
    paymentType: String(row.paymentType || ''),
    transactionType: String(row.transactionType || ''),
    currencyCode: String(row.currencyCode || 'INR'),
    transferId: row.transferId ? String(row.transferId) : null,
    transferNature: String(row.transferNature || ''),
    refundLinked: Boolean(row.refundLinked),
    accountId: row.accountId ? String(row.accountId) : null,
    categoryId: row.categoryId ? String(row.categoryId) : null,
    payeeId: row.payeeId ? String(row.payeeId) : null,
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

async function reverseTransactionBalances(
  runner: sql.ConnectionPool | sql.Transaction,
  row: Record<string, unknown>
): Promise<void> {
  if (Boolean(row.isPlanned)) return;
  const type = String(row.transactionType || '').toLowerCase();
  const abs = Math.abs(asNumber(row.amount, 0));
  const accountId = asGuid(row.accountId);
  let paidFrom: Array<{ accountId: string; amount: number }> = [];
  if (row.externalData) {
    try {
      const ed = JSON.parse(String(row.externalData));
      if (Array.isArray(ed?.paidFrom)) {
        paidFrom = ed.paidFrom
          .map((p: { accountId?: string; amount?: number }) => ({
            accountId: asGuid(p.accountId) || '',
            amount: Math.abs(asNumber(p.amount, 0)),
          }))
          .filter((p: { accountId: string; amount: number }) => p.accountId && p.amount > 0);
      }
    } catch {
      /* ignore */
    }
  }
  if (paidFrom.length && type === 'expense') {
    for (const p of paidFrom) {
      await adjustAccountBalance(runner, p.accountId, p.amount);
    }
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
      let target = abs;
      try {
        const ed = row.externalData ? JSON.parse(String(row.externalData)) : null;
        if (ed?.targetAmount != null) target = Math.abs(asNumber(ed.targetAmount, abs));
      } catch {
        /* ignore */
      }
      await adjustAccountBalance(runner, toId, -target);
    }
  }
}

export function registerTransactionRoutes(app: Express) {
  app.get('/api/transactions', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 2000);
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
      const result = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id).query(`
          SELECT * FROM dbo.Transactions
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      const row = result.recordset?.[0];
      if (!row) return res.status(404).json({ ok: false, message: 'Transaction not found.' });
      return res.json({ ok: true, transaction: mapRow(row as Record<string, unknown>) });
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

      const signedAmount =
        transactionType === 'expense' ? -absAmount : absAmount;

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
      const originalAmount =
        body.originalAmount === null || body.originalAmount === undefined || body.originalAmount === ''
          ? null
          : asNumber(body.originalAmount);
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

      let locationJson: string | null = null;
      if (body.location && typeof body.location === 'object') {
        const lat = body.location.lat;
        const lng = body.location.lng;
        locationJson = JSON.stringify({
          lat: lat == null || !Number.isFinite(Number(lat)) ? null : Number(lat),
          lng: lng == null || !Number.isFinite(Number(lng)) ? null : Number(lng),
          label: body.location.label ? asString(body.location.label, 500) : null,
        });
      }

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

      const tagIds = Array.isArray(body.tagIds)
        ? body.tagIds.map((t) => asString(t, 64)).filter(Boolean).slice(0, 50)
        : [];
      const tagNames = Array.isArray(body.tagNames)
        ? body.tagNames.map((t) => asString(t, 80)).filter(Boolean).slice(0, 50)
        : [];

      const externalData = {
        appCategoryId: body.appCategoryId ? asString(body.appCategoryId, 64) : null,
        categoryName: body.categoryName ? asString(body.categoryName, 120) : null,
        categoryIcon: body.categoryIcon ? asString(body.categoryIcon, 32) : null,
        categoryColor: body.categoryColor ? asString(body.categoryColor, 16) : null,
        appPayeeId: body.payeeId && !payeeGuid ? asString(body.payeeId, 64) : null,
        payeeName: body.payeeName ? asString(body.payeeName, 200) : null,
        tagIds,
        tagNames,
        paidFrom: paidFrom.length
          ? paidFrom.map((p) => ({ accountId: p.accountId, amount: p.amount }))
          : undefined,
        splits: splits.length ? splits : undefined,
        attachments: Array.isArray(body.attachments) ? body.attachments.slice(0, 20) : undefined,
        targetAmount:
          body.targetAmount === null || body.targetAmount === undefined || body.targetAmount === ''
            ? null
            : asNumber(body.targetAmount),
      };

      const id = randomUUID();
      const pool = await getPool();
      const tx = new sql.Transaction(pool);
      await tx.begin();

      try {
        const request = new sql.Request(tx);
        await request
          .input('id', sql.UniqueIdentifier, id)
          .input('amount', sql.Decimal(18, 4), signedAmount)
          .input('note', sql.NVarChar(2000), note)
          .input('time', sql.DateTime2, time)
          .input('userId', sql.Int, user.id)
          .input('accountType', sql.NVarChar(255), accountType)
          .input('paymentType', sql.NVarChar(255), paymentType)
          .input('transactionType', sql.NVarChar(255), transactionType)
          .input('refAmount', sql.Decimal(18, 4), signedAmount)
          .input('currencyCode', sql.NVarChar(16), currencyCode)
          .input('transferId', sql.NVarChar(255), transferId)
          .input('externalData', sql.NVarChar(sql.MAX), JSON.stringify(externalData))
          .input('commissionRate', sql.Decimal(18, 4), 0)
          .input('refCommissionRate', sql.Decimal(18, 4), 0)
          .input('cashbackAmount', sql.Decimal(18, 4), 0)
          .input('transferNature', sql.NVarChar(50), transferNature)
          .input('refundLinked', sql.Bit, refundLinked)
          .input('categoryId', sql.UniqueIdentifier, categoryGuid)
          .input('accountId', sql.UniqueIdentifier, accountId)
          .input('payeeId', sql.UniqueIdentifier, payeeGuid)
          .input('payeeLocked', sql.Bit, false)
          .input('isPlanned', sql.Bit, isPlanned)
          .input('originalAmount', sql.Decimal(18, 4), originalAmount)
          .input('originalCurrencyCode', sql.NVarChar(16), originalCurrencyCode)
          .input('externalUrl', sql.NVarChar(2048), externalUrl)
          .input('externalReference', sql.NVarChar(255), externalReference)
          .input('location', sql.NVarChar(sql.MAX), locationJson)
          .input('excludeFromStats', sql.Bit, excludeFromStats)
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
              await adjustAccountBalance(tx, accountId, -absAmount);
              if (transferNature === 'account' && toAccountId) {
                const targetAmt =
                  body.targetAmount === null ||
                  body.targetAmount === undefined ||
                  body.targetAmount === ''
                    ? absAmount
                    : Math.abs(asNumber(body.targetAmount, absAmount));
                await adjustAccountBalance(tx, toAccountId, targetAmt);
              }
            }
          }
        }

        await tx.commit();
      } catch (err) {
        await tx.rollback();
        throw err;
      }

      const created = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id).query(`
          SELECT * FROM dbo.Transactions WHERE id = @id
        `);

      return res.status(201).json({
        ok: true,
        transaction: mapRow((created.recordset?.[0] || {}) as Record<string, unknown>),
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

      const existing = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id).query(`
          SELECT * FROM dbo.Transactions
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      const oldRow = existing.recordset?.[0] as Record<string, unknown> | undefined;
      if (!oldRow) return res.status(404).json({ ok: false, message: 'Transaction not found.' });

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
      const originalAmount =
        body.originalAmount === null || body.originalAmount === undefined || body.originalAmount === ''
          ? null
          : asNumber(body.originalAmount);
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

      let locationJson: string | null = null;
      if (body.location && typeof body.location === 'object') {
        locationJson = JSON.stringify({
          lat: body.location.lat == null || !Number.isFinite(Number(body.location.lat)) ? null : Number(body.location.lat),
          lng: body.location.lng == null || !Number.isFinite(Number(body.location.lng)) ? null : Number(body.location.lng),
          label: body.location.label ? asString(body.location.label, 500) : null,
        });
      }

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
      const tagIds = Array.isArray(body.tagIds)
        ? body.tagIds.map((t) => asString(t, 64)).filter(Boolean).slice(0, 50)
        : [];
      const tagNames = Array.isArray(body.tagNames)
        ? body.tagNames.map((t) => asString(t, 80)).filter(Boolean).slice(0, 50)
        : [];

      const externalData = {
        appCategoryId: body.appCategoryId ? asString(body.appCategoryId, 64) : null,
        categoryName: body.categoryName ? asString(body.categoryName, 120) : null,
        categoryIcon: body.categoryIcon ? asString(body.categoryIcon, 32) : null,
        categoryColor: body.categoryColor ? asString(body.categoryColor, 16) : null,
        appPayeeId: body.payeeId && !payeeGuid ? asString(body.payeeId, 64) : null,
        payeeName: body.payeeName ? asString(body.payeeName, 200) : null,
        tagIds,
        tagNames,
        paidFrom: paidFrom.length
          ? paidFrom.map((p) => ({ accountId: p.accountId, amount: p.amount }))
          : undefined,
        splits: splits.length ? splits : undefined,
        attachments: Array.isArray(body.attachments) ? body.attachments.slice(0, 20) : undefined,
        targetAmount:
          body.targetAmount === null || body.targetAmount === undefined || body.targetAmount === ''
            ? null
            : asNumber(body.targetAmount),
      };

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await reverseTransactionBalances(tx, oldRow);

        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, id)
          .input('userId', sql.Int, user.id)
          .input('amount', sql.Decimal(18, 4), signedAmount)
          .input('note', sql.NVarChar(2000), note)
          .input('time', sql.DateTime2, time)
          .input('accountType', sql.NVarChar(255), accountType)
          .input('paymentType', sql.NVarChar(255), paymentType)
          .input('transactionType', sql.NVarChar(255), transactionType)
          .input('refAmount', sql.Decimal(18, 4), signedAmount)
          .input('currencyCode', sql.NVarChar(16), currencyCode)
          .input('transferId', sql.NVarChar(255), transferId)
          .input('externalData', sql.NVarChar(sql.MAX), JSON.stringify(externalData))
          .input('transferNature', sql.NVarChar(50), transferNature)
          .input('refundLinked', sql.Bit, refundLinked)
          .input('categoryId', sql.UniqueIdentifier, categoryGuid)
          .input('accountId', sql.UniqueIdentifier, accountId)
          .input('payeeId', sql.UniqueIdentifier, payeeGuid)
          .input('isPlanned', sql.Bit, isPlanned)
          .input('originalAmount', sql.Decimal(18, 4), originalAmount)
          .input('originalCurrencyCode', sql.NVarChar(16), originalCurrencyCode)
          .input('externalUrl', sql.NVarChar(2048), externalUrl)
          .input('externalReference', sql.NVarChar(255), externalReference)
          .input('location', sql.NVarChar(sql.MAX), locationJson)
          .input('excludeFromStats', sql.Bit, excludeFromStats).query(`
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

        if (!isPlanned) {
          if (paidFrom.length > 0 && transactionType === 'expense') {
            for (const row of paidFrom) {
              if (row.accountId) await adjustAccountBalance(tx, row.accountId, -row.amount);
            }
          } else if (accountId) {
            if (transactionType === 'expense') await adjustAccountBalance(tx, accountId, -absAmount);
            else if (transactionType === 'income') await adjustAccountBalance(tx, accountId, absAmount);
            else if (transactionType === 'transfer') {
              await adjustAccountBalance(tx, accountId, -absAmount);
              if (transferNature === 'account' && toAccountId) {
                const targetAmt =
                  body.targetAmount === null ||
                  body.targetAmount === undefined ||
                  body.targetAmount === ''
                    ? absAmount
                    : Math.abs(asNumber(body.targetAmount, absAmount));
                await adjustAccountBalance(tx, toAccountId, targetAmt);
              }
            }
          }
        }

        await tx.commit();
      } catch (err) {
        await tx.rollback();
        throw err;
      }

      const updated = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id).query(`SELECT * FROM dbo.Transactions WHERE id = @id`);
      return res.json({
        ok: true,
        transaction: mapRow((updated.recordset?.[0] || {}) as Record<string, unknown>),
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
      const existing = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id).query(`
          SELECT * FROM dbo.Transactions
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      const oldRow = existing.recordset?.[0] as Record<string, unknown> | undefined;
      if (!oldRow) return res.status(404).json({ ok: false, message: 'Transaction not found.' });

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await reverseTransactionBalances(tx, oldRow);
        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, id)
          .input('userId', sql.Int, user.id).query(`
            UPDATE dbo.Transactions
            SET deletedAt = SYSDATETIME(), deletionReason = N'user', updatedAt = SYSDATETIME()
            WHERE id = @id AND userId = @userId
          `);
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
