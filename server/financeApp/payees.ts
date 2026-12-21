import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';
import { ensureTagTables } from './tags.js';

type PayeeLocation = {
  label: string;
  lat?: number | null;
  lng?: number | null;
};

type PayeeRow = {
  id: string;
  name: string;
  logoMode: string;
  customLogo: unknown | null;
  categoryId: string | null;
  aiMode: string;
  defaultTags: string[];
  aliases: string[];
  location: PayeeLocation | null;
  txCount: number;
  netFlow: number;
  sortOrder: number;
  createdAt: string;
};

type PayeeSettings = {
  detectFromDescription: boolean;
  createAfterOccurrences: number;
  globalAiMode: string | null;
};

type PayeesState = {
  payees: PayeeRow[];
  ignoredNames: string[];
  settings: PayeeSettings;
};

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

async function renameIfNeeded(
  pool: sql.ConnectionPool,
  fromName: string,
  toName: string
): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.${toName}', N'U') IS NULL AND OBJECT_ID(N'dbo.${fromName}', N'U') IS NOT NULL
      EXEC sp_rename N'dbo.${fromName}', N'${toName}';
  `);
}

export async function ensurePayeeTables(pool: sql.ConnectionPool): Promise<void> {
  await ensureTagTables(pool);

  await renameIfNeeded(pool, 'TxPayees', 'Payees');
  await renameIfNeeded(pool, 'TxPayeeTags', 'PayeeTags');
  await renameIfNeeded(pool, 'TxPayeeAliases', 'PayeeAliases');
  await renameIfNeeded(pool, 'TxPayeeSettings', 'PayeeSettings');

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Payees', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.Payees (
        user_id INT NOT NULL,
        id NVARCHAR(64) NOT NULL,
        name NVARCHAR(200) NOT NULL,
        logo_mode NVARCHAR(20) NOT NULL CONSTRAINT DF_Payees_logo DEFAULT N'automatic',
        custom_logo_json NVARCHAR(MAX) NULL,
        category_id NVARCHAR(64) NULL,
        ai_mode NVARCHAR(32) NOT NULL CONSTRAINT DF_Payees_ai DEFAULT N'always_payee',
        location_label NVARCHAR(MAX) NULL,
        location_lat FLOAT NULL,
        location_lng FLOAT NULL,
        tx_count INT NOT NULL CONSTRAINT DF_Payees_tx DEFAULT 0,
        net_flow FLOAT NOT NULL CONSTRAINT DF_Payees_flow DEFAULT 0,
        sort_order INT NOT NULL CONSTRAINT DF_Payees_sort DEFAULT 0,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_Payees_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_Payees_updated DEFAULT SYSDATETIME(),
        CONSTRAINT PK_Payees PRIMARY KEY (user_id, id)
      );
      CREATE INDEX IX_Payees_user_name ON dbo.Payees(user_id, name);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.PayeeTags', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.PayeeTags (
        user_id INT NOT NULL,
        payee_id NVARCHAR(64) NOT NULL,
        tag_id NVARCHAR(64) NOT NULL,
        CONSTRAINT PK_PayeeTags PRIMARY KEY (user_id, payee_id, tag_id)
      );
      CREATE INDEX IX_PayeeTags_tag ON dbo.PayeeTags(user_id, tag_id);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.PayeeAliases', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.PayeeAliases (
        user_id INT NOT NULL,
        payee_id NVARCHAR(64) NOT NULL,
        alias NVARCHAR(200) NOT NULL,
        CONSTRAINT PK_PayeeAliases PRIMARY KEY (user_id, payee_id, alias)
      );
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.PayeeSettings', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.PayeeSettings (
        user_id INT NOT NULL CONSTRAINT PK_PayeeSettings PRIMARY KEY,
        detect_from_description BIT NOT NULL CONSTRAINT DF_PayeeSettings_detect DEFAULT 1,
        create_after_occurrences INT NOT NULL CONSTRAINT DF_PayeeSettings_n DEFAULT 2,
        global_ai_mode NVARCHAR(32) NULL,
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_PayeeSettings_updated DEFAULT SYSDATETIME()
      );
    END
  `);

  // Existing DB already has PayeeIgnoredNames with camelCase columns
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.PayeeIgnoredNames', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.PayeeIgnoredNames (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_PayeeIgnoredNames_id DEFAULT NEWSEQUENTIALID(),
        userId INT NOT NULL,
        normalizedName NVARCHAR(500) NOT NULL,
        rawSample NVARCHAR(500) NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_PayeeIgnoredNames_created DEFAULT SYSDATETIME(),
        CONSTRAINT PK_PayeeIgnoredNames PRIMARY KEY (id)
      );
      CREATE UNIQUE INDEX UX_PayeeIgnoredNames_user_name
        ON dbo.PayeeIgnoredNames(userId, normalizedName);
    END
  `);

  // Copy leftover Tx* rows if both old and new exist
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.TxPayees', N'U') IS NOT NULL AND OBJECT_ID(N'dbo.Payees', N'U') IS NOT NULL
    BEGIN
      INSERT INTO dbo.Payees (
        user_id, id, name, logo_mode, custom_logo_json, category_id, ai_mode,
        location_label, location_lat, location_lng, tx_count, net_flow, sort_order, created_at, updated_at
      )
      SELECT s.user_id, s.id, s.name, s.logo_mode, s.custom_logo_json, s.category_id, s.ai_mode,
             s.location_label, s.location_lat, s.location_lng, s.tx_count, s.net_flow, s.sort_order, s.created_at, s.updated_at
      FROM dbo.TxPayees s
      WHERE NOT EXISTS (SELECT 1 FROM dbo.Payees p WHERE p.user_id = s.user_id AND p.id = s.id);
    END

    IF OBJECT_ID(N'dbo.TxPayeeTags', N'U') IS NOT NULL AND OBJECT_ID(N'dbo.PayeeTags', N'U') IS NOT NULL
    BEGIN
      INSERT INTO dbo.PayeeTags (user_id, payee_id, tag_id)
      SELECT s.user_id, s.payee_id, s.tag_id
      FROM dbo.TxPayeeTags s
      WHERE NOT EXISTS (
        SELECT 1 FROM dbo.PayeeTags t
        WHERE t.user_id = s.user_id AND t.payee_id = s.payee_id AND t.tag_id = s.tag_id
      );
    END

    IF OBJECT_ID(N'dbo.TxPayeeAliases', N'U') IS NOT NULL AND OBJECT_ID(N'dbo.PayeeAliases', N'U') IS NOT NULL
    BEGIN
      INSERT INTO dbo.PayeeAliases (user_id, payee_id, alias)
      SELECT s.user_id, s.payee_id, s.alias
      FROM dbo.TxPayeeAliases s
      WHERE NOT EXISTS (
        SELECT 1 FROM dbo.PayeeAliases a
        WHERE a.user_id = s.user_id AND a.payee_id = s.payee_id AND a.alias = s.alias
      );
    END

    IF OBJECT_ID(N'dbo.TxPayeeSettings', N'U') IS NOT NULL AND OBJECT_ID(N'dbo.PayeeSettings', N'U') IS NOT NULL
    BEGIN
      INSERT INTO dbo.PayeeSettings (user_id, detect_from_description, create_after_occurrences, global_ai_mode, updated_at)
      SELECT s.user_id, s.detect_from_description, s.create_after_occurrences, s.global_ai_mode, s.updated_at
      FROM dbo.TxPayeeSettings s
      WHERE NOT EXISTS (SELECT 1 FROM dbo.PayeeSettings p WHERE p.user_id = s.user_id);
    END
  `);

  // Widen location label (addresses often exceed 500 chars)
  await pool.request().query(`
    IF EXISTS (
      SELECT 1
      FROM sys.columns c
      JOIN sys.tables t ON t.object_id = c.object_id
      WHERE t.name = N'Payees' AND c.name = N'location_label' AND c.max_length > 0
    )
      ALTER TABLE dbo.Payees ALTER COLUMN location_label NVARCHAR(MAX) NULL;
  `);

  // Migrate ignored names JSON → PayeeIgnoredNames via dynamic SQL
  // (static SQL would fail compile after the column is dropped)
  await pool.request().query(`
    IF COL_LENGTH(N'dbo.PayeeSettings', N'ignored_names_json') IS NOT NULL
    BEGIN
      DECLARE @sql NVARCHAR(MAX) = N'
        INSERT INTO dbo.PayeeIgnoredNames (id, userId, normalizedName, rawSample, createdAt)
        SELECT NEWID(), s.user_id, LOWER(LTRIM(RTRIM(j.value))), LTRIM(RTRIM(j.value)), SYSDATETIME()
        FROM dbo.PayeeSettings s
        CROSS APPLY OPENJSON(s.ignored_names_json) j
        WHERE LTRIM(RTRIM(ISNULL(j.value, N''''))) <> N''''
          AND NOT EXISTS (
            SELECT 1 FROM dbo.PayeeIgnoredNames i
            WHERE i.userId = s.user_id
              AND i.normalizedName = LOWER(LTRIM(RTRIM(j.value)))
          );

        DECLARE @df SYSNAME;
        SELECT @df = dc.name
        FROM sys.default_constraints dc
        JOIN sys.columns c ON c.default_object_id = dc.object_id
        JOIN sys.tables t ON t.object_id = c.object_id
        WHERE t.name = N''PayeeSettings'' AND c.name = N''ignored_names_json'';
        IF @df IS NOT NULL EXEC(N''ALTER TABLE dbo.PayeeSettings DROP CONSTRAINT ['' + @df + N'']'');
        ALTER TABLE dbo.PayeeSettings DROP COLUMN ignored_names_json;
      ';
      EXEC sp_executesql @sql;
    END
  `);
}

