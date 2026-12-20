import { getSeedPageBySlug, getWebsitePagesSeed } from '../content/websitePagesSeed.js';
import { getPool, sql } from './pool.js';

/** Catalog of CheckOut-Website routes. */
export const CHECKOUT_WEBSITE_PAGES = [
  { slug: 'home', route: '/', title: 'Home', badge: 'Marketing', pageType: 'landing', sortOrder: 10 },
  { slug: 'about-us', route: '/about-us', title: 'About CheckOut.pe', badge: 'Company', pageType: 'marketing', sortOrder: 20 },
  { slug: 'our-team', route: '/our-team', title: 'Our team', badge: 'Company', pageType: 'marketing', sortOrder: 30 },
  { slug: 'career', route: '/career', title: 'Careers at CheckOut.pe', badge: 'Company', pageType: 'marketing', sortOrder: 40 },
  { slug: 'why-choose-us', route: '/why-choose-us', title: 'Why choose CheckOut.pe', badge: 'Company', pageType: 'marketing', sortOrder: 50 },
  { slug: 'manifesto', route: '/manifesto', title: 'Our manifesto', badge: 'Company', pageType: 'marketing', sortOrder: 60 },
  { slug: 'customers', route: '/customers', title: 'Our customers', badge: 'Company', pageType: 'marketing', sortOrder: 70 },
  { slug: 'testimonials', route: '/testimonials', title: 'Testimonials', badge: 'Company', pageType: 'marketing', sortOrder: 80 },
  { slug: 'case-studies', route: '/case-studies', title: 'Case studies', badge: 'Company', pageType: 'marketing', sortOrder: 90 },
  { slug: 'services', route: '/services', title: 'Our services', badge: 'Company', pageType: 'marketing', sortOrder: 100 },
  { slug: 'use-cases', route: '/use-cases', title: 'Use cases', badge: 'Company', pageType: 'marketing', sortOrder: 110 },
  { slug: 'features', route: '/features', title: 'Platform features', badge: 'Platform', pageType: 'marketing', sortOrder: 120 },
  { slug: 'dicgc-insurance', route: '/dicgc-insurance', title: 'DICGC insurance', badge: 'Platform', pageType: 'marketing', sortOrder: 130 },
  { slug: 'integrations', route: '/integrations', title: 'Integrations', badge: 'Platform', pageType: 'marketing', sortOrder: 140 },
  { slug: 'help-center', route: '/help-center', title: 'Help center', badge: 'Support', pageType: 'marketing', sortOrder: 150 },
  { slug: 'contact', route: '/contact', title: 'Contact', badge: 'Support', pageType: 'contact', sortOrder: 160 },
  { slug: 'fd-calculator', route: '/fd-calculator', title: 'FD Calculator', badge: 'Platform', pageType: 'tool', sortOrder: 170 },
  { slug: 'pitch-deck', route: '/pitch-deck', title: 'Pitch deck', badge: 'Investors', pageType: 'tool', sortOrder: 180 },
  { slug: 'privacy-policy', route: '/privacy-policy', title: 'Privacy policy', badge: 'Legal', pageType: 'legal', sortOrder: 190 },
  { slug: 'terms-and-conditions', route: '/terms-and-conditions', title: 'Terms and conditions', badge: 'Legal', pageType: 'legal', sortOrder: 200 },
  { slug: 'login', route: '/login', title: 'Login', badge: 'Account', pageType: 'auth', sortOrder: 210 },
  { slug: 'admin', route: '/admin', title: 'Website CMS Admin', badge: 'Admin', pageType: 'admin', sortOrder: 220 },
];

function newSectionId() {
  return `sec-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`;
}

/** Normalize legacy {title,body,bullets} sections into typed CMS sections. */
export function normalizePageSections(sections) {
  if (!Array.isArray(sections)) return [];
  return sections.map((raw, index) => {
    if (!raw || typeof raw !== 'object') {
      return { id: newSectionId(), type: 'text', title: `Section ${index + 1}`, body: '' };
    }
    if (raw.type) {
      return {
        id: String(raw.id || newSectionId()),
        type: String(raw.type),
        badge: raw.badge != null ? String(raw.badge) : '',
        title: raw.title != null ? String(raw.title) : '',
        subtitle: raw.subtitle != null ? String(raw.subtitle) : '',
        body: raw.body != null ? String(raw.body) : '',
        image: raw.image != null ? String(raw.image) : '',
        ctaLabel: raw.ctaLabel != null ? String(raw.ctaLabel) : '',
        ctaPath: raw.ctaPath != null ? String(raw.ctaPath) : '',
        items: Array.isArray(raw.items) ? raw.items : undefined,
        files: Array.isArray(raw.files) ? raw.files : undefined,
      };
    }
    const bullets = Array.isArray(raw.bullets) ? raw.bullets.filter(Boolean) : [];
    const bodyParts = [String(raw.body || '')];
    if (bullets.length) {
      bodyParts.push(bullets.map((b) => `• ${b}`).join('\n'));
    }
    return {
      id: String(raw.id || newSectionId()),
      type: 'text',
      title: String(raw.title || ''),
      body: bodyParts.filter(Boolean).join('\n\n'),
      image: '',
      badge: '',
      subtitle: '',
    };
  });
}

