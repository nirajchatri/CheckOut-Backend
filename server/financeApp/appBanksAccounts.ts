import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { getSessionUser, profileUserIdOf } from './auth.js';
import {
  ensureAccountDetailTables,
  inTransaction,
  loadAccountExtras,
  sanitizeAssetDetails,
  saveAssetDetails,
  saveBankDetails,
  type AccountExtras,
} from './accountDetails.js';
import {
  deleteVehicleForAccount,
  ensureVehicleTables,
  loadVehicleDetailsByUser,
  persistVehicleDetailsOnAccount,
  sanitizeVehicleDetails,
  stripVehicleDataFromAccount,
  upsertVehicleForAccount,
  type VehicleDetails,
} from './vehicles.js';

type Row = Record<string, unknown>;

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function mapBank(row: Row) {
  const bankCategoryRaw = row.bank_category ?? row.bankCategory ?? row.Bank_Category ?? '';
  return {
    id: Number(row.id) || 0,
    bankName: String(row.bank_name ?? row.bankName ?? ''),
    shortName: row.short_name != null ? String(row.short_name) : row.shortName != null ? String(row.shortName) : '',
    imageUrl: row.image_url != null ? String(row.image_url) : row.imageUrl != null ? String(row.imageUrl) : '',
    bankCategory: bankCategoryRaw != null ? String(bankCategoryRaw) : '',
    isPopular: truthy(row.is_popular ?? row.isPopular),
    isActive: truthy(row.is_active ?? row.isActive),
    orderNo: Number(row.order_no ?? row.orderNo) || 0,
  };
}

function round3(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 1000) / 1000;
}

type BankLocation = { label: string; lat?: number | null; lng?: number | null };

type BankDetails = {
  accountNumber: string;
  ifscCode: string;
  bankAddress: string;
  location: BankLocation | null;
  upiId: string;
  upiQrDataUrl: string;
  validThru: string;
  cardHolderName: string;
  cardNetwork: string;
  paymentDate: string;
  cardColor: string;
  debitCardName: string;
  debitCardNumber: string;
  debitCardNetwork: string;
  debitCardValidThru: string;
  debitCardHolderName: string;
  debitCardColor: string;
};

function sanitizeCardColor(raw: unknown): string {
  const value = String(raw || '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(value) ? value : '';
}

function sanitizeBankDetails(raw: unknown): BankDetails | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const locRaw = o.location;
  let location: BankLocation | null = null;
  if (locRaw && typeof locRaw === 'object') {
    const l = locRaw as Record<string, unknown>;
    const label = String(l.label || '').trim().slice(0, 500);
    if (label) {
      const lat = l.lat == null || l.lat === '' ? null : Number(l.lat);
      const lng = l.lng == null || l.lng === '' ? null : Number(l.lng);
      location = {
        label,
        lat: Number.isFinite(lat as number) ? (lat as number) : null,
        lng: Number.isFinite(lng as number) ? (lng as number) : null,
      };
    }
  }
  const validRaw = String(o.validThru || '')
    .trim()
    .replace(/[^\d]/g, '')
    .slice(0, 4);
  const validThru =
    validRaw.length >= 3
      ? `${validRaw.slice(0, 2)}/${validRaw.slice(2)}`
      : validRaw.length === 2
        ? validRaw
        : String(o.validThru || '')
            .trim()
            .replace(/[^\d/]/g, '')
            .slice(0, 5);
  // Prefer dedicated cardNetwork; fall back to legacy ifscCode when it looks like a network name.
  let cardNetwork = String(o.cardNetwork || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 40);
  const ifscRaw = String(o.ifscCode || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .slice(0, 16);
  if (!cardNetwork && /^(VISA|MASTERCARD|RUPAY|AMEX|AMERICANEXPRESS)$/i.test(ifscRaw)) {
    cardNetwork = ifscRaw;
  }
  const details: BankDetails = {
    accountNumber: String(o.accountNumber || '')
      .trim()
      .replace(/\s+/g, '')
      .slice(0, 34),
    ifscCode: ifscRaw.slice(0, 11),
    bankAddress: String(o.bankAddress || '').trim().slice(0, 500),
    location,
    upiId: String(o.upiId || '')
      .trim()
      .toLowerCase()
      .slice(0, 120),
    upiQrDataUrl: String(o.upiQrDataUrl || '').trim().slice(0, 1_500_000),
    validThru,
    cardHolderName: String(o.cardHolderName || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 120),
    cardNetwork,
    paymentDate: String(o.paymentDate || '')
      .trim()
      .slice(0, 40),
    cardColor: sanitizeCardColor(o.cardColor),
    debitCardName: String(o.debitCardName || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 120),
    debitCardNumber: String(o.debitCardNumber || '')
      .replace(/\D/g, '')
      .slice(0, 19),
    debitCardNetwork: String(o.debitCardNetwork || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 40),
    debitCardValidThru: String(o.debitCardValidThru || '')
      .trim()
      .replace(/[^\d/]/g, '')
      .slice(0, 5),
    debitCardHolderName: String(o.debitCardHolderName || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 120),
    debitCardColor: sanitizeCardColor(o.debitCardColor),
  };
  if (
    !details.accountNumber &&
    !details.ifscCode &&
    !details.bankAddress &&
    !details.upiId &&
    !details.upiQrDataUrl &&
    !details.location &&
    !details.validThru &&
    !details.cardHolderName &&
    !details.cardNetwork &&
    !details.paymentDate &&
    !details.cardColor &&
    !details.debitCardName &&
    !details.debitCardNumber &&
    !details.debitCardNetwork &&
    !details.debitCardValidThru &&
    !details.debitCardHolderName
  ) {
    return null;
  }
  if (details.upiQrDataUrl && !details.upiQrDataUrl.startsWith('data:image/')) {
    details.upiQrDataUrl = '';
  }
  return details;
}

function parseExternalObject(raw: unknown): Record<string, unknown> {
  if (raw == null || raw === '') return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return { ...(parsed as Record<string, unknown>) };
  } catch {
    return {};
  }
}

