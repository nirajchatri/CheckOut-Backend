import { Router } from 'express';
import {
  testMySqlConnection,
} from './connections/mysql.js';
import {
  getOrCreateUserAndTenantByEmail,
  getUserProfile,
  loginUser,
  loginWithGithub,
  loginWithGoogle,
  changePassword,
  requestPasswordResetOtp,
  requestSignupVerificationOtp,
  resetPasswordWithOtp,
  saveUserProfile,
  signupUser,
} from './controlDb/sqlserverAuth.js';
import { isTenantLoginBlockedError } from './lib/tenantLoginAccess.js';
import {
  deleteAppRecord,
  deleteBlueprintApiRecord,
  deleteDashboardRecord,
  deleteAgentStudioRecord,
  deleteExternalApiRecord,
  deleteApiProjectRecord,
  deleteApiGroupRecord,
  deleteAutomationProjectRecord,
  deleteMcpServerRecord,
  getPublicDesignStudioPreview,
  getWorkspaceGuardrailsCatalog,
  saveWorkspaceGuardrailsCatalog,
  getPublicAppRecord,
  getPublicAppTableData,
  listSavedApps,
  listSavedBlueprintApis,
  listSavedDashboards,
  listSavedAgents,
  listSavedExternalApis,
  listSavedApiProjects,
  listSavedApiGroups,
  listSavedAutomationProjects,
  listSavedMcpServers,
  saveAppRecord,
  saveBlueprintApiRecord,
  saveDashboardRecord,
  saveAgentStudioRecord,
  publishDesignStudioPreview,
  saveExternalApiRecord,
  saveApiProjectRecord,
  saveApiGroupRecord,
  saveAutomationProjectRecord,
  saveMcpServerRecord,
  listHelpdeskTickets,
  saveHelpdeskTicketRecord,
  syncHelpdeskTickets,
} from './controlDb/sqlserverAppData.js';
import {
  getPublicBuilderForm,
  getPublicBuilderFormFkLookup,
  getPublicBuilderFormTableData,
  getPublicBuilderFormTableForeignKeys,
  publishBuilderPublicForm,
  submitPublicBuilderForm,
} from './builderPublicForms.js';
import {
  deleteWebsiteCmsItem,
  deleteWebsitePage,
  getPublicMarquee,
  getPublicWebsitePage,
  listPublicWebsiteCmsItems,
  listWebsiteCmsAdmin,
  saveMarqueeSettings,
  saveWebsiteCmsItem,
  saveWebsitePage,
  saveWebsiteSection,
  saveWebsiteSettings,
} from './websiteCms.js';
import {
  getCmsAuthStatus,
  loginCmsAdmin,
  requestCmsAuthOtp,
  setCmsPasswordWithOtp,
} from './websiteCmsAuth.js';
import { submitWebsiteContact } from './websiteContact.js';
import { checkoutCmsRouter } from './checkoutCms/router.js';
import {
  getPublicBuilderApp,
  getPublicBuilderAppFkLookup,
  getPublicBuilderAppTableData,
  getPublicBuilderAppTableForeignKeys,
  postPublicBuilderAppMutate,
  postPublicBuilderAppGridSearch,
  publishBuilderPublicApp,
  updateBuilderPublicApp,
  submitPublicBuilderAppScreen,
} from './builderPublicApps.js';
import {
  deleteConnectionProfile,
  getConnectionProfile,
  getConnectionCredentials,
  getMySqlTableData,
  getLlmConfigs,
  listConnectionProfiles,
  listAllWorkspaceConnectionProfiles,
  listMySqlConnectionTables,
  saveConnectionProfile,
  saveLlmConfig,
  updateConnectionProfile,
  issuePublicApiBearerToken,
  getStoredPublicApiBearerToken,
} from './controlDb/sqlserverConnections.js';
import { testDataSourceConnection } from './connections/testDispatch.js';
import {
  getConnectionTableData,
  getConnectionFkLookup,
  getConnectionTableForeignKeys,
  listConnectionTables,
  mutateConnectionTableData,
  saveMasterDetailBundle,
} from './connections/schemaRoutes.js';
import { createConnectionTableFromSpreadsheet } from './connections/createTableFromSpreadsheet.js';
import { deleteConnectionTable } from './connections/deleteConnectionTable.js';
import { chatWithLlm, testLlmConfig } from './llm/chat.js';
import { postPublicDesignStudioPreviewChat } from './publishDashboardInsightChat.js';
import { getPublicAgentWorkflow, publishAgentWorkflow } from './agentPublicWorkflows.js';
import {
  applyPublicApiJwtBearer,
  enforcePublicApiJwtConnectionScope,
  restrictPublicApiJwtRoutes,
} from './middleware/publicApiJwtAuth.js';
import {
  getBlueprintSlugSingleRecord,
  getBlueprintSlugTableData,
  listPublishedBlueprintRoutes,
  postBlueprintSlugMutate,
  syncApiBuilderSlugRoutes,
} from './apiBuilderSlugRoutes.js';
import {
  deleteMarketplaceListing,
  approveMarketplaceListing,
  getMarketplaceListing,
  getMarketplaceListingByResource,
  installMarketplaceListing,
  listMarketplaceListings,
  saveMarketplaceListing,
} from './marketplaceListings.js';
import {
  getUnreadNotificationCount,
  listAllNotifications,
  listRecentNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from './notifications.js';
import { getAgentStudioWorkflowRuns, postAgentStudioWorkflowRun } from './agentStudioWorkflow.js';
import { getGoogleMcpOAuthStatus, postAgentStudioMcpTest } from './agentStudioMcpTest.js';
import { postAgentStudioMcpInspectToken } from './agentStudioMcpInspectToken.js';
import { postAgentStudioAgentRun } from './agentStudioAgentRun.js';
import { closeControlSqlServer, connectToControlSqlServer } from './controlDb/sqlserver.js';
import {
  createTenantUser,
  deleteTenantUser,
  getTenantMe,
  getTenantMyAccess,
  getTenantUser,
  getTenantUserGrants,
  listTenantProjects,
  listTenantUsers,
  listPlatformCustomers,
  listPlatformCustomerUsers,
  updatePlatformCustomerStatus,
  deletePlatformCustomer,
  saveTenantUserGrants,
  updateTenantUser,
  updateTenantUserStatus,
} from './tenantUserManagement.js';
import {
  deleteCheckoutAppUser,
  getCheckoutAppUser,
  listCheckoutAppUsers,
} from './appUsersAdmin.js';
import {
  createCheckoutAppMenu,
  createCheckoutAppSubmenu,
  deleteCheckoutAppMenu,
  deleteCheckoutAppSubmenu,
  listCheckoutAppMenus,
  listCheckoutAppMenusPublic,
  reorderCheckoutAppMenus,
  reorderCheckoutAppSubmenus,
  updateCheckoutAppMenu,
  updateCheckoutAppSubmenu,
} from './appMenusAdmin.js';
import {
  createCheckoutAppPage,
  deleteCheckoutAppPage,
  getCheckoutAppPageBySlug,
  listCheckoutAppPages,
  updateCheckoutAppPage,
} from './appPagesAdmin.js';
import {
  createCreditCard,
  deleteCreditCard,
  listCreditCards,
  toggleCreditCard,
  updateCreditCard,
} from './appCreditCardsAdmin.js';
import {
  createLoan,
  deleteLoan,
  listLoans,
  toggleLoan,
  updateLoan,
} from './appLoansAdmin.js';
import {
  createCheckoutAppBank,
  deleteCheckoutAppBank,
  listCheckoutAppBanks,
  listCheckoutAppBanksPublic,
  toggleCheckoutAppBank,
  updateCheckoutAppBank,
} from './appBanksAdmin.js';
import {
  createCheckoutAppMaster,
  createCheckoutAppMasterOption,
  deleteCheckoutAppMaster,
  deleteCheckoutAppMasterOption,
  listCheckoutAppMasters,
  listCheckoutAppMastersPublic,
  updateCheckoutAppMaster,
  updateCheckoutAppMasterOption,
} from './appMastersAdmin.js';
import {
  createCheckoutAppAccount,
  deleteCheckoutAppAccount,
  listCheckoutAppAccounts,
} from './appAccountsAdmin.js';
import { listPlatformPricing, savePlatformPricing } from './platformPricing.js';
import { getStudioLandingHelp, saveStudioLandingHelp } from './studioLandingHelp.js';
import { getHelpCenter, saveHelpCenter } from './helpCenter.js';
import { getPlatformExchangeRates } from './platformExchangeRates.js';
import {
  submitPlatformEnterpriseLead,
  submitPlatformUpgradeRequest,
} from './platformPricingRequests.js';
import { checkTenantCanCreate, getTenantPlanUsage } from './tenantPlanUsage.js';
import {
  getPublicWorkspaceBranding,
  getTenantBusinessInfo,
  saveTenantBusinessInfo,
} from './tenantBusinessInfo.js';

export const apiRouter = Router();

apiRouter.use(async (req, _res, next) => {
  const emailHeader = req.headers['x-user-email'] || req.headers['x-user-email'.toLowerCase()];
  const nameHeader = req.headers['x-user-name'] || req.headers['x-user-name'.toLowerCase()];
  const email = String(emailHeader || '').trim().toLowerCase();
  const fullName = String(nameHeader || '').trim();

  if (!email) {
    req.context = { userId: null, tenantId: null, email: null, fullName: null };
    return next();
  }
  const effectiveEmail = email;
  const effectiveName = fullName || email;

  try {
    const { userId, tenantId } = await getOrCreateUserAndTenantByEmail(effectiveEmail, effectiveName);
    req.context = { userId, tenantId, email: effectiveEmail, fullName: effectiveName };
  } catch (err) {
    if (isTenantLoginBlockedError(err)) {
      const path = String(req.path || '');
      const isPublicAuthPath =
        path === '/health' ||
        path === '/health/ready' ||
        path.startsWith('/auth/');
      if (!isPublicAuthPath) {
        return res.status(403).json({ ok: false, message: err.message });
      }
      req.context = { userId: null, tenantId: null, email: effectiveEmail, fullName: effectiveName };
      return next();
    }
    // Best-effort: log and continue without context rather than failing all requests.
    console.error('Failed to resolve user/tenant context:', err);
    req.context = { userId: null, tenantId: null, email: effectiveEmail, fullName: effectiveName };
  }

  return next();
});

apiRouter.use(applyPublicApiJwtBearer);
apiRouter.use(restrictPublicApiJwtRoutes);

apiRouter.get('/health', (_req, res) => {
  res.json({ ok: true });
});

/** CheckOut.pe website CMS (content, auth cookies, upload/media) — before slug catch-alls. */
apiRouter.use(checkoutCmsRouter);

apiRouter.get('/health/ready', async (_req, res) => {
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await pool.request().query('SELECT 1 AS ok');
    return res.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'control database unavailable';
    return res.status(503).json({ ok: false, message });
  } finally {
    await closeControlSqlServer(pool);
  }
});

