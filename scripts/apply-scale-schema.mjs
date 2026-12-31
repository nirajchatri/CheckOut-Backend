import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(backend, '..');
dotenv.config({ path: path.join(root, '.env') });
dotenv.config({ path: path.join(root, '.env.local'), override: true });
dotenv.config({ path: path.join(backend, '.env'), override: true });
dotenv.config({ path: path.join(backend, '.env.local'), override: true });

const { getPool, ensureAuthTables } = await import('../server/financeApp/db.ts');
const { ensureScaleSchema } = await import('../server/financeApp/scaleSchema.ts');

const pool = await getPool();
await ensureAuthTables(pool);
await ensureScaleSchema(pool);
const idx = await pool.request().query(`
  SELECT OBJECT_NAME(object_id) AS tableName, name, type_desc
  FROM sys.indexes
  WHERE object_id IN (
    OBJECT_ID(N'dbo.Users'),
    OBJECT_ID(N'dbo.Accounts'),
    OBJECT_ID(N'dbo.Transactions'),
    OBJECT_ID(N'dbo.LoanDetails'),
    OBJECT_ID(N'dbo.Balances')
  )
    AND index_id > 0
  ORDER BY tableName, name
`);
const seq = await pool.request().query(`
  SELECT CAST(current_value AS INT) AS currentValue
  FROM sys.sequences WHERE name = N'UsersIdSeq'
`);
console.log(JSON.stringify({ indexes: idx.recordset, sequence: seq.recordset[0] || null }, null, 2));
process.exit(0);
