import { createHash } from 'crypto';
import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_REPORTS = 40;
const MAX_RECORDS = 80;

export type CibilReportRecordDto = {
  id: string;
  label: string;
  value: string;
  detail?: string;
  status?: string;
  category?: string;
};

export type CibilAnalyticsDto = {
  score: number;
  scoreName: string;
  reportDate: string | null;
  paymentHistory: string | null;
  creditUtilization: string | null;
  creditAge: string | null;
  creditMix: string | null;
  inquiries: string | null;
  totalAccounts: number | null;
  activeAccounts: number | null;
  overdueAccounts: number | null;
  synopsis: string;
};

export type CibilReportDto = {
  id: string;
  fileName: string;
  uploadedAt: string;
  sizeLabel: string;
  score: number;
  records: CibilReportRecordDto[];
  analytics: CibilAnalyticsDto;
  rawTextPreview?: string;
  bureauName?: string;
};

function noStore(res: Response) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function keyId(id: unknown): string {
  return String(id || '')
    .replace(/[{}]/g, '')
    .trim()
    .toLowerCase();
}

function isGuid(id: string): boolean {
  return GUID_RE.test(id);
}

function toGuid(id: string, salt: string): string {
  const raw = keyId(id);
  if (isGuid(raw)) return raw;
  const h = createHash('sha1').update(`${salt}:${raw}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function asObj(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function str(v: unknown, max: number): string {
  return String(v ?? '').trim().slice(0, max);
}

function numOrNull(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isoDateTime(v: unknown): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
  const s = String(v || '').trim();
  if (!s) return new Date().toISOString();
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function scoreOf(v: unknown): number {
  const n = Math.round(Number(v) || 0);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(900, n);
}

function emptyAnalytics(score: number): CibilAnalyticsDto {
  return {
    score,
    scoreName: 'CIBIL TransUnion',
    reportDate: null,
    paymentHistory: null,
    creditUtilization: null,
    creditAge: null,
    creditMix: null,
    inquiries: null,
    totalAccounts: null,
    activeAccounts: null,
    overdueAccounts: null,
    synopsis: '',
  };
}

function sanitizeAnalytics(raw: unknown, score: number): CibilAnalyticsDto {
  const o = asObj(raw) || {};
  return {
    score: scoreOf(o.score ?? score),
    scoreName: str(o.scoreName, 80) || 'CIBIL TransUnion',
    reportDate: str(o.reportDate, 32) || null,
    paymentHistory: str(o.paymentHistory, 80) || null,
    creditUtilization: str(o.creditUtilization, 80) || null,
    creditAge: str(o.creditAge, 80) || null,
    creditMix: str(o.creditMix, 80) || null,
    inquiries: str(o.inquiries, 80) || null,
    totalAccounts: numOrNull(o.totalAccounts),
    activeAccounts: numOrNull(o.activeAccounts),
    overdueAccounts: numOrNull(o.overdueAccounts),
    synopsis: str(o.synopsis, 2000),
  };
}

function sanitizeRecord(raw: unknown, index: number): CibilReportRecordDto | null {
  const o = asObj(raw);
  if (!o) return null;
  const label = str(o.label, 120);
  if (!label) return null;
  const rec: CibilReportRecordDto = {
    id: str(o.id, 80) || `rec-${index + 1}`,
    label,
    value: str(o.value, 80) || '—',
  };
  const detail = str(o.detail, 240);
  const status = str(o.status, 40);
  const category = str(o.category, 40);
  if (detail) rec.detail = detail;
  if (status) rec.status = status;
  if (category) rec.category = category;
  return rec;
}

export function sanitizeCibilReport(raw: unknown): CibilReportDto | null {
  const o = asObj(raw);
  if (!o) return null;
  const fileName = str(o.fileName, 260);
  if (!fileName) return null;
  const records = (Array.isArray(o.records) ? o.records : [])
    .map((row, i) => sanitizeRecord(row, i))
    .filter((row): row is CibilReportRecordDto => !!row)
    .slice(0, MAX_RECORDS);
  const score = scoreOf(o.score ?? asObj(o.analytics)?.score);
  const analytics = sanitizeAnalytics(o.analytics, score);
  const bureauName = str(o.bureauName, 80) || analytics.scoreName || 'CIBIL TransUnion';
  analytics.scoreName = bureauName;
  const report: CibilReportDto = {
    id: str(o.id, 80) || `cibil-${Date.now()}`,
    fileName,
    uploadedAt: isoDateTime(o.uploadedAt),
    sizeLabel: str(o.sizeLabel, 40) || '—',
    score: analytics.score || score,
    records,
    analytics,
    bureauName,
  };
  const preview = str(o.rawTextPreview, 2000);
  if (preview) report.rawTextPreview = preview;
  return report;
}

function readReportBody(body: unknown): CibilReportDto | null {
  const o = asObj(body);
  if (!o) return sanitizeCibilReport(body);
  if ('report' in o) return sanitizeCibilReport(o.report);
  return sanitizeCibilReport(o);
}

export async function ensureCibilSchema(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.CibilReports', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.CibilReports (
        id UNIQUEIDENTIFIER NOT NULL,
        userId INT NOT NULL,
        frontendId NVARCHAR(80) NOT NULL,
        fileName NVARCHAR(260) NOT NULL,
        uploadedAt DATETIME2 NOT NULL,
        sizeLabel NVARCHAR(40) NULL,
        score INT NOT NULL CONSTRAINT DF_CibilReports_score DEFAULT (0),
        analyticsJson NVARCHAR(MAX) NOT NULL,
        rawTextPreview NVARCHAR(MAX) NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_CibilReports_created DEFAULT SYSUTCDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_CibilReports_updated DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_CibilReports PRIMARY KEY (id)
      );
      CREATE INDEX IX_CibilReports_user ON dbo.CibilReports(userId, uploadedAt DESC);
      CREATE UNIQUE INDEX UX_CibilReports_user_frontend ON dbo.CibilReports(userId, frontendId);
    END

    IF COL_LENGTH(N'dbo.CibilReports', N'bureauName') IS NULL
      ALTER TABLE dbo.CibilReports ADD bureauName NVARCHAR(80) NULL;

    IF OBJECT_ID(N'dbo.CibilReportRecords', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.CibilReportRecords (
        id UNIQUEIDENTIFIER NOT NULL,
        reportId UNIQUEIDENTIFIER NOT NULL,
        userId INT NOT NULL,
        recordKey NVARCHAR(80) NOT NULL,
        label NVARCHAR(120) NOT NULL,
        value NVARCHAR(80) NOT NULL,
        detail NVARCHAR(240) NULL,
        status NVARCHAR(40) NULL,
        category NVARCHAR(40) NULL,
        sortOrder INT NOT NULL CONSTRAINT DF_CibilReportRecords_sort DEFAULT (0),
        CONSTRAINT PK_CibilReportRecords PRIMARY KEY (id),
        CONSTRAINT FK_CibilReportRecords_report FOREIGN KEY (reportId)
          REFERENCES dbo.CibilReports(id) ON DELETE CASCADE
      );
      CREATE INDEX IX_CibilReportRecords_report ON dbo.CibilReportRecords(reportId, sortOrder);
    END
  `);
}