function parseExternalData(raw: unknown): { bankDetails: BankDetails | null; vehicleDetails: VehicleDetails | null } {
  const obj = parseExternalObject(raw);
  if (!Object.keys(obj).length) return { bankDetails: null, vehicleDetails: null };
  const bankSource = Object.prototype.hasOwnProperty.call(obj, 'bankDetails')
    ? obj.bankDetails
    : Object.prototype.hasOwnProperty.call(obj, 'vehicleDetails') ||
        Object.prototype.hasOwnProperty.call(obj, 'assetDetails')
      ? null
      : obj;
  return {
    bankDetails: sanitizeBankDetails(bankSource),
    vehicleDetails: sanitizeVehicleDetails(obj.vehicleDetails),
  };
}

function stringifyExternalData(obj: Record<string, unknown>): string | null {
  return Object.keys(obj).length ? JSON.stringify(obj) : null;
}

function formatSqlDate(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const raw = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : null;
}

function withVehicleColumnFallback(
  details: VehicleDetails | null,
  row: Row
): VehicleDetails | null {
  const purchasePrice =
    details?.purchasePrice ??
    (row.purchasePrice == null || row.purchasePrice === '' ? null : Number(row.purchasePrice));
  const purchaseDate = details?.purchaseDate || formatSqlDate(row.purchaseDate);
  if (!details) {
    if (purchasePrice == null && !purchaseDate) return null;
    return {
      make: '',
      model: '',
      trim: '',
      year: null,
      vehicleClass: 'suv',
      depreciationPattern: 'class_default',
      customRatePct: null,
      mileage: null,
      purchasePrice: Number.isFinite(purchasePrice as number) ? (purchasePrice as number) : null,
      purchaseDate,
      linkedLoanIds: [],
      overrides: [],
      valueHistory: [],
      valueAsOf: '',
    };
  }
  return {
    ...details,
    purchasePrice: Number.isFinite(purchasePrice as number) ? (purchasePrice as number) : details.purchasePrice,
    purchaseDate: purchaseDate || details.purchaseDate,
  };
}

async function resolveAccountsUserId(req: Request, _requested: unknown): Promise<number> {
  const sessionUser = await getSessionUser(req);
  if (sessionUser) return profileUserIdOf(sessionUser);
  return 0;
}

