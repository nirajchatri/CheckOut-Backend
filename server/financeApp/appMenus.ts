import type { Express } from 'express';
import { getPool, sql } from './db.js';

const DEFAULT_MENUS = [
  {
    id: 9,
    menuName: 'Dashboard',
    orderNo: 0,
    menuIcon: 'LayoutDashboard',
    menuSubText: 'Home overview & widgets',
    pageLink: 'overview',
    isActive: true,
    submenus: [],
  },
  {
    id: 1,
    menuName: 'Accounts',
    orderNo: 1,
    menuIcon: 'Landmark',
    menuSubText: 'Bank accounts & balances',
    pageLink: 'banks',
    isActive: true,
    submenus: [
      {
        id: 11,
        menuId: 1,
        menuName: 'Accounts',
        orderNo: 1,
        menuIcon: 'Landmark',
        menuSubText: 'Bank accounts & balances',
        pageLink: 'banks',
        isActive: true,
      },
      {
        id: 12,
        menuId: 1,
        menuName: 'All Transactions',
        orderNo: 2,
        menuIcon: 'ListOrdered',
        menuSubText: 'Browse & filter transactions',
        pageLink: 'transactions',
        isActive: true,
      },
      {
        id: 13,
        menuId: 1,
        menuName: 'Group Transactions',
        orderNo: 3,
        menuIcon: 'ListTree',
        menuSubText: 'Bundled related transactions',
        pageLink: 'transaction-groups',
        isActive: true,
      },
    ],
  },
  {
    id: 2,
    menuName: 'Credit Cards',
    orderNo: 3,
    menuIcon: 'CreditCard',
    menuSubText: 'Cards, limits & statements',
    pageLink: 'credit',
    isActive: true,
    submenus: [],
  },
  {
    id: 3,
    menuName: 'Loans',
    orderNo: 4,
    menuIcon: 'Wallet',
    menuSubText: 'EMIs, rates & liabilities',
    pageLink: 'loans',
    isActive: true,
    submenus: [],
  },
  {
    id: 4,
    menuName: 'Investments',
    orderNo: 5,
    menuIcon: 'PieChart',
    menuSubText: 'Portfolios, holdings & fixed deposits',
    pageLink: 'assets',
    isActive: true,
    submenus: [],
  },
  {
    id: 5,
    menuName: 'Payments',
    orderNo: 6,
    menuIcon: 'IndianRupee',
    menuSubText: 'Pay, transfer & UPI',
    pageLink: 'payments',
    isActive: true,
    submenus: [],
  },
  {
    id: 6,
    menuName: 'Financial Planning',
    orderNo: 7,
    menuIcon: 'Target',
    menuSubText: 'Budget, goals & trackers',
    pageLink: 'budget',
    isActive: true,
    submenus: [
      {
        id: 61,
        menuId: 6,
        menuName: 'Budget',
        orderNo: 1,
        menuIcon: 'Calculator',
        menuSubText: 'Monthly budgets',
        pageLink: 'budget',
        isActive: true,
      },
      {
        id: 62,
        menuId: 6,
        menuName: 'Goals - Wish List',
        orderNo: 2,
        menuIcon: 'Heart',
        menuSubText: 'Savings goals & wishes',
        pageLink: 'goals',
        isActive: true,
      },
      {
        id: 63,
        menuId: 6,
        menuName: 'Trackers',
        orderNo: 3,
        menuIcon: 'Activity',
        menuSubText: 'Spend & progress trackers',
        pageLink: 'trackers',
        isActive: true,
      },
    ],
  },
  {
    id: 7,
    menuName: 'Rewards & CashBack',
    orderNo: 8,
    menuIcon: 'Gift',
    menuSubText: 'Offers, points & cashback',
    pageLink: 'rewards',
    isActive: true,
    submenus: [],
  },
  {
    id: 8,
    menuName: 'Help & Documents',
    orderNo: 9,
    menuIcon: 'CircleHelp',
    menuSubText: 'Guides, quick start & FAQs',
    pageLink: 'help',
    isActive: true,
    submenus: [],
  },
];

