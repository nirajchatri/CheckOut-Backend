import sql from 'mssql';
import { getPool as getCheckoutPool } from './checkoutCms/db/pool.js';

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
    .slice(0, 120);
}

function mapPage(row) {
  return {
    id: Number(row.id) || 0,
    title: String(row.title || ''),
    slug: String(row.slug || ''),
    summary: row.summary != null ? String(row.summary) : '',
    body: row.body != null ? String(row.body) : '',
    orderNo: Number(row.order_no) || 0,
    isActive: row.is_active === true || row.is_active === 1 || row.is_active === '1',
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function ensureAppPageTables(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_page', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_page (
        id INT IDENTITY(1,1) PRIMARY KEY,
        title NVARCHAR(200) NOT NULL,
        slug NVARCHAR(120) NOT NULL,
        summary NVARCHAR(500) NULL,
        body NVARCHAR(MAX) NULL,
        order_no INT NOT NULL CONSTRAINT DF_app_page_order DEFAULT 0,
        is_active BIT NOT NULL CONSTRAINT DF_app_page_active DEFAULT 1,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_app_page_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NULL
      );
      CREATE UNIQUE INDEX UX_app_page_slug ON dbo.app_page(slug);
      CREATE INDEX idx_app_page_order ON dbo.app_page(order_no);
    END
  `);
}

/** GET /api/checkout-app/pages */
export async function listCheckoutAppPages(req, res) {
  if (!requireSignedIn(req, res)) return;
  try {
    const pool = await getCheckoutPool();
    await ensureAppPageTables(pool);
    const result = await pool.request().query(`
      SELECT id, title, slug, summary, body, order_no, is_active, created_at, updated_at
      FROM dbo.app_page
      ORDER BY order_no ASC, id ASC
    `);
    return res.json({ ok: true, pages: (result.recordset || []).map(mapPage) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load pages.';
    return res.status(500).json({ ok: false, message });
  }
}

/** GET /api/checkout-app/pages/by-slug/:slug */
export async function getCheckoutAppPageBySlug(req, res) {
  if (!requireSignedIn(req, res)) return;
  const slug = slugify(req.params?.slug);
  if (!slug) return res.status(400).json({ ok: false, message: 'Invalid page slug.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppPageTables(pool);
    const result = await pool.request().input('slug', sql.NVarChar, slug).query(`
      SELECT TOP 1 id, title, slug, summary, body, order_no, is_active, created_at, updated_at
      FROM dbo.app_page
      WHERE slug = @slug
    `);
    const row = result.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'Page not found.' });
    return res.json({ ok: true, page: mapPage(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load page.';
    return res.status(500).json({ ok: false, message });
  }
}

/** POST /api/checkout-app/pages */
export async function createCheckoutAppPage(req, res) {
  if (!requireSignedIn(req, res)) return;
  const title = String(req.body?.title ?? '').trim();
  if (!title) return res.status(400).json({ ok: false, message: 'Page title is required.' });
  const slug = slugify(req.body?.slug || title);
  if (!slug) return res.status(400).json({ ok: false, message: 'Page link (slug) is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppPageTables(pool);
    const max = await pool.request().query(`SELECT ISNULL(MAX(order_no), 0) + 1 AS nextNo FROM dbo.app_page`);
    const orderNo = Number(req.body?.orderNo) || Number(max.recordset?.[0]?.nextNo) || 1;
    const inserted = await pool
      .request()
      .input('title', sql.NVarChar, title)
      .input('slug', sql.NVarChar, slug)
      .input('summary', sql.NVarChar, String(req.body?.summary ?? '').trim() || null)
      .input('body', sql.NVarChar(sql.MAX), String(req.body?.body ?? '').trim() || null)
      .input('orderNo', sql.Int, orderNo)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        INSERT INTO dbo.app_page (title, slug, summary, body, order_no, is_active)
        OUTPUT INSERTED.id, INSERTED.title, INSERTED.slug, INSERTED.summary, INSERTED.body,
               INSERTED.order_no, INSERTED.is_active, INSERTED.created_at, INSERTED.updated_at
        VALUES (@title, @slug, @summary, @body, @orderNo, @isActive)
      `);
    return res.json({ ok: true, page: mapPage(inserted.recordset?.[0] || {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create page.';
    if (String(message).toLowerCase().includes('unique') || String(message).includes('UX_app_page_slug')) {
      return res.status(409).json({ ok: false, message: 'A page with this link already exists.' });
    }
    return res.status(500).json({ ok: false, message });
  }
}

/** PUT /api/checkout-app/pages/:pageId */
export async function updateCheckoutAppPage(req, res) {
  if (!requireSignedIn(req, res)) return;
  const pageId = Number(req.params?.pageId);
  if (!Number.isFinite(pageId) || pageId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid page id.' });
  }
  const title = String(req.body?.title ?? '').trim();
  if (!title) return res.status(400).json({ ok: false, message: 'Page title is required.' });
  const slug = slugify(req.body?.slug || title);
  if (!slug) return res.status(400).json({ ok: false, message: 'Page link (slug) is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppPageTables(pool);
    const updated = await pool
      .request()
      .input('id', sql.Int, pageId)
      .input('title', sql.NVarChar, title)
      .input('slug', sql.NVarChar, slug)
      .input('summary', sql.NVarChar, String(req.body?.summary ?? '').trim() || null)
      .input('body', sql.NVarChar(sql.MAX), String(req.body?.body ?? '').trim() || null)
      .input('orderNo', sql.Int, Number(req.body?.orderNo) || 0)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        UPDATE dbo.app_page
        SET title = @title,
            slug = @slug,
            summary = @summary,
            body = @body,
            order_no = @orderNo,
            is_active = @isActive,
            updated_at = SYSDATETIME()
        WHERE id = @id;
        SELECT id, title, slug, summary, body, order_no, is_active, created_at, updated_at
        FROM dbo.app_page WHERE id = @id;
      `);
    const row = updated.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'Page not found.' });
    return res.json({ ok: true, page: mapPage(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update page.';
    if (String(message).toLowerCase().includes('unique') || String(message).includes('UX_app_page_slug')) {
      return res.status(409).json({ ok: false, message: 'A page with this link already exists.' });
    }
    return res.status(500).json({ ok: false, message });
  }
}

/** DELETE /api/checkout-app/pages/:pageId */
export async function deleteCheckoutAppPage(req, res) {
  if (!requireSignedIn(req, res)) return;
  const pageId = Number(req.params?.pageId);
  if (!Number.isFinite(pageId) || pageId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid page id.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppPageTables(pool);
    const result = await pool.request().input('id', sql.Int, pageId).query(`
      DELETE FROM dbo.app_page WHERE id = @id
    `);
    if (!result.rowsAffected?.[0]) {
      return res.status(404).json({ ok: false, message: 'Page not found.' });
    }
    return res.json({ ok: true, message: 'Page deleted.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete page.';
    return res.status(500).json({ ok: false, message });
  }
}
