import crypto from 'crypto';
import express, { Router } from 'express';
import cors from 'cors';
import sql from 'mssql';
import { getPool as getCheckoutPool } from './checkoutCms/db/pool.js';
import { loadApiEndpointsConfig, resolveLocalListenConfig } from '../config/apiEndpoints.js';

/** Loan catalog managed in CheckOut Admin (checkout.dbo.app_loan). */

export const PUBLIC_LOANS_PATH = '/api/public/loans';
const IMAGE_PATH = `${PUBLIC_LOANS_PATH}/images/`;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_SECTIONS = 40;
const MAX_CONTENT_CHARS = 100_000;

const DEFAULT_SECTIONS = [
  ['features', 'Loan Features'],
  ['benefits', 'Benefits'],
  ['interest-rate', 'Interest Rate'],
  ['fees-and-charges', 'Fees and Charges'],
  ['eligibility', 'Eligibility'],
  ['documents', 'Documents'],
  ['faqs', 'Loan FAQs'],
  ['calculator', 'Loan Calculator'],
];

const LOAN_TYPES = new Set(['personal', 'two-wheeler', 'car', 'business', 'consumer']);
const LENDER_TYPES = new Set(['bank', 'nbfc']);

const DEFAULT_CALCULATOR = {
  minAmount: 50000,
  maxAmount: 5000000,
  defaultAmount: 500000,
  minRate: 10.25,
  maxRate: 18,
  defaultRate: 10.5,
  defaultTenureMonths: 12,
  tenureMonths: [12, 24, 36, 60],
};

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

