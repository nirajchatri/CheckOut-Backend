import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth } from './auth.js';
import { HELP_ARTICLES, HELP_FAQS } from './helpSeed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCREENSHOT_DIR = path.resolve(__dirname, '../../help-content/screenshots');

function noStore(res: Response) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
}

async function ensureHelpTables(pool: sql.ConnectionPool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.HelpArticles', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.HelpArticles (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        slug NVARCHAR(80) NOT NULL,
        collection NVARCHAR(40) NOT NULL,
        module_key NVARCHAR(40) NOT NULL,
        title NVARCHAR(200) NOT NULL,
        summary NVARCHAR(500) NOT NULL,
        body NVARCHAR(MAX) NOT NULL,
        screenshot_file NVARCHAR(200) NULL,
        step_order INT NOT NULL CONSTRAINT DF_HelpArticles_step DEFAULT 0,
        sort_order INT NOT NULL CONSTRAINT DF_HelpArticles_sort DEFAULT 0,
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_HelpArticles_updated DEFAULT SYSDATETIME(),
        CONSTRAINT UQ_HelpArticles_slug UNIQUE (slug)
      );
      CREATE INDEX IX_HelpArticles_collection ON dbo.HelpArticles(collection, sort_order, step_order);
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.HelpFaqs', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.HelpFaqs (
        id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
        slug NVARCHAR(80) NOT NULL,
        module_key NVARCHAR(40) NOT NULL,
        question NVARCHAR(400) NOT NULL,
        answer NVARCHAR(MAX) NOT NULL,
        sort_order INT NOT NULL CONSTRAINT DF_HelpFaqs_sort DEFAULT 0,
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_HelpFaqs_updated DEFAULT SYSDATETIME(),
        CONSTRAINT UQ_HelpFaqs_slug UNIQUE (slug)
      );
    END
  `);
}

async function seedHelpContent(pool: sql.ConnectionPool) {
  for (const article of HELP_ARTICLES) {
    await pool
      .request()
      .input('slug', sql.NVarChar(80), article.slug)
      .input('collection', sql.NVarChar(40), article.collection)
      .input('moduleKey', sql.NVarChar(40), article.moduleKey)
      .input('title', sql.NVarChar(200), article.title)
      .input('summary', sql.NVarChar(500), article.summary)
      .input('body', sql.NVarChar(sql.MAX), article.body)
      .input('screenshot', sql.NVarChar(200), article.screenshotFile)
      .input('stepOrder', sql.Int, article.stepOrder)
      .input('sortOrder', sql.Int, article.sortOrder)
      .query(`
        MERGE dbo.HelpArticles AS target
        USING (SELECT @slug AS slug) AS source
        ON target.slug = source.slug
        WHEN MATCHED THEN
          UPDATE SET collection = @collection, module_key = @moduleKey, title = @title, summary = @summary,
                     body = @body, screenshot_file = @screenshot, step_order = @stepOrder, sort_order = @sortOrder,
                     updated_at = SYSDATETIME()
        WHEN NOT MATCHED THEN
          INSERT (slug, collection, module_key, title, summary, body, screenshot_file, step_order, sort_order)
          VALUES (@slug, @collection, @moduleKey, @title, @summary, @body, @screenshot, @stepOrder, @sortOrder);
      `);
  }
  for (const faq of HELP_FAQS) {
    await pool
      .request()
      .input('slug', sql.NVarChar(80), faq.slug)
      .input('moduleKey', sql.NVarChar(40), faq.moduleKey)
      .input('question', sql.NVarChar(400), faq.question)
      .input('answer', sql.NVarChar(sql.MAX), faq.answer)
      .input('sortOrder', sql.Int, faq.sortOrder)
      .query(`
        MERGE dbo.HelpFaqs AS target
        USING (SELECT @slug AS slug) AS source
        ON target.slug = source.slug
        WHEN MATCHED THEN
          UPDATE SET module_key = @moduleKey, question = @question, answer = @answer,
                     sort_order = @sortOrder, updated_at = SYSDATETIME()
        WHEN NOT MATCHED THEN
          INSERT (slug, module_key, question, answer, sort_order)
          VALUES (@slug, @moduleKey, @question, @answer, @sortOrder);
      `);
  }
}

function mapArticle(row: Record<string, unknown>) {
  const file = row.screenshot_file != null ? String(row.screenshot_file) : '';
  return {
    id: Number(row.id) || 0,
    slug: String(row.slug || ''),
    collection: String(row.collection || ''),
    moduleKey: String(row.module_key || ''),
    title: String(row.title || ''),
    summary: String(row.summary || ''),
    body: String(row.body || ''),
    screenshotFile: file,
    screenshotUrl: file ? `/api/help/screenshots/${encodeURIComponent(file)}` : '',
    stepOrder: Number(row.step_order) || 0,
    sortOrder: Number(row.sort_order) || 0,
  };
}

export function registerHelpRoutes(app: Express) {
  void (async () => {
    try {
      const pool = await getPool();
      await ensureHelpTables(pool);
      await seedHelpContent(pool);
    } catch (error) {
      console.warn('[help] seed skipped:', error instanceof Error ? error.message : error);
    }
  })();

  app.get('/api/help/screenshots/:file', (req: Request, res: Response) => {
    const file = path.basename(String(req.params.file || ''));
    if (!/^[a-z0-9._-]+\.png$/i.test(file)) {
      return res.status(400).json({ ok: false, message: 'Invalid screenshot.' });
    }
    const full = path.join(SCREENSHOT_DIR, file);
    if (!full.startsWith(SCREENSHOT_DIR) || !fs.existsSync(full)) {
      return res.status(404).json({ ok: false, message: 'Screenshot not found.' });
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.sendFile(full);
  });

  app.get('/api/help', requireAuth, async (_req: Request, res: Response) => {
    noStore(res);
    try {
      const pool = await getPool();
      await ensureHelpTables(pool);
      await seedHelpContent(pool);
      const articles = await pool.request().query(`
        SELECT id, slug, collection, module_key, title, summary, body, screenshot_file, step_order, sort_order
        FROM dbo.HelpArticles
        ORDER BY collection ASC, sort_order ASC, step_order ASC, id ASC
      `);
      const faqs = await pool.request().query(`
        SELECT id, slug, module_key, question, answer, sort_order
        FROM dbo.HelpFaqs
        ORDER BY sort_order ASC, id ASC
      `);
      return res.json({
        ok: true,
        articles: (articles.recordset || []).map((row: Record<string, unknown>) => mapArticle(row)),
        faqs: (faqs.recordset || []).map((row: Record<string, unknown>) => ({
          id: Number(row.id) || 0,
          slug: String(row.slug || ''),
          moduleKey: String(row.module_key || ''),
          question: String(row.question || ''),
          answer: String(row.answer || ''),
          sortOrder: Number(row.sort_order) || 0,
        })),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load help content.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