async function ensureTables(pool: sql.ConnectionPool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_menu', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_menu (
        id INT IDENTITY(1,1) PRIMARY KEY,
        menu_name NVARCHAR(120) NOT NULL,
        order_no INT NOT NULL CONSTRAINT DF_fe_app_menu_order DEFAULT 0,
        menu_icon NVARCHAR(64) NULL,
        menu_sub_text NVARCHAR(255) NULL,
        page_link NVARCHAR(255) NULL,
        is_active BIT NOT NULL CONSTRAINT DF_fe_app_menu_active DEFAULT 1,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_fe_app_menu_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NULL
      );
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_submenu', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_submenu (
        id INT IDENTITY(1,1) PRIMARY KEY,
        menu_id INT NOT NULL,
        menu_name NVARCHAR(120) NOT NULL,
        order_no INT NOT NULL CONSTRAINT DF_fe_app_submenu_order DEFAULT 0,
        menu_icon NVARCHAR(64) NULL,
        menu_sub_text NVARCHAR(255) NULL,
        page_link NVARCHAR(255) NULL,
        is_active BIT NOT NULL CONSTRAINT DF_fe_app_submenu_active DEFAULT 1,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_fe_app_submenu_created DEFAULT SYSDATETIME(),
        updated_at DATETIME2 NULL
      );
    END
  `);
}

export function registerAppMenuRoutes(app: Express) {
  app.get('/api/app-menus', async (_req, res) => {
    try {
      const pool = await getPool();
      await ensureTables(pool);
      await pool.request().query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.app_menu WHERE page_link = N'overview')
        BEGIN
          INSERT INTO dbo.app_menu (menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
          VALUES (N'Dashboard', 0, N'LayoutDashboard', N'Home overview & widgets', N'overview', 1);
        END
        UPDATE dbo.app_menu
        SET menu_name = N'Investments',
            menu_sub_text = N'Portfolios, holdings & fixed deposits',
            updated_at = SYSDATETIME()
        WHERE page_link = N'assets';
        IF NOT EXISTS (SELECT 1 FROM dbo.app_menu WHERE page_link = N'help')
        BEGIN
          INSERT INTO dbo.app_menu (menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
          VALUES (N'Help & Documents', 9, N'CircleHelp', N'Guides, quick start & FAQs', N'help', 1);
        END
        UPDATE dbo.app_menu
        SET is_active = 0, updated_at = SYSDATETIME()
        WHERE page_link = N'investments' AND is_active = 1;
      `);
      // Hide standalone Transactions menu; txn pages live under Accounts.
      await pool.request().query(`
        UPDATE dbo.app_menu
        SET is_active = 0, updated_at = SYSDATETIME()
        WHERE page_link = N'transactions' AND is_active = 1;

        UPDATE dbo.app_submenu
        SET is_active = 0, updated_at = SYSDATETIME()
        WHERE page_link IN (N'transactions', N'transaction-groups')
          AND menu_id IN (SELECT id FROM dbo.app_menu WHERE page_link = N'transactions');
      `);
      await pool.request().query(`
        DECLARE @accountsMenuId INT =
          (SELECT TOP 1 id FROM dbo.app_menu WHERE page_link = N'banks' ORDER BY id ASC);
        IF @accountsMenuId IS NOT NULL
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM dbo.app_submenu
            WHERE menu_id = @accountsMenuId AND page_link = N'banks'
          )
          BEGIN
            INSERT INTO dbo.app_submenu
              (menu_id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
            VALUES
              (@accountsMenuId, N'Accounts', 1, N'Landmark',
               N'Bank accounts & balances', N'banks', 1);
          END
          IF NOT EXISTS (
            SELECT 1 FROM dbo.app_submenu
            WHERE menu_id = @accountsMenuId AND page_link = N'transactions'
          )
          BEGIN
            INSERT INTO dbo.app_submenu
              (menu_id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
            VALUES
              (@accountsMenuId, N'All Transactions', 2, N'ListOrdered',
               N'Browse & filter transactions', N'transactions', 1);
          END
          IF NOT EXISTS (
            SELECT 1 FROM dbo.app_submenu
            WHERE menu_id = @accountsMenuId AND page_link = N'transaction-groups'
          )
          BEGIN
            INSERT INTO dbo.app_submenu
              (menu_id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active)
            VALUES
              (@accountsMenuId, N'Group Transactions', 3, N'ListTree',
               N'Bundled related transactions', N'transaction-groups', 1);
          END
        END
      `);
      const menusResult = await pool.request().query(`
        SELECT id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active
        FROM dbo.app_menu
        WHERE is_active = 1
        ORDER BY order_no ASC, id ASC
      `);
      if (!menusResult.recordset?.length) {
        return res.json({ ok: true, menus: DEFAULT_MENUS });
      }
      const subResult = await pool.request().query(`
        SELECT id, menu_id, menu_name, order_no, menu_icon, menu_sub_text, page_link, is_active
        FROM dbo.app_submenu
        WHERE is_active = 1
        ORDER BY order_no ASC, id ASC
      `);
      type MenuDto = {
        id: number;
        menuName: string;
        orderNo: number;
        menuIcon: string;
        menuSubText: string;
        pageLink: string;
        isActive: boolean;
        submenus: Array<{
          id: number;
          menuId: number;
          menuName: string;
          orderNo: number;
          menuIcon: string;
          menuSubText: string;
          pageLink: string;
          isActive: boolean;
        }>;
      };
      const menus: MenuDto[] = (menusResult.recordset || []).map((row: Record<string, unknown>) => ({
        id: Number(row.id),
        menuName: String(row.menu_name || ''),
        orderNo: Number(row.order_no) || 0,
        menuIcon: row.menu_icon != null ? String(row.menu_icon) : '',
        menuSubText: row.menu_sub_text != null ? String(row.menu_sub_text) : '',
        pageLink: row.page_link != null ? String(row.page_link) : '',
        isActive: true,
        submenus: [],
      }));
      const byId = new Map(menus.map((m) => [m.id, m]));
      for (const row of (subResult.recordset || []) as Record<string, unknown>[]) {
        const parent = byId.get(Number(row.menu_id));
        if (!parent) continue;
        parent.submenus.push({
          id: Number(row.id),
          menuId: Number(row.menu_id),
          menuName: String(row.menu_name || ''),
          orderNo: Number(row.order_no) || 0,
          menuIcon: row.menu_icon != null ? String(row.menu_icon) : '',
          menuSubText: row.menu_sub_text != null ? String(row.menu_sub_text) : '',
          pageLink: row.page_link != null ? String(row.page_link) : '',
          isActive: true,
        });
      }
      return res.json({ ok: true, menus });
    } catch (error) {
      console.warn('[app-menus] falling back to defaults:', error);
      return res.json({ ok: true, menus: DEFAULT_MENUS });
    }
  });
}
