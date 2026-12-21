import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto';
import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const PROVIDERS = ['openai', 'anthropic', 'google', 'openrouter', 'local'] as const;
export type AiProvider = (typeof PROVIDERS)[number];

export const AI_FEATURE_IDS = [
  'agent_chat',
  'transaction_categorization',
  'statement_parser',
  'investment_import',
  'invoice_matching',
  'tracker_matching',
  'transfer_matching',
] as const;
export type AiFeatureId = (typeof AI_FEATURE_IDS)[number];

export type AiFeatureConfig = {
  modelId: string | null; // null | 'automatic' | uuid
  customInstructions: string;
};

export type AiFeaturesState = Record<AiFeatureId, AiFeatureConfig>;

const DEFAULT_FEATURES: AiFeaturesState = {
  agent_chat: { modelId: 'automatic', customInstructions: '' },
  transaction_categorization: { modelId: 'automatic', customInstructions: '' },
  statement_parser: { modelId: 'automatic', customInstructions: '' },
  investment_import: { modelId: 'automatic', customInstructions: '' },
  invoice_matching: { modelId: 'automatic', customInstructions: '' },
  tracker_matching: { modelId: 'automatic', customInstructions: '' },
  transfer_matching: { modelId: 'automatic', customInstructions: '' },
};

type AiModelRow = {
  id: string;
  user_id: number;
  provider: string;
  name: string;
  model: string;
  api_key_enc: string | null;
  is_default: boolean;
  last_tested_at: Date | null;
  last_test_ok: boolean | null;
  created_at: Date;
  updated_at: Date;
};

export type AiModelPublic = {
  id: string;
  provider: AiProvider;
  name: string;
  model: string;
  isDefault: boolean;
  hasApiKey: boolean;
  apiKeyHint: string | null;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  createdAt: string;
  updatedAt: string;
};

export type McpConnectorPublic = {
  id: string;
  appName: string;
  permission: string;
  createdAt: string;
};

function secretKey(): Buffer {
  const raw =
    process.env.AI_KEY_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.AUTH_SECRET ||
    'checkout-dev-ai-key-secret';
  return createHash('sha256').update(raw).digest();
}

function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decryptSecret(packed: string): string {
  const parts = packed.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted key format');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const data = Buffer.from(parts[3], 'base64');
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function hintFromKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

function asProvider(raw: unknown): AiProvider {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if ((PROVIDERS as readonly string[]).includes(s)) return s as AiProvider;
  return 'openai';
}

function normalizeFeatures(raw: unknown): AiFeaturesState {
  const base: AiFeaturesState = structuredClone(DEFAULT_FEATURES);
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;
  for (const id of AI_FEATURE_IDS) {
    const item = obj[id];
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const modelIdRaw = row.modelId;
    let modelId: string | null = null;
    if (modelIdRaw === null || modelIdRaw === undefined || modelIdRaw === '') {
      modelId = null;
    } else {
      modelId = String(modelIdRaw).trim().slice(0, 64) || null;
    }
    const instructions = String(row.customInstructions ?? '').slice(0, 2000);
    base[id] = { modelId, customInstructions: instructions };
  }
  return base;
}

async function ensureAiTables(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.AppUserAiModels', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.AppUserAiModels (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_AppUserAiModels_id DEFAULT NEWSEQUENTIALID(),
        user_id INT NOT NULL,
        provider NVARCHAR(32) NOT NULL,
        name NVARCHAR(128) NOT NULL,
        model NVARCHAR(128) NOT NULL,
        api_key_enc NVARCHAR(MAX) NULL,
        is_default BIT NOT NULL CONSTRAINT DF_AppUserAiModels_default DEFAULT 0,
        last_tested_at DATETIME2 NULL,
        last_test_ok BIT NULL,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_AppUserAiModels_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_AppUserAiModels_updated DEFAULT SYSDATETIME(),
        CONSTRAINT PK_AppUserAiModels PRIMARY KEY (id)
      );
      CREATE INDEX IX_AppUserAiModels_user ON dbo.AppUserAiModels (user_id);
    END;

    IF OBJECT_ID(N'dbo.AppUserMcpConnectors', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.AppUserMcpConnectors (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_AppUserMcpConnectors_id DEFAULT NEWSEQUENTIALID(),
        user_id INT NOT NULL,
        app_name NVARCHAR(128) NOT NULL,
        permission NVARCHAR(64) NOT NULL CONSTRAINT DF_AppUserMcpConnectors_perm DEFAULT N'read',
        created_at DATETIME2 NOT NULL CONSTRAINT DF_AppUserMcpConnectors_created DEFAULT SYSDATETIME(),
        CONSTRAINT PK_AppUserMcpConnectors PRIMARY KEY (id)
      );
      CREATE INDEX IX_AppUserMcpConnectors_user ON dbo.AppUserMcpConnectors (user_id);
    END;
  `);

  // Feature prefs live in UserSettings JSON under key "ai"
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.UserSettings', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.UserSettings (
        userId INT NOT NULL,
        settings NVARCHAR(MAX) NOT NULL CONSTRAINT DF_UserSettings_settings_ai DEFAULT N'{}',
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_UserSettings_created_ai DEFAULT SYSDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_UserSettings_updated_ai DEFAULT SYSDATETIME(),
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_UserSettings_id_ai DEFAULT NEWSEQUENTIALID(),
        CONSTRAINT PK_UserSettings_ai PRIMARY KEY (userId)
      );
    END
  `);
}

