import sql from 'mssql';
import { ensureTenantUserManagementTables } from '../tenantUserManagement.js';

export const MODULE_GRANT_PROJECT_ID = '*';

export const ALL_PROJECT_TYPES = ['application', 'agent', 'dashboard', 'automation', 'datasource', 'api'];

/**
 * @returns {{
 *   isAdmin: boolean,
 *   userId: number | null,
 *   moduleTypes: Set<string>,
 *   projectsByType: Map<string, Map<string, 'view' | 'edit'>>,
 * }}
 */
export async function resolveProjectGrantContext(pool, tenantId, userId) {
  await ensureTenantUserManagementTables(pool);
  const tid = Number(tenantId);
  const uid = userId != null ? Number(userId) : null;

  if (uid == null || !Number.isFinite(uid)) {
    return { isAdmin: false, userId: null, moduleTypes: new Set(), projectsByType: new Map() };
  }

  const adminRs = await pool
    .request()
    .input('tid', sql.Int, tid)
    .input('uid', sql.Int, uid)
    .query(`
      SELECT TOP 1 is_tenant_admin
      FROM dbo.user_profile
      WHERE id = @uid AND tenant_id = @tid
    `);
  const isAdmin = Boolean(adminRs.recordset?.[0]?.is_tenant_admin);

  if (isAdmin) {
    return {
      isAdmin: true,
      userId: uid,
      moduleTypes: new Set(ALL_PROJECT_TYPES),
      projectsByType: new Map(),
    };
  }

  const rs = await pool
    .request()
    .input('tid', sql.Int, tid)
    .input('uid', sql.Int, uid)
    .query(`
      SELECT project_type, project_id, access_level
      FROM dbo.user_project_grants
      WHERE tenant_id = @tid AND user_id = @uid
    `);

  const moduleTypes = new Set();
  /** @type {Map<string, Map<string, 'view' | 'edit'>>} */
  const projectsByType = new Map();

  for (const row of rs.recordset || []) {
    const projectType = String(row.project_type || '').trim().toLowerCase();
    const projectId = String(row.project_id || '').trim();
    const accessLevel = String(row.access_level || '').trim().toLowerCase();
    if (!ALL_PROJECT_TYPES.includes(projectType)) continue;
    if (accessLevel !== 'view' && accessLevel !== 'edit') continue;
    if (projectId === MODULE_GRANT_PROJECT_ID) {
      moduleTypes.add(projectType);
    } else if (projectId) {
      if (!projectsByType.has(projectType)) projectsByType.set(projectType, new Map());
      const levels = projectsByType.get(projectType);
      const prev = levels.get(projectId);
      // Prefer edit when both somehow exist
      if (prev !== 'edit') levels.set(projectId, accessLevel);
    }
  }

  return { isAdmin: false, userId: uid, moduleTypes, projectsByType };
}

export function hasFullModuleAccess(grantCtx, projectType) {
  return grantCtx.isAdmin || grantCtx.moduleTypes.has(projectType);
}

/** @returns {Record<string, Record<string, 'view' | 'edit'>>} */
export function serializeProjectGrants(grantCtx) {
  const out = {};
  for (const type of ALL_PROJECT_TYPES) {
    const levels = grantCtx.projectsByType.get(type);
    out[type] = levels ? Object.fromEntries(levels.entries()) : {};
  }
  return out;
}

export function buildModulesAccessFromContext(grantCtx) {
  const modules = {};
  for (const type of ALL_PROJECT_TYPES) {
    modules[type] =
      hasFullModuleAccess(grantCtx, type) || Boolean(grantCtx.projectsByType.get(type)?.size);
  }
  return modules;
}

/**
 * Effective access for a workspace row.
 * Tenant admins and owners always get edit. Grants use stored view|edit.
 * @returns {'edit' | 'view' | null}
 */
export function resolveResourceAccessLevel(grantCtx, projectType, projectId, ownerUserId) {
  if (!grantCtx) return null;
  if (grantCtx.isAdmin) return 'edit';
  const uid = grantCtx.userId != null ? Number(grantCtx.userId) : null;
  if (uid != null && ownerUserId != null && Number(ownerUserId) === uid) return 'edit';
  const id = String(projectId || '').trim();
  if (!id) return null;
  const level = grantCtx.projectsByType.get(projectType)?.get(id);
  if (level === 'edit' || level === 'view') return level;
  return null;
}

