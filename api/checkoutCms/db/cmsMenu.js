import { getPool, sql } from './pool.js';
import { CHECKOUT_WEBSITE_PAGES } from './cmsPages.js';

const SYSTEM_SLUGS = new Set(['home', 'login', 'admin']);

function defaultMenuFromPages() {
  return CHECKOUT_WEBSITE_PAGES.filter((p) => !['login', 'admin'].includes(p.slug)).map((page, index) => ({
    id: `menu-${page.slug}`,
    label: page.title,
    path: page.route,
    badge: '',
    visible: !['pitch-deck', 'privacy-policy', 'terms-and-conditions'].includes(page.slug),
    isSystem: SYSTEM_SLUGS.has(page.slug) || page.slug === 'home',
    pageId: page.slug,
    inMoreMenu: false,
    sortOrder: (index + 1) * 10,
  }));
}

async function ensureCmsMenuTable(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.cms_menu_items', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.cms_menu_items (
        menu_id NVARCHAR(80) NOT NULL PRIMARY KEY,
        label NVARCHAR(200) NOT NULL,
        path NVARCHAR(300) NOT NULL,
        badge NVARCHAR(80) NULL,
        visible BIT NOT NULL CONSTRAINT DF_cms_menu_visible DEFAULT (1),
        is_system BIT NOT NULL CONSTRAINT DF_cms_menu_system DEFAULT (0),
        page_id NVARCHAR(80) NULL,
        in_more_menu BIT NOT NULL CONSTRAINT DF_cms_menu_more DEFAULT (0),
        sort_order INT NOT NULL CONSTRAINT DF_cms_menu_sort DEFAULT (0),
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_cms_menu_updated DEFAULT (SYSUTCDATETIME())
      );
      CREATE INDEX IX_cms_menu_sort ON dbo.cms_menu_items (sort_order, visible);
    END
  `);
}

function mapMenuRow(row) {
  return {
    id: String(row.menu_id),
    label: String(row.label || ''),
    path: String(row.path || '/'),
    badge: row.badge != null ? String(row.badge) : '',
    visible: Boolean(row.visible),
    isSystem: Boolean(row.is_system),
    pageId: row.page_id != null ? String(row.page_id) : undefined,
    inMoreMenu: Boolean(row.in_more_menu),
    sortOrder: Number(row.sort_order) || 0,
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now(),
  };
}

export async function ensureCmsMenuSeeded() {
  const pool = await getPool();
  await ensureCmsMenuTable(pool);
  const countRs = await pool.request().query('SELECT COUNT(1) AS c FROM dbo.cms_menu_items');
  const count = Number(countRs.recordset?.[0]?.c || 0);
  if (count > 0) return;

  for (const item of defaultMenuFromPages()) {
    await pool
      .request()
      .input('menu_id', sql.NVarChar(80), item.id)
      .input('label', sql.NVarChar(200), item.label)
      .input('path', sql.NVarChar(300), item.path)
      .input('badge', sql.NVarChar(80), item.badge || null)
      .input('visible', sql.Bit, item.visible ? 1 : 0)
      .input('is_system', sql.Bit, item.isSystem ? 1 : 0)
      .input('page_id', sql.NVarChar(80), item.pageId || null)
      .input('in_more', sql.Bit, item.inMoreMenu ? 1 : 0)
      .input('sort_order', sql.Int, item.sortOrder)
      .query(`
        INSERT INTO dbo.cms_menu_items
          (menu_id, label, path, badge, visible, is_system, page_id, in_more_menu, sort_order, updated_at)
        VALUES
          (@menu_id, @label, @path, @badge, @visible, @is_system, @page_id, @in_more, @sort_order, SYSUTCDATETIME())
      `);
  }
}

export async function listCmsMenuFromCheckoutDb({ visibleOnly = false } = {}) {
  const pool = await getPool();
  await ensureCmsMenuSeeded();
  const rs = await pool.request().query(`
    SELECT menu_id, label, path, badge, visible, is_system, page_id, in_more_menu, sort_order, updated_at
    FROM dbo.cms_menu_items
    ORDER BY sort_order ASC, label ASC
  `);
  let items = (rs.recordset || []).map(mapMenuRow);
  if (visibleOnly) items = items.filter((i) => i.visible);
  return items;
}

export async function saveCmsMenuToCheckoutDb(items) {
  const pool = await getPool();
  await ensureCmsMenuTable(pool);
  const list = Array.isArray(items) ? items : [];
  const transaction = new sql.Transaction(pool);
  await transaction.begin();
  try {
    await new sql.Request(transaction).query('DELETE FROM dbo.cms_menu_items');
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index] || {};
      const id =
        String(item.id || '').trim() ||
        `menu-${String(item.label || 'item')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 40)}-${index + 1}`;
      await new sql.Request(transaction)
        .input('menu_id', sql.NVarChar(80), id)
        .input('label', sql.NVarChar(200), String(item.label || 'Untitled').trim() || 'Untitled')
        .input('path', sql.NVarChar(300), String(item.path || '/').trim() || '/')
        .input('badge', sql.NVarChar(80), item.badge ? String(item.badge) : null)
        .input('visible', sql.Bit, item.visible === false ? 0 : 1)
        .input('is_system', sql.Bit, item.isSystem ? 1 : 0)
        .input('page_id', sql.NVarChar(80), item.pageId ? String(item.pageId) : null)
        .input('in_more', sql.Bit, item.inMoreMenu ? 1 : 0)
        .input('sort_order', sql.Int, Number(item.sortOrder) || (index + 1) * 10)
        .query(`
          INSERT INTO dbo.cms_menu_items
            (menu_id, label, path, badge, visible, is_system, page_id, in_more_menu, sort_order, updated_at)
          VALUES
            (@menu_id, @label, @path, @badge, @visible, @is_system, @page_id, @in_more, @sort_order, SYSUTCDATETIME())
        `);
    }
    await transaction.commit();
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
  return listCmsMenuFromCheckoutDb();
}
