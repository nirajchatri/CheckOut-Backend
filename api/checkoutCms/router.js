import { Router } from 'express';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import {
  CMS_IMAGE_KEYS,
  mergeCmsPayload,
  mergeFdRates,
  mergeSectionOrder,
} from './content/cmsDefaults.js';
import { isSqlConfigured } from './db/config.js';
import { generateOtp, hashValue } from './crypto.js';
import { createMailer, getMailConfigSummary, sendMail } from './mailer.js';
import { registerGoogleAuthRoutes } from './registerGoogleAuth.js';
import { isGoogleOAuthConfigured } from './googleOAuth.js';
import { upload } from './multer.js';
import { getStorageMode, readContent, writeContent } from './store.js';
import {
  getMimeTypeForFile,
  isAllowedImageField,
  removeMediaUrl,
  resolveMediaPath,
  saveUploadedImage,
} from './uploads.js';
import { isPlatformSuperAdminEmail } from '../lib/platformSuperAdmin.js';

const ADMIN_EMAIL = (process.env.CMS_ADMIN_EMAIL ?? 'checkout.pe@gmail.com').toLowerCase();
const JWT_SECRET = process.env.JWT_SECRET ?? 'change-me-in-production';
const COOKIE_NAME = 'checkout_cms_session';
const OTP_TTL_MS = 10 * 60 * 1000;

const otpStore = new Map();

function getJwtSecret() {
  if (process.env.NODE_ENV === 'production' && JWT_SECRET === 'change-me-in-production') {
    throw new Error('JWT_SECRET must be set in production.');
  }
  return JWT_SECRET;
}

function authMiddleware(req, res, next) {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  try {
    const payload = jwt.verify(token, getJwtSecret());
    if (payload.email?.toLowerCase() !== ADMIN_EMAIL) {
      res.status(403).json({ error: 'Access denied.' });
      return;
    }
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired session.' });
  }
}

export const checkoutCmsRouter = Router();
const isProduction = process.env.NODE_ENV === 'production';

registerGoogleAuthRoutes(checkoutCmsRouter, {
  adminEmail: ADMIN_EMAIL,
  cmsCookieName: COOKIE_NAME,
  getJwtSecret,
  isProduction,
});

checkoutCmsRouter.get('/cms/health', async (_req, res) => {
  const mail = getMailConfigSummary();
  const payload = {
    ok: true,
    storage: getStorageMode(),
    sqlConfigured: isSqlConfigured(),
    mail: {
      ...mail,
      ready: mail.mode !== 'none',
    },
    googleOAuthConfigured: isGoogleOAuthConfigured(),
  };

  if (isSqlConfigured()) {
    try {
      const { getPool } = await import('./db/pool.js');
      const pool = await getPool();
      await pool.request().query('SELECT 1 AS ok');
      payload.sqlConnected = true;
    } catch (error) {
      payload.sqlConnected = false;
      payload.sqlError = error instanceof Error ? error.message : String(error);
    }
  }

  res.json(payload);
});

checkoutCmsRouter.get('/content', async (_req, res) => {
  try {
    const stored = await readContent();
    res.json({
      ...mergeCmsPayload(stored),
      updatedAt: stored.updatedAt,
    });
  } catch (error) {
    console.error('Failed to read content:', error);
    res.status(500).json({ error: 'Unable to load content.' });
  }
});

function studioOrCmsAuth(req, res, next) {
  const email = String(req.context?.email || req.headers['x-user-email'] || '')
    .trim()
    .toLowerCase();
  if (email && isPlatformSuperAdminEmail(email)) {
    next();
    return;
  }
  return authMiddleware(req, res, next);
}

/** Public: published page by slug (used by CheckOut-Website). */
checkoutCmsRouter.get('/cms/pages/public/:slug', async (req, res) => {
  try {
    if (!isSqlConfigured()) {
      res.status(503).json({ ok: false, message: 'Website content store is not configured.' });
      return;
    }
    const { getCmsPageFromCheckoutDb } = await import('./db/cmsPages.js');
    const page = await getCmsPageFromCheckoutDb(req.params.slug, { publishedOnly: true });
    if (!page) {
      res.status(404).json({ ok: false, message: 'Page not found.' });
      return;
    }
    res.json({ ok: true, page });
  } catch (error) {
    console.error('Failed to load public cms page:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to load page.',
    });
  }
});

/** List all CheckOut-Website pages for admin. */
checkoutCmsRouter.get('/cms/pages', studioOrCmsAuth, async (_req, res) => {
  try {
    if (!isSqlConfigured()) {
      res.status(503).json({ ok: false, message: 'Website content store is not configured.' });
      return;
    }
    const { listCmsPagesFromCheckoutDb } = await import('./db/cmsPages.js');
    const pages = await listCmsPagesFromCheckoutDb();
    res.json({ ok: true, pages });
  } catch (error) {
    console.error('Failed to list cms pages:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to list website pages.',
    });
  }
});

