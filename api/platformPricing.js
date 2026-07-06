import sql from 'mssql';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import { ensureSqlServerAuthTables } from './controlDb/sqlserverAuth.js';
import { isPlatformSuperAdminSession } from './lib/platformSuperAdmin.js';
import { ensureTenantUserManagementTables } from './tenantUserManagement.js';

const VALID_PLAN_IDS = new Set(['starter', 'builder', 'professional', 'enterprise']);

const DEFAULT_ROWS = {
  starter: { monthlyPrice: 0, annualDiscountPercent: 0, userSeatCap: 1 },
  builder: { monthlyPrice: 23, annualDiscountPercent: 20, userSeatCap: 5 },
  professional: { monthlyPrice: 100, annualDiscountPercent: 20, userSeatCap: 20 },
  enterprise: { monthlyPrice: null, annualDiscountPercent: 0, userSeatCap: 999 },
};

export const ensurePlatformPricingTable = async (pool) => {
  await ensureSqlServerAuthTables(pool);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.platform_pricing_plans', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.platform_pricing_plans (
        plan_id NVARCHAR(32) NOT NULL PRIMARY KEY,
        monthly_price DECIMAL(18,2) NULL,
        annual_discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
        user_seat_cap INT NULL,
        updated_at BIGINT NOT NULL,
        updated_by_email NVARCHAR(255) NULL
      );
    END
  `);
};

function mapPricingRow(row) {
  const planId = String(row.plan_id || '').trim().toLowerCase();
  if (!VALID_PLAN_IDS.has(planId)) return null;
  return {
    planId,
    monthlyPrice: row.monthly_price != null ? Number(row.monthly_price) : null,
    annualDiscountPercent: Number(row.annual_discount_percent) || 0,
    userSeatCap: row.user_seat_cap != null ? Number(row.user_seat_cap) : null,
    updatedAt: Number(row.updated_at) || 0,
    updatedByEmail: row.updated_by_email != null ? String(row.updated_by_email) : null,
  };
}

function mergeWithDefaults(rows) {
  const byId = Object.fromEntries((rows || []).map((r) => [r.planId, r]));
  return Object.keys(DEFAULT_ROWS).map((planId) => {
    const def = DEFAULT_ROWS[planId];
    const saved = byId[planId];
    return {
      planId,
      monthlyPrice: saved?.monthlyPrice ?? def.monthlyPrice,
      annualDiscountPercent: saved?.annualDiscountPercent ?? def.annualDiscountPercent,
      userSeatCap: saved?.userSeatCap ?? def.userSeatCap,
      updatedAt: saved?.updatedAt ?? 0,
      updatedByEmail: saved?.updatedByEmail ?? null,
    };
  });
}

async function requireSuperAdminForWrite(req, res) {
  const ctx = req.context || {};
  if (!ctx.email || ctx.tenantId == null || ctx.userId == null) {
    res.status(401).json({ ok: false, message: 'Sign in required.' });
    return null;
  }
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureTenantUserManagementTables(pool);
    const rs = await pool
      .request()
      .input('tid', sql.Int, Number(ctx.tenantId))
      .input('uid', sql.Int, Number(ctx.userId))
      .query(`
        SELECT TOP 1 is_tenant_admin FROM dbo.user_profile
        WHERE id = @uid AND tenant_id = @tid
      `);
    const admin = Boolean(rs.recordset?.[0]?.is_tenant_admin);
    if (!isPlatformSuperAdminSession(ctx.email, admin)) {
      await closeControlSqlServer(pool);
      res.status(403).json({ ok: false, message: 'Platform super-admin access required.' });
      return null;
    }
    return { ctx, pool };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to verify access.';
    if (pool) await closeControlSqlServer(pool);
    res.status(500).json({ ok: false, message });
    return null;
  }
}

/** GET /api/platform/pricing — public plan pricing overrides */
export const listPlatformPricing = async (req, res) => {
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensurePlatformPricingTable(pool);
    const result = await pool.request().query(`
      SELECT plan_id, monthly_price, annual_discount_percent, user_seat_cap, updated_at, updated_by_email
      FROM dbo.platform_pricing_plans
      ORDER BY plan_id
    `);
    const rows = (result.recordset || []).map(mapPricingRow).filter(Boolean);
    return res.json({ ok: true, plans: mergeWithDefaults(rows) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load platform pricing.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** PUT /api/platform/pricing — super-admin saves all plan rows */
export const savePlatformPricing = async (req, res) => {
  const gate = await requireSuperAdminForWrite(req, res);
  if (!gate) return;
  const { ctx, pool } = gate;
  const body = req.body || {};
  const plans = Array.isArray(body.plans) ? body.plans : [];
  if (!plans.length) {
    await closeControlSqlServer(pool);
    return res.status(400).json({ ok: false, message: 'plans array is required.' });
  }
  try {
    const now = Date.now();
    for (const raw of plans) {
      const planId = String(raw?.planId || '').trim().toLowerCase();
      if (!VALID_PLAN_IDS.has(planId)) continue;
      const monthlyPrice =
        raw.monthlyPrice === null || raw.monthlyPrice === ''
          ? null
          : Number.isFinite(Number(raw.monthlyPrice))
            ? Number(raw.monthlyPrice)
            : null;
      const annualDiscountPercent = Math.min(100, Math.max(0, Number(raw.annualDiscountPercent) || 0));
      const userSeatCap =
        raw.userSeatCap === null || raw.userSeatCap === ''
          ? null
          : Number.isFinite(Number(raw.userSeatCap))
            ? Math.max(0, Math.floor(Number(raw.userSeatCap)))
            : null;
      const exists = await pool.request().input('planId', sql.NVarChar, planId).query(`
        SELECT TOP 1 plan_id FROM dbo.platform_pricing_plans WHERE plan_id = @planId
      `);
      const req = pool
        .request()
        .input('planId', sql.NVarChar, planId)
        .input('monthlyPrice', sql.Decimal(18, 2), monthlyPrice)
        .input('annualDiscountPercent', sql.Decimal(5, 2), annualDiscountPercent)
        .input('userSeatCap', sql.Int, userSeatCap)
        .input('updatedAt', sql.BigInt, now)
        .input('updatedBy', sql.NVarChar, ctx.email || null);
      if (exists.recordset?.length) {
        await req.query(`
          UPDATE dbo.platform_pricing_plans
          SET monthly_price = @monthlyPrice,
              annual_discount_percent = @annualDiscountPercent,
              user_seat_cap = @userSeatCap,
              updated_at = @updatedAt,
              updated_by_email = @updatedBy
          WHERE plan_id = @planId
        `);
      } else {
        await req.query(`
          INSERT INTO dbo.platform_pricing_plans
            (plan_id, monthly_price, annual_discount_percent, user_seat_cap, updated_at, updated_by_email)
          VALUES (@planId, @monthlyPrice, @annualDiscountPercent, @userSeatCap, @updatedAt, @updatedBy)
        `);
      }
    }
    const result = await pool.request().query(`
      SELECT plan_id, monthly_price, annual_discount_percent, user_seat_cap, updated_at, updated_by_email
      FROM dbo.platform_pricing_plans
      ORDER BY plan_id
    `);
    const rows = (result.recordset || []).map(mapPricingRow).filter(Boolean);
    return res.json({ ok: true, plans: mergeWithDefaults(rows) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save platform pricing.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
