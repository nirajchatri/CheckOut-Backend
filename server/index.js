import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { apiRouter } from '../api/index.js';
import { PUBLIC_CREDIT_CARDS_PATH, publicCreditCardsRouter } from '../api/appCreditCardsAdmin.js';
import { PUBLIC_LOANS_PATH, publicLoansRouter } from '../api/appLoansAdmin.js';
import { registerFinanceAppRoutes } from './financeApp/register.ts';
import { bootstrapControlDbTables } from '../api/controlDb/sqlserverConnections.js';
import { initializeStore as initializeCheckoutCmsStore } from '../api/checkoutCms/store.js';
import { isSqlConfigured as isCheckoutCmsSqlConfigured } from '../api/checkoutCms/db/config.js';
import { listReachableApiUrls, resolveLocalListenConfig } from '../config/apiEndpoints.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendRoot, '..');

// Load repo-level env first, then Backend .env last (override) so CheckOut.pe
// Google OAuth credentials in CheckOut-Backend/.env always win.
for (const base of [repoRoot, backendRoot]) {
  dotenv.config({ path: path.join(base, '.env') });
  dotenv.config({ path: path.join(base, '.env.local'), override: true });
}
dotenv.config({ path: path.join(backendRoot, '.env'), override: true });
dotenv.config({ path: path.join(backendRoot, '.env.local'), override: true });

// Keep the process alive on stray async errors (e.g. a late DB pool 'error'
// event from a failed connection test). Without these, an unhandled error can
// crash Node and the gateway serves an HTTP 502 to clients.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
});

const app = express();
const { host, port } = resolveLocalListenConfig();

const defaultCorsOrigins = [
  'http://localhost:3000',
  'http://localhost:3002',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3002',
  'https://checkout.pe',
  'https://www.checkout.pe',
];
const cmsCorsOrigins = String(process.env.CMS_CORS_ORIGIN ?? '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const allowedCorsOrigins = new Set([...defaultCorsOrigins, ...cmsCorsOrigins]);

// Public read-only credit card catalog, open to any website. Mounted before the restricted CORS policy.
app.use(PUBLIC_CREDIT_CARDS_PATH, publicCreditCardsRouter);
app.use(PUBLIC_LOANS_PATH, publicLoansRouter);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedCorsOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
  })
);
app.use(cookieParser());
/** Default express.json() limit (~100kb) rejects multimodal chat payloads (base64 images). */
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.get('/', (_req, res) => {
  res.redirect(308, '/api/health');
});
registerFinanceAppRoutes(app);
app.use('/api', apiRouter);
app.use((err, _req, res, _next) => {
  const message = err instanceof Error ? err.message : 'Internal server error';
  console.error('Unhandled API error:', err);
  if (res.headersSent) {
    return;
  }
  const status = /entity too large/i.test(message) ? 413 : 500;
  res.status(status).json({ ok: false, message });
});

const bootstrapControlDb = async () => {
  try {
    await bootstrapControlDbTables();
    console.log('Control DB bootstrap complete (connection_profiles, LLM_Config, user_profile).');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Control DB bootstrap failed: ${message}`);
    if (error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    console.error(
      'API will start but database-backed routes may fail until bootstrap succeeds. Check SQL connectivity and run sql/migrate_llm_config_tenant.sql if LLM_Config migration is pending.'
    );
  }
};

const bootstrapCheckoutCms = async () => {
  try {
    await initializeCheckoutCmsStore();
    console.log(
      `CheckOut CMS store ready (${isCheckoutCmsSqlConfigured() ? 'sql' : 'file'}).`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`CheckOut CMS store bootstrap failed: ${message}`);
    if (isCheckoutCmsSqlConfigured()) {
      console.error(
        'CMS SQL is configured but initialization failed. Website CMS routes may fail until MSSQL connectivity and schema are fixed.'
      );
    }
  }
};

const server = app.listen(port, host, () => {
  const urls = listReachableApiUrls(host, port);
  console.log(`API server running at ${urls[0]}`);
  for (const url of urls.slice(1)) {
    console.log(`  Also reachable at ${url}`);
  }
  listenForGoogleRedirect();
  void bootstrapControlDb();
  void bootstrapCheckoutCms();
});

server.on('error', (error) => {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Stop the other process and start the API again.`);
    process.exit(1);
  }
  throw error;
});

function listenForGoogleRedirect() {
  const raw = String(process.env.GOOGLE_REDIRECT_URI ?? '').trim();
  if (!raw) return;
  let redirect;
  try {
    redirect = new URL(raw);
  } catch {
    console.error('GOOGLE_REDIRECT_URI is not a valid URL.');
    return;
  }
  const localHosts = new Set(['localhost', '127.0.0.1']);
  if (redirect.protocol !== 'http:' || !localHosts.has(redirect.hostname)) return;
  const redirectPort = Number(redirect.port || 80);
  if (!Number.isFinite(redirectPort) || redirectPort === Number(port)) return;
  const callbackServer = app.listen(redirectPort, host, () => {
    console.log(`Google OAuth callback listening at ${redirect.origin}${redirect.pathname}`);
  });
  callbackServer.on('error', (error) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EADDRINUSE') {
      console.error(`Google OAuth callback port ${redirectPort} is already in use.`);
      return;
    }
    console.error('Google OAuth callback listener failed:', error);
  });
}
