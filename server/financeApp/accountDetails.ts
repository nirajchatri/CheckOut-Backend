import { sql } from './db.js';

type Row = Record<string, unknown>;
type Runner = sql.ConnectionPool | sql.Transaction;

export type BankDetailsRecord = {
  accountNumber: string;
  ifscCode: string;
  bankAddress: string;
  location: { label: string; lat?: number | null; lng?: number | null } | null;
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

export type AssetDetails = {
  valueAsOf: string;
  purchasePrice: number | null;
  purchaseDate: string | null;
  otherPurchaseCosts: number | null;
  linkedLoanIds: string[];
  valueHistory: Array<{ id: string; date: string; value: number; note?: string }>;
};

export type AccountExtras = { bankDetails: BankDetailsRecord | null; assetDetails: AssetDetails | null };

type Sanitize = (raw: unknown) => BankDetailsRecord | null;

const DEBIT_KEYS = [
  'debitCardName',
  'debitCardNumber',
  'debitCardNetwork',
  'debitCardValidThru',
  'debitCardHolderName',
  'debitCardColor',
] as const;

function idOf(value: unknown): string {
  return String(value || '').replace(/[{}]/g, '').trim().toLowerCase();
}

function text(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) < 1e14 ? Math.round(n * 1000) / 1000 : null;
}

function day(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const raw = text(value, 40).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === raw ? raw : null;
}

function list(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function obj(raw: unknown): Row {
  if (!raw) return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...(parsed as Row) } : {};
  } catch {
    return {};
  }
}

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export function sanitizeAssetDetails(raw: unknown): AssetDetails | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Row;
  return {
    valueAsOf: day(o.valueAsOf) || '',
    purchasePrice: num(o.purchasePrice),
    purchaseDate: day(o.purchaseDate),
    otherPurchaseCosts: num(o.otherPurchaseCosts),
    linkedLoanIds: list(o.linkedLoanIds).map((id) => text(id, 80)).filter(Boolean).slice(0, 50),
    valueHistory: list(o.valueHistory)
      .map((p) => obj(p))
      .filter((p) => day(p.date) && num(p.value) != null)
      .slice(-500)
      .map((p) => ({
        id: text(p.id, 80) || `val_${day(p.date)}`,
        date: day(p.date) as string,
        value: num(p.value) as number,
        ...(text(p.note, 500) ? { note: text(p.note, 500) } : {}),
      })),
  };
}

function hasDebitCard(d: BankDetailsRecord | null): boolean {
  return Boolean(d && DEBIT_KEYS.some((k) => k !== 'debitCardColor' && d[k]));
}

let ready: Promise<void> | null = null;

