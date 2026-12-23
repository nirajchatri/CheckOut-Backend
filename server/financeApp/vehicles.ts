import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { getSessionUser, profileUserIdOf } from './auth.js';

type Row = Record<string, unknown>;

export type VehicleDetails = {
  make: string;
  model: string;
  trim: string;
  year: number | null;
  vehicleClass: string;
  depreciationPattern: string;
  customRatePct: number | null;
  mileage: number | null;
  purchasePrice: number | null;
  purchaseDate: string | null;
  linkedLoanIds: string[];
  overrides: unknown[];
  valueHistory: unknown[];
  valueAsOf: string;
};

const VEHICLE_CLASSES = new Set(['sedan', 'suv', 'truck', 'luxury', 'coupe', 'van', 'hatchback', 'motorcycle']);
const DEPRECIATION_PATTERNS = new Set(['class_default', 'slow', 'average', 'fast', 'custom']);

function clipText(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

function finiteOrNull(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sqlDateOrNull(value: string | null | undefined): string | null {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const day = raw.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

function parseJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw == null || raw === '') return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonStringArray(raw: unknown): string[] {
  return parseJsonArray(raw)
    .map((id) => clipText(id, 80))
    .filter(Boolean)
    .slice(0, 20);
}

export function sanitizeVehicleDetails(raw: unknown): VehicleDetails | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const yearNum = finiteOrNull(o.year);
  const year = yearNum != null && yearNum >= 1900 && yearNum <= 2100 ? Math.round(yearNum) : null;
  const vehicleClass = VEHICLE_CLASSES.has(String(o.vehicleClass || '')) ? String(o.vehicleClass) : 'suv';
  const depreciationPattern = DEPRECIATION_PATTERNS.has(String(o.depreciationPattern || ''))
    ? String(o.depreciationPattern)
    : 'class_default';
  return {
    make: clipText(o.make, 80),
    model: clipText(o.model, 80),
    trim: clipText(o.trim, 80),
    year,
    vehicleClass,
    depreciationPattern,
    customRatePct: finiteOrNull(o.customRatePct),
    mileage: finiteOrNull(o.mileage),
    purchasePrice: finiteOrNull(o.purchasePrice),
    purchaseDate: clipText(o.purchaseDate, 32) || null,
    linkedLoanIds: parseJsonStringArray(o.linkedLoanIds),
    overrides: parseJsonArray(o.overrides).slice(0, 120),
    valueHistory: parseJsonArray(o.valueHistory).slice(0, 240),
    valueAsOf: clipText(o.valueAsOf, 32),
  };
}

function accountIdOf(value: unknown): string {
  return String(value || '')
    .replace(/[{}]/g, '')
    .trim()
    .toLowerCase();
}

function mapVehicleRow(row: Row): VehicleDetails {
  return {
    make: String(row.make || ''),
    model: String(row.model || ''),
    trim: String(row.trim || ''),
    year: row.year == null || row.year === '' ? null : Number(row.year),
    vehicleClass: String(row.vehicleClass || 'suv'),
    depreciationPattern: String(row.depreciationPattern || 'class_default'),
    customRatePct: finiteOrNull(row.customRatePct),
    mileage: finiteOrNull(row.mileage),
    purchasePrice: finiteOrNull(row.purchasePrice),
    purchaseDate: clipText(row.purchaseDateText || row.purchaseDate, 32) || null,
    linkedLoanIds: parseJsonStringArray(row.linkedLoanIds),
    overrides: parseJsonArray(row.overrides).slice(0, 120),
    valueHistory: parseJsonArray(row.valueHistory).slice(0, 240),
    valueAsOf: clipText(row.valueAsOf, 32),
  };
}

async function vehiclesSchemaIsCurrent(pool: sql.ConnectionPool): Promise<boolean> {
  const result = await pool.request().query(`
    SELECT
      OBJECT_ID(N'dbo.Vehicles', N'U') AS vehiclesId,
      OBJECT_ID(N'dbo.VehicleDetails', N'U') AS detailsId,
      COL_LENGTH(N'dbo.Vehicles', N'depreciationPattern') AS patternLen,
      COL_LENGTH(N'dbo.Vehicles', N'purchaseDateText') AS purchaseTextLen
  `);
  const row = result.recordset?.[0] || {};
  return Boolean(row.vehiclesId && row.detailsId && row.patternLen && row.purchaseTextLen);
}

export async function ensureVehicleTables(pool: sql.ConnectionPool): Promise<void> {
  if (!(await vehiclesSchemaIsCurrent(pool))) {
    await pool.request().query(`
      IF OBJECT_ID(N'dbo.VehicleDetails', N'U') IS NOT NULL DROP TABLE dbo.VehicleDetails;
      IF OBJECT_ID(N'dbo.Vehicles', N'U') IS NOT NULL DROP TABLE dbo.Vehicles;
    `);
  }

  await pool.request().query(`
    IF NOT EXISTS (
      SELECT 1
      FROM sys.index_columns ic
      INNER JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
      INNER JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE ic.object_id = OBJECT_ID(N'dbo.Accounts')
        AND c.name = N'id'
        AND i.is_unique = 1
    )
    BEGIN
      CREATE UNIQUE INDEX UX_Accounts_id ON dbo.Accounts(id);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Vehicles', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.Vehicles (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_Vehicles PRIMARY KEY DEFAULT NEWID(),
        accountId UNIQUEIDENTIFIER NOT NULL,
        userId INT NOT NULL,
        make NVARCHAR(100) NOT NULL CONSTRAINT DF_Vehicles_make DEFAULT N'',
        model NVARCHAR(100) NOT NULL CONSTRAINT DF_Vehicles_model DEFAULT N'',
        trim NVARCHAR(100) NULL,
        year SMALLINT NULL,
        vehicleClass NVARCHAR(20) NOT NULL CONSTRAINT DF_Vehicles_class DEFAULT N'suv',
        purchasePrice DECIMAL(18,3) NULL,
        purchaseDate DATE NULL,
        purchaseDateText NVARCHAR(32) NULL,
        depreciationPattern NVARCHAR(20) NOT NULL CONSTRAINT DF_Vehicles_pattern DEFAULT N'class_default',
        customRatePct DECIMAL(9,3) NULL,
        mileage DECIMAL(18,3) NULL,
        valueAsOf NVARCHAR(32) NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_Vehicles_created DEFAULT SYSDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_Vehicles_updated DEFAULT SYSDATETIME(),
        CONSTRAINT UQ_Vehicles_account UNIQUE (accountId),
        CONSTRAINT FK_Vehicles_Accounts FOREIGN KEY (accountId) REFERENCES dbo.Accounts(id) ON DELETE CASCADE
      );
      CREATE INDEX IX_Vehicles_userId ON dbo.Vehicles(userId);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.VehicleDetails', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.VehicleDetails (
        vehicleId UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_VehicleDetails PRIMARY KEY,
        linkedLoanIds NVARCHAR(MAX) NULL,
        overrides NVARCHAR(MAX) NULL,
        valueHistory NVARCHAR(MAX) NULL,
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_VehicleDetails_updated DEFAULT SYSDATETIME(),
        CONSTRAINT FK_VehicleDetails_Vehicles FOREIGN KEY (vehicleId) REFERENCES dbo.Vehicles(id) ON DELETE CASCADE
      );
    END
  `);

  await migrateLegacyVehicleAccounts(pool);
}

export async function migrateLegacyVehicleAccounts(pool: sql.ConnectionPool): Promise<void> {
  const result = await pool.request().query(`
    SELECT id, userId, purchasePrice, purchaseDate, externalData
    FROM dbo.Accounts
    WHERE ([type] LIKE N'%Vehicle%' OR logoIcon = N'vehicle')
      AND id NOT IN (SELECT accountId FROM dbo.Vehicles)
  `);

  for (const row of (result.recordset || []) as Row[]) {
    const accountId = accountIdOf(row.id);
    const userId = Number(row.userId);
    if (!accountId || !Number.isFinite(userId) || userId <= 0) continue;

    let details: VehicleDetails | null = null;
    try {
      const parsed = row.externalData ? JSON.parse(String(row.externalData)) : null;
      details = sanitizeVehicleDetails(parsed?.vehicleDetails ?? parsed);
    } catch {
      details = null;
    }
    if (!details) {
      details = sanitizeVehicleDetails({
        purchasePrice: row.purchasePrice,
        purchaseDate: row.purchaseDate,
      });
    }
    if (!details) continue;
    await upsertVehicleForAccount(pool, userId, accountId, details);
    await persistVehicleDetailsOnAccount(pool, accountId, userId, details);
  }

  await backfillAccountVehicleDetails(pool);
}

async function readAccountExternalObject(
  pool: sql.ConnectionPool,
  accountId: string,
  userId: number
): Promise<Record<string, unknown>> {
  const current = await pool
    .request()
    .input('id', sql.UniqueIdentifier, accountId)
    .input('userId', sql.Int, userId)
    .query(`SELECT externalData FROM dbo.Accounts WHERE id = @id AND userId = @userId`);
  try {
    const raw = current.recordset?.[0]?.externalData;
    const parsed = raw ? JSON.parse(String(raw)) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    /* keep empty */
  }
  return {};
}

/** Keep a copy on the account row so older APIs that only read externalData still return extras. */
export async function persistVehicleDetailsOnAccount(
  pool: sql.ConnectionPool,
  accountId: string,
  userId: number,
  details: VehicleDetails
): Promise<void> {
  const existing = await readAccountExternalObject(pool, accountId, userId);
  existing.vehicleDetails = details;
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, accountId)
    .input('userId', sql.Int, userId)
    .input('externalData', sql.NVarChar(sql.MAX), JSON.stringify(existing))
    .input('purchasePrice', sql.Decimal(18, 3), details.purchasePrice)
    .input('purchaseDate', sql.Date, sqlDateOrNull(details.purchaseDate))
    .query(`
      UPDATE dbo.Accounts
      SET externalData = @externalData,
          purchasePrice = @purchasePrice,
          purchaseDate = @purchaseDate
      WHERE id = @id AND userId = @userId
    `);
}