apiRouter.post('/agent-studio/workflow/run', postAgentStudioWorkflowRun);
apiRouter.get('/agent-studio/workflow/runs', getAgentStudioWorkflowRuns);
apiRouter.post('/agent-studio/publish', publishAgentWorkflow);
apiRouter.post('/agent-studio/mcp/test', postAgentStudioMcpTest);
apiRouter.get('/agent-studio/mcp/google-oauth-status', getGoogleMcpOAuthStatus);
apiRouter.post('/agent-studio/mcp/inspect-token', postAgentStudioMcpInspectToken);
apiRouter.post('/agent-studio/agent/run', postAgentStudioAgentRun);

apiRouter.get('/profile', getUserProfile);
apiRouter.put('/profile', saveUserProfile);
apiRouter.post('/auth/signup/request-otp', requestSignupVerificationOtp);
apiRouter.post('/auth/signup', signupUser);
apiRouter.post('/auth/login', loginUser);
apiRouter.post('/auth/google', loginWithGoogle);
apiRouter.post('/auth/github', loginWithGithub);
apiRouter.post('/auth/forgot-password/request-otp', requestPasswordResetOtp);
apiRouter.post('/auth/forgot-password/reset', resetPasswordWithOtp);
apiRouter.post('/auth/change-password', changePassword);
apiRouter.post('/llm/chat', chatWithLlm);
apiRouter.get('/llm-config', getLlmConfigs);
apiRouter.put('/llm-config', saveLlmConfig);
apiRouter.post('/llm-config/test', testLlmConfig);
apiRouter.get('/apps', listSavedApps);
apiRouter.post('/design-studio/preview', publishDesignStudioPreview);
apiRouter.post('/builder-forms/publish', publishBuilderPublicForm);
apiRouter.post('/builder-apps/publish', publishBuilderPublicApp);
apiRouter.put('/builder-apps/:slug', updateBuilderPublicApp);
apiRouter.get('/public/design-studio/:slug', getPublicDesignStudioPreview);
apiRouter.post('/public/design-studio/:slug/chat', postPublicDesignStudioPreviewChat);
apiRouter.get('/public/agents/:slug', getPublicAgentWorkflow);
apiRouter.get('/public/builder-apps/:slug', getPublicBuilderApp);
/** Marketing site CMS (SQL Server) — public read */
apiRouter.get('/website/page', getPublicWebsitePage);
apiRouter.get('/website/page/:slug', getPublicWebsitePage);
apiRouter.get('/website/marquee', getPublicMarquee);
apiRouter.post('/website/contact', submitWebsiteContact);
apiRouter.get('/public/builder-apps/:slug/table-foreign-keys', getPublicBuilderAppTableForeignKeys);
apiRouter.get('/public/builder-apps/:slug/fk-lookup', getPublicBuilderAppFkLookup);
apiRouter.get('/public/builder-apps/:slug/table-data', getPublicBuilderAppTableData);
apiRouter.post('/public/builder-apps/:slug/mutate', postPublicBuilderAppMutate);
apiRouter.post('/public/builder-apps/:slug/grid-search', postPublicBuilderAppGridSearch);
apiRouter.post('/public/builder-apps/:slug/submit', submitPublicBuilderAppScreen);
apiRouter.get('/public/forms/:slug', getPublicBuilderForm);
apiRouter.get('/public/forms/:slug/table-data', getPublicBuilderFormTableData);
apiRouter.get('/public/forms/:slug/table-foreign-keys', getPublicBuilderFormTableForeignKeys);
apiRouter.get('/public/forms/:slug/fk-lookup', getPublicBuilderFormFkLookup);
apiRouter.post('/public/forms/:slug/submit', submitPublicBuilderForm);
apiRouter.get('/public/apps/:id', getPublicAppRecord);
apiRouter.get('/public/apps/:id/table-data', getPublicAppTableData);
apiRouter.post('/apps', saveAppRecord);
apiRouter.delete('/apps/:id', deleteAppRecord);
apiRouter.get('/dashboards', listSavedDashboards);
apiRouter.post('/dashboards', saveDashboardRecord);
apiRouter.delete('/dashboards/:id', deleteDashboardRecord);
apiRouter.get('/agents', listSavedAgents);
apiRouter.post('/agents', saveAgentStudioRecord);
apiRouter.delete('/agents/:id', deleteAgentStudioRecord);

