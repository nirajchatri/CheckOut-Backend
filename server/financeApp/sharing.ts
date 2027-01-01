import { randomBytes } from 'crypto';
import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';

async function sendInviteNotice(opts: {
  inviteId: string;
  inviteeUserId: number | null;
  inviteeEmail: string;
  ownerName: string;
  resourceLabel: string;
}) {
  try {
    const { notifyInvitation } = await import('./notificationDispatch.js');
    await notifyInvitation(opts);
  } catch (error) {
    console.error('[invite-notify]', error instanceof Error ? error.message : error);
  }
}

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

const HOUSEHOLD = 'household';
const ACCOUNT = 'account';

type WriteScope = 'any' | 'own';
type Permission = 'view' | 'edit';

function parsePolicy(raw: unknown): { writeScope: WriteScope } {
  if (!raw) return { writeScope: 'any' };
  try {
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (obj && typeof obj === 'object') {
      const scope = String((obj as Record<string, unknown>).writeScope || 'any');
      return { writeScope: scope === 'own' ? 'own' : 'any' };
    }
  } catch {
    // ignore
  }
  return { writeScope: 'any' };
}

function displayName(row: {
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}): string {
  const name = [row.firstName, row.lastName].filter(Boolean).join(' ').trim();
  if (name) return name;
  const u = String(row.username || '').trim();
  return u || 'User';
}

function handleLabel(row: {
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}): string {
  const u = String(row.username || '').trim();
  if (u && !/^\+?\d+$/.test(u)) {
    return u.startsWith('@') ? u : `@${u}`;
  }
  const name = displayName(row);
  const slug = name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  return slug ? `@${slug}` : '@user';
}

