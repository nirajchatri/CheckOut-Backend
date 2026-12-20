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

function mapMaster(row) {
  return {
    id: Number(row.id) || 0,
    name: String(row.name || ''),
    description: row.description != null ? String(row.description) : '',
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    options: [],
  };
}

function mapOption(row) {
  return {
    id: Number(row.id) || 0,
    masterId: Number(row.master_id) || 0,
    optionValue: String(row.option_value || ''),
    optionLabel: String(row.option_label || ''),
    orderNo: Number(row.order_no) || 0,
    isActive: row.is_active === true || row.is_active === 1 || row.is_active === '1',
  };
}

export async function ensureAppMasterTables(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_master', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_master (
        id INT IDENTITY(1,1) PRIMARY KEY,
        name NVARCHAR(120) NOT NULL,
        description NVARCHAR(500) NULL,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_app_master_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NULL
      );
      CREATE UNIQUE INDEX UX_app_master_name ON dbo.app_master(name);
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_master_option', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_master_option (
        id INT IDENTITY(1,1) PRIMARY KEY,
        master_id INT NOT NULL,
        option_value NVARCHAR(120) NOT NULL,
        option_label NVARCHAR(200) NOT NULL,
        order_no INT NOT NULL CONSTRAINT DF_app_master_option_order DEFAULT 0,
        is_active BIT NOT NULL CONSTRAINT DF_app_master_option_active DEFAULT 1,
        CONSTRAINT FK_app_master_option_master FOREIGN KEY (master_id) REFERENCES dbo.app_master(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_app_master_option_master ON dbo.app_master_option(master_id, order_no);
    END
  `);

  async function seedMasterIfMissing(name, description, options) {
    const existing = await pool
      .request()
      .input('name', sql.NVarChar, name)
      .query(`SELECT id FROM dbo.app_master WHERE name = @name`);
    if (existing.recordset?.[0]?.id) return Number(existing.recordset[0].id);

    const inserted = await pool
      .request()
      .input('name', sql.NVarChar, name)
      .input('description', sql.NVarChar, description).query(`
        INSERT INTO dbo.app_master (name, description)
        OUTPUT INSERTED.id
        VALUES (@name, @description)
      `);
    const masterId = Number(inserted.recordset?.[0]?.id);
    let order = 1;
    for (const opt of options) {
      await pool
        .request()
        .input('masterId', sql.Int, masterId)
        .input('optionValue', sql.NVarChar, opt.value)
        .input('optionLabel', sql.NVarChar, opt.label)
        .input('orderNo', sql.Int, order++).query(`
          INSERT INTO dbo.app_master_option (master_id, option_value, option_label, order_no, is_active)
          VALUES (@masterId, @optionValue, @optionLabel, @orderNo, 1)
        `);
    }
    return masterId;
  }

  await seedMasterIfMissing('payment_type', 'Default payment type for accounts', [
    { value: 'none', label: 'None' },
    { value: 'credit_card', label: 'Credit card' },
    { value: 'bank_transfer', label: 'Bank transfer' },
    { value: 'cash', label: 'Cash' },
    { value: 'debit_card', label: 'Debit card' },
    { value: 'mobile_payment', label: 'Mobile payment' },
    { value: 'voucher', label: 'Voucher' },
    { value: 'web_payment', label: 'Web payment' },
  ]);

  await seedMasterIfMissing('currency', 'Account currencies', [
    { value: 'INR', label: 'Indian Rupee' },
    { value: 'USD', label: 'US Dollar' },
    { value: 'EUR', label: 'Euro' },
    { value: 'GBP', label: 'British Pound' },
  ]);

  await seedMasterIfMissing('bank_category', 'Bank categories for the Banks master', [
    { value: 'public_sector', label: 'Public sector bank' },
    { value: 'private_sector', label: 'Private sector bank' },
    { value: 'payments_bank', label: 'Payments bank' },
    { value: 'small_finance', label: 'Small finance bank' },
    { value: 'cooperative', label: 'Cooperative bank' },
    { value: 'nbfc', label: 'NBFC' },
    { value: 'other', label: 'Other' },
  ]);
}

async function loadMastersTree(pool) {
  await ensureAppMasterTables(pool);
  const masters = await pool.request().query(`
    SELECT id, name, description, created_at, updated_at FROM dbo.app_master ORDER BY name ASC
  `);
  const options = await pool.request().query(`
    SELECT id, master_id, option_value, option_label, order_no, is_active
    FROM dbo.app_master_option
    ORDER BY order_no ASC, id ASC
  `);
  const list = (masters.recordset || []).map(mapMaster);
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const row of options.recordset || []) {
    const parent = byId.get(Number(row.master_id));
    if (parent) parent.options.push(mapOption(row));
  }
  return list;
}

export async function listCheckoutAppMasters(req, res) {
  if (!requireSignedIn(req, res)) return;
  try {
    const pool = await getCheckoutPool();
    const masters = await loadMastersTree(pool);
    return res.json({ ok: true, masters });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load masters.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function listCheckoutAppMastersPublic(req, res) {
  try {
    const pool = await getCheckoutPool();
    const name = String(req.query?.name || '').trim().toLowerCase();
    const masters = await loadMastersTree(pool);
    const filtered = name
      ? masters.filter((m) => m.name.toLowerCase() === name)
      : masters;
    for (const m of filtered) {
      m.options = m.options.filter((o) => o.isActive);
    }
    return res.json({ ok: true, masters: filtered });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load masters.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function createCheckoutAppMaster(req, res) {
  if (!requireSignedIn(req, res)) return;
  const name = String(req.body?.name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!name) return res.status(400).json({ ok: false, message: 'Dropdown name is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppMasterTables(pool);
    const inserted = await pool
      .request()
      .input('name', sql.NVarChar, name)
      .input('description', sql.NVarChar, String(req.body?.description ?? '').trim() || null).query(`
        INSERT INTO dbo.app_master (name, description)
        OUTPUT INSERTED.id, INSERTED.name, INSERTED.description, INSERTED.created_at, INSERTED.updated_at
        VALUES (@name, @description)
      `);
    const master = mapMaster(inserted.recordset?.[0] || {});
    return res.json({ ok: true, master });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create master.';
    if (String(message).toLowerCase().includes('unique')) {
      return res.status(409).json({ ok: false, message: 'A dropdown with this name already exists.' });
    }
    return res.status(500).json({ ok: false, message });
  }
}

export async function updateCheckoutAppMaster(req, res) {
  if (!requireSignedIn(req, res)) return;
  const masterId = Number(req.params?.masterId);
  if (!Number.isFinite(masterId) || masterId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid master id.' });
  }
  const name = String(req.body?.name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!name) return res.status(400).json({ ok: false, message: 'Dropdown name is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppMasterTables(pool);
    const updated = await pool
      .request()
      .input('id', sql.Int, masterId)
      .input('name', sql.NVarChar, name)
      .input('description', sql.NVarChar, String(req.body?.description ?? '').trim() || null).query(`
        UPDATE dbo.app_master
        SET name = @name, description = @description, updated_at = SYSDATETIME()
        WHERE id = @id;
        SELECT id, name, description, created_at, updated_at FROM dbo.app_master WHERE id = @id;
      `);
    const row = updated.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'Master not found.' });
    return res.json({ ok: true, master: mapMaster(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update master.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function deleteCheckoutAppMaster(req, res) {
  if (!requireSignedIn(req, res)) return;
  const masterId = Number(req.params?.masterId);
  if (!Number.isFinite(masterId) || masterId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid master id.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppMasterTables(pool);
    const result = await pool.request().input('id', sql.Int, masterId).query(`
      DELETE FROM dbo.app_master WHERE id = @id
    `);
    if (!result.rowsAffected?.[0]) {
      return res.status(404).json({ ok: false, message: 'Master not found.' });
    }
    return res.json({ ok: true, message: 'Master deleted.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete master.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function createCheckoutAppMasterOption(req, res) {
  if (!requireSignedIn(req, res)) return;
  const masterId = Number(req.params?.masterId);
  const optionLabel = String(req.body?.optionLabel ?? '').trim();
  const optionValue = String(req.body?.optionValue ?? optionLabel)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!Number.isFinite(masterId) || masterId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid master id.' });
  }
  if (!optionLabel) return res.status(400).json({ ok: false, message: 'Option label is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppMasterTables(pool);
    const max = await pool.request().input('masterId', sql.Int, masterId).query(`
      SELECT ISNULL(MAX(order_no), 0) + 1 AS nextNo FROM dbo.app_master_option WHERE master_id = @masterId
    `);
    const inserted = await pool
      .request()
      .input('masterId', sql.Int, masterId)
      .input('optionValue', sql.NVarChar, optionValue)
      .input('optionLabel', sql.NVarChar, optionLabel)
      .input('orderNo', sql.Int, Number(req.body?.orderNo) || Number(max.recordset?.[0]?.nextNo) || 1)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        INSERT INTO dbo.app_master_option (master_id, option_value, option_label, order_no, is_active)
        OUTPUT INSERTED.id, INSERTED.master_id, INSERTED.option_value, INSERTED.option_label, INSERTED.order_no, INSERTED.is_active
        VALUES (@masterId, @optionValue, @optionLabel, @orderNo, @isActive)
      `);
    return res.json({ ok: true, option: mapOption(inserted.recordset?.[0] || {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create option.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function updateCheckoutAppMasterOption(req, res) {
  if (!requireSignedIn(req, res)) return;
  const masterId = Number(req.params?.masterId);
  const optionId = Number(req.params?.optionId);
  const optionLabel = String(req.body?.optionLabel ?? '').trim();
  const optionValue = String(req.body?.optionValue ?? optionLabel)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!Number.isFinite(masterId) || masterId <= 0 || !Number.isFinite(optionId) || optionId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid ids.' });
  }
  if (!optionLabel) return res.status(400).json({ ok: false, message: 'Option label is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppMasterTables(pool);
    const updated = await pool
      .request()
      .input('id', sql.Int, optionId)
      .input('masterId', sql.Int, masterId)
      .input('optionValue', sql.NVarChar, optionValue)
      .input('optionLabel', sql.NVarChar, optionLabel)
      .input('orderNo', sql.Int, Number(req.body?.orderNo) || 0)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        UPDATE dbo.app_master_option
        SET option_value = @optionValue,
            option_label = @optionLabel,
            order_no = @orderNo,
            is_active = @isActive
        WHERE id = @id AND master_id = @masterId;
        SELECT id, master_id, option_value, option_label, order_no, is_active
        FROM dbo.app_master_option WHERE id = @id AND master_id = @masterId;
      `);
    const row = updated.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'Option not found.' });
    return res.json({ ok: true, option: mapOption(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update option.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function deleteCheckoutAppMasterOption(req, res) {
  if (!requireSignedIn(req, res)) return;
  const masterId = Number(req.params?.masterId);
  const optionId = Number(req.params?.optionId);
  if (!Number.isFinite(masterId) || masterId <= 0 || !Number.isFinite(optionId) || optionId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid ids.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppMasterTables(pool);
    const result = await pool
      .request()
      .input('id', sql.Int, optionId)
      .input('masterId', sql.Int, masterId).query(`
        DELETE FROM dbo.app_master_option WHERE id = @id AND master_id = @masterId
      `);
    if (!result.rowsAffected?.[0]) {
      return res.status(404).json({ ok: false, message: 'Option not found.' });
    }
    return res.json({ ok: true, message: 'Option deleted.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete option.';
    return res.status(500).json({ ok: false, message });
  }
}
