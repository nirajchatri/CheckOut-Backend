import type { Express, Request } from 'express';
import { getPool, getReadPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';
import { ensureScaleSchema, recordTombstone } from './scaleSchema.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseSince(raw: unknown): Date | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function loadSnapshot(userId: number, since: Date | null) {
  const pool = await getReadPool();
  await ensureScaleSchema(pool);
  const accountReq = pool.request().input('userId', sql.Int, userId);
  const txnReq = pool.request().input('userId', sql.Int, userId);
  const loanReq = pool.request().input('userId', sql.Int, userId);
  const payReq = pool.request().input('userId', sql.Int, userId);
  const payeeReq = pool.request().input('userId', sql.Int, userId);
  if (since) {
    accountReq.input('since', sql.DateTime2, since);
    txnReq.input('since', sql.DateTime2, since);
    loanReq.input('since', sql.DateTime2, since);
    payReq.input('since', sql.DateTime2, since);
    payeeReq.input('since', sql.DateTime2, since);
  }

  const accounts = await accountReq.query(`
    SELECT id, userId, name, [type], accountCategory, currencyCode, initialBalance, creditLimit,
           currentBalance, status, excludeFromStats
    FROM dbo.Accounts
    WHERE userId = @userId
    ${since ? '' : ''}
  `);
  const transactions = await txnReq.query(`
    SELECT TOP 2000 id, userId, amount, note, [time], accountId, categoryId, payeeId, transactionType,
           paymentType, currencyCode, deletedAt, createdAt, updatedAt
    FROM dbo.Transactions
    WHERE userId = @userId
      ${since ? 'AND updatedAt >= @since' : 'AND deletedAt IS NULL AND [time] >= DATEADD(MONTH, -24, SYSDATETIME())'}
    ORDER BY [time] DESC, createdAt DESC
  `);
  const loans = await loanReq.query(`
    SELECT id, userId, accountId, loanType, originalPrincipal, interestRate, termMonths, startDate,
           plannedPayment, minPayment, lenderName, updatedAt
    FROM dbo.LoanDetails
    WHERE userId = @userId
      ${since ? 'AND updatedAt >= @since' : ''}
  `);
  const payments = await payReq.query(`
    SELECT id, userId, name, amount, currencyCode, nextDueDate, status, updatedAt, deletedAt
    FROM dbo.PaymentSubscriptions
    WHERE userId = @userId
      ${since ? 'AND updatedAt >= @since' : 'AND deletedAt IS NULL'}
  `);
  const payees = await payeeReq.query(`
    SELECT id, user_id AS userId, name, category_id AS categoryId, sort_order AS sortOrder
    FROM dbo.Payees
    WHERE user_id = @userId
  `);

  let tombstones: Array<{ collection: string; id: string; deletedAt: string | null }> = [];
  if (since) {
    const tombs = await pool
      .request()
      .input('userId', sql.Int, userId)
      .input('since', sql.DateTime2, since)
      .query(`
        SELECT collection, row_id AS id, deleted_at AS deletedAt
        FROM dbo.app_sync_tombstones
        WHERE user_id = @userId AND deleted_at >= @since
      `);
    tombstones = (tombs.recordset || []).map((row: Record<string, unknown>) => ({
      collection: String(row.collection),
      id: String(row.id),
      deletedAt: iso(row.deletedAt),
    }));
    for (const row of (transactions.recordset || []) as Array<Record<string, unknown>>) {
      if (row.deletedAt) {
        tombstones.push({
          collection: 'transactions',
          id: String(row.id),
          deletedAt: iso(row.deletedAt),
        });
      }
    }
  }

  const cursor = new Date().toISOString();
  return {
    cursor,
    accounts: accounts.recordset || [],
    transactions: ((transactions.recordset || []) as Array<Record<string, unknown>>).filter((row) => !row.deletedAt),
    loans: loans.recordset || [],
    payments: ((payments.recordset || []) as Array<Record<string, unknown>>).filter((row) => !row.deletedAt),
    payees: payees.recordset || [],
    tombstones,
  };
}

