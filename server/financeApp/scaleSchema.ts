import type { ConnectionPool } from 'mssql';

let scaleReady: Promise<void> | null = null;

async function exec(pool: ConnectionPool, text: string): Promise<void> {
  await pool.request().query(text);
}

async function addPrimaryKey(pool: ConnectionPool, table: string, constraint: string, column = 'id'): Promise<void> {
  await exec(
    pool,
    `
    IF OBJECT_ID(N'dbo.${table}', N'U') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.key_constraints
         WHERE name = N'${constraint}' AND parent_object_id = OBJECT_ID(N'dbo.${table}')
       )
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE object_id = OBJECT_ID(N'dbo.${table}') AND is_primary_key = 1
       )
    BEGIN
      ALTER TABLE dbo.${table} ADD CONSTRAINT ${constraint} PRIMARY KEY CLUSTERED (${column});
    END
    `
  );
}

async function addIndex(pool: ConnectionPool, table: string, name: string, definition: string): Promise<void> {
  await exec(
    pool,
    `
    IF OBJECT_ID(N'dbo.${table}', N'U') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE name = N'${name}' AND object_id = OBJECT_ID(N'dbo.${table}')
       )
    BEGIN
      CREATE ${definition};
    END
    `
  );
}

async function ensureUserSequence(pool: ConnectionPool): Promise<void> {
  const current = await pool.request().query(`
    SELECT ISNULL(MAX(id), 0) + 1 AS nextId FROM dbo.Users
  `);
  const nextId = Math.max(1, Number(current.recordset?.[0]?.nextId) || 1);
  await exec(
    pool,
    `
    IF NOT EXISTS (SELECT 1 FROM sys.sequences WHERE name = N'UsersIdSeq' AND SCHEMA_NAME(schema_id) = N'dbo')
    BEGIN
      DECLARE @sql nvarchar(200) = N'CREATE SEQUENCE dbo.UsersIdSeq AS INT START WITH ${nextId} INCREMENT BY 1';
      EXEC (@sql);
    END
    `
  );
  const seq = await pool.request().query(`
    SELECT CAST(current_value AS INT) AS currentValue FROM sys.sequences WHERE name = N'UsersIdSeq'
  `);
  const currentValue = Number(seq.recordset?.[0]?.currentValue) || 0;
  if (currentValue < nextId - 1) {
    await exec(pool, `ALTER SEQUENCE dbo.UsersIdSeq RESTART WITH ${nextId}`);
  }
}

async function backfillLoginKeys(pool: ConnectionPool): Promise<void> {
  await exec(
    pool,
    `
    IF OBJECT_ID(N'dbo.Users', N'U') IS NOT NULL
    BEGIN
      UPDATE dbo.Users
      SET username = LOWER(LTRIM(RTRIM(username)))
      WHERE username LIKE N'%@%'
        AND username <> LOWER(LTRIM(RTRIM(username)));

      UPDATE dbo.Users
      SET mobile = RIGHT(REPLACE(REPLACE(LTRIM(RTRIM(username)), N'+91', N''), N' ', N''), 10)
      WHERE (mobile IS NULL OR LTRIM(RTRIM(mobile)) = N'')
        AND username IS NOT NULL
        AND username NOT LIKE N'%@%'
        AND LEN(RIGHT(REPLACE(REPLACE(LTRIM(RTRIM(username)), N'+91', N''), N' ', N''), 10)) = 10
        AND RIGHT(REPLACE(REPLACE(LTRIM(RTRIM(username)), N'+91', N''), N' ', N''), 10) LIKE N'[6-9]%';
    END
    `
  );
}

async function ensureAuthUserKey(pool: ConnectionPool): Promise<void> {
  await exec(
    pool,
    `
    IF OBJECT_ID(N'dbo.Users', N'U') IS NOT NULL
       AND COL_LENGTH(N'dbo.Users', N'authUserIdKey') IS NULL
    BEGIN
      ALTER TABLE dbo.Users ADD authUserIdKey AS CONVERT(NVARCHAR(128), authUserId) PERSISTED;
    END
    `
  );
  await addIndex(
    pool,
    'Users',
    'UX_Users_authUserIdKey',
    `UNIQUE NONCLUSTERED INDEX UX_Users_authUserIdKey ON dbo.Users(authUserIdKey) WHERE authUserId IS NOT NULL`
  );
}

export async function runRetention(pool: ConnectionPool): Promise<void> {
  await exec(
    pool,
    `
    IF OBJECT_ID(N'dbo.app_login_otp', N'U') IS NOT NULL
      DELETE FROM dbo.app_login_otp
      WHERE expires_at < DATEADD(DAY, -2, SYSDATETIME())
         OR (used = 1 AND created_at < DATEADD(DAY, -2, SYSDATETIME()));

    IF OBJECT_ID(N'dbo.app_sessions', N'U') IS NOT NULL
      DELETE FROM dbo.app_sessions WHERE expires_at < SYSDATETIME();

    IF OBJECT_ID(N'dbo.app_device_tokens', N'U') IS NOT NULL
      DELETE FROM dbo.app_device_tokens WHERE expires_at < SYSDATETIME();

    IF OBJECT_ID(N'dbo.Notifications', N'U') IS NOT NULL
      DELETE FROM dbo.Notifications
      WHERE createdAt < DATEADD(DAY, -180, SYSDATETIME())
        AND status <> N'preference';
    `
  );
}

