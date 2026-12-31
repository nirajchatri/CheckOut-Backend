import crypto from 'crypto';
import { chatBlobPath, deleteBlob, getBlob, putBlob } from './blobStore.js';

export const CHAT_SYNC_LIMIT = 180;

export type ChatSyncMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  language?: string;
  timestamp?: string;
  updatedAt: string;
  choices?: unknown;
  choiceContext?: unknown;
  choiceSelectedId?: string;
};

type ChatFilePayload = {
  updatedAt: string;
  messages: ChatSyncMessage[];
};

function chatSecret(): Buffer {
  const raw =
    process.env.CHAT_ENCRYPTION_KEY ||
    process.env.AUTH_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.JWT_SECRET ||
    'checkout-dev-chat-encryption-key';
  return crypto.createHash('sha256').update(String(raw)).digest();
}

function userKey(userId: number): Buffer {
  return crypto.createHash('sha256').update(Buffer.concat([chatSecret(), Buffer.from(`chat:${userId}`)])).digest();
}

function encryptChat(userId: number, plain: string): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', userKey(userId), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.from(`enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`, 'utf8');
}

function decryptChat(userId: number, packed: Buffer): string {
  const text = packed.toString('utf8');
  const parts = text.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
    throw new Error('Chat file is not readable.');
  }
  const iv = Buffer.from(parts[2], 'base64');
  const tag = Buffer.from(parts[3], 'base64');
  const data = Buffer.from(parts[4], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', userKey(userId), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function stampOf(value: unknown): string {
  const raw = String(value || '').trim();
  if (raw && !Number.isNaN(Date.parse(raw))) return new Date(raw).toISOString();
  return new Date().toISOString();
}

export function normalizeChatMessage(raw: unknown): ChatSyncMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const role = row.role === 'user' ? 'user' : row.role === 'assistant' ? 'assistant' : null;
  const content = String(row.content ?? row.text ?? '').trim();
  if (!role || !content) return null;
  const id = String(row.id || '').trim() || crypto.createHash('sha1').update(`${role}:${content}:${row.timestamp || ''}`).digest('hex').slice(0, 16);
  return {
    id,
    role,
    content,
    language: row.language ? String(row.language) : undefined,
    timestamp: row.timestamp ? String(row.timestamp) : undefined,
    updatedAt: stampOf(row.updatedAt),
    choices: row.choices,
    choiceContext: row.choiceContext,
    choiceSelectedId: row.choiceSelectedId ? String(row.choiceSelectedId) : undefined,
  };
}

export function mergeChatMessages(existing: ChatSyncMessage[], incoming: ChatSyncMessage[]): ChatSyncMessage[] {
  const byId = new Map<string, ChatSyncMessage>();
  const order: string[] = [];
  for (const message of [...existing, ...incoming]) {
    const prev = byId.get(message.id);
    if (!prev) {
      order.push(message.id);
      byId.set(message.id, message);
      continue;
    }
    if (String(message.updatedAt) >= String(prev.updatedAt)) {
      byId.set(message.id, message);
    }
  }
  return order.map((id) => byId.get(id)!).slice(-CHAT_SYNC_LIMIT);
}

export async function readChatFile(userId: number): Promise<ChatFilePayload> {
  const packed = await getBlob(chatBlobPath(userId));
  if (!packed) return { updatedAt: '', messages: [] };
  const parsed = JSON.parse(decryptChat(userId, packed)) as ChatFilePayload;
  const messages = Array.isArray(parsed?.messages)
    ? parsed.messages.map(normalizeChatMessage).filter((row): row is ChatSyncMessage => Boolean(row))
    : [];
  return { updatedAt: String(parsed?.updatedAt || ''), messages };
}

export async function writeChatFile(userId: number, messages: ChatSyncMessage[]): Promise<ChatFilePayload> {
  const payload: ChatFilePayload = {
    updatedAt: new Date().toISOString(),
    messages: messages.slice(-CHAT_SYNC_LIMIT),
  };
  await putBlob(chatBlobPath(userId), encryptChat(userId, JSON.stringify(payload)));
  return payload;
}

export async function mergeAndWriteChat(userId: number, incomingRaw: unknown): Promise<ChatFilePayload> {
  const incoming = Array.isArray(incomingRaw)
    ? incomingRaw.map(normalizeChatMessage).filter((row): row is ChatSyncMessage => Boolean(row))
    : [];
  const current = await readChatFile(userId);
  return writeChatFile(userId, mergeChatMessages(current.messages, incoming));
}

export async function deleteChatFile(userId: number): Promise<void> {
  await deleteBlob(chatBlobPath(userId));
}
