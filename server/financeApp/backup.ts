import { randomUUID } from 'crypto';
import type { Express, Request } from 'express';
import multer from 'multer';
import JSZip from 'jszip';
import { getPool, sql } from './db.js';
import { backupBlobPath, putBlob } from './blobStore.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';
import { normalizeChatMessage, readChatFile, writeChatFile, type ChatSyncMessage } from './chatSync.js';
import { collectBackupTables, restoreBackupTables, type ExportFile } from './backupTables.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024 },
});

async function ensureBackupTables(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.UserBackups', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.UserBackups (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_UserBackups_id DEFAULT NEWID(),
        userId INT NOT NULL,
        kind NVARCHAR(16) NOT NULL CONSTRAINT DF_UserBackups_kind DEFAULT N'auto',
        label NVARCHAR(200) NOT NULL,
        sizeBytes INT NOT NULL CONSTRAINT DF_UserBackups_size DEFAULT 0,
        countsJson NVARCHAR(MAX) NOT NULL CONSTRAINT DF_UserBackups_counts DEFAULT N'{}',
        payload VARBINARY(MAX) NULL,
        payloadPath NVARCHAR(400) NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_UserBackups_created DEFAULT SYSDATETIME(),
        CONSTRAINT PK_UserBackups PRIMARY KEY (id)
      );
      CREATE INDEX IX_UserBackups_user_created ON dbo.UserBackups(userId, createdAt DESC);
    END
  `);
}

async function collectUserBackup(pool: sql.ConnectionPool, userId: number): Promise<{
  files: ExportFile[];
  counts: Record<string, number>;
}> {
  const files = await collectBackupTables(pool, userId);

  try {
    const securities = await pool.request().query(`SELECT * FROM dbo.Securities`);
    files.push({ path: 'reference/securities.json', label: 'Securities', rows: securities.recordset || [] });
  } catch (error) {
    console.error('[backup] failed to collect Securities', error);
  }

  try {
    const chat = await readChatFile(userId);
    files.push({ path: 'data/agent-chat.json', label: 'Agent Chat', rows: chat.messages });
  } catch (error) {
    console.error('[backup] failed to collect Agent Chat', error);
    files.push({ path: 'data/agent-chat.json', label: 'Agent Chat', rows: [] });
  }

  try {
    const profile = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT id, username, firstName, lastName, middleName, avatar, mobile, defaultCategoryId, totalBalance, createdAt
      FROM dbo.Users
      WHERE id = @userId
    `);
    files.push({ path: 'data/profile.json', label: 'Profile', rows: profile.recordset || [] });
  } catch (error) {
    console.error('[backup] failed to collect Profile', error);
    files.push({ path: 'data/profile.json', label: 'Profile', rows: [] });
  }

  try {
    const household = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT id, username, firstName, lastName, middleName, avatar, mobile, createdAt
      FROM dbo.Users
      WHERE createdByUserId = @userId
      ORDER BY id
    `);
    files.push({ path: 'data/household-users.json', label: 'Household Users', rows: household.recordset || [] });
  } catch (error) {
    console.error('[backup] failed to collect Household Users', error);
    files.push({ path: 'data/household-users.json', label: 'Household Users', rows: [] });
  }

  const counts: Record<string, number> = {};
  for (const f of files) {
    if (f.path.startsWith('reference/')) continue;
    counts[f.label] = f.rows.length;
  }

  return { files, counts };
}

function parseJsonArray(raw: string | undefined): Record<string, unknown>[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function restoreProfileAndHousehold(
  pool: sql.ConnectionPool,
  userId: number,
  files: Map<string, string>
): Promise<Record<string, number>> {
  const restored: Record<string, number> = {};
  const profileRows = parseJsonArray(files.get('data/profile.json'));
  if (profileRows.length) {
    const row = profileRows[0];
    await pool
      .request()
      .input('userId', sql.Int, userId)
      .input('firstName', sql.NVarChar(120), row.firstName != null ? String(row.firstName) : null)
      .input('lastName', sql.NVarChar(120), row.lastName != null ? String(row.lastName) : null)
      .input('middleName', sql.NVarChar(120), row.middleName != null ? String(row.middleName) : null)
      .input('avatar', sql.NVarChar(sql.MAX), row.avatar != null ? String(row.avatar) : null)
      .input(
        'defaultCategoryId',
        sql.UniqueIdentifier,
        row.defaultCategoryId ? String(row.defaultCategoryId).replace(/[{}]/g, '') : null
      )
      .input('totalBalance', sql.Int, Number.isFinite(Number(row.totalBalance)) ? Number(row.totalBalance) : 0)
      .query(`
        UPDATE dbo.Users
        SET firstName = @firstName,
            lastName = @lastName,
            middleName = @middleName,
            avatar = @avatar,
            defaultCategoryId = @defaultCategoryId,
            totalBalance = @totalBalance
        WHERE id = @userId
      `);
    restored.Profile = 1;
  }

  const household = parseJsonArray(files.get('data/household-users.json'));
  let householdRestored = 0;
  for (const row of household) {
    const memberId = Number(row.id);
    if (!Number.isFinite(memberId) || memberId <= 0) continue;
    const result = await pool
      .request()
      .input('userId', sql.Int, userId)
      .input('memberId', sql.Int, memberId)
      .input('firstName', sql.NVarChar(120), row.firstName != null ? String(row.firstName) : null)
      .input('lastName', sql.NVarChar(120), row.lastName != null ? String(row.lastName) : null)
      .input('middleName', sql.NVarChar(120), row.middleName != null ? String(row.middleName) : null)
      .input('avatar', sql.NVarChar(sql.MAX), row.avatar != null ? String(row.avatar) : null)
      .query(`
        UPDATE dbo.Users
        SET firstName = @firstName,
            lastName = @lastName,
            middleName = @middleName,
            avatar = @avatar
        WHERE id = @memberId AND createdByUserId = @userId
      `);
    if (Number(result.rowsAffected?.[0] || 0) > 0) householdRestored += 1;
  }
  if (files.has('data/household-users.json')) restored['Household Users'] = householdRestored;

  return restored;
}

async function buildZipBuffer(
  userId: number,
  files: ExportFile[],
  counts: Record<string, number>
): Promise<Buffer> {
  const zip = new JSZip();
  const manifest = {
    version: 2,
    format: 'checkout-backup',
    createdAt: new Date().toISOString(),
    userId,
    files: files.map((f) => ({ path: f.path, label: f.label, count: f.rows.length })),
    counts,
  };
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  for (const f of files) {
    zip.file(f.path, JSON.stringify(f.rows, null, 2));
  }
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

async function pruneAutoBackups(pool: sql.ConnectionPool, userId: number): Promise<void> {
  await pool.request().input('userId', sql.Int, userId).query(`
    ;WITH ranked AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY createdAt DESC) AS rn
      FROM dbo.UserBackups
      WHERE userId = @userId AND kind = N'auto'
    )
    DELETE FROM dbo.UserBackups
    WHERE id IN (SELECT id FROM ranked WHERE rn > 7)
  `);
}

async function saveAutoBackup(
  pool: sql.ConnectionPool,
  userId: number,
  buffer: Buffer,
  counts: Record<string, number>
): Promise<void> {
  const label = `Automatic backup ${new Date().toISOString().slice(0, 10)}`;
  const backupId = randomUUID();
  let payloadPath: string | null = null;
  try {
    payloadPath = await putBlob(backupBlobPath(userId, backupId), buffer);
  } catch (error) {
    console.error('[backup] blob store write failed', error);
  }
  await pool
    .request()
    .input('id', sql.UniqueIdentifier, backupId)
    .input('userId', sql.Int, userId)
    .input('label', sql.NVarChar(200), label)
    .input('size', sql.Int, buffer.length)
    .input('counts', sql.NVarChar(sql.MAX), JSON.stringify(counts))
    .input('payload', sql.VarBinary(sql.MAX), payloadPath ? null : buffer)
    .input('payloadPath', sql.NVarChar(400), payloadPath).query(`
      INSERT INTO dbo.UserBackups (id, userId, kind, label, sizeBytes, countsJson, payload, payloadPath, createdAt)
      VALUES (@id, @userId, N'auto', @label, @size, @counts, @payload, @payloadPath, SYSDATETIME())
    `);
  await pruneAutoBackups(pool, userId);
}

async function restoreCore(
  pool: sql.ConnectionPool,
  userId: number,
  files: Map<string, string>
): Promise<Record<string, number>> {
  const restored = await restoreBackupTables(pool, userId, files);
  Object.assign(restored, await restoreProfileAndHousehold(pool, userId, files));
  const chatRaw = files.get('data/agent-chat.json');
  if (chatRaw) {
    try {
      const parsed = JSON.parse(chatRaw);
      const messages = (Array.isArray(parsed) ? parsed : [])
        .map(normalizeChatMessage)
        .filter((row): row is ChatSyncMessage => Boolean(row));
      await writeChatFile(userId, messages);
      restored['Agent Chat'] = messages.length;
    } catch (error) {
      console.error('[backup] failed to restore Agent Chat', error);
    }
  }
  return restored;
}


export function registerBackupRoutes(app: Express) {
  app.get('/api/backup/automatic', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureBackupTables(pool);
      const result = await pool.request().input('userId', sql.Int, user.id).query(`
        SELECT TOP 7 id, kind, label, sizeBytes, countsJson, createdAt
        FROM dbo.UserBackups
        WHERE userId = @userId
        ORDER BY createdAt DESC
      `);
      return res.json({
        ok: true,
        backups: (result.recordset || []).map((row) => ({
          id: String(row.id),
          kind: String(row.kind),
          label: String(row.label),
          sizeBytes: Number(row.sizeBytes || 0),
          counts: (() => {
            try {
              return JSON.parse(String(row.countsJson || '{}'));
            } catch {
              return {};
            }
          })(),
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
        })),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load automatic backups.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/backup/download', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureBackupTables(pool);
      const { files, counts } = await collectUserBackup(pool, user.id);
      const buffer = await buildZipBuffer(user.id, files, counts);
      await saveAutoBackup(pool, user.id, buffer, counts).catch(() => undefined);

      const filename = `checkout-backup-${new Date().toISOString().slice(0, 10)}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', String(buffer.length));
      return res.send(buffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create backup.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/backup/restore', requireAuth, upload.single('file'), async (req, res) => {
    try {
      const user = authUser(req);
      const file = req.file;
      if (!file?.buffer?.length) {
        return res.status(400).json({ ok: false, message: 'Select a backup zip file.' });
      }

      const zip = await JSZip.loadAsync(file.buffer);
      const manifestRaw = await zip.file('manifest.json')?.async('string');
      if (!manifestRaw) {
        return res.status(400).json({ ok: false, message: 'Invalid backup: missing manifest.json.' });
      }

      const files = new Map<string, string>();
      const entries = Object.keys(zip.files);
      for (const path of entries) {
        const entry = zip.files[path];
        if (!entry || entry.dir) continue;
        if (!path.endsWith('.json')) continue;
        files.set(path.replace(/^\/+/, ''), await entry.async('string'));
      }

      const pool = await getPool();
      await ensureBackupTables(pool);
      const restored = await restoreCore(pool, user.id, files);

      return res.json({
        ok: true,
        fileName: file.originalname || 'backup.zip',
        restored,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to restore backup.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