function asBit(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (Buffer.isBuffer(raw)) return raw.length > 0 && raw[0] !== 0;
  if (raw === 'true' || raw === '1') return true;
  return false;
}

function toPublicModel(row: AiModelRow): AiModelPublic {
  let apiKeyHint: string | null = null;
  let hasApiKey = false;
  if (row.api_key_enc) {
    hasApiKey = true;
    try {
      apiKeyHint = hintFromKey(decryptSecret(String(row.api_key_enc)));
    } catch {
      apiKeyHint = '••••';
    }
  }
  return {
    id: String(row.id),
    provider: asProvider(row.provider),
    name: String(row.name || ''),
    model: String(row.model || ''),
    isDefault: asBit(row.is_default),
    hasApiKey,
    apiKeyHint,
    lastTestedAt: row.last_tested_at ? new Date(row.last_tested_at).toISOString() : null,
    lastTestOk: row.last_test_ok == null ? null : asBit(row.last_test_ok),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function loadSettingsJson(
  pool: sql.ConnectionPool,
  userId: number
): Promise<Record<string, unknown>> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT settings FROM dbo.UserSettings WHERE userId = @userId
  `);
  const raw = result.recordset?.[0]?.settings;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function saveSettingsJson(
  pool: sql.ConnectionPool,
  userId: number,
  settings: Record<string, unknown>
): Promise<void> {
  const json = JSON.stringify(settings);
  await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('settings', sql.NVarChar(sql.MAX), json).query(`
      MERGE dbo.UserSettings AS target
      USING (SELECT @userId AS userId) AS source
        ON target.userId = source.userId
      WHEN MATCHED THEN UPDATE SET
        settings = @settings,
        updatedAt = SYSDATETIME()
      WHEN NOT MATCHED THEN INSERT (userId, settings, createdAt, updatedAt)
        VALUES (@userId, @settings, SYSDATETIME(), SYSDATETIME());
    `);
}

async function listModels(pool: sql.ConnectionPool, userId: number): Promise<AiModelPublic[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, user_id, provider, name, model, api_key_enc, is_default,
           last_tested_at, last_test_ok, created_at, updated_at
    FROM dbo.AppUserAiModels
    WHERE user_id = @userId
    ORDER BY is_default DESC, created_at ASC
  `);
  return (result.recordset as AiModelRow[]).map(toPublicModel);
}

async function getModelRow(
  pool: sql.ConnectionPool,
  userId: number,
  id: string
): Promise<AiModelRow | null> {
  const result = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('id', sql.NVarChar(64), id).query(`
      SELECT id, user_id, provider, name, model, api_key_enc, is_default,
             last_tested_at, last_test_ok, created_at, updated_at
      FROM dbo.AppUserAiModels
      WHERE user_id = @userId AND CONVERT(NVARCHAR(64), id) = @id
    `);
  return (result.recordset?.[0] as AiModelRow) || null;
}

async function clearDefault(pool: sql.ConnectionPool, userId: number): Promise<void> {
  await pool.request().input('userId', sql.Int, userId).query(`
    UPDATE dbo.AppUserAiModels SET is_default = 0, updated_at = SYSDATETIME()
    WHERE user_id = @userId AND is_default = 1
  `);
}