export function canEditProject(grantCtx, projectType, projectId, ownerUserId) {
  return resolveResourceAccessLevel(grantCtx, projectType, projectId, ownerUserId) === 'edit';
}

export function canViewProject(grantCtx, projectType, projectId, ownerUserId) {
  const level = resolveResourceAccessLevel(grantCtx, projectType, projectId, ownerUserId);
  return level === 'edit' || level === 'view';
}

/** Map stored grant ids to ids used in workspace tables (handles bp:/ext: prefixes). */
export function tableIdsFromGrantIds(grantIds, kind = 'plain') {
  const out = new Set();
  for (const gid of grantIds) {
    const id = String(gid || '').trim();
    if (!id) continue;
    if (kind === 'blueprint') {
      if (id.startsWith('bp:')) out.add(id.slice(3));
      else if (!id.startsWith('ext:')) out.add(id);
    } else if (kind === 'external') {
      if (id.startsWith('ext:')) out.add(id.slice(4));
      else if (!id.startsWith('bp:')) out.add(id);
    } else {
      out.add(id);
    }
  }
  return [...out];
}

export function appendGrantIdInClause(rq, ids, paramPrefix = 'grantId') {
  const clean = [...new Set(ids.map((x) => String(x || '').trim()).filter(Boolean))];
  if (clean.length === 0) return null;
  const parts = [];
  clean.forEach((id, i) => {
    const key = `${paramPrefix}${i}`;
    rq.input(key, sql.NVarChar, id);
    parts.push(`@${key}`);
  });
  return parts.join(', ');
}

/**
 * Scope for saved workspace rows.
 * Admins see all; others see owned rows plus explicitly granted project ids.
 * Module grants control welcome-screen module visibility, not full project lists.
 *
 * When `membershipColumn` is set (e.g. api_project_id), grant ids that are not
 * row-prefixed (bp:/ext:) also match that column so API-project grants cover child APIs.
 */
export function buildVisibilityResourceScope(grantCtx, projectType, rq, opts = {}) {
  const {
    tenantParam = 'tenantId',
    idColumn = 'id',
    idKind = 'plain',
    ownerColumn = 'owner_user_id',
    membershipColumn = null,
  } = opts;

  if (grantCtx.isAdmin) {
    return `tenant_id = @${tenantParam}`;
  }

  const grantMap = grantCtx.projectsByType.get(projectType);
  const allGrantIds = grantMap ? [...grantMap.keys()] : [];
  const rowIds = tableIdsFromGrantIds(allGrantIds, idKind);
  const membershipIds = membershipColumn
    ? allGrantIds.filter((id) => {
        const s = String(id || '').trim();
        return s && !s.startsWith('bp:') && !s.startsWith('ext:');
      })
    : [];

  const rowIn = appendGrantIdInClause(rq, rowIds, `g_${projectType}_`);
  const memIn = membershipColumn
    ? appendGrantIdInClause(rq, membershipIds, `g_${projectType}_mem_`)
    : null;

  const parts = [`${ownerColumn} = @userId`];
  if (rowIn) parts.push(`${idColumn} IN (${rowIn})`);
  if (memIn && membershipColumn) parts.push(`${membershipColumn} IN (${memIn})`);

  if (parts.length > 1) {
    return `tenant_id = @${tenantParam} AND (${parts.join(' OR ')})`;
  }

  return `tenant_id = @${tenantParam} AND ${ownerColumn} = @userId`;
}

/** Scope for connection_profiles (no visibility column). */
export function buildConnectionResourceScope(grantCtx, rq, tenantId) {
  rq.input('tenantId', sql.Int, Number(tenantId));
  const uid = grantCtx.userId != null ? Number(grantCtx.userId) : -1;
  rq.input('userId', sql.Int, uid);

  if (grantCtx.isAdmin) {
    return 'tenant_id = @tenantId';
  }

  const grantMap = grantCtx.projectsByType.get('datasource');
  const grantIds = grantMap ? tableIdsFromGrantIds([...grantMap.keys()], 'plain') : [];
  const inClause = appendGrantIdInClause(rq, grantIds, 'g_ds_');
  if (inClause) {
    return `tenant_id = @tenantId AND (owner_user_id = @userId OR id IN (${inClause}))`;
  }
  return `tenant_id = @tenantId AND owner_user_id = @userId`;
}
