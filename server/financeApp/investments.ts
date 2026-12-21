import { randomUUID } from 'crypto';
import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';
import { ETF_CATALOG, type CatalogSecurity } from './etfCatalog.js';

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PORTFOLIO_TYPES = new Set([
  'investment',
  'fixed_deposit',
  'retirement',
  'savings',
  'others',
]);

const BASE_CATALOG: CatalogSecurity[] = [
  { symbol: 'MSFT', name: 'Microsoft Corporation (Added)', assetClass: 'stock', currencyCode: 'USD', exchange: 'NASDAQ', price: 452.15 },
  { symbol: 'AAPL', name: 'Apple Inc.', assetClass: 'stock', currencyCode: 'USD', exchange: 'NASDAQ', price: 337.76 },
  { symbol: 'VOO', name: 'Vanguard S&P 500 ETF', assetClass: 'etf', currencyCode: 'USD', exchange: 'NYSE Arca', price: 670.7 },
  { symbol: 'INFY', name: 'Infosys Ltd', assetClass: 'stock', currencyCode: 'INR', exchange: 'NSE', price: 1620 },
  { symbol: 'RELIANCE', name: 'Reliance Industries', assetClass: 'stock', currencyCode: 'INR', exchange: 'NSE', price: 1284 },
  { symbol: 'HDFCBANK', name: 'HDFC Bank Ltd', assetClass: 'stock', currencyCode: 'INR', exchange: 'NSE', price: 1712 },
  { symbol: 'TCS', name: 'Tata Consultancy Services', assetClass: 'stock', currencyCode: 'INR', exchange: 'NSE', price: 3890 },
  { symbol: 'BTC', name: 'Bitcoin', assetClass: 'crypto', currencyCode: 'USD', exchange: 'CRYPTO', price: 87500 },
  { symbol: 'ETH', name: 'Ethereum', assetClass: 'crypto', currencyCode: 'USD', exchange: 'CRYPTO', price: 3200 },
  { symbol: 'MSFU', name: 'Direxion Daily MSFT Bull 2X Shares', assetClass: 'etf', currencyCode: 'USD', exchange: 'NASDAQ', price: 41.2 },
  { symbol: 'MSFT.TO', name: 'Microsoft Corporation', assetClass: 'stock', currencyCode: 'CAD', exchange: 'Toronto', price: 612.4 },
];

const CATALOG: CatalogSecurity[] = [
  ...BASE_CATALOG,
  ...ETF_CATALOG.filter((etf) => !BASE_CATALOG.some((item) => item.symbol === etf.symbol)),
];

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

function noStore(res: Response) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function keyId(id: unknown): string {
  return String(id || '')
    .replace(/[{}]/g, '')
    .trim()
    .toLowerCase();
}

function isGuid(id: string): boolean {
  return GUID_RE.test(id);
}

function str(v: unknown, max = 200): string {
  return String(v ?? '').trim().slice(0, max);
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function money(v: unknown, fallback = 0): number {
  return Math.round(num(v, fallback) * 10000) / 10000;
}

function isoDate(v: unknown): string {
  if (!v) return '';
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-${String(v.getUTCDate()).padStart(2, '0')}`;
  }
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function isoDateTime(v: unknown): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
  const s = String(v || '').trim();
  if (!s) return new Date().toISOString();
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function addMonths(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return isoDate(d);
}

function daysBetween(a: string, b: string): number {
  const da = new Date(`${a}T00:00:00Z`).getTime();
  const db = new Date(`${b}T00:00:00Z`).getTime();
  return Math.max(0, Math.round((db - da) / 86400000));
}

function todayIso(): string {
  return isoDate(new Date());
}

function normalizeType(raw: unknown): string {
  const v = str(raw, 40).toLowerCase().replace(/[\s-]+/g, '_');
  if (v === 'fixeddeposit' || v === 'fd') return 'fixed_deposit';
  if (v === 'other') return 'others';
  if (PORTFOLIO_TYPES.has(v)) return v;
  return 'investment';
}

export async function ensureInvestmentSchema(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.FixedDeposits', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.FixedDeposits (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_FixedDeposits PRIMARY KEY,
        userId INT NOT NULL,
        portfolioId UNIQUEIDENTIFIER NOT NULL,
        institutionId NVARCHAR(64) NOT NULL,
        institutionName NVARCHAR(160) NOT NULL,
        certificateNo NVARCHAR(64) NULL,
        investorType NVARCHAR(40) NOT NULL CONSTRAINT DF_FD_investor DEFAULT N'Individual',
        principal DECIMAL(18,2) NOT NULL,
        interestRate DECIMAL(9,4) NOT NULL,
        tenureMonths INT NOT NULL,
        payoutMode NVARCHAR(40) NOT NULL CONSTRAINT DF_FD_payout DEFAULT N'cumulative',
        maturityInstruction NVARCHAR(80) NOT NULL CONSTRAINT DF_FD_maturity DEFAULT N'Credit to Linked Bank Account',
        startDate DATE NOT NULL,
        maturityDate DATE NOT NULL,
        status NVARCHAR(24) NOT NULL CONSTRAINT DF_FD_status DEFAULT N'active',
        kycName NVARCHAR(160) NULL,
        pan NVARCHAR(20) NULL,
        mobile NVARCHAR(32) NULL,
        email NVARCHAR(160) NULL,
        nomineeName NVARCHAR(160) NULL,
        nomineeRelation NVARCHAR(80) NULL,
        bankName NVARCHAR(160) NULL,
        accountNumber NVARCHAR(64) NULL,
        transferRail NVARCHAR(40) NULL,
        closedAt DATETIME2 NULL,
        closeAmount DECIMAL(18,2) NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_FD_created DEFAULT SYSUTCDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_FD_updated DEFAULT SYSUTCDATETIME(),
        deletedAt DATETIME2 NULL
      );
      CREATE INDEX IX_FixedDeposits_user ON dbo.FixedDeposits (userId, portfolioId);
    END
  `);

  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM dbo.fd_banks WHERE bank_id = N'hdfc')
    BEGIN
      INSERT INTO dbo.fd_banks (
        bank_id, bank_name, headline_rate, logo_url, hero_image_url, tagline,
        sort_order, is_active, created_at, updated_at
      ) VALUES (
        N'hdfc', N'HDFC Bank', N'7.40%', N'', N'', N'AAA rated retail deposits',
        0, 1, SYSUTCDATETIME(), SYSUTCDATETIME()
      );
    END
  `);

  const hdfcTenures = [
    ['hdfc-6m', '6 Months', 6, 6.5, 7.0],
    ['hdfc-12m', '12 Months', 12, 7.1, 7.6],
    ['hdfc-24m', '24 months (2.0 yr)', 24, 7.25, 7.75],
    ['hdfc-36m', '36 months (3.0 yr)', 36, 7.4, 7.9],
    ['hdfc-60m', '60 months (5.0 yr)', 60, 7.0, 7.5],
  ] as const;
  for (const [id, label, months, regular, senior] of hdfcTenures) {
    await pool
      .request()
      .input('id', sql.NVarChar(64), id)
      .input('label', sql.NVarChar(80), label)
      .input('months', sql.Int, months)
      .input('regular', sql.Decimal(9, 4), regular)
      .input('senior', sql.Decimal(9, 4), senior)
      .query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.fd_bank_tenures WHERE tenure_id = @id)
        INSERT INTO dbo.fd_bank_tenures (
          tenure_id, bank_id, tenure_label, months, regular_rate, senior_rate, is_popular, sort_order, updated_at
        ) VALUES (@id, N'hdfc', @label, @months, @regular, @senior, 1, @months, SYSUTCDATETIME())
      `);
  }
}

function accruedInterest(principal: number, rate: number, start: string, asOf: string): number {
  const years = daysBetween(start, asOf) / 365;
  if (years <= 0 || principal <= 0 || rate <= 0) return 0;
  const q = 4;
  const grown = principal * Math.pow(1 + rate / 100 / q, q * years);
  return Math.max(0, grown - principal);
}

function maturityValue(principal: number, rate: number, months: number): number {
  const years = months / 12;
  const q = 4;
  return principal * Math.pow(1 + rate / 100 / q, q * years);
}

type FxState = {
  baseCode: string;
  rates: Record<string, number>;
};