/** Workspace user data in control DB (`AI_CHECKOUT`) — scoped by signed-in user (`x-user-email`). */
apiRouter.get('/workspace/guardrails-catalog', getWorkspaceGuardrailsCatalog);
apiRouter.put('/workspace/guardrails-catalog', saveWorkspaceGuardrailsCatalog);

apiRouter.get('/workspace/blueprint-apis', listSavedBlueprintApis);
apiRouter.post('/workspace/blueprint-apis', saveBlueprintApiRecord);
apiRouter.delete('/workspace/blueprint-apis/:id', deleteBlueprintApiRecord);
apiRouter.get('/workspace/external-apis', listSavedExternalApis);
apiRouter.post('/workspace/external-apis', saveExternalApiRecord);
apiRouter.delete('/workspace/external-apis/:id', deleteExternalApiRecord);

apiRouter.get('/workspace/api-projects', listSavedApiProjects);
apiRouter.post('/workspace/api-projects', saveApiProjectRecord);
apiRouter.delete('/workspace/api-projects/:id', deleteApiProjectRecord);

apiRouter.get('/workspace/api-groups', listSavedApiGroups);
apiRouter.post('/workspace/api-groups', saveApiGroupRecord);
apiRouter.delete('/workspace/api-groups/:id', deleteApiGroupRecord);