async function applyScaleSchema(pool: ConnectionPool): Promise<void> {
  await exec(
    pool,
    `
    IF OBJECT_ID(N'dbo.app_schema_migrations', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_schema_migrations (
        id NVARCHAR(80) NOT NULL CONSTRAINT PK_app_schema_migrations PRIMARY KEY,
        applied_at DATETIME2 NOT NULL CONSTRAINT DF_app_schema_migrations_applied DEFAULT SYSDATETIME()
      );
    END
    `
  );

  await addPrimaryKey(pool, 'Users', 'PK_Users');
  await addPrimaryKey(pool, 'Accounts', 'PK_Accounts');
  await addPrimaryKey(pool, 'Transactions', 'PK_Transactions');
  await addPrimaryKey(pool, 'LoanDetails', 'PK_LoanDetails');
  await addPrimaryKey(pool, 'Balances', 'PK_Balances');

  await addIndex(pool, 'Users', 'UX_Users_username', 'UNIQUE NONCLUSTERED INDEX UX_Users_username ON dbo.Users(username)');
  await addIndex(
    pool,
    'Users',
    'IX_Users_createdByUserId',
    'NONCLUSTERED INDEX IX_Users_createdByUserId ON dbo.Users(createdByUserId)'
  );
  await addIndex(pool, 'Accounts', 'IX_Accounts_userId', 'NONCLUSTERED INDEX IX_Accounts_userId ON dbo.Accounts(userId)');
  await addIndex(
    pool,
    'Transactions',
    'IX_Transactions_user_deleted_time',
    'NONCLUSTERED INDEX IX_Transactions_user_deleted_time ON dbo.Transactions(userId, deletedAt, [time] DESC)'
  );
  await addIndex(
    pool,
    'Transactions',
    'IX_Transactions_user_updated',
    'NONCLUSTERED INDEX IX_Transactions_user_updated ON dbo.Transactions(userId, updatedAt)'
  );
  await addIndex(
    pool,
    'LoanDetails',
    'IX_LoanDetails_userId',
    'NONCLUSTERED INDEX IX_LoanDetails_userId ON dbo.LoanDetails(userId, updatedAt DESC)'
  );
  await addIndex(
    pool,
    'Balances',
    'IX_Balances_accountId',
    'NONCLUSTERED INDEX IX_Balances_accountId ON dbo.Balances(accountId, [date] DESC)'
  );

  await backfillLoginKeys(pool);
  await ensureAuthUserKey(pool);
  await ensureUserSequence(pool);

  await exec(
    pool,
    `
    IF OBJECT_ID(N'dbo.app_sync_tombstones', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_sync_tombstones (
        user_id INT NOT NULL,
        collection NVARCHAR(40) NOT NULL,
        row_id NVARCHAR(80) NOT NULL,
        deleted_at DATETIME2 NOT NULL CONSTRAINT DF_app_sync_tombstones_deleted DEFAULT SYSDATETIME(),
        CONSTRAINT PK_app_sync_tombstones PRIMARY KEY (user_id, collection, row_id)
      );
      CREATE INDEX IX_app_sync_tombstones_user_deleted
        ON dbo.app_sync_tombstones(user_id, deleted_at);
    END
    `
  );

  await exec(
    pool,
    `
    IF OBJECT_ID(N'dbo.UserBackups', N'U') IS NOT NULL
       AND COL_LENGTH(N'dbo.UserBackups', N'payloadPath') IS NULL
    BEGIN
      ALTER TABLE dbo.UserBackups ADD payloadPath NVARCHAR(400) NULL;
    END
    `
  );

  await runRetention(pool);

  await exec(
    pool,
    `
    IF NOT EXISTS (SELECT 1 FROM dbo.app_schema_migrations WHERE id = N'scale-v1')
      INSERT INTO dbo.app_schema_migrations (id) VALUES (N'scale-v1');
    `
  );
}

export function ensureScaleSchema(pool: ConnectionPool): Promise<void> {
  if (!scaleReady) {
    scaleReady = applyScaleSchema(pool).catch((error) => {
      scaleReady = null;
      throw error;
    });
  }
  return scaleReady;
}

export async function nextUserId(pool: ConnectionPool): Promise<number> {
  await ensureScaleSchema(pool);
  const result = await pool.request().query(`SELECT NEXT VALUE FOR dbo.UsersIdSeq AS nextId`);
  return Number(result.recordset?.[0]?.nextId) || 1;
}

export async function recordTombstone(
  pool: ConnectionPool,
  userId: number,
  collection: string,
  rowId: string
): Promise<void> {
  await pool
    .request()
    .input('userId', userId)
    .input('collection', collection)
    .input('rowId', rowId)
    .query(`
      MERGE dbo.app_sync_tombstones AS target
      USING (SELECT @userId AS user_id, @collection AS collection, @rowId AS row_id) AS source
        ON target.user_id = source.user_id
       AND target.collection = source.collection
       AND target.row_id = source.row_id
      WHEN MATCHED THEN UPDATE SET deleted_at = SYSDATETIME()
      WHEN NOT MATCHED THEN
        INSERT (user_id, collection, row_id, deleted_at)
        VALUES (@userId, @collection, @rowId, SYSDATETIME());
    `);
}
