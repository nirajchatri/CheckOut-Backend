import dotenv from 'dotenv';
import path from 'path';
import sql from 'mssql';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
dotenv.config({ path: path.join(root, '.env') });
dotenv.config({ path: path.join(root, 'CheckOut-Backend/.env'), override: true });

function envValue(name, fallback = '') {
  let value = String(process.env[name] ?? fallback).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  return value;
}

const TARGET_USERS = Number(process.env.SCALE_TEST_USERS || 1_000_000);
const BATCH = 5000;
const DB = 'checkout_scale_test';

const base = {
  user: envValue('MSSQL_USER'),
  password: envValue('MSSQL_PASSWORD'),
  server: envValue('MSSQL_SERVER'),
  port: Number(envValue('MSSQL_PORT', '1433') || 1433) || 1433,
  options: {
    encrypt: envValue('MSSQL_ENCRYPT').toLowerCase() === 'true',
    trustServerCertificate: envValue('MSSQL_TRUST_SERVER_CERTIFICATE', 'true').toLowerCase() !== 'false',
  },
  connectionTimeout: 20000,
  requestTimeout: 120000,
};

async function timed(label, fn) {
  const started = Date.now();
  const value = await fn();
  return { label, ms: Date.now() - started, value };
}

const master = await sql.connect({ ...base, database: 'master' });
await master.request().query(`
  IF DB_ID(N'${DB}') IS NULL CREATE DATABASE [${DB}];
`);
await master.close();

const pool = await sql.connect({ ...base, database: DB });
await pool.request().query(`
  IF OBJECT_ID(N'dbo.Users', N'U') IS NULL
  BEGIN
    CREATE TABLE dbo.Users (
      id INT NOT NULL CONSTRAINT PK_ScaleUsers PRIMARY KEY CLUSTERED,
      username NVARCHAR(255) NOT NULL,
      mobile NVARCHAR(20) NULL,
      firstName NVARCHAR(80) NULL,
      lastName NVARCHAR(80) NULL
    );
    CREATE UNIQUE INDEX UX_ScaleUsers_username ON dbo.Users(username);
    CREATE UNIQUE INDEX UX_ScaleUsers_mobile ON dbo.Users(mobile) WHERE mobile IS NOT NULL;
  END
  IF OBJECT_ID(N'dbo.Accounts', N'U') IS NULL
  BEGIN
    CREATE TABLE dbo.Accounts (
      id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_ScaleAccounts PRIMARY KEY,
      userId INT NOT NULL,
      name NVARCHAR(80) NOT NULL,
      currentBalance DECIMAL(18,3) NOT NULL
    );
    CREATE INDEX IX_ScaleAccounts_userId ON dbo.Accounts(userId);
  END
  IF OBJECT_ID(N'dbo.Transactions', N'U') IS NULL
  BEGIN
    CREATE TABLE dbo.Transactions (
      id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_ScaleTransactions PRIMARY KEY,
      userId INT NOT NULL,
      amount DECIMAL(18,4) NOT NULL,
      time DATETIME2 NOT NULL,
      deletedAt DATETIME2 NULL,
      updatedAt DATETIME2 NOT NULL
    );
    CREATE INDEX IX_ScaleTransactions_user_deleted_time
      ON dbo.Transactions(userId, deletedAt, time DESC);
  END
`);

const existing = await pool.request().query(`SELECT COUNT_BIG(*) AS n FROM dbo.Users`);
let have = Number(existing.recordset[0].n || 0);
console.log(JSON.stringify({ db: DB, existingUsers: have, target: TARGET_USERS }));

while (have < TARGET_USERS) {
  const start = have + 1;
  const end = Math.min(TARGET_USERS, have + BATCH);
  await pool.request().query(`
    ;WITH n AS (
      SELECT TOP (${end - start + 1}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) + ${start - 1} AS id
      FROM sys.all_objects a CROSS JOIN sys.all_objects b
    )
    INSERT INTO dbo.Users (id, username, mobile, firstName, lastName)
    SELECT id,
           CONCAT('user', id, '@scale.test'),
           CASE WHEN id <= 999999999 THEN RIGHT(CONCAT('9', RIGHT(CONCAT('000000000', id), 9)), 10) ELSE NULL END,
           N'Scale',
           CONCAT(N'User', id)
    FROM n
    WHERE id BETWEEN ${start} AND ${end};
  `);
  have = end;
  if (have % 50000 === 0 || have === TARGET_USERS) {
    console.log(JSON.stringify({ insertedUsers: have }));
  }
}

const sampleUser = 424242;
await pool.request().query(`
  IF NOT EXISTS (SELECT 1 FROM dbo.Accounts WHERE userId = ${sampleUser})
  BEGIN
    INSERT INTO dbo.Accounts (id, userId, name, currentBalance)
    VALUES (NEWID(), ${sampleUser}, N'Scale Cash', 1000);
    INSERT INTO dbo.Transactions (id, userId, amount, time, deletedAt, updatedAt)
    SELECT TOP 200 NEWID(), ${sampleUser}, -10, DATEADD(MINUTE, -ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), SYSDATETIME()), NULL, SYSDATETIME()
    FROM sys.all_objects;
  END
`);

const login = await timed('login-mobile', async () => {
  const mobile = `9${String(sampleUser).padStart(9, '0')}`.slice(-10);
  const result = await pool.request().input('mobile', sql.NVarChar, mobile).query(`
    SELECT TOP 1 id FROM dbo.Users WHERE mobile = @mobile
  `);
  return result.recordset[0]?.id || null;
});

const accounts = await timed('accounts-by-user', async () => {
  const result = await pool.request().query(`SELECT id, name, currentBalance FROM dbo.Accounts WHERE userId = ${sampleUser}`);
  return result.recordset.length;
});

const txns = await timed('transactions-delta', async () => {
  const result = await pool.request().query(`
    SELECT TOP 500 id, amount, time
    FROM dbo.Transactions
    WHERE userId = ${sampleUser} AND deletedAt IS NULL
    ORDER BY time DESC
  `);
  return result.recordset.length;
});

const admin = await timed('admin-page', async () => {
  const result = await pool.request().query(`
    SELECT id, username FROM dbo.Users
    ORDER BY id DESC
    OFFSET 0 ROWS FETCH NEXT 50 ROWS ONLY
  `);
  return result.recordset.length;
});

const count = await pool.request().query(`SELECT COUNT_BIG(*) AS n FROM dbo.Users`);
console.log(JSON.stringify({
  ok: true,
  users: Number(count.recordset[0].n),
  login,
  accounts,
  txns,
  admin,
}, null, 2));

await pool.close();