apiRouter.get('/workspace/automation-projects', listSavedAutomationProjects);
apiRouter.post('/workspace/automation-projects', saveAutomationProjectRecord);
apiRouter.delete('/workspace/automation-projects/:id', deleteAutomationProjectRecord);
apiRouter.get('/workspace/mcp-servers', listSavedMcpServers);
apiRouter.post('/workspace/mcp-servers', saveMcpServerRecord);
apiRouter.delete('/workspace/mcp-servers/:id', deleteMcpServerRecord);
apiRouter.get('/workspace/helpdesk-tickets', listHelpdeskTickets);
apiRouter.post('/workspace/helpdesk-tickets', saveHelpdeskTicketRecord);
apiRouter.put('/workspace/helpdesk-tickets', syncHelpdeskTickets);

/** Tenant user management — admins assign project view/edit access. */
apiRouter.get('/public/workspace-branding', getPublicWorkspaceBranding);
apiRouter.get('/tenant/me', getTenantMe);
apiRouter.get('/tenant/business-info', getTenantBusinessInfo);
apiRouter.put('/tenant/business-info', saveTenantBusinessInfo);
apiRouter.get('/tenant/plan-usage/can-create', checkTenantCanCreate);
apiRouter.get('/tenant/plan-usage', getTenantPlanUsage);
apiRouter.get('/tenant/my-access', getTenantMyAccess);
apiRouter.get('/tenant/users', listTenantUsers);
apiRouter.post('/tenant/users', createTenantUser);
apiRouter.get('/tenant/projects', listTenantProjects);
apiRouter.get('/tenant/users/:userId/grants', getTenantUserGrants);
apiRouter.put('/tenant/users/:userId/grants', saveTenantUserGrants);
apiRouter.get('/tenant/users/:userId', getTenantUser);
apiRouter.put('/tenant/users/:userId', updateTenantUser);
apiRouter.patch('/tenant/users/:userId/status', updateTenantUserStatus);
apiRouter.delete('/tenant/users/:userId', deleteTenantUser);