export function ensureAccountDetailTables(pool: sql.ConnectionPool): Promise<void> {
  if (!ready) {
    ready = pool
      .request()
      .query(`
      IF OBJECT_ID(N'dbo.DebitCards', N'U') IS NULL
      BEGIN
        CREATE TABLE dbo.DebitCards (
          id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_DebitCards PRIMARY KEY DEFAULT NEWID(),
          accountId UNIQUEIDENTIFIER NOT NULL,
          userId INT NOT NULL,
          cardName NVARCHAR(120) NOT NULL CONSTRAINT DF_DebitCards_name DEFAULT N'',
          cardNumber NVARCHAR(19) NOT NULL CONSTRAINT DF_DebitCards_number DEFAULT N'',
          cardNetwork NVARCHAR(40) NOT NULL CONSTRAINT DF_DebitCards_network DEFAULT N'',
          validThru NVARCHAR(5) NOT NULL CONSTRAINT DF_DebitCards_validThru DEFAULT N'',
          cardHolderName NVARCHAR(120) NOT NULL CONSTRAINT DF_DebitCards_holder DEFAULT N'',
          cardColor NVARCHAR(7) NULL,
          createdAt DATETIME2 NOT NULL CONSTRAINT DF_DebitCards_created DEFAULT SYSDATETIME(),
          updatedAt DATETIME2 NOT NULL CONSTRAINT DF_DebitCards_updated DEFAULT SYSDATETIME(),
          CONSTRAINT UQ_DebitCards_account UNIQUE (accountId),
          CONSTRAINT FK_DebitCards_Accounts FOREIGN KEY (accountId) REFERENCES dbo.Accounts(id) ON DELETE CASCADE
        );
        CREATE INDEX IX_DebitCards_userId ON dbo.DebitCards(userId);
      END

      IF OBJECT_ID(N'dbo.AccountBankDetails', N'U') IS NULL
      BEGIN
        CREATE TABLE dbo.AccountBankDetails (
          accountId UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_AccountBankDetails PRIMARY KEY,
          userId INT NOT NULL,
          accountNumber NVARCHAR(34) NOT NULL CONSTRAINT DF_AccountBankDetails_number DEFAULT N'',
          ifscCode NVARCHAR(11) NOT NULL CONSTRAINT DF_AccountBankDetails_ifsc DEFAULT N'',
          bankAddress NVARCHAR(500) NOT NULL CONSTRAINT DF_AccountBankDetails_address DEFAULT N'',
          locationLabel NVARCHAR(500) NULL,
          locationLat FLOAT NULL,
          locationLng FLOAT NULL,
          upiId NVARCHAR(120) NOT NULL CONSTRAINT DF_AccountBankDetails_upi DEFAULT N'',
          upiQrDataUrl NVARCHAR(MAX) NULL,
          validThru NVARCHAR(5) NOT NULL CONSTRAINT DF_AccountBankDetails_validThru DEFAULT N'',
          cardHolderName NVARCHAR(120) NOT NULL CONSTRAINT DF_AccountBankDetails_holder DEFAULT N'',
          cardNetwork NVARCHAR(40) NOT NULL CONSTRAINT DF_AccountBankDetails_network DEFAULT N'',
          paymentDate NVARCHAR(40) NOT NULL CONSTRAINT DF_AccountBankDetails_payment DEFAULT N'',
          cardColor NVARCHAR(7) NULL,
          syncedSnapshot NVARCHAR(MAX) NULL,
          createdAt DATETIME2 NOT NULL CONSTRAINT DF_AccountBankDetails_created DEFAULT SYSDATETIME(),
          updatedAt DATETIME2 NOT NULL CONSTRAINT DF_AccountBankDetails_updated DEFAULT SYSDATETIME(),
          CONSTRAINT FK_AccountBankDetails_Accounts FOREIGN KEY (accountId) REFERENCES dbo.Accounts(id) ON DELETE CASCADE
        );
        CREATE INDEX IX_AccountBankDetails_userId ON dbo.AccountBankDetails(userId);
      END

      IF OBJECT_ID(N'dbo.AssetDetails', N'U') IS NULL
      BEGIN
        CREATE TABLE dbo.AssetDetails (
          accountId UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_AssetDetails PRIMARY KEY,
          userId INT NOT NULL,
          valueAsOf DATE NULL,
          purchasePrice DECIMAL(18,3) NULL,
          purchaseDate DATE NULL,
          otherPurchaseCosts DECIMAL(18,3) NULL,
          linkedLoanIds NVARCHAR(MAX) NULL,
          valueHistory NVARCHAR(MAX) NULL,
          createdAt DATETIME2 NOT NULL CONSTRAINT DF_AssetDetails_created DEFAULT SYSDATETIME(),
          updatedAt DATETIME2 NOT NULL CONSTRAINT DF_AssetDetails_updated DEFAULT SYSDATETIME(),
          CONSTRAINT FK_AssetDetails_Accounts FOREIGN KEY (accountId) REFERENCES dbo.Accounts(id) ON DELETE CASCADE
        );
        CREATE INDEX IX_AssetDetails_userId ON dbo.AssetDetails(userId);
      END
    `)
      .then(() => undefined)
      .catch((err) => {
        ready = null;
        throw err;
      });
  }
  return ready;
}

const request = (runner: Runner) => new sql.Request(runner as sql.ConnectionPool);

/** Run work atomically. */
export async function inTransaction<T>(pool: sql.ConnectionPool, work: (tx: sql.Transaction) => Promise<T>): Promise<T> {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const result = await work(tx);
    await tx.commit();
    return result;
  } catch (err) {
    await tx.rollback().catch(() => undefined);
    throw err;
  }
}

function snapshotOf(d: BankDetailsRecord | null): string {
  // The QR image can be large; its length is enough to notice an outside edit.
  return d ? JSON.stringify({ ...d, upiQrDataUrl: String(d.upiQrDataUrl.length) }) : '';
}

/**
 * Write bank / credit card details and the linked debit card to their tables.
 * `mirror` is the copy kept in Accounts.externalData (defaults to `details`).
 */