function buildContentPayload(seedPage, meta = {}) {
  if (!seedPage) {
    return {
      intro: '',
      bannerImage: '',
      bannerBadge: '',
      sections: [],
      highlights: [],
      faqs: [],
      ctaLabel: '',
      ctaRoute: '',
      ...meta,
    };
  }
  return {
    intro: seedPage.intro || '',
    bannerImage: seedPage.bannerImage || '',
    bannerBadge: seedPage.bannerBadge || seedPage.badge || '',
    sections: normalizePageSections(seedPage.sections || []),
    highlights: Array.isArray(seedPage.highlights) ? seedPage.highlights : [],
    faqs: Array.isArray(seedPage.faqs) ? seedPage.faqs : [],
    ctaLabel: seedPage.ctaLabel || '',
    ctaRoute: seedPage.ctaRoute || '',
    ...meta,
  };
}

function contentLooksEmpty(content) {
  if (!content || typeof content !== 'object') return true;
  const intro = String(content.intro || '').trim();
  const sections = Array.isArray(content.sections) ? content.sections : [];
  const highlights = Array.isArray(content.highlights) ? content.highlights : [];
  const faqs = Array.isArray(content.faqs) ? content.faqs : [];
  const body = String(content.body || '').trim();
  const banner = String(content.bannerImage || '').trim();
  return !intro && !body && !banner && sections.length === 0 && highlights.length === 0 && faqs.length === 0;
}