/** CheckOut Frontend customer users (checkout.dbo.Users) — Admin Users Detail page */
apiRouter.get('/checkout-app/users', listCheckoutAppUsers);
apiRouter.get('/checkout-app/users/:userId', getCheckoutAppUser);
apiRouter.delete('/checkout-app/users/:userId', deleteCheckoutAppUser);

/** CheckOut Frontend app menus (checkout.dbo.app_menu / app_submenu) */
apiRouter.get('/checkout-app/menus/public', listCheckoutAppMenusPublic);
apiRouter.get('/checkout-app/menus', listCheckoutAppMenus);
apiRouter.post('/checkout-app/menus', createCheckoutAppMenu);
apiRouter.put('/checkout-app/menus/reorder', reorderCheckoutAppMenus);
apiRouter.put('/checkout-app/menus/:menuId', updateCheckoutAppMenu);
apiRouter.delete('/checkout-app/menus/:menuId', deleteCheckoutAppMenu);
apiRouter.post('/checkout-app/menus/:menuId/submenus', createCheckoutAppSubmenu);
apiRouter.put('/checkout-app/menus/:menuId/submenus/reorder', reorderCheckoutAppSubmenus);
apiRouter.put('/checkout-app/menus/:menuId/submenus/:submenuId', updateCheckoutAppSubmenu);
apiRouter.delete('/checkout-app/menus/:menuId/submenus/:submenuId', deleteCheckoutAppSubmenu);

/** CheckOut Admin app pages (checkout.dbo.app_page) — link from menus */
apiRouter.get('/checkout-app/pages', listCheckoutAppPages);
apiRouter.get('/checkout-app/pages/by-slug/:slug', getCheckoutAppPageBySlug);
apiRouter.post('/checkout-app/pages', createCheckoutAppPage);
apiRouter.put('/checkout-app/pages/:pageId', updateCheckoutAppPage);
apiRouter.delete('/checkout-app/pages/:pageId', deleteCheckoutAppPage);

/** Credit card catalog (checkout.dbo.app_credit_card) */
apiRouter.get('/checkout-app/credit-cards', listCreditCards);
apiRouter.post('/checkout-app/credit-cards', createCreditCard);
apiRouter.put('/checkout-app/credit-cards/:cardId', updateCreditCard);
apiRouter.patch('/checkout-app/credit-cards/:cardId/toggle', toggleCreditCard);
apiRouter.delete('/checkout-app/credit-cards/:cardId', deleteCreditCard);