checkoutCmsRouter.get('/cms/faqs', studioOrCmsAuth, async (_req, res) => {
  try {
    if (!isSqlConfigured()) {
      res.status(503).json({ ok: false, message: 'Website content store is not configured.' });
      return;
    }
    const { listCmsFaqsFromCheckoutDb } = await import('./db/cmsPages.js');
    const faqs = await listCmsFaqsFromCheckoutDb();
    res.json({ ok: true, faqs });
  } catch (error) {
    console.error('Failed to list cms faqs:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to list FAQs.',
    });
  }
});

checkoutCmsRouter.post('/cms/pages', studioOrCmsAuth, async (req, res) => {
  try {
    if (!isSqlConfigured()) {
      res.status(503).json({ ok: false, message: 'Website content store is not configured.' });
      return;
    }
    const { saveCmsPageToCheckoutDb } = await import('./db/cmsPages.js');
    const saved = await saveCmsPageToCheckoutDb(req.body?.page ?? req.body);
    res.json({ ok: true, ...saved });
  } catch (error) {
    console.error('Failed to save cms page:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to save website page.',
    });
  }
});

checkoutCmsRouter.delete('/cms/pages/:id', studioOrCmsAuth, async (req, res) => {
  try {
    if (!isSqlConfigured()) {
      res.status(503).json({ ok: false, message: 'Website content store is not configured.' });
      return;
    }
    const { deleteCmsPageFromCheckoutDb } = await import('./db/cmsPages.js');
    const result = await deleteCmsPageFromCheckoutDb(req.params.id);
    res.json({ ok: true, ...result });
  } catch (error) {
    console.error('Failed to delete cms page:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to delete website page.',
    });
  }
});

checkoutCmsRouter.get('/cms/menu/public', async (_req, res) => {
  try {
    if (!isSqlConfigured()) {
      res.status(503).json({ ok: false, message: 'Website content store is not configured.' });
      return;
    }
    const { listCmsMenuFromCheckoutDb } = await import('./db/cmsMenu.js');
    const items = await listCmsMenuFromCheckoutDb({ visibleOnly: true });
    res.json({ ok: true, items });
  } catch (error) {
    console.error('Failed to list public menu:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to load menu.',
    });
  }
});

checkoutCmsRouter.get('/cms/menu', studioOrCmsAuth, async (_req, res) => {
  try {
    if (!isSqlConfigured()) {
      res.status(503).json({ ok: false, message: 'Website content store is not configured.' });
      return;
    }
    const { listCmsMenuFromCheckoutDb } = await import('./db/cmsMenu.js');
    const items = await listCmsMenuFromCheckoutDb();
    res.json({ ok: true, items });
  } catch (error) {
    console.error('Failed to list cms menu:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to load menu.',
    });
  }
});

checkoutCmsRouter.put('/cms/menu', studioOrCmsAuth, async (req, res) => {
  try {
    if (!isSqlConfigured()) {
      res.status(503).json({ ok: false, message: 'Website content store is not configured.' });
      return;
    }
    const { saveCmsMenuToCheckoutDb } = await import('./db/cmsMenu.js');
    const items = await saveCmsMenuToCheckoutDb(req.body?.items ?? []);
    res.json({ ok: true, items });
  } catch (error) {
    console.error('Failed to save cms menu:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to save menu.',
    });
  }
});

checkoutCmsRouter.post('/cms/uploads', studioOrCmsAuth, async (req, res) => {
  try {
    const dataUrl = req.body?.dataUrl;
    const folder = req.body?.folder || 'Pages';
    if (!dataUrl) {
      res.status(400).json({ ok: false, message: 'dataUrl is required.' });
      return;
    }
    const { saveUploadedDataUrl } = await import('./uploads.js');
    const url = saveUploadedDataUrl(dataUrl, folder);
    res.json({ ok: true, url });
  } catch (error) {
    console.error('Failed to upload CMS image:', error);
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : 'Unable to upload image.',
    });
  }
});

checkoutCmsRouter.post('/auth/request-otp', async (req, res) => {
  const email = String(req.body?.email ?? '')
    .trim()
    .toLowerCase();

  if (email !== ADMIN_EMAIL) {
    res.status(403).json({ error: 'This email is not authorized for CMS access.' });
    return;
  }

  const otp = generateOtp();
  otpStore.set(email, {
    hash: hashValue(otp),
    expiresAt: Date.now() + OTP_TTL_MS,
  });

  const subject = 'CheckOut CMS login code';
  const text = `Your CheckOut CMS login code is ${otp}. It expires in 10 minutes.`;

  try {
    const mailer = await createMailer();
    if (mailer) {
      await sendMail(mailer, {
        to: email,
        subject,
        text,
      });
    } else {
      console.log(`[CMS OTP] ${email}: ${otp}`);
    }

    res.json({
      message: mailer
        ? 'OTP sent to your email.'
        : 'OTP generated (check server console in development).',
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error('Failed to send OTP email:', error);
    res.status(500).json({
      error: 'Failed to send OTP email.',
      detail: process.env.NODE_ENV === 'production' ? undefined : detail,
    });
  }
});

checkoutCmsRouter.post('/auth/verify-otp', (req, res) => {
  const email = String(req.body?.email ?? '')
    .trim()
    .toLowerCase();
  const otp = String(req.body?.otp ?? '').trim();

  if (email !== ADMIN_EMAIL) {
    res.status(403).json({ error: 'This email is not authorized for CMS access.' });
    return;
  }

  const record = otpStore.get(email);
  if (!record || record.expiresAt < Date.now()) {
    otpStore.delete(email);
    res.status(400).json({ error: 'OTP expired or not requested.' });
    return;
  }

  if (hashValue(otp) !== record.hash) {
    res.status(400).json({ error: 'Invalid OTP' });
    return;
  }

  otpStore.delete(email);

  const token = jwt.sign({ email }, getJwtSecret(), { expiresIn: '8h' });

  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000,
  });

  res.json({ message: 'Login successful.' });
});

