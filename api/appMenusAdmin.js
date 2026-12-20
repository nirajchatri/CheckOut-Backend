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

function mapMenu(row) {
  return {
    id: Number(row.id) || 0,
    menuName: String(row.menu_name || ''),
    orderNo: Number(row.order_no) || 0,
    menuIcon: row.menu_icon != null ? String(row.menu_icon) : '',
    menuSubText: row.menu_sub_text != null ? String(row.menu_sub_text) : '',
    pageLink: row.page_link != null ? String(row.page_link) : '',
    isActive: row.is_active === true || row.is_active === 1 || row.is_active === '1',
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    submenus: [],
  };
}

function mapSubmenu(row) {
  return {
    id: Number(row.id) || 0,
    menuId: Number(row.menu_id) || 0,
    menuName: String(row.menu_name || ''),
    orderNo: Number(row.order_no) || 0,
    menuIcon: row.menu_icon != null ? String(row.menu_icon) : '',
    menuSubText: row.menu_sub_text != null ? String(row.menu_sub_text) : '',
    pageLink: row.page_link != null ? String(row.page_link) : '',
    isActive: row.is_active === true || row.is_active === 1 || row.is_active === '1',
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function ensureAppMenuTables(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_menu', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_menu (
        id INT IDENTITY(1,1) PRIMARY KEY,
        menu_name NVARCHAR(120) NOT NULL,
        order_no INT NOT NULL CONSTRAINT DF_app_menu_order DEFAULT 0,
        menu_icon NVARCHAR(64) NULL,
        menu_sub_text NVARCHAR(255) NULL,
        page_link NVARCHAR(255) NULL,
        is_active BIT NOT NULL CONSTRAINT DF_app_menu_active DEFAULT 1,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_app_menu_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NULL
      );
      CREATE INDEX idx_app_menu_order ON dbo.app_menu(order_no);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_submenu', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_submenu (
        id INT IDENTITY(1,1) PRIMARY KEY,
        menu_id INT NOT NULL,
        menu_name NVARCHAR(120) NOT NULL,
        order_no INT NOT NULL CONSTRAINT DF_app_submenu_order DEFAULT 0,
        menu_icon NVARCHAR(64) NULL,
        menu_sub_text NVARCHAR(255) NULL,
        page_link NVARCHAR(255) NULL,
        is_active BIT NOT NULL CONSTRAINT DF_app_submenu_active DEFAULT 1,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_app_submenu_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NULL,
        CONSTRAINT FK_app_submenu_menu FOREIGN KEY (menu_id) REFERENCES dbo.app_menu(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_app_submenu_menu_order ON dbo.app_submenu(menu_id, order_no);
    END
  `);

  const count = await pool.request().query(`SELECT COUNT(*) AS n FROM dbo.app_menu`);
  if (Number(count.recordset?.[0]?.n || 0) > 0) return;

  const seeds = [
    {
      name: 'Accounts',
      icon: 'Landmark',
      sub: 'Bank accounts & balances',
      link: 'banks',
      children: [],
    },
    {
      name: 'Credit Cards',
      icon: 'CreditCard',
      sub: 'Cards, limits & statements',
      link: 'credit',
      children: [],
    },
    {
      name: 'Loans',
      icon: 'Wallet',
      sub: 'EMIs, rates & liabilities',
      link: 'loans',
      children: [],
    },
    {
      name: 'Assets',
      icon: 'PieChart',
      sub: 'Investments & net worth',
      link: 'assets',
      children: [],
    },
    {
      name: 'Payments',
      icon: 'IndianRupee',
      sub: 'Pay, transfer & UPI',
      link: 'payments',
      children: [],
    },
    {
      name: 'Financial Planning',
      icon: 'Target',
      sub: 'Budget, goals & trackers',
      link: 'budget',
      children: [
        { name: 'Budget', icon: 'Calculator', sub: 'Monthly budgets', link: 'budget' },
        { name: 'Goals - Wish List', icon: 'Heart', sub: 'Savings goals & wishes', link: 'goals' },
        { name: 'Trackers', icon: 'Activity', sub: 'Spend & progress trackers', link: 'trackers' },
      ],
    },
    {
      name: 'Rewards & CashBack',
      icon: 'Gift',
      sub: 'Offers, points & cashback',
      link: 'rewards',
      children: [],
    },
  ];

  let order = 1;
  for (const seed of seeds) {
    const inserted = await pool
      .request()
      .input('menuName', sql.NVarChar, seed.name)
      .input('orderNo', sql.Int, order++)
      .input('menuIcon', sql.NVarChar, seed.icon)
      .input('menuSubText', sql.NVarChar, seed.sub)
      .input('pageLink', sql.NVarChar, seed.link).query(`
        INSERT INTO dbo.app_menu (menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
        OUTPUT INSERTED.id
        VALUES (@menuName, @orderNo, @menuIcon, @menuSubText, @pageLink, 1)
      `);
    const menuId = Number(inserted.recordset?.[0]?.id);
    if (!menuId || !seed.children.length) continue;
    let subOrder = 1;
    for (const child of seed.children) {
      await pool
        .request()
        .input('menuId', sql.Int, menuId)
        .input('menuName', sql.NVarChar, child.name)
        .input('orderNo', sql.Int, subOrder++)
        .input('menuIcon', sql.NVarChar, child.icon)
        .input('menuSubText', sql.NVarChar, child.sub)
        .input('pageLink', sql.NVarChar, child.link).query(`
          INSERT INTO dbo.app_submenu (menu_id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
          VALUES (@menuId, @menuName, @orderNo, @menuIcon, @menuSubText, @pageLink, 1)
        `);
    }
  }
}

async function loadMenusTree(pool, { activeOnly = false } = {}) {
  await ensureAppMenuTables(pool);
  const menusResult = await pool.request().query(`
    SELECT id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active, created_at, updated_at
    FROM dbo.app_menu
    ${activeOnly ? 'WHERE is_active = 1' : ''}
    ORDER BY order_no ASC, id ASC
  `);
  const subResult = await pool.request().query(`
    SELECT id, menu_id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active, created_at, updated_at
    FROM dbo.app_submenu
    ${activeOnly ? 'WHERE is_active = 1' : ''}
    ORDER BY order_no ASC, id ASC
  `);
  const menus = (menusResult.recordset || []).map(mapMenu);
  const byId = new Map(menus.map((m) => [m.id, m]));
  for (const row of subResult.recordset || []) {
    const parent = byId.get(Number(row.menu_id));
    if (parent) parent.submenus.push(mapSubmenu(row));
  }
  return menus;
}

/** Public menu tree for CheckOut Frontend */
export async function listCheckoutAppMenusPublic(_req, res) {
  try {
    const pool = await getCheckoutPool();
    const menus = await loadMenusTree(pool, { activeOnly: true });
    return res.json({ ok: true, menus });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load menus.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function listCheckoutAppMenus(req, res) {
  if (!requireSignedIn(req, res)) return;
  try {
    const pool = await getCheckoutPool();
    const menus = await loadMenusTree(pool, { activeOnly: false });
    return res.json({ ok: true, menus });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load menus.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function createCheckoutAppMenu(req, res) {
  if (!requireSignedIn(req, res)) return;
  const menuName = String(req.body?.menuName ?? '').trim();
  if (!menuName) return res.status(400).json({ ok: false, message: 'Menu name is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppMenuTables(pool);
    const max = await pool.request().query(`SELECT ISNULL(MAX(order_no), 0) + 1 AS nextNo FROM dbo.app_menu`);
    const orderNo = Number(req.body?.orderNo) || Number(max.recordset?.[0]?.nextNo) || 1;
    const inserted = await pool
      .request()
      .input('menuName', sql.NVarChar, menuName)
      .input('orderNo', sql.Int, orderNo)
      .input('menuIcon', sql.NVarChar, String(req.body?.menuIcon ?? '').trim() || null)
      .input('menuSubText', sql.NVarChar, String(req.body?.menuSubText ?? '').trim() || null)
      .input('pageLink', sql.NVarChar, String(req.body?.pageLink ?? '').trim() || null)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        INSERT INTO dbo.app_menu (menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
        OUTPUT INSERTED.id, INSERTED.menu_name, INSERTED.order_no, INSERTED.menu_icon,
               INSERTED.menu_sub_text, INSERTED.page_link, INSERTED.is_active, INSERTED.created_at, INSERTED.updated_at
        VALUES (@menuName, @orderNo, @menuIcon, @menuSubText, @pageLink, @isActive)
      `);
    const menu = mapMenu(inserted.recordset?.[0] || {});
    return res.json({ ok: true, menu });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create menu.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function updateCheckoutAppMenu(req, res) {
  if (!requireSignedIn(req, res)) return;
  const menuId = Number(req.params?.menuId);
  if (!Number.isFinite(menuId) || menuId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid menu id.' });
  }
  const menuName = String(req.body?.menuName ?? '').trim();
  if (!menuName) return res.status(400).json({ ok: false, message: 'Menu name is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppMenuTables(pool);
    const updated = await pool
      .request()
      .input('id', sql.Int, menuId)
      .input('menuName', sql.NVarChar, menuName)
      .input('orderNo', sql.Int, Number(req.body?.orderNo) || 0)
      .input('menuIcon', sql.NVarChar, String(req.body?.menuIcon ?? '').trim() || null)
      .input('menuSubText', sql.NVarChar, String(req.body?.menuSubText ?? '').trim() || null)
      .input('pageLink', sql.NVarChar, String(req.body?.pageLink ?? '').trim() || null)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        UPDATE dbo.app_menu
        SET menu_name = @menuName,
            order_no = @orderNo,
            menu_icon = @menuIcon,
            menu_sub_text = @menuSubText,
            page_link = @pageLink,
            is_active = @isActive,
            updated_at = SYSDATETIME()
        WHERE id = @id;
        SELECT id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active, created_at, updated_at
        FROM dbo.app_menu WHERE id = @id;
      `);
    const row = updated.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'Menu not found.' });
    return res.json({ ok: true, menu: mapMenu(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update menu.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function deleteCheckoutAppMenu(req, res) {
  if (!requireSignedIn(req, res)) return;
  const menuId = Number(req.params?.menuId);
  if (!Number.isFinite(menuId) || menuId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid menu id.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppMenuTables(pool);
    const result = await pool.request().input('id', sql.Int, menuId).query(`
      DELETE FROM dbo.app_menu WHERE id = @id
    `);
    if (!result.rowsAffected?.[0]) {
      return res.status(404).json({ ok: false, message: 'Menu not found.' });
    }
    return res.json({ ok: true, message: 'Menu deleted.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete menu.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function reorderCheckoutAppMenus(req, res) {
  if (!requireSignedIn(req, res)) return;
  const orderedIds = Array.isArray(req.body?.orderedIds)
    ? req.body.orderedIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
    : [];
  if (!orderedIds.length) {
    return res.status(400).json({ ok: false, message: 'orderedIds is required.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppMenuTables(pool);
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      for (let i = 0; i < orderedIds.length; i += 1) {
        await new sql.Request(tx)
          .input('id', sql.Int, orderedIds[i])
          .input('orderNo', sql.Int, i + 1).query(`
            UPDATE dbo.app_menu SET order_no = @orderNo, updated_at = SYSDATETIME() WHERE id = @id
          `);
      }
      await tx.commit();
    } catch (error) {
      await tx.rollback();
      throw error;
    }
    const menus = await loadMenusTree(pool, { activeOnly: false });
    return res.json({ ok: true, menus });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to reorder menus.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function createCheckoutAppSubmenu(req, res) {
  if (!requireSignedIn(req, res)) return;
  const menuId = Number(req.params?.menuId);
  const menuName = String(req.body?.menuName ?? '').trim();
  if (!Number.isFinite(menuId) || menuId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid menu id.' });
  }
  if (!menuName) return res.status(400).json({ ok: false, message: 'Sub-menu name is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppMenuTables(pool);
    const parent = await pool.request().input('id', sql.Int, menuId).query(`
      SELECT TOP 1 id FROM dbo.app_menu WHERE id = @id
    `);
    if (!parent.recordset?.length) {
      return res.status(404).json({ ok: false, message: 'Parent menu not found.' });
    }
    const max = await pool.request().input('menuId', sql.Int, menuId).query(`
      SELECT ISNULL(MAX(order_no), 0) + 1 AS nextNo FROM dbo.app_submenu WHERE menu_id = @menuId
    `);
    const orderNo = Number(req.body?.orderNo) || Number(max.recordset?.[0]?.nextNo) || 1;
    const inserted = await pool
      .request()
      .input('menuId', sql.Int, menuId)
      .input('menuName', sql.NVarChar, menuName)
      .input('orderNo', sql.Int, orderNo)
      .input('menuIcon', sql.NVarChar, String(req.body?.menuIcon ?? '').trim() || null)
      .input('menuSubText', sql.NVarChar, String(req.body?.menuSubText ?? '').trim() || null)
      .input('pageLink', sql.NVarChar, String(req.body?.pageLink ?? '').trim() || null)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        INSERT INTO dbo.app_submenu (menu_id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
        OUTPUT INSERTED.id, INSERTED.menu_id, INSERTED.menu_name, INSERTED.order_no, INSERTED.menu_icon,
               INSERTED.menu_sub_text, INSERTED.page_link, INSERTED.is_active, INSERTED.created_at, INSERTED.updated_at
        VALUES (@menuId, @menuName, @orderNo, @menuIcon, @menuSubText, @pageLink, @isActive)
      `);
    return res.json({ ok: true, submenu: mapSubmenu(inserted.recordset?.[0] || {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create sub-menu.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function updateCheckoutAppSubmenu(req, res) {
  if (!requireSignedIn(req, res)) return;
  const menuId = Number(req.params?.menuId);
  const submenuId = Number(req.params?.submenuId);
  const menuName = String(req.body?.menuName ?? '').trim();
  if (!Number.isFinite(menuId) || menuId <= 0 || !Number.isFinite(submenuId) || submenuId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid menu or sub-menu id.' });
  }
  if (!menuName) return res.status(400).json({ ok: false, message: 'Sub-menu name is required.' });
  try {
    const pool = await getCheckoutPool();
    await ensureAppMenuTables(pool);
    const updated = await pool
      .request()
      .input('id', sql.Int, submenuId)
      .input('menuId', sql.Int, menuId)
      .input('menuName', sql.NVarChar, menuName)
      .input('orderNo', sql.Int, Number(req.body?.orderNo) || 0)
      .input('menuIcon', sql.NVarChar, String(req.body?.menuIcon ?? '').trim() || null)
      .input('menuSubText', sql.NVarChar, String(req.body?.menuSubText ?? '').trim() || null)
      .input('pageLink', sql.NVarChar, String(req.body?.pageLink ?? '').trim() || null)
      .input('isActive', sql.Bit, req.body?.isActive === false ? 0 : 1).query(`
        UPDATE dbo.app_submenu
        SET menu_name = @menuName,
            order_no = @orderNo,
            menu_icon = @menuIcon,
            menu_sub_text = @menuSubText,
            page_link = @pageLink,
            is_active = @isActive,
            updated_at = SYSDATETIME()
        WHERE id = @id AND menu_id = @menuId;
        SELECT id, menu_id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active, created_at, updated_at
        FROM dbo.app_submenu WHERE id = @id AND menu_id = @menuId;
      `);
    const row = updated.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'Sub-menu not found.' });
    return res.json({ ok: true, submenu: mapSubmenu(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update sub-menu.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function deleteCheckoutAppSubmenu(req, res) {
  if (!requireSignedIn(req, res)) return;
  const menuId = Number(req.params?.menuId);
  const submenuId = Number(req.params?.submenuId);
  if (!Number.isFinite(menuId) || menuId <= 0 || !Number.isFinite(submenuId) || submenuId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid menu or sub-menu id.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppMenuTables(pool);
    const result = await pool
      .request()
      .input('id', sql.Int, submenuId)
      .input('menuId', sql.Int, menuId).query(`
        DELETE FROM dbo.app_submenu WHERE id = @id AND menu_id = @menuId
      `);
    if (!result.rowsAffected?.[0]) {
      return res.status(404).json({ ok: false, message: 'Sub-menu not found.' });
    }
    return res.json({ ok: true, message: 'Sub-menu deleted.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete sub-menu.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function reorderCheckoutAppSubmenus(req, res) {
  if (!requireSignedIn(req, res)) return;
  const menuId = Number(req.params?.menuId);
  const orderedIds = Array.isArray(req.body?.orderedIds)
    ? req.body.orderedIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
    : [];
  if (!Number.isFinite(menuId) || menuId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid menu id.' });
  }
  if (!orderedIds.length) {
    return res.status(400).json({ ok: false, message: 'orderedIds is required.' });
  }
  try {
    const pool = await getCheckoutPool();
    await ensureAppMenuTables(pool);
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      for (let i = 0; i < orderedIds.length; i += 1) {
        await new sql.Request(tx)
          .input('id', sql.Int, orderedIds[i])
          .input('menuId', sql.Int, menuId)
          .input('orderNo', sql.Int, i + 1).query(`
            UPDATE dbo.app_submenu
            SET order_no = @orderNo, updated_at = SYSDATETIME()
            WHERE id = @id AND menu_id = @menuId
          `);
      }
      await tx.commit();
    } catch (error) {
      await tx.rollback();
      throw error;
    }
    const menus = await loadMenusTree(pool, { activeOnly: false });
    const menu = menus.find((m) => m.id === menuId) || null;
    return res.json({ ok: true, menu, submenus: menu?.submenus || [] });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to reorder sub-menus.';
    return res.status(500).json({ ok: false, message });
  }
}
