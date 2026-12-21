import type { Express, Request, Response } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

type Row = Record<string, unknown>;

const GUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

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

function round3(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 1000) / 1000;
}

function mapGroup(row: Row) {
  const parentRaw =
    row.parentId != null
      ? String(row.parentId)
      : row.parentGroupId != null
        ? String(row.parentGroupId)
        : null;
  const parent = parentRaw ? keyId(parentRaw) : null;

  let iconKind = String(row.iconKind || '').trim();
  let iconValue = row.iconValue != null ? String(row.iconValue) : '';
  let iconColor =
    (row.iconColor != null ? String(row.iconColor) : '') ||
    (row.logoColor != null ? String(row.logoColor) : '') ||
    '#0f766e';

  if (!iconKind || !iconValue) {
    if (row.logoInitials) {
      iconKind = 'initials';
      iconValue = String(row.logoInitials);
    } else if (row.logoIcon) {
      iconKind = 'lucide';
      iconValue = String(row.logoIcon);
    } else {
      iconKind = iconKind || 'lucide';
      iconValue = iconValue || 'folder';
    }
  }

  return {
    id: keyId(row.id),
    userId: Number(row.userId) || 0,
    name: String(row.name || ''),
    parentId: parent,
    iconKind,
    iconValue,
    iconColor,
    sortOrder: Number(row.sortOrder) || 0,
    createdAt: row.createdAt != null ? String(row.createdAt) : null,
  };
}

function logoFieldsFromIcon(iconKind: string, iconValue: string, iconColor: string) {
  const kind = iconKind || 'lucide';
  const color = (iconColor || '#0f766e').slice(0, 7);
  if (kind === 'initials') {
    return {
      logoInitials: iconValue.slice(0, 16),
      logoColor: color,
      logoIcon: null as string | null,
    };
  }
  if (kind === 'upload') {
    return {
      logoInitials: null as string | null,
      logoColor: color,
      // Native logoIcon is short; full image stays in iconValue (NVARCHAR(MAX)).
      logoIcon: 'image',
    };
  }
  return {
    logoInitials: null as string | null,
    logoColor: color,
    logoIcon: iconValue.slice(0, 64),
  };
}

function mapGrouping(row: Row) {
  return {
    id: keyId(row.id),
    userId: Number(row.userId) || 0,
    groupId: keyId(row.groupId),
    accountId: keyId(row.accountId),
    createdAt: row.createdAt != null ? String(row.createdAt) : null,
  };
}

function mapAccountForGroups(row: Row) {
  const bankExternal = row.externalId != null ? String(row.externalId) : '';
  const bankMatch = /^bank:(\d+)$/i.exec(bankExternal);
  const balance = round3(Number(row.currentBalance ?? row.initialBalance) || 0);
  return {
    id: keyId(row.id),
    userId: Number(row.userId) || 0,
    bankId: bankMatch ? Number(bankMatch[1]) : null,
    accountCategory: String(row.accountCategory || ''),
    accountType: String(row.type || ''),
    accountName: String(row.name || ''),
    currency: String(row.currencyCode || 'INR'),
    initialBalance: round3(Number(row.initialBalance) || 0),
    currentBalance: balance,
    creditLimit: round3(Number(row.creditLimit) || 0),
    defaultPaymentType: String(row.defaultPaymentType || 'none'),
    externalUrl: row.externalUrl != null ? String(row.externalUrl) : '',
    icon: row.logoIcon != null ? String(row.logoIcon) : '',
    status: row.status != null ? String(row.status) : 'active',
    groupId: row.groupId != null ? keyId(row.groupId) : null,
  };
}

