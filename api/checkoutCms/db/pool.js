import sql from "mssql";
import { getSqlConfig } from "./config.js";
let poolPromise = null;
async function getPool() {
  if (!poolPromise) {
    const pool = new sql.ConnectionPool(getSqlConfig());
    poolPromise = pool.connect().catch((error) => {
      poolPromise = null;
      throw error;
    });
  }
  return poolPromise;
}
async function closePool() {
  if (!poolPromise) {
    return;
  }
  const pool = await poolPromise;
  await pool.close();
  poolPromise = null;
}
export {
  closePool,
  getPool,
  sql
};