async function loadFx(pool: sql.ConnectionPool, userId: number): Promise<FxState> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT base_code, currencies_json FROM dbo.AppUserCurrencies WHERE user_id = @userId
  `);
  const row = result.recordset?.[0] as Record<string, unknown> | undefined;
  const baseCode = String(row?.base_code || 'INR').toUpperCase();
  const rates: Record<string, number> = { [baseCode]: 1 };
  try {
    const parsed = JSON.parse(String(row?.currencies_json || '[]'));
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const code = String(item?.code || '').toUpperCase();
        const rate = Number(item?.rateToBase);
        if (code && Number.isFinite(rate) && rate > 0) rates[code] = rate;
      }
    }
  } catch {
    /* ignore malformed currency json */
  }
  return { baseCode, rates };
}

function convertAmount(amount: number, fromCode: string, toCode: string, fx: FxState): number {
  const from = String(fromCode || fx.baseCode).toUpperCase();
  const to = String(toCode || fx.baseCode).toUpperCase();
  if (from === to) return amount;
  const fromRate = from === fx.baseCode ? 1 : fx.rates[from];
  const toRate = to === fx.baseCode ? 1 : fx.rates[to];
  if (!fromRate || !toRate) return amount;
  return (amount * fromRate) / toRate;
}

function fdStatus(row: Record<string, unknown>): string {
  const status = str(row.status, 24).toLowerCase();
  if (status === 'closed') return 'closed';
  const maturity = isoDate(row.maturityDate);
  const today = todayIso();
  if (maturity && maturity <= today) return 'closed';
  if (maturity && daysBetween(today, maturity) <= 90) return 'maturing_soon';
  return 'active';
}

type PortfolioDto = {
  id: string;
  name: string;
  portfolioType: string;
  description: string;
  displayCurrencyCode: string | null;
  externalUrl: string;
  logoInitials: string;
  createdAt: string;
  updatedAt: string;
};

function mapPortfolio(row: Record<string, unknown>): PortfolioDto {
  return {
    id: keyId(row.id),
    name: str(row.name, 160),
    portfolioType: normalizeType(row.portfolioType),
    description: str(row.description, 500),
    displayCurrencyCode: row.displayCurrencyCode ? str(row.displayCurrencyCode, 16).toUpperCase() : null,
    externalUrl: str(row.externalUrl, 400),
    logoInitials: str(row.logoInitials, 8) || str(row.name, 2).slice(0, 2).toUpperCase(),
    createdAt: isoDateTime(row.createdAt),
    updatedAt: isoDateTime(row.updatedAt),
  };
}

async function loadPortfolios(pool: sql.ConnectionPool, userId: number): Promise<PortfolioDto[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT * FROM dbo.Portfolios
    WHERE userId = @userId AND deletedAt IS NULL
    ORDER BY createdAt DESC
  `);
  return (result.recordset || []).map((row: Record<string, unknown>) => mapPortfolio(row));
}

async function loadPortfolio(
  pool: sql.ConnectionPool,
  userId: number,
  id: string
): Promise<PortfolioDto | null> {
  if (!isGuid(id)) return null;
  const result = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('id', sql.UniqueIdentifier, id)
    .query(`
      SELECT * FROM dbo.Portfolios
      WHERE userId = @userId AND id = @id AND deletedAt IS NULL
    `);
  const row = result.recordset?.[0];
  return row ? mapPortfolio(row as Record<string, unknown>) : null;
}

async function ensureBalance(
  pool: sql.ConnectionPool,
  portfolioId: string,
  currencyCode: string
): Promise<void> {
  await pool
    .request()
    .input('portfolioId', sql.UniqueIdentifier, portfolioId)
    .input('currencyCode', sql.NVarChar(16), currencyCode)
    .query(`
      IF NOT EXISTS (
        SELECT 1 FROM dbo.PortfolioBalances
        WHERE portfolioId = @portfolioId AND currencyCode = @currencyCode
      )
      INSERT INTO dbo.PortfolioBalances (
        availableCash, totalCash, refAvailableCash, refTotalCash,
        createdAt, updatedAt, currencyCode, portfolioId
      ) VALUES (0, 0, 0, 0, SYSUTCDATETIME(), SYSUTCDATETIME(), @currencyCode, @portfolioId)
    `);
}

async function upsertPrice(
  pool: sql.ConnectionPool,
  securityId: string,
  price: number
): Promise<void> {
  const id = randomUUID();
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('securityId', sql.UniqueIdentifier, securityId)
    .input('price', sql.Decimal(18, 6), price)
    .query(`
      INSERT INTO dbo.SecurityPricings (
        date, priceClose, priceAsOf, source, createdAt, updatedAt, id, securityId
      ) VALUES (SYSUTCDATETIME(), @price, SYSUTCDATETIME(), N'manual', SYSUTCDATETIME(), SYSUTCDATETIME(), @id, @securityId);

      MERGE dbo.SecurityDailyCloses AS t
      USING (SELECT @securityId AS securityId, CAST(SYSUTCDATETIME() AS DATE) AS day) AS s
      ON t.securityId = s.securityId AND t.day = s.day
      WHEN MATCHED THEN UPDATE SET priceClose = @price, latestDate = SYSUTCDATETIME()
      WHEN NOT MATCHED THEN INSERT (securityId, day, latestDate, priceClose)
      VALUES (@securityId, CAST(SYSUTCDATETIME() AS DATE), SYSUTCDATETIME(), @price);
    `);
}

async function findOrCreateSecurity(
  pool: sql.ConnectionPool,
  input: {
    symbol: string;
    name: string;
    assetClass: string;
    currencyCode: string;
    exchange?: string;
    price?: number;
  }
): Promise<{ id: string; symbol: string; name: string; currencyCode: string; assetClass: string }> {
  const symbol = str(input.symbol, 40).toUpperCase();
  const existing = await pool
    .request()
    .input('symbol', sql.NVarChar(40), symbol)
    .query(`SELECT TOP 1 * FROM dbo.Securities WHERE UPPER(symbol) = @symbol ORDER BY createdAt ASC`);
  if (existing.recordset?.[0]) {
    const row = existing.recordset[0] as Record<string, unknown>;
    const id = keyId(row.id);
    if (input.price && input.price > 0) await upsertPrice(pool, id, input.price);
    return {
      id,
      symbol: str(row.symbol, 40),
      name: str(row.name, 160) || symbol,
      currencyCode: str(row.currencyCode, 16).toUpperCase(),
      assetClass: str(row.assetClass, 40),
    };
  }
  const id = randomUUID();
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('name', sql.NVarChar(160), str(input.name, 160) || symbol)
    .input('symbol', sql.NVarChar(40), symbol)
    .input('currencyCode', sql.NVarChar(16), str(input.currencyCode, 16).toUpperCase() || 'INR')
    .input('exchange', sql.NVarChar(40), str(input.exchange, 40) || null)
    .input('assetClass', sql.NVarChar(40), str(input.assetClass, 40) || 'stock')
    .query(`
      INSERT INTO dbo.Securities (
        name, symbol, currencyCode, isBrokerageCash, exchangeAcronym, providerName, assetClass,
        createdAt, updatedAt, id, providerSymbol, securityType
      ) VALUES (
        @name, @symbol, @currencyCode, 0, @exchange, N'manual', @assetClass,
        SYSUTCDATETIME(), SYSUTCDATETIME(), @id, @symbol, @assetClass
      )
    `);
  if (input.price && input.price > 0) await upsertPrice(pool, id, input.price);
  return {
    id,
    symbol,
    name: str(input.name, 160) || symbol,
    currencyCode: str(input.currencyCode, 16).toUpperCase() || 'INR',
    assetClass: str(input.assetClass, 40) || 'stock',
  };
}

async function latestPrice(pool: sql.ConnectionPool, securityId: string, fallback: number): Promise<number> {
  const result = await pool
    .request()
    .input('securityId', sql.UniqueIdentifier, securityId)
    .query(`
      SELECT TOP 1 priceClose FROM dbo.SecurityPricings
      WHERE securityId = @securityId
      ORDER BY date DESC, createdAt DESC
    `);
  const price = num(result.recordset?.[0]?.priceClose, 0);
  return price > 0 ? price : fallback;
}

type HoldingDto = {
  securityId: string;
  symbol: string;
  name: string;
  assetClass: string;
  currencyCode: string;
  logoUrl: string;
  quantity: number;
  costBasis: number;
  avgBuy: number;
  currentPrice: number;
  marketValue: number;
  unrealizedGain: number;
  unrealizedGainPct: number;
};

