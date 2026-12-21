import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

export async function ensureAppearanceTables(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.UserAppearance', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.UserAppearance (
        user_id INT NOT NULL CONSTRAINT PK_UserAppearance PRIMARY KEY,
        prefs_json NVARCHAR(MAX) NOT NULL,
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_UserAppearance_updated DEFAULT SYSDATETIME()
      );
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.UserThemes', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.UserThemes (
        id NVARCHAR(64) NOT NULL,
        user_id INT NOT NULL,
        name NVARCHAR(120) NOT NULL,
        accent NVARCHAR(16) NOT NULL,
        background NVARCHAR(32) NOT NULL CONSTRAINT DF_UserThemes_bg DEFAULT N'plain',
        separate_dark_accent BIT NOT NULL CONSTRAINT DF_UserThemes_sep DEFAULT 0,
        dark_accent NVARCHAR(16) NULL,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_UserThemes_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_UserThemes_updated DEFAULT SYSDATETIME(),
        CONSTRAINT PK_UserThemes PRIMARY KEY (user_id, id)
      );
      CREATE INDEX IX_UserThemes_user ON dbo.UserThemes(user_id);
    END
  `);
}

type CustomThemeRow = {
  id: string;
  name: string;
  accent: string;
  background: string;
  separateDarkAccent: boolean;
  darkAccent?: string;
};

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

function sanitizeTheme(raw: unknown): CustomThemeRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const id = String(t.id || '').trim().slice(0, 64);
  const name = String(t.name || '').trim().slice(0, 120);
  const accent = String(t.accent || '').trim().slice(0, 16);
  if (!id || !name || !/^#?[0-9a-fA-F]{3,8}$/.test(accent)) return null;
  const background = ['plain', 'warm', 'cool', 'accent'].includes(String(t.background))
    ? String(t.background)
    : 'plain';
  const separateDarkAccent = Boolean(t.separateDarkAccent);
  const darkAccentRaw = String(t.darkAccent || '').trim().slice(0, 16);
  const darkAccent = /^#?[0-9a-fA-F]{3,8}$/.test(darkAccentRaw) ? darkAccentRaw : accent;
  return {
    id,
    name,
    accent: accent.startsWith('#') ? accent : `#${accent}`,
    background,
    separateDarkAccent,
    darkAccent: darkAccent.startsWith('#') ? darkAccent : `#${darkAccent}`,
  };
}

async function loadCustomThemes(pool: sql.ConnectionPool, userId: number): Promise<CustomThemeRow[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, name, accent, background, separate_dark_accent, dark_accent
    FROM dbo.UserThemes
    WHERE user_id = @userId
    ORDER BY updated_at DESC, created_at DESC
  `);
  return (result.recordset || []).map((row) => ({
    id: String(row.id),
    name: String(row.name),
    accent: String(row.accent),
    background: String(row.background || 'plain'),
    separateDarkAccent: Boolean(row.separate_dark_accent),
    darkAccent: row.dark_accent ? String(row.dark_accent) : undefined,
  }));
}

async function replaceCustomThemes(
  pool: sql.ConnectionPool,
  userId: number,
  themes: CustomThemeRow[]
): Promise<void> {
  await pool.request().input('userId', sql.Int, userId).query(`
    DELETE FROM dbo.UserThemes WHERE user_id = @userId
  `);
  for (const theme of themes) {
    await pool
      .request()
      .input('id', sql.NVarChar(64), theme.id)
      .input('userId', sql.Int, userId)
      .input('name', sql.NVarChar(120), theme.name)
      .input('accent', sql.NVarChar(16), theme.accent)
      .input('background', sql.NVarChar(32), theme.background)
      .input('separate', sql.Bit, theme.separateDarkAccent ? 1 : 0)
      .input('darkAccent', sql.NVarChar(16), theme.darkAccent || null).query(`
        INSERT INTO dbo.UserThemes (
          id, user_id, name, accent, background, separate_dark_accent, dark_accent, created_at, updated_at
        )
        VALUES (
          @id, @userId, @name, @accent, @background, @separate, @darkAccent, SYSDATETIME(), SYSDATETIME()
        )
      `);
  }
}

async function loadPrefsJson(pool: sql.ConnectionPool, userId: number): Promise<Record<string, unknown> | null> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT prefs_json FROM dbo.UserAppearance WHERE user_id = @userId
  `);
  const raw = result.recordset?.[0]?.prefs_json;
  if (!raw) return null;
  try {
    return JSON.parse(String(raw)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function savePrefsJson(
  pool: sql.ConnectionPool,
  userId: number,
  prefs: Record<string, unknown>
): Promise<void> {
  const json = JSON.stringify(prefs);
  await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('json', sql.NVarChar(sql.MAX), json).query(`
      MERGE dbo.UserAppearance AS target
      USING (SELECT @userId AS user_id) AS source
        ON target.user_id = source.user_id
      WHEN MATCHED THEN
        UPDATE SET prefs_json = @json, updated_at = SYSDATETIME()
      WHEN NOT MATCHED THEN
        INSERT (user_id, prefs_json, updated_at) VALUES (@userId, @json, SYSDATETIME());
    `);
}

export function registerAppearanceRoutes(app: Express) {
  app.get('/api/appearance', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureAppearanceTables(pool);
      const prefs = (await loadPrefsJson(pool, user.id)) || {};
      const customThemes = await loadCustomThemes(pool, user.id);
      return res.json({
        ok: true,
        appearance: {
          ...prefs,
          customThemes,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load appearance.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/appearance', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const body = req.body?.appearance && typeof req.body.appearance === 'object' ? req.body.appearance : req.body;
      if (!body || typeof body !== 'object') {
        return res.status(400).json({ ok: false, message: 'appearance object required.' });
      }

      const pool = await getPool();
      await ensureAppearanceTables(pool);

      const incomingThemes = Array.isArray(body.customThemes) ? body.customThemes : [];
      const themes = incomingThemes
        .map((t: unknown) => sanitizeTheme(t))
        .filter((t: CustomThemeRow | null): t is CustomThemeRow => !!t)
        .slice(0, 50);

      await replaceCustomThemes(pool, user.id, themes);

      const prefsToStore: Record<string, unknown> = { ...body };
      delete prefsToStore.customThemes;
      // Keep a copy of theme ids in prefs JSON for convenience
      prefsToStore.customThemeIds = themes.map((t) => t.id);
      await savePrefsJson(pool, user.id, prefsToStore);

      return res.json({
        ok: true,
        appearance: {
          ...prefsToStore,
          customThemes: themes,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save appearance.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