async function findReportDbId(
  pool: sql.ConnectionPool,
  userId: number,
  frontendId: string
): Promise<string | null> {
  const guid = toGuid(frontendId, `cibil:${userId}`);
  const result = await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('id', sql.UniqueIdentifier, guid)
    .input('frontendId', sql.NVarChar(80), String(frontendId || '').trim().slice(0, 80))
    .query(`
      SELECT TOP 1 id
      FROM dbo.CibilReports
      WHERE userId = @userId
        AND (id = @id OR frontendId = @frontendId)
    `);
  const id = result.recordset?.[0]?.id;
  return id ? String(id) : null;
}

function mapRecord(row: Record<string, unknown>): CibilReportRecordDto {
  const rec: CibilReportRecordDto = {
    id: String(row.recordKey || row.id || ''),
    label: String(row.label || 'Field'),
    value: String(row.value || '—'),
  };
  if (row.detail) rec.detail = String(row.detail);
  if (row.status) rec.status = String(row.status);
  if (row.category) rec.category = String(row.category);
  return rec;
}

function mapReport(
  row: Record<string, unknown>,
  records: CibilReportRecordDto[]
): CibilReportDto {
  const score = scoreOf(row.score);
  let analytics = emptyAnalytics(score);
  try {
    analytics = sanitizeAnalytics(row.analyticsJson ? JSON.parse(String(row.analyticsJson)) : {}, score);
  } catch {
    analytics = emptyAnalytics(score);
  }
  const report: CibilReportDto = {
    id: String(row.frontendId || row.id),
    fileName: String(row.fileName || 'CIBIL report'),
    uploadedAt: isoDateTime(row.uploadedAt),
    sizeLabel: String(row.sizeLabel || '—'),
    score: analytics.score || score,
    records,
    analytics,
  };
  if (row.rawTextPreview) report.rawTextPreview = String(row.rawTextPreview);
  const bureauName = String(row.bureauName || analytics.scoreName || 'CIBIL TransUnion').trim();
  report.bureauName = bureauName;
  report.analytics = { ...analytics, scoreName: bureauName || analytics.scoreName };
  return report;
}

