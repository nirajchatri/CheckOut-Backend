import { randomUUID } from 'crypto';
import type { Express, Request } from 'express';
import multer from 'multer';
import JSZip from 'jszip';
import { getPool, sql } from './db.js';
import { backupBlobPath, getBlob, putBlob } from './blobStore.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024 },
});

type ExportFile = { path: string; label: string; rows: unknown[] };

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

async function queryRows(
  pool: sql.ConnectionPool,
  query: string,
  userId: number,
  userParam = 'userId'
): Promise<Record<string, unknown>[]> {
  const result = await pool.request().input(userParam, sql.Int, userId).query(query);
  return (result.recordset || []) as Record<string, unknown>[];
}

async function collectUserBackup(pool: sql.ConnectionPool, userId: number): Promise<{
  files: ExportFile[];
  counts: Record<string, number>;
}> {
  const accountIds = (
    await queryRows(pool, `SELECT CONVERT(NVARCHAR(64), id) AS id FROM dbo.Accounts WHERE userId = @userId`, userId)
  ).map((r) => String(r.id));

  const files: ExportFile[] = [];

  const push = (path: string, label: string, rows: unknown[]) => {
    files.push({ path, label, rows });
  };

  push(
    'data/accounts.json',
    'Accounts',
    await queryRows(pool, `SELECT * FROM dbo.Accounts WHERE userId = @userId`, userId)
  );
  push(
    'data/account-groups.json',
    'Account Groups',
    await queryRows(pool, `SELECT * FROM dbo.AccountGroups WHERE userId = @userId`, userId)
  );
  push(
    'data/account-groupings.json',
    'Account Groupings',
    await queryRows(pool, `SELECT * FROM dbo.AccountGroupings WHERE userId = @userId`, userId)
  );

  if (accountIds.length > 0) {
    const req = pool.request();
    accountIds.forEach((id, i) => req.input(`a${i}`, sql.NVarChar(64), id));
    const inList = accountIds.map((_, i) => `@a${i}`).join(',');
    const bal = await req.query(`
      SELECT * FROM dbo.Balances
      WHERE CONVERT(NVARCHAR(64), accountId) IN (${inList})
    `);
    push('data/balances.json', 'Balances', bal.recordset || []);
  } else {
    push('data/balances.json', 'Balances', []);
  }

  push(
    'data/payees.json',
    'Payees',
    await queryRows(pool, `SELECT * FROM dbo.Payees WHERE user_id = @userId`, userId)
  );
  push(
    'data/payee-aliases.json',
    'Payee Aliases',
    await queryRows(pool, `SELECT * FROM dbo.PayeeAliases WHERE user_id = @userId`, userId)
  );
  push(
    'data/payee-tags.json',
    'Payee Tags',
    await queryRows(pool, `SELECT * FROM dbo.PayeeTags WHERE user_id = @userId`, userId)
  );
  push(
    'data/payee-ignored-names.json',
    'Payee Ignored Names',
    await queryRows(pool, `SELECT * FROM dbo.PayeeIgnoredNames WHERE userId = @userId`, userId)
  );
  push(
    'data/payee-settings.json',
    'Payee Settings',
    await queryRows(pool, `SELECT * FROM dbo.PayeeSettings WHERE user_id = @userId`, userId)
  );
  push(
    'data/tags.json',
    'Tags',
    await queryRows(pool, `SELECT * FROM dbo.Tags WHERE user_id = @userId`, userId)
  );
  push(
    'data/tag-reminders.json',
    'Tag Reminders',
    await queryRows(pool, `SELECT * FROM dbo.TagReminders WHERE userId = @userId`, userId)
  );
  push(
    'data/categories.json',
    'Categories',
    await queryRows(pool, `SELECT * FROM dbo.Categories WHERE userId = @userId`, userId)
  );
  push(
    'data/app-user-categories.json',
    'App User Categories',
    await queryRows(pool, `SELECT * FROM dbo.AppUserCategories WHERE user_id = @userId`, userId)
  );
  push(
    'data/users-currencies.json',
    'Users Currencies',
    await queryRows(pool, `SELECT * FROM dbo.AppUserCurrencies WHERE user_id = @userId`, userId)
  );
  push(
    'data/user-settings.json',
    'User Settings',
    await queryRows(pool, `SELECT * FROM dbo.UserSettings WHERE userId = @userId`, userId)
  );
  push(
    'data/user-appearance.json',
    'User Appearance',
    await queryRows(pool, `SELECT * FROM dbo.UserAppearance WHERE user_id = @userId`, userId)
  );
  push(
    'data/user-themes.json',
    'User Themes',
    await queryRows(pool, `SELECT * FROM dbo.UserThemes WHERE user_id = @userId`, userId)
  );
  push(
    'data/bank-data-provider-connections.json',
    'Bank Connections',
    await queryRows(pool, `SELECT * FROM dbo.BankDataProviderConnections WHERE userId = @userId`, userId)
  );
  push(
    'data/budget-plans.json',
    'Budget Plans',
    await queryRows(pool, `SELECT * FROM dbo.BudgetPlans WHERE userId = @userId`, userId)
  );
  push(
    'data/goals.json',
    'Goals',
    await queryRows(pool, `SELECT * FROM dbo.Goals WHERE userId = @userId`, userId)
  );
  push(
    'data/notifications.json',
    'Notifications',
    await queryRows(pool, `SELECT * FROM dbo.Notifications WHERE userId = @userId`, userId)
  );
  push(
    'data/resource-shares.json',
    'Resource Shares',
    await queryRows(
      pool,
      `SELECT * FROM dbo.ResourceShares WHERE ownerUserId = @userId OR sharedWithUserId = @userId`,
      userId
    )
  );
  push(
    'data/share-invitations.json',
    'Share Invitations',
    await queryRows(pool, `SELECT * FROM dbo.ShareInvitations WHERE ownerUserId = @userId`, userId)
  );
  push(
    'data/portfolios.json',
    'Portfolios',
    await queryRows(pool, `SELECT * FROM dbo.Portfolios WHERE userId = @userId`, userId)
  );

  const securities = await pool.request().query(`SELECT * FROM dbo.Securities`);
  push('reference/securities.json', 'Securities', securities.recordset || []);

  // Friendly labels matching restore UI
  const counts: Record<string, number> = {};
  for (const f of files) {
    if (f.path.startsWith('reference/')) continue;
    counts[f.label] = f.rows.length;
  }

  return { files, counts };
}