async function loadHoldings(
  pool: sql.ConnectionPool,
  portfolioId: string
): Promise<HoldingDto[]> {
  const result = await pool.request().input('portfolioId', sql.UniqueIdentifier, portfolioId).query(`
    SELECT h.quantity, h.costBasis, h.currencyCode, h.securityId,
           s.symbol, s.name, s.assetClass, s.currencyCode AS securityCurrency, s.logoUrl
    FROM dbo.Holdings h
    INNER JOIN dbo.Securities s ON s.id = h.securityId
    WHERE h.portfolioId = @portfolioId AND h.excluded = 0 AND ISNULL(s.isBrokerageCash, 0) = 0
  `);
  const out: HoldingDto[] = [];
  for (const raw of result.recordset || []) {
    const row = raw as Record<string, unknown>;
    const quantity = num(row.quantity);
    const costBasis = num(row.costBasis);
    const avgBuy = quantity > 0 ? costBasis / quantity : 0;
    const currentPrice = await latestPrice(pool, keyId(row.securityId), avgBuy);
    const marketValue = quantity * currentPrice;
    const unrealizedGain = marketValue - costBasis;
    out.push({
      securityId: keyId(row.securityId),
      symbol: str(row.symbol, 40),
      name: str(row.name, 160) || str(row.symbol, 40),
      assetClass: str(row.assetClass, 40) || 'stock',
      currencyCode: str(row.securityCurrency || row.currencyCode, 16).toUpperCase(),
      logoUrl: str(row.logoUrl, 400),
      quantity,
      costBasis,
      avgBuy,
      currentPrice,
      marketValue,
      unrealizedGain,
      unrealizedGainPct: costBasis > 0 ? (unrealizedGain / costBasis) * 100 : 0,
    });
  }
  return out;
}

async function loadCash(pool: sql.ConnectionPool, portfolioId: string): Promise<
  Array<{ currencyCode: string; availableCash: number; totalCash: number }>
> {
  const result = await pool.request().input('portfolioId', sql.UniqueIdentifier, portfolioId).query(`
    SELECT currencyCode, availableCash, totalCash FROM dbo.PortfolioBalances WHERE portfolioId = @portfolioId
  `);
  return (result.recordset || []).map((row: Record<string, unknown>) => ({
    currencyCode: str(row.currencyCode, 16).toUpperCase(),
    availableCash: num(row.availableCash),
    totalCash: num(row.totalCash),
  }));
}

function mapFd(row: Record<string, unknown>) {
  const principal = num(row.principal);
  const rate = num(row.interestRate);
  const start = isoDate(row.startDate);
  const maturity = isoDate(row.maturityDate);
  const today = todayIso();
  const asOf = fdStatus(row) === 'closed' ? maturity || today : today;
  const accrued = accruedInterest(principal, rate, start, asOf);
  const projected = maturityValue(principal, rate, Math.max(1, Math.round(num(row.tenureMonths, 12))));
  const elapsed = start ? daysBetween(start, today) : 0;
  const totalDays = start && maturity ? Math.max(1, daysBetween(start, maturity)) : 1;
  return {
    id: keyId(row.id),
    portfolioId: keyId(row.portfolioId),
    institutionId: str(row.institutionId, 64),
    institutionName: str(row.institutionName, 160),
    certificateNo: str(row.certificateNo, 64),
    investorType: str(row.investorType, 40) || 'Individual',
    principal,
    interestRate: rate,
    tenureMonths: Math.round(num(row.tenureMonths)),
    payoutMode: str(row.payoutMode, 40) || 'cumulative',
    maturityInstruction: str(row.maturityInstruction, 80),
    startDate: start,
    maturityDate: maturity,
    status: fdStatus(row),
    kycName: str(row.kycName, 160),
    pan: str(row.pan, 20),
    mobile: str(row.mobile, 32),
    email: str(row.email, 160),
    nomineeName: str(row.nomineeName, 160),
    nomineeRelation: str(row.nomineeRelation, 80),
    bankName: str(row.bankName, 160),
    accountNumber: str(row.accountNumber, 64),
    transferRail: str(row.transferRail, 40),
    accruedInterest: Math.round(accrued * 100) / 100,
    currentValue: Math.round((principal + accrued) * 100) / 100,
    projectedMaturityValue: Math.round(projected * 100) / 100,
    progressPct: Math.min(100, Math.round((elapsed / totalDays) * 1000) / 10),
    closeAmount: row.closeAmount == null ? null : num(row.closeAmount),
  };
}

async function loadFds(pool: sql.ConnectionPool, userId: number, portfolioId?: string) {
  const req = pool.request().input('userId', sql.Int, userId);
  let where = 'userId = @userId AND deletedAt IS NULL';
  if (portfolioId && isGuid(portfolioId)) {
    req.input('portfolioId', sql.UniqueIdentifier, portfolioId);
    where += ' AND portfolioId = @portfolioId';
  }
  const result = await req.query(`SELECT * FROM dbo.FixedDeposits WHERE ${where} ORDER BY maturityDate ASC`);
  return (result.recordset || []).map((row: Record<string, unknown>) => mapFd(row));
}

async function loadTransactions(pool: sql.ConnectionPool, portfolioId: string) {
  const result = await pool.request().input('portfolioId', sql.UniqueIdentifier, portfolioId).query(`
    SELECT t.*, s.symbol, s.name
    FROM dbo.InvestmentTransactions t
    LEFT JOIN dbo.Securities s ON s.id = t.securityId
    WHERE t.portfolioId = @portfolioId
    ORDER BY t.date ASC, t.createdAt ASC
  `);
  return (result.recordset || []).map((raw: Record<string, unknown>) => {
    const row = raw;
    return {
      id: keyId(row.id),
      transactionType: str(row.transactionType, 40),
      date: isoDateTime(row.date),
      name: str(row.name, 160),
      amount: num(row.amount),
      fees: num(row.fees),
      quantity: num(row.quantity),
      price: num(row.price),
      currencyCode: str(row.currencyCode, 16).toUpperCase(),
      securityId: keyId(row.securityId),
      symbol: str(row.symbol, 40),
      securityName: str(row.name || row.securityName, 160),
    };
  });
}

async function loadTransfers(pool: sql.ConnectionPool, userId: number, portfolioId: string) {
  const result = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('portfolioId', sql.UniqueIdentifier, portfolioId)
    .query(`
      SELECT * FROM dbo.PortfolioTransfers
      WHERE userId = @userId AND (toPortfolioId = @portfolioId OR fromPortfolioId = @portfolioId)
      ORDER BY date ASC
    `);
  return result.recordset || [];
}

type SeriesPoint = { date: string; value: number; netDeposits: number; gain: number; returnPct: number };

function buildSeries(args: {
  start: string;
  end: string;
  events: Array<{ date: string; valueDelta: number; depositDelta: number }>;
}): SeriesPoint[] {
  const start = args.start || args.end;
  const end = args.end;
  const byDay = new Map<string, { valueDelta: number; depositDelta: number }>();
  for (const ev of args.events) {
    const day = isoDate(ev.date) || end;
    const cur = byDay.get(day) || { valueDelta: 0, depositDelta: 0 };
    cur.valueDelta += ev.valueDelta;
    cur.depositDelta += ev.depositDelta;
    byDay.set(day, cur);
  }
  const points: SeriesPoint[] = [];
  let value = 0;
  let deposits = 0;
  let twr = 1;
  let prevValue = 0;
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor.getTime() <= last.getTime()) {
    const day = isoDate(cursor);
    const ev = byDay.get(day);
    const cashflow = ev?.depositDelta || 0;
    if (ev) {
      value = Math.max(0, value + ev.valueDelta);
      deposits += ev.depositDelta;
    }
    if (prevValue > 0) {
      const periodReturn = (value - cashflow - prevValue) / prevValue;
      if (Number.isFinite(periodReturn)) twr *= 1 + periodReturn;
    } else if (value > 0 && deposits > 0 && points.length === 0) {
      twr = 1;
    }
    points.push({
      date: day,
      value: Math.round(value * 100) / 100,
      netDeposits: Math.round(deposits * 100) / 100,
      gain: Math.round((value - deposits) * 100) / 100,
      returnPct: Math.round((twr - 1) * 10000) / 100,
    });
    prevValue = value;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (points.length > 4000) break;
  }
  return points;
}