async function loadReportsForUser(
  pool: sql.ConnectionPool,
  userId: number
): Promise<CibilReportDto[]> {
  let reports;
  try {
    reports = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT id, frontendId, fileName, uploadedAt, sizeLabel, score, analyticsJson, rawTextPreview, bureauName
      FROM dbo.CibilReports
      WHERE userId = @userId
      ORDER BY uploadedAt DESC, updatedAt DESC
    `);
  } catch {
    reports = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT id, frontendId, fileName, uploadedAt, sizeLabel, score, analyticsJson, rawTextPreview
      FROM dbo.CibilReports
      WHERE userId = @userId
      ORDER BY uploadedAt DESC, updatedAt DESC
    `);
  }
  const records = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT reportId, recordKey, label, value, detail, status, category, sortOrder
    FROM dbo.CibilReportRecords
    WHERE userId = @userId
    ORDER BY sortOrder ASC
  `);

  const byReport = new Map<string, CibilReportRecordDto[]>();
  for (const row of records.recordset || []) {
    const key = String(row.reportId).toLowerCase();
    const list = byReport.get(key) || [];
    list.push(mapRecord(row as Record<string, unknown>));
    byReport.set(key, list);
  }

  return (reports.recordset || []).slice(0, MAX_REPORTS).map((row: Record<string, unknown>) => {
    const key = String(row.id).toLowerCase();
    return mapReport(row, byReport.get(key) || []);
  });
}

async function loadReportByFrontendId(
  pool: sql.ConnectionPool,
  userId: number,
  frontendId: string
): Promise<CibilReportDto | null> {
  const reports = await loadReportsForUser(pool, userId);
  const want = String(frontendId || '').trim();
  return reports.find((r) => r.id === want || keyId(r.id) === keyId(want)) || null;
}

async function replaceReportRecords(
  tx: sql.Transaction,
  userId: number,
  reportId: string,
  records: CibilReportRecordDto[]
): Promise<void> {
  await new sql.Request(tx)
    .input('reportId', sql.UniqueIdentifier, reportId)
    .input('userId', sql.Int, userId)
    .query(`DELETE FROM dbo.CibilReportRecords WHERE reportId = @reportId AND userId = @userId`);

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const recId = toGuid(`${reportId}:${rec.id}:${i}`, `cibilrec:${userId}`);
    await new sql.Request(tx)
      .input('id', sql.UniqueIdentifier, recId)
      .input('reportId', sql.UniqueIdentifier, reportId)
      .input('userId', sql.Int, userId)
      .input('recordKey', sql.NVarChar(80), rec.id.slice(0, 80))
      .input('label', sql.NVarChar(120), rec.label)
      .input('value', sql.NVarChar(80), rec.value)
      .input('detail', sql.NVarChar(240), rec.detail || null)
      .input('status', sql.NVarChar(40), rec.status || null)
      .input('category', sql.NVarChar(40), rec.category || null)
      .input('sortOrder', sql.Int, i)
      .query(`
        INSERT INTO dbo.CibilReportRecords (
          id, reportId, userId, recordKey, label, value, detail, status, category, sortOrder
        ) VALUES (
          @id, @reportId, @userId, @recordKey, @label, @value, @detail, @status, @category, @sortOrder
        )
      `);
  }
}

async function saveReportRow(
  pool: sql.ConnectionPool,
  userId: number,
  report: CibilReportDto
): Promise<void> {
  const reportId = toGuid(report.id, `cibil:${userId}`);
  const uploadedAt = new Date(report.uploadedAt);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input('id', sql.UniqueIdentifier, reportId)
      .input('userId', sql.Int, userId)
      .input('frontendId', sql.NVarChar(80), report.id.slice(0, 80))
      .input('fileName', sql.NVarChar(260), report.fileName)
      .input('uploadedAt', sql.DateTime2, Number.isNaN(uploadedAt.getTime()) ? new Date() : uploadedAt)
      .input('sizeLabel', sql.NVarChar(40), report.sizeLabel)
      .input('score', sql.Int, report.score)
      .input('analyticsJson', sql.NVarChar(sql.MAX), JSON.stringify(report.analytics))
      .input('rawTextPreview', sql.NVarChar(sql.MAX), report.rawTextPreview || null)
      .input(
        'bureauName',
        sql.NVarChar(80),
        String(report.bureauName || report.analytics.scoreName || 'CIBIL TransUnion').slice(0, 80)
      )
      .query(`
        UPDATE dbo.CibilReports SET
          frontendId = @frontendId,
          fileName = @fileName,
          uploadedAt = @uploadedAt,
          sizeLabel = @sizeLabel,
          score = @score,
          analyticsJson = @analyticsJson,
          rawTextPreview = @rawTextPreview,
          bureauName = @bureauName,
          updatedAt = SYSUTCDATETIME()
        WHERE id = @id AND userId = @userId;
        IF @@ROWCOUNT = 0
          INSERT INTO dbo.CibilReports (
            id, userId, frontendId, fileName, uploadedAt, sizeLabel, score,
            analyticsJson, rawTextPreview, bureauName
          ) VALUES (
            @id, @userId, @frontendId, @fileName, @uploadedAt, @sizeLabel, @score,
            @analyticsJson, @rawTextPreview, @bureauName
          );
      `);
    await replaceReportRecords(tx, userId, reportId, report.records);
    await tx.commit();
  } catch (error) {
    try {
      await tx.rollback();
    } catch {
      /* ignore */
    }
    throw error;
  }
}

async function deleteReportForUser(
  pool: sql.ConnectionPool,
  userId: number,
  frontendId: string
): Promise<boolean> {
  const dbId = await findReportDbId(pool, userId, frontendId);
  if (!dbId) return false;
  const result = await pool
    .request()
    .input('id', sql.UniqueIdentifier, dbId)
    .input('userId', sql.Int, userId)
    .query(`DELETE FROM dbo.CibilReports WHERE id = @id AND userId = @userId`);
  return Number(result.rowsAffected?.[0] || 0) > 0;
}

async function trimOldest(pool: sql.ConnectionPool, userId: number): Promise<void> {
  await pool.request().input('userId', sql.Int, userId).input('keep', sql.Int, MAX_REPORTS).query(`
    ;WITH ranked AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY uploadedAt DESC, updatedAt DESC) AS rn
      FROM dbo.CibilReports
      WHERE userId = @userId
    )
    DELETE FROM dbo.CibilReports
    WHERE id IN (SELECT id FROM ranked WHERE rn > @keep)
  `);
}

export function registerCibilReportRoutes(app: Express) {
  app.get('/api/cibil-reports', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureCibilSchema(pool);
      const reports = await loadReportsForUser(pool, user.id);
      return res.json({ ok: true, reports });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load CIBIL reports.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/cibil-reports/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureCibilSchema(pool);
      const report = await loadReportByFrontendId(pool, user.id, String(req.params.id || ''));
      if (!report) return res.status(404).json({ ok: false, message: 'CIBIL report not found.' });
      const reports = await loadReportsForUser(pool, user.id);
      return res.json({ ok: true, report, reports });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load CIBIL report.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/cibil-reports', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const report = readReportBody(req.body);
      if (!report) return res.status(400).json({ ok: false, message: 'Valid CIBIL report required.' });
      const pool = await getPool();
      await ensureCibilSchema(pool);
      await saveReportRow(pool, user.id, report);
      await trimOldest(pool, user.id);
      const reports = await loadReportsForUser(pool, user.id);
      const saved = reports.find((r) => r.id === report.id) || report;
      return res.status(201).json({ ok: true, report: saved, reports });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save CIBIL report.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/cibil-reports/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ ok: false, message: 'CIBIL report id required.' });
      const pool = await getPool();
      await ensureCibilSchema(pool);
      const current = await loadReportByFrontendId(pool, user.id, id);
      if (!current) return res.status(404).json({ ok: false, message: 'CIBIL report not found.' });

      const body = asObj(req.body);
      const reportObj = body && 'report' in body ? body.report : body;
      const reportShape = asObj(reportObj);
      const isFullReport = Boolean(
        reportShape &&
          (Array.isArray(reportShape.records) ||
            asObj(reportShape.analytics) ||
            typeof reportShape.score === 'number')
      );
      const incoming = isFullReport ? sanitizeCibilReport(reportObj) : null;
      const fileNameOnly = str(body?.fileName ?? reportShape?.fileName, 260);
      const next: CibilReportDto = incoming
        ? { ...incoming, id }
        : { ...current, fileName: fileNameOnly || current.fileName };
      if (!next.fileName) {
        return res.status(400).json({ ok: false, message: 'Valid CIBIL report required.' });
      }

      await saveReportRow(pool, user.id, next);
      const reports = await loadReportsForUser(pool, user.id);
      const saved = reports.find((r) => r.id === id) || next;
      return res.json({ ok: true, report: saved, reports });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update CIBIL report.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/cibil-reports/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ ok: false, message: 'CIBIL report id required.' });
      const pool = await getPool();
      await ensureCibilSchema(pool);
      const removed = await deleteReportForUser(pool, user.id, id);
      if (!removed) return res.status(404).json({ ok: false, message: 'CIBIL report not found.' });
      const reports = await loadReportsForUser(pool, user.id);
      return res.json({ ok: true, deleted: true, id, reports });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete CIBIL report.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
