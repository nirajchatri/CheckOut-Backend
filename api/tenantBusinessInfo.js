import sql from 'mssql';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import { ensureSqlServerAuthTables } from './controlDb/sqlserverAuth.js';
import { ensureTenantUserManagementTables } from './tenantUserManagement.js';
import { resolveTenantNameFromEmail } from './lib/tenantNameFromEmail.js';

const MAX_LOGO_CHARS = 2_500_000;

async function isTenantAdmin(pool, tenantId, userId) {
  const rs = await pool
    .request()
    .input('tenantId', sql.Int, Number(tenantId))
    .input('userId', sql.Int, Number(userId))
    .query(`
      SELECT TOP 1 is_tenant_admin
      FROM dbo.user_profile
      WHERE tenant_id = @tenantId AND id = @userId
    `);
  return Boolean(rs.recordset?.[0]?.is_tenant_admin);
}

export const ensureTenantBusinessInfoTable = async (pool) => {
  await ensureSqlServerAuthTables(pool);
  await pool.request().query(`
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
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenant_business_info', 'created_at') IS NULL
      ALTER TABLE dbo.tenant_business_info ADD created_at DATETIME2 NOT NULL DEFAULT SYSDATETIME();
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenant_business_info', 'created_by') IS NULL
      ALTER TABLE dbo.tenant_business_info ADD created_by INT NULL;
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenant_business_info', 'logo_data_url_dark') IS NULL
      ALTER TABLE dbo.tenant_business_info ADD logo_data_url_dark NVARCHAR(MAX) NULL;
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL AND COL_LENGTH('dbo.tenant_business_info', 'welcome_text') IS NULL
      ALTER TABLE dbo.tenant_business_info ADD welcome_text NVARCHAR(255) NULL;
  `);

  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_tenant_business_info_tenant'
      )
    BEGIN
      ALTER TABLE dbo.tenant_business_info
        ADD CONSTRAINT FK_tenant_business_info_tenant
          FOREIGN KEY (tenant_id) REFERENCES dbo.tenants(id) ON DELETE CASCADE;
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_tenant_business_info_created_by'
      )
    BEGIN
      ALTER TABLE dbo.tenant_business_info
        ADD CONSTRAINT FK_tenant_business_info_created_by
          FOREIGN KEY (created_by) REFERENCES dbo.user_profile(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
    END
  `);
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.tenant_business_info', N'U') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sys.foreign_keys WHERE name = N'FK_tenant_business_info_updated_by'
      )
    BEGIN
      ALTER TABLE dbo.tenant_business_info
        ADD CONSTRAINT FK_tenant_business_info_updated_by
          FOREIGN KEY (updated_by) REFERENCES dbo.user_profile(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
    END
  `);
};

function rowToPayload(row) {
  if (!row) {
    return {
      businessName: '',
      address: '',
      cinNumber: '',
      gstNumber: '',
      panNumber: '',
      spocName: '',
      spocDesignation: '',
      businessEmail: '',
      linkedin: '',
      facebook: '',
      whatsappNumber: '',
      businessDetail: '',
      website: '',
      logoDataUrlLight: '',
      logoDataUrlDark: '',
      welcomeText: '',
    };
  }
  return {
    businessName: String(row.business_name || '').trim(),
    address: String(row.address || '').trim(),
    cinNumber: String(row.cin_number || '').trim(),
    gstNumber: String(row.gst_number || '').trim(),
    panNumber: String(row.pan_number || '').trim(),
    spocName: String(row.spoc_name || '').trim(),
    spocDesignation: String(row.spoc_designation || '').trim(),
    businessEmail: String(row.business_email || '').trim(),
    linkedin: String(row.linkedin_url || '').trim(),
    facebook: String(row.facebook_url || '').trim(),
    whatsappNumber: String(row.whatsapp_number || '').trim(),
    businessDetail: String(row.business_detail || '').trim(),
    website: String(row.website_url || '').trim(),
    logoDataUrlLight: String(row.logo_data_url || '').trim(),
    logoDataUrlDark: String(row.logo_data_url_dark || '').trim(),
    welcomeText: String(row.welcome_text || '').trim(),
  };
}

function normalizeLogoField(raw, label) {
  const logoDataUrl = String(raw || '').trim();
  if (logoDataUrl && logoDataUrl.length > MAX_LOGO_CHARS) {
    throw new Error(`${label} is too large. Use an image under 1.5 MB.`);
  }
  if (logoDataUrl && !/^data:image\//i.test(logoDataUrl)) {
    throw new Error(`${label} must be a valid image upload.`);
  }
  return logoDataUrl;
}