function mapAccount(row: Row, vehicleDetails: VehicleDetails | null = null, extras?: AccountExtras) {
  const bankExternal = row.externalId != null ? String(row.externalId) : '';
  const bankMatch = /^bank:(\d+)$/i.exec(bankExternal);
  const parsed = parseExternalData(row.externalData);
  const isVehicle = /vehicle/i.test(String(row.type || '')) || String(row.logoIcon || '').toLowerCase() === 'vehicle';
  const resolvedVehicle = isVehicle
    ? vehicleDetails || withVehicleColumnFallback(parsed.vehicleDetails, row)
    : null;
  return {
    id: row.id != null ? String(row.id).replace(/[{}]/g, '').trim().toLowerCase() : '',
    userId: Number(row.userId) || 0,
    bankId: bankMatch ? Number(bankMatch[1]) : null,
    accountCategory: String(row.accountCategory || ''),
    accountType: String(row.type || ''),
    accountName: String(row.name || ''),
    currency: String(row.currencyCode || 'INR'),
    initialBalance: round3(Number(row.initialBalance) || 0),
    currentBalance: round3(Number(row.currentBalance ?? row.initialBalance) || 0),
    creditLimit: round3(Number(row.creditLimit) || 0),
    defaultPaymentType: String(row.defaultPaymentType || 'none'),
    externalUrl: row.externalUrl != null ? String(row.externalUrl) : '',
    icon: row.logoIcon != null ? String(row.logoIcon) : '',
    status: row.status != null ? String(row.status) : 'active',
    excludeFromStats: truthy(row.excludeFromStats),
    createdAt: null as string | null,
    bankDetails: extras ? extras.bankDetails : parsed.bankDetails,
    assetDetails: extras?.assetDetails ?? null,
    vehicleDetails: resolvedVehicle,
    purchasePrice: resolvedVehicle?.purchasePrice ?? (row.purchasePrice == null ? null : round3(Number(row.purchasePrice) || 0)),
    purchaseDate: resolvedVehicle?.purchaseDate ? String(resolvedVehicle.purchaseDate).slice(0, 10) : formatSqlDate(row.purchaseDate),
    year: resolvedVehicle?.year ?? null,
    vehicleClass: resolvedVehicle?.vehicleClass ?? null,
    mileage: resolvedVehicle?.mileage ?? null,
    make: resolvedVehicle?.make ?? null,
    model: resolvedVehicle?.model ?? null,
  };
}

async function ensureBankTable(pool: sql.ConnectionPool) {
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
    { name: 'State Bank of India', short: 'SBI Bank' },
    { name: 'HDFC Bank', short: 'HDFC Bank' },
    { name: 'Union Bank of India', short: 'Union BOI' },
    { name: 'Kotak Mahindra Bank', short: 'Kotak Bank' },
    { name: 'ICICI Bank', short: 'ICICI Bank' },
    { name: 'Axis Bank', short: 'Axis Bank' },
    { name: 'Canara Bank', short: 'Canara Bank' },
    { name: 'Bank of Baroda', short: 'BOB Bank' },
    { name: 'Indian Bank', short: 'Indian Bank' },
    { name: 'India Post Payments Bank', short: 'India Post Payments' },
    { name: 'Punjab National Bank', short: 'PNB Bank' },
    { name: 'Airtel Payments Bank', short: 'Airtel Payments' },
  ];
  let order = 1;
  for (const seed of seeds) {
    await pool
      .request()
      .input('bankName', sql.NVarChar, seed.name)
      .input('shortName', sql.NVarChar, seed.short)
      .input('orderNo', sql.Int, order++)
      .query(`
        INSERT INTO dbo.app_bank (bank_name, short_name, is_popular, is_active, order_no)
        VALUES (@bankName, @shortName, 1, 1, @orderNo)
      `);
  }
}