async function listConnectors(
  pool: sql.ConnectionPool,
  userId: number
): Promise<McpConnectorPublic[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, app_name, permission, created_at
    FROM dbo.AppUserMcpConnectors
    WHERE user_id = @userId
    ORDER BY created_at DESC
  `);
  return (result.recordset || []).map((row: Record<string, unknown>) => ({
    id: String(row.id),
    appName: String(row.app_name || ''),
    permission: String(row.permission || 'read'),
    createdAt: new Date(String(row.created_at)).toISOString(),
  }));
}

async function testProviderConnection(
  provider: AiProvider,
  apiKey: string,
  model: string
): Promise<{ ok: boolean; message: string }> {
  const key = apiKey.trim();
  if (!key && provider !== 'local') {
    return { ok: false, message: 'API key is required.' };
  }

  try {
    if (provider === 'openai' || provider === 'openrouter') {
      const base =
        provider === 'openrouter' ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1';
      const res = await fetch(`${base}/models`, {
        headers: {
          Authorization: `Bearer ${key}`,
          ...(provider === 'openrouter' ? { 'HTTP-Referer': 'https://checkout.pe' } : {}),
        },
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return {
          ok: false,
          message: `Provider returned ${res.status}${body ? `: ${body.slice(0, 120)}` : ''}`,
        };
      }
      return { ok: true, message: 'Connection successful.' };
    }

    if (provider === 'anthropic') {
      const res = await fetch('https://api.anthropic.com/v1/models', {
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
        },
      });
      if (!res.ok) {
        return { ok: false, message: `Provider returned ${res.status}` };
      }
      return { ok: true, message: 'Connection successful.' };
    }

    if (provider === 'google') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`;
      const res = await fetch(url);
      if (!res.ok) {
        return { ok: false, message: `Provider returned ${res.status}` };
      }
      return { ok: true, message: 'Connection successful.' };
    }

    // local — accept any non-empty model name
    if (!model.trim()) {
      return { ok: false, message: 'Model name is required for local providers.' };
    }
    return { ok: true, message: 'Local model saved. Connectivity not verified.' };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Connection test failed.',
    };
  }
}

function mcpUrlFromRequest(req: Request): string {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0];
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000');
  return `${proto}://${host}/mcp`;
}

