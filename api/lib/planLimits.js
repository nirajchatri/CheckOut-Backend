import sql from 'mssql';
import { ensurePlatformPricingTable } from '../platformPricing.js';
import { ensureTenantUserManagementTables } from '../tenantUserManagement.js';
import { isPlatformSuperAdminEmail } from './platformSuperAdmin.js';

/** Platform super-admin is never blocked by subscription caps. */
export function shouldBypassPlanLimits(emailOrOptions) {
  if (emailOrOptions && typeof emailOrOptions === 'object') {
    return isPlatformSuperAdminEmail(emailOrOptions.email);
  }
  return isPlatformSuperAdminEmail(emailOrOptions);
}

function unlimitedCaps() {
  return {
    application: 999,
    agent: 999,
    dashboard: 999,
    datasource: 999,
    automation: 999,
    api: 999,
    user: 999,
  };
}

export const RESOURCE_TYPES = [
  'application',
  'agent',
  'dashboard',
  'datasource',
  'automation',
  'api',
  'user',
];

const PLAN_LABELS = {
  starter: 'Starter',
  builder: 'Builder',
  professional: 'Professional',
  enterprise: 'Enterprise',
};

export const DEFAULT_RESOURCE_CAPS = {
  starter: {
    application: 1,
    agent: 1,
    dashboard: 1,
    datasource: 1,
    automation: 1,
    api: 1,
    user: 1,
  },
  builder: {
    application: 5,
    agent: 5,
    dashboard: 5,
    datasource: 5,
    automation: 5,
    api: 5,
    user: 5,
  },
  professional: {
    application: 20,
    agent: 20,
    dashboard: 20,
    datasource: 20,
    automation: 20,
    api: 20,
    user: 20,
  },
  enterprise: {
    application: 999,
    agent: 999,
    dashboard: 999,
    datasource: 999,
    automation: 999,
    api: 999,
    user: 999,
  },
};

const RESOURCE_LABELS = {
  application: 'applications',
  agent: 'agents',
  dashboard: 'dashboards',
  datasource: 'datasources',
  automation: 'automation projects',
  api: 'APIs',
  user: 'users',
};

export function normalizeSubscriptionPlan(raw) {
  const v = String(raw || 'starter').trim().toLowerCase();
  if (v === 'builder' || v === 'professional' || v === 'enterprise') return v;
  return 'starter';
}

export class PlanLimitError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'PlanLimitError';
    this.status = 403;
    this.details = details;
  }
}

export function sendPlanLimitError(res, error) {
  const details = error instanceof PlanLimitError ? error.details : {};
  return res.status(403).json({
    ok: false,
    message: error instanceof Error ? error.message : 'Plan limit reached.',
    upgradeRequired: true,
    ...details,
  });
}

function parseResourceCaps(planId, resourceCapsJson, userSeatCap) {
  const base = { ...(DEFAULT_RESOURCE_CAPS[planId] || DEFAULT_RESOURCE_CAPS.starter) };
  if (userSeatCap != null && Number(userSeatCap) > 0) {
    base.user = Number(userSeatCap) >= 999 ? 999 : Number(userSeatCap);
  }
  if (!resourceCapsJson) return base;
  try {
    const parsed = JSON.parse(String(resourceCapsJson));
    for (const key of RESOURCE_TYPES) {
      if (parsed[key] != null && Number.isFinite(Number(parsed[key]))) {
        base[key] = Math.max(0, Math.floor(Number(parsed[key])));
      }
    }
    return base;
  } catch {
    return base;
  }
}

export async function ensurePlanLimitTables(pool) {
  await ensureTenantUserManagementTables(pool);
  await ensurePlatformPricingTable(pool);
  await pool.request().query(`
    IF COL_LENGTH('dbo.platform_pricing_plans', 'resource_caps_json') IS NULL
      ALTER TABLE dbo.platform_pricing_plans ADD resource_caps_json NVARCHAR(MAX) NULL;
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenant_plan_usage', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.tenant_plan_usage (
        tenant_id INT NOT NULL PRIMARY KEY,
        subscription_plan NVARCHAR(32) NOT NULL,
        applications_used INT NOT NULL DEFAULT 0,
        agents_used INT NOT NULL DEFAULT 0,
        dashboards_used INT NOT NULL DEFAULT 0,
        datasources_used INT NOT NULL DEFAULT 0,
        automation_used INT NOT NULL DEFAULT 0,
        apis_used INT NOT NULL DEFAULT 0,
        users_used INT NOT NULL DEFAULT 0,
        applications_limit INT NOT NULL DEFAULT 1,
        agents_limit INT NOT NULL DEFAULT 1,
        dashboards_limit INT NOT NULL DEFAULT 1,
        datasources_limit INT NOT NULL DEFAULT 1,
        automation_limit INT NOT NULL DEFAULT 1,
        apis_limit INT NOT NULL DEFAULT 1,
        users_limit INT NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL
      );
    END
  `);
}