export function registerSyncRoutes(app: Express) {
  app.get('/api/sync/snapshot', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const data = await loadSnapshot(user.id, null);
      return res.json({ ok: true, mode: 'snapshot', ...data });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load snapshot.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/sync/delta', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const since = parseSince(req.query.since);
      if (!since) {
        const data = await loadSnapshot(user.id, null);
        return res.json({ ok: true, mode: 'snapshot', ...data });
      }
      const ageMs = Date.now() - since.getTime();
      if (ageMs > 30 * 24 * 60 * 60 * 1000) {
        const data = await loadSnapshot(user.id, null);
        return res.json({ ok: true, mode: 'snapshot', reason: 'cursor-too-old', ...data });
      }
      const data = await loadSnapshot(user.id, since);
      return res.json({ ok: true, mode: 'delta', ...data });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load delta.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/finance/summary', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getReadPool();
      const accounts = await pool.request().input('userId', sql.Int, user.id).query(`
        SELECT COUNT(*) AS accountCount,
               SUM(ISNULL(currentBalance, 0)) AS totalBalance
        FROM dbo.Accounts
        WHERE userId = @userId
      `);
      const txns = await pool.request().input('userId', sql.Int, user.id).query(`
        SELECT COUNT(*) AS transactionCount
        FROM dbo.Transactions
        WHERE userId = @userId AND deletedAt IS NULL
      `);
      return res.json({
        ok: true,
        accountCount: Number(accounts.recordset?.[0]?.accountCount || 0),
        totalBalance: Number(accounts.recordset?.[0]?.totalBalance || 0),
        transactionCount: Number(txns.recordset?.[0]?.transactionCount || 0),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load summary.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/sync/outbox', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureScaleSchema(pool);
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      const results: Array<Record<string, unknown>> = [];
      for (const raw of items.slice(0, 100)) {
        const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        const collection = String(item.collection || '');
        const op = String(item.op || '');
        const row = item.row && typeof item.row === 'object' ? (item.row as Record<string, unknown>) : {};
        const id = String(row.id || item.id || '').trim();
        const clientUpdatedAt = parseSince(item.clientUpdatedAt || row.updatedAt);
        if (!collection || !id) {
          results.push({ id, ok: false, message: 'Missing collection or id.' });
          continue;
        }
        if (collection === 'transactions' && op === 'delete') {
          const existing = await pool
            .request()
            .input('id', sql.UniqueIdentifier, id)
            .input('userId', sql.Int, user.id)
            .query(`SELECT TOP 1 updatedAt FROM dbo.Transactions WHERE id = @id AND userId = @userId`);
          const serverUpdated = parseSince(existing.recordset?.[0]?.updatedAt);
          if (serverUpdated && clientUpdatedAt && serverUpdated.getTime() > clientUpdatedAt.getTime()) {
            results.push({ id, ok: false, conflict: true, serverUpdatedAt: serverUpdated.toISOString() });
            continue;
          }
          await pool
            .request()
            .input('id', sql.UniqueIdentifier, id)
            .input('userId', sql.Int, user.id)
            .query(`
              UPDATE dbo.Transactions
              SET deletedAt = SYSDATETIME(), deletionReason = N'sync', updatedAt = SYSDATETIME()
              WHERE id = @id AND userId = @userId AND deletedAt IS NULL
            `);
          await recordTombstone(pool, user.id, 'transactions', id);
          results.push({ id, ok: true });
          continue;
        }
        if (collection === 'transactions' && (op === 'upsert' || op === 'update')) {
          const existing = await pool
            .request()
            .input('id', sql.UniqueIdentifier, id)
            .input('userId', sql.Int, user.id)
            .query(`SELECT TOP 1 amount, note, updatedAt FROM dbo.Transactions WHERE id = @id AND userId = @userId`);
          const current = existing.recordset?.[0];
          const serverUpdated = parseSince(current?.updatedAt);
          if (serverUpdated && clientUpdatedAt && serverUpdated.getTime() > clientUpdatedAt.getTime()) {
            results.push({
              id,
              ok: false,
              conflict: true,
              serverUpdatedAt: serverUpdated.toISOString(),
              serverRow: current,
            });
            continue;
          }
          if (current) {
            await pool
              .request()
              .input('id', sql.UniqueIdentifier, id)
              .input('userId', sql.Int, user.id)
              .input('note', sql.NVarChar(2000), row.note == null ? null : String(row.note).slice(0, 2000))
              .query(`
                UPDATE dbo.Transactions
                SET note = COALESCE(@note, note), updatedAt = SYSDATETIME()
                WHERE id = @id AND userId = @userId AND deletedAt IS NULL
              `);
            results.push({ id, ok: true, moneyLocked: true });
            continue;
          }
        }
        results.push({
          id,
          ok: false,
          message: 'Outbox applies note edits and deletes. New money rows use the existing finance APIs.',
        });
      }
      return res.json({ ok: true, results, serverWinsMoney: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to apply outbox.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