export async function stripVehicleDataFromAccount(
  pool: sql.ConnectionPool,
  accountId: string,
  userId: number
): Promise<void> {
  const existing = await readAccountExternalObject(pool, accountId, userId);
  delete existing.vehicleDetails;
  const nextExternal = Object.keys(existing).length ? JSON.stringify(existing) : null;

  await pool
    .request()
    .input('id', sql.UniqueIdentifier, accountId)
    .input('userId', sql.Int, userId)
    .input('externalData', sql.NVarChar(sql.MAX), nextExternal)
    .query(`
      UPDATE dbo.Accounts
      SET externalData = @externalData,
          purchasePrice = NULL,
          purchaseDate = NULL
      WHERE id = @id AND userId = @userId
    `);
}

export async function backfillAccountVehicleDetails(pool: sql.ConnectionPool): Promise<void> {
  const result = await pool.request().query(`
    SELECT
      v.accountId, v.userId, v.make, v.model, v.trim, v.year, v.vehicleClass, v.purchasePrice,
      v.purchaseDate, v.purchaseDateText, v.depreciationPattern, v.customRatePct, v.mileage, v.valueAsOf,
      d.linkedLoanIds, d.overrides, d.valueHistory, a.externalData
    FROM dbo.Vehicles v
    INNER JOIN dbo.Accounts a ON a.id = v.accountId
    LEFT JOIN dbo.VehicleDetails d ON d.vehicleId = v.id
  `);

  for (const row of (result.recordset || []) as Row[]) {
    const accountId = accountIdOf(row.accountId);
    const userId = Number(row.userId);
    if (!accountId || !Number.isFinite(userId) || userId <= 0) continue;
    const details = mapVehicleRow(row);
    let hasCopy = false;
    try {
      const parsed = row.externalData ? JSON.parse(String(row.externalData)) : null;
      hasCopy = Boolean(parsed && typeof parsed === 'object' && parsed.vehicleDetails);
    } catch {
      hasCopy = false;
    }
    if (hasCopy) continue;
    await persistVehicleDetailsOnAccount(pool, accountId, userId, details);
  }
}