async function buildZipBuffer(
  userId: number,
  files: ExportFile[],
  counts: Record<string, number>
): Promise<Buffer> {
  const zip = new JSZip();
  const manifest = {
    version: 1,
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

function parseJsonArray(raw: string | undefined): Record<string, unknown>[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function restoreCore(
  pool: sql.ConnectionPool,
  userId: number,
  files: Map<string, string>
): Promise<Record<string, number>> {
  const restored: Record<string, number> = {};
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const run = async (q: string, inputs?: Array<{ name: string; type: unknown; value: unknown }>) => {
      const req = new sql.Request(tx);
      for (const input of inputs || []) {
        // mssql accepts ISqlType factories such as sql.Int / sql.NVarChar(...)
        req.input(input.name, input.type as never, input.value);
      }
      return req.query(q);
    };

    // Wipe user-owned rows in FK-safe-ish order
    await run(`DELETE FROM dbo.PayeeTags WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.PayeeAliases WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.PayeeIgnoredNames WHERE userId = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.PayeeSettings WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.Payees WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.TagReminders WHERE userId = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.Tags WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(
      `DELETE FROM dbo.Balances WHERE accountId IN (SELECT id FROM dbo.Accounts WHERE userId = @userId)`,
      [{ name: 'userId', type: sql.Int, value: userId }]
    );
    await run(`DELETE FROM dbo.AccountGroupings WHERE userId = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.Accounts WHERE userId = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.AccountGroups WHERE userId = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.Categories WHERE userId = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.AppUserCategories WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.AppUserCurrencies WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.UserThemes WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);
    await run(`DELETE FROM dbo.UserAppearance WHERE user_id = @userId`, [
      { name: 'userId', type: sql.Int, value: userId },
    ]);

    // Restore account groups
    const groups = parseJsonArray(files.get('data/account-groups.json'));
    for (const row of groups) {
      await run(
        `INSERT INTO dbo.AccountGroups (id, userId, name, createdAt, updatedAt, parentGroupId, bankDataProviderConnectionId, logoDomain, logoInitials, logoColor, logoIcon, logoImageId)
         VALUES (@id, @userId, @name, ISNULL(@createdAt, SYSDATETIME()), ISNULL(@updatedAt, SYSDATETIME()), @parentGroupId, @bankDataProviderConnectionId, @logoDomain, @logoInitials, @logoColor, @logoIcon, @logoImageId)`,
        [
          { name: 'id', type: sql.UniqueIdentifier, value: row.id },
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'name', type: sql.NVarChar(255), value: String(row.name || 'Group') },
          { name: 'createdAt', type: sql.DateTime2, value: row.createdAt ? new Date(String(row.createdAt)) : null },
          { name: 'updatedAt', type: sql.DateTime2, value: row.updatedAt ? new Date(String(row.updatedAt)) : null },
          { name: 'parentGroupId', type: sql.UniqueIdentifier, value: row.parentGroupId || null },
          {
            name: 'bankDataProviderConnectionId',
            type: sql.UniqueIdentifier,
            value: row.bankDataProviderConnectionId || null,
          },
          { name: 'logoDomain', type: sql.NVarChar(255), value: row.logoDomain ?? null },
          { name: 'logoInitials', type: sql.NVarChar(16), value: row.logoInitials ?? null },
          { name: 'logoColor', type: sql.NVarChar(32), value: row.logoColor ?? null },
          { name: 'logoIcon', type: sql.NVarChar(64), value: row.logoIcon ?? null },
          { name: 'logoImageId', type: sql.UniqueIdentifier, value: row.logoImageId || null },
        ]
      );
    }
    restored['Account Groups'] = groups.length;

    // Restore accounts
    const accounts = parseJsonArray(files.get('data/accounts.json'));
    for (const row of accounts) {
      await run(
        `INSERT INTO dbo.Accounts (
           id, userId, name, currentBalance, creditLimit, refCurrentBalance, refCreditLimit,
           initialBalance, refInitialBalance, externalId, externalData, type, accountCategory,
           currencyCode, status, excludeFromStats, bankDataProviderConnectionId,
           logoDomain, logoInitials, logoColor, logoIcon, logoImageId, defaultPaymentType,
           seamBalance, externalUrl, purchasePrice, otherPurchaseCosts, purchaseDate
         ) VALUES (
           @id, @userId, @name, @currentBalance, @creditLimit, @refCurrentBalance, @refCreditLimit,
           @initialBalance, @refInitialBalance, @externalId, @externalData, @type, @accountCategory,
           @currencyCode, @status, @excludeFromStats, @bankDataProviderConnectionId,
           @logoDomain, @logoInitials, @logoColor, @logoIcon, @logoImageId, @defaultPaymentType,
           @seamBalance, @externalUrl, @purchasePrice, @otherPurchaseCosts, @purchaseDate
         )`,
        [
          { name: 'id', type: sql.UniqueIdentifier, value: row.id },
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'name', type: sql.NVarChar(255), value: String(row.name || 'Account') },
          { name: 'currentBalance', type: sql.Decimal(18, 4), value: Number(row.currentBalance || 0) },
          { name: 'creditLimit', type: sql.Decimal(18, 4), value: Number(row.creditLimit || 0) },
          { name: 'refCurrentBalance', type: sql.Decimal(18, 4), value: Number(row.refCurrentBalance ?? row.currentBalance ?? 0) },
          { name: 'refCreditLimit', type: sql.Decimal(18, 4), value: Number(row.refCreditLimit ?? row.creditLimit ?? 0) },
          { name: 'initialBalance', type: sql.Decimal(18, 4), value: Number(row.initialBalance || 0) },
          { name: 'refInitialBalance', type: sql.Decimal(18, 4), value: Number(row.refInitialBalance ?? row.initialBalance ?? 0) },
          { name: 'externalId', type: sql.NVarChar(255), value: row.externalId ?? null },
          { name: 'externalData', type: sql.NVarChar(sql.MAX), value: row.externalData != null ? String(row.externalData) : null },
          { name: 'type', type: sql.NVarChar(255), value: String(row.type || 'checking') },
          { name: 'accountCategory', type: sql.NVarChar(255), value: String(row.accountCategory || 'bank') },
          { name: 'currencyCode', type: sql.NVarChar(16), value: String(row.currencyCode || 'INR') },
          { name: 'status', type: sql.NVarChar(64), value: String(row.status || 'active') },
          { name: 'excludeFromStats', type: sql.Bit, value: row.excludeFromStats ? 1 : 0 },
          {
            name: 'bankDataProviderConnectionId',
            type: sql.UniqueIdentifier,
            value: row.bankDataProviderConnectionId || null,
          },
          { name: 'logoDomain', type: sql.NVarChar(255), value: row.logoDomain ?? null },
          { name: 'logoInitials', type: sql.NVarChar(16), value: row.logoInitials ?? null },
          { name: 'logoColor', type: sql.NVarChar(32), value: row.logoColor ?? null },
          { name: 'logoIcon', type: sql.NVarChar(64), value: row.logoIcon ?? null },
          { name: 'logoImageId', type: sql.UniqueIdentifier, value: row.logoImageId || null },
          { name: 'defaultPaymentType', type: sql.NVarChar(64), value: String(row.defaultPaymentType || 'none') },
          { name: 'seamBalance', type: sql.Decimal(18, 4), value: Number(row.seamBalance || 0) },
          { name: 'externalUrl', type: sql.NVarChar(2048), value: row.externalUrl ?? null },
          { name: 'purchasePrice', type: sql.Decimal(18, 4), value: row.purchasePrice != null ? Number(row.purchasePrice) : null },
          { name: 'otherPurchaseCosts', type: sql.Decimal(18, 4), value: row.otherPurchaseCosts != null ? Number(row.otherPurchaseCosts) : null },
          { name: 'purchaseDate', type: sql.Date, value: row.purchaseDate ? new Date(String(row.purchaseDate)) : null },
        ]
      );
    }
    restored.Accounts = accounts.length;

    const groupings = parseJsonArray(files.get('data/account-groupings.json'));
    for (const row of groupings) {
      await run(
        `INSERT INTO dbo.AccountGroupings (id, userId, accountId, groupId, createdAt, updatedAt)
         VALUES (@id, @userId, @accountId, @groupId, ISNULL(@createdAt, SYSDATETIME()), ISNULL(@updatedAt, SYSDATETIME()))`,
        [
          { name: 'id', type: sql.UniqueIdentifier, value: row.id },
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'accountId', type: sql.UniqueIdentifier, value: row.accountId },
          { name: 'groupId', type: sql.UniqueIdentifier, value: row.groupId },
          { name: 'createdAt', type: sql.DateTime2, value: row.createdAt ? new Date(String(row.createdAt)) : null },
          { name: 'updatedAt', type: sql.DateTime2, value: row.updatedAt ? new Date(String(row.updatedAt)) : null },
        ]
      );
    }
    restored['Account Groupings'] = groupings.length;

    const balances = parseJsonArray(files.get('data/balances.json'));
    for (const row of balances) {
      await run(
        `INSERT INTO dbo.Balances (id, accountId, date, amount, createdAt, updatedAt)
         VALUES (@id, @accountId, @date, @amount, ISNULL(@createdAt, SYSDATETIME()), ISNULL(@updatedAt, SYSDATETIME()))`,
        [
          { name: 'id', type: sql.UniqueIdentifier, value: row.id },
          { name: 'accountId', type: sql.UniqueIdentifier, value: row.accountId },
          { name: 'date', type: sql.DateTime2, value: row.date ? new Date(String(row.date)) : new Date() },
          { name: 'amount', type: sql.Decimal(18, 4), value: Number(row.amount || 0) },
          { name: 'createdAt', type: sql.DateTime2, value: row.createdAt ? new Date(String(row.createdAt)) : null },
          { name: 'updatedAt', type: sql.DateTime2, value: row.updatedAt ? new Date(String(row.updatedAt)) : null },
        ]
      );
    }
    restored.Balances = balances.length;

    const tags = parseJsonArray(files.get('data/tags.json'));
    for (const row of tags) {
      await run(
        `INSERT INTO dbo.Tags (user_id, id, name, description, color, icon, reminders_json, sort_order, created_at, updated_at)
         VALUES (@userId, @id, @name, @description, @color, @icon, @reminders, @sortOrder, SYSDATETIME(), SYSDATETIME())`,
        [
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'id', type: sql.NVarChar(64), value: String(row.id) },
          { name: 'name', type: sql.NVarChar(120), value: String(row.name || 'Tag') },
          { name: 'description', type: sql.NVarChar(500), value: String(row.description || '') },
          { name: 'color', type: sql.NVarChar(16), value: String(row.color || '#64748b') },
          { name: 'icon', type: sql.NVarChar(32), value: String(row.icon || 'tag') },
          {
            name: 'reminders',
            type: sql.NVarChar(sql.MAX),
            value:
              typeof row.reminders_json === 'string'
                ? row.reminders_json
                : JSON.stringify(row.reminders_json ?? row.reminders ?? []),
          },
          { name: 'sortOrder', type: sql.Int, value: Number(row.sort_order ?? row.sortOrder ?? 0) },
        ]
      );
    }
    restored.Tags = tags.length;

    const payees = parseJsonArray(files.get('data/payees.json'));
    for (const row of payees) {
      await run(
        `INSERT INTO dbo.Payees (
           user_id, id, name, logo_mode, custom_logo_json, category_id, ai_mode,
           location_label, location_lat, location_lng, tx_count, net_flow, sort_order, created_at, updated_at
         ) VALUES (
           @userId, @id, @name, @logoMode, @customLogo, @categoryId, @aiMode,
           @locationLabel, @lat, @lng, @txCount, @netFlow, @sortOrder, SYSDATETIME(), SYSDATETIME()
         )`,
        [
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'id', type: sql.NVarChar(64), value: String(row.id) },
          { name: 'name', type: sql.NVarChar(200), value: String(row.name || 'Payee') },
          { name: 'logoMode', type: sql.NVarChar(32), value: String(row.logo_mode || row.logoMode || 'automatic') },
          {
            name: 'customLogo',
            type: sql.NVarChar(sql.MAX),
            value:
              row.custom_logo_json != null
                ? typeof row.custom_logo_json === 'string'
                  ? row.custom_logo_json
                  : JSON.stringify(row.custom_logo_json)
                : null,
          },
          { name: 'categoryId', type: sql.NVarChar(64), value: row.category_id ?? row.categoryId ?? null },
          { name: 'aiMode', type: sql.NVarChar(32), value: String(row.ai_mode || row.aiMode || 'hint') },
          { name: 'locationLabel', type: sql.NVarChar(sql.MAX), value: row.location_label ?? row.locationLabel ?? null },
          { name: 'lat', type: sql.Float, value: row.location_lat ?? row.locationLat ?? null },
          { name: 'lng', type: sql.Float, value: row.location_lng ?? row.locationLng ?? null },
          { name: 'txCount', type: sql.Int, value: Number(row.tx_count ?? row.txCount ?? 0) },
          { name: 'netFlow', type: sql.Float, value: Number(row.net_flow ?? row.netFlow ?? 0) },
          { name: 'sortOrder', type: sql.Int, value: Number(row.sort_order ?? row.sortOrder ?? 0) },
        ]
      );
    }
    restored.Payees = payees.length;

    const aliases = parseJsonArray(files.get('data/payee-aliases.json'));
    for (const row of aliases) {
      await run(
        `INSERT INTO dbo.PayeeAliases (user_id, payee_id, alias) VALUES (@userId, @payeeId, @alias)`,
        [
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'payeeId', type: sql.NVarChar(64), value: String(row.payee_id || row.payeeId) },
          { name: 'alias', type: sql.NVarChar(200), value: String(row.alias || '') },
        ]
      );
    }
    restored['Payee Aliases'] = aliases.length;

    const payeeTags = parseJsonArray(files.get('data/payee-tags.json'));
    for (const row of payeeTags) {
      await run(
        `INSERT INTO dbo.PayeeTags (user_id, payee_id, tag_id) VALUES (@userId, @payeeId, @tagId)`,
        [
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'payeeId', type: sql.NVarChar(64), value: String(row.payee_id || row.payeeId) },
          { name: 'tagId', type: sql.NVarChar(64), value: String(row.tag_id || row.tagId) },
        ]
      );
    }
    restored['Payee Tags'] = payeeTags.length;

    const ignored = parseJsonArray(files.get('data/payee-ignored-names.json'));
    for (const row of ignored) {
      await run(
        `INSERT INTO dbo.PayeeIgnoredNames (id, userId, normalizedName, rawSample, createdAt)
         VALUES (ISNULL(@id, NEWID()), @userId, @normalizedName, @rawSample, ISNULL(@createdAt, SYSDATETIME()))`,
        [
          { name: 'id', type: sql.UniqueIdentifier, value: row.id || null },
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'normalizedName', type: sql.NVarChar(255), value: String(row.normalizedName || '') },
          { name: 'rawSample', type: sql.NVarChar(255), value: row.rawSample ?? null },
          { name: 'createdAt', type: sql.DateTime2, value: row.createdAt ? new Date(String(row.createdAt)) : null },
        ]
      );
    }
    restored['Payee Ignored Names'] = ignored.length;

    const categories = parseJsonArray(files.get('data/categories.json'));
    for (const row of categories) {
      await run(
        `INSERT INTO dbo.Categories (
           id, userId, name, color, type, icon, [key], parentId, applyDefaultTagsOnAiCategorization
         ) VALUES (
           @id, @userId, @name, @color, @type, @icon, @key, @parentId, @applyDefaultTags
         )`,
        [
          { name: 'id', type: sql.UniqueIdentifier, value: row.id },
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'name', type: sql.NVarChar(255), value: String(row.name || 'Category') },
          { name: 'color', type: sql.NVarChar(32), value: String(row.color || '#64748b') },
          { name: 'type', type: sql.NVarChar(64), value: String(row.type || 'expense') },
          { name: 'icon', type: sql.NVarChar(64), value: row.icon ?? null },
          { name: 'key', type: sql.NVarChar(64), value: row.key ?? null },
          { name: 'parentId', type: sql.UniqueIdentifier, value: row.parentId || null },
          {
            name: 'applyDefaultTags',
            type: sql.Bit,
            value:
              row.applyDefaultTagsOnAiCategorization === undefined ||
              row.applyDefaultTagsOnAiCategorization === null
                ? 1
                : row.applyDefaultTagsOnAiCategorization
                  ? 1
                  : 0,
          },
        ]
      );
    }
    restored.Categories = categories.length;

    const appCats = parseJsonArray(files.get('data/app-user-categories.json'));
    if (appCats[0]) {
      const json =
        typeof appCats[0].categories_json === 'string'
          ? appCats[0].categories_json
          : JSON.stringify(appCats[0].categories_json || []);
      await run(
        `INSERT INTO dbo.AppUserCategories (user_id, categories_json, updated_at)
         VALUES (@userId, @json, SYSDATETIME())`,
        [
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'json', type: sql.NVarChar(sql.MAX), value: json },
        ]
      );
      try {
        restored.Categories = Math.max(restored.Categories || 0, JSON.parse(String(json)).length || 0);
      } catch {
        // keep
      }
    }

    const currencies = parseJsonArray(files.get('data/users-currencies.json'));
    if (currencies[0]) {
      const json =
        typeof currencies[0].currencies_json === 'string'
          ? currencies[0].currencies_json
          : JSON.stringify(currencies[0].currencies_json || []);
      await run(
        `INSERT INTO dbo.AppUserCurrencies (user_id, base_code, currencies_json, updated_at)
         VALUES (@userId, @base, @json, SYSDATETIME())`,
        [
          { name: 'userId', type: sql.Int, value: userId },
          { name: 'base', type: sql.NVarChar(16), value: String(currencies[0].base_code || 'INR') },
          { name: 'json', type: sql.NVarChar(sql.MAX), value: json },
        ]
      );
      try {
        restored['Users Currencies'] = JSON.parse(String(json)).length || 0;
      } catch {
        restored['Users Currencies'] = 1;
      }
    }

    const appearance = parseJsonArray(files.get('data/user-appearance.json'));
    if (appearance[0]) {
      await run(
        `INSERT INTO dbo.UserAppearance (user_id, prefs_json, updated_at)
         VALUES (@userId, @prefs, SYSDATETIME())`,
        [
          { name: 'userId', type: sql.Int, value: userId },
          {
            name: 'prefs',
            type: sql.NVarChar(sql.MAX),
            value:
              typeof appearance[0].prefs_json === 'string'
                ? appearance[0].prefs_json
                : JSON.stringify(appearance[0].prefs_json || {}),
          },
        ]
      );
    }

    const settings = parseJsonArray(files.get('data/user-settings.json'));
    if (settings[0]) {
      await run(
        `MERGE dbo.UserSettings AS t
         USING (SELECT @userId AS userId) AS s ON t.userId = s.userId
         WHEN MATCHED THEN UPDATE SET settings = @settings, updatedAt = SYSDATETIME()
         WHEN NOT MATCHED THEN INSERT (userId, settings, createdAt, updatedAt)
           VALUES (@userId, @settings, SYSDATETIME(), SYSDATETIME());`,
        [
          { name: 'userId', type: sql.Int, value: userId },
          {
            name: 'settings',
            type: sql.NVarChar(sql.MAX),
            value:
              typeof settings[0].settings === 'string'
                ? settings[0].settings
                : JSON.stringify(settings[0].settings || {}),
          },
        ]
      );
    }

    await tx.commit();
    return restored;
  } catch (error) {
    await tx.rollback();
    throw error;
  }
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