function normalizeBody(body) {
  const logoDataUrlLight = normalizeLogoField(
    body?.logoDataUrlLight ?? body?.logo_data_url_light ?? body?.logoDataUrl ?? body?.logo_data_url ?? '',
    'Light mode logo'
  );
  const logoDataUrlDark = normalizeLogoField(
    body?.logoDataUrlDark ?? body?.logo_data_url_dark ?? '',
    'Dark mode logo'
  );
  return {
    businessName: String(body?.businessName ?? body?.business_name ?? '').trim(),
    address: String(body?.address ?? '').trim(),
    cinNumber: String(body?.cinNumber ?? body?.cin_number ?? '').trim(),
    gstNumber: String(body?.gstNumber ?? body?.gst_number ?? '').trim(),
    panNumber: String(body?.panNumber ?? body?.pan_number ?? '').trim(),
    spocName: String(body?.spocName ?? body?.spoc_name ?? '').trim(),
    spocDesignation: String(body?.spocDesignation ?? body?.spoc_designation ?? '').trim(),
    businessEmail: String(body?.businessEmail ?? body?.business_email ?? '').trim(),
    linkedin: String(body?.linkedin ?? body?.linkedin_url ?? '').trim(),
    facebook: String(body?.facebook ?? body?.facebook_url ?? '').trim(),
    whatsappNumber: String(body?.whatsappNumber ?? body?.whatsapp_number ?? '').trim(),
    businessDetail: String(body?.businessDetail ?? body?.business_detail ?? '').trim(),
    website: String(body?.website ?? body?.website_url ?? '').trim(),
    logoDataUrlLight,
    logoDataUrlDark,
    welcomeText: String(body?.welcomeText ?? body?.welcome_text ?? '').trim().slice(0, 255),
  };
}

async function loadBusinessInfoForTenant(pool, tenantId) {
  const rs = await pool
    .request()
    .input('tenantId', sql.Int, Number(tenantId))
    .query(`
      SELECT TOP 1
        business_name, address, cin_number, gst_number, pan_number,
        spoc_name, spoc_designation, business_email, linkedin_url, facebook_url,
        whatsapp_number, business_detail, website_url, logo_data_url, logo_data_url_dark, welcome_text
      FROM dbo.tenant_business_info
      WHERE tenant_id = @tenantId
    `);
  return rowToPayload(rs.recordset?.[0]);
}

async function resolveTenantIdByEmail(pool, emailRaw) {
  const email = String(emailRaw || '').trim().toLowerCase();
  if (!email) return null;

  const profileHit = await pool.request().input('email', sql.NVarChar, email).query(`
    SELECT TOP 1 tenant_id FROM dbo.user_profile WHERE email = @email
  `);
  const profileTenantId = Number(profileHit.recordset?.[0]?.tenant_id) || null;
  if (profileTenantId) return profileTenantId;

  const tenantName = resolveTenantNameFromEmail(email);
  const tenantHit = await pool.request().input('name', sql.NVarChar, tenantName).query(`
    SELECT TOP 1 id FROM dbo.tenants WHERE name = @name
  `);
  return Number(tenantHit.recordset?.[0]?.id) || null;
}