export async function loadVehicleDetailsByUser(
  pool: sql.ConnectionPool,
  userId: number
): Promise<Map<string, VehicleDetails>> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT
      v.accountId, v.make, v.model, v.trim, v.year, v.vehicleClass, v.purchasePrice,
      v.purchaseDate, v.purchaseDateText, v.depreciationPattern, v.customRatePct, v.mileage, v.valueAsOf,
      d.linkedLoanIds, d.overrides, d.valueHistory
    FROM dbo.Vehicles v
    INNER JOIN dbo.Accounts a ON a.id = v.accountId
    LEFT JOIN dbo.VehicleDetails d ON d.vehicleId = v.id
    WHERE a.userId = @userId
  `);
  const map = new Map<string, VehicleDetails>();
  for (const row of (result.recordset || []) as Row[]) {
    map.set(accountIdOf(row.accountId), mapVehicleRow(row));
  }
  return map;
}

export async function upsertVehicleForAccount(
  pool: sql.ConnectionPool,
  userId: number,
  accountId: string,
  details: VehicleDetails
): Promise<VehicleDetails> {
  const saved = await pool
    .request()
    .input('accountId', sql.UniqueIdentifier, accountId)
    .input('userId', sql.Int, userId)
    .input('make', sql.NVarChar(100), details.make)
    .input('model', sql.NVarChar(100), details.model)
    .input('trim', sql.NVarChar(100), details.trim || null)
    .input('year', sql.SmallInt, details.year)
    .input('vehicleClass', sql.NVarChar(20), details.vehicleClass)
    .input('purchasePrice', sql.Decimal(18, 3), details.purchasePrice)
    .input('purchaseDate', sql.Date, sqlDateOrNull(details.purchaseDate))
    .input('purchaseDateText', sql.NVarChar(32), details.purchaseDate)
    .input('depreciationPattern', sql.NVarChar(20), details.depreciationPattern)
    .input('customRatePct', sql.Decimal(9, 3), details.customRatePct)
    .input('mileage', sql.Decimal(18, 3), details.mileage)
    .input('valueAsOf', sql.NVarChar(32), details.valueAsOf || null)
    .query(`
      MERGE dbo.Vehicles AS target
      USING (SELECT @accountId AS accountId) AS source
        ON target.accountId = source.accountId
      WHEN MATCHED THEN
        UPDATE SET
          userId = @userId,
          make = @make,
          model = @model,
          trim = @trim,
          year = @year,
          vehicleClass = @vehicleClass,
          purchasePrice = @purchasePrice,
          purchaseDate = @purchaseDate,
          purchaseDateText = @purchaseDateText,
          depreciationPattern = @depreciationPattern,
          customRatePct = @customRatePct,
          mileage = @mileage,
          valueAsOf = @valueAsOf,
          updatedAt = SYSDATETIME()
      WHEN NOT MATCHED THEN
        INSERT (
          accountId, userId, make, model, trim, year, vehicleClass, purchasePrice, purchaseDate,
          purchaseDateText, depreciationPattern, customRatePct, mileage, valueAsOf
        )
        VALUES (
          @accountId, @userId, @make, @model, @trim, @year, @vehicleClass, @purchasePrice, @purchaseDate,
          @purchaseDateText, @depreciationPattern, @customRatePct, @mileage, @valueAsOf
        )
      OUTPUT INSERTED.id;
    `);

  const vehicleId = saved.recordset?.[0]?.id;
  if (!vehicleId) throw new Error('Unable to save vehicle.');

  await pool
    .request()
    .input('vehicleId', sql.UniqueIdentifier, vehicleId)
    .input('linkedLoanIds', sql.NVarChar(sql.MAX), JSON.stringify(details.linkedLoanIds || []))
    .input('overrides', sql.NVarChar(sql.MAX), JSON.stringify(details.overrides || []))
    .input('valueHistory', sql.NVarChar(sql.MAX), JSON.stringify(details.valueHistory || []))
    .query(`
      MERGE dbo.VehicleDetails AS target
      USING (SELECT @vehicleId AS vehicleId) AS source
        ON target.vehicleId = source.vehicleId
      WHEN MATCHED THEN
        UPDATE SET
          linkedLoanIds = @linkedLoanIds,
          overrides = @overrides,
          valueHistory = @valueHistory,
          updatedAt = SYSDATETIME()
      WHEN NOT MATCHED THEN
        INSERT (vehicleId, linkedLoanIds, overrides, valueHistory)
        VALUES (@vehicleId, @linkedLoanIds, @overrides, @valueHistory);
    `);

  return details;
}

export async function deleteVehicleForAccount(
  pool: sql.ConnectionPool,
  accountId: string,
  userId: number
): Promise<void> {
  await pool
    .request()
    .input('accountId', sql.UniqueIdentifier, accountId)
    .input('userId', sql.Int, userId)
    .query(`DELETE FROM dbo.Vehicles WHERE accountId = @accountId AND userId = @userId`);
}

async function sendVehiclesForSession(req: Request, res: Response) {
  try {
    const sessionUser = await getSessionUser(req);
    const userId = sessionUser ? profileUserIdOf(sessionUser) : 0;
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ ok: false, message: 'Sign in required.' });
    }
    const pool = await getPool();
    await ensureVehicleTables(pool);
    const result = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT
        CONVERT(varchar(36), v.id) AS id,
        CONVERT(varchar(36), v.accountId) AS accountId,
        a.userId, a.name, a.currencyCode, a.currentBalance, a.externalUrl, a.status,
        v.make, v.model, v.trim, v.year, v.vehicleClass, v.purchasePrice, v.purchaseDate,
        v.purchaseDateText, v.depreciationPattern, v.customRatePct, v.mileage, v.valueAsOf,
        d.linkedLoanIds, d.overrides, d.valueHistory
      FROM dbo.Vehicles v
      INNER JOIN dbo.Accounts a ON a.id = v.accountId
      LEFT JOIN dbo.VehicleDetails d ON d.vehicleId = v.id
      WHERE a.userId = @userId
      ORDER BY a.name ASC
    `);
    const vehicles = ((result.recordset || []) as Row[]).map((row) => ({
      id: accountIdOf(row.id),
      accountId: accountIdOf(row.accountId),
      userId: Number(row.userId) || 0,
      name: String(row.name || ''),
      currency: String(row.currencyCode || 'INR'),
      currentValue: Number(row.currentBalance) || 0,
      externalUrl: row.externalUrl != null ? String(row.externalUrl) : '',
      status: row.status != null ? String(row.status) : 'active',
      ...mapVehicleRow(row),
    }));
    return res.json({ ok: true, vehicles });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load vehicles.';
    return res.status(500).json({ ok: false, message });
  }
}

export function registerVehicleRoutes(app: Express) {
  app.get('/api/vehicles', sendVehiclesForSession);
  app.get('/api/finance/vehicles', sendVehiclesForSession);
}
