import crypto from 'crypto';
import type { Express, Request, Response, NextFunction } from 'express';
import { ensureAuthTables, getPool, getReadPool, sql } from './db.js';
import { getRedis, redisSessionKey } from './redisSessions.js';
import { nextUserId } from './scaleSchema.js';
import { sendSms, smsConfigured } from './smsSend.js';

async function sendWelcomeSafe(userId: number, extras?: { email?: string | null; mobile?: string | null; fullName?: string }) {
  try {
    const { notifyWelcome } = await import('./notificationDispatch.js');
    await notifyWelcome(userId, extras);
  } catch (error) {
    console.error('[welcome]', error instanceof Error ? error.message : error);
  }
}

const SESSION_COOKIE = 'checkout_app_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_IDLE_MS = 5 * 60 * 1000;
const MOBILE_SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const MOBILE_CLIENT = 'checkout-mobile';
const SESSION_TOUCH_PERSIST_MS = 60 * 1000;
const APP_BUILD_ID = String(process.env.APP_BUILD_ID || `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
const APP_STARTED_AT = new Date().toISOString();

type SessionRecord = {
  id: string;
  userId: number;
  expiresAt: number;
  createdAt: number;
  lastActiveAt: number;
  lastUserActiveAt: number;
  userAgent: string;
  ip: string;
  label: string;
  client: string;
  lastPersistedAt?: number;
};

function idleLimitMs(record: SessionRecord): number {
  return record.client === MOBILE_CLIENT ? MOBILE_SESSION_IDLE_MS : SESSION_IDLE_MS;
}

function sessionIdleExpired(record: SessionRecord, now = Date.now()): boolean {
  return now - Number(record.lastUserActiveAt || record.lastActiveAt || 0) > idleLimitMs(record);
}

function requestClient(req: Request): string {
  return String(req.headers['x-client'] || '').trim().toLowerCase() === MOBILE_CLIENT
    ? MOBILE_CLIENT
    : 'web';
}

function readBearerToken(req: Request): string | undefined {
  const header = String(req.headers.authorization || '');
  const match = /^Bearer\s+(\S+)/i.exec(header);
  const token = match?.[1]?.trim();
  return token || undefined;
}

/** token → session metadata (in-memory; shared across browsers on this server) */
const sessions = new Map<string, SessionRecord>();

const DEVICE_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

async function issueDeviceToken(pool: sql.ConnectionPool, userId: number): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + DEVICE_TOKEN_TTL_MS);
  await pool
    .request()
    .input('token', sql.NVarChar(128), token)
    .input('userId', sql.Int, userId)
    .input('expiresAt', sql.DateTime2, expiresAt).query(`
      INSERT INTO dbo.app_device_tokens (token, user_id, expires_at, created_at)
      VALUES (@token, @userId, @expiresAt, SYSDATETIME())
    `);
  return token;
}

async function findValidDeviceToken(
  pool: sql.ConnectionPool,
  token: string
): Promise<{ userId: number } | null> {
  if (!token) return null;
  const result = await pool
    .request()
    .input('token', sql.NVarChar(128), token).query(`
      SELECT TOP 1 user_id AS userId, expires_at AS expiresAt
      FROM dbo.app_device_tokens
      WHERE token = @token
    `);
  const row = result.recordset?.[0];
  if (!row) return null;
  if (new Date(row.expiresAt).getTime() < Date.now()) {
    await pool.request().input('token', sql.NVarChar(128), token).query(`
      DELETE FROM dbo.app_device_tokens WHERE token = @token
    `);
    return null;
  }
  return { userId: Number(row.userId) };
}

async function touchDeviceToken(pool: sql.ConnectionPool, token: string): Promise<void> {
  const expiresAt = new Date(Date.now() + DEVICE_TOKEN_TTL_MS);
  await pool
    .request()
    .input('token', sql.NVarChar(128), token)
    .input('expiresAt', sql.DateTime2, expiresAt).query(`
      UPDATE dbo.app_device_tokens
      SET expires_at = @expiresAt, last_used_at = SYSDATETIME()
      WHERE token = @token
    `);
}

function pinSecretKey(): Buffer {
  const raw =
    process.env.PIN_ENCRYPTION_KEY ||
    process.env.AUTH_SECRET ||
    process.env.SESSION_SECRET ||
    'checkout-dev-pin-encryption-key';
  return crypto.createHash('sha256').update(raw).digest();
}

/** AES-256-GCM encrypt PIN bound to the user id. Stored in dbo.app_user_pin.pin_hash. */
function encryptUserPin(userId: number, pinDigits: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', pinSecretKey(), iv);
  const enc = Buffer.concat([
    cipher.update(`${userId}:${pinDigits}`, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decryptUserPin(userId: number, packed: string): string | null {
  const parts = packed.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[2], 'base64');
    const tag = Buffer.from(parts[3], 'base64');
    const data = Buffer.from(parts[4], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', pinSecretKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    const prefix = `${userId}:`;
    if (!plain.startsWith(prefix)) return null;
    return plain.slice(prefix.length);
  } catch {
    return null;
  }
}

function timingSafeEqualText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

async function upsertUserPin(pool: sql.ConnectionPool, userId: number, pinHash: string): Promise<void> {
  await pool
    .request()
    .input('userId', sql.Int, userId)
    .input('pinHash', sql.NVarChar(512), pinHash).query(`
      MERGE dbo.app_user_pin AS target
      USING (SELECT @userId AS user_id) AS source
        ON target.user_id = source.user_id
      WHEN MATCHED THEN
        UPDATE SET pin_hash = @pinHash, updated_at = SYSDATETIME()
      WHEN NOT MATCHED THEN
        INSERT (user_id, pin_hash, updated_at) VALUES (@userId, @pinHash, SYSDATETIME());
    `);
}

async function clearUserPin(pool: sql.ConnectionPool, userId: number): Promise<void> {
  await pool.request().input('userId', sql.Int, userId).query(`
    DELETE FROM dbo.app_user_pin WHERE user_id = @userId
  `);
}

async function getStoredUserPin(pool: sql.ConnectionPool, userId: number): Promise<string | null> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
      SELECT TOP 1 pin_hash AS pinHash
      FROM dbo.app_user_pin
      WHERE user_id = @userId
    `);
  const raw = result.recordset?.[0]?.pinHash;
  return raw != null ? String(raw) : null;
}

async function verifyUserPinDigits(
  pool: sql.ConnectionPool,
  userId: number,
  pinDigits: string
): Promise<boolean> {
  const stored = await getStoredUserPin(pool, userId);
  if (!stored) return false;

  if (stored.startsWith('enc:v1:')) {
    const plain = decryptUserPin(userId, stored);
    return !!plain && timingSafeEqualText(plain, pinDigits);
  }

  // Legacy SHA-256 hashes — verify, then upgrade to encrypted storage.
  const legacy = crypto.createHash('sha256').update(`${userId}:${pinDigits}`, 'utf8').digest('hex');
  if (timingSafeEqualText(stored.toLowerCase(), legacy)) {
    await upsertUserPin(pool, userId, encryptUserPin(userId, pinDigits));
    return true;
  }
  return false;
}