checkoutCmsRouter.post('/auth/logout', (_req, res) => {
  res.clearCookie(COOKIE_NAME);
  res.json({ message: 'Logged out.' });
});

checkoutCmsRouter.get('/auth/me', authMiddleware, (_req, res) => {
  res.json({ email: ADMIN_EMAIL, authenticated: true });
});

checkoutCmsRouter.put('/content', authMiddleware, async (req, res) => {
  const incomingContent = req.body?.content;
  const incomingFdRates = req.body?.fdRates;
  const incomingSections = req.body?.sections;
  const incomingSectionOrder = req.body?.sectionOrder;

  if (!incomingContent || typeof incomingContent !== 'object') {
    res.status(400).json({ error: 'Invalid content payload.' });
    return;
  }

  const previous = await readContent();
  const sanitized = {};
  for (const [key, value] of Object.entries(incomingContent)) {
    if (typeof value === 'string') {
      sanitized[key] = value;
    }
  }

  for (const key of CMS_IMAGE_KEYS) {
    const previousUrl = previous.content[key];
    const nextUrl = sanitized[key] ?? '';
    if (previousUrl && previousUrl !== nextUrl && previousUrl.startsWith('/api/media/')) {
      removeMediaUrl(previousUrl);
    }
  }

  try {
    const stored = {
      content: sanitized,
      fdRates: Array.isArray(incomingFdRates)
        ? mergeFdRates(incomingFdRates)
        : mergeFdRates(previous.fdRates),
      sections:
        incomingSections && typeof incomingSections === 'object'
          ? { ...previous.sections, ...incomingSections }
          : previous.sections,
      sectionOrder: Array.isArray(incomingSectionOrder)
        ? mergeSectionOrder(incomingSectionOrder)
        : mergeSectionOrder(previous.sectionOrder),
      updatedAt: new Date().toISOString(),
    };
    await writeContent(stored);
    res.json({
      ...mergeCmsPayload(stored),
      updatedAt: stored.updatedAt,
    });
  } catch (error) {
    console.error('Failed to save content:', error);
    res.status(500).json({ error: 'Unable to save content.' });
  }
});

checkoutCmsRouter.post('/upload', authMiddleware, upload.single('file'), async (req, res) => {
  const fieldKey = String(req.body?.fieldKey ?? req.query?.fieldKey ?? '').trim();
  const file = req.file;

  if (!fieldKey || !isAllowedImageField(fieldKey, CMS_IMAGE_KEYS)) {
    res.status(400).json({ error: 'Invalid image field key.' });
    return;
  }

  if (!file) {
    res.status(400).json({ error: 'No image file provided.' });
    return;
  }

  try {
    const stored = await readContent();
    const isFdBankImage = fieldKey.startsWith('fd.logo.') || fieldKey.startsWith('fd.hero.');
    const previous = isFdBankImage ? '' : stored.content[fieldKey];
    const url = saveUploadedImage(fieldKey, file.buffer, file.mimetype);

    if (previous && previous.startsWith('/api/media/') && previous !== url) {
      removeMediaUrl(previous);
    }

    if (!isFdBankImage) {
      stored.content[fieldKey] = url;
      stored.updatedAt = new Date().toISOString();
      await writeContent(stored);
    }

    res.json({
      url,
      fieldKey,
      ...mergeCmsPayload(stored),
      updatedAt: stored.updatedAt,
    });
  } catch (error) {
    console.error('Failed to upload image:', error);
    res.status(400).json({
      error: error instanceof Error ? error.message : 'Unable to upload image.',
    });
  }
});

checkoutCmsRouter.get('/media/:filename', (req, res) => {
  const filepath = resolveMediaPath(req.params.filename);
  if (!filepath) {
    res.status(404).json({ error: 'Image not found.' });
    return;
  }

  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type(getMimeTypeForFile(req.params.filename));
  res.sendFile(filepath);
});

checkoutCmsRouter.use((error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof multer.MulterError) {
    res.status(400).json({ error: error.message });
    return;
  }

  if (error instanceof Error) {
    res.status(400).json({ error: error.message });
    return;
  }

  res.status(500).json({ error: 'Unexpected server error.' });
});

export { getJwtSecret, COOKIE_NAME, ADMIN_EMAIL };