/** GET /api/tenant/business-info — readable by any signed-in tenant member; save requires admin. */
export const getTenantBusinessInfo = async (req, res) => {
  const ctx = req.context || {};
  if (!ctx.email || ctx.tenantId == null || ctx.userId == null) {
    return res.status(401).json({ ok: false, message: 'Sign in required.' });
  }
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureTenantBusinessInfoTable(pool);
    const info = await loadBusinessInfoForTenant(pool, ctx.tenantId);
    return res.json({ ok: true, info });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load business information.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** PUT /api/tenant/business-info */
export const saveTenantBusinessInfo = async (req, res) => {
  const ctx = req.context || {};
  if (!ctx.email || ctx.tenantId == null || ctx.userId == null) {
    return res.status(401).json({ ok: false, message: 'Sign in required.' });
  }
  let pool;
  try {
    const payload = normalizeBody(req.body || {});
    pool = await connectToControlSqlServer();
    await ensureTenantUserManagementTables(pool);
    await ensureTenantBusinessInfoTable(pool);
    const admin = await isTenantAdmin(pool, ctx.tenantId, ctx.userId);
    if (!admin) {
      return res.status(403).json({ ok: false, message: 'Tenant admin access required.' });
    }
    await pool
      .request()
      .input('tenantId', sql.Int, Number(ctx.tenantId))
      .input('businessName', sql.NVarChar, payload.businessName || null)
      .input('address', sql.NVarChar(sql.MAX), payload.address || null)
      .input('cinNumber', sql.NVarChar, payload.cinNumber || null)
      .input('gstNumber', sql.NVarChar, payload.gstNumber || null)
      .input('panNumber', sql.NVarChar, payload.panNumber || null)
      .input('spocName', sql.NVarChar, payload.spocName || null)
      .input('spocDesignation', sql.NVarChar, payload.spocDesignation || null)
      .input('businessEmail', sql.NVarChar, payload.businessEmail || null)
      .input('linkedin', sql.NVarChar(sql.MAX), payload.linkedin || null)
      .input('facebook', sql.NVarChar(sql.MAX), payload.facebook || null)
      .input('whatsappNumber', sql.NVarChar, payload.whatsappNumber || null)
      .input('businessDetail', sql.NVarChar(sql.MAX), payload.businessDetail || null)
      .input('website', sql.NVarChar(sql.MAX), payload.website || null)
      .input('logoDataUrlLight', sql.NVarChar(sql.MAX), payload.logoDataUrlLight || null)
      .input('logoDataUrlDark', sql.NVarChar(sql.MAX), payload.logoDataUrlDark || null)
      .input('welcomeText', sql.NVarChar, payload.welcomeText || null)
      .input('updatedBy', sql.Int, Number(ctx.userId))
      .query(`
        MERGE dbo.tenant_business_info AS target
        USING (SELECT @tenantId AS tenant_id) AS source
        ON target.tenant_id = source.tenant_id
        WHEN MATCHED THEN
          UPDATE SET
            business_name = @businessName,
            address = @address,
            cin_number = @cinNumber,
            gst_number = @gstNumber,
            pan_number = @panNumber,
            spoc_name = @spocName,
            spoc_designation = @spocDesignation,
            business_email = @businessEmail,
            linkedin_url = @linkedin,
            facebook_url = @facebook,
            whatsapp_number = @whatsappNumber,
            business_detail = @businessDetail,
            website_url = @website,
            logo_data_url = @logoDataUrlLight,
            logo_data_url_dark = @logoDataUrlDark,
            welcome_text = @welcomeText,
            updated_at = SYSDATETIME(),
            updated_by = @updatedBy
        WHEN NOT MATCHED THEN
          INSERT (
            tenant_id, business_name, address, cin_number, gst_number, pan_number,
            spoc_name, spoc_designation, business_email, linkedin_url, facebook_url,
            whatsapp_number, business_detail, website_url, logo_data_url, logo_data_url_dark, welcome_text,
            created_at, created_by, updated_at, updated_by
          )
          VALUES (
            @tenantId, @businessName, @address, @cinNumber, @gstNumber, @panNumber,
            @spocName, @spocDesignation, @businessEmail, @linkedin, @facebook,
            @whatsappNumber, @businessDetail, @website, @logoDataUrlLight, @logoDataUrlDark, @welcomeText,
            SYSDATETIME(), @updatedBy, SYSDATETIME(), @updatedBy
          );
      `);

    if (payload.businessName || payload.address) {
      await pool
        .request()
        .input('tid', sql.Int, Number(ctx.tenantId))
        .input('companyName', sql.NVarChar, payload.businessName || null)
        .input('tenantAddress', sql.NVarChar, payload.address || null)
        .query(`
          UPDATE dbo.tenants
          SET company_name = COALESCE(@companyName, company_name),
              address = COALESCE(@tenantAddress, address)
          WHERE id = @tid
        `);
    }

    const info = await loadBusinessInfoForTenant(pool, ctx.tenantId);
    return res.json({ ok: true, info });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save business information.';
    const status = /too large|valid image/i.test(message) ? 400 : 500;
    return res.status(status).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};

/** GET /api/public/workspace-branding?email= — logo + name for login screen */
export const getPublicWorkspaceBranding = async (req, res) => {
  const email = String(req.query?.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    return res.json({ ok: true, branding: { businessName: '', logoDataUrlLight: '', logoDataUrlDark: '' } });
  }
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureTenantBusinessInfoTable(pool);
    const tenantId = await resolveTenantIdByEmail(pool, email);
    if (!tenantId) {
      return res.json({ ok: true, branding: { businessName: '', logoDataUrlLight: '', logoDataUrlDark: '' } });
    }
    const info = await loadBusinessInfoForTenant(pool, tenantId);
    return res.json({
      ok: true,
      branding: {
        businessName: info.businessName,
        logoDataUrlLight: info.logoDataUrlLight,
        logoDataUrlDark: info.logoDataUrlDark,
        welcomeText: info.welcomeText,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load workspace branding.';
    return res.status(500).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
};