async function userHasPin(pool: sql.ConnectionPool, userId: number): Promise<boolean> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT TOP 1 1 AS ok FROM dbo.app_user_pin WHERE user_id = @userId
  `);
  return !!result.recordset?.length;
}

const PIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const PIN_FAIL_MAX = 8;
const pinFailBuckets = new Map<string, { count: number; resetAt: number }>();

function pinAttemptKey(req: Request, userId: number, mobile: string): string {
  return `${clientIp(req)}:${userId > 0 ? userId : mobile || 'unknown'}`;
}

function pinAttemptsBlocked(key: string): boolean {
  const now = Date.now();
  const rec = pinFailBuckets.get(key);
  if (!rec) return false;
  if (rec.resetAt < now) {
    pinFailBuckets.delete(key);
    return false;
  }
  return rec.count >= PIN_FAIL_MAX;
}

function recordPinFailure(key: string) {
  const now = Date.now();
  const rec = pinFailBuckets.get(key);
  if (!rec || rec.resetAt < now) {
    pinFailBuckets.set(key, { count: 1, resetAt: now + PIN_FAIL_WINDOW_MS });
    return;
  }
  rec.count += 1;
}

function clearPinFailures(key: string) {
  pinFailBuckets.delete(key);
}
async function pruneExpiredDeviceTokens(pool: sql.ConnectionPool): Promise<void> {
  await pool.request().query(`
    DELETE FROM dbo.app_device_tokens WHERE expires_at < SYSDATETIME()
  `);
}

function clientIp(req: Request): string {
  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')[0]
    .trim();
  if (forwarded) return forwarded;
  return String(req.socket?.remoteAddress || req.ip || '').replace(/^::ffff:/, '') || 'unknown';
}

function sessionLabelFromUa(ua: string): string {
  if (!ua) return 'Unknown device';
  let browser = 'Browser';
  if (/Edg\//i.test(ua)) {
    const m = ua.match(/Edg\/(\d+)/);
    browser = m ? `Edge ${m[1]}` : 'Edge';
  } else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) {
    const m = ua.match(/Chrome\/(\d+)/);
    browser = m ? `Chrome ${m[1]}` : 'Chrome';
  } else if (/Firefox\//i.test(ua)) {
    const m = ua.match(/Firefox\/(\d+)/);
    browser = m ? `Firefox ${m[1]}` : 'Firefox';
  } else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) {
    const m = ua.match(/Version\/(\d+)/);
    browser = m ? `Safari ${m[1]}` : 'Safari';
  }

  let os = '';
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return os ? `${browser} · ${os}` : browser;
}

function publicSession(token: string, record: SessionRecord, currentToken: string | undefined) {
  return {
    id: record.id,
    label: record.label,
    ip: record.ip,
    userAgent: record.userAgent,
    createdAt: new Date(record.createdAt).toISOString(),
    lastActiveAt: new Date(record.lastActiveAt).toISOString(),
    current: token === currentToken,
  };
}

export type AuthUser = {
  id: number;
  mobile: string;
  fullName: string;
  email: string | null;
  role: string;
  accountStatus: string;
  lastLoginAt: string | null;
  createdAt: string | null;
  username?: string;
  avatarUrl?: string | null;
  /** False for Google / OTP accounts until a password is set */
  hasPassword?: boolean;
  /** Set when this login was created by another user. */
  createdByUserId?: number | null;
  /** Financial data owner: the creating user, or this login. */
  profileUserId?: number;
};

/** Owner id used for accounts, transactions, and other money data. */
export function profileUserIdOf(user: AuthUser): number {
  const profile = Number(user.profileUserId);
  if (Number.isFinite(profile) && profile > 0) return profile;
  const createdBy = Number(user.createdByUserId);
  if (Number.isFinite(createdBy) && createdBy > 0) return createdBy;
  return user.id;
}

/** Same login identity, with id remapped to the shared profile owner. */
export function withProfileScope(user: AuthUser): AuthUser {
  const profileId = profileUserIdOf(user);
  if (profileId === user.id) return user;
  return { ...user, id: profileId, profileUserId: profileId };
}

export function isProfileOwner(user: AuthUser): boolean {
  const createdBy = Number(user.createdByUserId);
  return !(Number.isFinite(createdBy) && createdBy > 0);
}

function envValue(name: string, fallback = ''): string {
  let value = String(process.env[name] ?? fallback).trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  return value;
}

function normalizeMobile(value: unknown): string | null {
  const digits = String(value ?? '')
    .replace(/\D/g, '')
    .slice(-10);
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return digits;
}

function normalizeEmail(value: unknown): string | null {
  const email = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function generateOtp(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const digest = crypto.createHash('sha256').update(`${salt}:${password}`, 'utf8').digest('hex');
  return `${salt}:${digest}`;
}

function verifyPassword(password: string, storedHash: string | null | undefined): boolean {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, expected] = parts;
  const digest = crypto.createHash('sha256').update(`${salt}:${password}`, 'utf8').digest('hex');
  return digest === expected;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    out[key] = val;
  }
  return out;
}

let sessionsLoaded = false;
let sessionsLoadPromise: Promise<void> | null = null;

function readSessionToken(req: Request): string | undefined {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  return readBearerToken(req);
}

function sessionRowToRecord(row: Record<string, unknown>): SessionRecord | null {
  const userId = Number(row.userId);
  if (!Number.isFinite(userId) || userId <= 0) return null;
  const expiresAt = new Date(String(row.expiresAt)).getTime();
  const createdAt = new Date(String(row.createdAt)).getTime();
  const lastActiveAt = new Date(String(row.lastActiveAt)).getTime();
  const lastUserActiveAt = new Date(String(row.lastUserActiveAt)).getTime();
  if (!Number.isFinite(expiresAt)) return null;
  return {
    id: String(row.sessionId || ''),
    userId,
    expiresAt,
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    lastActiveAt: Number.isFinite(lastActiveAt) ? lastActiveAt : Date.now(),
    lastUserActiveAt: Number.isFinite(lastUserActiveAt) ? lastUserActiveAt : Date.now(),
    userAgent: String(row.userAgent || ''),
    ip: String(row.ip || ''),
    label: String(row.label || ''),
    client: String(row.client || 'web') === MOBILE_CLIENT ? MOBILE_CLIENT : 'web',
    lastPersistedAt: Date.now(),
  };
}

async function persistSession(token: string, record: SessionRecord): Promise<void> {
  try {
    const pool = await getPool();
    await ensureAuthTables(pool);
    const redis = await getRedis();
    if (redis) {
      const ttl = Math.max(60, Math.floor((record.expiresAt - Date.now()) / 1000));
      await redis.set(redisSessionKey(token), JSON.stringify(record), 'EX', ttl);
    }
    await pool
      .request()
      .input('token', sql.NVarChar(128), token)
      .input('sessionId', sql.NVarChar(64), record.id)
      .input('userId', sql.Int, record.userId)
      .input('expiresAt', sql.DateTime2, new Date(record.expiresAt))
      .input('createdAt', sql.DateTime2, new Date(record.createdAt))
      .input('lastActiveAt', sql.DateTime2, new Date(record.lastActiveAt))
      .input('lastUserActiveAt', sql.DateTime2, new Date(record.lastUserActiveAt))
      .input('userAgent', sql.NVarChar(512), record.userAgent.slice(0, 512))
      .input('ip', sql.NVarChar(64), record.ip.slice(0, 64))
      .input('label', sql.NVarChar(120), record.label.slice(0, 120))
      .input('client', sql.NVarChar(32), record.client).query(`
        MERGE dbo.app_sessions AS target
        USING (SELECT @token AS token) AS source
          ON target.token = source.token
        WHEN MATCHED THEN
          UPDATE SET
            last_active_at = @lastActiveAt,
            last_user_active_at = @lastUserActiveAt,
            expires_at = @expiresAt
        WHEN NOT MATCHED THEN
          INSERT (
            token, session_id, user_id, expires_at, created_at,
            last_active_at, last_user_active_at, user_agent, ip, label, client
          )
          VALUES (
            @token, @sessionId, @userId, @expiresAt, @createdAt,
            @lastActiveAt, @lastUserActiveAt, @userAgent, @ip, @label, @client
          );
      `);
    record.lastPersistedAt = Date.now();
  } catch (error) {
    console.error('[auth] Unable to persist session', error);
  }
}

async function deletePersistedSession(token: string): Promise<void> {
  if (!token) return;
  try {
    const redis = await getRedis();
    if (redis) await redis.del(redisSessionKey(token));
    const pool = await getPool();
    await pool.request().input('token', sql.NVarChar(128), token).query(`
      DELETE FROM dbo.app_sessions WHERE token = @token
    `);
  } catch (error) {
    console.error('[auth] Unable to delete session', error);
  }
}

async function loadPersistedSession(token: string): Promise<SessionRecord | null> {
  const redis = await getRedis();
  if (redis) {
    const raw = await redis.get(redisSessionKey(token));
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as SessionRecord;
        if (parsed?.userId) return parsed;
      } catch {
        /* fall through to SQL */
      }
    }
  }
  const pool = await getPool();
  await ensureAuthTables(pool);
  const result = await pool.request().input('token', sql.NVarChar(128), token).query(`
    SELECT token, session_id AS sessionId, user_id AS userId, expires_at AS expiresAt,
           created_at AS createdAt, last_active_at AS lastActiveAt,
           last_user_active_at AS lastUserActiveAt, user_agent AS userAgent,
           ip, label, client
    FROM dbo.app_sessions
    WHERE token = @token AND expires_at >= SYSDATETIME()
  `);
  const row = result.recordset?.[0] as Record<string, unknown> | undefined;
  return row ? sessionRowToRecord(row) : null;
}

async function dropSession(token: string): Promise<void> {
  if (!token) return;
  sessions.delete(token);
  await deletePersistedSession(token);
}

async function ensureSessionsLoaded(): Promise<void> {
  if (sessionsLoaded) return;
  if (!sessionsLoadPromise) {
    sessionsLoadPromise = (async () => {
      try {
        const pool = await getPool();
        await ensureAuthTables(pool);
        await pool.request().query(`
          DELETE FROM dbo.app_sessions WHERE expires_at < SYSDATETIME()
        `);
        sessionsLoaded = true;
      } catch (error) {
        sessionsLoadPromise = null;
        console.error('[auth] Unable to load sessions', error);
      }
    })();
  }
  await sessionsLoadPromise;
}

function issueSessionCookie(req: Request, res: Response, userId: number): string {
  const previous = readSessionToken(req);
  if (previous) sessions.delete(previous);

  const sessionToken = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const userAgent = String(req.headers['user-agent'] || '');
  sessions.set(sessionToken, {
    id: crypto.randomBytes(16).toString('hex'),
    userId,
    expiresAt: now + SESSION_TTL_MS,
    createdAt: now,
    lastActiveAt: now,
    lastUserActiveAt: now,
    userAgent,
    ip: clientIp(req),
    label: sessionLabelFromUa(userAgent),
    client: requestClient(req),
    lastPersistedAt: 0,
  });
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
  return sessionToken;
}

async function issueSession(
  req: Request,
  res: Response,
  userId: number
): Promise<{ sessionToken: string; deviceToken: string }> {
  const pool = await getPool();
  await ensureAuthTables(pool);
  await ensureSessionsLoaded();
  const previous = readSessionToken(req);
  const sessionToken = issueSessionCookie(req, res, userId);
  if (previous && previous !== sessionToken) await deletePersistedSession(previous);
  const record = sessions.get(sessionToken);
  if (record) await persistSession(sessionToken, record);
  const deviceToken = await issueDeviceToken(pool, userId);
  return { sessionToken, deviceToken };
}

async function clearSession(req: Request, res: Response) {
  const token = readSessionToken(req);
  if (token) await dropSession(token);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function pruneExpiredSessions() {
  const now = Date.now();
  for (const [token, record] of sessions) {
    if (record.expiresAt < now || sessionIdleExpired(record, now)) {
      sessions.delete(token);
      void deletePersistedSession(token);
    }
  }
}

function touchSession(token: string, record: SessionRecord, userActive = false) {
  const now = Date.now();
  record.lastActiveAt = now;
  if (userActive) record.lastUserActiveAt = now;
  if (!record.lastPersistedAt || now - record.lastPersistedAt >= SESSION_TOUCH_PERSIST_MS) {
    void persistSession(token, record);
  }
}

function listSessionsForUser(userId: number, currentToken: string | undefined) {
  pruneExpiredSessions();
  const rows: ReturnType<typeof publicSession>[] = [];
  for (const [token, record] of sessions) {
    if (record.userId !== userId) continue;
    rows.push(publicSession(token, record, currentToken));
  }
  rows.sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    return new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime();
  });
  return rows;
}

function splitName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: '', lastName: '' };
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

function joinName(row: Record<string, unknown>): string {
  return [row.firstName, row.middleName, row.lastName]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' ');
}

function mapUser(row: Record<string, unknown>): AuthUser {
  const username = String(row.username || '');
  const mobileCol = normalizeMobile(row.mobile);
  const mobileFromUsername = normalizeMobile(username.includes('@') ? '' : username);
  const mobile = mobileCol || mobileFromUsername || '';
  const email =
    normalizeEmail(row.email) ||
    (username.includes('@') ? normalizeEmail(username) : null) ||
    null;
  const password = row.password != null ? String(row.password).trim() : '';
  const id = Number(row.id) || 0;
  const createdBy = Number(row.createdByUserId);
  const createdByUserId = Number.isFinite(createdBy) && createdBy > 0 ? createdBy : null;
  return {
    id,
    mobile,
    fullName: joinName(row) || username || 'User',
    email,
    role: String(row.role || 'common'),
    accountStatus: row.plan != null ? String(row.plan) : 'active',
    lastLoginAt: null,
    createdAt: row.createdAt ? new Date(String(row.createdAt)).toISOString() : null,
    username,
    avatarUrl: row.avatar != null ? String(row.avatar) : null,
    hasPassword: password.length > 0,
    createdByUserId,
    profileUserId: createdByUserId || id,
  };
}

const USER_SELECT = `
  id, username, firstName, lastName, middleName, password, avatar, totalBalance,
  authUserId, role, createdAt, [plan], trialEndsAt, mobile, createdByUserId