/** Loan catalog (checkout.dbo.app_loan) */
apiRouter.get('/checkout-app/loans', listLoans);
apiRouter.post('/checkout-app/loans', createLoan);
apiRouter.put('/checkout-app/loans/:loanId', updateLoan);
apiRouter.patch('/checkout-app/loans/:loanId/toggle', toggleLoan);
apiRouter.delete('/checkout-app/loans/:loanId', deleteLoan);

/** Banks master (checkout.dbo.app_bank) */
apiRouter.get('/checkout-app/banks/public', listCheckoutAppBanksPublic);
apiRouter.get('/checkout-app/banks', listCheckoutAppBanks);
apiRouter.post('/checkout-app/banks', createCheckoutAppBank);
apiRouter.put('/checkout-app/banks/:bankId', updateCheckoutAppBank);
apiRouter.patch('/checkout-app/banks/:bankId/toggle', toggleCheckoutAppBank);
apiRouter.delete('/checkout-app/banks/:bankId', deleteCheckoutAppBank);

/** Platform masters / dropdowns */
apiRouter.get('/checkout-app/masters/public', listCheckoutAppMastersPublic);
apiRouter.get('/checkout-app/masters', listCheckoutAppMasters);
apiRouter.post('/checkout-app/masters', createCheckoutAppMaster);
apiRouter.put('/checkout-app/masters/:masterId', updateCheckoutAppMaster);
apiRouter.delete('/checkout-app/masters/:masterId', deleteCheckoutAppMaster);
apiRouter.post('/checkout-app/masters/:masterId/options', createCheckoutAppMasterOption);
apiRouter.put('/checkout-app/masters/:masterId/options/:optionId', updateCheckoutAppMasterOption);
apiRouter.delete('/checkout-app/masters/:masterId/options/:optionId', deleteCheckoutAppMasterOption);

/** User accounts (checkout.dbo.Accounts) */
apiRouter.get('/checkout-app/accounts', listCheckoutAppAccounts);
apiRouter.post('/checkout-app/accounts', createCheckoutAppAccount);
apiRouter.delete('/checkout-app/accounts/:accountId', deleteCheckoutAppAccount);

apiRouter.get('/platform/customers', listPlatformCustomers);
apiRouter.get('/platform/customers/:tenantId/users', listPlatformCustomerUsers);
apiRouter.patch('/platform/customers/:tenantId/status', updatePlatformCustomerStatus);
apiRouter.delete('/platform/customers/:tenantId', deletePlatformCustomer);
apiRouter.get('/platform/pricing', listPlatformPricing);
apiRouter.put('/platform/pricing', savePlatformPricing);
apiRouter.get('/platform/studio-help', getStudioLandingHelp);
apiRouter.put('/platform/studio-help', saveStudioLandingHelp);
apiRouter.get('/platform/help-center', getHelpCenter);
apiRouter.put('/platform/help-center', saveHelpCenter);
apiRouter.get('/platform/exchange-rates', getPlatformExchangeRates);
apiRouter.post('/platform/pricing/upgrade-request', submitPlatformUpgradeRequest);
apiRouter.post('/platform/pricing/enterprise-lead', submitPlatformEnterpriseLead);

apiRouter.get('/website/cms', listWebsiteCmsAdmin);
apiRouter.post('/website/cms/pages', saveWebsitePage);
apiRouter.put('/website/cms/pages/:id', saveWebsitePage);
apiRouter.delete('/website/cms/pages/:id', deleteWebsitePage);
apiRouter.post('/website/cms/items', saveWebsiteCmsItem);
apiRouter.put('/website/cms/items/:id', saveWebsiteCmsItem);
apiRouter.delete('/website/cms/items/:id', deleteWebsiteCmsItem);
apiRouter.get('/website/cms/items', listPublicWebsiteCmsItems);
apiRouter.get('/website/items', listPublicWebsiteCmsItems);
apiRouter.post('/website/cms/sections', saveWebsiteSection);
apiRouter.put('/website/cms/settings', saveWebsiteSettings);
apiRouter.put('/website/cms/marquee', saveMarqueeSettings);
apiRouter.post('/website/cms/auth/status', getCmsAuthStatus);
apiRouter.post('/website/cms/auth/request-otp', requestCmsAuthOtp);
apiRouter.post('/website/cms/auth/set-password', setCmsPasswordWithOtp);
apiRouter.post('/website/cms/auth/login', loginCmsAdmin);

