import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

export async function ensureTrackerTables(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.AppUserTrackers', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.AppUserTrackers (
        user_id INT NOT NULL CONSTRAINT PK_AppUserTrackers PRIMARY KEY,
        trackers_json NVARCHAR(MAX) NOT NULL CONSTRAINT DF_AppUserTrackers_json DEFAULT N'[]',
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_AppUserTrackers_updated DEFAULT SYSDATETIME()
      );
    END
  `);
}

function asObj(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  return raw as Record<string, unknown>;
}

function str(v: unknown, max = 200): string {
  return String(v ?? '').trim().slice(0, max);
}

function numOrNull(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function strList(v: unknown, max = 200): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x).slice(0, 64)).filter(Boolean).slice(0, max);
}

function sanitizeLinked(raw: unknown) {
  const o = asObj(raw);
  if (!o) return null;
  const transactionId = str(o.transactionId, 64);
  if (!transactionId) return null;
  const source = o.source === 'rule' || o.source === 'ai' ? o.source : 'hand';
  return {
    transactionId,
    source,
    blocked: Boolean(o.blocked),
  };
}

function sanitizeLine(raw: unknown) {
  const o = asObj(raw);
  if (!o) return null;
  const id = str(o.id, 64);
  const name = str(o.name, 120);
  if (!id || !name) return null;
  return {
    id,
    name,
    categoryIds: strList(o.categoryIds),
    categoryLabels: strList(o.categoryLabels, 200).map((s) => s.slice(0, 120)),
    limitAmount: numOrNull(o.limitAmount),
  };
}

function sanitizeShare(raw: unknown) {
  const o = asObj(raw);
  if (!o) return null;
  const id = str(o.id, 64) || `inv-${Date.now()}`;
  const email = str(o.email, 200).toLowerCase();
  if (!email) return null;
  return {
    id,
    email,
    status: o.status === 'accepted' ? 'accepted' : 'pending',
    createdAt: str(o.createdAt, 40) || new Date().toISOString(),
  };
}

function sanitizeTracker(raw: unknown, userId: number) {
  const o = asObj(raw);
  if (!o) return null;
  const id = str(o.id, 64);
  const name = str(o.name, 160);
  if (!id || !name) return null;
  const limitType =
    o.limitType === 'income_target' || o.limitType === 'income_cap' || o.limitType === 'none'
      ? o.limitType
      : 'spending';
  return {
    id,
    userId,
    name,
    icon: str(o.icon, 32) || 'target',
    iconColor: str(o.iconColor, 16) || '#64748b',
    fromDate: str(o.fromDate, 16),
    toDate: str(o.toDate, 16),
    limitType,
    limitAmount: numOrNull(o.limitAmount),
    autoAdd: Boolean(o.autoAdd),
    autoAddCategoryIds: strList(o.autoAddCategoryIds),
    autoAddCategoryLabels: strList(o.autoAddCategoryLabels, 200).map((s) => s.slice(0, 120)),
    autoAddTagIds: strList(o.autoAddTagIds),
    autoAddTagLabels: strList(o.autoAddTagLabels, 200).map((s) => s.slice(0, 120)),
    removeWhenStopMatching: o.removeWhenStopMatching !== false,
    smartTracking: Boolean(o.smartTracking),
    smartDescription: str(o.smartDescription, 2000),
    smartLookBeforeStart: Boolean(o.smartLookBeforeStart),
    lines: Array.isArray(o.lines) ? o.lines.map(sanitizeLine).filter(Boolean).slice(0, 50) : [],
    linked: Array.isArray(o.linked)
      ? o.linked.map(sanitizeLinked).filter(Boolean).slice(0, 5000)
      : [],
    shares: Array.isArray(o.shares)
      ? o.shares.map(sanitizeShare).filter(Boolean).slice(0, 50)
      : [],
    status: o.status === 'archived' ? 'archived' : 'active',
    createdAt: str(o.createdAt, 40) || new Date().toISOString(),
    updatedAt: str(o.updatedAt, 40) || new Date().toISOString(),
  };
}

async function loadTrackersForUser(pool: sql.ConnectionPool, userId: number) {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT trackers_json FROM dbo.AppUserTrackers WHERE user_id = @userId
  `);
  const json = result.recordset?.[0]?.trackers_json;
  if (!json) return [];
  try {
    const parsed = JSON.parse(String(json));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((t: unknown) => sanitizeTracker(t, userId))
      .filter((t): t is NonNullable<ReturnType<typeof sanitizeTracker>> => !!t);
  } catch {
    return [];
  }
}