export async function saveBankDetails(
  runner: Runner,
  userId: number,
  accountId: string,
  details: BankDetailsRecord | null,
  mirror: BankDetailsRecord | null = details
): Promise<void> {
  const base = () => request(runner).input('accountId', sql.UniqueIdentifier, accountId).input('userId', sql.Int, userId);
  if (!details) {
    await base().query(`
      DELETE FROM dbo.DebitCards WHERE accountId = @accountId;
      DELETE FROM dbo.AccountBankDetails WHERE accountId = @accountId;
    `);
    return;
  }
  await base()
    .input('accountNumber', sql.NVarChar(34), details.accountNumber)
    .input('ifscCode', sql.NVarChar(11), details.ifscCode)
    .input('bankAddress', sql.NVarChar(500), details.bankAddress)
    .input('locationLabel', sql.NVarChar(500), details.location?.label || null)
    .input('locationLat', sql.Float, details.location?.lat ?? null)
    .input('locationLng', sql.Float, details.location?.lng ?? null)
    .input('upiId', sql.NVarChar(120), details.upiId)
    .input('upiQrDataUrl', sql.NVarChar(sql.MAX), details.upiQrDataUrl || null)
    .input('validThru', sql.NVarChar(5), details.validThru)
    .input('cardHolderName', sql.NVarChar(120), details.cardHolderName)
    .input('cardNetwork', sql.NVarChar(40), details.cardNetwork)
    .input('paymentDate', sql.NVarChar(40), details.paymentDate)
    .input('cardColor', sql.NVarChar(7), details.cardColor || null)
    .input('snapshot', sql.NVarChar(sql.MAX), snapshotOf(mirror))
    .query(`
      UPDATE dbo.AccountBankDetails WITH (UPDLOCK, SERIALIZABLE)
      SET userId = @userId, accountNumber = @accountNumber, ifscCode = @ifscCode, bankAddress = @bankAddress,
          locationLabel = @locationLabel, locationLat = @locationLat, locationLng = @locationLng,
          upiId = @upiId, upiQrDataUrl = @upiQrDataUrl, validThru = @validThru, cardHolderName = @cardHolderName,
          cardNetwork = @cardNetwork, paymentDate = @paymentDate, cardColor = @cardColor,
          syncedSnapshot = @snapshot, updatedAt = SYSDATETIME()
      WHERE accountId = @accountId;
      IF @@ROWCOUNT = 0
        INSERT INTO dbo.AccountBankDetails (accountId, userId, accountNumber, ifscCode, bankAddress, locationLabel,
          locationLat, locationLng, upiId, upiQrDataUrl, validThru, cardHolderName, cardNetwork, paymentDate,
          cardColor, syncedSnapshot)
        VALUES (@accountId, @userId, @accountNumber, @ifscCode, @bankAddress, @locationLabel,
          @locationLat, @locationLng, @upiId, @upiQrDataUrl, @validThru, @cardHolderName, @cardNetwork, @paymentDate,
          @cardColor, @snapshot);
    `);

  if (!hasDebitCard(details)) {
    await base().query(`DELETE FROM dbo.DebitCards WHERE accountId = @accountId`);
    return;
  }
  await base()
    .input('cardName', sql.NVarChar(120), details.debitCardName)
    .input('cardNumber', sql.NVarChar(19), details.debitCardNumber)
    .input('cardNetwork', sql.NVarChar(40), details.debitCardNetwork)
    .input('validThru', sql.NVarChar(5), details.debitCardValidThru)
    .input('cardHolderName', sql.NVarChar(120), details.debitCardHolderName)
    .input('cardColor', sql.NVarChar(7), details.debitCardColor || null)
    .query(`
      UPDATE dbo.DebitCards WITH (UPDLOCK, SERIALIZABLE)
      SET userId = @userId, cardName = @cardName, cardNumber = @cardNumber, cardNetwork = @cardNetwork,
          validThru = @validThru, cardHolderName = @cardHolderName, cardColor = @cardColor, updatedAt = SYSDATETIME()
      WHERE accountId = @accountId;
      IF @@ROWCOUNT = 0
        INSERT INTO dbo.DebitCards (accountId, userId, cardName, cardNumber, cardNetwork, validThru, cardHolderName, cardColor)
        VALUES (@accountId, @userId, @cardName, @cardNumber, @cardNetwork, @validThru, @cardHolderName, @cardColor);
    `);
}

