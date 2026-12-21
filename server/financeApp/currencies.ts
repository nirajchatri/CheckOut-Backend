import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

type CurrencyRow = {
  code: string;
  name: string;
  flag: string;
  symbol: string;
  decimals: number;
  isCustom: boolean;
  liveRate: boolean;
  rateToBase: number | null;
  sortOrder: number;
};

type CurrenciesState = {
  baseCode: string;
  currencies: CurrencyRow[];
};

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

export async function ensureCurrencyTables(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.AppUserCurrencies', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.AppUserCurrencies (
        user_id INT NOT NULL CONSTRAINT PK_AppUserCurrencies PRIMARY KEY,
        base_code NVARCHAR(16) NOT NULL CONSTRAINT DF_AppUserCurrencies_base DEFAULT N'INR',
        currencies_json NVARCHAR(MAX) NOT NULL CONSTRAINT DF_AppUserCurrencies_json DEFAULT N'[]',
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_AppUserCurrencies_updated DEFAULT SYSDATETIME()
      );
    END
  `);
}

function sanitizeCurrency(raw: unknown, index: number): CurrencyRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const code = String(c.code || '').trim().toUpperCase().slice(0, 16);
  const name = String(c.name || '').trim().slice(0, 120);
  if (!code || !name) return null;
  return {
    code,
    name,
    flag: String(c.flag || '').slice(0, 16),
    symbol: String(c.symbol || code).slice(0, 16),
    decimals: Number.isFinite(Number(c.decimals)) ? Number(c.decimals) : 2,
    isCustom: Boolean(c.isCustom),
    liveRate: Boolean(c.liveRate),
    rateToBase:
      c.rateToBase == null || c.rateToBase === ''
        ? null
        : Number.isFinite(Number(c.rateToBase))
          ? Number(c.rateToBase)
          : null,
    sortOrder: Number.isFinite(Number(c.sortOrder)) ? Number(c.sortOrder) : index,
  };
}

async function loadCurrenciesForUser(
  pool: sql.ConnectionPool,
  userId: number
): Promise<CurrenciesState> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT base_code, currencies_json FROM dbo.AppUserCurrencies WHERE user_id = @userId
  `);
  const row = result.recordset?.[0];
  if (!row) return { baseCode: 'INR', currencies: [] };
  let currencies: CurrencyRow[] = [];
  try {
    const parsed = JSON.parse(String(row.currencies_json || '[]'));
    if (Array.isArray(parsed)) {
      currencies = parsed
        .map((c: unknown, i: number) => sanitizeCurrency(c, i))
        .filter((c: CurrencyRow | null): c is CurrencyRow => !!c);
    }
  } catch {
    currencies = [];
  }
  return {
    baseCode: String(row.base_code || 'INR').toUpperCase(),
    currencies,
  };
}

async function saveCurrenciesForUser(
  pool: sql.ConnectionPool,
  userId: number,
  state: CurrenciesState
): Promise<void> {
  await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('base', sql.NVarChar(16), state.baseCode)
    .input('json', sql.NVarChar(sql.MAX), JSON.stringify(state.currencies)).query(`
      MERGE dbo.AppUserCurrencies AS target
      USING (SELECT @userId AS user_id) AS source
        ON target.user_id = source.user_id
      WHEN MATCHED THEN UPDATE SET
        base_code = @base,
        currencies_json = @json,
        updated_at = SYSDATETIME()
      WHEN NOT MATCHED THEN INSERT (user_id, base_code, currencies_json, updated_at)
        VALUES (@userId, @base, @json, SYSDATETIME());
    `);
}

export function registerCurrencyRoutes(app: Express) {
  app.get('/api/currencies', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureCurrencyTables(pool);
      const state = await loadCurrenciesForUser(pool, user.id);
      return res.json({ ok: true, ...state });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load currencies.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/currencies', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const baseCode = String(body.baseCode || 'INR').trim().toUpperCase().slice(0, 16) || 'INR';
      const incoming = Array.isArray(body.currencies) ? body.currencies : [];
      const currencies = incoming
        .map((c: unknown, i: number) => sanitizeCurrency(c, i))
        .filter((c: CurrencyRow | null): c is CurrencyRow => !!c)
        .slice(0, 200);

      const pool = await getPool();
      await ensureCurrencyTables(pool);
      await saveCurrenciesForUser(pool, user.id, { baseCode, currencies });
      const saved = await loadCurrenciesForUser(pool, user.id);
      return res.json({ ok: true, ...saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save currencies.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
