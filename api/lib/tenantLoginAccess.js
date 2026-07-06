import sql from 'mssql';

export const TENANT_LOGIN_BLOCKED_CODE = 'TENANT_LOGIN_BLOCKED';

export class TenantLoginBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TenantLoginBlockedError';
    this.code = TENANT_LOGIN_BLOCKED_CODE;
  }
}

/** Ensure tenant status columns exist (safe to call from auth bootstrap). */
export async function ensureTenantStatusColumns(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenants', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenants', 'is_active') IS NULL
      ALTER TABLE dbo.tenants ADD is_active BIT NOT NULL CONSTRAINT DF_tenants_is_active DEFAULT 1;
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenants', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenants', 'is_deleted') IS NULL
      ALTER TABLE dbo.tenants ADD is_deleted BIT NOT NULL CONSTRAINT DF_tenants_is_deleted DEFAULT 0;
  `);
}

export async function getTenantLoginBlockReason(pool, tenantId) {
  if (tenantId == null || !Number.isFinite(Number(tenantId))) return null;
  await ensureTenantStatusColumns(pool);
  const rs = await pool
    .request()
    .input('tid', sql.Int, Number(tenantId))
    .query(`
      SELECT TOP 1 ISNULL(is_deleted, 0) AS is_deleted, ISNULL(is_active, 1) AS is_active
      FROM dbo.tenants
      WHERE id = @tid
    `);
  const row = rs.recordset?.[0];
  if (!row) return null;
  if (row.is_deleted) return 'This account has been deleted. Please contact support.';
  if (!row.is_active) return 'This account is inactive. Please contact support.';
  return null;
}

export async function assertTenantAllowsLogin(pool, tenantId) {
  const reason = await getTenantLoginBlockReason(pool, tenantId);
  if (reason) throw new TenantLoginBlockedError(reason);
}

export function isTenantLoginBlockedError(error) {
  return (
    error instanceof TenantLoginBlockedError ||
    (error && typeof error === 'object' && error.code === TENANT_LOGIN_BLOCKED_CODE)
  );
}