async function loadBundle(pool: sql.ConnectionPool, userId: number) {
  const groups = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, userId, name, createdAt, sortOrder,
           COALESCE(parentId, parentGroupId) AS parentId, parentGroupId,
           iconKind, iconValue, iconColor,
           logoInitials, logoColor, logoIcon
    FROM dbo.AccountGroups
    WHERE userId = @userId
    ORDER BY sortOrder ASC, createdAt ASC
  `);

  const groupings = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, userId, groupId, accountId, createdAt
    FROM dbo.AccountGroupings
    WHERE userId = @userId
  `);

  const accounts = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT a.id, a.userId, a.name, a.[type], a.accountCategory, a.currencyCode,
           a.initialBalance, a.creditLimit, a.currentBalance, a.defaultPaymentType,
           a.externalUrl, a.logoIcon, a.externalId, a.status,
           g.groupId
    FROM dbo.Accounts a
    LEFT JOIN dbo.AccountGroupings g ON g.accountId = a.id AND g.userId = a.userId
    WHERE a.userId = @userId
    ORDER BY a.name ASC
  `);

  return {
    groups: (groups.recordset || []).map(mapGroup),
    groupings: (groupings.recordset || []).map(mapGrouping),
    accounts: (accounts.recordset || []).map(mapAccountForGroups),
  };
}

/** Ensure AccountGroups + AccountGroupings exist, have keys, and can persist icon JSON. */
export async function ensureAccountGroupTables(pool: sql.ConnectionPool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.AccountGroups', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.AccountGroups (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_AccountGroups PRIMARY KEY DEFAULT NEWID(),
        userId INT NOT NULL,
        name NVARCHAR(200) NOT NULL,
        parentId UNIQUEIDENTIFIER NULL,
        parentGroupId UNIQUEIDENTIFIER NULL,
        iconKind NVARCHAR(20) NOT NULL CONSTRAINT DF_AccountGroups_iconKind DEFAULT N'lucide',
        iconValue NVARCHAR(MAX) NULL,
        iconColor NVARCHAR(32) NULL,
        sortOrder INT NOT NULL CONSTRAINT DF_AccountGroups_sort DEFAULT 0,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_AccountGroups_created DEFAULT SYSDATETIME(),
        updatedAt DATETIME2 NULL,
        logoInitials NVARCHAR(16) NULL,
        logoColor NVARCHAR(7) NULL,
        logoIcon NVARCHAR(64) NULL
      );
      CREATE INDEX IX_AccountGroups_user ON dbo.AccountGroups(userId, sortOrder);
    END

    IF OBJECT_ID(N'dbo.AccountGroups', N'U') IS NOT NULL
    BEGIN
      IF COL_LENGTH(N'dbo.AccountGroups', N'parentId') IS NULL
        ALTER TABLE dbo.AccountGroups ADD parentId UNIQUEIDENTIFIER NULL;
      IF COL_LENGTH(N'dbo.AccountGroups', N'parentGroupId') IS NULL
        ALTER TABLE dbo.AccountGroups ADD parentGroupId UNIQUEIDENTIFIER NULL;
      IF COL_LENGTH(N'dbo.AccountGroups', N'iconKind') IS NULL
        ALTER TABLE dbo.AccountGroups ADD iconKind NVARCHAR(20) NOT NULL CONSTRAINT DF_AccountGroups_iconKind2 DEFAULT N'lucide';
      IF COL_LENGTH(N'dbo.AccountGroups', N'iconValue') IS NULL
        ALTER TABLE dbo.AccountGroups ADD iconValue NVARCHAR(MAX) NULL;
      IF COL_LENGTH(N'dbo.AccountGroups', N'iconColor') IS NULL
        ALTER TABLE dbo.AccountGroups ADD iconColor NVARCHAR(32) NULL;
      IF COL_LENGTH(N'dbo.AccountGroups', N'sortOrder') IS NULL
        ALTER TABLE dbo.AccountGroups ADD sortOrder INT NOT NULL CONSTRAINT DF_AccountGroups_sort2 DEFAULT 0;
      IF COL_LENGTH(N'dbo.AccountGroups', N'createdAt') IS NULL
        ALTER TABLE dbo.AccountGroups ADD createdAt DATETIME2 NOT NULL CONSTRAINT DF_AccountGroups_created2 DEFAULT SYSDATETIME();
      IF COL_LENGTH(N'dbo.AccountGroups', N'updatedAt') IS NULL
        ALTER TABLE dbo.AccountGroups ADD updatedAt DATETIME2 NULL;
      IF COL_LENGTH(N'dbo.AccountGroups', N'logoInitials') IS NULL
        ALTER TABLE dbo.AccountGroups ADD logoInitials NVARCHAR(16) NULL;
      IF COL_LENGTH(N'dbo.AccountGroups', N'logoColor') IS NULL
        ALTER TABLE dbo.AccountGroups ADD logoColor NVARCHAR(7) NULL;
      IF COL_LENGTH(N'dbo.AccountGroups', N'logoIcon') IS NULL
        ALTER TABLE dbo.AccountGroups ADD logoIcon NVARCHAR(64) NULL;
      IF NOT EXISTS (
        SELECT 1 FROM sys.indexes WHERE name = N'IX_AccountGroups_user' AND object_id = OBJECT_ID(N'dbo.AccountGroups')
      )
        CREATE INDEX IX_AccountGroups_user ON dbo.AccountGroups(userId, sortOrder);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.AccountGroupings', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.AccountGroupings (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_AccountGroupings PRIMARY KEY DEFAULT NEWID(),
        userId INT NOT NULL,
        groupId UNIQUEIDENTIFIER NOT NULL,
        accountId UNIQUEIDENTIFIER NOT NULL,
        createdAt DATETIME2 NOT NULL CONSTRAINT DF_AccountGroupings_created DEFAULT SYSDATETIME(),
        updatedAt DATETIME2 NOT NULL CONSTRAINT DF_AccountGroupings_updated DEFAULT SYSDATETIME(),
        CONSTRAINT UX_AccountGroupings_user_account UNIQUE (userId, accountId)
      );
      CREATE INDEX IX_AccountGroupings_user_group ON dbo.AccountGroupings(userId, groupId);
    END

    IF OBJECT_ID(N'dbo.AccountGroupings', N'U') IS NOT NULL
    BEGIN
      IF COL_LENGTH(N'dbo.AccountGroupings', N'userId') IS NULL
        ALTER TABLE dbo.AccountGroupings ADD userId INT NOT NULL CONSTRAINT DF_AccountGroupings_userId DEFAULT 0;
      IF COL_LENGTH(N'dbo.AccountGroupings', N'groupId') IS NULL
        ALTER TABLE dbo.AccountGroupings ADD groupId UNIQUEIDENTIFIER NULL;
      IF COL_LENGTH(N'dbo.AccountGroupings', N'accountId') IS NULL
        ALTER TABLE dbo.AccountGroupings ADD accountId UNIQUEIDENTIFIER NULL;
      IF COL_LENGTH(N'dbo.AccountGroupings', N'createdAt') IS NULL
        ALTER TABLE dbo.AccountGroupings ADD createdAt DATETIME2 NOT NULL CONSTRAINT DF_AccountGroupings_created2 DEFAULT SYSDATETIME();
      IF COL_LENGTH(N'dbo.AccountGroupings', N'updatedAt') IS NULL
        ALTER TABLE dbo.AccountGroupings ADD updatedAt DATETIME2 NOT NULL CONSTRAINT DF_AccountGroupings_updated2 DEFAULT SYSDATETIME();
      IF NOT EXISTS (
        SELECT 1 FROM sys.indexes WHERE name = N'IX_AccountGroupings_user_group' AND object_id = OBJECT_ID(N'dbo.AccountGroupings')
      )
        CREATE INDEX IX_AccountGroupings_user_group ON dbo.AccountGroupings(userId, groupId);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.AccountGroups', N'U') IS NOT NULL
    BEGIN
      UPDATE dbo.AccountGroups
      SET parentId = parentGroupId
      WHERE parentId IS NULL AND parentGroupId IS NOT NULL;

      UPDATE dbo.AccountGroups
      SET parentGroupId = parentId
      WHERE parentGroupId IS NULL AND parentId IS NOT NULL;
    END

    IF OBJECT_ID(N'dbo.AccountGroupings', N'U') IS NOT NULL
       AND OBJECT_ID(N'dbo.Accounts', N'U') IS NOT NULL
    BEGIN
      DELETE g
      FROM dbo.AccountGroupings g
      WHERE NOT EXISTS (
        SELECT 1 FROM dbo.Accounts a
        WHERE a.id = g.accountId AND a.userId = g.userId
      );

      ;WITH ranked AS (
        SELECT id,
               ROW_NUMBER() OVER (
                 PARTITION BY userId, accountId
                 ORDER BY updatedAt DESC, createdAt DESC, id DESC
               ) AS rn
        FROM dbo.AccountGroupings
      )
      DELETE FROM ranked WHERE rn > 1;
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.AccountGroups', N'U') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE object_id = OBJECT_ID(N'dbo.AccountGroups') AND is_primary_key = 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM dbo.AccountGroups GROUP BY id HAVING COUNT(*) > 1
       )
    BEGIN
      BEGIN TRY
        ALTER TABLE dbo.AccountGroups ADD CONSTRAINT PK_AccountGroups PRIMARY KEY (id);
      END TRY BEGIN CATCH END CATCH
    END

    IF OBJECT_ID(N'dbo.AccountGroupings', N'U') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE object_id = OBJECT_ID(N'dbo.AccountGroupings') AND is_primary_key = 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM dbo.AccountGroupings GROUP BY id HAVING COUNT(*) > 1
       )
    BEGIN
      BEGIN TRY
        ALTER TABLE dbo.AccountGroupings ADD CONSTRAINT PK_AccountGroupings PRIMARY KEY (id);
      END TRY BEGIN CATCH END CATCH
    END

    IF OBJECT_ID(N'dbo.AccountGroupings', N'U') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE object_id = OBJECT_ID(N'dbo.AccountGroupings')
           AND name = N'UX_AccountGroupings_user_account'
       )
       AND NOT EXISTS (
         SELECT 1 FROM dbo.AccountGroupings GROUP BY userId, accountId HAVING COUNT(*) > 1
       )
    BEGIN
      BEGIN TRY
        CREATE UNIQUE INDEX UX_AccountGroupings_user_account
          ON dbo.AccountGroupings(userId, accountId);
      END TRY BEGIN CATCH END CATCH
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Accounts', N'U') IS NOT NULL
       AND COL_LENGTH(N'dbo.Accounts', N'logoIcon') IS NOT NULL
    BEGIN
      DECLARE @logoLen INT =
        (SELECT max_length FROM sys.columns
         WHERE object_id = OBJECT_ID(N'dbo.Accounts') AND name = N'logoIcon');
      IF @logoLen IS NOT NULL AND @logoLen <> -1
      BEGIN
        BEGIN TRY
          ALTER TABLE dbo.Accounts ALTER COLUMN logoIcon NVARCHAR(MAX) NULL;
        END TRY BEGIN CATCH END CATCH
      END
    END

    IF OBJECT_ID(N'dbo.Accounts', N'U') IS NOT NULL
    BEGIN
      IF COL_LENGTH(N'dbo.Accounts', N'initialBalance') IS NOT NULL
      BEGIN
        BEGIN TRY
          ALTER TABLE dbo.Accounts ALTER COLUMN initialBalance DECIMAL(18,3) NULL;
        END TRY BEGIN CATCH END CATCH
      END
      IF COL_LENGTH(N'dbo.Accounts', N'currentBalance') IS NOT NULL
      BEGIN
        BEGIN TRY
          ALTER TABLE dbo.Accounts ALTER COLUMN currentBalance DECIMAL(18,3) NULL;
        END TRY BEGIN CATCH END CATCH
      END
      IF COL_LENGTH(N'dbo.Accounts', N'refInitialBalance') IS NOT NULL
      BEGIN
        BEGIN TRY
          ALTER TABLE dbo.Accounts ALTER COLUMN refInitialBalance DECIMAL(18,3) NULL;
        END TRY BEGIN CATCH END CATCH
      END
      IF COL_LENGTH(N'dbo.Accounts', N'refCurrentBalance') IS NOT NULL
      BEGIN
        BEGIN TRY
          ALTER TABLE dbo.Accounts ALTER COLUMN refCurrentBalance DECIMAL(18,3) NULL;
        END TRY BEGIN CATCH END CATCH
      END
      IF COL_LENGTH(N'dbo.Accounts', N'creditLimit') IS NOT NULL
      BEGIN
        BEGIN TRY
          ALTER TABLE dbo.Accounts ALTER COLUMN creditLimit DECIMAL(18,3) NULL;
        END TRY BEGIN CATCH END CATCH
      END
      IF COL_LENGTH(N'dbo.Accounts', N'refCreditLimit') IS NOT NULL
      BEGIN
        BEGIN TRY
          ALTER TABLE dbo.Accounts ALTER COLUMN refCreditLimit DECIMAL(18,3) NULL;
        END TRY BEGIN CATCH END CATCH
      END
    END
  `);
}

