import sql from 'mssql';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import { ensureTenantUserManagementTables } from './tenantUserManagement.js';
import { ensureWebsiteCmsTables } from './websiteCms.js';
import { isPlatformSuperAdminSession } from './lib/platformSuperAdmin.js';

const SETTING_KEY = 'studio_landing_help';
const VALID_TOPICS = new Set(['application', 'agent', 'dashboard', 'api', 'datasource', 'automation']);

const parseJson = (raw) => {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
};

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return undefined;
  const items = value.map((item) => String(item || '').trim()).filter(Boolean);
  return items.length ? items : undefined;
}

function normalizeScreenshotUrl(value) {
  const url = String(value || '').trim();
  if (!url) return undefined;
  if (url.startsWith('data:image/') && url.length <= 2_500_000) return url;
  if (/^https?:\/\//i.test(url) && url.length <= 2048) return url;
  return undefined;
}

function normalizeSection(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const heading = String(raw.heading || '').trim();
  const description = String(raw.description || '').trim();
  const screenshotId = String(raw.screenshotId || '').trim();
  if (!heading || !description || !screenshotId) return null;
  const bullets = normalizeStringArray(raw.bullets);
  const screenshotUrl = normalizeScreenshotUrl(raw.screenshotUrl);
  return {
    heading,
    description,
    screenshotId,
    ...(screenshotUrl ? { screenshotUrl } : {}),
    ...(bullets ? { bullets } : {}),
  };
}

export function normalizeTopicContent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim();
  const summary = String(raw.summary || '').trim();
  const sectionsRaw = Array.isArray(raw.sections) ? raw.sections : [];
  const sections = sectionsRaw.map(normalizeSection).filter(Boolean);
  if (!title || !summary || !sections.length) return null;
  const tips = normalizeStringArray(raw.tips);
  return {
    title,
    summary,
    sections,
    ...(tips ? { tips } : {}),
  };
}

function normalizeTopicsPayload(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const topic = String(key || '').trim().toLowerCase();
    if (!VALID_TOPICS.has(topic)) continue;
    const normalized = normalizeTopicContent(value);
    if (normalized) out[topic] = normalized;
  }
  return out;
}

async function requireSuperAdminForWrite(req, res) {
  const ctx = req.context || {};
  if (!ctx.email || ctx.tenantId == null || ctx.userId == null) {
    res.status(401).json({ ok: false, message: 'Sign in required.' });
    return null;
  }
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureTenantUserManagementTables(pool);
    const rs = await pool
      .request()
      .input('tid', sql.Int, Number(ctx.tenantId))
      .input('uid', sql.Int, Number(ctx.userId))
      .query(`
        SELECT TOP 1 is_tenant_admin FROM dbo.user_profile
        WHERE id = @uid AND tenant_id = @tid
      `);
    const admin = Boolean(rs.recordset?.[0]?.is_tenant_admin);
    if (!isPlatformSuperAdminSession(ctx.email, admin)) {
      await closeControlSqlServer(pool);
      res.status(403).json({ ok: false, message: 'Platform super-admin access required.' });
      return null;
    }
    return { ctx, pool };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to verify access.';
    if (pool) await closeControlSqlServer(pool);
    res.status(500).json({ ok: false, message });
    return null;
  }
}

async function readStoredTopics(pool) {
  await ensureWebsiteCmsTables(pool);
  const rs = await pool
    .request()
    .input('key', sql.NVarChar, SETTING_KEY)
    .query(`SELECT TOP 1 value_json, updated_at FROM dbo.website_settings WHERE setting_key = @key`);
  const row = rs.recordset?.[0];
  if (!row) return { topics: {}, updatedAt: 0 };
  const parsed = parseJson(row.value_json);
  const topics =
    parsed && typeof parsed === 'object' && parsed.topics && typeof parsed.topics === 'object'
      ? normalizeTopicsPayload(parsed.topics)
      : normalizeTopicsPayload(parsed);
  return { topics, updatedAt: Number(row.updated_at) || 0 };
}

/** GET /api/platform/studio-help — saved help overrides (public read) */
export const getStudioLandingHelp = async (req, res) => {
  let pool;
  try {
    pool = await connectToControlSqlServer();
    const { topics, updatedAt } = await readStoredTopics(pool);
    return res.json({ ok: true, topics, updatedAt });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load studio help content.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** PUT /api/platform/studio-help — super-admin saves all topic overrides */
export const saveStudioLandingHelp = async (req, res) => {
  const gate = await requireSuperAdminForWrite(req, res);
  if (!gate) return;
  const { ctx, pool } = gate;
  const body = req.body || {};
  const topics = normalizeTopicsPayload(body.topics);
  if (!Object.keys(topics).length) {
    await closeControlSqlServer(pool);
    return res.status(400).json({ ok: false, message: 'topics object with at least one valid topic is required.' });
  }
  try {
    const existing = await readStoredTopics(pool);
    const mergedTopics = { ...existing.topics, ...topics };
    await ensureWebsiteCmsTables(pool);
    const now = Date.now();
    const payload = JSON.stringify({
      topics: mergedTopics,
      updatedByEmail: String(ctx.email || ''),
      updatedAt: now,
    });
    await pool
      .request()
      .input('key', sql.NVarChar, SETTING_KEY)
      .input('body', sql.NVarChar(sql.MAX), payload)
      .input('updated', sql.BigInt, now)
      .query(`
        MERGE dbo.website_settings AS tgt
        USING (SELECT @key AS setting_key) AS src ON tgt.setting_key = src.setting_key
        WHEN MATCHED THEN UPDATE SET value_json = @body, updated_at = @updated
        WHEN NOT MATCHED THEN INSERT (setting_key, value_json, updated_at)
          VALUES (@key, @body, @updated);
      `);
    return res.json({ ok: true, topics: mergedTopics, updatedAt: now });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save studio help content.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
