import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { apiRouter } from '../api/index.js';
import { bootstrapControlDbTables } from '../api/controlDb/sqlserverConnections.js';
import { listReachableApiUrls, resolveLocalListenConfig } from '../config/apiEndpoints.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendRoot, '..');

for (const base of [backendRoot, repoRoot]) {
  dotenv.config({ path: path.join(base, '.env') });
  dotenv.config({ path: path.join(base, '.env.local'), override: true });
}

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

app.use(cors());
/** Default express.json() limit (~100kb) rejects multimodal chat payloads (base64 images). */
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.get('/', (_req, res) => {
  res.redirect(308, '/api/health');
});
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

const server = app.listen(port, host, () => {
  const urls = listReachableApiUrls(host, port);
  console.log(`API server running at ${urls[0]}`);
  for (const url of urls.slice(1)) {
    console.log(`  Also reachable at ${url}`);
  }
  void bootstrapControlDb();
});

server.on('error', (error) => {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Stop the other process and start the API again.`);
    process.exit(1);
  }
  throw error;
});
