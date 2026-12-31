import sql from 'mssql';
import { getPool as getCheckoutPool } from './checkoutCms/db/pool.js';
import { isPlatformSuperAdminEmail } from './lib/platformSuperAdmin.js';

function joinName(row) {
  return [row.firstName, row.middleName, row.lastName]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' ');
}

function mapCheckoutUser(row) {
  const fullName = joinName(row);
  const username = String(row.username || '').trim();
  return {
    id: Number(row.id) || 0,
    username,
    fullName: fullName || username || '—',
    firstName: row.firstName != null ? String(row.firstName) : null,
    lastName: row.lastName != null ? String(row.lastName) : null,
    middleName: row.middleName != null ? String(row.middleName) : null,
    email: username.includes('@') ? username : null,
    mobile: '',
    role: String(row.role || 'common'),
    plan: row.plan != null ? String(row.plan) : null,
    accountStatus: row.plan ? String(row.plan) : 'active',
    avatarUrl: row.avatar != null && String(row.avatar).trim() ? String(row.avatar).trim() : null,
    totalBalance: Number(row.totalBalance) || 0,
    authUserId: row.authUserId != null ? String(row.authUserId) : null,
    trialEndsAt: row.trialEndsAt ? new Date(row.trialEndsAt).toISOString() : null,
    lastLoginAt: null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    updatedAt: null,
  };
}

function requireSignedIn(req, res) {
  const email = String(req.context?.email || '').trim().toLowerCase();
  if (!email) {
    res.status(401).json({ ok: false, message: 'Sign in required.' });
    return null;
  }
  return email;
}

/** GET /api/checkout-app/users — customer users for CheckOut Admin Web Application */
export async function listCheckoutAppUsers(req, res) {
  if (!requireSignedIn(req, res)) return;
  try {
    const pool = await getCheckoutPool();
    const paged = req.query?.page != null || req.query?.pageSize != null;
    const page = Math.max(1, Number(req.query?.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(req.query?.pageSize) || 50));
    const q = String(req.query?.q || '').trim();
    const offset = (page - 1) * pageSize;
    const where = q
      ? '(username LIKE @q OR firstName LIKE @q OR lastName LIKE @q OR mobile LIKE @q)'
      : '1 = 1';
    const countReq = pool.request();
    if (q) countReq.input('q', sql.NVarChar, `%${q}%`);
    const count = await countReq.query(`SELECT COUNT(*) AS n FROM dbo.Users WHERE ${where}`);
    const listReq = pool.request();
    if (q) listReq.input('q', sql.NVarChar, `%${q}%`);
    if (paged) listReq.input('offset', sql.Int, offset).input('limit', sql.Int, pageSize);
    const result = await listReq.query(`
      SELECT id, username, firstName, lastName, middleName, totalBalance,
             authUserId, role, createdAt, [plan], trialEndsAt, mobile
      FROM dbo.Users
      WHERE ${where}
      ORDER BY id DESC
      ${paged ? 'OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY' : ''}
    `);
    const users = (result.recordset || []).map(mapCheckoutUser);
    return res.json({
      ok: true,
      users,
      total: Number(count.recordset?.[0]?.n || 0),
      page: paged ? page : 1,
      pageSize: paged ? pageSize : users.length,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to list users.';
    return res.status(500).json({ ok: false, message });
  }
}

/** GET /api/checkout-app/users/:userId */
export async function getCheckoutAppUser(req, res) {
  if (!requireSignedIn(req, res)) return;
  const userId = Number(req.params?.userId);
  if (!Number.isFinite(userId) || userId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid user id.' });
  }
  try {
    const pool = await getCheckoutPool();
    const result = await pool.request().input('id', sql.Int, userId).query(`
      SELECT id, username, firstName, lastName, middleName, avatar, totalBalance,
             authUserId, role, createdAt, [plan], trialEndsAt
      FROM dbo.Users
      WHERE id = @id
    `);
    const row = result.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'User not found.' });
    return res.json({ ok: true, user: mapCheckoutUser(row) });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load user.';
    return res.status(500).json({ ok: false, message });
  }
}

/** DELETE /api/checkout-app/users/:userId */
export async function deleteCheckoutAppUser(req, res) {
  if (!requireSignedIn(req, res)) return;
  const userId = Number(req.params?.userId);
  if (!Number.isFinite(userId) || userId <= 0) {
    return res.status(400).json({ ok: false, message: 'Invalid user id.' });
  }
  try {
    const pool = await getCheckoutPool();
    const existing = await pool.request().input('id', sql.Int, userId).query(`
      SELECT TOP 1 id, username, role FROM dbo.Users WHERE id = @id
    `);
    const row = existing.recordset?.[0];
    if (!row) return res.status(404).json({ ok: false, message: 'User not found.' });

    const username = String(row.username || '').toLowerCase();
    if (
      (username === 'checkout.pe@gmail.com' || String(row.role || '').toLowerCase() === 'admin') &&
      !isPlatformSuperAdminEmail(req.context?.email)
    ) {
      return res.status(403).json({ ok: false, message: 'Cannot delete this protected account.' });
    }

    await pool.request().input('id', sql.Int, userId).query(`
      DELETE FROM dbo.Users WHERE id = @id
    `);
    try {
      const { deleteChatFile } = await import('../server/financeApp/chatSync.js');
      await deleteChatFile(userId);
    } catch {
      /* chat file is optional */
    }
    return res.json({ ok: true, message: 'User deleted.' });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete user.';
    return res.status(500).json({ ok: false, message });
  }
}