async function ensureCmsPagesTable(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.cms_pages', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.cms_pages (
        page_id NVARCHAR(80) NOT NULL PRIMARY KEY,
        slug NVARCHAR(120) NOT NULL,
        route NVARCHAR(180) NOT NULL,
        title NVARCHAR(512) NOT NULL,
        badge NVARCHAR(80) NOT NULL CONSTRAINT DF_cms_pages_badge DEFAULT (''),
        page_type NVARCHAR(40) NOT NULL CONSTRAINT DF_cms_pages_type DEFAULT ('marketing'),
        meta_description NVARCHAR(1024) NULL,
        content_json NVARCHAR(MAX) NULL,
        is_published BIT NOT NULL CONSTRAINT DF_cms_pages_published DEFAULT (1),
        sort_order INT NOT NULL CONSTRAINT DF_cms_pages_sort DEFAULT (0),
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_cms_pages_updated DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT UQ_cms_pages_slug UNIQUE (slug),
        CONSTRAINT UQ_cms_pages_route UNIQUE (route)
      );
      CREATE INDEX IX_cms_pages_sort ON dbo.cms_pages (sort_order, is_published);
    END
  `);
}

export async function ensureCmsPagesSeeded() {
  const pool = await getPool();
  await ensureCmsPagesTable(pool);
  const seed = getWebsitePagesSeed();
  const seedBySlug = new Map((seed.pages || []).map((p) => [p.slug, p]));

  for (const page of CHECKOUT_WEBSITE_PAGES) {
    const seedPage = seedBySlug.get(page.slug) || getSeedPageBySlug(page.slug);
    const contentJson = JSON.stringify(buildContentPayload(seedPage));
    const metaDescription = String(seedPage?.intro || '').slice(0, 300);

    await pool
      .request()
      .input('page_id', sql.NVarChar(80), page.slug)
      .input('slug', sql.NVarChar(120), page.slug)
      .input('route', sql.NVarChar(180), page.route)
      .input('title', sql.NVarChar(512), page.title)
      .input('badge', sql.NVarChar(80), page.badge)
      .input('page_type', sql.NVarChar(40), page.pageType)
      .input('meta', sql.NVarChar(1024), metaDescription || null)
      .input('content', sql.NVarChar(sql.MAX), contentJson)
      .input('sort_order', sql.Int, page.sortOrder)
      .query(`
        MERGE dbo.cms_pages AS tgt
        USING (SELECT @page_id AS page_id) AS src ON tgt.page_id = src.page_id
        WHEN MATCHED THEN UPDATE SET
          slug = @slug,
          route = @route,
          title = @title,
          badge = @badge,
          page_type = @page_type,
          meta_description = CASE
            WHEN tgt.meta_description IS NULL OR LTRIM(RTRIM(tgt.meta_description)) = '' THEN @meta
            ELSE tgt.meta_description
          END,
          content_json = CASE
            WHEN tgt.content_json IS NULL
              OR LTRIM(RTRIM(tgt.content_json)) = ''
              OR tgt.content_json = N'{}'
            THEN @content
            ELSE tgt.content_json
          END,
          sort_order = @sort_order,
          updated_at = SYSUTCDATETIME()
        WHEN NOT MATCHED THEN INSERT
          (page_id, slug, route, title, badge, page_type, meta_description, content_json, is_published, sort_order, updated_at)
          VALUES (@page_id, @slug, @route, @title, @badge, @page_type, @meta, @content, 1, @sort_order, SYSUTCDATETIME());
      `);
  }

  // Backfill empty/legacy content payloads without overwriting real edits.
  const existing = await pool.request().query(`
    SELECT page_id, slug, content_json FROM dbo.cms_pages
  `);
  for (const row of existing.recordset || []) {
    let parsed = {};
    try {
      parsed = row.content_json ? JSON.parse(String(row.content_json)) : {};
    } catch {
      parsed = {};
    }
    if (!contentLooksEmpty(parsed)) continue;
    const seedPage = seedBySlug.get(String(row.slug)) || getSeedPageBySlug(String(row.slug));
    if (!seedPage) continue;
    const filled = buildContentPayload(seedPage);
    await pool
      .request()
      .input('page_id', sql.NVarChar(80), String(row.page_id))
      .input('content', sql.NVarChar(sql.MAX), JSON.stringify(filled))
      .input('meta', sql.NVarChar(1024), String(seedPage.intro || '').slice(0, 300) || null)
      .query(`
        UPDATE dbo.cms_pages
        SET content_json = @content,
            meta_description = COALESCE(NULLIF(LTRIM(RTRIM(meta_description)), ''), @meta),
            updated_at = SYSUTCDATETIME()
        WHERE page_id = @page_id
      `);
  }
}

function mapPageRow(row) {
  let content = {};
  if (row.content_json) {
    try {
      content = JSON.parse(String(row.content_json));
    } catch {
      content = {};
    }
  }
  if (contentLooksEmpty(content)) {
    const seedPage = getSeedPageBySlug(String(row.slug));
    if (seedPage) content = buildContentPayload(seedPage);
  }
  if (!Array.isArray(content.faqs)) content.faqs = [];
  content.sections = normalizePageSections(content.sections);
  if (!Array.isArray(content.highlights)) content.highlights = [];
  if (content.intro == null) content.intro = '';
  if (content.bannerImage == null) content.bannerImage = '';
  if (content.bannerBadge == null) content.bannerBadge = '';

  return {
    id: String(row.page_id),
    slug: String(row.slug),
    route: String(row.route),
    title: String(row.title),
    badge: String(row.badge || ''),
    pageType: String(row.page_type || 'marketing'),
    metaDescription: row.meta_description != null ? String(row.meta_description) : '',
    content,
    isPublished: Boolean(row.is_published),
    sortOrder: Number(row.sort_order) || 0,
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now(),
    source: 'checkout',
  };
}

export async function listCmsPagesFromCheckoutDb() {
  const pool = await getPool();
  await ensureCmsPagesSeeded();
  const rs = await pool.request().query(`
    SELECT page_id, slug, route, title, badge, page_type, meta_description, content_json,
           is_published, sort_order, updated_at
    FROM dbo.cms_pages
    ORDER BY sort_order ASC, title ASC
  `);
  return (rs.recordset || []).map(mapPageRow);
}

export async function getCmsPageFromCheckoutDb(slugOrId, { publishedOnly = false } = {}) {
  const pool = await getPool();
  await ensureCmsPagesSeeded();
  const key = String(slugOrId || '').trim();
  if (!key) return null;
  const rs = await pool
    .request()
    .input('key', sql.NVarChar(180), key)
    .query(`
      SELECT page_id, slug, route, title, badge, page_type, meta_description, content_json,
             is_published, sort_order, updated_at
      FROM dbo.cms_pages
      WHERE page_id = @key OR slug = @key OR route = @key
    `);
  const row = rs.recordset?.[0];
  if (!row) return null;
  if (publishedOnly && !row.is_published) return null;
  return mapPageRow(row);
}

export async function saveCmsPageToCheckoutDb(page) {
  const pool = await getPool();
  await ensureCmsPagesTable(pool);
  const slug = String(page.slug || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_/]/g, '-')
    .replace(/^\/+|\/+$/g, '');
  const title = String(page.title || '').trim();
  if (!slug || !title) {
    throw new Error('slug and title are required.');
  }
  const pageId = String(page.id || page.page_id || slug).trim() || slug;
  const route = String(page.route || `/${slug}`).trim() || `/${slug}`;

  const incoming = page.content && typeof page.content === 'object' ? page.content : {};
  const seedPage = getSeedPageBySlug(slug);
  const content = {
    intro: incoming.intro != null ? String(incoming.intro) : seedPage?.intro || '',
    bannerImage:
      incoming.bannerImage != null ? String(incoming.bannerImage) : seedPage?.bannerImage || '',
    bannerBadge:
      incoming.bannerBadge != null ? String(incoming.bannerBadge) : seedPage?.bannerBadge || '',
    sections: normalizePageSections(
      Array.isArray(incoming.sections)
        ? incoming.sections
        : Array.isArray(seedPage?.sections)
          ? seedPage.sections
          : []
    ),
    highlights: Array.isArray(incoming.highlights)
      ? incoming.highlights
      : Array.isArray(seedPage?.highlights)
        ? seedPage.highlights
        : [],
    faqs: Array.isArray(incoming.faqs)
      ? incoming.faqs
      : Array.isArray(seedPage?.faqs)
        ? seedPage.faqs
        : [],
    ctaLabel: incoming.ctaLabel != null ? String(incoming.ctaLabel) : seedPage?.ctaLabel || '',
    ctaRoute: incoming.ctaRoute != null ? String(incoming.ctaRoute) : seedPage?.ctaRoute || '',
  };
  if (incoming.body != null && !content.intro && !content.sections.length) {
    content.body = String(incoming.body);
  }

  const meta =
    page.metaDescription != null
      ? String(page.metaDescription)
      : String(content.intro || '').slice(0, 300);

  await pool
    .request()
    .input('page_id', sql.NVarChar(80), pageId)
    .input('slug', sql.NVarChar(120), slug)
    .input('route', sql.NVarChar(180), route)
    .input('title', sql.NVarChar(512), title)
    .input('badge', sql.NVarChar(80), String(page.badge || 'Custom'))
    .input('page_type', sql.NVarChar(40), String(page.pageType || page.page_type || 'marketing'))
    .input('meta', sql.NVarChar(1024), meta || null)
    .input('content', sql.NVarChar(sql.MAX), JSON.stringify(content))
    .input('published', sql.Bit, page.isPublished === false ? 0 : 1)
    .input('sort_order', sql.Int, Number(page.sortOrder) || 0)
    .query(`
      MERGE dbo.cms_pages AS tgt
      USING (SELECT @page_id AS page_id) AS src ON tgt.page_id = src.page_id
      WHEN MATCHED THEN UPDATE SET
        slug = @slug, route = @route, title = @title, badge = @badge, page_type = @page_type,
        meta_description = @meta, content_json = @content, is_published = @published,
        sort_order = @sort_order, updated_at = SYSUTCDATETIME()
      WHEN NOT MATCHED THEN INSERT
        (page_id, slug, route, title, badge, page_type, meta_description, content_json, is_published, sort_order, updated_at)
        VALUES (@page_id, @slug, @route, @title, @badge, @page_type, @meta, @content, @published, @sort_order, SYSUTCDATETIME());
    `);
  return { id: pageId, slug, route };
}

export async function deleteCmsPageFromCheckoutDb(idOrSlug) {
  const pool = await getPool();
  await ensureCmsPagesTable(pool);
  const key = String(idOrSlug || '').trim();
  if (!key) throw new Error('Page id is required.');
  if (['home', 'admin', 'login'].includes(key)) {
    throw new Error('This page cannot be deleted.');
  }
  const result = await pool
    .request()
    .input('key', sql.NVarChar(80), key)
    .query(`
      DELETE FROM dbo.cms_pages
      WHERE page_id = @key OR slug = @key;
      SELECT @@ROWCOUNT AS deleted;
    `);
  const deleted = Number(result.recordset?.[0]?.deleted || 0);
  if (!deleted) throw new Error('Page not found.');
  return { deleted: true, id: key };
}

export async function listCmsFaqsFromCheckoutDb() {
  const pages = await listCmsPagesFromCheckoutDb();
  const faqs = [];
  for (const page of pages) {
    const list = Array.isArray(page.content?.faqs) ? page.content.faqs : [];
    list.forEach((faq, index) => {
      faqs.push({
        id: `${page.slug}-faq-${index + 1}`,
        collection: 'faq',
        title: String(faq.question || faq.title || ''),
        slug: `${page.slug}-faq-${index + 1}`,
        summary: String(faq.answer || '').slice(0, 160),
        body: {
          pageSlug: page.slug,
          answer: String(faq.answer || ''),
          question: String(faq.question || faq.title || ''),
        },
        isPublished: page.isPublished,
        sortOrder: page.sortOrder * 100 + (index + 1),
        updatedAt: page.updatedAt,
        source: 'checkout',
      });
    });
  }
  return faqs;
}
