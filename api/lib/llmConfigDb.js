import sql from 'mssql';

export async function fetchLlmProviderConfig(pool, tenantId, provider) {
  if (tenantId == null || !provider) return null;
  const result = await pool
    .request()
    .input('tenantId', sql.Int, Number(tenantId))
    .input('provider', sql.NVarChar, String(provider).trim().toLowerCase())
    .query(`
      SELECT TOP 1 model_name, api_key, base_url
      FROM dbo.LLM_Config
      WHERE tenant_id = @tenantId AND provider = @provider
    `);
  return result.recordset?.[0] || null;
}

export async function fetchPreferredLlmConfig(pool, tenantId) {
  if (tenantId == null) return null;
  const result = await pool
    .request()
    .input('tenantId', sql.Int, Number(tenantId))
    .query(`
      SELECT TOP 1 provider, model_name, api_key, base_url
      FROM dbo.LLM_Config
      WHERE tenant_id = @tenantId
        AND api_key IS NOT NULL AND LTRIM(RTRIM(api_key)) <> ''
      ORDER BY CASE provider WHEN 'google' THEN 0 WHEN 'openai' THEN 1 WHEN 'anthropic' THEN 2 ELSE 3 END, provider ASC
    `);
  return result.recordset?.[0] || null;
}
