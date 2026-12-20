-- Migrate dbo.LLM_Config from global (provider PK) to per-tenant (tenant_id + provider PK).
-- Run against the AI_CHECKOUT control database if API auto-migration did not apply.

IF OBJECT_ID(N'dbo.LLM_Config', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.LLM_Config (
    tenant_id INT NOT NULL,
    provider NVARCHAR(40) NOT NULL,
    model_name NVARCHAR(255) NOT NULL DEFAULT '',
    api_key NVARCHAR(MAX) NULL,
    base_url NVARCHAR(MAX) NULL,
    updated_at DATETIME2 NULL,
    CONSTRAINT PK_LLM_Config PRIMARY KEY (tenant_id, provider)
  );
END
ELSE IF COL_LENGTH('dbo.LLM_Config', 'tenant_id') IS NULL
BEGIN
  ALTER TABLE dbo.LLM_Config ADD tenant_id INT NULL;

  DECLARE @defaultTenant INT = (SELECT TOP 1 id FROM dbo.tenants ORDER BY id);
  IF @defaultTenant IS NULL SET @defaultTenant = 1;

  UPDATE dbo.LLM_Config SET tenant_id = @defaultTenant WHERE tenant_id IS NULL;

  DECLARE @pkName sysname;
  SELECT @pkName = kc.name
  FROM sys.key_constraints kc
  WHERE kc.parent_object_id = OBJECT_ID(N'dbo.LLM_Config') AND kc.type = 'PK';

  IF @pkName IS NOT NULL
  BEGIN
    DECLARE @dropPk NVARCHAR(400) = N'ALTER TABLE dbo.LLM_Config DROP CONSTRAINT ' + QUOTENAME(@pkName);
    EXEC sp_executesql @dropPk;
  END

  ALTER TABLE dbo.LLM_Config ALTER COLUMN tenant_id INT NOT NULL;

  IF NOT EXISTS (
    SELECT 1 FROM sys.key_constraints
    WHERE name = N'PK_LLM_Config' AND parent_object_id = OBJECT_ID(N'dbo.LLM_Config')
  )
    ALTER TABLE dbo.LLM_Config ADD CONSTRAINT PK_LLM_Config PRIMARY KEY (tenant_id, provider);
END
