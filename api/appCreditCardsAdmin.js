import crypto from 'crypto';
import express, { Router } from 'express';
import cors from 'cors';
import sql from 'mssql';
import { getPool as getCheckoutPool } from './checkoutCms/db/pool.js';
import { loadApiEndpointsConfig, resolveLocalListenConfig } from '../config/apiEndpoints.js';

/** Credit card catalog managed in CheckOut Admin (checkout.dbo.app_credit_card). */

export const PUBLIC_CREDIT_CARDS_PATH = '/api/public/credit-cards';
const IMAGE_PATH = `${PUBLIC_CREDIT_CARDS_PATH}/images/`;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_SECTIONS = 40;
const MAX_CONTENT_CHARS = 100_000;

const DEFAULT_SECTIONS = [
  ['features', 'Card Features'],
  ['benefits', 'Benefits'],
  ['reward-points', 'Reward Points'],
  ['fees-and-charges', 'Fees and Charges'],
  ['eligibility', 'Eligibility'],
  ['documents', 'Documents'],
  ['faqs', 'Credit Card FAQs'],
];

class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function requireSignedIn(req, res) {
  const email = String(req.context?.email || '').trim().toLowerCase();
  if (!email) {
    res.status(401).json({ ok: false, message: 'Sign in required.' });
    return null;
  }
  return email;
}

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