async function ensureMasterTables(pool: sql.ConnectionPool) {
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

  async function seedMasterIfMissing(
    name: string,
    description: string,
    options: Array<{ value: string; label: string }>
  ) {
    const existing = await pool
      .request()
      .input('name', sql.NVarChar, name)
      .query(`SELECT id FROM dbo.app_master WHERE name = @name`);
    if (existing.recordset?.[0]?.id) return;

    const inserted = await pool
      .request()
      .input('name', sql.NVarChar, name)
      .input('description', sql.NVarChar, description)
      .query(`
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
        .input('orderNo', sql.Int, order++)
        .query(`
          INSERT INTO dbo.app_master_option (master_id, option_value, option_label, order_no, is_active)
          VALUES (@masterId, @optionValue, @optionLabel, @orderNo, 1)
        `);
    }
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

/** Existing checkout.dbo.Accounts schema (GUID id, camelCase columns). */
async function ensureAccountsTable(pool: sql.ConnectionPool) {
  // Prefer 3 decimal places for money columns.
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Accounts', N'U') IS NOT NULL
    BEGIN
      BEGIN TRY ALTER TABLE dbo.Accounts ALTER COLUMN initialBalance DECIMAL(18,3) NULL; END TRY BEGIN CATCH END CATCH
      BEGIN TRY ALTER TABLE dbo.Accounts ALTER COLUMN currentBalance DECIMAL(18,3) NULL; END TRY BEGIN CATCH END CATCH
      BEGIN TRY ALTER TABLE dbo.Accounts ALTER COLUMN refInitialBalance DECIMAL(18,3) NULL; END TRY BEGIN CATCH END CATCH
      BEGIN TRY ALTER TABLE dbo.Accounts ALTER COLUMN refCurrentBalance DECIMAL(18,3) NULL; END TRY BEGIN CATCH END CATCH
      BEGIN TRY ALTER TABLE dbo.Accounts ALTER COLUMN creditLimit DECIMAL(18,3) NULL; END TRY BEGIN CATCH END CATCH
      BEGIN TRY ALTER TABLE dbo.Accounts ALTER COLUMN refCreditLimit DECIMAL(18,3) NULL; END TRY BEGIN CATCH END CATCH
      IF COL_LENGTH(N'dbo.Accounts', N'externalData') IS NULL
      BEGIN TRY ALTER TABLE dbo.Accounts ADD externalData NVARCHAR(MAX) NULL; END TRY BEGIN CATCH END CATCH
    END
  `);
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** Create the account detail tables and copy in details previously kept only in externalData. */
export async function migrateAccountDetails(): Promise<void> {
  const pool = await getPool();
  await ensureAccountDetailTables(pool);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_schema_migrations', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_schema_migrations (
        id NVARCHAR(80) NOT NULL CONSTRAINT PK_app_schema_migrations PRIMARY KEY,
        applied_at DATETIME2 NOT NULL CONSTRAINT DF_app_schema_migrations_applied DEFAULT SYSDATETIME()
      );
    END
  `);
  const done = await pool.request().query(`
    SELECT TOP 1 id FROM dbo.app_schema_migrations WHERE id = N'account-details-v1'
  `);
  if (done.recordset?.[0]) return;
  const result = await pool
    .request()
    .query(`SELECT id, userId, externalData FROM dbo.Accounts WHERE userId IS NOT NULL AND externalData IS NOT NULL`);
  const byUser = new Map<number, Row[]>();
  for (const row of (result.recordset || []) as Row[]) {
    const userId = Number(row.userId);
    byUser.set(userId, [...(byUser.get(userId) || []), row]);
  }
  for (const [userId, rows] of byUser) await loadAccountExtras(pool, userId, rows, sanitizeBankDetails);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM dbo.app_schema_migrations WHERE id = N'account-details-v1')
      INSERT INTO dbo.app_schema_migrations (id) VALUES (N'account-details-v1');
  `);
}

