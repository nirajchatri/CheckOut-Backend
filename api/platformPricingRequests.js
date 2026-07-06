import sql from 'mssql';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import { ensureSqlServerAuthTables } from './controlDb/sqlserverAuth.js';
import {
  sendEnterpriseLeadEmails,
  sendPricingUpgradeRequestEmails,
} from './lib/smtpMail.js';
import { PLATFORM_SUPER_ADMIN_EMAIL } from './lib/platformSuperAdmin.js';
import { ensurePlatformPricingTable } from './platformPricing.js';

const VALID_UPGRADE_PLANS = new Set(['builder', 'professional']);
const VALID_BILLING = new Set(['monthly', 'annual']);

export const ensurePlatformPricingRequestTables = async (pool) => {
  await ensureSqlServerAuthTables(pool);
  await ensurePlatformPricingTable(pool);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.platform_upgrade_requests', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.platform_upgrade_requests (
        id INT IDENTITY(1,1) PRIMARY KEY,
        tenant_id INT NULL,
        user_id INT NULL,
        user_email NVARCHAR(255) NOT NULL,
        user_name NVARCHAR(255) NULL,
        plan_id NVARCHAR(32) NOT NULL,
        billing_period NVARCHAR(16) NOT NULL,
        user_count INT NOT NULL,
        currency NVARCHAR(8) NOT NULL DEFAULT 'USD',
        amount_usd DECIMAL(18,2) NOT NULL,
        amount_display DECIMAL(18,2) NOT NULL,
        status NVARCHAR(32) NOT NULL DEFAULT 'pending',
        created_at BIGINT NOT NULL
      );
      CREATE INDEX idx_platform_upgrade_requests_created ON dbo.platform_upgrade_requests (created_at DESC);
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.platform_enterprise_leads', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.platform_enterprise_leads (
        id INT IDENTITY(1,1) PRIMARY KEY,
        tenant_id INT NULL,
        user_id INT NULL,
        user_email NVARCHAR(255) NOT NULL,
        user_name NVARCHAR(255) NULL,
        billing_period NVARCHAR(16) NOT NULL,
        user_count INT NOT NULL,
        currency NVARCHAR(8) NOT NULL DEFAULT 'USD',
        message NVARCHAR(MAX) NOT NULL,
        created_at BIGINT NOT NULL
      );
      CREATE INDEX idx_platform_enterprise_leads_created ON dbo.platform_enterprise_leads (created_at DESC);
    END
  `);
};

function requireSignedIn(req, res) {
  const ctx = req.context || {};
  if (!ctx.email) {
    res.status(401).json({ ok: false, message: 'Sign in required to upgrade your plan.' });
    return null;
  }
  return ctx;
}

async function loadPlanPricing(pool, planId) {
  await ensurePlatformPricingTable(pool);
  const rs = await pool.request().input('planId', sql.NVarChar, planId).query(`
    SELECT TOP 1 plan_id, monthly_price, annual_discount_percent, user_seat_cap
    FROM dbo.platform_pricing_plans
    WHERE plan_id = @planId
  `);
  const row = rs.recordset?.[0];
  if (!row) return null;
  return {
    planId,
    monthlyPrice: row.monthly_price != null ? Number(row.monthly_price) : null,
    annualDiscountPercent: Number(row.annual_discount_percent) || 0,
    userSeatCap: row.user_seat_cap != null ? Number(row.user_seat_cap) : null,
  };
}

async function loadPlanSeatCap(pool, planId) {
  const pricing = await loadPlanPricing(pool, planId);
  if (pricing?.userSeatCap != null && pricing.userSeatCap > 0 && pricing.userSeatCap < 999) {
    return pricing.userSeatCap;
  }
  if (planId === 'builder') return 5;
  if (planId === 'professional') return 20;
  return 1;
}

async function minEnterpriseUserCount(pool) {
  const builder = await loadPlanSeatCap(pool, 'builder');
  const professional = await loadPlanSeatCap(pool, 'professional');
  return Math.max(builder, professional) + 1;
}

async function validateUpgradeUserCount(pool, planId, requestedCount) {
  const builderCap = await loadPlanSeatCap(pool, 'builder');
  const professionalCap = await loadPlanSeatCap(pool, 'professional');
  const count = Math.floor(Number(requestedCount) || 1);
  if (planId === 'builder') {
    if (count < 1 || count > builderCap) {
      return { ok: false, message: `Builder supports 1 to ${builderCap} users.` };
    }
    return { ok: true, userCount: count };
  }
  const minProfessional = builderCap + 1;
  if (count < minProfessional || count > professionalCap) {
    return {
      ok: false,
      message: `Professional supports ${minProfessional} to ${professionalCap} users.`,
    };
  }
  return { ok: true, userCount: count };
}

function computeAmountUsd(monthlyPrice, annualDiscountPercent, billingPeriod, userCount) {
  const seats = Math.max(1, userCount);
  if (billingPeriod === 'monthly') {
    return Math.round(monthlyPrice * seats * 100) / 100;
  }
  const yearly = monthlyPrice * 12 * seats;
  const discount = Math.min(100, Math.max(0, annualDiscountPercent));
  return Math.round(yearly * (1 - discount / 100) * 100) / 100;
}

/** POST /api/platform/pricing/upgrade-request */
export const submitPlatformUpgradeRequest = async (req, res) => {
  const ctx = requireSignedIn(req, res);
  if (!ctx) return;

  const body = req.body || {};
  const planId = String(body.planId || '').trim().toLowerCase();
  const billingPeriod = String(body.billingPeriod || '').trim().toLowerCase();
  const requestedUserCount = Math.floor(Number(body.userCount) || 1);
  const currency = String(body.currency || 'USD').trim().toUpperCase().slice(0, 8) || 'USD';
  const amountDisplay = Number(body.amountDisplay);

  if (!VALID_UPGRADE_PLANS.has(planId)) {
    return res.status(400).json({ ok: false, message: 'Invalid plan for upgrade checkout.' });
  }
  if (!VALID_BILLING.has(billingPeriod)) {
    return res.status(400).json({ ok: false, message: 'billingPeriod must be monthly or annual.' });
  }

  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensurePlatformPricingRequestTables(pool);
    const pricing = await loadPlanPricing(pool, planId);
    if (!pricing?.monthlyPrice || pricing.monthlyPrice <= 0) {
      return res.status(400).json({ ok: false, message: 'Plan pricing is not available for checkout.' });
    }
    const seatCheck = await validateUpgradeUserCount(pool, planId, requestedUserCount);
    if (!seatCheck.ok) {
      return res.status(400).json({ ok: false, message: seatCheck.message });
    }
    const userCount = seatCheck.userCount;
    const expectedUsd = computeAmountUsd(
      pricing.monthlyPrice,
      pricing.annualDiscountPercent,
      billingPeriod,
      userCount
    );

    const now = Date.now();
    const insert = await pool
      .request()
      .input('tenantId', sql.Int, ctx.tenantId != null ? Number(ctx.tenantId) : null)
      .input('userId', sql.Int, ctx.userId != null ? Number(ctx.userId) : null)
      .input('userEmail', sql.NVarChar, ctx.email)
      .input('userName', sql.NVarChar, ctx.fullName || null)
      .input('planId', sql.NVarChar, planId)
      .input('billingPeriod', sql.NVarChar, billingPeriod)
      .input('userCount', sql.Int, userCount)
      .input('currency', sql.NVarChar, currency)
      .input('amountUsd', sql.Decimal(18, 2), expectedUsd)
      .input('amountDisplay', sql.Decimal(18, 2), Number.isFinite(amountDisplay) ? amountDisplay : expectedUsd)
      .input('createdAt', sql.BigInt, now)
      .query(`
        INSERT INTO dbo.platform_upgrade_requests
          (tenant_id, user_id, user_email, user_name, plan_id, billing_period, user_count, currency, amount_usd, amount_display, status, created_at)
        OUTPUT INSERTED.id
        VALUES (@tenantId, @userId, @userEmail, @userName, @planId, @billingPeriod, @userCount, @currency, @amountUsd, @amountDisplay, 'pending', @createdAt)
      `);
    const requestId = Number(insert.recordset?.[0]?.id) || 0;

    const smtpNote = await sendPricingUpgradeRequestEmails({
      requestId,
      userEmail: ctx.email,
      userName: ctx.fullName || ctx.email,
      planId,
      billingPeriod,
      userCount,
      currency,
      amountUsd: expectedUsd,
      amountDisplay: Number.isFinite(amountDisplay) ? amountDisplay : expectedUsd,
      notifyEmail: PLATFORM_SUPER_ADMIN_EMAIL,
    });

    return res.json({
      ok: true,
      requestId,
      message: 'Upgrade request recorded. Our team will follow up with payment instructions.',
      emailNote: smtpNote,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to submit upgrade request.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** POST /api/platform/pricing/enterprise-lead */
export const submitPlatformEnterpriseLead = async (req, res) => {
  const ctx = requireSignedIn(req, res);
  if (!ctx) return;

  const body = req.body || {};
  const billingPeriod = String(body.billingPeriod || '').trim().toLowerCase();
  const userCount = Math.max(1, Math.floor(Number(body.userCount) || 1));
  const currency = String(body.currency || 'USD').trim().toUpperCase().slice(0, 8) || 'USD';
  const message = String(body.message || '').trim();

  if (!VALID_BILLING.has(billingPeriod)) {
    return res.status(400).json({ ok: false, message: 'billingPeriod must be monthly or annual.' });
  }
  if (!message) {
    return res.status(400).json({ ok: false, message: 'Message is required for enterprise inquiries.' });
  }

  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensurePlatformPricingRequestTables(pool);
    const enterpriseMinUsers = await minEnterpriseUserCount(pool);
    if (userCount < enterpriseMinUsers) {
      return res.status(400).json({
        ok: false,
        message: `Enterprise requires at least ${enterpriseMinUsers} users (above Builder and Professional limits).`,
      });
    }
    const now = Date.now();
    const insert = await pool
      .request()
      .input('tenantId', sql.Int, ctx.tenantId != null ? Number(ctx.tenantId) : null)
      .input('userId', sql.Int, ctx.userId != null ? Number(ctx.userId) : null)
      .input('userEmail', sql.NVarChar, ctx.email)
      .input('userName', sql.NVarChar, ctx.fullName || null)
      .input('billingPeriod', sql.NVarChar, billingPeriod)
      .input('userCount', sql.Int, userCount)
      .input('currency', sql.NVarChar, currency)
      .input('message', sql.NVarChar(sql.MAX), message)
      .input('createdAt', sql.BigInt, now)
      .query(`
        INSERT INTO dbo.platform_enterprise_leads
          (tenant_id, user_id, user_email, user_name, billing_period, user_count, currency, message, created_at)
        OUTPUT INSERTED.id
        VALUES (@tenantId, @userId, @userEmail, @userName, @billingPeriod, @userCount, @currency, @message, @createdAt)
      `);
    const leadId = Number(insert.recordset?.[0]?.id) || 0;

    const smtpNote = await sendEnterpriseLeadEmails({
      leadId,
      userEmail: ctx.email,
      userName: ctx.fullName || ctx.email,
      billingPeriod,
      userCount,
      currency,
      message,
      teamEmail: 'team@xerocode.ai',
      adminEmail: PLATFORM_SUPER_ADMIN_EMAIL,
    });

    return res.json({
      ok: true,
      leadId,
      message: 'Enterprise inquiry sent. Our team will contact you shortly.',
      emailNote: smtpNote,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to submit enterprise inquiry.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