export async function countTenantResourceUsage(pool, tenantId) {
  const tid = Number(tenantId);
  const counts = await pool.request().input('tenantId', sql.Int, tid).query(`
    SELECT
      (SELECT COUNT(*) FROM dbo.saved_apps WHERE tenant_id = @tenantId) AS applications,
      (SELECT COUNT(*) FROM dbo.saved_studio_agents WHERE tenant_id = @tenantId) AS agents,
      (SELECT COUNT(*) FROM dbo.saved_dashboards WHERE tenant_id = @tenantId) AS dashboards,
      (SELECT COUNT(*) FROM dbo.connection_profiles WHERE tenant_id = @tenantId) AS datasources,
      (SELECT COUNT(*) FROM dbo.saved_automation_projects WHERE tenant_id = @tenantId) AS automation,
      (
        (SELECT COUNT(*) FROM dbo.saved_api_projects WHERE tenant_id = @tenantId) +
        (SELECT COUNT(*) FROM dbo.saved_blueprint_apis WHERE tenant_id = @tenantId) +
        (SELECT COUNT(*) FROM dbo.saved_external_apis WHERE tenant_id = @tenantId)
      ) AS apis,
      (SELECT COUNT(*) FROM dbo.user_profile WHERE tenant_id = @tenantId) AS users
  `);
  const row = counts.recordset?.[0] || {};
  return {
    application: Number(row.applications) || 0,
    agent: Number(row.agents) || 0,
    dashboard: Number(row.dashboards) || 0,
    datasource: Number(row.datasources) || 0,
    automation: Number(row.automation) || 0,
    api: Number(row.apis) || 0,
    user: Number(row.users) || 0,
  };
}

export async function getTenantPlanContext(pool, tenantId) {
  await ensurePlanLimitTables(pool);
  const tid = Number(tenantId);
  const tenantRs = await pool.request().input('tenantId', sql.Int, tid).query(`
    SELECT TOP 1 subscription_plan, user_license_limit
    FROM dbo.tenants
    WHERE id = @tenantId
  `);
  const tenantRow = tenantRs.recordset?.[0];
  const planId = normalizeSubscriptionPlan(tenantRow?.subscription_plan);
  const pricingRs = await pool.request().input('planId', sql.NVarChar, planId).query(`
    SELECT TOP 1 user_seat_cap, resource_caps_json
    FROM dbo.platform_pricing_plans
    WHERE plan_id = @planId
  `);
  const pricingRow = pricingRs.recordset?.[0];
  const caps = parseResourceCaps(planId, pricingRow?.resource_caps_json, pricingRow?.user_seat_cap);
  if (tenantRow?.user_license_limit != null && Number(tenantRow.user_license_limit) > 0) {
    const licenseLimit = Number(tenantRow.user_license_limit);
    caps.user = licenseLimit >= 999 ? 999 : licenseLimit;
  }
  return {
    tenantId: tid,
    planId,
    planLabel: PLAN_LABELS[planId] || 'Starter',
    caps,
  };
}

export async function assertTenantCanCreate(pool, tenantId, resourceType, options = {}) {
  const type = String(resourceType || '').trim().toLowerCase();
  if (!RESOURCE_TYPES.includes(type)) {
    throw new Error(`Unknown resource type: ${resourceType}`);
  }
  const usage = await countTenantResourceUsage(pool, tenantId);
  const used = usage[type] ?? 0;
  if (shouldBypassPlanLimits(options)) {
    return {
      allowed: true,
      bypassed: true,
      resourceType: type,
      used,
      limit: 999,
      planId: 'enterprise',
      planLabel: 'Platform Admin',
    };
  }
  const ctx = await getTenantPlanContext(pool, tenantId);
  const limit = ctx.caps[type] ?? 1;
  if (limit >= 999) {
    return { allowed: true, resourceType: type, used, limit, planId: ctx.planId, planLabel: ctx.planLabel };
  }
  if (used >= limit) {
    const label = RESOURCE_LABELS[type] || type;
    throw new PlanLimitError(
      `Your ${ctx.planLabel} plan allows up to ${limit} ${label}. Upgrade your plan to create more.`,
      {
        resourceType: type,
        used,
        limit,
        planId: ctx.planId,
        planLabel: ctx.planLabel,
        upgradeRequired: true,
      }
    );
  }
  return { allowed: true, resourceType: type, used, limit, planId: ctx.planId, planLabel: ctx.planLabel };
}

