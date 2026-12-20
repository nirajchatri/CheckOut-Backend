import sql from 'mssql';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import { requireCmsAdmin } from './websiteCmsAuth.js';

const parseJson = (raw) => {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
};

export const ensureWebsiteCmsTables = async (pool) => {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.website_pages', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.website_pages (
        id NVARCHAR(64) PRIMARY KEY,
        slug NVARCHAR(120) NOT NULL UNIQUE,
        title NVARCHAR(512) NOT NULL,
        meta_description NVARCHAR(1024) NULL,
        is_published BIT NOT NULL DEFAULT 1,
        sort_order INT NOT NULL DEFAULT 0,
        updated_at BIGINT NOT NULL
      );
      CREATE INDEX idx_website_pages_published ON dbo.website_pages (is_published, sort_order);
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.website_sections', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.website_sections (
        id NVARCHAR(64) PRIMARY KEY,
        page_slug NVARCHAR(120) NOT NULL,
        section_key NVARCHAR(120) NOT NULL,
        section_type NVARCHAR(64) NOT NULL,
        title NVARCHAR(512) NULL,
        subtitle NVARCHAR(1024) NULL,
        body_json NVARCHAR(MAX) NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        is_visible BIT NOT NULL DEFAULT 1,
        updated_at BIGINT NOT NULL,
        CONSTRAINT UQ_website_sections_page_key UNIQUE (page_slug, section_key)
      );
      CREATE INDEX idx_website_sections_page ON dbo.website_sections (page_slug, sort_order);
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.website_settings', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.website_settings (
        setting_key NVARCHAR(120) PRIMARY KEY,
        value_json NVARCHAR(MAX) NOT NULL,
        updated_at BIGINT NOT NULL
      );
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.website_pages', N'U') IS NOT NULL
      AND COL_LENGTH('dbo.website_pages', 'content_json') IS NULL
      ALTER TABLE dbo.website_pages ADD content_json NVARCHAR(MAX) NULL;
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.website_cms_items', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.website_cms_items (
        id NVARCHAR(64) PRIMARY KEY,
        collection NVARCHAR(40) NOT NULL,
        title NVARCHAR(512) NOT NULL,
        slug NVARCHAR(180) NULL,
        summary NVARCHAR(MAX) NULL,
        body_json NVARCHAR(MAX) NOT NULL,
        is_published BIT NOT NULL DEFAULT 1,
        sort_order INT NOT NULL DEFAULT 0,
        updated_at BIGINT NOT NULL
      );
      CREATE INDEX idx_website_cms_items_collection ON dbo.website_cms_items (collection, sort_order, is_published);
    END
  `);
};

const CMS_COLLECTIONS = new Set(['news', 'blog', 'faq', 'address']);

const DEFAULT_CMS_SEED = {
  news: [
    {
      id: 'news-born-unicorn',
      title: 'CheckOut.pe named among Born Unicorn Top 30 Finalists',
      slug: 'born-unicorn-top-30',
      summary: 'Founder Niraj Chatri recognised in Born Unicorn Season 1 Top 30 Finalists.',
      body: {
        publishedLabel: 'Sep 2026',
        source: 'instagram',
        url: 'https://www.instagram.com/p/DddqXY4H_FR/',
        tags: ['#BornUnicorn', '#Fintech', '#CheckOutpe'],
      },
    },
  ],
  blog: [
    {
      id: 'blog-welcome',
      title: 'Welcome to the CheckOut.pe blog',
      slug: 'welcome',
      summary: 'Product updates, MSME liquidity insights, and platform announcements.',
      body: { author: 'CheckOut Team', content: 'Publish your first blog post from Website CMS.' },
    },
  ],
  faq: [
    {
      id: 'faq-what-is-checkout',
      title: 'What is CheckOut.pe?',
      slug: 'what-is-checkout',
      summary: 'about-us',
      body: {
        pageSlug: 'about-us',
        answer:
          'CheckOut.pe is a platform operated by CheckOut Technology Private Limited that helps MSMEs access liquidity and credit layers tied to verified business activity.',
      },
    },
  ],
  address: [
    {
      id: 'addr-registered',
      title: 'Registered address',
      slug: 'registered',
      summary: 'New Delhi',
      body: {
        label: 'Registered address',
        lines:
          'F-1/120 MIG Flat-20-D, G-8, Rajouri Garden, Hari Nagar (West Delhi), New Delhi, West Delhi- 110064, Delhi',
        email: 'help@checkout.pe',
        phone: '+91 9810160596',
      },
    },
    {
      id: 'addr-corporate',
      title: 'Corporate address',
      slug: 'corporate',
      summary: 'Gurugram',
      body: {
        label: 'Corporate address',
        lines:
          'Ground Floor, MGF Metropolis Mall, Mehrauli-Gurgaon Road, Gurugram, Haryana 122002, INDIA',
        email: 'help@checkout.pe',
        phone: '+91 9810160596',
        website: 'https://checkout.pe',
      },
    },
  ],
};

async function seedWebsiteCmsCollectionsIfEmpty(pool) {
  const countRs = await pool.request().query(`SELECT COUNT(*) AS c FROM dbo.website_cms_items`);
  if (Number(countRs.recordset?.[0]?.c) > 0) return;
  const now = Date.now();
  let sort = 0;
  for (const [collection, items] of Object.entries(DEFAULT_CMS_SEED)) {
    for (const item of items) {
      sort += 10;
      await pool
        .request()
        .input('id', sql.NVarChar, item.id)
        .input('collection', sql.NVarChar, collection)
        .input('title', sql.NVarChar, item.title)
        .input('slug', sql.NVarChar, item.slug)
        .input('summary', sql.NVarChar(sql.MAX), item.summary || null)
        .input('body', sql.NVarChar(sql.MAX), JSON.stringify(item.body || {}))
        .input('sort', sql.Int, sort)
        .input('updated', sql.BigInt, now)
        .query(`
          INSERT INTO dbo.website_cms_items
            (id, collection, title, slug, summary, body_json, is_published, sort_order, updated_at)
          VALUES
            (@id, @collection, @title, @slug, @summary, @body, 1, @sort, @updated)
        `);
    }
  }
}

function mapCmsItem(row) {
  return {
    id: String(row.id),
    collection: String(row.collection),
    title: String(row.title || ''),
    slug: row.slug != null ? String(row.slug) : '',
    summary: row.summary != null ? String(row.summary) : '',
    body: parseJson(row.body_json),
    isPublished: Boolean(row.is_published),
    sortOrder: Number(row.sort_order) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

const DEFAULT_MARQUEE = {
  title: 'All your AI tools in',
  titleHighlight: 'one place.',
  subtitle: 'Connect the models and platforms your team already uses.',
  partners: [
    { id: 'mp-gemini', name: 'Google Gemini', file: '/partners/gemini.svg', sortOrder: 0, isVisible: true },
    { id: 'mp-chatgpt', name: 'ChatGPT', file: '/partners/chatgpt.svg', sortOrder: 1, isVisible: true },
    { id: 'mp-anthropic', name: 'Anthropic', file: '/partners/anthropic.svg', sortOrder: 2, isVisible: true },
    { id: 'mp-cohere', name: 'Cohere', file: '/partners/cohere.svg', sortOrder: 3, isVisible: true },
    { id: 'mp-llama', name: 'Meta Llama', file: '/partners/llama.svg', sortOrder: 4, isVisible: true },
    { id: 'mp-groq', name: 'Groq', file: '/partners/groq.svg', sortOrder: 5, isVisible: true },
    { id: 'mp-npci', name: 'NPCI', file: '/partners/npci.svg', sortOrder: 6, isVisible: true },
    { id: 'mp-razorpay', name: 'Razorpay', file: '/partners/razorpay.svg', sortOrder: 7, isVisible: true },
  ],
};

function normalizeMarqueeSettings(raw) {
  const merged = { ...DEFAULT_MARQUEE, ...(raw && typeof raw === 'object' ? raw : {}) };
  const partners = Array.isArray(merged.partners) ? merged.partners : DEFAULT_MARQUEE.partners;
  merged.partners = partners
    .map((partner, index) => ({
      id: String(partner?.id || `mp-${index}`),
      name: String(partner?.name || '').trim(),
      file: partner?.file ? String(partner.file).trim() : '',
      logoUrl: partner?.logoUrl ? String(partner.logoUrl).trim() : '',
      sortOrder: Number.isFinite(Number(partner?.sortOrder)) ? Number(partner.sortOrder) : index,
      isVisible: partner?.isVisible !== false,
    }))
    .filter((partner) => partner.name)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  return merged;
}

async function ensureMarqueeSetting(pool) {
  const rs = await pool
    .request()
    .input('key', sql.NVarChar, 'marquee')
    .query(`SELECT TOP 1 value_json FROM dbo.website_settings WHERE setting_key = @key`);
  if (rs.recordset?.[0]) {
    return normalizeMarqueeSettings(parseJson(rs.recordset[0].value_json));
  }
  const now = Date.now();
  const body = JSON.stringify(DEFAULT_MARQUEE);
  await pool
    .request()
    .input('key', sql.NVarChar, 'marquee')
    .input('body', sql.NVarChar(sql.MAX), body)
    .input('updated', sql.BigInt, now)
    .query(`
      INSERT INTO dbo.website_settings (setting_key, value_json, updated_at)
      VALUES (@key, @body, @updated)
    `);
  return { ...DEFAULT_MARQUEE };
}

const DEFAULT_SETTINGS = {
  brandName: 'CheckOut',
  tagline: 'AI automation for technical teams',
  navLinks: [
    { label: 'Platform', href: '/platform' },
    { label: 'Solution', href: '/solution' },
    { label: 'Pricing', href: '/pricing' },
    { label: 'Resources', href: '/resources' },
  ],
  footerLinks: [
    { label: 'Documentation', href: '/resources' },
    { label: 'Privacy', href: '/privacy' },
    { label: 'Contact', href: '/contact' },
  ],
  ctaPrimary: { label: 'Start building', href: 'https://apps.checkout.pe' },
  ctaSecondary: { label: 'Book a demo', href: '#contact' },
};

const DEFAULT_HOME_SECTIONS = [
  {
    id: 'hero',
    page_slug: 'home',
    section_key: 'hero',
    section_type: 'hero',
    title: 'The AI platform to automate, integrate, and ship faster',
    subtitle:
      'Design agentic workflows, publish blueprint APIs, and build live dashboards — with guardrails, MCP servers, and SQL-backed workspace data.',
    body_json: {
      badge: 'Workflow automation · APIs · Agents',
      primaryCta: { label: 'Open Studio', href: 'https://apps.checkout.pe' },
      secondaryCta: { label: 'Watch overview', href: '#product' },
      highlights: ['Visual + code', 'MS SQL workspace', 'Enterprise-ready'],
    },
    sort_order: 10,
  },
  {
    id: 'stats',
    page_slug: 'home',
    section_key: 'stats',
    section_type: 'stats',
    title: 'Built for builders',
    subtitle: null,
    body_json: {
      items: [
        { value: '10x', label: 'Faster integrations' },
        { value: 'API', label: 'Blueprint publishing' },
        { value: 'MCP', label: 'Server connectors' },
        { value: '24/7', label: 'Automation runs' },
      ],
    },
    sort_order: 20,
  },
  {
    id: 'features',
    page_slug: 'home',
    section_key: 'features',
    section_type: 'features',
    title: 'Code when you need it. UI when you don\'t.',
    subtitle: 'Everything your team needs to go from idea to production — in one workspace.',
    body_json: {
      items: [
        {
          icon: 'workflow',
          title: 'Automation Studio',
          description: 'Orchestrate webhooks, APIs, LLMs, MCP tools, and guardrails with a live workflow canvas.',
        },
        {
          icon: 'api',
          title: 'API Builder',
          description: 'Generate REST blueprints from your database, publish slugs, and test with Bearer JWT.',
        },
        {
          icon: 'agent',
          title: 'Agent Builder',
          description: 'Standalone and managerial agents with chat, tools, and publishable public links.',
        },
        {
          icon: 'dashboard',
          title: 'Design Studio',
          description: 'AI-assisted dashboards bound to live datasources with filters and insight chat.',
        },
        {
          icon: 'mcp',
          title: 'MCP Servers',
          description: 'Connect Gmail, Slack, GitHub, and custom MCP endpoints with one config per brand.',
        },
        {
          icon: 'shield',
          title: 'Guardrails & governance',
          description: 'Tenant-scoped data, JWT-scoped APIs, and human-in-the-loop controls.',
        },
      ],
    },
    sort_order: 30,
  },
  {
    id: 'product',
    page_slug: 'home',
    section_key: 'product',
    section_type: 'split',
    title: 'Move fast. Break nothing.',
    subtitle: 'Short feedback loops keep your team in flow — replay steps, mock data, and ship with confidence.',
    body_json: {
      bullets: [
        'Re-run single workflow steps, not entire pipelines',
        'Publish blueprint GET routes to /api/your-slug',
        'Persist automations and MCP configs in SQL Server',
      ],
      imageAlt: 'Workflow canvas preview',
    },
    sort_order: 40,
  },
  {
    id: 'testimonials',
    page_slug: 'home',
    section_key: 'testimonials',
    section_type: 'testimonials',
    title: 'Teams ship AI workflows without the glue code',
    subtitle: null,
    body_json: {
      items: [
        {
          quote:
            'CheckOut replaced three internal tools — we design APIs, automate ops, and embed agents in one place.',
          author: 'Platform lead',
          company: 'Series B SaaS',
        },
        {
          quote: 'Blueprint APIs and JWT scopes let us expose customer data safely without rewriting backends.',
          author: 'Staff engineer',
          company: 'Fintech',
        },
      ],
    },
    sort_order: 50,
  },
  {
    id: 'pricing',
    page_slug: 'home',
    section_key: 'pricing',
    section_type: 'pricing',
    title: 'Start free. Scale with your team.',
    subtitle: 'Self-host the API or use our cloud — same studio experience.',
    body_json: {
      plans: [
        {
          name: 'Builder',
          price: 'Free',
          description: 'Local studio + SQL workspace',
          features: ['Automation Studio', 'API Builder', 'MCP profiles'],
        },
        {
          name: 'Team',
          price: 'Custom',
          description: 'Shared tenant + published agents',
          features: ['Everything in Builder', 'SSO-ready API', 'Priority support'],
          highlighted: true,
        },
        {
          name: 'Enterprise',
          price: 'Talk to us',
          description: 'On-prem and advanced governance',
          features: ['Dedicated control DB', 'Audit logs', 'Custom SLAs'],
        },
      ],
    },
    sort_order: 60,
  },
  {
    id: 'cta',
    page_slug: 'home',
    section_key: 'cta',
    section_type: 'cta',
    title: 'Ready to automate your stack?',
    subtitle: 'Open the studio, connect a datasource, and publish your first workflow in minutes.',
    body_json: {
      primaryCta: { label: 'Launch CheckOut Studio', href: 'https://apps.checkout.pe' },
      secondaryCta: { label: 'Contact sales', href: 'mailto:hello@checkout.pe' },
    },
    sort_order: 70,
  },
];

async function seedWebsiteCmsIfEmpty(pool) {
  const pageCount = await pool.request().query(`SELECT COUNT(*) AS c FROM dbo.website_pages`);
  if (Number(pageCount.recordset?.[0]?.c) > 0) return;

  const now = Date.now();
  await pool
    .request()
    .input('id', sql.NVarChar, 'page-home')
    .input('slug', sql.NVarChar, 'home')
    .input('title', sql.NVarChar, 'CheckOut — AI automation platform')
    .input('meta', sql.NVarChar, 'Automate workflows, build APIs, and deploy AI agents.')
    .input('updated', sql.BigInt, now)
    .query(`
      INSERT INTO dbo.website_pages (id, slug, title, meta_description, is_published, sort_order, updated_at)
      VALUES (@id, @slug, @title, @meta, 1, 0, @updated)
    `);

  for (const s of DEFAULT_HOME_SECTIONS) {
    await pool
      .request()
      .input('id', sql.NVarChar, s.id)
      .input('page', sql.NVarChar, s.page_slug)
      .input('key', sql.NVarChar, s.section_key)
      .input('type', sql.NVarChar, s.section_type)
      .input('title', sql.NVarChar, s.title)
      .input('subtitle', sql.NVarChar, s.subtitle)
      .input('body', sql.NVarChar(sql.MAX), JSON.stringify(s.body_json))
      .input('sort', sql.Int, s.sort_order)
      .input('updated', sql.BigInt, now)
      .query(`
        INSERT INTO dbo.website_sections (id, page_slug, section_key, section_type, title, subtitle, body_json, sort_order, is_visible, updated_at)
        VALUES (@id, @page, @key, @type, @title, @subtitle, @body, @sort, 1, @updated)
      `);
  }

  await pool
    .request()
    .input('key', sql.NVarChar, 'site')
    .input('body', sql.NVarChar(sql.MAX), JSON.stringify(DEFAULT_SETTINGS))
    .input('updated', sql.BigInt, now)
    .query(`
      INSERT INTO dbo.website_settings (setting_key, value_json, updated_at)
      VALUES (@key, @body, @updated)
    `);

  await pool
    .request()
    .input('key', sql.NVarChar, 'marquee')
    .input('body', sql.NVarChar(sql.MAX), JSON.stringify(DEFAULT_MARQUEE))
    .input('updated', sql.BigInt, now)
    .query(`
      INSERT INTO dbo.website_settings (setting_key, value_json, updated_at)
      VALUES (@key, @body, @updated)
    `);
}

/** Public: full page payload for marketing site */
export const getPublicWebsitePage = async (req, res) => {
  const slug = String(req.query?.slug || req.params?.slug || 'home').trim().toLowerCase() || 'home';
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    await seedWebsiteCmsIfEmpty(pool);

    const pageRs = await pool
      .request()
      .input('slug', sql.NVarChar, slug)
      .query(`
        SELECT TOP 1 id, slug, title, meta_description, updated_at
        FROM dbo.website_pages
        WHERE slug = @slug AND is_published = 1
      `);
    const page = pageRs.recordset?.[0];
    if (!page) {
      return res.status(404).json({ ok: false, message: `Page "${slug}" not found.` });
    }

    const sectionsRs = await pool.request().input('slug', sql.NVarChar, slug).query(`
      SELECT id, section_key, section_type, title, subtitle, body_json, sort_order
      FROM dbo.website_sections
      WHERE page_slug = @slug AND is_visible = 1
      ORDER BY sort_order ASC
    `);

    const settingsRs = await pool.request().query(`SELECT setting_key, value_json FROM dbo.website_settings`);
    const settings = {};
    for (const row of settingsRs.recordset || []) {
      settings[String(row.setting_key)] = parseJson(row.value_json);
    }

    const sections = (sectionsRs.recordset || []).map((row) => ({
      id: String(row.id),
      key: String(row.section_key),
      type: String(row.section_type),
      title: row.title != null ? String(row.title) : '',
      subtitle: row.subtitle != null ? String(row.subtitle) : '',
      body: parseJson(row.body_json),
      sortOrder: Number(row.sort_order) || 0,
    }));

    return res.json({
      ok: true,
      page: {
        slug: String(page.slug),
        title: String(page.title),
        metaDescription: page.meta_description != null ? String(page.meta_description) : '',
        updatedAt: Number(page.updated_at) || Date.now(),
      },
      settings: settings.site || DEFAULT_SETTINGS,
      sections,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load website content.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Admin: list pages + sections + collections (requires CMS session or platform super-admin) */
export const listWebsiteCmsAdmin = async (req, res) => {
  const admin = requireCmsAdmin(req, res);
  if (!admin) return;
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    await seedWebsiteCmsIfEmpty(pool);
    await seedWebsiteCmsCollectionsIfEmpty(pool);

    const pagesRs = await pool.request().query(`
      SELECT id, slug, title, meta_description, content_json, is_published, sort_order, updated_at
      FROM dbo.website_pages ORDER BY sort_order ASC
    `);
    const sectionsRs = await pool.request().query(`
      SELECT id, page_slug, section_key, section_type, title, subtitle, body_json, sort_order, is_visible, updated_at
      FROM dbo.website_sections ORDER BY page_slug, sort_order ASC
    `);
    const settingsRs = await pool.request().query(`SELECT setting_key, value_json, updated_at FROM dbo.website_settings`);
    const itemsRs = await pool.request().query(`
      SELECT id, collection, title, slug, summary, body_json, is_published, sort_order, updated_at
      FROM dbo.website_cms_items
      ORDER BY collection ASC, sort_order ASC, updated_at DESC
    `);
    const marquee = await ensureMarqueeSetting(pool);
    const items = (itemsRs.recordset || []).map(mapCmsItem);

    return res.json({
      ok: true,
      pages: (pagesRs.recordset || []).map((p) => ({
        id: String(p.id),
        slug: String(p.slug),
        title: String(p.title),
        metaDescription: p.meta_description != null ? String(p.meta_description) : '',
        content: parseJson(p.content_json),
        isPublished: Boolean(p.is_published),
        sortOrder: Number(p.sort_order) || 0,
        updatedAt: Number(p.updated_at) || 0,
      })),
      sections: (sectionsRs.recordset || []).map((s) => ({
        id: String(s.id),
        pageSlug: String(s.page_slug),
        sectionKey: String(s.section_key),
        sectionType: String(s.section_type),
        title: s.title != null ? String(s.title) : '',
        subtitle: s.subtitle != null ? String(s.subtitle) : '',
        body: parseJson(s.body_json),
        sortOrder: Number(s.sort_order) || 0,
        isVisible: Boolean(s.is_visible),
        updatedAt: Number(s.updated_at) || 0,
      })),
      settings: (settingsRs.recordset || []).map((r) => ({
        key: String(r.setting_key),
        value: parseJson(r.value_json),
        updatedAt: Number(r.updated_at) || 0,
      })),
      items,
      news: items.filter((i) => i.collection === 'news'),
      blog: items.filter((i) => i.collection === 'blog'),
      faqs: items.filter((i) => i.collection === 'faq'),
      addresses: items.filter((i) => i.collection === 'address'),
      marquee,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to list CMS data.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Admin: upsert section */
export const saveWebsiteSection = async (req, res) => {
  const admin = requireCmsAdmin(req, res);
  if (!admin) return;
  const section = req.body?.section ?? req.body;
  const id = String(section?.id || '').trim() || `sec-${Date.now()}`;
  const pageSlug = String(section?.pageSlug || section?.page_slug || 'home').trim();
  const sectionKey = String(section?.sectionKey || section?.section_key || '').trim();
  if (!sectionKey) {
    return res.status(400).json({ ok: false, message: 'sectionKey is required.' });
  }
  const updatedAt = Date.now();
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    const bodyJson = JSON.stringify(section?.body ?? section?.body_json ?? {});
    await pool
      .request()
      .input('id', sql.NVarChar, id)
      .input('page', sql.NVarChar, pageSlug)
      .input('key', sql.NVarChar, sectionKey)
      .input('type', sql.NVarChar, String(section?.sectionType || section?.section_type || 'custom'))
      .input('title', sql.NVarChar, String(section?.title || ''))
      .input('subtitle', sql.NVarChar, section?.subtitle != null ? String(section.subtitle) : null)
      .input('body', sql.NVarChar(sql.MAX), bodyJson)
      .input('sort', sql.Int, Number(section?.sortOrder ?? section?.sort_order) || 0)
      .input('visible', sql.Bit, section?.isVisible === false ? 0 : 1)
      .input('updated', sql.BigInt, updatedAt)
      .query(`
        MERGE dbo.website_sections AS tgt
        USING (SELECT @id AS id, @page AS page_slug, @key AS section_key) AS src
        ON tgt.page_slug = src.page_slug AND tgt.section_key = src.section_key
        WHEN MATCHED THEN UPDATE SET
          section_type = @type, title = @title, subtitle = @subtitle, body_json = @body,
          sort_order = @sort, is_visible = @visible, updated_at = @updated
        WHEN NOT MATCHED THEN INSERT (id, page_slug, section_key, section_type, title, subtitle, body_json, sort_order, is_visible, updated_at)
          VALUES (@id, @page, @key, @type, @title, @subtitle, @body, @sort, @visible, @updated);
      `);
    return res.json({ ok: true, id });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save section.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Admin: update site settings JSON */
export const saveWebsiteSettings = async (req, res) => {
  const admin = requireCmsAdmin(req, res);
  if (!admin) return;
  const value = req.body?.value ?? req.body?.settings ?? req.body;
  const updatedAt = Date.now();
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    await pool
      .request()
      .input('key', sql.NVarChar, 'site')
      .input('body', sql.NVarChar(sql.MAX), JSON.stringify(value))
      .input('updated', sql.BigInt, updatedAt)
      .query(`
        MERGE dbo.website_settings AS tgt
        USING (SELECT @key AS setting_key) AS src ON tgt.setting_key = src.setting_key
        WHEN MATCHED THEN UPDATE SET value_json = @body, updated_at = @updated
        WHEN NOT MATCHED THEN INSERT (setting_key, value_json, updated_at) VALUES (@key, @body, @updated);
      `);
    return res.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save settings.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Public: homepage partner marquee */
export const getPublicMarquee = async (req, res) => {
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    const marquee = await ensureMarqueeSetting(pool);
    const partners = marquee.partners
      .filter((partner) => partner.isVisible)
      .map((partner) => ({
        name: partner.name,
        logo: partner.logoUrl || partner.file || '',
      }))
      .filter((partner) => partner.logo);
    return res.json({
      ok: true,
      title: marquee.title,
      titleHighlight: marquee.titleHighlight,
      subtitle: marquee.subtitle,
      partners,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load marquee.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Admin: update marquee logos and copy */
export const saveMarqueeSettings = async (req, res) => {
  const admin = requireCmsAdmin(req, res);
  if (!admin) return;
  const value = normalizeMarqueeSettings(req.body?.value ?? req.body?.marquee ?? req.body);
  const updatedAt = Date.now();
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    await pool
      .request()
      .input('key', sql.NVarChar, 'marquee')
      .input('body', sql.NVarChar(sql.MAX), JSON.stringify(value))
      .input('updated', sql.BigInt, updatedAt)
      .query(`
        MERGE dbo.website_settings AS tgt
        USING (SELECT @key AS setting_key) AS src ON tgt.setting_key = src.setting_key
        WHEN MATCHED THEN UPDATE SET value_json = @body, updated_at = @updated
        WHEN NOT MATCHED THEN INSERT (setting_key, value_json, updated_at) VALUES (@key, @body, @updated);
      `);
    return res.json({ ok: true, marquee: value });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save marquee.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Admin: create/update website page */
export const saveWebsitePage = async (req, res) => {
  const admin = requireCmsAdmin(req, res);
  if (!admin) return;
  const page = req.body?.page ?? req.body;
  const id =
    String(req.params?.id || page?.id || '')
      .trim() || `page-${Date.now()}`;
  const slug = String(page?.slug || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_/]/g, '-')
    .replace(/^\/+|\/+$/g, '');
  const title = String(page?.title || '').trim();
  if (!slug || !title) {
    return res.status(400).json({ ok: false, message: 'slug and title are required.' });
  }
  const updatedAt = Date.now();
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    await pool
      .request()
      .input('id', sql.NVarChar, id)
      .input('slug', sql.NVarChar, slug)
      .input('title', sql.NVarChar, title)
      .input('meta', sql.NVarChar, page?.metaDescription != null ? String(page.metaDescription) : null)
      .input('content', sql.NVarChar(sql.MAX), JSON.stringify(page?.content ?? {}))
      .input('published', sql.Bit, page?.isPublished === false ? 0 : 1)
      .input('sort', sql.Int, Number(page?.sortOrder) || 0)
      .input('updated', sql.BigInt, updatedAt)
      .query(`
        MERGE dbo.website_pages AS tgt
        USING (SELECT @id AS id) AS src ON tgt.id = src.id
        WHEN MATCHED THEN UPDATE SET
          slug = @slug, title = @title, meta_description = @meta, content_json = @content,
          is_published = @published, sort_order = @sort, updated_at = @updated
        WHEN NOT MATCHED THEN
          INSERT (id, slug, title, meta_description, content_json, is_published, sort_order, updated_at)
          VALUES (@id, @slug, @title, @meta, @content, @published, @sort, @updated);
      `);
    return res.json({ ok: true, id, slug });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save page.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Admin: delete website page (and its sections) */
export const deleteWebsitePage = async (req, res) => {
  const admin = requireCmsAdmin(req, res);
  if (!admin) return;
  const id = String(req.params?.id || req.body?.id || '').trim();
  if (!id) return res.status(400).json({ ok: false, message: 'Page id is required.' });
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    const pageRs = await pool
      .request()
      .input('id', sql.NVarChar, id)
      .query(`SELECT TOP 1 slug FROM dbo.website_pages WHERE id = @id`);
    const slug = pageRs.recordset?.[0]?.slug;
    if (!slug) return res.status(404).json({ ok: false, message: 'Page not found.' });
    if (String(slug).toLowerCase() === 'home') {
      return res.status(400).json({ ok: false, message: 'The home page cannot be deleted.' });
    }
    await pool
      .request()
      .input('slug', sql.NVarChar, String(slug))
      .query(`DELETE FROM dbo.website_sections WHERE page_slug = @slug`);
    await pool.request().input('id', sql.NVarChar, id).query(`DELETE FROM dbo.website_pages WHERE id = @id`);
    return res.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete page.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Admin: create/update news, blog, FAQ, or address item */
export const saveWebsiteCmsItem = async (req, res) => {
  const admin = requireCmsAdmin(req, res);
  if (!admin) return;
  const item = req.body?.item ?? req.body;
  const collection = String(item?.collection || '').trim().toLowerCase();
  if (!CMS_COLLECTIONS.has(collection)) {
    return res.status(400).json({
      ok: false,
      message: `collection must be one of: ${[...CMS_COLLECTIONS].join(', ')}`,
    });
  }
  const title = String(item?.title || '').trim();
  if (!title) return res.status(400).json({ ok: false, message: 'title is required.' });
  const id = String(req.params?.id || item?.id || '').trim() || `${collection}-${Date.now()}`;
  const updatedAt = Date.now();
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    await pool
      .request()
      .input('id', sql.NVarChar, id)
      .input('collection', sql.NVarChar, collection)
      .input('title', sql.NVarChar, title)
      .input('slug', sql.NVarChar, item?.slug != null ? String(item.slug).trim() : null)
      .input('summary', sql.NVarChar(sql.MAX), item?.summary != null ? String(item.summary) : null)
      .input('body', sql.NVarChar(sql.MAX), JSON.stringify(item?.body ?? {}))
      .input('published', sql.Bit, item?.isPublished === false ? 0 : 1)
      .input('sort', sql.Int, Number(item?.sortOrder) || 0)
      .input('updated', sql.BigInt, updatedAt)
      .query(`
        MERGE dbo.website_cms_items AS tgt
        USING (SELECT @id AS id) AS src ON tgt.id = src.id
        WHEN MATCHED THEN UPDATE SET
          collection = @collection, title = @title, slug = @slug, summary = @summary,
          body_json = @body, is_published = @published, sort_order = @sort, updated_at = @updated
        WHEN NOT MATCHED THEN
          INSERT (id, collection, title, slug, summary, body_json, is_published, sort_order, updated_at)
          VALUES (@id, @collection, @title, @slug, @summary, @body, @published, @sort, @updated);
      `);
    return res.json({ ok: true, id, collection });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save CMS item.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Admin: delete CMS collection item */
export const deleteWebsiteCmsItem = async (req, res) => {
  const admin = requireCmsAdmin(req, res);
  if (!admin) return;
  const id = String(req.params?.id || req.body?.id || '').trim();
  if (!id) return res.status(400).json({ ok: false, message: 'Item id is required.' });
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    const del = await pool
      .request()
      .input('id', sql.NVarChar, id)
      .query(`DELETE FROM dbo.website_cms_items WHERE id = @id`);
    if (!del.rowsAffected?.[0]) {
      return res.status(404).json({ ok: false, message: 'Item not found.' });
    }
    return res.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete CMS item.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** Public: list published CMS collection items */
export const listPublicWebsiteCmsItems = async (req, res) => {
  const collection = String(req.query?.collection || req.params?.collection || '')
    .trim()
    .toLowerCase();
  if (collection && !CMS_COLLECTIONS.has(collection)) {
    return res.status(400).json({ ok: false, message: 'Invalid collection.' });
  }
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWebsiteCmsTables(pool);
    await seedWebsiteCmsCollectionsIfEmpty(pool);
    const rs = collection
      ? await pool
          .request()
          .input('collection', sql.NVarChar, collection)
          .query(`
            SELECT id, collection, title, slug, summary, body_json, is_published, sort_order, updated_at
            FROM dbo.website_cms_items
            WHERE collection = @collection AND is_published = 1
            ORDER BY sort_order ASC, updated_at DESC
          `)
      : await pool.request().query(`
          SELECT id, collection, title, slug, summary, body_json, is_published, sort_order, updated_at
          FROM dbo.website_cms_items
          WHERE is_published = 1
          ORDER BY collection ASC, sort_order ASC, updated_at DESC
        `);
    return res.json({ ok: true, items: (rs.recordset || []).map(mapCmsItem) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load CMS items.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