async function portfolioOverview(pool: sql.ConnectionPool, userId: number, portfolio: PortfolioDto) {
  const holdings = await loadHoldings(pool, portfolio.id);
  const cash = await loadCash(pool, portfolio.id);
  const fds = await loadFds(pool, userId, portfolio.id);
  const transactions = await loadTransactions(pool, portfolio.id);
  const transfers = await loadTransfers(pool, userId, portfolio.id);
  const fx = await loadFx(pool, userId);
  const display = portfolio.displayCurrencyCode || fx.baseCode;
  const cashTotal = cash.reduce((s, c) => s + convertAmount(c.totalCash, c.currencyCode, display, fx), 0);
  const holdingsValue = holdings.reduce(
    (s, h) => s + convertAmount(h.marketValue, h.currencyCode, display, fx),
    0
  );
  const holdingsCost = holdings.reduce(
    (s, h) => s + convertAmount(h.costBasis, h.currencyCode, display, fx),
    0
  );
  const fdValue = fds.filter((f: { status: string }) => f.status !== 'closed').reduce((s: number, f: { currentValue: number }) => s + f.currentValue, 0);
  const fdPrincipal = fds.filter((f: { status: string }) => f.status !== 'closed').reduce((s: number, f: { principal: number }) => s + f.principal, 0);
  const totalValue = holdingsValue + cashTotal + convertAmount(fdValue, 'INR', display, fx);
  const invested = holdingsCost + convertAmount(fdPrincipal, 'INR', display, fx);
  const events: Array<{ date: string; valueDelta: number; depositDelta: number }> = [];
  for (const txn of transactions) {
    const day = isoDate(txn.date);
    const type = txn.transactionType.toLowerCase();
    const amount = convertAmount(txn.amount, txn.currencyCode, display, fx);
    if (type === 'buy' || type === 'purchase') {
      events.push({ date: day, valueDelta: amount, depositDelta: amount });
    } else if (type === 'sell') {
      events.push({ date: day, valueDelta: -amount, depositDelta: -amount });
    } else if (type === 'deposit' || type === 'cash_in') {
      events.push({ date: day, valueDelta: amount, depositDelta: amount });
    } else if (type === 'withdraw' || type === 'cash_out') {
      events.push({ date: day, valueDelta: -amount, depositDelta: -amount });
    }
  }
  for (const raw of transfers) {
    const row = raw as Record<string, unknown>;
    const day = isoDate(row.date);
    const amount = convertAmount(num(row.amount), str(row.currencyCode, 16) || display, display, fx);
    if (keyId(row.toPortfolioId) === portfolio.id) {
      events.push({ date: day, valueDelta: amount, depositDelta: amount });
    }
    if (keyId(row.fromPortfolioId) === portfolio.id) {
      events.push({ date: day, valueDelta: -amount, depositDelta: -amount });
    }
  }
  for (const fd of fds) {
    const principal = convertAmount(fd.principal, 'INR', display, fx);
    events.push({ date: fd.startDate, valueDelta: principal, depositDelta: principal });
    if (fd.status === 'closed' && fd.closeAmount != null) {
      events.push({
        date: isoDate(fd.maturityDate) || todayIso(),
        valueDelta: -convertAmount(fd.currentValue, 'INR', display, fx),
        depositDelta: -principal,
      });
    }
  }
  if (holdings.length) {
    const lastPriceGain = holdings.reduce(
      (s, h) => s + convertAmount(h.unrealizedGain, h.currencyCode, display, fx),
      0
    );
    events.push({ date: todayIso(), valueDelta: lastPriceGain, depositDelta: 0 });
  }
  if (fds.length) {
    const fdGain = fds.filter((f: { status: string }) => f.status !== 'closed').reduce((s: number, f: { accruedInterest: number }) => s + f.accruedInterest, 0);
    events.push({ date: todayIso(), valueDelta: convertAmount(fdGain, 'INR', display, fx), depositDelta: 0 });
  }
  const start =
    events.map((e) => e.date).filter(Boolean).sort()[0] || isoDate(portfolio.createdAt) || todayIso();
  const series = buildSeries({ start, end: todayIso(), events });
  const last = series[series.length - 1];
  const watchlist = await loadWatchlist(pool, portfolio.id);
  const feesPaid = transactions.reduce(
    (s: number, t: { fees: number; currencyCode: string }) => s + convertAmount(t.fees, t.currencyCode, display, fx),
    0
  );
  return {
    portfolio,
    holdings,
    cash,
    fds,
    transactions: transactions.slice().reverse(),
    watchlist,
    stats: {
      totalValue,
      invested,
      unrealizedGain: totalValue - invested - cashTotal,
      netDeposits: last?.netDeposits ?? invested,
      cashTotal,
      holdingsCount: holdings.length,
      timeWeightedReturn: last?.returnPct ?? 0,
      feesPaid,
    },
    series,
  };
}

async function loadWatchlist(pool: sql.ConnectionPool, portfolioId: string) {
  const result = await pool.request().input('portfolioId', sql.UniqueIdentifier, portfolioId).query(`
    SELECT w.id, w.securityId, w.note, w.targetPrice, w.sortOrder, s.symbol, s.name, s.assetClass, s.currencyCode, s.logoUrl
    FROM dbo.WatchlistItems w
    INNER JOIN dbo.Securities s ON s.id = w.securityId
    WHERE w.portfolioId = @portfolioId
    ORDER BY w.sortOrder, w.createdAt
  `);
  const out = [];
  for (const raw of result.recordset || []) {
    const row = raw as Record<string, unknown>;
    const securityId = keyId(row.securityId);
    const price = await latestPrice(pool, securityId, 0);
    out.push({
      id: keyId(row.id),
      securityId,
      symbol: str(row.symbol, 40),
      name: str(row.name, 160),
      assetClass: str(row.assetClass, 40),
      currencyCode: str(row.currencyCode, 16).toUpperCase(),
      logoUrl: str(row.logoUrl, 400),
      note: str(row.note, 240),
      targetPrice: row.targetPrice == null ? null : num(row.targetPrice),
      price,
    });
  }
  return out;
}

function assetClassLabel(assetClass: string): string {
  const v = assetClass.toLowerCase();
  if (v.includes('gold')) return 'Gold';
  if (v.includes('bond')) return 'Bonds';
  if (v.includes('fund') || v.includes('mutual')) return 'Mutual Funds';
  if (v.includes('etf')) return 'ETFs';
  if (v.includes('crypto')) return 'Crypto';
  return 'Stocks';
}

async function landingSummary(pool: sql.ConnectionPool, userId: number) {
  const portfolios = await loadPortfolios(pool, userId);
  const fx = await loadFx(pool, userId);
  const overviews: Array<Awaited<ReturnType<typeof portfolioOverview>>> = [];
  for (const p of portfolios) {
    overviews.push(await portfolioOverview(pool, userId, p));
  }
  const totalValue = overviews.reduce(
    (s, o) => s + convertAmount(o.stats.totalValue, o.portfolio.displayCurrencyCode || fx.baseCode, fx.baseCode, fx),
    0
  );
  const invested = overviews.reduce(
    (s, o) => s + convertAmount(o.stats.invested, o.portfolio.displayCurrencyCode || fx.baseCode, fx.baseCode, fx),
    0
  );
  const unrealized = overviews.reduce(
    (s, o) => s + convertAmount(o.stats.unrealizedGain, o.portfolio.displayCurrencyCode || fx.baseCode, fx.baseCode, fx),
    0
  );
  const fds = overviews.flatMap((o) => o.fds).filter((f) => f.status !== 'closed');
  const fdValue = fds.reduce((s, f) => s + f.currentValue, 0);
  const fdRate =
    fds.reduce((s, f) => s + f.principal, 0) > 0
      ? fds.reduce((s, f) => s + f.interestRate * f.principal, 0) / fds.reduce((s, f) => s + f.principal, 0)
      : 0;

  const dateSet = new Set<string>();
  for (const o of overviews) for (const p of o.series) dateSet.add(p.date);
  const dates = [...dateSet].sort();
  const lastByPortfolio = overviews.map(() => ({ value: 0, invested: 0 }));
  const series = dates.map((date) => {
    overviews.forEach((o, i) => {
      const point = o.series.find((p) => p.date === date);
      if (!point) return;
      const from = o.portfolio.displayCurrencyCode || fx.baseCode;
      lastByPortfolio[i] = {
        value: convertAmount(point.value, from, fx.baseCode, fx),
        invested: convertAmount(point.netDeposits, from, fx.baseCode, fx),
      };
    });
    return {
      date,
      value: Math.round(lastByPortfolio.reduce((s, p) => s + p.value, 0) * 100) / 100,
      invested: Math.round(lastByPortfolio.reduce((s, p) => s + p.invested, 0) * 100) / 100,
    };
  });

  const buckets = new Map<string, { value: number; invested: number; count: number }>();
  const addBucket = (label: string, value: number, investedAmt: number) => {
    const cur = buckets.get(label) || { value: 0, invested: 0, count: 0 };
    cur.value += value;
    cur.invested += investedAmt;
    cur.count += 1;
    buckets.set(label, cur);
  };
  for (const fd of fds) addBucket('Fixed Deposits', fd.currentValue, fd.principal);
  for (const o of overviews) {
    for (const h of o.holdings) {
      addBucket(
        assetClassLabel(h.assetClass),
        convertAmount(h.marketValue, h.currencyCode, fx.baseCode, fx),
        convertAmount(h.costBasis, h.currencyCode, fx.baseCode, fx)
      );
    }
  }
  const allocation = ['Fixed Deposits', 'Gold', 'Stocks', 'ETFs', 'Bonds', 'Mutual Funds', 'Crypto']
    .map((label) => {
      const row = buckets.get(label) || { value: 0, invested: 0, count: 0 };
      return {
        key: label,
        label,
        value: row.value,
        invested: row.invested,
        gain: row.value - row.invested,
        count: row.count,
        sharePct: totalValue > 0 ? (row.value / totalValue) * 100 : 0,
      };
    })
    .filter((row) => row.key !== 'Crypto' || row.count > 0 || row.value > 0);

  return {
    portfolios: overviews.map((o) => ({
      ...o.portfolio,
      totalValue: o.stats.totalValue,
      invested: o.stats.invested,
      unrealizedGain: o.stats.unrealizedGain,
      holdingsCount: o.stats.holdingsCount,
      fdCount: o.fds.filter((f: { status: string }) => f.status !== 'closed').length,
    })),
    totals: {
      totalValue,
      invested,
      unrealizedGain: unrealized,
      netReturnPct: invested > 0 ? (unrealized / invested) * 100 : 0,
      fdValue,
      fdSharePct: totalValue > 0 ? (fdValue / totalValue) * 100 : 0,
      fdCount: fds.length,
      fdAvgRate: fdRate,
      positions:
        overviews.reduce((s, o) => s + o.stats.holdingsCount, 0) + fds.length,
    },
    series,
    allocation,
  };
}