apiRouter.get('/connections/list', listConnectionProfiles);
apiRouter.get('/connections/list-all', listAllWorkspaceConnectionProfiles);
apiRouter.get('/connections/mysql/list', (req, res) => {
  req.query.connector = 'mysql';
  return listConnectionProfiles(req, res);
});

apiRouter.post('/connections/test', testDataSourceConnection);
apiRouter.post('/connections/mysql/test', testMySqlConnection);

/** All connector profiles are written to the configured control DB. */
apiRouter.post('/connections/save', saveConnectionProfile);
apiRouter.post('/connections/mysql/save', saveConnectionProfile);

apiRouter.put('/connections/:id', updateConnectionProfile);
apiRouter.delete('/connections/:id', deleteConnectionProfile);
apiRouter.get('/connections/:id', getConnectionProfile);
apiRouter.get('/connections/:id/credentials', getConnectionCredentials);
apiRouter.put('/connections/mysql/:id', updateConnectionProfile);
apiRouter.delete('/connections/mysql/:id', deleteConnectionProfile);

apiRouter.get('/connections/mysql/:id/table-data', enforcePublicApiJwtConnectionScope, getMySqlTableData);
apiRouter.get('/connections/mysql/:id/tables', enforcePublicApiJwtConnectionScope, listMySqlConnectionTables);

apiRouter.get('/connections/:id/tables', enforcePublicApiJwtConnectionScope, listConnectionTables);
apiRouter.get('/connections/:id/table-data', enforcePublicApiJwtConnectionScope, getConnectionTableData);
apiRouter.get('/connections/:id/table-foreign-keys', enforcePublicApiJwtConnectionScope, getConnectionTableForeignKeys);
apiRouter.get('/connections/:id/fk-lookup', enforcePublicApiJwtConnectionScope, getConnectionFkLookup);
apiRouter.post('/connections/:id/table-data/mutate', enforcePublicApiJwtConnectionScope, mutateConnectionTableData);
apiRouter.post('/connections/:id/table-data/master-detail-save', enforcePublicApiJwtConnectionScope, saveMasterDetailBundle);
apiRouter.post(
  '/connections/:id/tables/from-spreadsheet',
  enforcePublicApiJwtConnectionScope,
  createConnectionTableFromSpreadsheet
);
apiRouter.delete('/connections/:id/tables', enforcePublicApiJwtConnectionScope, deleteConnectionTable);

/** Signed Bearer JWT for external API docs / Postman (scoped to tenant + saved connection profile). */
apiRouter.post('/public-api-token/issue', issuePublicApiBearerToken);
apiRouter.get('/workspace/public-api-token', getStoredPublicApiBearerToken);

/** User notifications (MSSQL persisted inbox) */
apiRouter.get('/notifications/recent', listRecentNotifications);
apiRouter.get('/notifications/unread-count', getUnreadNotificationCount);
apiRouter.get('/notifications', listAllNotifications);
apiRouter.post('/notifications/read-all', markAllNotificationsRead);
apiRouter.post('/notifications/:id/read', markNotificationRead);

/** Marketplace — public catalog + owner publish */
apiRouter.get('/marketplace/listings', listMarketplaceListings);
apiRouter.get('/marketplace/listings/by-resource/:resourceType/:resourceId', getMarketplaceListingByResource);
apiRouter.get('/marketplace/listings/:id', getMarketplaceListing);
apiRouter.post('/marketplace/listings', saveMarketplaceListing);
apiRouter.post('/marketplace/listings/:id/approve', approveMarketplaceListing);
apiRouter.post('/marketplace/listings/:id/install', installMarketplaceListing);
apiRouter.delete('/marketplace/listings/:id', deleteMarketplaceListing);

apiRouter.post('/api-builder/sync-slugs', syncApiBuilderSlugRoutes);
apiRouter.get('/api-builder/published-routes', listPublishedBlueprintRoutes);

apiRouter.post('/:slug', postBlueprintSlugMutate);
/** Blueprint GET by published slug — two-param route must register before `/:slug`. */
apiRouter.get('/:slug/:recordKey', getBlueprintSlugSingleRecord);
/** Single-segment blueprint GET (e.g. /api/icl-invoice) — must stay last among slug routes. */
apiRouter.get('/:slug', getBlueprintSlugTableData);
