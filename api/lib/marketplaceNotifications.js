import { insertUserNotification, notifyPlatformSuperAdmins } from '../notifications.js';

const RESOURCE_LABELS = {
  application: 'Application',
  agent: 'Agent',
  dashboard: 'Dashboard',
  api: 'API',
  automation: 'Automation',
  mcp_server: 'MCP Server',
  integration_tool: 'Integration Tool',
  webhook: 'Webhook',
};

function resourceLabel(resourceType) {
  return RESOURCE_LABELS[String(resourceType || '').trim()] || 'Listing';
}

/** Notify publisher and platform super-admin when a listing is submitted for approval. */
export async function notifyMarketplaceSubmitted(pool, listing) {
  const label = resourceLabel(listing.resourceType);
  const title = listing.title ? `"${listing.title}"` : 'your listing';
  const metadata = {
    listingId: listing.id,
    resourceType: listing.resourceType,
    resourceId: listing.resourceId,
  };

  await insertUserNotification(pool, {
    tenantId: listing.tenantId,
    userId: listing.ownerUserId,
    title: 'Marketplace publish request submitted',
    body: `Your request for ${label} publish in Marketplace has been placed. "${listing.title || label}" is pending platform approval.`,
    kind: 'marketplace_submitted',
    fromRole: 'system',
    metadata,
  });

  await notifyPlatformSuperAdmins(pool, {
    title: 'Marketplace listing pending approval',
    body: `A new ${label} listing ${title} is pending your approval in the Marketplace.`,
    kind: 'marketplace_pending_review',
    metadata,
  });
}

/** Notify publisher when super-admin approves a listing. */
export async function notifyMarketplaceApproved(pool, listing) {
  const label = resourceLabel(listing.resourceType);
  const metadata = {
    listingId: listing.id,
    resourceType: listing.resourceType,
    resourceId: listing.resourceId,
  };

  await insertUserNotification(pool, {
    tenantId: listing.tenantId,
    userId: listing.ownerUserId,
    title: 'Marketplace listing approved',
    body: `Your ${label} "${listing.title || label}" has been approved and is now live on the Marketplace.`,
    kind: 'marketplace_approved',
    fromRole: 'super_admin',
    metadata,
  });
}

/** Notify publisher when super-admin removes / rejects a listing. */
export async function notifyMarketplaceRemoved(pool, listing) {
  const label = resourceLabel(listing.resourceType);
  const metadata = {
    listingId: listing.id,
    resourceType: listing.resourceType,
    resourceId: listing.resourceId,
  };

  await insertUserNotification(pool, {
    tenantId: listing.tenantId,
    userId: listing.ownerUserId,
    title: 'Marketplace listing removed',
    body: `Your ${label} "${listing.title || label}" was removed from the Marketplace by the platform administrator.`,
    kind: 'marketplace_removed',
    fromRole: 'super_admin',
    metadata,
  });
}
