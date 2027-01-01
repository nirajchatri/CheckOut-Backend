import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';
import { loadUserPreferences } from './notifications.js';
import { ensureOpenPaymentCharges } from './payments.js';
import { formatDdMmYyyy } from './dateFormat.js';

export type AlertSeverity = 'overdue' | 'soon' | 'upcoming';

export type FinanceAlert = {
  id: string;
  kind: 'overdue_payment' | 'upcoming_payment' | 'card_due' | 'loan_due' | 'goal' | 'subscription';
  severity: AlertSeverity;
  title: string;
  message: string;
  dueDate: string;
  days: number;
  amount: number | null;
  currencyCode: string;
  href: string;
};

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function isoDate(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function daysUntil(dueDate: string): number {
  const due = new Date(`${dueDate}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((due.getTime() - today.getTime()) / 86400000);
}

function clampDay(year: number, month: number, day: number): Date {
  const last = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(Math.max(1, day), last));
}

function dateIso(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseDayOfMonth(raw: unknown): number | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^\d{1,2}$/.test(text)) {
    const day = Number(text);
    return day >= 1 && day <= 31 ? day : null;
  }
  const iso = isoDate(text);
  if (iso) return Number(iso.slice(8, 10));
  const digits = text.replace(/\D/g, '');
  if (!digits) return null;
  const day = Number(digits.slice(0, 2));
  return day >= 1 && day <= 31 ? day : null;
}

function cycleDue(day: number, paidThisMonth: boolean): { dueDate: string; days: number; overdue: boolean } {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const thisMonth = clampDay(today.getFullYear(), today.getMonth(), day);
  if (thisMonth.getTime() < today.getTime() && !paidThisMonth) {
    const dueDate = dateIso(thisMonth);
    return { dueDate, days: daysUntil(dueDate), overdue: true };
  }
  const next =
    thisMonth.getTime() >= today.getTime()
      ? thisMonth
      : clampDay(today.getFullYear(), today.getMonth() + 1, day);
  const dueDate = dateIso(next);
  return { dueDate, days: daysUntil(dueDate), overdue: false };
}

function severityFor(days: number, overdue: boolean): AlertSeverity {
  if (overdue || days < 0) return 'overdue';
  if (days <= 3) return 'soon';
  return 'upcoming';
}

function moneyLabel(amount: number, currency: string): string {
  return `${amount.toFixed(2)} ${currency || 'INR'}`;
}

function whenLabel(days: number): string {
  if (days < 0) {
    const overdue = Math.abs(days);
    return overdue === 1 ? '1 day overdue' : `${overdue} days overdue`;
  }
  if (days === 0) return 'due today';
  if (days === 1) return 'due tomorrow';
  return `due in ${days} days`;
}

function parseExternal(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function isCreditCard(row: Record<string, unknown>): boolean {
  const icon = String(row.logoIcon || '').toLowerCase();
  const type = String(row.type || '');
  const category = String(row.accountCategory || '');
  if (icon === 'credit_card') return true;
  if (/credit\s*card/i.test(type)) return true;
  if (/overdraft/i.test(type) || icon === 'overdraft') return false;
  return /^credit$/i.test(category.trim());
}

function cardOutstanding(row: Record<string, unknown>): number {
  const bal = num(row.currentBalance);
  const initial = num(row.initialBalance);
  if (bal < 0) return Math.abs(bal);
  if (initial > 0 && bal < initial) return Math.round((initial - bal) * 100) / 100;
  return 0;
}

function monthKey(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function loanPaidThisMonth(loan: Record<string, unknown>): boolean {
  let extras: Record<string, unknown> = {};
  try {
    extras = loan.events ? (JSON.parse(String(loan.events)) as Record<string, unknown>) : {};
  } catch {
    extras = {};
  }
  const current = monthKey();
  if (String(extras.seedPaidMonth || '') === current) return true;
  const payments = Array.isArray(extras.payments) ? extras.payments : [];
  return payments.some((payment) => {
    const date = isoDate((payment as { date?: unknown })?.date);
    return date.startsWith(current);
  });
}

export async function collectFinanceAlerts(userId: number): Promise<FinanceAlert[]> {
  const pool = await getPool();
  const prefs = await loadUserPreferences(pool, userId);
  const paymentPref = prefs.find((row) => row.type === 'payment_reminders');
  const goalPref = prefs.find((row) => row.type === 'goal_alerts');
  const showPayments = Boolean(paymentPref?.enabled && paymentPref.inApp);
  const showGoals = Boolean(goalPref?.enabled && goalPref.inApp);
  const alerts: FinanceAlert[] = [];
  const today = todayIso();

  if (showPayments) {
    await ensureOpenPaymentCharges(pool, userId);
    const charges = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT c.id, c.dueDate, c.amount, c.currencyCode, c.snoozedUntil, c.status,
             s.name, s.category, s.reminderEnabled
      FROM dbo.PaymentCharges c
      INNER JOIN dbo.PaymentSubscriptions s ON s.id = c.subscriptionId
      WHERE c.userId = @userId AND s.deletedAt IS NULL AND c.status <> N'paid' AND s.status = N'active'
    `);
    for (const row of charges.recordset || []) {
      if (row.reminderEnabled === false || row.reminderEnabled === 0) continue;
      const dueDate = isoDate(row.dueDate);
      if (!dueDate) continue;
      if (row.snoozedUntil && isoDate(row.snoozedUntil) > today) continue;
      const days = daysUntil(dueDate);
      if (days > 14) continue;
      const name = String(row.name || 'Payment');
      const amount = num(row.amount);
      const currency = String(row.currencyCode || 'INR');
      const overdue = days < 0;
      alerts.push({
        id: `payment:${String(row.id).toLowerCase()}`,
        kind: overdue ? 'overdue_payment' : 'upcoming_payment',
        severity: severityFor(days, overdue),
        title: overdue ? `${name} is overdue` : `${name} is ${whenLabel(days)}`,
        message: `${name} of ${moneyLabel(amount, currency)} ${overdue ? `was due on ${formatDdMmYyyy(dueDate)}` : `is due on ${formatDdMmYyyy(dueDate)}`}.`,
        dueDate,
        days,
        amount,
        currencyCode: currency,
        href: '/payments',
      });
    }

    const accounts = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT id, name, [type], accountCategory, logoIcon, currentBalance, initialBalance, currencyCode, externalData, status
      FROM dbo.Accounts
      WHERE userId = @userId
    `);
    for (const row of accounts.recordset || []) {
      if (String(row.status || '').toLowerCase() === 'closed') continue;
      if (!isCreditCard(row as Record<string, unknown>)) continue;
      const extras = parseExternal(row.externalData);
      const bank =
        extras.bankDetails && typeof extras.bankDetails === 'object'
          ? (extras.bankDetails as Record<string, unknown>)
          : extras;
      const day = parseDayOfMonth(bank.paymentDate);
      if (!day) continue;
      const outstanding = cardOutstanding(row as Record<string, unknown>);
      const cycle = cycleDue(day, outstanding <= 0);
      if (!cycle.overdue && cycle.days > 14) continue;
      if (cycle.overdue && outstanding <= 0) continue;
      const name = String(row.name || 'Credit card');
      const currency = String(row.currencyCode || 'INR');
      alerts.push({
        id: `card:${String(row.id).toLowerCase()}`,
        kind: 'card_due',
        severity: severityFor(cycle.days, cycle.overdue),
        title: cycle.overdue ? `${name} payment is overdue` : `${name} payment is ${whenLabel(cycle.days)}`,
        message:
          outstanding > 0
            ? `${name} has ${moneyLabel(outstanding, currency)} outstanding. Next due date is ${formatDdMmYyyy(cycle.dueDate)}.`
            : `${name} payment due date is ${formatDdMmYyyy(cycle.dueDate)}.`,
        dueDate: cycle.dueDate,
        days: cycle.days,
        amount: outstanding > 0 ? outstanding : null,
        currencyCode: currency,
        href: '/credit',
      });
    }

    try {
      const loans = await pool.request().input('userId', sql.Int, userId).query(`
        SELECT id, lenderName, paymentDayOfMonth, plannedPayment, minPayment, events
        FROM dbo.LoanDetails
        WHERE userId = @userId
      `);
      for (const row of loans.recordset || []) {
        let extras: Record<string, unknown> = {};
        try {
          extras = row.events ? (JSON.parse(String(row.events)) as Record<string, unknown>) : {};
        } catch {
          extras = {};
        }
        const outstanding = num(extras.outstandingBalance, num(row.plannedPayment));
        if (outstanding <= 0 && extras.outstandingBalance != null) continue;
        const day = Math.min(31, Math.max(1, Math.round(num(row.paymentDayOfMonth, 1))));
        const paid = loanPaidThisMonth(row as Record<string, unknown>);
        const cycle = cycleDue(day, paid);
        if (!cycle.overdue && cycle.days > 14) continue;
        const name = String(extras.name || row.lenderName || 'Loan');
        const amount = num(row.plannedPayment, num(row.minPayment));
        alerts.push({
          id: `loan:${String(extras.frontendId || row.id).toLowerCase()}`,
          kind: 'loan_due',
          severity: severityFor(cycle.days, cycle.overdue),
          title: cycle.overdue ? `${name} repayment is overdue` : `${name} repayment is ${whenLabel(cycle.days)}`,
          message: `${name} repayment of ${moneyLabel(amount, 'INR')} is scheduled for ${formatDdMmYyyy(cycle.dueDate)}.`,
          dueDate: cycle.dueDate,
          days: cycle.days,
          amount,
          currencyCode: 'INR',
          href: '/loans',
        });
      }
    } catch {
      /* LoanDetails may be absent on a fresh catalog. */
    }

  }

  if (showGoals) {
    try {
      const goals = await pool.request().input('userId', sql.Int, userId).query(`
        SELECT id, name, targetAmount, currencyCode, targetDate, status, frontendId
        FROM dbo.Goals
        WHERE userId = @userId
      `);
      for (const row of goals.recordset || []) {
        const status = String(row.status || 'active');
        if (status !== 'active') continue;
        const dueDate = isoDate(row.targetDate);
        if (!dueDate) continue;
        const days = daysUntil(dueDate);
        if (days > 7) continue;
        const name = String(row.name || 'Goal');
        const overdue = days < 0;
        alerts.push({
          id: `goal:${String(row.frontendId || row.id).toLowerCase()}`,
          kind: 'goal',
          severity: severityFor(days, overdue),
          title: overdue ? `${name} is overdue` : `${name} is ${whenLabel(days)}`,
          message: `${name} has a target date of ${formatDdMmYyyy(dueDate)} for ${moneyLabel(num(row.targetAmount), String(row.currencyCode || 'INR'))}.`,
          dueDate,
          days,
          amount: num(row.targetAmount),
          currencyCode: String(row.currencyCode || 'INR'),
          href: '/goals',
        });
      }
    } catch {
      /* Goals table may be absent on a fresh catalog. */
    }
  }

  const rank = { overdue: 0, soon: 1, upcoming: 2 };
  alerts.sort((a, b) => rank[a.severity] - rank[b.severity] || a.days - b.days || a.title.localeCompare(b.title));
  return alerts;
}

export function registerAlertRoutes(app: Express) {
  const sendAlerts = async (req: Request, res: Response) => {
    try {
      const user = authUser(req);
      try {
        const { scanUserNotifications } = await import('./notificationJobs.js');
        await scanUserNotifications(user.id);
      } catch (error) {
        console.error('[alerts-scan]', error instanceof Error ? error.message : error);
      }
      const items = await collectFinanceAlerts(user.id);
      return res.json({ ok: true, items, count: items.length });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load alerts.';
      return res.status(500).json({ ok: false, message });
    }
  };

  app.get('/api/alerts', requireAuth, sendAlerts);
  // `finance` is already reserved from blueprint slug routing, so this alias stays reachable
  // even if `/api/alerts` is intercepted by the workspace slug handler.
  app.get('/api/finance/alerts', requireAuth, sendAlerts);
}