export function registerBanksAccountsRoutes(app: Express) {
  void migrateAccountDetails().catch((error) => {
    console.error('[accounts] detail table setup failed:', errorMessage(error, 'unknown error'));
  });

  app.get('/api/banks', async (_req: Request, res: Response) => {
    try {
      const pool = await getPool();
      await ensureBankTable(pool);
      const result = await pool.request().query(`
        SELECT id, bank_name, short_name, image_url, bank_category, is_popular, is_active, order_no
        FROM dbo.app_bank
        WHERE is_active = 1
        ORDER BY order_no ASC, id ASC
      `);
      return res.json({ ok: true, banks: (result.recordset || []).map(mapBank) });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to load banks.') });
    }
  });

  app.get('/api/masters', async (req: Request, res: Response) => {
    try {
      const pool = await getPool();
      await ensureMasterTables(pool);
      const nameFilter = String(req.query?.name ?? '').trim();

      const mastersReq = pool.request();
      let mastersQuery = `SELECT id, name, description FROM dbo.app_master`;
      if (nameFilter) {
        mastersReq.input('name', sql.NVarChar, nameFilter);
        mastersQuery += ` WHERE name = @name`;
      }
      mastersQuery += ` ORDER BY name ASC`;
      const masters = await mastersReq.query(mastersQuery);

      const options = await pool.request().query(`
        SELECT id, master_id, option_value, option_label, order_no, is_active
        FROM dbo.app_master_option
        WHERE is_active = 1
        ORDER BY order_no ASC, id ASC
      `);

      const list = ((masters.recordset || []) as Row[]).map((row) => ({
        id: Number(row.id) || 0,
        name: String(row.name || ''),
        description: row.description != null ? String(row.description) : '',
        options: [] as Array<{
          id: number;
          masterId: number;
          optionValue: string;
          optionLabel: string;
          orderNo: number;
          isActive: boolean;
        }>,
      }));
      const byId = new Map(list.map((m) => [m.id, m]));
      for (const row of (options.recordset || []) as Row[]) {
        const parent = byId.get(Number(row.master_id));
        if (!parent) continue;
        parent.options.push({
          id: Number(row.id) || 0,
          masterId: Number(row.master_id) || 0,
          optionValue: String(row.option_value || ''),
          optionLabel: String(row.option_label || ''),
          orderNo: Number(row.order_no) || 0,
          isActive: true,
        });
      }
      return res.json({ ok: true, masters: list });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to load masters.') });
    }
  });

  app.get('/api/accounts', async (req: Request, res: Response) => {
    const userId = await resolveAccountsUserId(req, req.query?.userId);
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ ok: false, message: 'Sign in required.' });
    }
    try {
      const pool = await getPool();
      await ensureAccountsTable(pool);
      await ensureVehicleTables(pool);
      await ensureAccountDetailTables(pool);
      const result = await pool.request().input('userId', sql.Int, userId).query(`
        SELECT a.id, a.userId, a.name, a.[type], a.accountCategory, a.currencyCode, a.initialBalance, a.creditLimit,
               a.currentBalance, a.defaultPaymentType, a.externalUrl, a.logoIcon, a.externalId, a.status, a.excludeFromStats, a.externalData,
               a.purchasePrice, a.purchaseDate,
               v.make, v.model, v.trim, v.year, v.vehicleClass, v.purchasePrice AS vehiclePurchasePrice,
               v.purchaseDate AS vehiclePurchaseDate, v.purchaseDateText, v.depreciationPattern, v.customRatePct,
               v.mileage, v.valueAsOf, d.linkedLoanIds, d.overrides, d.valueHistory
        FROM dbo.Accounts a
        LEFT JOIN dbo.Vehicles v ON v.accountId = a.id
        LEFT JOIN dbo.VehicleDetails d ON d.vehicleId = v.id
        WHERE a.userId = @userId
        ORDER BY a.name ASC
      `);
      const vehicleMap = await loadVehicleDetailsByUser(pool, userId);
      const extrasMap = await loadAccountExtras(pool, userId, (result.recordset || []) as Row[], sanitizeBankDetails);
      return res.json({
        ok: true,
        accounts: (result.recordset || []).map((row) => {
          const record = row as Row;
          const accountId = String(record.id || '')
            .replace(/[{}]/g, '')
            .trim()
            .toLowerCase();
          const joined = record.vehicleClass != null || record.make != null || record.year != null || record.mileage != null
            ? sanitizeVehicleDetails({
                make: record.make,
                model: record.model,
                trim: record.trim,
                year: record.year,
                vehicleClass: record.vehicleClass,
                depreciationPattern: record.depreciationPattern,
                customRatePct: record.customRatePct,
                mileage: record.mileage,
                purchasePrice: record.vehiclePurchasePrice ?? record.purchasePrice,
                purchaseDate: record.purchaseDateText || record.vehiclePurchaseDate || record.purchaseDate,
                linkedLoanIds: record.linkedLoanIds,
                overrides: record.overrides,
                valueHistory: record.valueHistory,
                valueAsOf: record.valueAsOf,
              })
            : null;
          return mapAccount(record, vehicleMap.get(accountId) || joined, extrasMap.get(accountId));
        }),
      });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to load accounts.') });
    }
  });

  app.post('/api/accounts', async (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const userId = await resolveAccountsUserId(req, body.userId);
    const accountName = String(body.accountName ?? '').trim();
    const accountType = String(body.accountType ?? '').trim();
    const accountCategory = String(body.accountCategory ?? '').trim();
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ ok: false, message: 'Sign in required.' });
    }
    if (!accountName) return res.status(400).json({ ok: false, message: 'Account name is required.' });
    if (!accountType) return res.status(400).json({ ok: false, message: 'Account type is required.' });
    try {
      const pool = await getPool();
      await ensureAccountsTable(pool);
      await ensureVehicleTables(pool);
      await ensureAccountDetailTables(pool);
      const balance = round3(Number(body.initialBalance) || 0);
      const creditLimit = round3(Number(body.creditLimit) || 0);
      const bankId = Number(body.bankId) > 0 ? Number(body.bankId) : null;
      const externalId = bankId ? `bank:${bankId}` : null;
      const bankDetails = sanitizeBankDetails(body.bankDetails);
      const vehicleDetails = sanitizeVehicleDetails(body.vehicleDetails);
      const externalObj: Record<string, unknown> = {};
      const assetDetails = sanitizeAssetDetails(body.assetDetails);
      if (bankDetails) externalObj.bankDetails = bankDetails;
      if (assetDetails) externalObj.assetDetails = assetDetails;
      const externalData = stringifyExternalData(externalObj);
      const created = await inTransaction(pool, async (tx) => {
        const inserted = await new sql.Request(tx)
          .input('excludeFromStats', sql.Bit, body.excludeFromStats === true)
          .input('userId', sql.Int, userId)
          .input('name', sql.NVarChar, accountName)
          .input('type', sql.NVarChar, accountType)
          .input('accountCategory', sql.NVarChar, accountCategory || 'Everyday money')
          .input('currencyCode', sql.NVarChar, String(body.currency || 'INR').trim() || 'INR')
          .input('initialBalance', sql.Decimal(18, 3), balance)
          .input('creditLimit', sql.Decimal(18, 3), creditLimit)
          .input('defaultPaymentType', sql.NVarChar, String(body.defaultPaymentType || 'none').trim() || 'none')
          .input('externalUrl', sql.NVarChar, String(body.externalUrl ?? '').trim() || null)
          .input('logoIcon', sql.NVarChar, String(body.icon ?? '').trim() || null)
          .input('externalId', sql.NVarChar, externalId)
          .input('externalData', sql.NVarChar(sql.MAX), externalData)
          .query(`
            INSERT INTO dbo.Accounts (
              id, userId, name, [type], accountCategory, currencyCode,
              initialBalance, refInitialBalance, currentBalance, refCurrentBalance,
              creditLimit, refCreditLimit, defaultPaymentType, externalUrl, logoIcon,
              externalId, externalData, status, excludeFromStats
            )
            OUTPUT INSERTED.id, INSERTED.userId, INSERTED.name, INSERTED.[type], INSERTED.accountCategory,
                   INSERTED.currencyCode, INSERTED.initialBalance, INSERTED.creditLimit,
                   INSERTED.currentBalance, INSERTED.defaultPaymentType, INSERTED.externalUrl,
                   INSERTED.logoIcon, INSERTED.externalId, INSERTED.status, INSERTED.excludeFromStats, INSERTED.externalData,
                   INSERTED.purchasePrice, INSERTED.purchaseDate
            VALUES (
              NEWID(), @userId, @name, @type, @accountCategory, @currencyCode,
              @initialBalance, @initialBalance, @initialBalance, @initialBalance,
              @creditLimit, @creditLimit, @defaultPaymentType, @externalUrl, @logoIcon,
              @externalId, @externalData, N'active', @excludeFromStats
            )
          `);
        const row = (inserted.recordset?.[0] || {}) as Row;
        const newId = String(row.id || '').toLowerCase();
        if (bankDetails) await saveBankDetails(tx, userId, newId, bankDetails);
        if (assetDetails) {
          await saveAssetDetails(tx, userId, newId, assetDetails);
          row.purchasePrice = assetDetails.purchasePrice;
          row.purchaseDate = assetDetails.purchaseDate;
        }
        return row;
      });
      const createdId = String(created.id || '')
        .replace(/[{}]/g, '')
        .trim()
        .toLowerCase();
      if (vehicleDetails && createdId) {
        await upsertVehicleForAccount(pool, userId, createdId, vehicleDetails);
        await persistVehicleDetailsOnAccount(pool, createdId, userId, vehicleDetails);
      }
      return res.json({ ok: true, account: mapAccount(created, vehicleDetails, { bankDetails, assetDetails }) });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to create account.') });
    }
  });

  app.patch('/api/accounts/:accountId', async (req: Request, res: Response) => {
    const accountId = String(req.params?.accountId || '').trim();
    const body = (req.body || {}) as Record<string, unknown>;
    const userId = await resolveAccountsUserId(req, body.userId);
    if (!accountId) return res.status(400).json({ ok: false, message: 'Invalid account id.' });
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ ok: false, message: 'Sign in required.' });
    }
    try {
      const pool = await getPool();
      await ensureAccountsTable(pool);
      await ensureVehicleTables(pool);
      await ensureAccountDetailTables(pool);
      const current = await pool
        .request()
        .input('id', sql.UniqueIdentifier, accountId)
        .input('userId', sql.Int, userId)
        .query(`SELECT id, externalData FROM dbo.Accounts WHERE id = @id AND userId = @userId`);
      const currentRow = current.recordset?.[0] as Row | undefined;
      if (!currentRow) return res.status(404).json({ ok: false, message: 'Account not found.' });
      const extrasKey = accountId.replace(/[{}]/g, '').trim().toLowerCase();
      const extras: AccountExtras = (await loadAccountExtras(pool, userId, [currentRow], sanitizeBankDetails)).get(extrasKey) || {
        bankDetails: null,
        assetDetails: null,
      };
      const inputs: Array<[string, any, unknown]> = [
        ['id', sql.UniqueIdentifier, accountId],
        ['userId', sql.Int, userId],
      ];
      const reqDb = { input: (name: string, type: unknown, value: unknown) => void inputs.push([name, type, value]) };
      const sets: string[] = [];

      if (body.accountName != null) {
        const name = String(body.accountName).trim();
        if (!name) return res.status(400).json({ ok: false, message: 'Account name is required.' });
        reqDb.input('name', sql.NVarChar, name);
        sets.push('name = @name');
      }
      if (body.accountCategory != null) {
        reqDb.input('accountCategory', sql.NVarChar, String(body.accountCategory));
        sets.push('accountCategory = @accountCategory');
      }
      if (body.accountType != null) {
        reqDb.input('type', sql.NVarChar, String(body.accountType));
        sets.push('[type] = @type');
      }
      if (body.currency != null) {
        reqDb.input('currencyCode', sql.NVarChar, String(body.currency).trim() || 'INR');
        sets.push('currencyCode = @currencyCode');
      }
      if (body.initialBalance != null) {
        const initialBal = round3(Number(body.initialBalance) || 0);
        reqDb.input('initialBalance', sql.Decimal(18, 3), initialBal);
        sets.push('initialBalance = @initialBalance');
        sets.push('refInitialBalance = @initialBalance');
        // Keep displayed balance in sync when currentBalance is not sent separately.
        if (body.currentBalance == null) {
          reqDb.input('currentBalanceFromInitial', sql.Decimal(18, 3), initialBal);
          sets.push('currentBalance = @currentBalanceFromInitial');
          sets.push('refCurrentBalance = @currentBalanceFromInitial');
        }
      }
      if (body.currentBalance != null) {
        const bal = round3(Number(body.currentBalance) || 0);
        reqDb.input('currentBalance', sql.Decimal(18, 3), bal);
        sets.push('currentBalance = @currentBalance');
        sets.push('refCurrentBalance = @currentBalance');
      }
      if (body.creditLimit != null) {
        reqDb.input('creditLimit', sql.Decimal(18, 3), round3(Number(body.creditLimit) || 0));
        sets.push('creditLimit = @creditLimit');
        sets.push('refCreditLimit = @creditLimit');
      }
      if (body.defaultPaymentType != null) {
        reqDb.input('defaultPaymentType', sql.NVarChar, String(body.defaultPaymentType));
        sets.push('defaultPaymentType = @defaultPaymentType');
      }
      if (body.externalUrl != null) {
        reqDb.input('externalUrl', sql.NVarChar, String(body.externalUrl).trim() || null);
        sets.push('externalUrl = @externalUrl');
      }
      if (body.icon != null) {
        reqDb.input('logoIcon', sql.NVarChar(sql.MAX), String(body.icon) || null);
        sets.push('logoIcon = @logoIcon');
      }
      if (body.status != null) {
        reqDb.input('status', sql.NVarChar, String(body.status));
        sets.push('status = @status');
      }
      if (body.excludeFromStats != null) {
        reqDb.input('excludeFromStats', sql.Bit, body.excludeFromStats === true);
        sets.push('excludeFromStats = @excludeFromStats');
      }
      const patchBankDetails = Object.prototype.hasOwnProperty.call(body, 'bankDetails');
      const patchAssetDetails = Object.prototype.hasOwnProperty.call(body, 'assetDetails');
      const patchVehicleDetails = Object.prototype.hasOwnProperty.call(body, 'vehicleDetails');
      let savedVehicleDetails: VehicleDetails | null = null;
      if (patchBankDetails || patchAssetDetails) {
        let existing = parseExternalObject(currentRow.externalData);
        // Legacy rows stored bank details at the root of externalData.
        const legacyRoot = !['bankDetails', 'vehicleDetails', 'assetDetails'].some((k) =>
          Object.prototype.hasOwnProperty.call(existing, k)
        );
        if (legacyRoot && Object.keys(existing).length) {
          const legacyBank = sanitizeBankDetails(existing);
          if (legacyBank) existing = { bankDetails: legacyBank };
          else if (patchBankDetails) existing = {};
        }
        if (patchBankDetails) {
          extras.bankDetails = sanitizeBankDetails(body.bankDetails);
          if (extras.bankDetails == null) delete existing.bankDetails;
          else existing.bankDetails = extras.bankDetails;
        }
        if (patchAssetDetails) {
          extras.assetDetails = sanitizeAssetDetails(body.assetDetails);
          if (extras.assetDetails == null) delete existing.assetDetails;
          else existing.assetDetails = extras.assetDetails;
        }
        reqDb.input('externalData', sql.NVarChar(sql.MAX), stringifyExternalData(existing));
        sets.push('externalData = @externalData');
      }
      if (patchVehicleDetails) {
        savedVehicleDetails = sanitizeVehicleDetails(body.vehicleDetails);
        if (savedVehicleDetails) {
          await upsertVehicleForAccount(pool, userId, accountId, savedVehicleDetails);
        } else {
          await deleteVehicleForAccount(pool, accountId, userId);
        }
      }
      if (sets.length === 0 && !patchVehicleDetails) {
        return res.status(400).json({ ok: false, message: 'No fields to update.' });
      }

      let updatedRow: Row | undefined;
      if (sets.length > 0) {
        updatedRow = await inTransaction(pool, async (tx) => {
          const update = new sql.Request(tx);
          for (const [name, type, value] of inputs) update.input(name, type, value);
          const updated = await update.query(`
            UPDATE dbo.Accounts
            SET ${sets.join(', ')}
            OUTPUT INSERTED.id, INSERTED.userId, INSERTED.name, INSERTED.[type], INSERTED.accountCategory,
                   INSERTED.currencyCode, INSERTED.initialBalance, INSERTED.creditLimit,
                   INSERTED.currentBalance, INSERTED.defaultPaymentType, INSERTED.externalUrl,
                   INSERTED.logoIcon, INSERTED.externalId, INSERTED.status, INSERTED.excludeFromStats, INSERTED.externalData,
                   INSERTED.purchasePrice, INSERTED.purchaseDate
            WHERE id = @id AND userId = @userId
          `);
          const row = updated.recordset?.[0] as Row | undefined;
          if (row && patchBankDetails) await saveBankDetails(tx, userId, accountId, extras.bankDetails);
          if (row && patchAssetDetails) {
            await saveAssetDetails(tx, userId, accountId, extras.assetDetails);
            if (extras.assetDetails) {
              row.purchasePrice = extras.assetDetails.purchasePrice;
              row.purchaseDate = extras.assetDetails.purchaseDate;
            }
          }
          return row;
        });
      } else {
        const current = await pool
          .request()
          .input('id', sql.UniqueIdentifier, accountId)
          .input('userId', sql.Int, userId)
          .query(`
            SELECT id, userId, name, [type], accountCategory, currencyCode, initialBalance, creditLimit,
                   currentBalance, defaultPaymentType, externalUrl, logoIcon, externalId, status, excludeFromStats, externalData,
                   purchasePrice, purchaseDate
            FROM dbo.Accounts
            WHERE id = @id AND userId = @userId
          `);
        updatedRow = current.recordset?.[0] as Row | undefined;
      }
      if (!updatedRow) {
        return res.status(404).json({ ok: false, message: 'Account not found.' });
      }
      if (patchVehicleDetails) {
        if (savedVehicleDetails) {
          await persistVehicleDetailsOnAccount(pool, accountId, userId, savedVehicleDetails);
        } else {
          await stripVehicleDataFromAccount(pool, accountId, userId);
        }
        const refreshed = await pool
          .request()
          .input('id', sql.UniqueIdentifier, accountId)
          .input('userId', sql.Int, userId)
          .query(`
            SELECT id, userId, name, [type], accountCategory, currencyCode, initialBalance, creditLimit,
                   currentBalance, defaultPaymentType, externalUrl, logoIcon, externalId, status, excludeFromStats, externalData,
                   purchasePrice, purchaseDate
            FROM dbo.Accounts
            WHERE id = @id AND userId = @userId
          `);
        updatedRow = (refreshed.recordset?.[0] as Row | undefined) || updatedRow;
      }
      if (!savedVehicleDetails) {
        const vehicleMap = await loadVehicleDetailsByUser(pool, userId);
        savedVehicleDetails = vehicleMap.get(accountId.replace(/[{}]/g, '').trim().toLowerCase()) || null;
      }
      return res.json({ ok: true, account: mapAccount(updatedRow, savedVehicleDetails, extras) });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to update account.') });
    }
  });

  app.delete('/api/accounts/:accountId', async (req: Request, res: Response) => {
    const accountId = String(req.params?.accountId || '').trim();
    const userId = await resolveAccountsUserId(
      req,
      req.query?.userId || (req.body as Record<string, unknown> | undefined)?.userId
    );
    if (!accountId) {
      return res.status(400).json({ ok: false, message: 'Invalid account id.' });
    }
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ ok: false, message: 'Sign in required.' });
    }
    try {
      const pool = await getPool();
      await ensureAccountsTable(pool);
      await ensureVehicleTables(pool);
      await ensureAccountDetailTables(pool);
      await deleteVehicleForAccount(pool, accountId, userId);
      const request = pool.request().input('id', sql.UniqueIdentifier, accountId);
      request.input('userId', sql.Int, userId);
      const query = `DELETE FROM dbo.Accounts WHERE id = @id AND userId = @userId`;
      const result = await request.query(query);
      if (!result.rowsAffected?.[0]) {
        return res.status(404).json({ ok: false, message: 'Account not found.' });
      }
      return res.json({ ok: true, message: 'Account deleted.' });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to delete account.') });
    }
  });
}