`;

async function findUserByMobile(pool: sql.ConnectionPool, mobile: string) {
  const indexed = await pool
    .request()
    .input('mobile', sql.NVarChar, mobile)
    .input('mobilePlus', sql.NVarChar, `+91${mobile}`).query(`
      SELECT TOP 1 ${USER_SELECT}
      FROM dbo.Users
      WHERE mobile = @mobile
         OR username = @mobile
         OR username = @mobilePlus
    `);
  if (indexed.recordset?.[0]) return indexed.recordset[0];
  const fallback = await pool
    .request()
    .input('mobile', sql.NVarChar, mobile).query(`
      SELECT TOP 1 ${USER_SELECT}
      FROM dbo.Users
      WHERE REPLACE(REPLACE(ISNULL(username, ''), '+91', ''), ' ', '') = @mobile
    `);
  return fallback.recordset?.[0] || null;
}

async function findUserByEmail(pool: sql.ConnectionPool, email: string) {
  const normalized = normalizeEmail(email) || String(email || '').trim().toLowerCase();
  const result = await pool.request().input('email', sql.NVarChar, normalized).query(`
    SELECT TOP 1 ${USER_SELECT}
    FROM dbo.Users
    WHERE username = @email
  `);
  return result.recordset?.[0] || null;
}

async function findUserByAuthUserId(pool: sql.ConnectionPool, authUserId: string) {
  try {
    const result = await pool.request().input('authUserId', sql.NVarChar(128), authUserId).query(`
      SELECT TOP 1 ${USER_SELECT}
      FROM dbo.Users
      WHERE authUserIdKey = @authUserId
    `);
    if (result.recordset?.[0]) return result.recordset[0];
  } catch {
    /* computed login key is created by scale migrations */
  }
  const fallback = await pool.request().input('authUserId', sql.NVarChar, authUserId).query(`
    SELECT TOP 1 ${USER_SELECT}
    FROM dbo.Users
    WHERE authUserId = @authUserId
  `);
  return fallback.recordset?.[0] || null;
}

async function findUserById(pool: sql.ConnectionPool, id: number) {
  const result = await pool.request().input('id', sql.Int, id).query(`
    SELECT TOP 1 ${USER_SELECT}
    FROM dbo.Users
    WHERE id = @id
  `);
  return result.recordset?.[0] || null;
}

async function insertUser(
  pool: sql.ConnectionPool,
  input: {
    username: string;
    firstName: string;
    lastName: string;
    password?: string | null;
    avatar?: string | null;
    authUserId?: string | null;
    role?: string;
    plan?: string | null;
    mobile?: string | null;
    createdByUserId?: number | null;
  }
) {
  const id = await nextUserId(pool);
  const username = input.username.includes('@')
    ? (normalizeEmail(input.username) || input.username.trim().toLowerCase())
    : input.username;
  const mobile = normalizeMobile(input.mobile) || normalizeMobile(input.username.includes('@') ? '' : input.username);
  const createdByUserId =
    Number.isFinite(Number(input.createdByUserId)) && Number(input.createdByUserId) > 0
      ? Number(input.createdByUserId)
      : null;
  const insert = await pool
    .request()
    .input('id', sql.Int, id)
    .input('username', sql.NVarChar, username)
    .input('firstName', sql.NVarChar, input.firstName || null)
    .input('lastName', sql.NVarChar, input.lastName || null)
    .input('password', sql.NVarChar, input.password || null)
    .input('avatar', sql.NVarChar, input.avatar || null)
    .input('authUserId', sql.NVarChar, input.authUserId || null)
    .input('role', sql.NVarChar, input.role || 'common')
    .input('plan', sql.NVarChar, input.plan || 'plus')
    .input('mobile', sql.NVarChar, mobile)
    .input('createdByUserId', sql.Int, createdByUserId).query(`
      INSERT INTO dbo.Users (
        id, username, firstName, lastName, middleName, password, avatar, totalBalance,
        authUserId, role, createdAt, defaultCategoryId, [plan], trialEndsAt, firstBudgetPlanAt, appStoreAccountToken,
        mobile, createdByUserId
      )
      OUTPUT INSERTED.id, INSERTED.username, INSERTED.firstName, INSERTED.lastName, INSERTED.middleName,
             INSERTED.password, INSERTED.avatar, INSERTED.totalBalance, INSERTED.authUserId, INSERTED.role,
             INSERTED.createdAt, INSERTED.[plan], INSERTED.trialEndsAt, INSERTED.mobile, INSERTED.createdByUserId
      VALUES (
        @id, @username, @firstName, @lastName, NULL, @password, @avatar, 0,
        @authUserId, @role, SYSDATETIME(), NULL, @plan, NULL, NULL, NEWID(),
        @mobile, @createdByUserId
      )
    `);
  return insert.recordset?.[0] || null;
}

export async function getSessionUser(req: Request): Promise<AuthUser | null> {
  await ensureSessionsLoaded();
  const token = readSessionToken(req);
  if (!token) return null;
  let session = sessions.get(token) || null;
  if (!session) {
    session = await loadPersistedSession(token);
    if (session) sessions.set(token, session);
  }
  const now = Date.now();
  if (!session || session.expiresAt < now || sessionIdleExpired(session, now)) {
    if (session) await dropSession(token);
    return null;
  }
  touchSession(token, session);
  const pool = await getPool();
  await ensureAuthTables(pool);
  const row = await findUserById(pool, session.userId);
  if (!row) return null;
  return mapUser(row);
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await getSessionUser(req);
    if (!user) return res.status(401).json({ ok: false, message: 'Sign in required.' });
    (req as Request & { authUser?: AuthUser }).authUser = user;
    next();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Auth failed.';
    return res.status(500).json({ ok: false, message });
  }
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await getSessionUser(req);
    if (!user) return res.status(401).json({ ok: false, message: 'Sign in required.' });
    if (String(user.role).toLowerCase() !== 'admin') {
      return res.status(403).json({ ok: false, message: 'Admin access required.' });
    }
    (req as Request & { authUser?: AuthUser }).authUser = user;
    next();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Auth failed.';
    return res.status(500).json({ ok: false, message });
  }
}

function backendApiOrigin(): string {
  const configured = envValue('BACKEND_API_ORIGIN');
  if (configured) return configured.replace(/\/$/, '');
  const port = envValue('API_PORT', '9696') || '9696';
  return `http://127.0.0.1:${port}`;
}

