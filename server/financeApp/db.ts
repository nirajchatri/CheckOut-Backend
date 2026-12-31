import sql from 'mssql';
import { ensureScaleSchema } from './scaleSchema.js';

export { sql };

function envFlag(name: string, fallback = false): boolean {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function envValue(name: string, fallback = ''): string {
  let value = String(process.env[name] ?? fallback).trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  return value;
}

function poolMax(): number {
  const raw = Number(envValue('MSSQL_POOL_MAX', '20') || 20);
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 100) : 20;
}

function buildSqlConfig(database: string, serverOverride = ''): sql.config {
  const server = serverOverride || envValue('MSSQL_SERVER');
  const user = envValue('MSSQL_USER');
  const password = envValue('MSSQL_PASSWORD');
  if (!server || !user || !password) {
    throw new Error('MSSQL_SERVER, MSSQL_USER, and MSSQL_PASSWORD must be set.');
  }
  return {
    user,
    password,
    server,
    port: Number(envValue('MSSQL_PORT', '1433') || 1433) || 1433,
    database,
    options: {
      encrypt: envFlag('MSSQL_ENCRYPT', false),
      trustServerCertificate: envFlag('MSSQL_TRUST_SERVER_CERTIFICATE', true),
      readOnlyIntent: Boolean(serverOverride),
    },
    connectionTimeout: 20_000,
    requestTimeout: 20_000,
    pool: {
      max: poolMax(),
      min: 0,
      idleTimeoutMillis: 30_000,
    },
  };
}

/** Customer auth / users — checkout catalog (`dbo.Users`). */
export function getSqlConfig(): sql.config {
  return buildSqlConfig(envValue('MSSQL_DATABASE', 'checkout'));
}

export function getCheckoutSqlConfig(): sql.config {
  return getSqlConfig();
}

let poolPromise: Promise<sql.ConnectionPool> | null = null;
let readPoolPromise: Promise<sql.ConnectionPool> | null = null;

export async function getPool(): Promise<sql.ConnectionPool> {
  if (!poolPromise) {
    const pool = new sql.ConnectionPool(getSqlConfig());
    pool.on('error', (error) => {
      console.error('[checkout-sql] pool error', error);
      poolPromise = null;
    });
    poolPromise = pool.connect().catch((error) => {
      poolPromise = null;
      throw error;
    });
  }
  return poolPromise;
}

export async function getReadPool(): Promise<sql.ConnectionPool> {
  const readServer = envValue('MSSQL_READ_SERVER');
  if (!readServer) return getPool();
  if (!readPoolPromise) {
    const pool = new sql.ConnectionPool(buildSqlConfig(envValue('MSSQL_DATABASE', 'checkout'), readServer));
    pool.on('error', (error) => {
      console.error('[checkout-sql-read] pool error', error);
      readPoolPromise = null;
    });
    readPoolPromise = pool.connect().catch((error) => {
      readPoolPromise = null;
      throw error;
    });
  }
  return readPoolPromise;
}

export async function getCheckoutPool(): Promise<sql.ConnectionPool> {
  return getPool();
}

let authTablesReady: Promise<void> | null = null;

/** Ensure OTP helper table + Users.mobile column. Customer profiles live in dbo.Users. */
export async function ensureAuthTables(pool: sql.ConnectionPool): Promise<void> {
  if (!authTablesReady) {
    authTablesReady = applyAuthTables(pool).catch((error) => {
      authTablesReady = null;
      throw error;
    });
  }
  await authTablesReady;
  await ensureScaleSchema(pool);
}