export function registerAiSettingsRoutes(app: Express) {
  app.get('/api/ai/settings', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureAiTables(pool);
      const [models, connectors, all] = await Promise.all([
        listModels(pool, user.id),
        listConnectors(pool, user.id),
        loadSettingsJson(pool, user.id),
      ]);
      const aiBlock =
        all.ai && typeof all.ai === 'object' ? (all.ai as Record<string, unknown>) : {};
      const features = normalizeFeatures(aiBlock.features);
      return res.json({
        ok: true,
        models,
        features,
        connectors,
        mcpUrl: mcpUrlFromRequest(req),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load AI settings.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/ai/features', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const features = normalizeFeatures(req.body?.features ?? req.body);
      const pool = await getPool();
      await ensureAiTables(pool);
      const all = await loadSettingsJson(pool, user.id);
      const prevAi =
        all.ai && typeof all.ai === 'object' ? (all.ai as Record<string, unknown>) : {};
      const next = { ...all, ai: { ...prevAi, features } };
      await saveSettingsJson(pool, user.id, next);
      return res.json({ ok: true, features });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save AI features.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/ai/models', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const body = req.body || {};
      const provider = asProvider(body.provider);
      const name = String(body.name || '').trim().slice(0, 128);
      const modelId = String(body.model || '').trim().slice(0, 128);
      const apiKey = String(body.apiKey || '').trim();
      const makeDefault = Boolean(body.isDefault);

      if (!name) return res.status(400).json({ ok: false, message: 'Name is required.' });
      if (!modelId) return res.status(400).json({ ok: false, message: 'Model is required.' });
      if (provider !== 'local' && !apiKey) {
        return res.status(400).json({ ok: false, message: 'API key is required.' });
      }

      const pool = await getPool();
      await ensureAiTables(pool);

      const existing = await listModels(pool, user.id);
      const shouldDefault = makeDefault || existing.length === 0;
      if (shouldDefault) await clearDefault(pool, user.id);

      const idStr = randomUUID();
      const enc = apiKey ? encryptSecret(apiKey) : null;
      const insert = await pool
        .request()
        .input('id', sql.UniqueIdentifier, idStr)
        .input('userId', sql.Int, user.id)
        .input('provider', sql.NVarChar(32), provider)
        .input('displayName', sql.NVarChar(128), name)
        .input('modelId', sql.NVarChar(128), modelId)
        .input('apiKeyEnc', sql.NVarChar(sql.MAX), enc)
        .input('isDefault', sql.Bit, shouldDefault).query(`
          INSERT INTO dbo.AppUserAiModels
            (id, user_id, provider, [name], [model], api_key_enc, is_default, created_at, updated_at)
          OUTPUT
            INSERTED.id, INSERTED.user_id, INSERTED.provider, INSERTED.[name], INSERTED.[model],
            INSERTED.api_key_enc, INSERTED.is_default, INSERTED.last_tested_at, INSERTED.last_test_ok,
            INSERTED.created_at, INSERTED.updated_at
          VALUES
            (@id, @userId, @provider, @displayName, @modelId, @apiKeyEnc, @isDefault, SYSDATETIME(), SYSDATETIME())
        `);

      const created = (insert.recordset?.[0] as AiModelRow) || (await getModelRow(pool, user.id, idStr));
      if (!created) {
        return res.status(500).json({ ok: false, message: 'Model was saved but could not be loaded.' });
      }
      return res.json({ ok: true, model: toPublicModel(created) });
    } catch (error) {
      console.error('[ai] add model failed', error);
      const message = error instanceof Error ? error.message : 'Unable to add AI model.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/ai/models/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = String(req.params.id || '');
      const body = req.body || {};
      const pool = await getPool();
      await ensureAiTables(pool);
      const existing = await getModelRow(pool, user.id, id);
      if (!existing) return res.status(404).json({ ok: false, message: 'Model not found.' });

      const provider = body.provider != null ? asProvider(body.provider) : asProvider(existing.provider);
      const name =
        body.name != null
          ? String(body.name).trim().slice(0, 128)
          : String(existing.name || '');
      const modelId =
        body.model != null
          ? String(body.model).trim().slice(0, 128)
          : String(existing.model || '');
      if (!name) return res.status(400).json({ ok: false, message: 'Name is required.' });
      if (!modelId) return res.status(400).json({ ok: false, message: 'Model is required.' });

      let apiKeyEnc = existing.api_key_enc;
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
        apiKeyEnc = encryptSecret(body.apiKey.trim());
      }

      if (body.isDefault === true) {
        await clearDefault(pool, user.id);
      }

      const isDefault =
        body.isDefault === true ? true : body.isDefault === false ? false : Boolean(existing.is_default);

      await pool
        .request()
        .input('id', sql.NVarChar(64), id)
        .input('userId', sql.Int, user.id)
        .input('provider', sql.NVarChar(32), provider)
        .input('displayName', sql.NVarChar(128), name)
        .input('modelId', sql.NVarChar(128), modelId)
        .input('apiKeyEnc', sql.NVarChar(sql.MAX), apiKeyEnc)
        .input('isDefault', sql.Bit, isDefault).query(`
          UPDATE dbo.AppUserAiModels
          SET provider = @provider,
              [name] = @displayName,
              [model] = @modelId,
              api_key_enc = @apiKeyEnc,
              is_default = @isDefault,
              updated_at = SYSDATETIME()
          WHERE user_id = @userId AND CONVERT(NVARCHAR(64), id) = @id
        `);

      const updated = await getModelRow(pool, user.id, id);
      if (!updated) {
        return res.status(500).json({ ok: false, message: 'Model was updated but could not be loaded.' });
      }
      return res.json({ ok: true, model: toPublicModel(updated) });
    } catch (error) {
      console.error('[ai] update model failed', error);
      const message = error instanceof Error ? error.message : 'Unable to update AI model.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/ai/models/:id/duplicate', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = String(req.params.id || '');
      const pool = await getPool();
      await ensureAiTables(pool);
      const existing = await getModelRow(pool, user.id, id);
      if (!existing) return res.status(404).json({ ok: false, message: 'Model not found.' });

      const idStr = randomUUID();
      const copyName = `${String(existing.name || 'Model')} (copy)`.slice(0, 128);
      const insert = await pool
        .request()
        .input('id', sql.UniqueIdentifier, idStr)
        .input('userId', sql.Int, user.id)
        .input('provider', sql.NVarChar(32), existing.provider)
        .input('displayName', sql.NVarChar(128), copyName)
        .input('modelId', sql.NVarChar(128), existing.model)
        .input('apiKeyEnc', sql.NVarChar(sql.MAX), existing.api_key_enc)
        .input('isDefault', sql.Bit, false).query(`
          INSERT INTO dbo.AppUserAiModels
            (id, user_id, provider, [name], [model], api_key_enc, is_default, created_at, updated_at)
          OUTPUT
            INSERTED.id, INSERTED.user_id, INSERTED.provider, INSERTED.[name], INSERTED.[model],
            INSERTED.api_key_enc, INSERTED.is_default, INSERTED.last_tested_at, INSERTED.last_test_ok,
            INSERTED.created_at, INSERTED.updated_at
          VALUES
            (@id, @userId, @provider, @displayName, @modelId, @apiKeyEnc, @isDefault, SYSDATETIME(), SYSDATETIME())
        `);

      const created = (insert.recordset?.[0] as AiModelRow) || (await getModelRow(pool, user.id, idStr));
      if (!created) {
        return res.status(500).json({ ok: false, message: 'Model was duplicated but could not be loaded.' });
      }
      return res.json({ ok: true, model: toPublicModel(created) });
    } catch (error) {
      console.error('[ai] duplicate model failed', error);
      const message = error instanceof Error ? error.message : 'Unable to duplicate AI model.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/ai/models/:id/test', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = String(req.params.id || '');
      const pool = await getPool();
      await ensureAiTables(pool);
      const existing = await getModelRow(pool, user.id, id);
      if (!existing) return res.status(404).json({ ok: false, message: 'Model not found.' });

      let apiKey = '';
      if (typeof req.body?.apiKey === 'string' && req.body.apiKey.trim()) {
        apiKey = req.body.apiKey.trim();
      } else if (existing.api_key_enc) {
        apiKey = decryptSecret(existing.api_key_enc);
      }

      const result = await testProviderConnection(
        asProvider(existing.provider),
        apiKey,
        String(existing.model || '')
      );

      await pool
        .request()
        .input('id', sql.NVarChar(64), id)
        .input('userId', sql.Int, user.id)
        .input('ok', sql.Bit, result.ok).query(`
          UPDATE dbo.AppUserAiModels
          SET last_tested_at = SYSDATETIME(),
              last_test_ok = @ok,
              updated_at = SYSDATETIME()
          WHERE user_id = @userId AND CONVERT(NVARCHAR(64), id) = @id
        `);

      return res.json({ ok: result.ok, message: result.message });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Connection test failed.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/ai/test-connection', requireAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const provider = asProvider(body.provider);
      const apiKey = String(body.apiKey || '').trim();
      const model = String(body.model || '').trim();
      const result = await testProviderConnection(provider, apiKey, model);
      return res.json({ ok: result.ok, message: result.message });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Connection test failed.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/ai/models/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = String(req.params.id || '');
      const pool = await getPool();
      await ensureAiTables(pool);
      const existing = await getModelRow(pool, user.id, id);
      if (!existing) return res.status(404).json({ ok: false, message: 'Model not found.' });

      await pool
        .request()
        .input('id', sql.NVarChar(64), id)
        .input('userId', sql.Int, user.id).query(`
          DELETE FROM dbo.AppUserAiModels
          WHERE user_id = @userId AND CONVERT(NVARCHAR(64), id) = @id
        `);

      if (existing.is_default) {
        const remaining = await listModels(pool, user.id);
        if (remaining[0]) {
          await pool
            .request()
            .input('id', sql.NVarChar(64), remaining[0].id)
            .input('userId', sql.Int, user.id).query(`
              UPDATE dbo.AppUserAiModels
              SET is_default = 1, updated_at = SYSDATETIME()
              WHERE user_id = @userId AND CONVERT(NVARCHAR(64), id) = @id
            `);
        }
      }

      // Clear feature assignments pointing at removed model
      const all = await loadSettingsJson(pool, user.id);
      const aiBlock =
        all.ai && typeof all.ai === 'object' ? (all.ai as Record<string, unknown>) : {};
      const features = normalizeFeatures(aiBlock.features);
      let changed = false;
      for (const fid of AI_FEATURE_IDS) {
        if (features[fid].modelId === id) {
          features[fid].modelId = 'automatic';
          changed = true;
        }
      }
      if (changed) {
        await saveSettingsJson(pool, user.id, { ...all, ai: { ...aiBlock, features } });
      }

      return res.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to remove AI model.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/ai/connectors/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = String(req.params.id || '');
      const pool = await getPool();
      await ensureAiTables(pool);
      await pool
        .request()
        .input('id', sql.NVarChar(64), id)
        .input('userId', sql.Int, user.id).query(`
          DELETE FROM dbo.AppUserMcpConnectors
          WHERE user_id = @userId AND CONVERT(NVARCHAR(64), id) = @id
        `);
      return res.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to revoke connector.';
      return res.status(500).json({ ok: false, message });
    }
  });

  // Lightweight MCP discovery stub (authorization flow can be expanded later)
  app.get('/mcp', (_req, res) => {
    res.json({
      name: 'CheckOut',
      version: '1.0.0',
      description: 'CheckOut MCP endpoint. Connect an AI assistant from Settings → AI → Connectors.',
      protocol: 'mcp',
    });
  });
}