async function saveTrackersForUser(
  pool: sql.ConnectionPool,
  userId: number,
  trackers: ReturnType<typeof sanitizeTracker>[]
): Promise<void> {
  const json = JSON.stringify(trackers.filter(Boolean));
  await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('json', sql.NVarChar(sql.MAX), json).query(`
      MERGE dbo.AppUserTrackers AS t
      USING (SELECT @userId AS user_id) AS s
      ON t.user_id = s.user_id
      WHEN MATCHED THEN UPDATE SET trackers_json = @json, updated_at = SYSDATETIME()
      WHEN NOT MATCHED THEN INSERT (user_id, trackers_json, updated_at)
        VALUES (@userId, @json, SYSDATETIME());
    `);
}

function readTrackerBody(body: unknown, userId: number) {
  const raw =
    body && typeof body === 'object' && 'tracker' in (body as object)
      ? (body as { tracker: unknown }).tracker
      : body;
  return sanitizeTracker(raw, userId);
}

export function registerTrackerRoutes(app: Express) {
  app.get('/api/trackers', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTrackerTables(pool);
      const trackers = await loadTrackersForUser(pool, user.id);
      return res.json({ ok: true, trackers });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load trackers.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/trackers/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTrackerTables(pool);
      const trackers = await loadTrackersForUser(pool, user.id);
      const tracker = trackers.find((t) => t.id === String(req.params.id));
      if (!tracker) return res.status(404).json({ ok: false, message: 'Tracker not found.' });
      return res.json({ ok: true, tracker, trackers });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load tracker.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/trackers', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const tracker = readTrackerBody(req.body, user.id);
      if (!tracker) return res.status(400).json({ ok: false, message: 'Valid tracker required.' });
      const pool = await getPool();
      await ensureTrackerTables(pool);
      const existing = await loadTrackersForUser(pool, user.id);
      const next = [tracker, ...existing.filter((t) => t.id !== tracker.id)];
      await saveTrackersForUser(pool, user.id, next);
      const trackers = await loadTrackersForUser(pool, user.id);
      const saved = trackers.find((t) => t.id === tracker.id) || tracker;
      return res.status(201).json({ ok: true, tracker: saved, trackers });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create tracker.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/trackers/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const incoming = readTrackerBody(req.body, user.id);
      const id = String(req.params.id || '').trim();
      if (!incoming || !id) return res.status(400).json({ ok: false, message: 'Valid tracker required.' });
      const tracker = { ...incoming, id };
      const pool = await getPool();
      await ensureTrackerTables(pool);
      const existing = await loadTrackersForUser(pool, user.id);
      if (!existing.some((t) => t.id === id)) {
        return res.status(404).json({ ok: false, message: 'Tracker not found.' });
      }
      const next = existing.map((t) => (t.id === id ? tracker : t));
      await saveTrackersForUser(pool, user.id, next);
      const trackers = await loadTrackersForUser(pool, user.id);
      const saved = trackers.find((t) => t.id === id) || tracker;
      return res.json({ ok: true, tracker: saved, trackers });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update tracker.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/trackers/:id', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ ok: false, message: 'Tracker id required.' });
      const pool = await getPool();
      await ensureTrackerTables(pool);
      const existing = await loadTrackersForUser(pool, user.id);
      const next = existing.filter((t) => t.id !== id);
      await saveTrackersForUser(pool, user.id, next);
      const trackers = await loadTrackersForUser(pool, user.id);
      return res.json({ ok: true, deleted: true, id, trackers });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete tracker.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/trackers', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const incoming = Array.isArray(req.body?.trackers) ? req.body.trackers : req.body;
      if (!Array.isArray(incoming)) {
        return res.status(400).json({ ok: false, message: 'trackers array required.' });
      }
      const trackers = incoming
        .map((t: unknown) => sanitizeTracker(t, user.id))
        .filter((t): t is NonNullable<ReturnType<typeof sanitizeTracker>> => !!t)
        .slice(0, 200);

      const pool = await getPool();
      await ensureTrackerTables(pool);
      await saveTrackersForUser(pool, user.id, trackers);
      const saved = await loadTrackersForUser(pool, user.id);
      return res.json({ ok: true, trackers: saved });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save trackers.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