export function registerAccountGroupRoutes(app: Express) {
  app.get('/api/account-groups', requireAuth, async (req: Request, res: Response) => {
    noStore(res);
    const userId = authUser(req).id;
    try {
      const pool = await getPool();
      await ensureAccountGroupTables(pool);
      const bundle = await loadBundle(pool, userId);
      return res.json({ ok: true, ...bundle });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to load account groups.') });
    }
  });

  app.post('/api/account-groups', requireAuth, async (req: Request, res: Response) => {
    noStore(res);
    const userId = authUser(req).id;
    const body = (req.body || {}) as Record<string, unknown>;
    const name = String(body.name ?? '').trim();
    if (!name) return res.status(400).json({ ok: false, message: 'Group name is required.' });

    const parentIdRaw =
      body.parentId != null && String(body.parentId).trim() ? keyId(body.parentId) : null;
    if (parentIdRaw && !isGuid(parentIdRaw)) {
      return res.status(400).json({ ok: false, message: 'Invalid parent group id.' });
    }
    const iconKind = String(body.iconKind || 'lucide').trim() || 'lucide';
    const iconValue = body.iconValue != null ? String(body.iconValue) : 'folder';
    const iconColor = body.iconColor != null ? String(body.iconColor) : '#0f766e';
    const logos = logoFieldsFromIcon(iconKind, iconValue, iconColor);

    try {
      const pool = await getPool();
      await ensureAccountGroupTables(pool);

      if (parentIdRaw) {
        const parent = await pool
          .request()
          .input('id', sql.UniqueIdentifier, parentIdRaw)
          .input('userId', sql.Int, userId)
          .query(`SELECT id FROM dbo.AccountGroups WHERE id = @id AND userId = @userId`);
        if (!parent.recordset?.[0]) {
          return res.status(400).json({ ok: false, message: 'Parent group not found.' });
        }
      }

      const inserted = await pool
        .request()
        .input('userId', sql.Int, userId)
        .input('name', sql.NVarChar, name)
        .input('parentId', sql.UniqueIdentifier, parentIdRaw)
        .input('iconKind', sql.NVarChar, iconKind)
        .input('iconValue', sql.NVarChar(sql.MAX), iconValue)
        .input('iconColor', sql.NVarChar, iconColor)
        .input('logoInitials', sql.NVarChar, logos.logoInitials)
        .input('logoColor', sql.NVarChar, logos.logoColor)
        .input('logoIcon', sql.NVarChar, logos.logoIcon)
        .query(`
          INSERT INTO dbo.AccountGroups (
            id, userId, name, createdAt, updatedAt,
            parentGroupId, parentId,
            iconKind, iconValue, iconColor, sortOrder,
            logoInitials, logoColor, logoIcon
          )
          OUTPUT INSERTED.id, INSERTED.userId, INSERTED.name, INSERTED.createdAt, INSERTED.sortOrder,
                 COALESCE(INSERTED.parentId, INSERTED.parentGroupId) AS parentId,
                 INSERTED.parentGroupId, INSERTED.iconKind, INSERTED.iconValue, INSERTED.iconColor,
                 INSERTED.logoInitials, INSERTED.logoColor, INSERTED.logoIcon
          VALUES (
            NEWID(), @userId, @name, SYSDATETIME(), SYSDATETIME(),
            @parentId, @parentId,
            @iconKind, @iconValue, @iconColor,
            (SELECT ISNULL(MAX(sortOrder), 0) + 1 FROM dbo.AccountGroups WHERE userId = @userId),
            @logoInitials, @logoColor, @logoIcon
          )
        `);
      const bundle = await loadBundle(pool, userId);
      return res.json({
        ok: true,
        group: mapGroup((inserted.recordset?.[0] || {}) as Row),
        ...bundle,
      });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to create group.') });
    }
  });

  app.patch('/api/account-groups/:groupId', requireAuth, async (req: Request, res: Response) => {
    noStore(res);
    const userId = authUser(req).id;
    const groupId = keyId(req.params?.groupId);
    const body = (req.body || {}) as Record<string, unknown>;
    if (!isGuid(groupId)) return res.status(400).json({ ok: false, message: 'Invalid group id.' });

    try {
      const pool = await getPool();
      await ensureAccountGroupTables(pool);
      const reqDb = pool.request().input('id', sql.UniqueIdentifier, groupId).input('userId', sql.Int, userId);
      const sets: string[] = [];

      if (body.name != null) {
        const name = String(body.name).trim();
        if (!name) return res.status(400).json({ ok: false, message: 'Group name is required.' });
        reqDb.input('name', sql.NVarChar, name);
        sets.push('name = @name');
      }
      if (body.parentId !== undefined) {
        const parentId =
          body.parentId != null && String(body.parentId).trim() ? keyId(body.parentId) : null;
        if (parentId && !isGuid(parentId)) {
          return res.status(400).json({ ok: false, message: 'Invalid parent group id.' });
        }
        if (parentId === groupId) {
          return res.status(400).json({ ok: false, message: 'Group cannot be its own parent.' });
        }
        if (parentId) {
          const parent = await pool
            .request()
            .input('id', sql.UniqueIdentifier, parentId)
            .input('userId', sql.Int, userId)
            .query(`SELECT id FROM dbo.AccountGroups WHERE id = @id AND userId = @userId`);
          if (!parent.recordset?.[0]) {
            return res.status(400).json({ ok: false, message: 'Parent group not found.' });
          }
        }
        reqDb.input('parentId', sql.UniqueIdentifier, parentId);
        sets.push('parentId = @parentId');
        sets.push('parentGroupId = @parentId');
      }

      const hasIconPatch =
        body.iconKind != null || body.iconValue != null || body.iconColor != null;
      if (hasIconPatch) {
        const iconKind = String(body.iconKind || 'lucide');
        const iconValue = body.iconValue != null ? String(body.iconValue) : 'folder';
        const iconColor = body.iconColor != null ? String(body.iconColor) : '#0f766e';
        const logos = logoFieldsFromIcon(iconKind, iconValue, iconColor);
        reqDb.input('iconKind', sql.NVarChar, iconKind);
        reqDb.input('iconValue', sql.NVarChar(sql.MAX), iconValue);
        reqDb.input('iconColor', sql.NVarChar, iconColor);
        reqDb.input('logoInitials', sql.NVarChar, logos.logoInitials);
        reqDb.input('logoColor', sql.NVarChar, logos.logoColor);
        reqDb.input('logoIcon', sql.NVarChar, logos.logoIcon);
        sets.push('iconKind = @iconKind');
        sets.push('iconValue = @iconValue');
        sets.push('iconColor = @iconColor');
        sets.push('logoInitials = @logoInitials');
        sets.push('logoColor = @logoColor');
        sets.push('logoIcon = @logoIcon');
      }
      if (sets.length === 0) {
        return res.status(400).json({ ok: false, message: 'No fields to update.' });
      }
      sets.push('updatedAt = SYSDATETIME()');

      const updated = await reqDb.query(`
        UPDATE dbo.AccountGroups
        SET ${sets.join(', ')}
        OUTPUT INSERTED.id, INSERTED.userId, INSERTED.name, INSERTED.createdAt, INSERTED.sortOrder,
               COALESCE(INSERTED.parentId, INSERTED.parentGroupId) AS parentId,
               INSERTED.parentGroupId, INSERTED.iconKind, INSERTED.iconValue, INSERTED.iconColor,
               INSERTED.logoInitials, INSERTED.logoColor, INSERTED.logoIcon
        WHERE id = @id AND userId = @userId
      `);
      if (!updated.recordset?.[0]) {
        return res.status(404).json({ ok: false, message: 'Group not found.' });
      }
      const bundle = await loadBundle(pool, userId);
      return res.json({ ok: true, group: mapGroup(updated.recordset[0] as Row), ...bundle });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to update group.') });
    }
  });

  app.delete('/api/account-groups/:groupId', requireAuth, async (req: Request, res: Response) => {
    noStore(res);
    const userId = authUser(req).id;
    const groupId = keyId(req.params?.groupId);
    if (!isGuid(groupId)) return res.status(400).json({ ok: false, message: 'Invalid group id.' });
    try {
      const pool = await getPool();
      await ensureAccountGroupTables(pool);

      const all = await pool.request().input('userId', sql.Int, userId).query(`
        SELECT id, COALESCE(parentId, parentGroupId) AS parentId
        FROM dbo.AccountGroups WHERE userId = @userId
      `);
      const rows = ((all.recordset || []) as Array<{ id: string; parentId: string | null }>).map((r) => ({
        id: keyId(r.id),
        parentId: r.parentId ? keyId(r.parentId) : null,
      }));
      if (!rows.some((r) => r.id === groupId)) {
        return res.status(404).json({ ok: false, message: 'Group not found.' });
      }

      const toDelete = new Set<string>();
      const walk = (id: string) => {
        toDelete.add(id);
        rows.filter((r) => String(r.parentId || '') === id).forEach((c) => walk(String(c.id)));
      };
      walk(groupId);

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        for (const id of toDelete) {
          await new sql.Request(tx)
            .input('groupId', sql.UniqueIdentifier, id)
            .input('userId', sql.Int, userId)
            .query(`DELETE FROM dbo.AccountGroupings WHERE groupId = @groupId AND userId = @userId`);
        }

        const ordered = [...toDelete];
        ordered.sort((a, b) => {
          const depth = (id: string): number => {
            let d = 0;
            let cur: string | null = id;
            const byId = new Map(rows.map((r) => [String(r.id), r.parentId ? String(r.parentId) : null]));
            while (cur && byId.get(cur)) {
              d += 1;
              cur = byId.get(cur) || null;
              if (d > 50) break;
            }
            return d;
          };
          return depth(b) - depth(a);
        });

        for (const id of ordered) {
          await new sql.Request(tx)
            .input('id', sql.UniqueIdentifier, id)
            .input('userId', sql.Int, userId)
            .query(`DELETE FROM dbo.AccountGroups WHERE id = @id AND userId = @userId`);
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

      const bundle = await loadBundle(pool, userId);
      return res.json({ ok: true, message: 'Group deleted.', ...bundle });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to delete group.') });
    }
  });

  /** Replace membership for a group (selected account ids). */
  app.put('/api/account-groups/:groupId/accounts', requireAuth, async (req: Request, res: Response) => {
    noStore(res);
    const userId = authUser(req).id;
    const groupId = keyId(req.params?.groupId);
    const body = (req.body || {}) as Record<string, unknown>;
    const accountIds = Array.isArray(body.accountIds)
      ? [...new Set(body.accountIds.map((x) => keyId(x)).filter((id) => isGuid(id)))]
      : [];
    if (!isGuid(groupId)) return res.status(400).json({ ok: false, message: 'Invalid group id.' });
    try {
      const pool = await getPool();
      await ensureAccountGroupTables(pool);

      const owned = await pool
        .request()
        .input('id', sql.UniqueIdentifier, groupId)
        .input('userId', sql.Int, userId)
        .query(`SELECT id FROM dbo.AccountGroups WHERE id = @id AND userId = @userId`);
      if (!owned.recordset?.[0]) {
        return res.status(404).json({ ok: false, message: 'Group not found.' });
      }

      for (const accountId of accountIds) {
        const acc = await pool
          .request()
          .input('id', sql.UniqueIdentifier, accountId)
          .input('userId', sql.Int, userId)
          .query(`SELECT id FROM dbo.Accounts WHERE id = @id AND userId = @userId`);
        if (!acc.recordset?.[0]) {
          return res.status(400).json({ ok: false, message: 'Account not found.' });
        }
      }

      const tx = new sql.Transaction(pool);
      await tx.begin();
      try {
        await new sql.Request(tx)
          .input('groupId', sql.UniqueIdentifier, groupId)
          .input('userId', sql.Int, userId)
          .query(`DELETE FROM dbo.AccountGroupings WHERE groupId = @groupId AND userId = @userId`);

        for (const accountId of accountIds) {
          await new sql.Request(tx)
            .input('accountId', sql.UniqueIdentifier, accountId)
            .input('userId', sql.Int, userId)
            .query(`DELETE FROM dbo.AccountGroupings WHERE accountId = @accountId AND userId = @userId`);

          await new sql.Request(tx)
            .input('userId', sql.Int, userId)
            .input('groupId', sql.UniqueIdentifier, groupId)
            .input('accountId', sql.UniqueIdentifier, accountId)
            .query(`
              INSERT INTO dbo.AccountGroupings (id, userId, groupId, accountId, createdAt, updatedAt)
              VALUES (NEWID(), @userId, @groupId, @accountId, SYSDATETIME(), SYSDATETIME())
            `);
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

      const bundle = await loadBundle(pool, userId);
      return res.json({ ok: true, message: 'Accounts updated.', ...bundle });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to update group accounts.') });
    }
  });

  app.delete('/api/account-groupings/:accountId', requireAuth, async (req: Request, res: Response) => {
    noStore(res);
    const userId = authUser(req).id;
    const accountId = keyId(req.params?.accountId);
    if (!isGuid(accountId)) return res.status(400).json({ ok: false, message: 'Invalid account id.' });
    try {
      const pool = await getPool();
      await ensureAccountGroupTables(pool);
      await pool
        .request()
        .input('accountId', sql.UniqueIdentifier, accountId)
        .input('userId', sql.Int, userId)
        .query(`DELETE FROM dbo.AccountGroupings WHERE accountId = @accountId AND userId = @userId`);
      const bundle = await loadBundle(pool, userId);
      return res.json({ ok: true, message: 'Removed from group.', ...bundle });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to remove account from group.') });
    }
  });

  app.patch('/api/accounts/:accountId/icon', requireAuth, async (req: Request, res: Response) => {
    noStore(res);
    const userId = authUser(req).id;
    const accountId = keyId(req.params?.accountId);
    const body = (req.body || {}) as Record<string, unknown>;
    const icon = body.icon != null ? String(body.icon) : '';
    if (!isGuid(accountId)) return res.status(400).json({ ok: false, message: 'Invalid account id.' });
    try {
      const pool = await getPool();
      await ensureAccountGroupTables(pool);
      const updated = await pool
        .request()
        .input('id', sql.UniqueIdentifier, accountId)
        .input('userId', sql.Int, userId)
        .input('logoIcon', sql.NVarChar(sql.MAX), icon || null)
        .query(`
          UPDATE dbo.Accounts
          SET logoIcon = @logoIcon
          OUTPUT INSERTED.id, INSERTED.userId, INSERTED.name, INSERTED.[type], INSERTED.accountCategory,
                 INSERTED.currencyCode, INSERTED.initialBalance, INSERTED.creditLimit,
                 INSERTED.currentBalance, INSERTED.defaultPaymentType, INSERTED.externalUrl,
                 INSERTED.logoIcon, INSERTED.externalId, INSERTED.status
          WHERE id = @id AND userId = @userId
        `);
      if (!updated.recordset?.[0]) {
        return res.status(404).json({ ok: false, message: 'Account not found.' });
      }
      return res.json({ ok: true, account: mapAccountForGroups(updated.recordset[0] as Row) });
    } catch (error) {
      return res.status(500).json({ ok: false, message: errorMessage(error, 'Unable to update account icon.') });
    }
  });
}
