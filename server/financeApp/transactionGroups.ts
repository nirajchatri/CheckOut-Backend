import { createHash, randomUUID } from 'crypto';
import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function noStore(res: Response) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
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

function str(v: unknown, max: number): string {
  return String(v ?? '').trim().slice(0, max);
}

function iso(v: unknown): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
  const s = String(v || '').trim();
  return s || new Date().toISOString();
}

function asIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id = keyId(item);
    if (!isGuid(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

type TxnGroupDto = {
  id: string;
  name: string;
  note: string;
  transactionIds: string[];
  createdAt: string;
  updatedAt: string;
};

export async function ensureTransactionGroupSchema(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.TransactionGroups', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.TransactionGroups (
        id UNIQUEIDENTIFIER NOT NULL,
        userId INT NOT NULL,
        name NVARCHAR(100) NOT NULL,
        note NVARCHAR(500) NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_TransactionGroups_created DEFAULT SYSUTCDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_TransactionGroups_updated DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_TransactionGroups PRIMARY KEY (id)
      );
      CREATE INDEX IX_TransactionGroups_user ON dbo.TransactionGroups(userId, updatedAt DESC);
    END

    IF OBJECT_ID(N'dbo.TransactionGroupItems', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.TransactionGroupItems (
        groupId UNIQUEIDENTIFIER NOT NULL,
        transactionId UNIQUEIDENTIFIER NOT NULL,
        CONSTRAINT PK_TransactionGroupItems PRIMARY KEY (groupId, transactionId)
      );
      CREATE UNIQUE INDEX UX_TransactionGroupItems_txn ON dbo.TransactionGroupItems(transactionId);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.TransactionGroups', N'U') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE object_id = OBJECT_ID(N'dbo.TransactionGroups') AND is_primary_key = 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM dbo.TransactionGroups GROUP BY id HAVING COUNT(*) > 1
       )
    BEGIN
      BEGIN TRY
        ALTER TABLE dbo.TransactionGroups ADD CONSTRAINT PK_TransactionGroups PRIMARY KEY (id);
      END TRY BEGIN CATCH END CATCH
    END

    IF OBJECT_ID(N'dbo.TransactionGroupItems', N'U') IS NOT NULL
    BEGIN
      DELETE i
      FROM dbo.TransactionGroupItems i
      WHERE NOT EXISTS (SELECT 1 FROM dbo.TransactionGroups g WHERE g.id = i.groupId)
         OR NOT EXISTS (SELECT 1 FROM dbo.Transactions t WHERE t.id = i.transactionId);

      ;WITH ranked AS (
        SELECT groupId, transactionId,
               ROW_NUMBER() OVER (PARTITION BY groupId, transactionId ORDER BY groupId) AS rn
        FROM dbo.TransactionGroupItems
      )
      DELETE FROM ranked WHERE rn > 1;

      ;WITH rankedTxn AS (
        SELECT groupId, transactionId,
               ROW_NUMBER() OVER (PARTITION BY transactionId ORDER BY groupId) AS rn
        FROM dbo.TransactionGroupItems
      )
      DELETE FROM rankedTxn WHERE rn > 1;
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.TransactionGroupItems', N'U') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE object_id = OBJECT_ID(N'dbo.TransactionGroupItems') AND is_primary_key = 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM dbo.TransactionGroupItems GROUP BY groupId, transactionId HAVING COUNT(*) > 1
       )
    BEGIN
      BEGIN TRY
        ALTER TABLE dbo.TransactionGroupItems
          ADD CONSTRAINT PK_TransactionGroupItems PRIMARY KEY (groupId, transactionId);
      END TRY BEGIN CATCH END CATCH
    END

    IF OBJECT_ID(N'dbo.TransactionGroupItems', N'U') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE object_id = OBJECT_ID(N'dbo.TransactionGroupItems')
           AND name = N'UX_TransactionGroupItems_txn'
       )
       AND NOT EXISTS (
         SELECT 1 FROM dbo.TransactionGroupItems GROUP BY transactionId HAVING COUNT(*) > 1
       )
    BEGIN
      BEGIN TRY
        CREATE UNIQUE INDEX UX_TransactionGroupItems_txn
          ON dbo.TransactionGroupItems(transactionId);
      END TRY BEGIN CATCH END CATCH
    END
  `);
}

async function ownedTxnIds(
  pool: sql.ConnectionPool,
  userId: number,
  ids: string[]
): Promise<string[]> {
  if (!ids.length) return [];
  const req = pool.request().input('userId', sql.Int, userId);
  const params = ids.map((id, i) => {
    req.input(`id${i}`, sql.UniqueIdentifier, id);
    return `@id${i}`;
  });
  const result = await req.query(`
    SELECT id FROM dbo.Transactions
    WHERE userId = @userId AND deletedAt IS NULL AND id IN (${params.join(', ')})
  `);
  return (result.recordset || []).map((row: { id: string }) => keyId(row.id));
}

async function loadGroupsForUser(
  pool: sql.ConnectionPool,
  userId: number
): Promise<TxnGroupDto[]> {
  const groups = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, name, note, createdAt, updatedAt
    FROM dbo.TransactionGroups
    WHERE userId = @userId
    ORDER BY updatedAt DESC, createdAt DESC
  `);
  const items = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT i.groupId, i.transactionId
    FROM dbo.TransactionGroupItems i
    INNER JOIN dbo.TransactionGroups g ON g.id = i.groupId
    WHERE g.userId = @userId
  `);
  const byGroup = new Map<string, string[]>();
  for (const row of items.recordset || []) {
    const gid = keyId(row.groupId);
    const list = byGroup.get(gid) || [];
    list.push(keyId(row.transactionId));
    byGroup.set(gid, list);
  }
  return (groups.recordset || []).map((row: Record<string, unknown>) => {
    const id = keyId(row.id);
    return {
      id,
      name: String(row.name || 'Untitled group'),
      note: String(row.note || ''),
      transactionIds: byGroup.get(id) || [],
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    };
  });
}

async function replaceGroupItems(
  tx: sql.Transaction,
  userId: number,
  groupId: string,
  transactionIds: string[]
): Promise<void> {
  if (transactionIds.length) {
    const steal = new sql.Request(tx);
    steal.input('userId', sql.Int, userId);
    const params = transactionIds.map((id, i) => {
      steal.input(`sid${i}`, sql.UniqueIdentifier, id);
      return `@sid${i}`;
    });
    await steal.query(`
      DELETE i
      FROM dbo.TransactionGroupItems i
      INNER JOIN dbo.TransactionGroups g ON g.id = i.groupId
      WHERE g.userId = @userId AND i.transactionId IN (${params.join(', ')})
    `);
  }

  await new sql.Request(tx)
    .input('groupId', sql.UniqueIdentifier, groupId)
    .query(`DELETE FROM dbo.TransactionGroupItems WHERE groupId = @groupId`);

  for (const transactionId of transactionIds) {
    await new sql.Request(tx)
      .input('groupId', sql.UniqueIdentifier, groupId)
      .input('transactionId', sql.UniqueIdentifier, transactionId)
      .query(`
        INSERT INTO dbo.TransactionGroupItems (groupId, transactionId)
        VALUES (@groupId, @transactionId)
      `);
  }
}

async function findOwnedGroup(
  pool: sql.ConnectionPool,
  userId: number,
  rawId: string
): Promise<string | null> {
  const id = toGuid(rawId, `txn-group:${userId}`);
  const result = await pool
    .request()
    .input('id', sql.UniqueIdentifier, id)
    .input('userId', sql.Int, userId)
    .query(`SELECT id FROM dbo.TransactionGroups WHERE id = @id AND userId = @userId`);
  return result.recordset?.[0] ? id : null;
}

export function registerTransactionGroupRoutes(app: Express) {
  app.get('/api/transaction-groups', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTransactionGroupSchema(pool);
      const groups = await loadGroupsForUser(pool, user.id);
      return res.json({ ok: true, groups });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load transaction groups.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/transaction-groups/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTransactionGroupSchema(pool);
      const groups = await loadGroupsForUser(pool, user.id);
      const id = toGuid(String(req.params.id || ''), `txn-group:${user.id}`);
      const group = groups.find((g) => g.id === id);
      if (!group) return res.status(404).json({ ok: false, message: 'Group not found.' });
      return res.json({ ok: true, group, groups });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load transaction group.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/transaction-groups', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const body = (req.body || {}) as Record<string, unknown>;
      const name = str(body.name, 100) || 'Untitled group';
      const note = str(body.note, 500);
      const requested = asIds(body.transactionIds);
      const pool = await getPool();
      await ensureTransactionGroupSchema(pool);
      const transactionIds = await ownedTxnIds(pool, user.id, requested);
      const id = body.id
        ? toGuid(String(body.id), `txn-group:${user.id}`)
        : randomUUID();

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, id)
          .input('userId', sql.Int, user.id)
          .input('name', sql.NVarChar(100), name)
          .input('note', sql.NVarChar(500), note || null)
          .query(`
            INSERT INTO dbo.TransactionGroups (id, userId, name, note, createdAt, updatedAt)
            VALUES (@id, @userId, @name, @note, SYSUTCDATETIME(), SYSUTCDATETIME())
          `);
        await replaceGroupItems(tx, user.id, id, transactionIds);
        await tx.commit();
      } catch (error) {
        try {
          await tx.rollback();
        } catch {
          /* ignore */
        }
        throw error;
      }

      const groups = await loadGroupsForUser(pool, user.id);
      const group = groups.find((g) => g.id === id) || groups[0];
      return res.status(201).json({ ok: true, group, groups });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create transaction group.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/transaction-groups/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTransactionGroupSchema(pool);
      const id = await findOwnedGroup(pool, user.id, String(req.params.id || ''));
      if (!id) return res.status(404).json({ ok: false, message: 'Group not found.' });

      const body = (req.body || {}) as Record<string, unknown>;
      const current = (await loadGroupsForUser(pool, user.id)).find((g) => g.id === id);
      if (!current) return res.status(404).json({ ok: false, message: 'Group not found.' });

      const name = body.name != null ? str(body.name, 100) || current.name : current.name;
      const note = body.note != null ? str(body.note, 500) : current.note;
      const transactionIds =
        body.transactionIds != null
          ? await ownedTxnIds(pool, user.id, asIds(body.transactionIds))
          : current.transactionIds;

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, id)
          .input('userId', sql.Int, user.id)
          .input('name', sql.NVarChar(100), name)
          .input('note', sql.NVarChar(500), note || null)
          .query(`
            UPDATE dbo.TransactionGroups
            SET name = @name, note = @note, updatedAt = SYSUTCDATETIME()
            WHERE id = @id AND userId = @userId
          `);
        if (body.transactionIds != null) {
          await replaceGroupItems(tx, user.id, id, transactionIds);
        }
        await tx.commit();
      } catch (error) {
        try {
          await tx.rollback();
        } catch {
          /* ignore */
        }
        throw error;
      }

      const groups = await loadGroupsForUser(pool, user.id);
      const group = groups.find((g) => g.id === id) || current;
      return res.json({ ok: true, group, groups });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to update transaction group.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/transaction-groups/:id/transactions', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTransactionGroupSchema(pool);
      const id = await findOwnedGroup(pool, user.id, String(req.params.id || ''));
      if (!id) return res.status(404).json({ ok: false, message: 'Group not found.' });
      const current = (await loadGroupsForUser(pool, user.id)).find((g) => g.id === id);
      if (!current) return res.status(404).json({ ok: false, message: 'Group not found.' });

      const addIds = await ownedTxnIds(pool, user.id, asIds((req.body || {}).transactionIds));
      const nextIds = [...new Set([...current.transactionIds, ...addIds])];

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await replaceGroupItems(tx, user.id, id, nextIds);
        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, id)
          .input('userId', sql.Int, user.id)
          .query(`
            UPDATE dbo.TransactionGroups
            SET updatedAt = SYSUTCDATETIME()
            WHERE id = @id AND userId = @userId
          `);
        await tx.commit();
      } catch (error) {
        try {
          await tx.rollback();
        } catch {
          /* ignore */
        }
        throw error;
      }

      const groups = await loadGroupsForUser(pool, user.id);
      const group = groups.find((g) => g.id === id) || current;
      return res.json({ ok: true, group, groups });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to add transactions to group.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/transaction-groups/:id/transactions/:transactionId', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTransactionGroupSchema(pool);
      const id = await findOwnedGroup(pool, user.id, String(req.params.id || ''));
      if (!id) return res.status(404).json({ ok: false, message: 'Group not found.' });
      const transactionId = keyId(req.params.transactionId);
      if (!isGuid(transactionId)) {
        return res.status(400).json({ ok: false, message: 'Valid transaction id required.' });
      }

      await pool
        .request()
        .input('groupId', sql.UniqueIdentifier, id)
        .input('transactionId', sql.UniqueIdentifier, transactionId)
        .query(`
          DELETE FROM dbo.TransactionGroupItems
          WHERE groupId = @groupId AND transactionId = @transactionId
        `);
      await pool
        .request()
        .input('id', sql.UniqueIdentifier, id)
        .input('userId', sql.Int, user.id)
        .query(`
          UPDATE dbo.TransactionGroups
          SET updatedAt = SYSUTCDATETIME()
          WHERE id = @id AND userId = @userId
        `);

      const groups = await loadGroupsForUser(pool, user.id);
      const group = groups.find((g) => g.id === id) || null;
      return res.json({ ok: true, group, groups });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to remove transaction from group.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/transaction-groups/:id', requireAuth, async (req, res) => {
    noStore(res);
    try {
      const user = authUser(req);
      const pool = await getPool();
      await ensureTransactionGroupSchema(pool);
      const id = await findOwnedGroup(pool, user.id, String(req.params.id || ''));
      if (!id) return res.status(404).json({ ok: false, message: 'Group not found.' });

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await new sql.Request(tx)
          .input('groupId', sql.UniqueIdentifier, id)
          .query(`DELETE FROM dbo.TransactionGroupItems WHERE groupId = @groupId`);
        await new sql.Request(tx)
          .input('id', sql.UniqueIdentifier, id)
          .input('userId', sql.Int, user.id)
          .query(`DELETE FROM dbo.TransactionGroups WHERE id = @id AND userId = @userId`);
        await tx.commit();
      } catch (error) {
        try {
          await tx.rollback();
        } catch {
          /* ignore */
        }
        throw error;
      }

      const groups = await loadGroupsForUser(pool, user.id);
      return res.json({ ok: true, groups });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to delete transaction group.';
      return res.status(500).json({ ok: false, message });
    }
  });
}
