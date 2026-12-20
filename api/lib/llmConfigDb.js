import sql from 'mssql';

export async function fetchLlmProviderConfig(pool, tenantId, provider) {
  if (tenantId == null || !provider) return null;
  const result = await pool
    .request()
    .input('tenantId', sql.Int, Number(tenantId))
    .input('provider', sql.NVarChar, String(provider).trim().toLowerCase())
    .query(`
      SELECT TOP 1 model_name, api_key, base_url, is_enabled, enabled_models
      FROM dbo.LLM_Config
      WHERE tenant_id = @tenantId AND provider = @provider
    `);
  const row = result.recordset?.[0] || null;
  if (!row) return null;
  if (row.is_enabled === false || row.is_enabled === 0) return null;
  return row;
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
        AND (is_enabled IS NULL OR is_enabled = 1)
      ORDER BY CASE provider
        WHEN 'google' THEN 0
        WHEN 'openai' THEN 1
        WHEN 'anthropic' THEN 2
        WHEN 'xai' THEN 3
        ELSE 4
      END, provider ASC
    `);
  return result.recordset?.[0] || null;
}
