import sql from 'mssql';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import { ensureTenantUserManagementTables } from './tenantUserManagement.js';
import { ensureWebsiteCmsTables } from './websiteCms.js';
import { isPlatformSuperAdminSession } from './lib/platformSuperAdmin.js';

const SETTING_KEY = 'help_center';
const VALID_TOPIC_IDS = new Set([
  'getting-started',
  'applications',
  'agents',
  'dashboards',
  'apis',
  'datasources',
  'automations',
  'marketplace',
  'pricing',
  'account',
]);

const parseJson = (raw) => {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
};

function normalizeImageUrl(value) {
  const url = String(value || '').trim();
  if (!url) return undefined;
  if (url.startsWith('data:image/') && url.length <= 2_500_000) return url;
  if (/^https?:\/\//i.test(url) && url.length <= 2048) return url;
  if (url.startsWith('/help-center/') && url.length <= 512) return url;
  return undefined;
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return undefined;
  const items = value.map((item) => String(item || '').trim()).filter(Boolean);
  return items.length ? items : undefined;
}

function normalizeGuideStep(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const heading = String(raw.heading || '').trim();
  const description = String(raw.description || '').trim();
  if (!heading || !description) return null;
  const id = String(raw.id || `guide-${index + 1}`).trim();
  const bullets = normalizeStringArray(raw.bullets);
  const imageUrl = normalizeImageUrl(raw.imageUrl);
  return {
    id,
    heading,
    description,
    ...(bullets ? { bullets } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };
}

function normalizeFaq(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const question = String(raw.question || '').trim();
  const answer = String(raw.answer || '').trim();
  if (!question || !answer) return null;
  const id = String(raw.id || `faq-${index + 1}`).trim();
  const imageUrl = normalizeImageUrl(raw.imageUrl);
  return {
    id,
    question,
    answer,
    ...(imageUrl ? { imageUrl } : {}),
  };
}

function normalizeTopic(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().toLowerCase();
  if (!VALID_TOPIC_IDS.has(id)) return null;
  const label = String(raw.label || '').trim();
  const summary = String(raw.summary || '').trim();
  const summaryImageUrl = normalizeImageUrl(raw.summaryImageUrl);
  const guideStepsRaw = Array.isArray(raw.guideSteps) ? raw.guideSteps : [];
  const guideSteps = guideStepsRaw.map(normalizeGuideStep).filter(Boolean);
  const faqsRaw = Array.isArray(raw.faqs) ? raw.faqs : [];
  const faqs = faqsRaw.map(normalizeFaq).filter(Boolean);
  if (!label || !summary || !faqs.length) return null;
  return {
    id,
    label,
    summary,
    ...(summaryImageUrl ? { summaryImageUrl } : {}),
    ...(Array.isArray(raw.guideSteps) ? { guideSteps } : {}),
    faqs,
  };
}

function normalizeTopicsPayload(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const normalized = normalizeTopic(item);
      if (normalized) out[normalized.id] = normalized;
    }
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    const topicId = String(key || '').trim().toLowerCase();
    if (!VALID_TOPIC_IDS.has(topicId)) continue;
    const withId = value && typeof value === 'object' ? { ...value, id: topicId } : null;
    const normalized = normalizeTopic(withId);
    if (normalized) out[topicId] = normalized;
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

/** GET /api/platform/help-center — help content from MSSQL (dbo.website_settings) */
export const getHelpCenter = async (req, res) => {
  let pool;
  try {
    pool = await connectToControlSqlServer();
    const { topics, updatedAt } = await readStoredTopics(pool);
    return res.json({ ok: true, topics, updatedAt });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load help center content.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** PUT /api/platform/help-center — super-admin saves topics (text + images) to MSSQL */
export const saveHelpCenter = async (req, res) => {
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
    const message = error instanceof Error ? error.message : 'Unable to save help center content.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