function sanitizePayee(raw: unknown, index: number): PayeeRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const id = String(p.id || '').trim().slice(0, 64);
  const name = String(p.name || '').trim().slice(0, 200);
  if (!id || !name) return null;

  const logoMode = ['automatic', 'none', 'custom'].includes(String(p.logoMode))
    ? String(p.logoMode)
    : 'automatic';
  const aiMode = ['always_payee', 'hint', 'off'].includes(String(p.aiMode))
    ? String(p.aiMode)
    : 'always_payee';
  const categoryId = p.categoryId ? String(p.categoryId).slice(0, 64) : null;
  const defaultTags = Array.isArray(p.defaultTags)
    ? p.defaultTags.map((x) => String(x).slice(0, 64)).filter(Boolean).slice(0, 50)
    : [];
  const aliases = Array.isArray(p.aliases)
    ? p.aliases.map((x) => String(x).trim().slice(0, 200)).filter(Boolean).slice(0, 100)
    : [];

  let location: PayeeLocation | null = null;
  if (p.location && typeof p.location === 'object') {
    const loc = p.location as Record<string, unknown>;
    const label = String(loc.label || '').trim().slice(0, 2000);
    if (label) {
      location = {
        label,
        lat: Number.isFinite(Number(loc.lat)) ? Number(loc.lat) : null,
        lng: Number.isFinite(Number(loc.lng)) ? Number(loc.lng) : null,
      };
    }
  }

  let customLogo: unknown | null = p.customLogo ?? null;
  if (!(customLogo && typeof customLogo === 'object')) {
    customLogo = null;
  }

  return {
    id,
    name,
    logoMode,
    customLogo,
    categoryId,
    aiMode,
    defaultTags,
    aliases,
    location,
    txCount: Number.isFinite(Number(p.txCount)) ? Number(p.txCount) : 0,
    netFlow: Number.isFinite(Number(p.netFlow)) ? Number(p.netFlow) : 0,
    sortOrder: Number.isFinite(Number(p.sortOrder)) ? Number(p.sortOrder) : index,
    createdAt: p.createdAt ? String(p.createdAt) : new Date().toISOString(),
  };
}

