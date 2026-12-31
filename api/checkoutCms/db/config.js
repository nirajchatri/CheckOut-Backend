function isSqlConfigured() {
  return Boolean(process.env.MSSQL_SERVER && process.env.MSSQL_USER && process.env.MSSQL_PASSWORD);
}
function getSqlConfig() {
  if (!isSqlConfigured()) {
    throw new Error("MSSQL_SERVER, MSSQL_USER, and MSSQL_PASSWORD must be set in .env");
  }
  return {
    server: process.env.MSSQL_SERVER,
    port: Number(process.env.MSSQL_PORT ?? 1433),
    database: process.env.MSSQL_DATABASE ?? "checkout",
    user: process.env.MSSQL_USER,
    password: process.env.MSSQL_PASSWORD,
    options: {
      encrypt: process.env.MSSQL_ENCRYPT === "true",
      trustServerCertificate: process.env.MSSQL_TRUST_SERVER_CERTIFICATE !== "false"
    },
    pool: {
      max: Number(process.env.MSSQL_POOL_MAX || 20) || 20,
      min: 0,
      idleTimeoutMillis: 3e4
    }
  };
}
export {
  getSqlConfig,
  isSqlConfigured
};
