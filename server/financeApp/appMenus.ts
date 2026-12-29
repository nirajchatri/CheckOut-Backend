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
    menuName: 'Assets',
    orderNo: 5,
    menuIcon: 'PieChart',
    menuSubText: 'Investments & net worth',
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
        id: 64,
        menuId: 6,
        menuName: 'CIBIL Reports',
        orderNo: 1,
        menuIcon: 'Gauge',
        menuSubText: 'Bureau scores & uploaded reports',
        pageLink: 'creditbureau',
        isActive: true,
      },
      {
        id: 61,
        menuId: 6,
        menuName: 'Budget',
        orderNo: 2,
        menuIcon: 'Calculator',
        menuSubText: 'Monthly budgets',
        pageLink: 'budget',
        isActive: true,
      },
      {
        id: 62,
        menuId: 6,
        menuName: 'Goals - Wish List',
        orderNo: 3,
        menuIcon: 'Heart',
        menuSubText: 'Savings goals & wishes',
        pageLink: 'goals',
        isActive: true,
      },
      {
        id: 63,
        menuId: 6,
        menuName: 'Trackers',
        orderNo: 4,
        menuIcon: 'Activity',
        menuSubText: 'Spend & progress trackers',
        pageLink: 'trackers',
        isActive: true,
      },
      {
        id: 71,
        menuId: 6,
        menuName: 'Rewards & CashBack',
        orderNo: 5,
        menuIcon: 'Gift',
        menuSubText: 'Offers, points & cashback',
        pageLink: 'rewards',
        isActive: true,
      },
      {
        id: 81,
        menuId: 6,
        menuName: 'Help & Documents',
        orderNo: 6,
        menuIcon: 'CircleHelp',
        menuSubText: 'Guides, quick start & FAQs',
        pageLink: 'help',
        isActive: true,
      },
    ],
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
      // Menus are owned by Admin CRUD. GET must not rewrite names, links, or active flags.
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
