-- CheckOut.pe control DB (AI_CHECKOUT): tenant business profile (one row per tenant)
-- Requires dbo.tenants and dbo.user_profile to exist first.

IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.tenant_business_info (
    tenant_id INT NOT NULL,
    business_name NVARCHAR(255) NULL,
    address NVARCHAR(MAX) NULL,
    cin_number NVARCHAR(64) NULL,
    gst_number NVARCHAR(32) NULL,
    pan_number NVARCHAR(16) NULL,
    spoc_name NVARCHAR(255) NULL,
    spoc_designation NVARCHAR(255) NULL,
    business_email NVARCHAR(255) NULL,
    linkedin_url NVARCHAR(MAX) NULL,
    facebook_url NVARCHAR(MAX) NULL,
    whatsapp_number NVARCHAR(32) NULL,
    business_detail NVARCHAR(MAX) NULL,
    website_url NVARCHAR(MAX) NULL,
    logo_data_url NVARCHAR(MAX) NULL,
    logo_data_url_dark NVARCHAR(MAX) NULL,
    welcome_text NVARCHAR(255) NULL,
    created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
    created_by INT NULL,
    updated_at DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
    updated_by INT NULL,
    CONSTRAINT PK_tenant_business_info PRIMARY KEY (tenant_id),
    CONSTRAINT FK_tenant_business_info_tenant
      FOREIGN KEY (tenant_id) REFERENCES dbo.tenants(id) ON DELETE CASCADE,
    CONSTRAINT FK_tenant_business_info_created_by
      FOREIGN KEY (created_by) REFERENCES dbo.user_profile(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
    CONSTRAINT FK_tenant_business_info_updated_by
      FOREIGN KEY (updated_by) REFERENCES dbo.user_profile(id) ON DELETE NO ACTION ON UPDATE NO ACTION
  );
END
GO

IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenant_business_info', 'logo_data_url_dark') IS NULL
  ALTER TABLE dbo.tenant_business_info ADD logo_data_url_dark NVARCHAR(MAX) NULL;
GO

IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenant_business_info', 'welcome_text') IS NULL
  ALTER TABLE dbo.tenant_business_info ADD welcome_text NVARCHAR(255) NULL;
GO

-- Upgrade path if table existed without audit / FK columns
IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenant_business_info', 'created_at') IS NULL
  ALTER TABLE dbo.tenant_business_info ADD created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME();
GO

IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenant_business_info', 'created_by') IS NULL
  ALTER TABLE dbo.tenant_business_info ADD created_by INT NULL;
GO

IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_tenant_business_info_tenant')
BEGIN
  ALTER TABLE dbo.tenant_business_info
    ADD CONSTRAINT FK_tenant_business_info_tenant
      FOREIGN KEY (tenant_id) REFERENCES dbo.tenants(id) ON DELETE CASCADE;
END
GO

IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_tenant_business_info_created_by')
BEGIN
  ALTER TABLE dbo.tenant_business_info
    ADD CONSTRAINT FK_tenant_business_info_created_by
      FOREIGN KEY (created_by) REFERENCES dbo.user_profile(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
END
GO

IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_tenant_business_info_updated_by')
BEGIN
  ALTER TABLE dbo.tenant_business_info
    ADD CONSTRAINT FK_tenant_business_info_updated_by
      FOREIGN KEY (updated_by) REFERENCES dbo.user_profile(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
END
GO