async function loadPayeesState(pool: sql.ConnectionPool, userId: number): Promise<PayeesState> {
  const payeesRes = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, name, logo_mode, custom_logo_json, category_id, ai_mode,
           location_label, location_lat, location_lng, tx_count, net_flow, sort_order, created_at
    FROM dbo.Payees
    WHERE user_id = @userId
    ORDER BY sort_order ASC, name ASC
  `);

  const tagsRes = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT payee_id, tag_id FROM dbo.PayeeTags WHERE user_id = @userId
  `);
  const aliasesRes = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT payee_id, alias FROM dbo.PayeeAliases WHERE user_id = @userId
  `);
  const settingsRes = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT detect_from_description, create_after_occurrences, global_ai_mode
    FROM dbo.PayeeSettings WHERE user_id = @userId
  `);
  const ignoredRes = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT normalizedName FROM dbo.PayeeIgnoredNames
    WHERE userId = @userId
    ORDER BY normalizedName ASC
  `);

  const tagsByPayee = new Map<string, string[]>();
  for (const row of tagsRes.recordset || []) {
    const pid = String(row.payee_id);
    const list = tagsByPayee.get(pid) || [];
    list.push(String(row.tag_id));
    tagsByPayee.set(pid, list);
  }
  const aliasesByPayee = new Map<string, string[]>();
  for (const row of aliasesRes.recordset || []) {
    const pid = String(row.payee_id);
    const list = aliasesByPayee.get(pid) || [];
    list.push(String(row.alias));
    aliasesByPayee.set(pid, list);
  }

  const payees: PayeeRow[] = (payeesRes.recordset || []).map((row: Record<string, unknown>, i: number) => {
    let customLogo: unknown | null = null;
    if (row.custom_logo_json) {
      try {
        customLogo = JSON.parse(String(row.custom_logo_json));
      } catch {
        customLogo = null;
      }
    }
    const location =
      row.location_label
        ? {
            label: String(row.location_label),
            lat: row.location_lat == null ? null : Number(row.location_lat),
            lng: row.location_lng == null ? null : Number(row.location_lng),
          }
        : null;
    return {
      id: String(row.id),
      name: String(row.name),
      logoMode: String(row.logo_mode || 'automatic'),
      customLogo,
      categoryId: row.category_id ? String(row.category_id) : null,
      aiMode: String(row.ai_mode || 'always_payee'),
      defaultTags: tagsByPayee.get(String(row.id)) || [],
      aliases: aliasesByPayee.get(String(row.id)) || [],
      location,
      txCount: Number(row.tx_count) || 0,
      netFlow: Number(row.net_flow) || 0,
      sortOrder: typeof row.sort_order === 'number' ? row.sort_order : i,
      createdAt: row.created_at
        ? new Date(row.created_at as string | Date).toISOString()
        : new Date().toISOString(),
    };
  });

  const settingsRow = settingsRes.recordset?.[0];
  const ignoredNames = (ignoredRes.recordset || [])
    .map((row: Record<string, unknown>) => String(row.normalizedName || '').trim().toLowerCase())
    .filter(Boolean);

  return {
    payees,
    ignoredNames,
    settings: {
      detectFromDescription:
        settingsRow?.detect_from_description === undefined
          ? true
          : Boolean(settingsRow.detect_from_description),
      createAfterOccurrences:
        settingsRow?.create_after_occurrences == null
          ? 2
          : Number(settingsRow.create_after_occurrences) || 2,
      globalAiMode: settingsRow?.global_ai_mode ? String(settingsRow.global_ai_mode) : null,
    },
  };
}

async function replacePayeesState(
  pool: sql.ConnectionPool,
  userId: number,
  state: PayeesState
): Promise<void> {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx).input('userId', sql.Int, userId).query(`
      DELETE FROM dbo.PayeeTags WHERE user_id = @userId;
      DELETE FROM dbo.PayeeAliases WHERE user_id = @userId;
      DELETE FROM dbo.Payees WHERE user_id = @userId;
      DELETE FROM dbo.PayeeIgnoredNames WHERE userId = @userId;
    `);

    for (const payee of state.payees) {
      await new sql.Request(tx)
        .input('userId', sql.Int, userId)
        .input('id', sql.NVarChar(64), payee.id)
        .input('name', sql.NVarChar(200), payee.name)
        .input('logoMode', sql.NVarChar(20), payee.logoMode)
        .input(
          'customLogo',
          sql.NVarChar(sql.MAX),
          payee.customLogo ? JSON.stringify(payee.customLogo) : null
        )
        .input('categoryId', sql.NVarChar(64), payee.categoryId)
        .input('aiMode', sql.NVarChar(32), payee.aiMode)
        .input('locLabel', sql.NVarChar(sql.MAX), payee.location?.label || null)
        .input('locLat', sql.Float, payee.location?.lat ?? null)
        .input('locLng', sql.Float, payee.location?.lng ?? null)
        .input('txCount', sql.Int, payee.txCount)
        .input('netFlow', sql.Float, payee.netFlow)
        .input('sortOrder', sql.Int, payee.sortOrder)
        .input('createdAt', sql.DateTime2, new Date(payee.createdAt || Date.now())).query(`
          INSERT INTO dbo.Payees (
            user_id, id, name, logo_mode, custom_logo_json, category_id, ai_mode,
            location_label, location_lat, location_lng, tx_count, net_flow, sort_order, created_at, updated_at
          ) VALUES (
            @userId, @id, @name, @logoMode, @customLogo, @categoryId, @aiMode,
            @locLabel, @locLat, @locLng, @txCount, @netFlow, @sortOrder, @createdAt, SYSDATETIME()
          )
        `);

      for (const tagId of payee.defaultTags) {
        await new sql.Request(tx)
          .input('userId', sql.Int, userId)
          .input('payeeId', sql.NVarChar(64), payee.id)
          .input('tagId', sql.NVarChar(64), tagId).query(`
            INSERT INTO dbo.PayeeTags (user_id, payee_id, tag_id)
            VALUES (@userId, @payeeId, @tagId)
          `);
      }
      for (const alias of payee.aliases) {
        await new sql.Request(tx)
          .input('userId', sql.Int, userId)
          .input('payeeId', sql.NVarChar(64), payee.id)
          .input('alias', sql.NVarChar(200), alias).query(`
            INSERT INTO dbo.PayeeAliases (user_id, payee_id, alias)
            VALUES (@userId, @payeeId, @alias)
          `);
      }
    }

    const seenIgnored = new Set<string>();
    for (const raw of state.ignoredNames || []) {
      const normalized = String(raw || '').trim().toLowerCase();
      if (!normalized || seenIgnored.has(normalized)) continue;
      seenIgnored.add(normalized);
      await new sql.Request(tx)
        .input('userId', sql.Int, userId)
        .input('normalized', sql.NVarChar(500), normalized)
        .input('raw', sql.NVarChar(500), String(raw).trim().slice(0, 500)).query(`
          INSERT INTO dbo.PayeeIgnoredNames (id, userId, normalizedName, rawSample, createdAt)
          VALUES (NEWID(), @userId, @normalized, @raw, SYSDATETIME())
        `);
    }

    await new sql.Request(tx)
      .input('userId', sql.Int, userId)
      .input('detect', sql.Bit, state.settings.detectFromDescription ? 1 : 0)
      .input('afterN', sql.Int, state.settings.createAfterOccurrences)
      .input('globalAi', sql.NVarChar(32), state.settings.globalAiMode).query(`
        MERGE dbo.PayeeSettings AS target
        USING (SELECT @userId AS user_id) AS source
          ON target.user_id = source.user_id
        WHEN MATCHED THEN UPDATE SET
          detect_from_description = @detect,
          create_after_occurrences = @afterN,
          global_ai_mode = @globalAi,
          updated_at = SYSDATETIME()
        WHEN NOT MATCHED THEN INSERT (
          user_id, detect_from_description, create_after_occurrences, global_ai_mode, updated_at
        ) VALUES (
          @userId, @detect, @afterN, @globalAi, SYSDATETIME()
        );
      `);

    await tx.commit();
  } catch (err) {
    await tx.rollback();
    throw err;
  }
}

export function registerPayeeRoutes(app: Express) {
  app.get('/api/payees', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensurePayeeTables(pool);
      const state = await loadPayeesState(pool, user.id);
      return res.json({ ok: true, ...state });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load payees.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/payees', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const incomingPayees = Array.isArray(body.payees) ? body.payees : [];
      const payees = incomingPayees
        .map((p: unknown, i: number) => sanitizePayee(p, i))
        .filter((p: PayeeRow | null): p is PayeeRow => !!p)
        .slice(0, 2000);

      const ignoredNames = Array.isArray(body.ignoredNames)
        ? body.ignoredNames.map((x: unknown) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 500)
        : [];

      const settingsRaw =
        body.settings && typeof body.settings === 'object'
          ? (body.settings as Record<string, unknown>)
          : {};
      const settings: PayeeSettings = {
        detectFromDescription:
          settingsRaw.detectFromDescription === undefined
            ? true
            : Boolean(settingsRaw.detectFromDescription),
        createAfterOccurrences: Math.min(
          50,
          Math.max(1, Number(settingsRaw.createAfterOccurrences) || 2)
        ),
        globalAiMode:
          settingsRaw.globalAiMode &&
          ['always_payee', 'hint', 'off'].includes(String(settingsRaw.globalAiMode))
            ? String(settingsRaw.globalAiMode)
            : null,
      };

      const pool = await getPool();
      await ensurePayeeTables(pool);
      await replacePayeesState(pool, user.id, { payees, ignoredNames, settings });
      const saved = await loadPayeesState(pool, user.id);
      return res.json({ ok: true, ...saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save payees.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