function text(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

/* ---------- HTML sanitizing: output is rebuilt from an allowlist ---------- */

const ALLOWED_TAGS = new Set([
  'p', 'br', 'div', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'strike',
  'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'a', 'blockquote', 'font',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
]);
const DROP_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math', 'textarea', 'title']);
const ALLOWED_STYLES = new Set(['text-align', 'font-weight', 'font-style', 'font-size', 'font-family', 'text-decoration', 'text-decoration-line']);

const escapeAttr = (v) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeText = (v) => v.replace(/</g, '&lt;').replace(/>/g, '&gt;');

function decodeEntities(v) {
  return v
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function parseAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(raw))) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function cleanStyle(style) {
  return String(style || '')
    .split(';')
    .map((decl) => {
      const i = decl.indexOf(':');
      if (i < 0) return '';
      const prop = decl.slice(0, i).trim().toLowerCase();
      const val = decl.slice(i + 1).trim();
      if (!ALLOWED_STYLES.has(prop) || !/^[\w\s.,%'"-]+$/.test(val)) return '';
      return `${prop}: ${val}`;
    })
    .filter(Boolean)
    .join('; ');
}

export function sanitizeCreditCardHtml(input) {
  const html = String(input ?? '').slice(0, MAX_CONTENT_CHARS).replace(/<!--[\s\S]*?(-->|$)/g, '');
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
  const stack = [];
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(html))) {
    out += escapeText(html.slice(last, m.index));
    last = re.lastIndex;
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (!closing && DROP_CONTENT.has(tag)) {
      const end = new RegExp(`</${tag}\\s*>`, 'ig');
      end.lastIndex = last;
      const found = end.exec(html);
      last = found ? end.lastIndex : html.length;
      re.lastIndex = last;
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) continue;
    if (tag === 'br') {
      if (!closing) out += '<br>';
      continue;
    }
    if (closing) {
      const idx = stack.lastIndexOf(tag);
      if (idx < 0) continue;
      while (stack.length > idx) out += `</${stack.pop()}>`;
      continue;
    }
    const attrs = parseAttrs(m[3]);
    let extra = '';
    const style = cleanStyle(attrs.style);
    if (style) extra += ` style="${escapeAttr(style)}"`;
    if (tag === 'a') {
      const href = String(attrs.href || '').trim();
      if (/^(https?:\/\/|mailto:|tel:)/i.test(href)) {
        extra += ` href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer"`;
      }
    }
    if (tag === 'font') {
      if (/^[1-7]$/.test(attrs.size || '')) extra += ` size="${attrs.size}"`;
      if (/^[\w\s,'"-]+$/.test(attrs.face || '')) extra += ` face="${escapeAttr(attrs.face)}"`;
    }
    out += `<${tag}${extra}>`;
    stack.push(tag);
  }
  out += escapeText(html.slice(last));
  while (stack.length) out += `</${stack.pop()}>`;
  return htmlToText(out) ? out.trim() : '';
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<(br|\/(p|div|li|h[1-4]|tr|td|th|blockquote))>/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ---------- Storage ---------- */

let tablesReady = null;
function ensureTables(pool) {
  if (!tablesReady) {
    tablesReady = pool
      .request()
      .query(`
        IF OBJECT_ID(N'dbo.app_credit_card', N'U') IS NULL
        BEGIN
          CREATE TABLE dbo.app_credit_card (
            id INT IDENTITY(1,1) PRIMARY KEY,
            slug NVARCHAR(140) NOT NULL,
            bank_name NVARCHAR(160) NOT NULL,
            card_name NVARCHAR(160) NOT NULL,
            tagline NVARCHAR(300) NULL,
            image_ref NVARCHAR(1000) NULL,
            sections_json NVARCHAR(MAX) NULL,
            is_active BIT NOT NULL CONSTRAINT DF_app_credit_card_active DEFAULT 1,
            created_at DATETIME2 NOT NULL CONSTRAINT DF_app_credit_card_created DEFAULT SYSUTCDATETIME(),
            updated_at DATETIME2 NOT NULL CONSTRAINT DF_app_credit_card_updated DEFAULT SYSUTCDATETIME()
          );
          CREATE UNIQUE INDEX UX_app_credit_card_slug ON dbo.app_credit_card(slug);
        END
        IF COL_LENGTH(N'dbo.app_credit_card', N'is_active') IS NULL
          ALTER TABLE dbo.app_credit_card ADD is_active BIT NOT NULL CONSTRAINT DF_app_credit_card_active DEFAULT 1;
        IF OBJECT_ID(N'dbo.app_credit_card_image', N'U') IS NULL
        BEGIN
          CREATE TABLE dbo.app_credit_card_image (
            id VARCHAR(36) NOT NULL PRIMARY KEY,
            card_id INT NOT NULL CONSTRAINT FK_app_credit_card_image_card
              REFERENCES dbo.app_credit_card(id) ON DELETE CASCADE,
            mime_type VARCHAR(40) NOT NULL,
            data VARBINARY(MAX) NOT NULL,
            created_at DATETIME2 NOT NULL CONSTRAINT DF_app_credit_card_image_created DEFAULT SYSUTCDATETIME()
          );
          CREATE INDEX idx_app_credit_card_image_card ON dbo.app_credit_card_image(card_id);
        END
      `)
      .catch((error) => {
        tablesReady = null;
        throw error;
      });
  }
  return tablesReady;
}

async function db() {
  const pool = await getCheckoutPool();
  await ensureTables(pool);
  return pool;
}

const COLUMNS = 'id, slug, bank_name, card_name, tagline, image_ref, sections_json, is_active, created_at, updated_at';

function parseSections(json) {
  try {
    const list = JSON.parse(json || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function mapCard(row) {
  return {
    id: Number(row.id),
    slug: String(row.slug),
    bankName: String(row.bank_name || ''),
    cardName: String(row.card_name || ''),
    tagline: String(row.tagline || ''),
    imageUrl: String(row.image_ref || ''),
    sections: parseSections(row.sections_json),
    isActive: row.is_active === true || row.is_active === 1,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function findCard(pool, id) {
  const result = await pool.request().input('id', sql.Int, id).query(`SELECT ${COLUMNS} FROM dbo.app_credit_card WHERE id = @id`);
  const row = result.recordset?.[0];
  if (!row) throw new InputError('Credit card not found.', 404);
  return mapCard(row);
}

async function queryCards(pool, { enabledOnly = false } = {}) {
  const result = await pool.request().query(`
    SELECT ${COLUMNS} FROM dbo.app_credit_card
    ${enabledOnly ? 'WHERE is_active = 1' : ''}
    ORDER BY created_at DESC, id DESC
  `);
  return (result.recordset || []).map(mapCard);
}

function sniffMime(buf) {
  if (buf.length < 12) return '';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return '';
}

/** Accepts a data URL (new upload), a stored image path, or an external http(s) URL. */
function resolveImage(value, uploads) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('data:')) {
    const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
    if (!m) throw new InputError('Invalid image data.');
    const data = Buffer.from(m[1], 'base64');
    if (data.length > MAX_IMAGE_BYTES) throw new InputError('Image must be 3 MB or smaller.');
    const mime = sniffMime(data);
    if (!mime) throw new InputError('Use a PNG, JPG, WebP or GIF image.');
    const id = crypto.randomUUID();
    uploads.push({ id, mime, data });
    return `${IMAGE_PATH}${id}`;
  }
  if (raw.startsWith(IMAGE_PATH) && /^[0-9a-f-]{36}$/.test(raw.slice(IMAGE_PATH.length))) return raw;
  if (raw.length <= 1000 && /^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).href;
    } catch {
      /* fall through */
    }
  }
  throw new InputError('Image URL must start with http:// or https://.');
}

function readBasics(body, uploads) {
  const bankName = text(body?.bankName, 160);
  const cardName = text(body?.cardName, 160);
  if (!bankName) throw new InputError('Bank name is required.');
  if (!cardName) throw new InputError('Card name is required.');
  return {
    bankName,
    cardName,
    tagline: text(body?.tagline, 300),
    imageUrl: resolveImage(body?.imageUrl, uploads),
  };
}

function readSections(list, uploads) {
  if (!Array.isArray(list)) throw new InputError('Sections must be a list.');
  if (list.length > MAX_SECTIONS) throw new InputError(`A card can have at most ${MAX_SECTIONS} sections.`);
  const ids = new Set();
  const keys = new Set();
  return list.map((s) => {
    const title = text(s?.title, 120);
    if (!title) throw new InputError('Every section needs a title.');
    let id = text(s?.id, 64).replace(/[^\w-]/g, '');
    if (!id || ids.has(id)) id = crypto.randomUUID();
    ids.add(id);
    const base = slugify(s?.key) || slugify(title) || 'section';
    let key = base;
    for (let n = 2; keys.has(key); n++) key = `${base}-${n}`;
    keys.add(key);
    return {
      id,
      key,
      title,
      content: sanitizeCreditCardHtml(s?.content),
      imageUrl: resolveImage(s?.imageUrl, uploads),
    };
  });
}

async function inTransaction(pool, work) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const result = await work(() => new sql.Request(tx));
    await tx.commit();
    return result;
  } catch (error) {
    await tx.rollback().catch(() => {});
    throw error;
  }
}

async function syncImages(request, cardId, uploads, card) {
  for (const img of uploads) {
    await request()
      .input('id', sql.VarChar(36), img.id)
      .input('cardId', sql.Int, cardId)
      .input('mime', sql.VarChar(40), img.mime)
      .input('data', sql.VarBinary(sql.MAX), img.data)
      .query('INSERT INTO dbo.app_credit_card_image (id, card_id, mime_type, data) VALUES (@id, @cardId, @mime, @data)');
  }
  const keep = [card.imageUrl, ...card.sections.map((s) => s.imageUrl)]
    .filter((ref) => ref.startsWith(IMAGE_PATH))
    .map((ref) => ref.slice(IMAGE_PATH.length));
  const req = request().input('cardId', sql.Int, cardId);
  keep.forEach((id, i) => req.input(`k${i}`, sql.VarChar(36), id));
  const filter = keep.length ? `AND id NOT IN (${keep.map((_, i) => `@k${i}`).join(',')})` : '';
  await req.query(`DELETE FROM dbo.app_credit_card_image WHERE card_id = @cardId ${filter}`);
}

function bindCard(req, card) {
  return req
    .input('bankName', sql.NVarChar(160), card.bankName)
    .input('cardName', sql.NVarChar(160), card.cardName)
    .input('tagline', sql.NVarChar(300), card.tagline || null)
    .input('image', sql.NVarChar(1000), card.imageUrl || null)
    .input('sections', sql.NVarChar(sql.MAX), JSON.stringify(card.sections));
}

function cardIdParam(req) {
  const id = Number(req.params.cardId);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) throw new InputError('Invalid credit card id.');
  return id;
}

function fail(res, error, fallback) {
  if (error instanceof InputError) return res.status(error.status).json({ ok: false, message: error.message });
  console.error(`[credit-cards] ${fallback}`, error);
  return res.status(500).json({ ok: false, message: fallback });
}

const admin = (fallback, handler) => async (req, res) => {
  if (!requireSignedIn(req, res)) return;
  try {
    return res.json({ ok: true, ...(await handler(req, await db())) });
  } catch (error) {
    return fail(res, error, fallback);
  }
};

/* ---------- Admin CRUD ---------- */

export const listCreditCards = admin('Unable to load credit cards.', async (_req, pool) => ({
  cards: await queryCards(pool),
  apiBaseUrl: configuredPublicBase() || localApiBase(),
}));

export const createCreditCard = admin('Unable to create credit card.', async (req, pool) => {
  const uploads = [];
  const basics = readBasics(req.body, uploads);
  const sections = DEFAULT_SECTIONS.map(([key, title]) => ({ id: key, key, title, content: '', imageUrl: '' }));
  const card = { ...basics, sections };
  const nameSlug = slugify(card.cardName);
  const bankSlug = slugify(card.bankName);
  let base = nameSlug.startsWith(bankSlug) ? nameSlug : slugify(`${bankSlug} ${nameSlug}`);
  // Keep slugs distinct from numeric ids and the images route.
  if (!base || /^\d+$/.test(base) || base === 'images') base = `card-${base || Date.now()}`;
  const taken = new Set(
    (await pool.request().input('p', sql.NVarChar(140), `${base}%`).query('SELECT slug FROM dbo.app_credit_card WHERE slug LIKE @p'))
      .recordset.map((r) => r.slug)
  );
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  const id = await inTransaction(pool, async (request) => {
    const inserted = await bindCard(request(), card)
      .input('slug', sql.NVarChar(140), slug)
      .query(`
        INSERT INTO dbo.app_credit_card (slug, bank_name, card_name, tagline, image_ref, sections_json)
        OUTPUT INSERTED.id
        VALUES (@slug, @bankName, @cardName, @tagline, @image, @sections)
      `);
    const newId = Number(inserted.recordset[0].id);
    await syncImages(request, newId, uploads, card);
    return newId;
  });
  return { card: await findCard(pool, id) };
});

/** Partial update: basic fields and/or sections. The slug stays fixed so published links keep working. */
export const updateCreditCard = admin('Unable to update credit card.', async (req, pool) => {
  const id = cardIdParam(req);
  const current = await findCard(pool, id);
  const body = req.body || {};
  const uploads = [];
  const basics = readBasics({ ...current, ...body }, uploads);
  const sections = body.sections === undefined ? current.sections : readSections(body.sections, uploads);
  const card = { ...basics, sections };
  await inTransaction(pool, async (request) => {
    await bindCard(request(), card).input('id', sql.Int, id).query(`
      UPDATE dbo.app_credit_card
      SET bank_name = @bankName, card_name = @cardName, tagline = @tagline,
          image_ref = @image, sections_json = @sections, updated_at = SYSUTCDATETIME()
      WHERE id = @id
    `);
    await syncImages(request, id, uploads, card);
  });
  return { card: await findCard(pool, id) };
});

export const toggleCreditCard = admin('Unable to update credit card status.', async (req, pool) => {
  const id = cardIdParam(req);
  const result = await pool.request().input('id', sql.Int, id).query(`
    UPDATE dbo.app_credit_card
    SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END,
        updated_at = SYSUTCDATETIME()
    WHERE id = @id
  `);
  if (!result.rowsAffected?.[0]) throw new InputError('Credit card not found.', 404);
  return { card: await findCard(pool, id) };
});

export const deleteCreditCard = admin('Unable to delete credit card.', async (req, pool) => {
  const result = await pool.request().input('id', sql.Int, cardIdParam(req)).query('DELETE FROM dbo.app_credit_card WHERE id = @id');
  if (!result.rowsAffected?.[0]) throw new InputError('Credit card not found.', 404);
  return { message: 'Credit card deleted.' };
});

/* ---------- Public read-only API for any website ---------- */

function configuredPublicBase() {
  const fromEnv = String(process.env.API_PUBLIC_BASE_URL || '').trim();
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  if (process.env.NODE_ENV === 'production') {
    return String(loadApiEndpointsConfig().production?.websiteApiBaseUrl || '').replace(/\/$/, '');
  }
  return '';
}

/** In local dev the admin runs behind the Vite proxy, so advertise the API origin itself. */
function localApiBase() {
  if (process.env.NODE_ENV === 'production') return '';
  const { host, port } = resolveLocalListenConfig();
  return `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
}

function publicBase(req) {
  const configured = configuredPublicBase();
  if (configured) return configured;
  const first = (h) => String(req.headers[h] || '').split(',')[0].trim();
  const host = first('x-forwarded-host') || first('host');
  const proto = first('x-forwarded-proto') || req.protocol;
  const safeHost = /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? host : 'localhost';
  return `${proto === 'https' ? 'https' : 'http'}://${safeHost}`;
}

function toPublicCard(card, base) {
  const abs = (ref) => (ref.startsWith('/') ? `${base}${ref}` : ref || null);
  return {
    id: card.id,
    slug: card.slug,
    bankName: card.bankName,
    cardName: card.cardName,
    tagline: card.tagline,
    imageUrl: abs(card.imageUrl),
    sections: card.sections.map((s, i) => ({
      key: s.key,
      title: s.title,
      order: i + 1,
      contentHtml: s.content,
      contentText: htmlToText(s.content),
      imageUrl: abs(s.imageUrl),
    })),
    updatedAt: card.updatedAt,
  };
}

export const publicCreditCardsRouter = Router();
publicCreditCardsRouter.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], credentials: false }));
publicCreditCardsRouter.use(express.json({ limit: '32kb' }));

/** The only public credit card API. POST with {} returns every enabled card and all of its content. */
publicCreditCardsRouter.post('/', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const cards = await queryCards(await db(), { enabledOnly: true });
    const base = publicBase(req);
    return res.json({ ok: true, count: cards.length, cards: cards.map((c) => toPublicCard(c, base)) });
  } catch (error) {
    res.setHeader('Cache-Control', 'no-store');
    return fail(res, error, 'Unable to load credit cards.');
  }
});

/** Image files referenced by imageUrl in the POST response. */
publicCreditCardsRouter.get('/images/:imageId', async (req, res) => {
  try {
    const id = String(req.params.imageId);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new InputError('Image not found.', 404);
    const result = await (await db()).request().input('id', sql.VarChar(36), id)
      .query('SELECT mime_type, data FROM dbo.app_credit_card_image WHERE id = @id');
    const row = result.recordset?.[0];
    if (!row) throw new InputError('Image not found.', 404);
    res.set({
      'Content-Type': row.mime_type,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.send(row.data);
  } catch (error) {
    return fail(res, error, 'Unable to load image.');
  }
});

publicCreditCardsRouter.use((_req, res) => res.status(404).json({ ok: false, message: 'Use POST /api/public/credit-cards.' }));