export async function saveAssetDetails(
  runner: Runner,
  userId: number,
  accountId: string,
  d: AssetDetails | null
): Promise<void> {
  const req = request(runner).input('accountId', sql.UniqueIdentifier, accountId).input('userId', sql.Int, userId);
  if (!d) {
    await req.query(`DELETE FROM dbo.AssetDetails WHERE accountId = @accountId`);
    return;
  }
  await req
    .input('valueAsOf', sql.Date, d.valueAsOf || null)
    .input('purchasePrice', sql.Decimal(18, 3), d.purchasePrice)
    .input('purchaseDate', sql.Date, d.purchaseDate)
    .input('other', sql.Decimal(18, 3), d.otherPurchaseCosts)
    .input('loans', sql.NVarChar(sql.MAX), JSON.stringify(d.linkedLoanIds))
    .input('history', sql.NVarChar(sql.MAX), JSON.stringify(d.valueHistory))
    .query(`
      UPDATE dbo.AssetDetails WITH (UPDLOCK, SERIALIZABLE)
      SET userId = @userId, valueAsOf = @valueAsOf, purchasePrice = @purchasePrice, purchaseDate = @purchaseDate,
          otherPurchaseCosts = @other, linkedLoanIds = @loans, valueHistory = @history, updatedAt = SYSDATETIME()
      WHERE accountId = @accountId;
      IF @@ROWCOUNT = 0
        INSERT INTO dbo.AssetDetails (accountId, userId, valueAsOf, purchasePrice, purchaseDate, otherPurchaseCosts, linkedLoanIds, valueHistory)
        VALUES (@accountId, @userId, @valueAsOf, @purchasePrice, @purchaseDate, @other, @loans, @history);
      UPDATE dbo.Accounts
      SET purchasePrice = @purchasePrice, purchaseDate = @purchaseDate, otherPurchaseCosts = @other
      WHERE id = @accountId AND userId = @userId;
    `);
}

function rawBankSource(external: Row): Row {
  if (has(external, 'bankDetails')) return obj(external.bankDetails);
  if (has(external, 'vehicleDetails') || has(external, 'assetDetails')) return {};
  return external;
}

/**
 * Load details from the dedicated tables. Rows that only exist in Accounts.externalData
 * (older data, restored backups) are copied in, and edits made by an older API are adopted.
 */
export async function loadAccountExtras(
  pool: sql.ConnectionPool,
  userId: number,
  rows: Row[],
  sanitize: Sanitize
): Promise<Map<string, AccountExtras>> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT b.* FROM dbo.AccountBankDetails b INNER JOIN dbo.Accounts a ON a.id = b.accountId WHERE a.userId = @userId;
    SELECT c.* FROM dbo.DebitCards c INNER JOIN dbo.Accounts a ON a.id = c.accountId WHERE a.userId = @userId;
    SELECT s.* FROM dbo.AssetDetails s INNER JOIN dbo.Accounts a ON a.id = s.accountId WHERE a.userId = @userId;
  `);
  const [banks, cards, assets] = (result.recordsets as unknown as Row[][]).map(
    (set) => new Map(set.map((r) => [idOf(r.accountId), r]))
  );

  const out = new Map<string, AccountExtras>();
  for (const row of rows) {
    const id = idOf(row.id);
    const external = obj(row.externalData);
    const source = rawBankSource(external);
    const mirror = sanitize(source);
    const b = banks.get(id);
    const c = cards.get(id);
    let bankDetails: BankDetailsRecord | null = null;

    if (b || c) {
      bankDetails = sanitize({
        ...(b || {}),
        location: b?.locationLabel ? { label: b.locationLabel, lat: b.locationLat, lng: b.locationLng } : null,
        debitCardName: c?.cardName,
        debitCardNumber: c?.cardNumber,
        debitCardNetwork: c?.cardNetwork,
        debitCardValidThru: c?.validThru,
        debitCardHolderName: c?.cardHolderName,
        debitCardColor: c?.cardColor,
      });
      if (b && String(b.syncedSnapshot ?? '') !== snapshotOf(mirror)) {
        // An older API rewrote externalData. Keep stored values for fields it does not know.
        const merged: Row = { ...(bankDetails || {}) };
        for (const key of Object.keys(source)) merged[key] = source[key];
        if (!mirror) {
          for (const key of Object.keys(merged)) {
            if (key !== 'cardColor' && !(DEBIT_KEYS as readonly string[]).includes(key)) merged[key] = null;
          }
        }
        bankDetails = sanitize(merged);
        const next = bankDetails;
        await inTransaction(pool, (tx) => saveBankDetails(tx, userId, id, next, mirror));
      }
    } else if (mirror) {
      bankDetails = mirror;
      await inTransaction(pool, (tx) => saveBankDetails(tx, userId, id, mirror));
    }

    const s = assets.get(id);
    let assetDetails = s ? sanitizeAssetDetails({ ...s, valueAsOf: day(s.valueAsOf) }) : null;
    if (!s && external.assetDetails) {
      assetDetails = sanitizeAssetDetails(external.assetDetails);
      if (assetDetails) await saveAssetDetails(pool, userId, id, assetDetails);
    }
    out.set(id, { bankDetails, assetDetails });
  }
  return out;
}