export function registerSharingRoutes(app: Express) {
  app.get('/api/sharing', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const pool = await getPool();
      const householdId = String(user.id);

      const [membersResult, pendingResult, joinedResult, sharedResult] = await Promise.all([
        pool.request().input('ownerId', sql.Int, user.id).input('type', sql.NVarChar(32), HOUSEHOLD)
          .query(`
            SELECT s.id, s.sharedWithUserId, s.permission, s.policy, s.acceptedAt, s.createdAt,
                   u.username, u.firstName, u.lastName, u.avatar
            FROM dbo.ResourceShares s
            LEFT JOIN dbo.Users u ON u.id = s.sharedWithUserId
            WHERE s.ownerUserId = @ownerId AND s.resourceType = @type
            ORDER BY s.createdAt ASC
          `),
        pool.request().input('ownerId', sql.Int, user.id).input('type', sql.NVarChar(32), HOUSEHOLD)
          .query(`
            SELECT id, inviteeEmail, permission, policy, status, expiresAt, createdAt
            FROM dbo.ShareInvitations
            WHERE ownerUserId = @ownerId
              AND resourceType = @type
              AND status = N'pending'
              AND revokedAt IS NULL
            ORDER BY createdAt DESC
          `),
        pool.request().input('userId', sql.Int, user.id).input('type', sql.NVarChar(32), HOUSEHOLD)
          .query(`
            SELECT s.id, s.ownerUserId, s.permission, s.policy, s.acceptedAt, s.createdAt,
                   u.username, u.firstName, u.lastName, u.avatar
            FROM dbo.ResourceShares s
            LEFT JOIN dbo.Users u ON u.id = s.ownerUserId
            WHERE s.sharedWithUserId = @userId AND s.resourceType = @type
            ORDER BY s.createdAt DESC
          `),
        pool.request().input('userId', sql.Int, user.id).input('type', sql.NVarChar(32), ACCOUNT)
          .query(`
            SELECT s.id, s.ownerUserId, s.resourceId, s.permission, s.policy, s.acceptedAt, s.createdAt,
                   u.username, u.firstName, u.lastName,
                   a.name AS accountName
            FROM dbo.ResourceShares s
            LEFT JOIN dbo.Users u ON u.id = s.ownerUserId
            LEFT JOIN dbo.Accounts a ON CONVERT(NVARCHAR(64), a.id) = s.resourceId
            WHERE s.sharedWithUserId = @userId AND s.resourceType = @type
            ORDER BY s.createdAt DESC
          `),
      ]);

      const ownerHandle =
        user.username && !/^\+?\d+$/.test(user.username)
          ? user.username.startsWith('@')
            ? user.username
            : `@${user.username}`
          : `@${(user.fullName || 'user').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '') || 'user'}`;

      return res.json({
        ok: true,
        owner: {
          id: user.id,
          handle: ownerHandle,
          fullName: user.fullName,
          avatarUrl: user.avatarUrl ?? null,
        },
        householdId,
        members: (membersResult.recordset || []).map((row) => {
          const policy = parsePolicy(row.policy);
          return {
            id: String(row.id),
            userId: Number(row.sharedWithUserId),
            handle: handleLabel(row),
            fullName: displayName(row),
            avatarUrl: row.avatar ? String(row.avatar) : null,
            permission: String(row.permission || 'view') === 'edit' ? 'edit' : 'view',
            writeScope: policy.writeScope,
            acceptedAt: row.acceptedAt ? new Date(row.acceptedAt).toISOString() : null,
          };
        }),
        pendingInvites: (pendingResult.recordset || []).map((row) => {
          const policy = parsePolicy(row.policy);
          return {
            id: String(row.id),
            email: String(row.inviteeEmail),
            permission: String(row.permission || 'view') === 'edit' ? 'edit' : 'view',
            writeScope: policy.writeScope,
            status: String(row.status || 'pending'),
            expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
            createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
          };
        }),
        householdsImIn: (joinedResult.recordset || []).map((row) => {
          const policy = parsePolicy(row.policy);
          return {
            id: String(row.id),
            ownerUserId: Number(row.ownerUserId),
            ownerHandle: handleLabel(row),
            ownerName: displayName(row),
            permission: String(row.permission || 'view') === 'edit' ? 'edit' : 'view',
            writeScope: policy.writeScope,
            acceptedAt: row.acceptedAt ? new Date(row.acceptedAt).toISOString() : null,
          };
        }),
        sharedWithMe: (sharedResult.recordset || []).map((row) => {
          const policy = parsePolicy(row.policy);
          return {
            id: String(row.id),
            accountId: String(row.resourceId),
            accountName: String(row.accountName || 'Shared account'),
            ownerUserId: Number(row.ownerUserId),
            ownerHandle: handleLabel(row),
            ownerName: displayName(row),
            permission: String(row.permission || 'view') === 'edit' ? 'edit' : 'view',
            writeScope: policy.writeScope,
            acceptedAt: row.acceptedAt ? new Date(row.acceptedAt).toISOString() : null,
          };
        }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load sharing.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/sharing/household/invite', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const email = String(req.body?.email || '')
        .trim()
        .toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ ok: false, message: 'Enter a valid email address.' });
      }

      const permission: Permission =
        String(req.body?.permission || 'edit') === 'view' ? 'view' : 'edit';
      const writeScope: WriteScope =
        permission === 'edit' && String(req.body?.writeScope || 'any') === 'own' ? 'own' : 'any';

      const pool = await getPool();
      const householdId = String(user.id);

      const existing = await pool
        .request()
        .input('ownerId', sql.Int, user.id)
        .input('email', sql.NVarChar(320), email)
        .input('type', sql.NVarChar(32), HOUSEHOLD).query(`
          SELECT TOP 1 id FROM dbo.ShareInvitations
          WHERE ownerUserId = @ownerId
            AND LOWER(inviteeEmail) = @email
            AND resourceType = @type
            AND status = N'pending'
            AND revokedAt IS NULL
        `);
      if (existing.recordset?.[0]) {
        return res.status(409).json({ ok: false, message: 'An invite is already pending for this email.' });
      }

      const token = randomBytes(24).toString('hex');
      const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
      const policy = JSON.stringify({ writeScope });

      // Resolve invitee if they already have an account (username may be email)
      const invitee = await pool.request().input('email', sql.NVarChar(320), email).query(`
        SELECT TOP 1 id FROM dbo.Users
        WHERE username = @email
           OR authUserIdKey = @email
      `);
      const inviteeUserId = invitee.recordset?.[0]?.id != null ? Number(invitee.recordset[0].id) : null;

      const inserted = await pool
        .request()
        .input('ownerId', sql.Int, user.id)
        .input('email', sql.NVarChar(320), email)
        .input('inviteeUserId', sql.Int, inviteeUserId)
        .input('type', sql.NVarChar(32), HOUSEHOLD)
        .input('resourceId', sql.NVarChar(255), householdId)
        .input('permission', sql.NVarChar(32), permission)
        .input('policy', sql.NVarChar(sql.MAX), policy)
        .input('token', sql.NVarChar(64), token)
        .input('expiresAt', sql.DateTime2, expiresAt).query(`
          INSERT INTO dbo.ShareInvitations (
            id, ownerUserId, inviteeEmail, inviteeUserId, resourceType, resourceId,
            permission, policy, token, status, expiresAt, acceptedAt, declinedAt, revokedAt,
            resendCount, recentResendsAt, createdAt, updatedAt
          )
          OUTPUT INSERTED.id, INSERTED.inviteeEmail, INSERTED.permission, INSERTED.policy,
                 INSERTED.status, INSERTED.expiresAt, INSERTED.createdAt
          VALUES (
            NEWID(), @ownerId, @email, @inviteeUserId, @type, @resourceId,
            @permission, @policy, @token, N'pending', @expiresAt, NULL, NULL, NULL,
            0, N'[]', SYSDATETIME(), SYSDATETIME()
          )
        `);

      const row = inserted.recordset?.[0];
      const parsed = parsePolicy(row?.policy);
      void sendInviteNotice({
        inviteId: String(row.id),
        inviteeUserId,
        inviteeEmail: email,
        ownerName: user.fullName || 'A CheckOut.pe user',
        resourceLabel: 'their household',
      });
      return res.json({
        ok: true,
        invite: {
          id: String(row.id),
          email: String(row.inviteeEmail),
          permission: String(row.permission) === 'edit' ? 'edit' : 'view',
          writeScope: parsed.writeScope,
          status: String(row.status || 'pending'),
          expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to send invite.';
      return res.status(500).json({ ok: false, message });
    }
  });

  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const mapInvite = (row: Record<string, any>) => ({
    id: String(row.id).toLowerCase(),
    email: String(row.inviteeEmail),
    permission: String(row.permission) === 'edit' ? 'edit' : 'view',
    writeScope: parsePolicy(row.policy).writeScope,
    status: String(row.status || 'pending'),
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
  });

  async function ownedAccount(req: Request) {
    const user = authUser(req);
    const accountId = String(req.params.accountId || '').trim().toLowerCase();
    if (!GUID.test(accountId)) return null;
    const pool = await getPool();
    const found = await pool
      .request()
      .input('id', sql.UniqueIdentifier, accountId)
      .input('ownerId', sql.Int, user.id)
      .query(`SELECT id FROM dbo.Accounts WHERE id = @id AND userId = @ownerId`);
    if (!found.recordset?.[0]) return null;
    const scoped = () =>
      pool
        .request()
        .input('ownerId', sql.Int, user.id)
        .input('type', sql.NVarChar(32), ACCOUNT)
        .input('resourceId', sql.NVarChar(255), accountId);
    return { pool, scoped };
  }
  const scopeWhere = `ownerUserId = @ownerId AND resourceType = @type AND LOWER(resourceId) = @resourceId`;
  const fail = (error: unknown, fallback: string) => ({
    ok: false,
    message: error instanceof Error ? error.message : fallback,
  });

  app.get('/api/sharing/accounts/:accountId', requireAuth, async (req, res) => {
    try {
      const ctx = await ownedAccount(req);
      if (!ctx) return res.status(404).json({ ok: false, message: 'Account not found.' });
      const result = await ctx.scoped().query(`
        SELECT id, inviteeEmail, permission, policy, status, expiresAt, createdAt
        FROM dbo.ShareInvitations
        WHERE ${scopeWhere} AND status = N'pending' AND revokedAt IS NULL
        ORDER BY createdAt DESC
      `);
      return res.json({ ok: true, invites: (result.recordset || []).map(mapInvite) });
    } catch (error) {
      return res.status(500).json(fail(error, 'Unable to load invitations.'));
    }
  });

  app.post('/api/sharing/accounts/:accountId/invite', requireAuth, async (req, res) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ ok: false, message: 'Enter a valid email address.' });
      }
      const ctx = await ownedAccount(req);
      if (!ctx) return res.status(404).json({ ok: false, message: 'Account not found.' });
      const existing = await ctx.scoped().input('email', sql.NVarChar(320), email).query(`
        SELECT TOP 1 id FROM dbo.ShareInvitations
        WHERE ${scopeWhere} AND LOWER(inviteeEmail) = @email AND status = N'pending' AND revokedAt IS NULL
      `);
      if (existing.recordset?.[0]) {
        return res.status(409).json({ ok: false, message: 'An invite is already pending for this email.' });
      }
      const invitee = await ctx.pool.request().input('email', sql.NVarChar(320), email).query(`
        SELECT TOP 1 id FROM dbo.Users
        WHERE username = @email
           OR authUserIdKey = @email
      `);
      const inserted = await ctx
        .scoped()
        .input('email', sql.NVarChar(320), email)
        .input('inviteeUserId', sql.Int, invitee.recordset?.[0]?.id ?? null)
        .input('permission', sql.NVarChar(32), req.body?.permission === 'edit' ? 'edit' : 'view')
        .input('policy', sql.NVarChar(sql.MAX), JSON.stringify({ writeScope: 'any' }))
        .input('token', sql.NVarChar(64), randomBytes(24).toString('hex'))
        .input('expiresAt', sql.DateTime2, new Date(Date.now() + 14 * 24 * 60 * 60 * 1000)).query(`
          INSERT INTO dbo.ShareInvitations (
            id, ownerUserId, inviteeEmail, inviteeUserId, resourceType, resourceId,
            permission, policy, token, status, expiresAt, acceptedAt, declinedAt, revokedAt,
            resendCount, recentResendsAt, createdAt, updatedAt
          )
          OUTPUT INSERTED.id, INSERTED.inviteeEmail, INSERTED.permission, INSERTED.policy,
                 INSERTED.status, INSERTED.expiresAt, INSERTED.createdAt
          VALUES (
            NEWID(), @ownerId, @email, @inviteeUserId, @type, @resourceId,
            @permission, @policy, @token, N'pending', @expiresAt, NULL, NULL, NULL,
            0, N'[]', SYSDATETIME(), SYSDATETIME()
          )
        `);
      const inviteeUserId = invitee.recordset?.[0]?.id != null ? Number(invitee.recordset[0].id) : null;
      void sendInviteNotice({
        inviteId: String(inserted.recordset[0].id),
        inviteeUserId,
        inviteeEmail: email,
        ownerName: authUser(req).fullName || 'A CheckOut.pe user',
        resourceLabel: 'a shared account',
      });
      return res.json({ ok: true, invite: mapInvite(inserted.recordset[0]) });
    } catch (error) {
      return res.status(500).json(fail(error, 'Unable to save invite.'));
    }
  });

  app.delete('/api/sharing/accounts/:accountId/invite/:inviteId', requireAuth, async (req, res) => {
    try {
      const inviteId = String(req.params.inviteId || '');
      const ctx = GUID.test(inviteId) ? await ownedAccount(req) : null;
      if (!ctx) return res.status(404).json({ ok: false, message: 'Invitation not found.' });
      const result = await ctx.scoped().input('inviteId', sql.UniqueIdentifier, inviteId).query(`
        DELETE FROM dbo.ShareInvitations WHERE id = @inviteId AND ${scopeWhere} AND status = N'pending'
      `);
      if (!result.rowsAffected?.[0]) return res.status(404).json({ ok: false, message: 'Invitation not found.' });
      return res.json({ ok: true });
    } catch (error) {
      return res.status(500).json(fail(error, 'Unable to remove invitation.'));
    }
  });
}