function sanitizeReturnTo(returnTo: string): string {
  if (!returnTo || !returnTo.startsWith('/') || returnTo.startsWith('//')) return '/';
  return returnTo;
}

export function registerAuthRoutes(app: Express) {
  app.get('/api/app-version', (_req, res) => {
    return res.json({
      ok: true,
      version: APP_BUILD_ID,
      startedAt: APP_STARTED_AT,
      idleMs: SESSION_IDLE_MS,
    });
  });

  app.get('/api/auth/health', async (_req, res) => {
    try {
      const pool = await getPool();
      await ensureAuthTables(pool);
      const db = await pool.request().query('SELECT DB_NAME() AS db');
      const users = await pool.request().query('SELECT COUNT(*) AS n FROM dbo.Users');
      return res.json({
        ok: true,
        database: db.recordset?.[0]?.db || null,
        userCount: Number(users.recordset?.[0]?.n || 0),
        googleOAuthVia: backendApiOrigin(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Database unavailable.';
      return res.status(503).json({ ok: false, message });
    }
  });

  app.post('/api/auth/register', async (req, res) => {
    const mobile = normalizeMobile(req.body?.mobile ?? req.body?.phone);
    const password = String(req.body?.password ?? '');
    const fullName = String(req.body?.fullName ?? req.body?.name ?? '').trim();
    const email = normalizeEmail(req.body?.email);

    if (!fullName) {
      return res.status(400).json({ ok: false, message: 'Enter your full name.' });
    }
    if (!mobile) {
      return res.status(400).json({ ok: false, message: 'Enter a valid 10-digit mobile number.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ ok: false, message: 'Password must be at least 6 characters.' });
    }

    try {
      const pool = await getPool();
      await ensureAuthTables(pool);

      if (await findUserByMobile(pool, mobile)) {
        return res.status(409).json({
          ok: false,
          message: 'An account with this mobile number already exists. Sign in instead.',
        });
      }
      if (email && (await findUserByEmail(pool, email))) {
        return res.status(409).json({
          ok: false,
          message: 'An account with this email already exists. Sign in instead.',
        });
      }

      const { firstName, lastName } = splitName(fullName);
      const row = await insertUser(pool, {
        username: mobile,
        firstName,
        lastName,
        password: hashPassword(password),
        authUserId: email || mobile,
        role: 'common',
        plan: 'plus',
        mobile,
      });
      if (!row) {
        return res.status(500).json({ ok: false, message: 'Unable to create account.' });
      }

      const user = mapUser(row);
      void sendWelcomeSafe(user.id, { email: user.email, mobile: user.mobile, fullName: user.fullName });
      const { sessionToken, deviceToken } = await issueSession(req, res, Number(row.id));
      return res.json({
        ok: true,
        message: 'Account created successfully.',
        user,
        sessionToken,
        deviceToken,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create account.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/auth/request-otp', async (req, res) => {
    const mobile = normalizeMobile(req.body?.mobile ?? req.body?.phone);
    if (!mobile) {
      return res.status(400).json({ ok: false, message: 'Enter a valid 10-digit mobile number.' });
    }

    try {
      const pool = await getPool();
      await ensureAuthTables(pool);

      await pool.request().input('mobile', sql.NVarChar, mobile).query(`
        UPDATE dbo.app_login_otp SET used = 1 WHERE mobile = @mobile AND used = 0
      `);

      const otpCode = generateOtp();
      await pool
        .request()
        .input('mobile', sql.NVarChar, mobile)
        .input('otp', sql.NVarChar, otpCode).query(`
          INSERT INTO dbo.app_login_otp (mobile, otp_code, expires_at, used, created_at)
          VALUES (@mobile, @otp, DATEADD(MINUTE, 10, SYSDATETIME()), 0, SYSDATETIME())
        `);

      const existing = await findUserByMobile(pool, mobile);
      const sms = await sendSms(mobile, `Your CheckOut.pe OTP is ${otpCode}. Valid for 10 minutes.`, 'otp');
      const payload: Record<string, unknown> = {
        ok: true,
        message: sms.sent
          ? `OTP sent to +91 ${mobile}. Valid for 10 minutes.`
          : `OTP requested for +91 ${mobile}. Valid for 10 minutes.`,
        isNewUser: !existing,
      };

      const returnOtp =
        String(process.env.AUTH_DEV_RETURN_OTP || '').toLowerCase() === 'true' ||
        (process.env.NODE_ENV !== 'production' && !smsConfigured());
      if (returnOtp) {
        payload.otp = otpCode;
        payload.devHint = sms.sent
          ? 'Development OTP included in this response.'
          : 'SMS gateway not configured — OTP returned for development.';
      }
      if (!sms.sent && process.env.NODE_ENV === 'production' && smsConfigured()) {
        return res.status(502).json({ ok: false, message: 'Unable to send OTP SMS. Try again.' });
      }
      if (!sms.sent && process.env.NODE_ENV !== 'production') {
        console.log('[auth] OTP requested; SMS not sent.');
      }
      return res.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to send OTP.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/auth/verify-otp', async (req, res) => {
    const mobile = normalizeMobile(req.body?.mobile ?? req.body?.phone);
    const otp = String(req.body?.otp ?? '')
      .replace(/\D/g, '')
      .slice(0, 6);
    const fullName = String(req.body?.fullName ?? req.body?.name ?? '').trim();

    if (!mobile) {
      return res.status(400).json({ ok: false, message: 'Enter a valid 10-digit mobile number.' });
    }
    if (otp.length !== 6) {
      return res.status(400).json({ ok: false, message: 'Enter the 6-digit OTP.' });
    }

    try {
      const pool = await getPool();
      await ensureAuthTables(pool);

      const otpRows = await pool
        .request()
        .input('mobile', sql.NVarChar, mobile)
        .input('otp', sql.NVarChar, otp).query(`
          SELECT TOP 1 id
          FROM dbo.app_login_otp
          WHERE mobile = @mobile AND otp_code = @otp AND used = 0 AND expires_at >= SYSDATETIME()
          ORDER BY id DESC
        `);

      if (!otpRows.recordset?.length) {
        return res.status(400).json({ ok: false, message: 'Invalid or expired OTP.' });
      }

      await pool.request().input('id', sql.Int, Number(otpRows.recordset[0].id)).query(`
        UPDATE dbo.app_login_otp SET used = 1 WHERE id = @id
      `);

      let row = await findUserByMobile(pool, mobile);
      const createdNow = !row;
      if (!row) {
        const { firstName, lastName } = splitName(fullName || `User ${mobile.slice(-4)}`);
        row = await insertUser(pool, {
          username: mobile,
          firstName,
          lastName,
          authUserId: mobile,
          role: 'common',
          plan: 'plus',
          mobile,
        });
      } else if (!normalizeMobile(row.mobile)) {
        await pool
          .request()
          .input('id', sql.Int, Number(row.id))
          .input('mobile', sql.NVarChar, mobile).query(`
            UPDATE dbo.Users SET mobile = @mobile WHERE id = @id AND (mobile IS NULL OR LTRIM(RTRIM(mobile)) = '')
          `);
        row = await findUserById(pool, Number(row.id));
      }

      if (!row) {
        return res.status(500).json({ ok: false, message: 'Unable to create or load user.' });
      }

      const user = mapUser(row);
      if (createdNow) {
        void sendWelcomeSafe(user.id, { email: user.email, mobile: user.mobile, fullName: user.fullName });
      }
      const { sessionToken, deviceToken } = await issueSession(req, res, Number(row.id));
      return res.json({
        ok: true,
        message: 'Signed in successfully.',
        user,
        sessionToken,
        deviceToken,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to verify OTP.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/auth/login', async (req, res, next) => {
    const mobile = normalizeMobile(req.body?.mobile ?? req.body?.phone);
    if (req.body?.mobile == null && req.body?.phone == null) {
      return next();
    }
    const password = String(req.body?.password ?? '');

    if (!mobile) {
      return res.status(400).json({ ok: false, message: 'Enter a valid 10-digit mobile number.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ ok: false, message: 'Password must be at least 6 characters.' });
    }

    try {
      const pool = await getPool();
      await ensureAuthTables(pool);
      const row = await findUserByMobile(pool, mobile);
      if (!row || !row.password || !verifyPassword(password, String(row.password))) {
        return res.status(401).json({
          ok: false,
          message: 'Invalid mobile number or password. Use OTP login if you have not set a password.',
        });
      }
      const { sessionToken, deviceToken } = await issueSession(req, res, Number(row.id));
      return res.json({
        ok: true,
        message: 'Signed in successfully.',
        user: mapUser(row),
        sessionToken,
        deviceToken,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to sign in.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/auth/google', (req, res, next) => {
    // Existing CMS Google OAuth owns this path once purpose=app is set.
    if (String(req.query.purpose ?? '') === 'app') {
      return next();
    }
    const returnTo = sanitizeReturnTo(String(req.query.returnTo ?? '/'));
    const url = new URL('/api/auth/google', 'http://checkout.local');
    url.searchParams.set('purpose', 'app');
    url.searchParams.set('returnTo', returnTo);
    return res.redirect(`${url.pathname}${url.search}`);
  });

  app.post('/api/auth/google/exchange', async (req, res) => {
    const code = String(req.body?.code ?? '').trim();
    if (!code) {
      return res.status(400).json({ ok: false, message: 'Missing Google exchange code.' });
    }
    try {
      const backendRes = await fetch(`${backendApiOrigin()}/api/auth/google/app-exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = (await backendRes.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        user?: AuthUser & { username?: string };
      };
      if (!backendRes.ok || !data?.user?.id) {
        return res.status(backendRes.status || 400).json({
          ok: false,
          message: data?.message || 'Google sign-in failed.',
        });
      }

      const pool = await getPool();
      await ensureAuthTables(pool);
      let row = await findUserById(pool, Number(data.user.id));
      if (!row && data.user.email) {
        row = await findUserByEmail(pool, String(data.user.email).toLowerCase());
      }
      if (!row && data.user.username) {
        row = await findUserByEmail(pool, String(data.user.username).toLowerCase());
      }
      if (!row) {
        return res.status(500).json({
          ok: false,
          message: 'Google sign-in completed, but the account could not be loaded. Try again.',
        });
      }

      const user = mapUser(row);
      void sendWelcomeSafe(user.id, { email: user.email, mobile: user.mobile, fullName: user.fullName });
      const { sessionToken, deviceToken } = await issueSession(req, res, Number(row.id));
      return res.json({
        ok: true,
        message: 'Signed in with Google.',
        user,
        sessionToken,
        deviceToken,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Google sign-in failed.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/auth/set-password', requireAuth, async (req, res) => {
    const password = String(req.body?.password ?? '');
    const currentPassword = String(req.body?.currentPassword ?? '');
    if (password.length < 6) {
      return res.status(400).json({ ok: false, message: 'Password must be at least 6 characters.' });
    }
    try {
      const authUser = (req as Request & { authUser?: AuthUser }).authUser!;
      const pool = await getPool();
      const row = await findUserById(pool, authUser.id);
      if (!row) {
        return res.status(404).json({ ok: false, message: 'Account not found.' });
      }
      const existingHash = row.password != null ? String(row.password).trim() : '';
      // Google / OTP accounts often have no password — allow setting without current.
      // Accounts that already have a password must confirm the current one.
      if (existingHash) {
        if (!currentPassword) {
          return res.status(400).json({ ok: false, message: 'Current password is required.' });
        }
        if (!verifyPassword(currentPassword, existingHash)) {
          return res.status(400).json({ ok: false, message: 'Current password is incorrect.' });
        }
      }
      await pool
        .request()
        .input('id', sql.Int, authUser.id)
        .input('hash', sql.NVarChar, hashPassword(password)).query(`
          UPDATE dbo.Users SET password = @hash WHERE id = @id
        `);
      const refreshed = await findUserById(pool, authUser.id);
      return res.json({
        ok: true,
        message: existingHash
          ? 'Password updated.'
          : 'Password saved. You can also sign in with email/mobile + password.',
        user: refreshed ? mapUser(refreshed) : { ...authUser, hasPassword: true },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to set password.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/auth/change-password', (req, res, next) => {
    if (!readSessionToken(req)) return next('route');
    return requireAuth(req, res, next);
  }, async (req, res) => {
    const password = String(req.body?.password ?? req.body?.newPassword ?? '');
    const currentPassword = String(req.body?.currentPassword ?? '');
    if (password.length < 6) {
      return res.status(400).json({ ok: false, message: 'Password must be at least 6 characters.' });
    }
    try {
      const authUser = (req as Request & { authUser?: AuthUser }).authUser!;
      const pool = await getPool();
      const row = await findUserById(pool, authUser.id);
      if (!row) {
        return res.status(404).json({ ok: false, message: 'Account not found.' });
      }
      const existingHash = row.password != null ? String(row.password).trim() : '';
      if (existingHash) {
        if (!currentPassword) {
          return res.status(400).json({ ok: false, message: 'Current password is required.' });
        }
        if (!verifyPassword(currentPassword, existingHash)) {
          return res.status(400).json({ ok: false, message: 'Current password is incorrect.' });
        }
      }
      await pool
        .request()
        .input('id', sql.Int, authUser.id)
        .input('hash', sql.NVarChar, hashPassword(password)).query(`
          UPDATE dbo.Users SET password = @hash WHERE id = @id
        `);
      const refreshed = await findUserById(pool, authUser.id);
      return res.json({
        ok: true,
        message: existingHash ? 'Password updated.' : 'Password saved.',
        user: refreshed ? mapUser(refreshed) : { ...authUser, hasPassword: true },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to change password.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/auth/avatar', requireAuth, async (req, res) => {
    const raw = req.body?.avatarUrl;
    const avatarUrl = raw == null ? '' : String(raw).trim();
    if (avatarUrl) {
      const isHttps = /^https:\/\//i.test(avatarUrl);
      const isImageData = /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(avatarUrl);
      if (!isHttps && !isImageData) {
        return res.status(400).json({ ok: false, message: 'Choose a JPEG, PNG, or WebP photo.' });
      }
      if (avatarUrl.length > 800_000) {
        return res.status(400).json({ ok: false, message: 'Photo is too large. Choose a smaller image.' });
      }
    }
    try {
      const authUser = (req as Request & { authUser?: AuthUser }).authUser!;
      const pool = await getPool();
      await ensureAuthTables(pool);
      await pool
        .request()
        .input('id', sql.Int, authUser.id)
        .input('avatar', sql.NVarChar(sql.MAX), avatarUrl || null)
        .query(`UPDATE dbo.Users SET avatar = @avatar WHERE id = @id`);
      const refreshed = await findUserById(pool, authUser.id);
      if (!refreshed) {
        return res.status(404).json({ ok: false, message: 'Account not found.' });
      }
      return res.json({
        ok: true,
        message: avatarUrl ? 'Profile photo updated.' : 'Profile photo removed.',
        user: mapUser(refreshed),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save profile photo.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/auth/set-mobile', requireAuth, async (req, res) => {
    const mobile = normalizeMobile(req.body?.mobile ?? req.body?.phone);
    if (!mobile) {
      return res.status(400).json({ ok: false, message: 'Enter a valid 10-digit mobile number.' });
    }
    try {
      const authUser = (req as Request & { authUser?: AuthUser }).authUser!;
      const pool = await getPool();
      await ensureAuthTables(pool);

      const taken = await findUserByMobile(pool, mobile);
      if (taken && Number(taken.id) !== authUser.id) {
        return res.status(409).json({
          ok: false,
          message: 'This mobile number is already linked to another account.',
        });
      }

      await pool
        .request()
        .input('id', sql.Int, authUser.id)
        .input('mobile', sql.NVarChar, mobile).query(`
          UPDATE dbo.Users SET mobile = @mobile WHERE id = @id
        `);

      const refreshed = await findUserById(pool, authUser.id);
      if (!refreshed) {
        return res.status(404).json({ ok: false, message: 'Account not found.' });
      }
      return res.json({
        ok: true,
        message: 'Mobile number saved. You can sign in with this mobile number.',
        user: mapUser(refreshed),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save mobile number.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/auth/activity', requireAuth, (req, res) => {
    const token = readSessionToken(req);
    const session = token ? sessions.get(token) : undefined;
    if (!token || !session) return res.status(401).json({ ok: false, message: 'Sign in required.' });
    touchSession(token, session, true);
    return res.json({ ok: true, idleMs: idleLimitMs(session) });
  });

  app.get('/api/auth/me', async (req, res) => {
    try {
      const user = await getSessionUser(req);
      if (!user) return res.status(401).json({ ok: false, message: 'Not signed in.' });
      let pinEnabled = false;
      try {
        const pool = await getPool();
        await ensureAuthTables(pool);
        pinEnabled = await userHasPin(pool, user.id);
      } catch {
        pinEnabled = false;
      }
      return res.json({ ok: true, user, pinEnabled });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load session.';
      return res.status(500).json({ ok: false, message });
    }
  });

  /** Whether the signed-in account has a server-stored login PIN. */
  app.get('/api/auth/pin', requireAuth, async (req, res) => {
    try {
      const user = (req as Request & { authUser?: AuthUser }).authUser!;
      const pool = await getPool();
      await ensureAuthTables(pool);
      const enabled = await userHasPin(pool, user.id);
      return res.json({ ok: true, enabled });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load PIN status.';
      return res.status(500).json({ ok: false, message });
    }
  });

  /** Mint / refresh a device resume token while already signed in (for PIN / Face ID). */
  app.post('/api/auth/device-token', requireAuth, async (req, res) => {
    try {
      const user = (req as Request & { authUser?: AuthUser }).authUser!;
      const pool = await getPool();
      await ensureAuthTables(pool);
      await pruneExpiredDeviceTokens(pool);

      const existing = String(req.body?.deviceToken || '').trim();
      if (existing) {
        const record = await findValidDeviceToken(pool, existing);
        if (record && record.userId === user.id) {
          await touchDeviceToken(pool, existing);
          return res.json({ ok: true, deviceToken: existing });
        }
      }

      const deviceToken = await issueDeviceToken(pool, user.id);
      return res.json({ ok: true, deviceToken });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to issue device token.';
      return res.status(500).json({ ok: false, message });
    }
  });

  /** Whether PIN login is enabled for a mobile / user (used to show PIN-only sign-in). */
  app.post('/api/auth/pin-status', async (req, res) => {
    let userId = Number(req.body?.userId);
    const mobile = normalizeMobile(req.body?.mobile ?? req.body?.phone);
    try {
      const pool = await getPool();
      await ensureAuthTables(pool);
      if ((!Number.isFinite(userId) || userId <= 0) && mobile) {
        const byMobile = await findUserByMobile(pool, mobile);
        userId = byMobile ? Number(byMobile.id) : 0;
      }
      if (!Number.isFinite(userId) || userId <= 0) {
        return res.json({ ok: true, enabled: false });
      }
      const enabled = await userHasPin(pool, userId);
      return res.json({ ok: true, enabled });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load PIN status.';
      return res.status(500).json({ ok: false, message });
    }
  });

  /** Save / update encrypted PIN while signed in (used by Settings → Login methods). */
  app.put('/api/auth/pin', requireAuth, async (req, res) => {
    const pinDigits = String(req.body?.pin || '').replace(/\D/g, '');
    const pinHash = String(req.body?.pinHash || '')
      .trim()
      .toLowerCase();
    try {
      const user = (req as Request & { authUser?: AuthUser }).authUser!;
      const pool = await getPool();
      await ensureAuthTables(pool);

      if (/^\d{6}$/.test(pinDigits)) {
        await upsertUserPin(pool, user.id, encryptUserPin(user.id, pinDigits));
      } else if (/^[a-f0-9]{64}$/.test(pinHash)) {
        // Temporary legacy sync from older clients; upgraded on next PIN login.
        await upsertUserPin(pool, user.id, pinHash);
      } else {
        return res.status(400).json({ ok: false, message: 'Enter a 6-digit PIN.' });
      }

      const deviceToken = await issueDeviceToken(pool, user.id);
      return res.json({ ok: true, message: 'PIN saved.', deviceToken });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save PIN.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/auth/pin', requireAuth, async (req, res) => {
    try {
      const user = (req as Request & { authUser?: AuthUser }).authUser!;
      const pool = await getPool();
      await ensureAuthTables(pool);
      await clearUserPin(pool, user.id);
      return res.json({ ok: true, message: 'PIN removed.' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to remove PIN.';
      return res.status(500).json({ ok: false, message });
    }
  });

  /** Unlock with PIN — works cross-browser via server-stored hash (mobile+pin or userId+pin/hash). */
  app.post('/api/auth/pin-unlock', async (req, res) => {
    let userId = Number(req.body?.userId);
    const mobile = normalizeMobile(req.body?.mobile ?? req.body?.phone);
    const pinDigits = String(req.body?.pin || '').replace(/\D/g, '');

    try {
      const pool = await getPool();
      await ensureAuthTables(pool);

      if ((!Number.isFinite(userId) || userId <= 0) && mobile) {
        const byMobile = await findUserByMobile(pool, mobile);
        if (!byMobile) {
          return res.status(401).json({ ok: false, message: 'Incorrect mobile or PIN.' });
        }
        userId = Number(byMobile.id);
      }

      if (!Number.isFinite(userId) || userId <= 0) {
        return res.status(400).json({
          ok: false,
          message: 'Enter your mobile number and PIN.',
        });
      }

      const attemptKey = pinAttemptKey(req, userId, mobile);
      if (pinAttemptsBlocked(attemptKey)) {
        return res.status(429).json({
          ok: false,
          message: 'Too many PIN attempts. Try again in a few minutes, or sign in with OTP.',
        });
      }

      if (!/^\d{6}$/.test(pinDigits)) {
        return res.status(400).json({ ok: false, message: 'Enter your 6-digit PIN.' });
      }

      if (!(await userHasPin(pool, userId))) {
        return res.status(401).json({
          ok: false,
          message:
            'PIN is not set up for this account. Sign in with OTP or password, then enable PIN in Settings → Security → Login methods.',
        });
      }

      const ok = await verifyUserPinDigits(pool, userId, pinDigits);
      if (!ok) {
        recordPinFailure(attemptKey);
        return res.status(401).json({ ok: false, message: 'Incorrect PIN.' });
      }
      clearPinFailures(attemptKey);

      const row = await findUserById(pool, userId);
      if (!row) {
        return res.status(401).json({ ok: false, message: 'Account not found.' });
      }

      const { sessionToken, deviceToken } = await issueSession(req, res, userId);
      return res.json({
        ok: true,
        message: 'Unlocked with PIN.',
        user: mapUser(row),
        sessionToken,
        deviceToken,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to unlock with PIN.';
      return res.status(500).json({ ok: false, message });
    }
  });

  /** Exchange device resume token for a cookie session (Face ID / Touch ID unlock). */
  app.post('/api/auth/device-unlock', async (req, res) => {
    const deviceToken = String(req.body?.deviceToken || '').trim();
    if (!deviceToken) {
      return res.status(400).json({ ok: false, message: 'Device unlock token required.' });
    }

    try {
      const pool = await getPool();
      await ensureAuthTables(pool);
      await pruneExpiredDeviceTokens(pool);

      const record = await findValidDeviceToken(pool, deviceToken);
      if (!record) {
        return res.status(401).json({
          ok: false,
          message: 'Device unlock expired. Sign in once with OTP or password, then try again.',
        });
      }

      const row = await findUserById(pool, record.userId);
      if (!row) {
        await pool.request().input('token', sql.NVarChar(128), deviceToken).query(`
          DELETE FROM dbo.app_device_tokens WHERE token = @token
        `);
        return res.status(401).json({ ok: false, message: 'Account not found for this device unlock.' });
      }

      await touchDeviceToken(pool, deviceToken);
      await ensureSessionsLoaded();
      const previous = readSessionToken(req);
      const sessionToken = issueSessionCookie(req, res, record.userId);
      if (previous && previous !== sessionToken) await deletePersistedSession(previous);
      const session = sessions.get(sessionToken);
      if (session) await persistSession(sessionToken, session);
      return res.json({
        ok: true,
        message: 'Unlocked.',
        user: mapUser(row),
        sessionToken,
        deviceToken,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to unlock device session.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/auth/sessions', requireAuth, (req, res) => {
    const token = readSessionToken(req);
    const user = (req as Request & { authUser?: AuthUser }).authUser!;
    return res.json({ ok: true, sessions: listSessionsForUser(user.id, token) });
  });

  app.delete('/api/auth/sessions/:id', requireAuth, async (req, res) => {
    const sessionId = String(req.params.id || '').trim();
    if (!sessionId) return res.status(400).json({ ok: false, message: 'Session id required.' });

    const currentToken = readSessionToken(req);
    const user = (req as Request & { authUser?: AuthUser }).authUser!;

    let removed = false;
    let revokedCurrent = false;
    for (const [token, record] of sessions) {
      if (record.id !== sessionId || record.userId !== user.id) continue;
      await dropSession(token);
      removed = true;
      if (token === currentToken) {
        revokedCurrent = true;
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      }
      break;
    }

    if (!removed) return res.status(404).json({ ok: false, message: 'Session not found.' });
    return res.json({
      ok: true,
      message: revokedCurrent ? 'Current session ended.' : 'Session revoked.',
      revokedCurrent,
      sessions: listSessionsForUser(user.id, revokedCurrent ? undefined : currentToken),
    });
  });

  app.post('/api/auth/sessions/revoke-others', requireAuth, async (req, res) => {
    const currentToken = readSessionToken(req);
    const user = (req as Request & { authUser?: AuthUser }).authUser!;
    let revoked = 0;
    for (const [token, record] of [...sessions.entries()]) {
      if (record.userId !== user.id) continue;
      if (token === currentToken) continue;
      await dropSession(token);
      revoked += 1;
    }
    return res.json({
      ok: true,
      message: revoked ? `Signed out ${revoked} other session${revoked === 1 ? '' : 's'}.` : 'No other sessions.',
      revoked,
      sessions: listSessionsForUser(user.id, currentToken),
    });
  });

  app.post('/api/auth/logout', async (req, res) => {
    await clearSession(req, res);
    return res.json({ ok: true, message: 'Signed out.' });
  });

  app.get('/api/users', requireAuth, async (req, res) => {
    try {
      const user = (req as Request & { authUser?: AuthUser }).authUser!;
      if (!isProfileOwner(user)) {
        return res.status(403).json({ ok: false, message: 'Only the profile owner can manage users.' });
      }
      const pool = await getPool();
      await ensureAuthTables(pool);
      const result = await pool.request().input('ownerId', sql.Int, user.id).query(`
        SELECT ${USER_SELECT}
        FROM dbo.Users
        WHERE createdByUserId = @ownerId
        ORDER BY id DESC
      `);
      const users = (result.recordset || []).map((row) => mapUser(row));
      return res.json({ ok: true, users });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to list users.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/users', requireAuth, async (req, res) => {
    const mobile = normalizeMobile(req.body?.mobile ?? req.body?.phone);
    const password = String(req.body?.password ?? '');
    const fullName = String(req.body?.fullName ?? req.body?.name ?? '').trim();
    const email = normalizeEmail(req.body?.email);

    if (!fullName) {
      return res.status(400).json({ ok: false, message: 'Enter the full name.' });
    }
    if (!mobile) {
      return res.status(400).json({ ok: false, message: 'Enter a valid 10-digit mobile number.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ ok: false, message: 'Password must be at least 6 characters.' });
    }

    try {
      const owner = (req as Request & { authUser?: AuthUser }).authUser!;
      if (!isProfileOwner(owner)) {
        return res.status(403).json({ ok: false, message: 'Only the profile owner can create users.' });
      }
      const pool = await getPool();
      await ensureAuthTables(pool);

      if (await findUserByMobile(pool, mobile)) {
        return res.status(409).json({
          ok: false,
          message: 'An account with this mobile number already exists.',
        });
      }
      if (email && (await findUserByEmail(pool, email))) {
        return res.status(409).json({
          ok: false,
          message: 'An account with this email already exists.',
        });
      }

      const { firstName, lastName } = splitName(fullName);
      const row = await insertUser(pool, {
        username: email || mobile,
        firstName,
        lastName,
        password: hashPassword(password),
        authUserId: mobile,
        role: 'common',
        plan: 'plus',
        mobile,
        createdByUserId: profileUserIdOf(owner),
      });

      if (!row) {
        return res.status(500).json({ ok: false, message: 'Unable to create user.' });
      }

      return res.status(201).json({
        ok: true,
        message: 'User created.',
        user: mapUser(row),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to create user.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/users/:id', requireAuth, async (req, res) => {
    const targetId = Number(req.params.id);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return res.status(400).json({ ok: false, message: 'Invalid user.' });
    }

    try {
      const owner = (req as Request & { authUser?: AuthUser }).authUser!;
      if (!isProfileOwner(owner)) {
        return res.status(403).json({ ok: false, message: 'Only the profile owner can remove users.' });
      }
      if (targetId === owner.id) {
        return res.status(400).json({ ok: false, message: 'You cannot delete your own account here.' });
      }

      const pool = await getPool();
      await ensureAuthTables(pool);
      const row = await findUserById(pool, targetId);
      if (!row || Number(row.createdByUserId) !== owner.id) {
        return res.status(404).json({ ok: false, message: 'User not found.' });
      }

      await pool.request().input('id', sql.Int, targetId).query(`
        DELETE FROM dbo.app_user_pin WHERE user_id = @id;
        DELETE FROM dbo.app_device_tokens WHERE user_id = @id;
        DELETE FROM dbo.Users WHERE id = @id AND createdByUserId IS NOT NULL;
      `);
      const { deleteChatFile } = await import('./chatSync.js');
      await deleteChatFile(targetId);

      return res.json({ ok: true, message: 'User removed.' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to remove user.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.get('/api/admin/users', requireAdmin, async (req, res) => {
    try {
      const pool = await getReadPool();
      await ensureAuthTables(pool);
      const paged = req.query.page != null || req.query.pageSize != null;
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 50));
      const q = String(req.query.q || '').trim();
      const offset = (page - 1) * pageSize;
      const where = q
        ? '(username LIKE @q OR firstName LIKE @q OR lastName LIKE @q OR mobile LIKE @q)'
        : '1 = 1';
      const countReq = pool.request();
      if (q) countReq.input('q', sql.NVarChar, `%${q}%`);
      const count = await countReq.query(`SELECT COUNT(*) AS n FROM dbo.Users WHERE ${where}`);
      const listReq = pool.request();
      if (q) listReq.input('q', sql.NVarChar, `%${q}%`);
      if (paged) {
        listReq.input('offset', sql.Int, offset).input('limit', sql.Int, pageSize);
      }
      const result = await listReq.query(`
          SELECT id, username, firstName, lastName, middleName, totalBalance,
                 authUserId, role, createdAt, [plan], trialEndsAt, mobile, createdByUserId
          FROM dbo.Users
          WHERE ${where}
          ORDER BY id DESC
          ${paged ? 'OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY' : ''}
        `);
      const users = (result.recordset || []).map((row) => mapUser({ ...row, password: '', avatar: null }));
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
  });
}
