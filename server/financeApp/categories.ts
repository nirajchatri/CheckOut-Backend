import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

type CategoryRow = {
  id: string;
  name: string;
  parentId: string | null;
  color: string;
  icon: string;
  defaultTags: string[];
  isSystem: boolean;
  sortOrder: number;
};

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

export async function ensureCategoryTables(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.AppUserCategories', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.AppUserCategories (
        user_id INT NOT NULL CONSTRAINT PK_AppUserCategories PRIMARY KEY,
        categories_json NVARCHAR(MAX) NOT NULL CONSTRAINT DF_AppUserCategories_json DEFAULT N'[]',
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_AppUserCategories_updated DEFAULT SYSDATETIME()
      );
    END
  `);
}

function sanitizeCategory(raw: unknown, index: number): CategoryRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const id = String(c.id || '').trim().slice(0, 64);
  const name = String(c.name || '').trim().slice(0, 120);
  if (!id || !name) return null;
  return {
    id,
    name,
    parentId: c.parentId ? String(c.parentId).slice(0, 64) : null,
    color: String(c.color || '#64748b').slice(0, 16),
    icon: String(c.icon || 'folder').slice(0, 32),
    defaultTags: Array.isArray(c.defaultTags)
      ? c.defaultTags.map((x) => String(x).slice(0, 64)).filter(Boolean).slice(0, 50)
      : [],
    isSystem: Boolean(c.isSystem),
    sortOrder: Number.isFinite(Number(c.sortOrder)) ? Number(c.sortOrder) : index,
  };
}

async function loadCategoriesForUser(
  pool: sql.ConnectionPool,
  userId: number
): Promise<CategoryRow[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT categories_json FROM dbo.AppUserCategories WHERE user_id = @userId
  `);
  const json = result.recordset?.[0]?.categories_json;
  if (!json) return [];
  try {
    const parsed = JSON.parse(String(json));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((c: unknown, i: number) => sanitizeCategory(c, i))
      .filter((c: CategoryRow | null): c is CategoryRow => !!c);
  } catch {
    return [];
  }
}

async function saveCategoriesForUser(
  pool: sql.ConnectionPool,
  userId: number,
  categories: CategoryRow[]
): Promise<void> {
  await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('json', sql.NVarChar(sql.MAX), JSON.stringify(categories)).query(`
      MERGE dbo.AppUserCategories AS target
      USING (SELECT @userId AS user_id) AS source
        ON target.user_id = source.user_id
      WHEN MATCHED THEN UPDATE SET categories_json = @json, updated_at = SYSDATETIME()
      WHEN NOT MATCHED THEN INSERT (user_id, categories_json, updated_at)
        VALUES (@userId, @json, SYSDATETIME());
    `);
}

export function registerCategoryRoutes(app: Express) {
  app.get('/api/categories', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureCategoryTables(pool);
      const categories = await loadCategoriesForUser(pool, user.id);
      return res.json({ ok: true, categories });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load categories.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/categories', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const incoming = Array.isArray(req.body?.categories) ? req.body.categories : req.body;
      if (!Array.isArray(incoming)) {
        return res.status(400).json({ ok: false, message: 'categories array required.' });
      }
      const categories = incoming
        .map((c: unknown, i: number) => sanitizeCategory(c, i))
        .filter((c: CategoryRow | null): c is CategoryRow => !!c)
        .slice(0, 2000);

      const pool = await getPool();
      await ensureCategoryTables(pool);
      await saveCategoriesForUser(pool, user.id, categories);
      const saved = await loadCategoriesForUser(pool, user.id);
      return res.json({ ok: true, categories: saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save categories.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
