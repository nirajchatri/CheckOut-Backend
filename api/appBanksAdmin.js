import sql from 'mssql';
import { getPool as getCheckoutPool } from './checkoutCms/db/pool.js';

function requireSignedIn(req, res) {
  const email = String(req.context?.email || '').trim().toLowerCase();
  if (!email) {
    res.status(401).json({ ok: false, message: 'Sign in required.' });
    return null;
  }
  return email;
}

function mapBank(row) {
  return {
    id: Number(row.id) || 0,
    bankName: String(row.bank_name || ''),
    shortName: row.short_name != null ? String(row.short_name) : '',
    imageUrl: row.image_url != null ? String(row.image_url) : '',
    bankCategory: row.bank_category != null ? String(row.bank_category) : '',
    isPopular: row.is_popular === true || row.is_popular === 1 || row.is_popular === '1',
    isActive: row.is_active === true || row.is_active === 1 || row.is_active === '1',
    orderNo: Number(row.order_no) || 0,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

const BANK_SELECT_COLS = `
  id, bank_name, short_name, image_url, bank_category, is_popular, is_active, order_no, created_at, updated_at
`;

export async function ensureAppBankTables(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_bank', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_bank (
        id INT IDENTITY(1,1) PRIMARY KEY,
        bank_name NVARCHAR(200) NOT NULL,
        short_name NVARCHAR(80) NULL,
        image_url NVARCHAR(MAX) NULL,
        bank_category NVARCHAR(80) NULL,
        is_popular BIT NOT NULL CONSTRAINT DF_app_bank_popular DEFAULT 0,
        is_active BIT NOT NULL CONSTRAINT DF_app_bank_active DEFAULT 1,
        order_no INT NOT NULL CONSTRAINT DF_app_bank_order DEFAULT 0,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_app_bank_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NULL
      );
      CREATE INDEX idx_app_bank_order ON dbo.app_bank(order_no);
    END
  `);
  await pool.request().query(`
    IF COL_LENGTH(N'dbo.app_bank', N'bank_category') IS NULL
    BEGIN
      ALTER TABLE dbo.app_bank ADD bank_category NVARCHAR(80) NULL;
    END
  `);

  const count = await pool.request().query(`SELECT COUNT(*) AS n FROM dbo.app_bank`);
  if (Number(count.recordset?.[0]?.n || 0) > 0) return;

  const seeds = [
    { name: 'State Bank of India', short: 'SBI Bank', popular: 1 },
    { name: 'HDFC Bank', short: 'HDFC Bank', popular: 1 },
    { name: 'Union Bank of India', short: 'Union BOI', popular: 1 },
    { name: 'Kotak Mahindra Bank', short: 'Kotak Bank', popular: 1 },
    { name: 'ICICI Bank', short: 'ICICI Bank', popular: 1 },
    { name: 'Axis Bank', short: 'Axis Bank', popular: 1 },
    { name: 'Canara Bank', short: 'Canara Bank', popular: 1 },
    { name: 'Bank of Baroda', short: 'BOB Bank', popular: 1 },
    { name: 'Indian Bank', short: 'Indian Bank', popular: 1 },
    { name: 'India Post Payments Bank', short: 'India Post Payments', popular: 1 },
    { name: 'Punjab National Bank', short: 'PNB Bank', popular: 1 },
    { name: 'Airtel Payments Bank', short: 'Airtel Payments', popular: 1 },
  ];
  let order = 1;
  for (const seed of seeds) {
    await pool
      .request()
      .input('bankName', sql.NVarChar, seed.name)
      .input('shortName', sql.NVarChar, seed.short)
      .input('isPopular', sql.Bit, seed.popular)
      .input('orderNo', sql.Int, order++).query(`
        INSERT INTO dbo.app_bank (bank_name, short_name, is_popular, is_active, order_no)
        VALUES (@bankName, @shortName, @isPopular, 1, @orderNo)
      `);
  }
}

export async function listCheckoutAppBanks(req, res) {
  if (!requireSignedIn(req, res)) return;
  try {
    const pool = await getCheckoutPool();
    await ensureAppBankTables(pool);
    const result = await pool.request().query(`
      SELECT ${BANK_SELECT_COLS}
      FROM dbo.app_bank
      ORDER BY order_no ASC, id ASC
    `);
    return res.json({ ok: true, banks: (result.recordset || []).map(mapBank) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load banks.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function listCheckoutAppBanksPublic(_req, res) {
  try {
    const pool = await getCheckoutPool();
    await ensureAppBankTables(pool);
    const result = await pool.request().query(`
      SELECT ${BANK_SELECT_COLS}
      FROM dbo.app_bank
      WHERE is_active = 1
      ORDER BY is_popular DESC, order_no ASC, id ASC
    `);
    return res.json({ ok: true, banks: (result.recordset || []).map(mapBank) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load banks.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function createCheckoutAppBank(req, res) {
  if (!requireSignedIn(req, res)) return;
  const bankName = String(req.body?.bankName ?? '').trim();
  if (!bankName) return res.status(400).json({ ok: false, message: 'Bank name is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppBankTables(pool);
    const max = await pool.request().query(`SELECT ISNULL(MAX(order_no), 0) + 1 AS nextNo FROM dbo.app_bank`);
    const inserted = await pool
      .request()
      .input('bankName', sql.NVarChar, bankName)
      .input('shortName', sql.NVarChar, String(req.body?.shortName ?? '').trim() || null)
      .input('imageUrl', sql.NVarChar(sql.MAX), String(req.body?.imageUrl ?? '').trim() || null)
      .input('bankCategory', sql.NVarChar, String(req.body?.bankCategory ?? '').trim() || null)
      .input('isPopular', sql.Bit, req.body?.isPopular ? 1 : 0)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1)
      .input('orderNo', sql.Int, Number(req.body?.orderNo) || Number(max.recordset?.[0]?.nextNo) || 1)
      .query(`
        INSERT INTO dbo.app_bank (bank_name, short_name, image_url, bank_category, is_popular, is_active, order_no)
        OUTPUT INSERTED.id, INSERTED.bank_name, INSERTED.short_name, INSERTED.image_url, INSERTED.bank_category,
               INSERTED.is_popular, INSERTED.is_active, INSERTED.order_no, INSERTED.created_at, INSERTED.updated_at
        VALUES (@bankName, @shortName, @imageUrl, @bankCategory, @isPopular, @isActive, @orderNo)
      `);
    return res.json({ ok: true, bank: mapBank(inserted.recordset?.[0] || {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create bank.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function updateCheckoutAppBank(req, res) {
  if (!requireSignedIn(req, res)) return;
  const bankId = Number(req.params?.bankId);
  if (!Number.isFinite(bankId) || bankId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid bank id.' });
  }
  const bankName = String(req.body?.bankName ?? '').trim();
  if (!bankName) return res.status(400).json({ ok: false, message: 'Bank name is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppBankTables(pool);
    const updated = await pool
      .request()
      .input('id', sql.Int, bankId)
      .input('bankName', sql.NVarChar, bankName)
      .input('shortName', sql.NVarChar, String(req.body?.shortName ?? '').trim() || null)
      .input('imageUrl', sql.NVarChar(sql.MAX), String(req.body?.imageUrl ?? '').trim() || null)
      .input('bankCategory', sql.NVarChar, String(req.body?.bankCategory ?? '').trim() || null)
      .input('isPopular', sql.Bit, req.body?.isPopular ? 1 : 0)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1)
      .input('orderNo', sql.Int, Number(req.body?.orderNo) || 0).query(`
        UPDATE dbo.app_bank
        SET bank_name = @bankName,
            short_name = @shortName,
            image_url = @imageUrl,
            bank_category = @bankCategory,
            is_popular = @isPopular,
            is_active = @isActive,
            order_no = @orderNo,
            updated_at = SYSDATETIME()
        WHERE id = @id;
        SELECT ${BANK_SELECT_COLS}
        FROM dbo.app_bank WHERE id = @id;
      `);
    const row = updated.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'Bank not found.' });
    return res.json({ ok: true, bank: mapBank(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update bank.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function toggleCheckoutAppBank(req, res) {
  if (!requireSignedIn(req, res)) return;
  const bankId = Number(req.params?.bankId);
  if (!Number.isFinite(bankId) || bankId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid bank id.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppBankTables(pool);
    const updated = await pool.request().input('id', sql.Int, bankId).query(`
      UPDATE dbo.app_bank
      SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END,
          updated_at = SYSDATETIME()
      WHERE id = @id;
      SELECT ${BANK_SELECT_COLS}
      FROM dbo.app_bank WHERE id = @id;
    `);
    const row = updated.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'Bank not found.' });
    return res.json({ ok: true, bank: mapBank(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to toggle bank.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function deleteCheckoutAppBank(req, res) {
  if (!requireSignedIn(req, res)) return;
  const bankId = Number(req.params?.bankId);
  if (!Number.isFinite(bankId) || bankId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid bank id.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppBankTables(pool);
    const result = await pool.request().input('id', sql.Int, bankId).query(`
      DELETE FROM dbo.app_bank WHERE id = @id
    `);
    if (!result.rowsAffected?.[0]) {
      return res.status(404).json({ ok: false, message: 'Bank not found.' });
    }
    return res.json({ ok: true, message: 'Bank deleted.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete bank.';
    return res.status(500).json({ ok: false, message });
  }
}
