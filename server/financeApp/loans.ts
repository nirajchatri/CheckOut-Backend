import { createHash } from 'crypto';
import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const KINDS = new Set(['mortgage', 'vehicle', 'student', 'personal', 'business', 'working_capital']);

function asObj(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  return raw as Record<string, unknown>;
}

function str(v: unknown, max = 200): string {
  return String(v ?? '').trim().slice(0, max);
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function money(v: unknown, fallback = 0): number {
  return Math.round(num(v, fallback) * 100) / 100;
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
  return s || new Date().toISOString();
}

function toGuid(id: string, salt: string): string {
  const raw = String(id || '').trim();
  if (GUID_RE.test(raw)) return raw.toLowerCase();
  const h = createHash('sha1').update(`${salt}:${raw}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

type SanitizedLoan = {
  id: string;
  name: string;
  kind: string;
  lender: string;
  accountNumber: string;
  currency: 'INR';
  originalPrincipal: number;
  assetCost: number | null;
  outstandingBalance: number;
  aprPct: number;
  termMonths: number;
  startDate: string;
  plannedMonthlyPayment: number;
  minimumMonthlyPayment: number | null;
  paymentDayOfMonth: number;
  spendingMode: 'whole' | 'interest_only';
  documents: unknown[];
  payments: unknown[];
  createdAt: string;
  updatedAt: string;
  autoPay?: boolean;
  sourceLiabilityId?: string;
  seedPaidMonth?: string;
  cardColor?: string;
  accountId?: string;
};

function sanitizeLoan(raw: unknown): SanitizedLoan | null {
  const o = asObj(raw);
  if (!o) return null;
  const id = str(o.id, 64);
  const name = str(o.name, 160);
  if (!id || !name) return null;
  const kind = KINDS.has(String(o.kind)) ? String(o.kind) : 'personal';
  const startDate = isoDate(o.startDate) || isoDate(new Date());
  const payments = Array.isArray(o.payments) ? o.payments.slice(0, 500) : [];
  const documents = Array.isArray(o.documents) ? o.documents.slice(0, 40) : [];
  return {
    id,
    name,
    kind,
    lender: str(o.lender, 160),
    accountNumber: str(o.accountNumber, 64),
    currency: 'INR',
    originalPrincipal: money(o.originalPrincipal),
    assetCost:
      o.assetCost == null || o.assetCost === ''
        ? null
        : money(o.assetCost) > 0
          ? money(o.assetCost)
          : null,
    outstandingBalance: money(o.outstandingBalance),
    aprPct: money(o.aprPct),
    termMonths: Math.max(0, Math.round(num(o.termMonths))),
    startDate,
    plannedMonthlyPayment: money(o.plannedMonthlyPayment),
    minimumMonthlyPayment:
      o.minimumMonthlyPayment == null || o.minimumMonthlyPayment === ''
        ? null
        : money(o.minimumMonthlyPayment),
    paymentDayOfMonth: Math.min(31, Math.max(1, Math.round(num(o.paymentDayOfMonth, 1)))),
    spendingMode: o.spendingMode === 'interest_only' ? 'interest_only' : 'whole',
    documents,
    payments,
    createdAt: isoDateTime(o.createdAt),
    updatedAt: isoDateTime(o.updatedAt),
    autoPay: Boolean(o.autoPay),
    sourceLiabilityId: str(o.sourceLiabilityId, 64) || undefined,
    seedPaidMonth: str(o.seedPaidMonth, 7) || undefined,
    cardColor: str(o.cardColor, 16) || undefined,
    accountId: str(o.accountId, 64) || undefined,
  };
}

async function ensureLoanSchema(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF COL_LENGTH(N'dbo.LoanDetails', N'assetCost') IS NULL
      ALTER TABLE dbo.LoanDetails ADD assetCost DECIMAL(18, 2) NULL;
  `);
}

function extrasFromLoan(loan: SanitizedLoan) {
  return {
    frontendId: loan.id,
    name: loan.name,
    assetCost: loan.assetCost,
    outstandingBalance: loan.outstandingBalance,
    spendingMode: loan.spendingMode,
    documents: loan.documents,
    payments: loan.payments,
    autoPay: Boolean(loan.autoPay),
    sourceLiabilityId: loan.sourceLiabilityId || null,
    seedPaidMonth: loan.seedPaidMonth || null,
    cardColor: loan.cardColor || null,
    createdAt: loan.createdAt,
    updatedAt: loan.updatedAt,
    accountId: loan.accountId || null,
  };
}

function mapRow(row: Record<string, unknown>, userId: number): SanitizedLoan | null {
  let extras: Record<string, unknown> = {};
  try {
    extras = row.events ? JSON.parse(String(row.events)) : {};
  } catch {
    extras = {};
  }
  return sanitizeLoan({
    id: extras.frontendId || row.id,
    name: extras.name || row.lenderName || 'Loan',
    kind: row.loanType,
    lender: row.lenderName,
    accountNumber: row.accountNumber,
    originalPrincipal: row.originalPrincipal,
    assetCost: row.assetCost ?? extras.assetCost,
    outstandingBalance: extras.outstandingBalance ?? row.originalPrincipal,
    aprPct: row.interestRate,
    termMonths: row.termMonths,
    startDate: row.startDate,
    plannedMonthlyPayment: row.plannedPayment,
    minimumMonthlyPayment: row.minPayment,
    paymentDayOfMonth: row.paymentDayOfMonth,
    spendingMode:
      extras.spendingMode || (row.countPrincipalAsSpending ? 'whole' : 'interest_only'),
    documents: extras.documents,
    payments: extras.payments,
    createdAt: extras.createdAt || row.createdAt,
    updatedAt: extras.updatedAt || row.updatedAt,
    autoPay: extras.autoPay,
    sourceLiabilityId: extras.sourceLiabilityId,
    seedPaidMonth: extras.seedPaidMonth,
    cardColor: extras.cardColor,
    accountId: extras.accountId || row.accountId,
    userId,
  });
}

async function loadLoansForUser(pool: sql.ConnectionPool, userId: number): Promise<SanitizedLoan[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT * FROM dbo.LoanDetails WHERE userId = @userId ORDER BY updatedAt DESC
  `);
  const out: SanitizedLoan[] = [];
  for (const row of result.recordset || []) {
    const loan = mapRow(row as Record<string, unknown>, userId);
    if (loan) out.push(loan);
  }
  return out;
}

async function saveLoansForUser(
  pool: sql.ConnectionPool,
  userId: number,
  loans: SanitizedLoan[]
): Promise<void> {
  const keep = new Set(loans.map((loan) => toGuid(loan.id, `loan:${userId}`).toLowerCase()));
  const existing = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id FROM dbo.LoanDetails WHERE userId = @userId
  `);
  for (const row of existing.recordset || []) {
    const id = String(row.id);
    if (keep.has(id.toLowerCase())) continue;
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, id)
      .input('userId', sql.Int, userId)
      .query(`DELETE FROM dbo.LoanDetails WHERE id = @id AND userId = @userId`);
  }

  for (const loan of loans) {
    const id = toGuid(loan.id, `loan:${userId}`);
    const accountId = loan.accountId && GUID_RE.test(loan.accountId)
      ? loan.accountId.toLowerCase()
      : toGuid(loan.id, `loan-account:${userId}`);
    const extras = JSON.stringify(extrasFromLoan(loan));
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, id)
      .input('accountId', sql.UniqueIdentifier, accountId)
      .input('userId', sql.Int, userId)
      .input('loanType', sql.NVarChar(40), loan.kind)
      .input('originalPrincipal', sql.Decimal(18, 2), loan.originalPrincipal)
      .input('assetCost', sql.Decimal(18, 2), loan.assetCost)
      .input('interestRate', sql.Decimal(9, 4), loan.aprPct)
      .input('termMonths', sql.Int, loan.termMonths || null)
      .input('startDate', sql.Date, loan.startDate)
      .input('minPayment', sql.Decimal(18, 2), loan.minimumMonthlyPayment)
      .input('plannedPayment', sql.Decimal(18, 2), loan.plannedMonthlyPayment)
      .input('paymentDayOfMonth', sql.SmallInt, loan.paymentDayOfMonth)
      .input('lenderName', sql.NVarChar(160), loan.lender || null)
      .input('accountNumber', sql.NVarChar(64), loan.accountNumber || null)
      .input('events', sql.NVarChar(sql.MAX), extras)
      .input('countPrincipal', sql.Bit, loan.spendingMode === 'whole' ? 1 : 0)
      .query(`
        MERGE dbo.LoanDetails AS t
        USING (SELECT @id AS id) AS s
        ON t.id = s.id
        WHEN MATCHED THEN UPDATE SET
          accountId = @accountId,
          loanType = @loanType,
          originalPrincipal = @originalPrincipal,
          refOriginalPrincipal = @originalPrincipal,
          assetCost = @assetCost,
          interestRate = @interestRate,
          termMonths = @termMonths,
          startDate = @startDate,
          balanceAnchorDate = @startDate,
          minPayment = @minPayment,
          refMinPayment = @minPayment,
          plannedPayment = @plannedPayment,
          refPlannedPayment = @plannedPayment,
          paymentDayOfMonth = @paymentDayOfMonth,
          lenderName = @lenderName,
          accountNumber = @accountNumber,
          events = @events,
          countPrincipalAsSpending = @countPrincipal,
          updatedAt = SYSUTCDATETIME()
        WHEN NOT MATCHED THEN INSERT (
          id, accountId, userId, loanType, originalPrincipal, refOriginalPrincipal, assetCost,
          interestRate, termMonths, startDate, balanceAnchorDate, minPayment, refMinPayment,
          plannedPayment, refPlannedPayment, paymentDayOfMonth, lenderName, accountNumber,
          events, createdAt, updatedAt, countPrincipalAsSpending
        ) VALUES (
          @id, @accountId, @userId, @loanType, @originalPrincipal, @originalPrincipal, @assetCost,
          @interestRate, @termMonths, @startDate, @startDate, @minPayment, @minPayment,
          @plannedPayment, @plannedPayment, @paymentDayOfMonth, @lenderName, @accountNumber,
          @events, SYSUTCDATETIME(), SYSUTCDATETIME(), @countPrincipal
        );
      `);
  }
}

function readLoansBody(body: unknown): SanitizedLoan[] {
  const raw = Array.isArray(body)
    ? body
    : asObj(body)?.loans;
  if (!Array.isArray(raw)) return [];
  return raw.map(sanitizeLoan).filter((loan): loan is SanitizedLoan => !!loan);
}

export function registerLoanRoutes(app: Express) {
  app.get('/api/loans', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureLoanSchema(pool);
      const loans = await loadLoansForUser(pool, user.id);
      return res.json({ ok: true, loans });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load loans.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/loans', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const loans = readLoansBody(req.body);
      const pool = await getPool();
      await ensureLoanSchema(pool);
      await saveLoansForUser(pool, user.id, loans);
      const saved = await loadLoansForUser(pool, user.id);
      return res.json({ ok: true, loans: saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save loans.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
