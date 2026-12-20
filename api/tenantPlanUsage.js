import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import {
  assertTenantCanCreate,
  getTenantPlanUsageSnapshot,
  PlanLimitError,
  RESOURCE_TYPES,
  sendPlanLimitError,
} from './lib/planLimits.js';

/** GET /api/tenant/plan-usage — current workspace usage vs subscription plan limits */
export const getTenantPlanUsage = async (req, res) => {
  const ctx = req.context || {};
  if (!ctx.email || ctx.tenantId == null) {
    return res.status(401).json({ ok: false, message: 'Sign in required.' });
  }

  let pool;
  try {
    pool = await connectToControlSqlServer();
    const snapshot = await getTenantPlanUsageSnapshot(pool, Number(ctx.tenantId), { email: ctx.email });
    return res.json({ ok: true, ...snapshot });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load plan usage.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/**
 * GET /api/tenant/plan-usage/can-create?resource=application
 * Live check against tenants.subscription_plan + current MSSQL counts before create UI proceeds.
 */
export const checkTenantCanCreate = async (req, res) => {
  const ctx = req.context || {};
  if (!ctx.email || ctx.tenantId == null) {
    return res.status(401).json({ ok: false, message: 'Sign in required.' });
  }

  const resourceType = String(req.query?.resource || '').trim().toLowerCase();
  if (!RESOURCE_TYPES.includes(resourceType)) {
    return res.status(400).json({
      ok: false,
      message: `Invalid resource. Expected one of: ${RESOURCE_TYPES.join(', ')}.`,
    });
  }

  let pool;
  try {
    pool = await connectToControlSqlServer();
    const opts = { email: ctx.email };
    const result = await assertTenantCanCreate(pool, Number(ctx.tenantId), resourceType, opts);
    const snapshot = await getTenantPlanUsageSnapshot(pool, Number(ctx.tenantId), opts);
    return res.json({
      ok: true,
      allowed: true,
      resourceType: result.resourceType,
      used: result.used,
      limit: result.limit,
      planId: result.planId,
      planLabel: result.planLabel,
      ...snapshot,
    });
  } catch (error) {
    if (error instanceof PlanLimitError) {
      return sendPlanLimitError(res, error);
    }
    const message = error instanceof Error ? error.message : 'Unable to check plan limits.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