async function applyAuthTables(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_login_otp', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_login_otp (
        id INT IDENTITY(1,1) PRIMARY KEY,
        mobile NVARCHAR(20) NOT NULL,
        otp_code NVARCHAR(10) NOT NULL,
        expires_at DATETIME2 NOT NULL,
        used BIT NOT NULL CONSTRAINT DF_app_login_otp_used DEFAULT 0,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_app_login_otp_created DEFAULT SYSDATETIME()
      );
      CREATE INDEX idx_app_login_otp_mobile ON dbo.app_login_otp(mobile);
    END
  `);

  // Dedicated mobile column on Users (Gmail accounts keep email in username)
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Users', N'U') IS NOT NULL
       AND COL_LENGTH(N'dbo.Users', N'mobile') IS NULL
    BEGIN
      ALTER TABLE dbo.Users ADD mobile NVARCHAR(20) NULL;
    END
  `);

  // Users created from Settings → Users belong to the signed-in owner
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Users', N'U') IS NOT NULL
       AND COL_LENGTH(N'dbo.Users', N'createdByUserId') IS NULL
    BEGIN
      ALTER TABLE dbo.Users ADD createdByUserId INT NULL;
    END
  `);

  // Profile photos can be stored as compressed data URLs
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Users', N'U') IS NOT NULL
       AND COL_LENGTH(N'dbo.Users', N'avatar') IS NOT NULL
       AND COL_LENGTH(N'dbo.Users', N'avatar') <> -1
    BEGIN
      ALTER TABLE dbo.Users ALTER COLUMN avatar NVARCHAR(MAX) NULL;
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Users', N'U') IS NOT NULL
       AND COL_LENGTH(N'dbo.Users', N'createdByUserId') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE name = N'IX_Users_createdByUserId' AND object_id = OBJECT_ID(N'dbo.Users')
       )
    BEGIN
      CREATE INDEX IX_Users_createdByUserId ON dbo.Users(createdByUserId);
    END
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.Users', N'U') IS NOT NULL
       AND COL_LENGTH(N'dbo.Users', N'mobile') IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM sys.indexes
         WHERE name = N'UX_Users_mobile' AND object_id = OBJECT_ID(N'dbo.Users')
       )
    BEGIN
      CREATE UNIQUE INDEX UX_Users_mobile
        ON dbo.Users(mobile)
        WHERE mobile IS NOT NULL;
    END
  `);

  // Remove legacy app_users once Users is the source of truth
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_users', N'U') IS NOT NULL
      DROP TABLE dbo.app_users;
  `);

  // Long-lived device unlock tokens for PIN / Face ID (survive server restarts)
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_device_tokens', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_device_tokens (
        token NVARCHAR(128) NOT NULL CONSTRAINT PK_app_device_tokens PRIMARY KEY,
        user_id INT NOT NULL,
        expires_at DATETIME2 NOT NULL,
        created_at DATETIME2 NOT NULL CONSTRAINT DF_app_device_tokens_created DEFAULT SYSDATETIME(),
        last_used_at DATETIME2 NULL
      );
      CREATE INDEX IX_app_device_tokens_user ON dbo.app_device_tokens(user_id);
      CREATE INDEX IX_app_device_tokens_expires ON dbo.app_device_tokens(expires_at);
    END
  `);

  // App sessions survive Backend restarts so phones stay signed in
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_sessions', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_sessions (
        token NVARCHAR(128) NOT NULL CONSTRAINT PK_app_sessions PRIMARY KEY,
        session_id NVARCHAR(64) NOT NULL,
        user_id INT NOT NULL,
        expires_at DATETIME2 NOT NULL,
        created_at DATETIME2 NOT NULL,
        last_active_at DATETIME2 NOT NULL,
        last_user_active_at DATETIME2 NOT NULL,
        user_agent NVARCHAR(512) NULL,
        ip NVARCHAR(64) NULL,
        label NVARCHAR(120) NULL,
        client NVARCHAR(32) NOT NULL CONSTRAINT DF_app_sessions_client DEFAULT N'web'
      );
      CREATE INDEX IX_app_sessions_user ON dbo.app_sessions(user_id);
      CREATE INDEX IX_app_sessions_expires ON dbo.app_sessions(expires_at);
    END
  `);

  // Server-side PIN hash so PIN unlock works without relying on in-memory device tokens
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.app_user_pin', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.app_user_pin (
        user_id INT NOT NULL CONSTRAINT PK_app_user_pin PRIMARY KEY,
        pin_hash NVARCHAR(512) NOT NULL,
        updated_at DATETIME2 NOT NULL CONSTRAINT DF_app_user_pin_updated DEFAULT SYSDATETIME()
      );
    END
    ELSE IF COL_LENGTH(N'dbo.app_user_pin', N'pin_hash') IS NOT NULL
         AND COL_LENGTH(N'dbo.app_user_pin', N'pin_hash') < 1024
    BEGIN
      ALTER TABLE dbo.app_user_pin ALTER COLUMN pin_hash NVARCHAR(512) NOT NULL;
    END
  `);
}