function readPortfolioBody(body: unknown) {
  const o = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const name = str(o.name, 160);
  if (!name) return null;
  const display = str(o.displayCurrencyCode, 16).toUpperCase();
  return {
    name,
    portfolioType: normalizeType(o.portfolioType),
    description: str(o.description, 500) || null,
    displayCurrencyCode: !display || display === 'BASE' ? null : display,
    externalUrl: str(o.externalUrl, 400) || null,
  };
}

export function registerInvestmentRoutes(app: Express) {
  app.get('/api/portfolios', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const summary = await landingSummary(pool, user.id);
      return res.json({ ok: true, ...summary });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load portfolios.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/investment-transactions', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const result = await pool.request().input('userId', sql.Int, user.id).query(`
        SELECT t.id, t.transactionType, t.date, t.name, t.amount, t.fees, t.quantity, t.price,
               t.currencyCode, t.securityId, t.portfolioId, t.settlementCurrencyCode, t.settlementAmount,
               s.symbol, s.name AS securityName, s.assetClass,
               p.name AS portfolioName, p.portfolioType
        FROM dbo.InvestmentTransactions t
        INNER JOIN dbo.Portfolios p ON p.id = t.portfolioId
        LEFT JOIN dbo.Securities s ON s.id = t.securityId
        WHERE p.userId = @userId AND p.deletedAt IS NULL
        ORDER BY t.date DESC, t.createdAt DESC
      `);
      const transactions = (result.recordset || []).map((row: Record<string, unknown>) => ({
        id: keyId(row.id),
        portfolioId: keyId(row.portfolioId),
        portfolioName: str(row.portfolioName, 160),
        portfolioType: str(row.portfolioType, 40),
        transactionType: str(row.transactionType, 40),
        date: isoDateTime(row.date),
        note: str(row.name, 2000),
        amount: num(row.amount),
        fees: num(row.fees),
        quantity: num(row.quantity),
        price: num(row.price),
        currencyCode: str(row.currencyCode, 16).toUpperCase(),
        settlementCurrencyCode: str(row.settlementCurrencyCode, 16).toUpperCase(),
        settlementAmount: num(row.settlementAmount),
        securityId: keyId(row.securityId),
        symbol: str(row.symbol, 40),
        securityName: str(row.securityName, 160),
        assetClass: str(row.assetClass, 40),
      }));
      return res.json({ ok: true, transactions });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load investment transactions.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/portfolios', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const body = readPortfolioBody(req.body);
      if (!body) return res.status(400).json({ ok: false, message: 'Portfolio name is required.' });
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const id = randomUUID();
      const initials = body.name
        .split(/\s+/)
        .map((p) => p[0])
        .join('')
        .slice(0, 2)
        .toUpperCase();
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .input('name', sql.NVarChar(160), body.name)
        .input('portfolioType', sql.NVarChar(40), body.portfolioType)
        .input('description', sql.NVarChar(500), body.description)
        .input('displayCurrencyCode', sql.NVarChar(16), body.displayCurrencyCode)
        .input('externalUrl', sql.NVarChar(400), body.externalUrl)
        .input('logoInitials', sql.NVarChar(8), initials)
        .query(`
          INSERT INTO dbo.Portfolios (
            id, userId, name, portfolioType, description, isEnabled, createdAt, updatedAt,
            displayCurrencyCode, externalUrl, logoInitials
          ) VALUES (
            @id, @userId, @name, @portfolioType, @description, 1, SYSUTCDATETIME(), SYSUTCDATETIME(),
            @displayCurrencyCode, @externalUrl, @logoInitials
          )
        `);
      const currency = body.displayCurrencyCode || 'INR';
      await ensureBalance(pool, id, currency);
      const summary = await landingSummary(pool, user.id);
      const portfolio = await loadPortfolio(pool, user.id, id);
      return res.status(201).json({ ok: true, portfolio, ...summary });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create portfolio.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/portfolios/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, keyId(req.params.id));
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load portfolio.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/portfolios/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const id = keyId(req.params.id);
      const body = readPortfolioBody(req.body);
      if (!body) return res.status(400).json({ ok: false, message: 'Portfolio name is required.' });
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const current = await loadPortfolio(pool, user.id, id);
      if (!current) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .input('name', sql.NVarChar(160), body.name)
        .input('portfolioType', sql.NVarChar(40), body.portfolioType)
        .input('description', sql.NVarChar(500), body.description)
        .input('displayCurrencyCode', sql.NVarChar(16), body.displayCurrencyCode)
        .input('externalUrl', sql.NVarChar(400), body.externalUrl)
        .query(`
          UPDATE dbo.Portfolios SET
            name = @name,
            portfolioType = @portfolioType,
            description = @description,
            displayCurrencyCode = @displayCurrencyCode,
            externalUrl = @externalUrl,
            updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId AND deletedAt IS NULL
        `);
      const overview = await portfolioOverview(pool, user.id, (await loadPortfolio(pool, user.id, id))!);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update portfolio.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/portfolios/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const id = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const current = await loadPortfolio(pool, user.id, id);
      if (!current) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .query(`
          UPDATE dbo.Portfolios SET deletedAt = SYSUTCDATETIME(), updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId;
          UPDATE dbo.FixedDeposits SET deletedAt = SYSUTCDATETIME(), updatedAt = SYSUTCDATETIME()
          WHERE portfolioId = @id AND userId = @userId;
          DELETE FROM dbo.Holdings WHERE portfolioId = @id;
          DELETE FROM dbo.InvestmentTransactions WHERE portfolioId = @id;
          DELETE FROM dbo.PortfolioBalances WHERE portfolioId = @id;
        `);
      const summary = await landingSummary(pool, user.id);
      return res.json({ ok: true, ...summary });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete portfolio.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/securities/search', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const q = str(req.query.q, 40).toUpperCase();
      const assetClass = str(req.query.assetClass, 20).toLowerCase();
      const classFilter =
        assetClass === 'stocks' || assetClass === 'stock'
          ? 'stock'
          : assetClass === 'etf' || assetClass === 'etfs'
            ? 'etf'
            : assetClass === 'crypto'
              ? 'crypto'
              : '';
      const top = 500;
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const db = await pool
        .request()
        .input('q', sql.NVarChar(42), `%${q}%`)
        .input('assetClass', sql.NVarChar(20), classFilter)
        .input('top', sql.Int, top)
        .query(`
          SELECT TOP (@top) id, symbol, name, assetClass, currencyCode, exchangeAcronym
          FROM dbo.Securities
          WHERE ISNULL(isBrokerageCash, 0) = 0
            AND (@q = N'%%' OR UPPER(symbol) LIKE @q OR UPPER(ISNULL(name, N'')) LIKE @q)
            AND (
              @assetClass = N''
              OR (@assetClass = N'etf' AND LOWER(ISNULL(assetClass, N'')) LIKE N'%etf%')
              OR (@assetClass = N'stock' AND LOWER(ISNULL(assetClass, N'')) = N'stock')
              OR (@assetClass = N'crypto' AND LOWER(ISNULL(assetClass, N'')) = N'crypto')
            )
          ORDER BY symbol ASC
        `);
      const fromDb = (db.recordset || []).map((raw: Record<string, unknown>) => {
        const row = raw;
        return {
          securityId: keyId(row.id),
          symbol: str(row.symbol, 40),
          name: str(row.name, 160),
          assetClass: str(row.assetClass, 40),
          currencyCode: str(row.currencyCode, 16).toUpperCase(),
          exchange: str(row.exchangeAcronym, 40),
          price: CATALOG.find((c) => c.symbol === str(row.symbol, 40).toUpperCase())?.price ?? 0,
        };
      });
      const seen = new Set(fromDb.map((s: { symbol: string }) => s.symbol.toUpperCase()));
      const catalog = CATALOG.filter((c) => {
        if (seen.has(c.symbol)) return false;
        const itemClass = c.assetClass.toLowerCase();
        if (classFilter === 'etf' && !itemClass.includes('etf')) return false;
        if (classFilter === 'stock' && itemClass !== 'stock') return false;
        if (classFilter === 'crypto' && itemClass !== 'crypto') return false;
        return !q || c.symbol.includes(q) || c.name.toUpperCase().includes(q);
      }).map((c) => ({
        securityId: '',
        symbol: c.symbol,
        name: c.name,
        assetClass: c.assetClass,
        currencyCode: c.currencyCode,
        exchange: c.exchange,
        price: c.price,
      }));
      const securities = [...fromDb, ...catalog].sort((a, b) => a.symbol.localeCompare(b.symbol));
      return res.json({ ok: true, securities });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to search securities.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/portfolios/:id/holdings', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const portfolioId = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, portfolioId);
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const symbol = str(body.symbol, 40);
      const quantity = num(body.quantity);
      const avgBuy = num(body.avgBuy ?? body.price);
      const currentPrice = num(body.currentPrice, avgBuy);
      if (!symbol || quantity <= 0) {
        return res.status(400).json({ ok: false, message: 'Symbol and quantity are required.' });
      }
      const catalog = CATALOG.find((c) => c.symbol === symbol.toUpperCase());
      const security = await findOrCreateSecurity(pool, {
        symbol,
        name: str(body.name, 160) || catalog?.name || symbol,
        assetClass: str(body.assetClass, 40) || catalog?.assetClass || 'stock',
        currencyCode: str(body.currencyCode, 16) || catalog?.currencyCode || portfolio.displayCurrencyCode || 'INR',
        exchange: str(body.exchange, 40) || catalog?.exchange,
        price: currentPrice || catalog?.price || avgBuy,
      });
      const costBasis = quantity * avgBuy;
      await pool
        .request()
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .input('securityId', sql.UniqueIdentifier, security.id)
        .input('quantity', sql.Decimal(18, 8), quantity)
        .input('costBasis', sql.Decimal(18, 4), costBasis)
        .input('currencyCode', sql.NVarChar(16), security.currencyCode)
        .query(`
          MERGE dbo.Holdings AS t
          USING (SELECT @portfolioId AS portfolioId, @securityId AS securityId) AS s
          ON t.portfolioId = s.portfolioId AND t.securityId = s.securityId
          WHEN MATCHED THEN UPDATE SET
            quantity = @quantity, costBasis = @costBasis, refCostBasis = @costBasis,
            currencyCode = @currencyCode, excluded = 0, updatedAt = SYSUTCDATETIME()
          WHEN NOT MATCHED THEN INSERT (
            quantity, costBasis, refCostBasis, currencyCode, excluded, createdAt, updatedAt, portfolioId, securityId
          ) VALUES (@quantity, @costBasis, @costBasis, @currencyCode, 0, SYSUTCDATETIME(), SYSUTCDATETIME(), @portfolioId, @securityId);
        `);
      const txnId = randomUUID();
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, txnId)
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .input('securityId', sql.UniqueIdentifier, security.id)
        .input('name', sql.NVarChar(160), security.name)
        .input('amount', sql.Decimal(18, 4), costBasis)
        .input('quantity', sql.Decimal(18, 8), quantity)
        .input('price', sql.Decimal(18, 6), avgBuy)
        .input('currencyCode', sql.NVarChar(16), security.currencyCode)
        .query(`
          INSERT INTO dbo.InvestmentTransactions (
            transactionType, date, name, amount, refAmount, fees, refFees, quantity, price, refPrice,
            currencyCode, category, transferNature, createdAt, updatedAt, id, portfolioId, securityId,
            settlementCurrencyCode, settlementAmount, settlementFees, settlementRate
          ) VALUES (
            N'buy', SYSUTCDATETIME(), @name, @amount, @amount, 0, 0, @quantity, @price, @price,
            @currencyCode, N'investment', N'none', SYSUTCDATETIME(), SYSUTCDATETIME(), @id, @portfolioId, @securityId,
            @currencyCode, @amount, 0, 1
          )
        `);
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.status(201).json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save holding.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/portfolios/:id/holdings/:securityId', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const portfolioId = keyId(req.params.id);
      const securityId = keyId(req.params.securityId);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, portfolioId);
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const quantity = num(body.quantity);
      const costBasis = num(body.costBasis, quantity * num(body.avgBuy));
      const currentPrice = num(body.currentPrice);
      if (quantity <= 0) return res.status(400).json({ ok: false, message: 'Quantity is required.' });
      await pool
        .request()
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .input('securityId', sql.UniqueIdentifier, securityId)
        .input('quantity', sql.Decimal(18, 8), quantity)
        .input('costBasis', sql.Decimal(18, 4), costBasis)
        .query(`
          UPDATE dbo.Holdings SET quantity = @quantity, costBasis = @costBasis, refCostBasis = @costBasis, updatedAt = SYSUTCDATETIME()
          WHERE portfolioId = @portfolioId AND securityId = @securityId
        `);
      if (currentPrice > 0) await upsertPrice(pool, securityId, currentPrice);
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update holding.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/portfolios/:id/holdings/:securityId', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const portfolioId = keyId(req.params.id);
      const securityId = keyId(req.params.securityId);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, portfolioId);
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      await pool
        .request()
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .input('securityId', sql.UniqueIdentifier, securityId)
        .query(`DELETE FROM dbo.Holdings WHERE portfolioId = @portfolioId AND securityId = @securityId`);
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete holding.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/portfolios/:id/transactions', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const portfolioId = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, portfolioId);
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const type = str(body.transactionType, 40).toLowerCase() || 'buy';
      const symbol = str(body.symbol, 40);
      const quantity = num(body.quantity);
      const price = num(body.price);
      const fees = num(body.fees);
      const amount = num(body.amount, quantity * price);
      const settlementCurrencyCode = str(body.settlementCurrencyCode, 16).toUpperCase();
      const settlementAmount = num(body.settlementAmount, amount);
      const settlementFees = num(body.settlementFees, fees);
      const settlementRate = num(body.settlementRate, 1) || 1;
      if (!symbol && type !== 'deposit' && type !== 'withdraw') {
        return res.status(400).json({ ok: false, message: 'Symbol is required.' });
      }
      const catalog = CATALOG.find((c) => c.symbol === symbol.toUpperCase());
      const security = symbol
        ? await findOrCreateSecurity(pool, {
            symbol,
            name: str(body.name, 160) || catalog?.name || symbol,
            assetClass: str(body.assetClass, 40) || catalog?.assetClass || 'stock',
            currencyCode: str(body.currencyCode, 16) || catalog?.currencyCode || 'INR',
            price: price || catalog?.price,
          })
        : await findOrCreateSecurity(pool, {
            symbol: `CASH-${portfolio.displayCurrencyCode || 'INR'}`,
            name: 'Cash',
            assetClass: 'cash',
            currencyCode: portfolio.displayCurrencyCode || 'INR',
          });
      if (type === 'buy' || type === 'sell') {
        const existing = await pool
          .request()
          .input('portfolioId', sql.UniqueIdentifier, portfolioId)
          .input('securityId', sql.UniqueIdentifier, security.id)
          .query(`SELECT quantity, costBasis FROM dbo.Holdings WHERE portfolioId = @portfolioId AND securityId = @securityId`);
        const prevQty = num(existing.recordset?.[0]?.quantity);
        const prevCost = num(existing.recordset?.[0]?.costBasis);
        let nextQty = prevQty;
        let nextCost = prevCost;
        if (type === 'buy') {
          nextQty = prevQty + quantity;
          nextCost = prevCost + amount + fees;
        } else {
          nextQty = Math.max(0, prevQty - quantity);
          nextCost = prevQty > 0 ? prevCost * (nextQty / prevQty) : 0;
        }
        if (nextQty <= 0) {
          await pool
            .request()
            .input('portfolioId', sql.UniqueIdentifier, portfolioId)
            .input('securityId', sql.UniqueIdentifier, security.id)
            .query(`DELETE FROM dbo.Holdings WHERE portfolioId = @portfolioId AND securityId = @securityId`);
        } else {
          await pool
            .request()
            .input('portfolioId', sql.UniqueIdentifier, portfolioId)
            .input('securityId', sql.UniqueIdentifier, security.id)
            .input('quantity', sql.Decimal(18, 8), nextQty)
            .input('costBasis', sql.Decimal(18, 4), nextCost)
            .input('currencyCode', sql.NVarChar(16), security.currencyCode)
            .query(`
              MERGE dbo.Holdings AS t
              USING (SELECT @portfolioId AS portfolioId, @securityId AS securityId) AS s
              ON t.portfolioId = s.portfolioId AND t.securityId = s.securityId
              WHEN MATCHED THEN UPDATE SET quantity = @quantity, costBasis = @costBasis, refCostBasis = @costBasis, updatedAt = SYSUTCDATETIME()
              WHEN NOT MATCHED THEN INSERT (
                quantity, costBasis, refCostBasis, currencyCode, excluded, createdAt, updatedAt, portfolioId, securityId
              ) VALUES (@quantity, @costBasis, @costBasis, @currencyCode, 0, SYSUTCDATETIME(), SYSUTCDATETIME(), @portfolioId, @securityId);
            `);
        }
      }
      if (type === 'deposit' || type === 'withdraw') {
        const currency = security.currencyCode;
        await ensureBalance(pool, portfolioId, currency);
        const delta = type === 'deposit' ? amount : -amount;
        await pool
          .request()
          .input('portfolioId', sql.UniqueIdentifier, portfolioId)
          .input('currencyCode', sql.NVarChar(16), currency)
          .input('delta', sql.Decimal(18, 4), delta)
          .query(`
            UPDATE dbo.PortfolioBalances
            SET availableCash = availableCash + @delta,
                totalCash = totalCash + @delta,
                refAvailableCash = refAvailableCash + @delta,
                refTotalCash = refTotalCash + @delta,
                updatedAt = SYSUTCDATETIME()
            WHERE portfolioId = @portfolioId AND currencyCode = @currencyCode
          `);
      }
      const txnId = randomUUID();
      const when = isoDateTime(body.date);
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, txnId)
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .input('securityId', sql.UniqueIdentifier, security.id)
        .input('type', sql.NVarChar(40), type)
        .input('date', sql.DateTime2, when)
        .input('name', sql.NVarChar(2000), str(body.note, 2000) || security.name)
        .input('amount', sql.Decimal(18, 4), amount)
        .input('fees', sql.Decimal(18, 4), fees)
        .input('quantity', sql.Decimal(18, 8), quantity)
        .input('price', sql.Decimal(18, 6), price)
        .input('currencyCode', sql.NVarChar(16), security.currencyCode)
        .input('settlementCurrencyCode', sql.NVarChar(16), settlementCurrencyCode || security.currencyCode)
        .input('settlementAmount', sql.Decimal(18, 4), settlementAmount)
        .input('settlementFees', sql.Decimal(18, 4), settlementFees)
        .input('settlementRate', sql.Decimal(18, 8), settlementRate)
        .query(`
          INSERT INTO dbo.InvestmentTransactions (
            transactionType, date, name, amount, refAmount, fees, refFees, quantity, price, refPrice,
            currencyCode, category, transferNature, createdAt, updatedAt, id, portfolioId, securityId,
            settlementCurrencyCode, settlementAmount, settlementFees, settlementRate
          ) VALUES (
            @type, @date, @name, @amount, @amount, @fees, @fees, @quantity, @price, @price,
            @currencyCode, N'investment', N'none', SYSUTCDATETIME(), SYSUTCDATETIME(), @id, @portfolioId, @securityId,
            @settlementCurrencyCode, @settlementAmount, @settlementFees, @settlementRate
          )
        `);
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.status(201).json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save transaction.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/fd-banks', requireAuth, async (_req, res) => {
    noStore(res);
    try {
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const banks = await pool.request().query(`
        SELECT bank_id, bank_name, headline_rate, logo_url FROM dbo.fd_banks WHERE is_active = 1 ORDER BY sort_order, bank_name
      `);
      const tenures = await pool.request().query(`
        SELECT tenure_id, bank_id, tenure_label, months, regular_rate, senior_rate
        FROM dbo.fd_bank_tenures ORDER BY bank_id, months
      `);
      return res.json({
        ok: true,
        banks: (banks.recordset || []).map((row: { bank_id: string; bank_name: string; headline_rate: string; logo_url?: string }) => {
          const file = String(row.logo_url || '').split('/').pop() || '';
          const logo =
            /^fd\.logo\.[A-Za-z0-9._-]+$/.test(file)
              ? `/fd-logos/${file}`
              : row.bank_id === 'hdfc'
                ? '/fd-logos/hdfc.png'
                : '';
          return {
            bank_id: row.bank_id,
            bank_name: row.bank_name,
            headline_rate: row.headline_rate,
            logo_url: logo,
          };
        }),
        tenures: tenures.recordset || [],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load FD banks.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/portfolios/:id/fds', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, keyId(req.params.id));
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const fds = await loadFds(pool, user.id, portfolio.id);
      return res.json({ ok: true, portfolio, fds });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load deposits.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/portfolios/:id/fds', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const portfolioId = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, portfolioId);
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const principal = money(body.principal);
      const rate = num(body.interestRate);
      const months = Math.max(1, Math.round(num(body.tenureMonths, 12)));
      if (principal <= 0 || rate <= 0) {
        return res.status(400).json({ ok: false, message: 'Principal and rate are required.' });
      }
      const start = isoDate(body.startDate) || todayIso();
      const id = randomUUID();
      const cert = `CY-${new Date().getFullYear()}-${String(Math.floor(Math.random() * 90000) + 10000)}`;
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .input('institutionId', sql.NVarChar(64), str(body.institutionId, 64) || 'hdfc')
        .input('institutionName', sql.NVarChar(160), str(body.institutionName, 160) || 'HDFC Bank')
        .input('certificateNo', sql.NVarChar(64), cert)
        .input('investorType', sql.NVarChar(40), str(body.investorType, 40) || 'Individual')
        .input('principal', sql.Decimal(18, 2), principal)
        .input('interestRate', sql.Decimal(9, 4), rate)
        .input('tenureMonths', sql.Int, months)
        .input('payoutMode', sql.NVarChar(40), str(body.payoutMode, 40) || 'cumulative')
        .input('maturityInstruction', sql.NVarChar(80), str(body.maturityInstruction, 80) || 'Credit to Linked Bank Account')
        .input('startDate', sql.Date, start)
        .input('maturityDate', sql.Date, addMonths(start, months))
        .input('kycName', sql.NVarChar(160), str(body.kycName, 160) || null)
        .input('pan', sql.NVarChar(20), str(body.pan, 20) || null)
        .input('mobile', sql.NVarChar(32), str(body.mobile, 32) || null)
        .input('email', sql.NVarChar(160), str(body.email, 160) || null)
        .input('nomineeName', sql.NVarChar(160), str(body.nomineeName, 160) || null)
        .input('nomineeRelation', sql.NVarChar(80), str(body.nomineeRelation, 80) || null)
        .input('bankName', sql.NVarChar(160), str(body.bankName, 160) || null)
        .input('accountNumber', sql.NVarChar(64), str(body.accountNumber, 64) || null)
        .input('transferRail', sql.NVarChar(40), str(body.transferRail, 40) || null)
        .query(`
          INSERT INTO dbo.FixedDeposits (
            id, userId, portfolioId, institutionId, institutionName, certificateNo, investorType,
            principal, interestRate, tenureMonths, payoutMode, maturityInstruction, startDate, maturityDate,
            status, kycName, pan, mobile, email, nomineeName, nomineeRelation, bankName, accountNumber, transferRail
          ) VALUES (
            @id, @userId, @portfolioId, @institutionId, @institutionName, @certificateNo, @investorType,
            @principal, @interestRate, @tenureMonths, @payoutMode, @maturityInstruction, @startDate, @maturityDate,
            N'active', @kycName, @pan, @mobile, @email, @nomineeName, @nomineeRelation, @bankName, @accountNumber, @transferRail
          )
        `);
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.status(201).json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to book deposit.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/fds/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const id = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const existing = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .query(`SELECT * FROM dbo.FixedDeposits WHERE id = @id AND userId = @userId AND deletedAt IS NULL`);
      const row = existing.recordset?.[0] as Record<string, unknown> | undefined;
      if (!row) return res.status(404).json({ ok: false, message: 'Deposit not found.' });
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .input('nomineeName', sql.NVarChar(160), str(body.nomineeName ?? row.nomineeName, 160) || null)
        .input('nomineeRelation', sql.NVarChar(80), str(body.nomineeRelation ?? row.nomineeRelation, 80) || null)
        .input('maturityInstruction', sql.NVarChar(80), str(body.maturityInstruction ?? row.maturityInstruction, 80))
        .query(`
          UPDATE dbo.FixedDeposits SET
            nomineeName = @nomineeName,
            nomineeRelation = @nomineeRelation,
            maturityInstruction = @maturityInstruction,
            updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId
        `);
      const portfolio = await loadPortfolio(pool, user.id, keyId(row.portfolioId));
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update deposit.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/fds/:id/close', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const id = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const existing = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .query(`SELECT * FROM dbo.FixedDeposits WHERE id = @id AND userId = @userId AND deletedAt IS NULL`);
      const row = existing.recordset?.[0] as Record<string, unknown> | undefined;
      if (!row) return res.status(404).json({ ok: false, message: 'Deposit not found.' });
      const mapped = mapFd(row);
      const penaltyRate = Math.max(0, mapped.interestRate - 1);
      const closeAmount =
        mapped.principal + accruedInterest(mapped.principal, penaltyRate, mapped.startDate, todayIso());
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .input('closeAmount', sql.Decimal(18, 2), Math.round(closeAmount * 100) / 100)
        .query(`
          UPDATE dbo.FixedDeposits
          SET status = N'closed', closedAt = SYSUTCDATETIME(), closeAmount = @closeAmount, updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId
        `);
      const portfolio = await loadPortfolio(pool, user.id, keyId(row.portfolioId));
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to close deposit.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/fds/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const id = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const existing = await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .query(`SELECT * FROM dbo.FixedDeposits WHERE id = @id AND userId = @userId AND deletedAt IS NULL`);
      const row = existing.recordset?.[0] as Record<string, unknown> | undefined;
      if (!row) return res.status(404).json({ ok: false, message: 'Deposit not found.' });
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .query(`
          UPDATE dbo.FixedDeposits SET deletedAt = SYSUTCDATETIME(), updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId
        `);
      const portfolio = await loadPortfolio(pool, user.id, keyId(row.portfolioId));
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete deposit.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/portfolios/:id/watchlist', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const portfolioId = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, portfolioId);
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const symbol = str(body.symbol, 40);
      if (!symbol) return res.status(400).json({ ok: false, message: 'Symbol is required.' });
      const catalog = CATALOG.find((c) => c.symbol === symbol.toUpperCase());
      const security = await findOrCreateSecurity(pool, {
        symbol,
        name: str(body.name, 160) || catalog?.name || symbol,
        assetClass: str(body.assetClass, 40) || catalog?.assetClass || 'stock',
        currencyCode: str(body.currencyCode, 16) || catalog?.currencyCode || 'INR',
        price: catalog?.price,
      });
      const existing = await pool
        .request()
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .input('securityId', sql.UniqueIdentifier, security.id)
        .query(`SELECT TOP 1 id FROM dbo.WatchlistItems WHERE portfolioId = @portfolioId AND securityId = @securityId`);
      if (!existing.recordset?.[0]) {
        await pool
          .request()
          .input('id', sql.UniqueIdentifier, randomUUID())
          .input('portfolioId', sql.UniqueIdentifier, portfolioId)
          .input('securityId', sql.UniqueIdentifier, security.id)
          .query(`
            INSERT INTO dbo.WatchlistItems (id, portfolioId, securityId, sortOrder, createdAt, updatedAt)
            VALUES (@id, @portfolioId, @securityId, 0, SYSUTCDATETIME(), SYSUTCDATETIME())
          `);
      }
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.status(201).json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update watchlist.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/portfolios/:id/watchlist/:itemId', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const portfolioId = keyId(req.params.id);
      const itemId = keyId(req.params.itemId);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, portfolioId);
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, itemId)
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .query(`DELETE FROM dbo.WatchlistItems WHERE id = @id AND portfolioId = @portfolioId`);
      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to remove watchlist item.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/portfolios/:id/cash', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const portfolioId = keyId(req.params.id);
      const pool = await getPool();
      await ensureInvestmentSchema(pool);
      const portfolio = await loadPortfolio(pool, user.id, portfolioId);
      if (!portfolio) return res.status(404).json({ ok: false, message: 'Portfolio not found.' });
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const action = str(body.action, 24).toLowerCase();
      const amount = num(body.amount);
      const currency = str(body.currencyCode, 16).toUpperCase() || portfolio.displayCurrencyCode || 'INR';
      if (amount <= 0) return res.status(400).json({ ok: false, message: 'Amount is required.' });
      const fx = await loadFx(pool, user.id);

      const bump = async (pid: string, code: string, delta: number) => {
        await ensureBalance(pool, pid, code);
        await pool
          .request()
          .input('portfolioId', sql.UniqueIdentifier, pid)
          .input('currencyCode', sql.NVarChar(16), code)
          .input('delta', sql.Decimal(18, 4), delta)
          .query(`
            UPDATE dbo.PortfolioBalances
            SET availableCash = availableCash + @delta,
                totalCash = totalCash + @delta,
                refAvailableCash = refAvailableCash + @delta,
                refTotalCash = refTotalCash + @delta,
                updatedAt = SYSUTCDATETIME()
            WHERE portfolioId = @portfolioId AND currencyCode = @currencyCode
          `);
      };

      if (action === 'deposit' || action === 'withdraw') {
        await bump(portfolioId, currency, action === 'deposit' ? amount : -amount);
      } else if (action === 'exchange') {
        const toCurrency = str(body.toCurrencyCode, 16).toUpperCase();
        if (!toCurrency || toCurrency === currency) {
          return res.status(400).json({ ok: false, message: 'Choose a different target currency.' });
        }
        const converted = convertAmount(amount, currency, toCurrency, fx);
        await bump(portfolioId, currency, -amount);
        await bump(portfolioId, toCurrency, converted);
      } else if (action === 'transfer') {
        const toPortfolioId = keyId(body.toPortfolioId);
        const target = await loadPortfolio(pool, user.id, toPortfolioId);
        if (!target) return res.status(400).json({ ok: false, message: 'Destination portfolio is required.' });
        await bump(portfolioId, currency, -amount);
        await bump(toPortfolioId, currency, amount);
        await pool
          .request()
          .input('id', sql.UniqueIdentifier, randomUUID())
          .input('userId', sql.Int, user.id)
          .input('amount', sql.Decimal(18, 4), amount)
          .input('currencyCode', sql.NVarChar(16), currency)
          .input('fromPortfolioId', sql.UniqueIdentifier, portfolioId)
          .input('toPortfolioId', sql.UniqueIdentifier, toPortfolioId)
          .query(`
            INSERT INTO dbo.PortfolioTransfers (
              userId, amount, refAmount, date, createdAt, updatedAt, currencyCode, id,
              fromPortfolioId, toPortfolioId, isAdjustment, affectsCash
            ) VALUES (
              @userId, @amount, @amount, CAST(SYSUTCDATETIME() AS DATE), SYSUTCDATETIME(), SYSUTCDATETIME(),
              @currencyCode, @id, @fromPortfolioId, @toPortfolioId, 0, 1
            )
          `);
      } else {
        return res.status(400).json({ ok: false, message: 'Unknown cash action.' });
      }

      const cashSecurity = await findOrCreateSecurity(pool, {
        symbol: `CASH-${currency}`,
        name: 'Cash',
        assetClass: 'cash',
        currencyCode: currency,
      });
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, randomUUID())
        .input('portfolioId', sql.UniqueIdentifier, portfolioId)
        .input('securityId', sql.UniqueIdentifier, cashSecurity.id)
        .input('type', sql.NVarChar(40), action)
        .input('amount', sql.Decimal(18, 4), amount)
        .input('currencyCode', sql.NVarChar(16), currency)
        .input('name', sql.NVarChar(160), str(body.note, 160) || action)
        .query(`
          INSERT INTO dbo.InvestmentTransactions (
            transactionType, date, name, amount, refAmount, fees, refFees, quantity, price, refPrice,
            currencyCode, category, transferNature, createdAt, updatedAt, id, portfolioId, securityId,
            settlementCurrencyCode, settlementAmount, settlementFees, settlementRate
          ) VALUES (
            @type, SYSUTCDATETIME(), @name, @amount, @amount, 0, 0, 0, 0, 0,
            @currencyCode, N'cash', N'none', SYSUTCDATETIME(), SYSUTCDATETIME(), @id, @portfolioId, @securityId,
            @currencyCode, @amount, 0, 1
          )
        `);

      const overview = await portfolioOverview(pool, user.id, portfolio);
      return res.status(201).json({ ok: true, ...overview });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save cash movement.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