export function sanitizeLoanHtml(input) {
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
        IF OBJECT_ID(N'dbo.app_loan', N'U') IS NULL
        BEGIN
          CREATE TABLE dbo.app_loan (
            id INT IDENTITY(1,1) PRIMARY KEY,
            slug NVARCHAR(140) NOT NULL,
            lender_type NVARCHAR(20) NOT NULL CONSTRAINT DF_app_loan_lender_type DEFAULT N'bank',
            lender_name NVARCHAR(160) NOT NULL,
            loan_name NVARCHAR(160) NOT NULL,
            loan_type NVARCHAR(40) NOT NULL CONSTRAINT DF_app_loan_type DEFAULT N'personal',
            tagline NVARCHAR(300) NULL,
            image_ref NVARCHAR(1000) NULL,
            calculator_json NVARCHAR(MAX) NULL,
            sections_json NVARCHAR(MAX) NULL,
            is_active BIT NOT NULL CONSTRAINT DF_app_loan_active DEFAULT 1,
            created_at DATETIME2 NOT NULL CONSTRAINT DF_app_loan_created DEFAULT SYSUTCDATETIME(),
            updated_at DATETIME2 NOT NULL CONSTRAINT DF_app_loan_updated DEFAULT SYSUTCDATETIME()
          );
          CREATE UNIQUE INDEX UX_app_loan_slug ON dbo.app_loan(slug);
        END
        IF COL_LENGTH(N'dbo.app_loan', N'is_active') IS NULL
          ALTER TABLE dbo.app_loan ADD is_active BIT NOT NULL CONSTRAINT DF_app_loan_active DEFAULT 1;
        IF COL_LENGTH(N'dbo.app_loan', N'lender_type') IS NULL
          ALTER TABLE dbo.app_loan ADD lender_type NVARCHAR(20) NOT NULL CONSTRAINT DF_app_loan_lender_type DEFAULT N'bank';
        IF COL_LENGTH(N'dbo.app_loan', N'loan_type') IS NULL
          ALTER TABLE dbo.app_loan ADD loan_type NVARCHAR(40) NOT NULL CONSTRAINT DF_app_loan_type DEFAULT N'personal';
        IF COL_LENGTH(N'dbo.app_loan', N'calculator_json') IS NULL
          ALTER TABLE dbo.app_loan ADD calculator_json NVARCHAR(MAX) NULL;
        IF OBJECT_ID(N'dbo.app_loan_image', N'U') IS NULL
        BEGIN
          CREATE TABLE dbo.app_loan_image (
            id VARCHAR(36) NOT NULL PRIMARY KEY,
            loan_id INT NOT NULL CONSTRAINT FK_app_loan_image_loan
              REFERENCES dbo.app_loan(id) ON DELETE CASCADE,
            mime_type VARCHAR(40) NOT NULL,
            data VARBINARY(MAX) NOT NULL,
            created_at DATETIME2 NOT NULL CONSTRAINT DF_app_loan_image_created DEFAULT SYSUTCDATETIME()
          );
          CREATE INDEX idx_app_loan_image_loan ON dbo.app_loan_image(loan_id);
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

const COLUMNS = 'id, slug, lender_type, lender_name, loan_name, loan_type, tagline, image_ref, calculator_json, sections_json, is_active, created_at, updated_at';

function parseJson(json, fallback) {
  try {
    const value = JSON.parse(json || '');
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function parseSections(json) {
  const list = parseJson(json, []);
  return Array.isArray(list) ? list : [];
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeCalculator(input) {
  const src = input && typeof input === 'object' ? input : {};
  const tenures = Array.isArray(src.tenureMonths)
    ? src.tenureMonths.map((n) => Math.round(Number(n))).filter((n) => n >= 1 && n <= 360)
    : DEFAULT_CALCULATOR.tenureMonths;
  const unique = [...new Set(tenures.length ? tenures : DEFAULT_CALCULATOR.tenureMonths)].sort((a, b) => a - b);
  const minAmount = Math.max(1000, Math.round(numberOr(src.minAmount, DEFAULT_CALCULATOR.minAmount)));
  const maxAmount = Math.max(minAmount, Math.round(numberOr(src.maxAmount, DEFAULT_CALCULATOR.maxAmount)));
  const minRate = Math.max(0, numberOr(src.minRate, DEFAULT_CALCULATOR.minRate));
  const maxRate = Math.max(minRate, numberOr(src.maxRate, DEFAULT_CALCULATOR.maxRate));
  const defaultAmount = Math.min(maxAmount, Math.max(minAmount, Math.round(numberOr(src.defaultAmount, DEFAULT_CALCULATOR.defaultAmount))));
  const defaultRate = Math.min(maxRate, Math.max(minRate, numberOr(src.defaultRate, DEFAULT_CALCULATOR.defaultRate)));
  const defaultTenureMonths = unique.includes(Math.round(numberOr(src.defaultTenureMonths, DEFAULT_CALCULATOR.defaultTenureMonths)))
    ? Math.round(numberOr(src.defaultTenureMonths, DEFAULT_CALCULATOR.defaultTenureMonths))
    : unique[0];
  return { minAmount, maxAmount, defaultAmount, minRate, maxRate, defaultRate, defaultTenureMonths, tenureMonths: unique };
}

function mapLoan(row) {
  const lenderType = String(row.lender_type || 'bank').toLowerCase() === 'nbfc' ? 'nbfc' : 'bank';
  const loanType = LOAN_TYPES.has(String(row.loan_type || '')) ? String(row.loan_type) : 'personal';
  return {
    id: Number(row.id),
    slug: String(row.slug),
    lenderType,
    lenderName: String(row.lender_name || ''),
    bankName: String(row.lender_name || ''),
    loanName: String(row.loan_name || ''),
    loanType,
    tagline: String(row.tagline || ''),
    imageUrl: String(row.image_ref || ''),
    calculator: normalizeCalculator(parseJson(row.calculator_json, DEFAULT_CALCULATOR)),
    sections: parseSections(row.sections_json),
    isActive: row.is_active === true || row.is_active === 1,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function findLoan(pool, id) {
  const result = await pool.request().input('id', sql.Int, id).query(`SELECT ${COLUMNS} FROM dbo.app_loan WHERE id = @id`);
  const row = result.recordset?.[0];
  if (!row) throw new InputError('Loan not found.', 404);
  return mapLoan(row);
}

async function queryLoans(pool, { enabledOnly = false } = {}) {
  const result = await pool.request().query(`
    SELECT ${COLUMNS} FROM dbo.app_loan
    ${enabledOnly ? 'WHERE is_active = 1' : ''}
    ORDER BY created_at DESC, id DESC
  `);
  return (result.recordset || []).map(mapLoan);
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
  const lenderTypeRaw = String(body?.lenderType || 'bank').trim().toLowerCase();
  const lenderType = LENDER_TYPES.has(lenderTypeRaw) ? lenderTypeRaw : '';
  if (!lenderType) throw new InputError('Choose Bank or NBFC.');
  const lenderName = text(body?.lenderName ?? body?.bankName, 160);
  const loanName = text(body?.loanName ?? body?.cardName, 160);
  if (!lenderName) throw new InputError(lenderType === 'nbfc' ? 'NBFC name is required.' : 'Bank name is required.');
  if (!loanName) throw new InputError('Loan name is required.');
  const loanTypeRaw = String(body?.loanType || 'personal').trim().toLowerCase();
  const loanType = LOAN_TYPES.has(loanTypeRaw) ? loanTypeRaw : 'personal';
  return {
    lenderType,
    lenderName,
    loanName,
    loanType,
    tagline: text(body?.tagline, 300),
    imageUrl: resolveImage(body?.imageUrl, uploads),
    calculator: normalizeCalculator(body?.calculator),
  };
}

function readSections(list, uploads) {
  if (!Array.isArray(list)) throw new InputError('Sections must be a list.');
  if (list.length > MAX_SECTIONS) throw new InputError(`A loan can have at most ${MAX_SECTIONS} sections.`);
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
      content: sanitizeLoanHtml(s?.content),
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

async function syncImages(request, loanId, uploads, loan) {
  for (const img of uploads) {
    await request()
      .input('id', sql.VarChar(36), img.id)
      .input('loanId', sql.Int, loanId)
      .input('mime', sql.VarChar(40), img.mime)
      .input('data', sql.VarBinary(sql.MAX), img.data)
      .query('INSERT INTO dbo.app_loan_image (id, loan_id, mime_type, data) VALUES (@id, @loanId, @mime, @data)');
  }
  const keep = [loan.imageUrl, ...loan.sections.map((s) => s.imageUrl)]
    .filter((ref) => ref.startsWith(IMAGE_PATH))
    .map((ref) => ref.slice(IMAGE_PATH.length));
  const req = request().input('loanId', sql.Int, loanId);
  keep.forEach((id, i) => req.input(`k${i}`, sql.VarChar(36), id));
  const filter = keep.length ? `AND id NOT IN (${keep.map((_, i) => `@k${i}`).join(',')})` : '';
  await req.query(`DELETE FROM dbo.app_loan_image WHERE loan_id = @loanId ${filter}`);
}

function bindLoan(req, loan) {
  return req
    .input('lenderType', sql.NVarChar(20), loan.lenderType)
    .input('lenderName', sql.NVarChar(160), loan.lenderName)
    .input('loanName', sql.NVarChar(160), loan.loanName)
    .input('loanType', sql.NVarChar(40), loan.loanType)
    .input('tagline', sql.NVarChar(300), loan.tagline || null)
    .input('image', sql.NVarChar(1000), loan.imageUrl || null)
    .input('calculator', sql.NVarChar(sql.MAX), JSON.stringify(loan.calculator))
    .input('sections', sql.NVarChar(sql.MAX), JSON.stringify(loan.sections));
}

function loanIdParam(req) {
  const id = Number(req.params.loanId);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) throw new InputError('Invalid loan id.');
  return id;
}

function fail(res, error, fallback) {
  if (error instanceof InputError) return res.status(error.status).json({ ok: false, message: error.message });
  console.error(`[loans] ${fallback}`, error);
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

export const listLoans = admin('Unable to load loans.', async (_req, pool) => ({
  loans: await queryLoans(pool),
  apiBaseUrl: configuredPublicBase() || localApiBase(),
}));

export const createLoan = admin('Unable to create loan.', async (req, pool) => {
  const uploads = [];
  const basics = readBasics(req.body, uploads);
  const sections = DEFAULT_SECTIONS.map(([key, title]) => ({ id: key, key, title, content: '', imageUrl: '' }));
  const loan = { ...basics, sections };
  const nameSlug = slugify(loan.loanName);
  const lenderSlug = slugify(loan.lenderName);
  let base = nameSlug.startsWith(lenderSlug) ? nameSlug : slugify(`${lenderSlug} ${nameSlug}`);
  if (!base || /^\d+$/.test(base) || base === 'images') base = `loan-${base || Date.now()}`;
  const taken = new Set(
    (await pool.request().input('p', sql.NVarChar(140), `${base}%`).query('SELECT slug FROM dbo.app_loan WHERE slug LIKE @p'))
      .recordset.map((r) => r.slug)
  );
  let slug = base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  const id = await inTransaction(pool, async (request) => {
    const inserted = await bindLoan(request(), loan)
      .input('slug', sql.NVarChar(140), slug)
      .query(`
        INSERT INTO dbo.app_loan (slug, lender_type, lender_name, loan_name, loan_type, tagline, image_ref, calculator_json, sections_json)
        OUTPUT INSERTED.id
        VALUES (@slug, @lenderType, @lenderName, @loanName, @loanType, @tagline, @image, @calculator, @sections)
      `);
    const newId = Number(inserted.recordset[0].id);
    await syncImages(request, newId, uploads, loan);
    return newId;
  });
  return { loan: await findLoan(pool, id) };
});

/** Partial update: basic fields, calculator and/or sections. The slug stays fixed so published links keep working. */
export const updateLoan = admin('Unable to update loan.', async (req, pool) => {
  const id = loanIdParam(req);
  const current = await findLoan(pool, id);
  const body = req.body || {};
  const uploads = [];
  const basics = readBasics(
    {
      ...current,
      ...body,
      calculator: body.calculator === undefined ? current.calculator : body.calculator,
      loanType: body.loanType === undefined ? current.loanType : body.loanType,
    },
    uploads
  );
  const sections = body.sections === undefined ? current.sections : readSections(body.sections, uploads);
  const loan = { ...basics, sections };
  await inTransaction(pool, async (request) => {
    await bindLoan(request(), loan).input('id', sql.Int, id).query(`
      UPDATE dbo.app_loan
      SET lender_type = @lenderType, lender_name = @lenderName, loan_name = @loanName, loan_type = @loanType,
          tagline = @tagline, image_ref = @image, calculator_json = @calculator, sections_json = @sections,
          updated_at = SYSUTCDATETIME()
      WHERE id = @id
    `);
    await syncImages(request, id, uploads, loan);
  });
  return { loan: await findLoan(pool, id) };
});

export const toggleLoan = admin('Unable to update loan status.', async (req, pool) => {
  const id = loanIdParam(req);
  const result = await pool.request().input('id', sql.Int, id).query(`
    UPDATE dbo.app_loan
    SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END,
        updated_at = SYSUTCDATETIME()
    WHERE id = @id
  `);
  if (!result.rowsAffected?.[0]) throw new InputError('Loan not found.', 404);
  return { loan: await findLoan(pool, id) };
});

export const deleteLoan = admin('Unable to delete loan.', async (req, pool) => {
  const result = await pool.request().input('id', sql.Int, loanIdParam(req)).query('DELETE FROM dbo.app_loan WHERE id = @id');
  if (!result.rowsAffected?.[0]) throw new InputError('Loan not found.', 404);
  return { message: 'Loan deleted.' };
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

function toPublicLoan(loan, base) {
  const abs = (ref) => (ref.startsWith('/') ? `${base}${ref}` : ref || null);
  return {
    id: loan.id,
    slug: loan.slug,
    lenderType: loan.lenderType,
    lenderName: loan.lenderName,
    bankName: loan.lenderName,
    loanName: loan.loanName,
    loanType: loan.loanType,
    tagline: loan.tagline,
    imageUrl: abs(loan.imageUrl),
    calculator: loan.calculator,
    sections: loan.sections.map((s, i) => ({
      key: s.key,
      title: s.title,
      order: i + 1,
      contentHtml: s.content,
      contentText: htmlToText(s.content),
      imageUrl: abs(s.imageUrl),
    })),
    updatedAt: loan.updatedAt,
  };
}

export const publicLoansRouter = Router();
publicLoansRouter.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], credentials: false }));
publicLoansRouter.use(express.json({ limit: '32kb' }));

/** The only public loan API. POST with {} returns every enabled loan and all of its content. */
publicLoansRouter.post('/', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const loans = await queryLoans(await db(), { enabledOnly: true });
    const base = publicBase(req);
    return res.json({ ok: true, count: loans.length, loans: loans.map((loan) => toPublicLoan(loan, base)) });
  } catch (error) {
    res.setHeader('Cache-Control', 'no-store');
    return fail(res, error, 'Unable to load loans.');
  }
});

/** Image files referenced by imageUrl in the POST response. */
publicLoansRouter.get('/images/:imageId', async (req, res) => {
  try {
    const id = String(req.params.imageId);
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new InputError('Image not found.', 404);
    const result = await (await db()).request().input('id', sql.VarChar(36), id)
      .query('SELECT mime_type, data FROM dbo.app_loan_image WHERE id = @id');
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

publicLoansRouter.use((_req, res) => res.status(404).json({ ok: false, message: 'Use POST /api/public/loans.' }));