export async function guardNewResourceCreate(pool, tenantId, resourceType, options = {}) {
  try {
    await assertTenantCanCreate(pool, tenantId, resourceType, options);
    return null;
  } catch (error) {
    if (error instanceof PlanLimitError) {
      return {
        status: 403,
        body: {
          ok: false,
          message: error.message,
          upgradeRequired: true,
          ...error.details,
        },
      };
    }
    throw error;
  }
}

export async function refreshAndSaveTenantPlanUsage(pool, tenantId) {
  const ctx = await getTenantPlanContext(pool, tenantId);
  const usage = await countTenantResourceUsage(pool, tenantId);
  const now = Date.now();
  await pool
    .request()
    .input('tenantId', sql.Int, ctx.tenantId)
    .input('planId', sql.NVarChar, ctx.planId)
    .input('applicationsUsed', sql.Int, usage.application)
    .input('agentsUsed', sql.Int, usage.agent)
    .input('dashboardsUsed', sql.Int, usage.dashboard)
    .input('datasourcesUsed', sql.Int, usage.datasource)
    .input('automationUsed', sql.Int, usage.automation)
    .input('apisUsed', sql.Int, usage.api)
    .input('usersUsed', sql.Int, usage.user)
    .input('applicationsLimit', sql.Int, ctx.caps.application)
    .input('agentsLimit', sql.Int, ctx.caps.agent)
    .input('dashboardsLimit', sql.Int, ctx.caps.dashboard)
    .input('datasourcesLimit', sql.Int, ctx.caps.datasource)
    .input('automationLimit', sql.Int, ctx.caps.automation)
    .input('apisLimit', sql.Int, ctx.caps.api)
    .input('usersLimit', sql.Int, ctx.caps.user)
    .input('updatedAt', sql.BigInt, now)
    .query(`
      MERGE dbo.tenant_plan_usage AS target
      USING (SELECT @tenantId AS tenant_id) AS source
      ON target.tenant_id = source.tenant_id
      WHEN MATCHED THEN
        UPDATE SET
          subscription_plan = @planId,
          applications_used = @applicationsUsed,
          agents_used = @agentsUsed,
          dashboards_used = @dashboardsUsed,
          datasources_used = @datasourcesUsed,
          automation_used = @automationUsed,
          apis_used = @apisUsed,
          users_used = @usersUsed,
          applications_limit = @applicationsLimit,
          agents_limit = @agentsLimit,
          dashboards_limit = @dashboardsLimit,
          datasources_limit = @datasourcesLimit,
          automation_limit = @automationLimit,
          apis_limit = @apisLimit,
          users_limit = @usersLimit,
          updated_at = @updatedAt
      WHEN NOT MATCHED THEN
        INSERT (
          tenant_id, subscription_plan,
          applications_used, agents_used, dashboards_used, datasources_used, automation_used, apis_used, users_used,
          applications_limit, agents_limit, dashboards_limit, datasources_limit, automation_limit, apis_limit, users_limit,
          updated_at
        )
        VALUES (
          @tenantId, @planId,
          @applicationsUsed, @agentsUsed, @dashboardsUsed, @datasourcesUsed, @automationUsed, @apisUsed, @usersUsed,
          @applicationsLimit, @agentsLimit, @dashboardsLimit, @datasourcesLimit, @automationLimit, @apisLimit, @usersLimit,
          @updatedAt
        );
    `);
  return { ctx, usage };
}

export async function getTenantPlanUsageSnapshot(pool, tenantId, options = {}) {
  const { ctx, usage } = await refreshAndSaveTenantPlanUsage(pool, tenantId);
  if (shouldBypassPlanLimits(options)) {
    const limits = unlimitedCaps();
    const atLimit = {};
    for (const type of RESOURCE_TYPES) atLimit[type] = false;
    return {
      subscriptionPlan: ctx.planId,
      planLabel: 'Platform Admin',
      usage,
      limits,
      atLimit,
      planLimitsBypassed: true,
    };
  }
  const atLimit = {};
  for (const type of RESOURCE_TYPES) {
    const limit = ctx.caps[type] ?? 1;
    const used = usage[type] ?? 0;
    atLimit[type] = limit < 999 && used >= limit;
  }
  return {
    subscriptionPlan: ctx.planId,
    planLabel: ctx.planLabel,
    usage,
    limits: ctx.caps,
    atLimit,
  };
}
