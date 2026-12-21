import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

type TagRow = {
  id: string;
  name: string;
  description: string;
  color: string;
  icon: string;
  reminders: unknown[];
  sortOrder: number;
};

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

/** Rename TxTags → Tags when needed, then ensure schema. */
export async function ensureTagTables(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Tags', N'U') IS NULL AND OBJECT_ID(N'dbo.TxTags', N'U') IS NOT NULL
      EXEC sp_rename N'dbo.TxTags', N'Tags';

    IF OBJECT_ID(N'dbo.Tags', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.Tags (
        user_id INT NOT NULL,
        id NVARCHAR(64) NOT NULL,
        name NVARCHAR(120) NOT NULL,
        description NVARCHAR(500) NOT NULL CONSTRAINT DF_Tags_desc DEFAULT N'',
        color NVARCHAR(16) NOT NULL,
        icon NVARCHAR(32) NOT NULL CONSTRAINT DF_Tags_icon DEFAULT N'tag',
        reminders_json NVARCHAR(MAX) NOT NULL CONSTRAINT DF_Tags_rem DEFAULT N'[]',
        sort_order INT NOT NULL CONSTRAINT DF_Tags_sort DEFAULT 0,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_Tags_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_Tags_updated DEFAULT SYSDATETIME(),
        CONSTRAINT PK_Tags PRIMARY KEY (user_id, id)
      );
      CREATE INDEX IX_Tags_user_sort ON dbo.Tags(user_id, sort_order, name);
    END

    -- Migrate leftover TxTags rows if both tables exist
    IF OBJECT_ID(N'dbo.TxTags', N'U') IS NOT NULL AND OBJECT_ID(N'dbo.Tags', N'U') IS NOT NULL
    BEGIN
      INSERT INTO dbo.Tags (
        user_id, id, name, description, color, icon, reminders_json, sort_order, created_at, updated_at
      )
      SELECT s.user_id, s.id, s.name, s.description, s.color, s.icon, s.reminders_json, s.sort_order, s.created_at, s.updated_at
      FROM dbo.TxTags s
      WHERE NOT EXISTS (
        SELECT 1 FROM dbo.Tags t WHERE t.user_id = s.user_id AND t.id = s.id
      );
    END
  `);
}

function sanitizeTag(raw: unknown, index: number): TagRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const id = String(t.id || '').trim().slice(0, 64);
  const name = String(t.name || '').trim().slice(0, 120);
  if (!id || !name) return null;
  const color = String(t.color || '#64748b').trim().slice(0, 16);
  const icon = String(t.icon || 'tag').trim().slice(0, 32);
  const description = String(t.description || '').trim().slice(0, 500);
  const reminders = Array.isArray(t.reminders) ? t.reminders : [];
  const sortOrder = Number.isFinite(Number(t.sortOrder)) ? Number(t.sortOrder) : index;
  return { id, name, description, color, icon, reminders, sortOrder };
}

export async function loadTagsForUser(pool: sql.ConnectionPool, userId: number): Promise<TagRow[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, name, description, color, icon, reminders_json, sort_order
    FROM dbo.Tags
    WHERE user_id = @userId
    ORDER BY sort_order ASC, name ASC
  `);
  return (result.recordset || []).map((row: Record<string, unknown>, i: number) => {
    let reminders: unknown[] = [];
    try {
      const parsed = JSON.parse(String(row.reminders_json || '[]'));
      reminders = Array.isArray(parsed) ? parsed : [];
    } catch {
      reminders = [];
    }
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description || ''),
      color: String(row.color || '#64748b'),
      icon: String(row.icon || 'tag'),
      reminders,
      sortOrder: typeof row.sort_order === 'number' ? row.sort_order : i,
    };
  });
}

async function replaceTags(
  pool: sql.ConnectionPool,
  userId: number,
  tags: TagRow[]
): Promise<void> {
  await pool.request().input('userId', sql.Int, userId).query(`
    DELETE FROM dbo.Tags WHERE user_id = @userId
  `);
  for (const tag of tags) {
    await pool
      .request()
      .input('userId', sql.Int, userId)
      .input('id', sql.NVarChar(64), tag.id)
      .input('name', sql.NVarChar(120), tag.name)
      .input('description', sql.NVarChar(500), tag.description)
      .input('color', sql.NVarChar(16), tag.color)
      .input('icon', sql.NVarChar(32), tag.icon)
      .input('reminders', sql.NVarChar(sql.MAX), JSON.stringify(tag.reminders || []))
      .input('sortOrder', sql.Int, tag.sortOrder).query(`
        INSERT INTO dbo.Tags (
          user_id, id, name, description, color, icon, reminders_json, sort_order, created_at, updated_at
        ) VALUES (
          @userId, @id, @name, @description, @color, @icon, @reminders, @sortOrder, SYSDATETIME(), SYSDATETIME()
        )
      `);
  }
}

export function registerTagRoutes(app: Express) {
  app.get('/api/tags', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTagTables(pool);
      const tags = await loadTagsForUser(pool, user.id);
      return res.json({ ok: true, tags });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load tags.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/tags', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const incoming = Array.isArray(req.body?.tags) ? req.body.tags : req.body;
      if (!Array.isArray(incoming)) {
        return res.status(400).json({ ok: false, message: 'tags array required.' });
      }
      const tags = incoming
        .map((t: unknown, i: number) => sanitizeTag(t, i))
        .filter((t: TagRow | null): t is TagRow => !!t)
        .slice(0, 500);

      const pool = await getPool();
      await ensureTagTables(pool);
      await replaceTags(pool, user.id, tags);
      const saved = await loadTagsForUser(pool, user.id);
      return res.json({ ok: true, tags: saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save tags.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
