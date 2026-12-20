import sql from 'mssql';
import { getPool as getCheckoutPool } from './checkoutCms/db/pool.js';

function mapAccount(row) {
  const bankExternal = row.externalId != null ? String(row.externalId) : '';
  const bankMatch = /^bank:(\d+)$/i.exec(bankExternal);
  return {
    id: row.id != null ? String(row.id) : '',
    userId: Number(row.userId) || 0,
    bankId: bankMatch ? Number(bankMatch[1]) : null,
    accountCategory: String(row.accountCategory || ''),
    accountType: String(row.type || ''),
    accountName: String(row.name || ''),
    currency: String(row.currencyCode || 'INR'),
    initialBalance: Number(row.initialBalance) || 0,
    creditLimit: Number(row.creditLimit) || 0,
    defaultPaymentType: String(row.defaultPaymentType || 'none'),
    externalUrl: row.externalUrl != null ? String(row.externalUrl) : '',
    icon: row.logoIcon != null ? String(row.logoIcon) : '',
    status: row.status != null ? String(row.status) : 'active',
    createdAt: null,
  };
}

/** Existing checkout.dbo.Accounts schema (GUID id, camelCase columns). */
export async function ensureAppAccountsTable(_pool) {
  // Table already exists in checkout DB — do not recreate.
}

export async function listCheckoutAppAccounts(req, res) {
  const userId = Number(req.query?.userId || req.body?.userId);
  if (!Number.isFinite(userId) || userId <= 0) {
    return res.status(400).json({ ok: false, message: 'userId is required.' });
  }
  try {
    const pool = await getCheckoutPool();
    const result = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT id, userId, name, [type], accountCategory, currencyCode, initialBalance, creditLimit,
             currentBalance, defaultPaymentType, externalUrl, logoIcon, externalId, status
      FROM dbo.Accounts
      WHERE userId = @userId
      ORDER BY name ASC
    `);
    return res.json({ ok: true, accounts: (result.recordset || []).map(mapAccount) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load accounts.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function createCheckoutAppAccount(req, res) {
  const userId = Number(req.body?.userId);
  const accountName = String(req.body?.accountName ?? '').trim();
  const accountType = String(req.body?.accountType ?? '').trim();
  const accountCategory = String(req.body?.accountCategory ?? '').trim();
  if (!Number.isFinite(userId) || userId <= 0) {
    return res.status(400).json({ ok: false, message: 'userId is required.' });
  }
  if (!accountName) return res.status(400).json({ ok: false, message: 'Account name is required.' });
  if (!accountType) return res.status(400).json({ ok: false, message: 'Account type is required.' });
  try {
    const pool = await getCheckoutPool();
    const balance = Number(req.body?.initialBalance) || 0;
    const creditLimit = Number(req.body?.creditLimit) || 0;
    const bankId = Number(req.body?.bankId) > 0 ? Number(req.body.bankId) : null;
    const externalId = bankId ? `bank:${bankId}` : null;
    const inserted = await pool
      .request()
      .input('userId', sql.Int, userId)
      .input('name', sql.NVarChar, accountName)
      .input('type', sql.NVarChar, accountType)
      .input('accountCategory', sql.NVarChar, accountCategory || 'Everyday money')
      .input('currencyCode', sql.NVarChar, String(req.body?.currency || 'INR').trim() || 'INR')
      .input('initialBalance', sql.Decimal(18, 2), balance)
      .input('creditLimit', sql.Decimal(18, 2), creditLimit)
      .input(
        'defaultPaymentType',
        sql.NVarChar,
        String(req.body?.defaultPaymentType || 'none').trim() || 'none'
      )
      .input('externalUrl', sql.NVarChar, String(req.body?.externalUrl ?? '').trim() || null)
      .input('logoIcon', sql.NVarChar, String(req.body?.icon ?? '').trim() || null)
      .input('externalId', sql.NVarChar, externalId).query(`
        INSERT INTO dbo.Accounts (
          id, userId, name, [type], accountCategory, currencyCode,
          initialBalance, refInitialBalance, currentBalance, refCurrentBalance,
          creditLimit, refCreditLimit, defaultPaymentType, externalUrl, logoIcon,
          externalId, status, excludeFromStats
        )
        OUTPUT INSERTED.id, INSERTED.userId, INSERTED.name, INSERTED.[type], INSERTED.accountCategory,
               INSERTED.currencyCode, INSERTED.initialBalance, INSERTED.creditLimit,
               INSERTED.currentBalance, INSERTED.defaultPaymentType, INSERTED.externalUrl,
               INSERTED.logoIcon, INSERTED.externalId, INSERTED.status
        VALUES (
          NEWID(), @userId, @name, @type, @accountCategory, @currencyCode,
          @initialBalance, @initialBalance, @initialBalance, @initialBalance,
          @creditLimit, @creditLimit, @defaultPaymentType, @externalUrl, @logoIcon,
          @externalId, N'active', 0
        )
      `);
    return res.json({ ok: true, account: mapAccount(inserted.recordset?.[0] || {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create account.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function deleteCheckoutAppAccount(req, res) {
  const accountId = String(req.params?.accountId || '').trim();
  const userId = Number(req.query?.userId || req.body?.userId);
  if (!accountId) {
    return res.status(400).json({ ok: false, message: 'Invalid account id.' });
  }
  try {
    const pool = await getCheckoutPool();
    const request = pool.request().input('id', sql.UniqueIdentifier, accountId);
    let query = `DELETE FROM dbo.Accounts WHERE id = @id`;
    if (Number.isFinite(userId) && userId > 0) {
      request.input('userId', sql.Int, userId);
      query += ` AND userId = @userId`;
    }
    const result = await request.query(query);
    if (!result.rowsAffected?.[0]) {
      return res.status(404).json({ ok: false, message: 'Account not found.' });
    }
    return res.json({ ok: true, message: 'Account deleted.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete account.';
    return res.status(500).json({ ok: false, message });
  }
}
