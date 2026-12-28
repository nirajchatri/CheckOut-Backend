import type { Express, Request } from 'express';
import { getPool, sql } from './db.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';
import { createDecipheriv, createHash } from 'crypto';

import type { AiFeatureId } from './aiSettings.js';

type AiProvider = 'openai' | 'anthropic' | 'google' | 'openrouter' | 'local';

function authUser(req: Request): AuthUser {
  return withProfileScope((req as Request & { authUser: AuthUser }).authUser);
}

type AiModelRow = {
  id: string;
  user_id: number;
  provider: string;
  name: string;
  model: string;
  api_key_enc: string | null;
  is_default: boolean;
};

function secretKey(): Buffer {
  const raw =
    process.env.AI_KEY_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.AUTH_SECRET ||
    'checkout-dev-ai-key-secret';
  return createHash('sha256').update(raw).digest();
}

function decryptSecret(packed: string): string {
  const parts = packed.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted key format');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const data = Buffer.from(parts[3], 'base64');
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function asProvider(raw: unknown): AiProvider {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (['openai', 'anthropic', 'google', 'openrouter', 'local'].includes(s)) {
    return s as AiProvider;
  }
  return 'openai';
}

function asBit(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (Buffer.isBuffer(raw)) return raw.length > 0 && raw[0] !== 0;
  if (raw === 'true' || raw === '1') return true;
  return false;
}

async function loadSettingsJson(
  pool: sql.ConnectionPool,
  userId: number
): Promise<Record<string, unknown>> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT settings FROM dbo.UserSettings WHERE userId = @userId
  `);
  const raw = result.recordset?.[0]?.settings;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function listModelRows(pool: sql.ConnectionPool, userId: number): Promise<AiModelRow[]> {
  const result = await pool.request().input('userId', sql.Int, userId).query(`
    SELECT id, user_id, provider, name, model, api_key_enc, is_default
    FROM dbo.AppUserAiModels
    WHERE user_id = @userId
    ORDER BY is_default DESC, created_at ASC
  `);
  return (result.recordset || []) as AiModelRow[];
}

export async function resolveFeatureModel(
  pool: sql.ConnectionPool,
  userId: number,
  featureId: AiFeatureId
): Promise<{ row: AiModelRow; apiKey: string; customInstructions: string; provider: AiProvider }> {
  const all = await loadSettingsJson(pool, userId);
  const aiBlock = all.ai && typeof all.ai === 'object' ? (all.ai as Record<string, unknown>) : {};
  const featuresRaw =
    aiBlock.features && typeof aiBlock.features === 'object'
      ? (aiBlock.features as Record<string, unknown>)
      : {};
  const featureRaw =
    featuresRaw[featureId] && typeof featuresRaw[featureId] === 'object'
      ? (featuresRaw[featureId] as Record<string, unknown>)
      : {};
  const modelIdRaw = featureRaw.modelId;
  const modelId =
    modelIdRaw == null || modelIdRaw === '' || modelIdRaw === 'automatic'
      ? null
      : String(modelIdRaw);
  const customInstructions = String(featureRaw.customInstructions ?? '').slice(0, 2000);

  const rows = await listModelRows(pool, userId);
  if (!rows.length) {
    throw Object.assign(new Error('Add an AI model in Settings → AI settings to continue.'), {
      status: 400,
    });
  }

  let row: AiModelRow | undefined;
  if (modelId) {
    row = rows.find((r) => String(r.id) === modelId);
  }
  if (!row) {
    row = rows.find((r) => asBit(r.is_default)) || rows[0];
  }
  if (!row) {
    throw Object.assign(new Error('No AI model configured. Add one in Settings → AI settings.'), {
      status: 400,
    });
  }

  let apiKey = '';
  if (row.api_key_enc) {
    try {
      apiKey = decryptSecret(String(row.api_key_enc));
    } catch {
      throw Object.assign(new Error('Unable to read the saved API key. Re-save the model in Settings.'), {
        status: 400,
      });
    }
  }
  const provider = asProvider(row.provider);
  if (provider !== 'local' && !apiKey.trim()) {
    throw Object.assign(new Error('This AI model has no API key. Add one in Settings.'), {
      status: 400,
    });
  }

  return { row, apiKey, customInstructions, provider };
}

export type ParsedAiTxn = {
  date: string;
  description: string;
  amount: number;
  type: 'expense' | 'income';
};

function buildSystemPrompt(customInstructions: string): string {
  return [
    'You are a bank statement parser for a personal finance app.',
    'Extract every individual transaction from the statement content.',
    'Return ONLY valid JSON with this shape:',
    '{"transactions":[{"date":"YYYY-MM-DD or as written","description":"payee/narration","amount":1234.56,"type":"expense"|"income"}]}',
    'Rules:',
    '- amount must be a positive number (no currency symbols)',
    '- type "expense" for debits/withdrawals/purchases/UPI out/ATM; "income" for credits/deposits/salary/refunds/interest',
    '- ignore opening/closing balances, headers, page numbers, totals, and account metadata',
    '- keep description concise but useful (merchant / narration)',
    '- do not invent transactions that are not present',
    '- if nothing is found, return {"transactions":[]}',
    customInstructions.trim()
      ? `Additional user instructions:\n${customInstructions.trim()}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildCibilSystemPrompt(customInstructions: string): string {
  return [
    'You are a CIBIL / TransUnion credit bureau report parser for an Indian personal finance app.',
    'Extract the credit score and every meaningful record from the report.',
    'Return ONLY valid JSON with this shape:',
    JSON.stringify({
      score: '<integer from the report>',
      reportDate: 'YYYY-MM-DD or null',
      synopsis: '1-2 sentence summary of the bureau position',
      analytics: {
        paymentHistory: 'e.g. 98% on-time',
        creditUtilization: 'e.g. 28%',
        creditAge: 'e.g. 3 yrs 8 mos',
        creditMix: 'e.g. 80% unsecured',
        inquiries: 'e.g. 2 in 6 months',
        totalAccounts: 6,
        activeAccounts: 4,
        overdueAccounts: 0,
      },
      records: [
        {
          label: 'Field or account name',
          value: 'short value',
          detail: 'optional detail',
          status: 'Strong|Fair|Needs Attention',
          category: 'Score|Factor|Account|Inquiry|Tradeline|Other',
        },
      ],
    }),
    'Rules:',
    '- score must be an integer 300-900 when present; otherwise omit or use null',
    '- include payment history, utilization, age, mix, inquiries, and each tradeline/account you can identify',
    '- do not invent accounts or scores that are not in the document',
    '- if the document is not a bureau report, return {"score":null,"records":[],"synopsis":"Not a CIBIL report"}',
    customInstructions.trim()
      ? `Additional user instructions:\n${customInstructions.trim()}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function normalizeCibilPayload(payload: unknown): {
  score: number | null;
  reportDate: string | null;
  synopsis: string;
  analytics: Record<string, unknown>;
  records: Array<Record<string, unknown>>;
} {
  const root =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const scoreNum = Number(root.score);
  const score =
    Number.isFinite(scoreNum) && scoreNum >= 300 && scoreNum <= 900 ? Math.round(scoreNum) : null;
  const analytics =
    root.analytics && typeof root.analytics === 'object'
      ? (root.analytics as Record<string, unknown>)
      : {};
  const records = Array.isArray(root.records)
    ? (root.records as unknown[]).filter((r) => r && typeof r === 'object').slice(0, 80)
    : [];
  return {
    score,
    reportDate: root.reportDate ? String(root.reportDate).slice(0, 40) : null,
    synopsis: String(root.synopsis || '').slice(0, 600),
    analytics,
    records: records as Array<Record<string, unknown>>,
  };
}

function buildInvoiceSystemPrompt(customInstructions: string): string {
  return [
    'You read invoices and receipts for a personal finance app.',
    'Extract the payment details from the document.',
    'Return ONLY valid JSON with this shape:',
    '{"merchant":"seller or payer name","customer":"buyer name or empty","invoiceNumber":"invoice or receipt number or empty","date":"YYYY-MM-DD","total":1234.56,"currency":"INR","direction":"paid"|"received"}',
    'Rules:',
    '- total must be a positive number with no currency symbols',
    '- currency is a 3-letter ISO code when visible, otherwise INR',
    '- date is the invoice or payment date',
    '- merchant is the other party: seller if the user paid, customer if the user got paid',
    '- direction is "paid" when this is a bill the user paid, "received" when this is income the user received',
    '- do not invent values that are not on the document',
    customInstructions.trim()
      ? `Additional user instructions:\n${customInstructions.trim()}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function normalizeInvoicePayload(payload: unknown): {
  merchant: string;
  customer: string;
  invoiceNumber: string;
  date: string;
  total: number;
  currency: string;
  direction: 'paid' | 'received';
} {
  const root = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const total = Math.abs(Number(root.total ?? root.amount));
  const directionRaw = String(root.direction || '').toLowerCase();
  return {
    merchant: String(root.merchant || root.payee || root.vendor || '').trim().slice(0, 200),
    customer: String(root.customer || '').trim().slice(0, 200),
    invoiceNumber: String(root.invoiceNumber || root.invoiceNo || root.number || '').trim().slice(0, 80),
    date: String(root.date || root.invoiceDate || '').trim().slice(0, 32),
    total: Number.isFinite(total) ? total : 0,
    currency: String(root.currency || 'INR').trim().toUpperCase().slice(0, 8) || 'INR',
    direction: directionRaw === 'received' || directionRaw === 'income' ? 'received' : 'paid',
  };
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('AI did not return valid JSON.');
  }
}

function normalizeTransactions(payload: unknown): ParsedAiTxn[] {
  const root =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const list = Array.isArray(root.transactions)
    ? root.transactions
    : Array.isArray(payload)
      ? payload
      : [];
  const out: ParsedAiTxn[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const amount = Math.abs(Number(row.amount));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const typeRaw = String(row.type || row.txnType || '').toLowerCase();
    const type: 'expense' | 'income' =
      typeRaw === 'income' || typeRaw === 'credit' || typeRaw === 'deposit'
        ? 'income'
        : 'expense';
    const description = String(row.description || row.narration || row.payee || 'Imported')
      .trim()
      .slice(0, 200);
    const date = String(row.date || row.txnDate || '').trim().slice(0, 32);
    out.push({ date, description: description || 'Imported', amount, type });
    if (out.length >= 500) break;
  }
  return out;
}

async function completeWithProvider(opts: {
  provider: AiProvider;
  apiKey: string;
  model: string;
  system: string;
  userText: string;
  imageBase64?: string;
  imageMime?: string;
  /** Default true for statement parsing; agent chat uses text. */
  jsonMode?: boolean;
}): Promise<string> {
  const { provider, apiKey, model, system, userText, imageBase64, imageMime } = opts;
  const jsonMode = opts.jsonMode !== false;

  if (provider === 'openai' || provider === 'openrouter' || provider === 'local') {
    const base =
      provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : provider === 'local'
          ? (process.env.LOCAL_AI_BASE_URL || 'http://127.0.0.1:11434/v1').replace(/\/$/, '')
          : 'https://api.openai.com/v1';

    const userContent: Array<Record<string, unknown>> = [{ type: 'text', text: userText }];
    if (imageBase64 && imageMime) {
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:${imageMime};base64,${imageBase64}` },
      });
    }

    const body: Record<string, unknown> = {
      model,
      // chat-latest / some reasoning models only allow the default temperature (1).
      temperature: 1,
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: imageBase64 ? userContent : userText,
        },
      ],
    };
    // json_object can fail on some models — prompt already asks for JSON.
    if (jsonMode && (provider === 'openai' || provider === 'openrouter')) {
      const modelLower = model.toLowerCase();
      const skipJsonFormat =
        modelLower.includes('chat-latest') ||
        modelLower.startsWith('o1') ||
        modelLower.startsWith('o3') ||
        modelLower.startsWith('o4');
      if (!skipJsonFormat) {
        body.response_format = { type: 'json_object' };
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://checkout.pe';
      headers['X-Title'] = 'CheckOut Statement Parser';
    }

    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const errMsg =
        (data.error as { message?: string } | undefined)?.message ||
        (typeof data.message === 'string' ? data.message : '') ||
        `Provider returned ${res.status}`;
      throw Object.assign(new Error(errMsg), { status: 502 });
    }
    const choices = data.choices as Array<{ message?: { content?: string } }> | undefined;
    const content = choices?.[0]?.message?.content;
    if (!content) throw Object.assign(new Error('Empty AI response.'), { status: 502 });
    return content;
  }

  if (provider === 'anthropic') {
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: userText }];
    if (imageBase64 && imageMime) {
      content.unshift({
        type: 'image',
        source: {
          type: 'base64',
          media_type: imageMime,
          data: imageBase64,
        },
      });
    }
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 8192,
        system,
        messages: [{ role: 'user', content }],
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const errMsg =
        (data.error as { message?: string } | undefined)?.message ||
        `Anthropic returned ${res.status}`;
      throw Object.assign(new Error(errMsg), { status: 502 });
    }
    const blocks = data.content as Array<{ type?: string; text?: string }> | undefined;
    const text = (blocks || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text || '')
      .join('\n');
    if (!text) throw Object.assign(new Error('Empty AI response.'), { status: 502 });
    return text;
  }

  if (provider === 'google') {
    const parts: Array<Record<string, unknown>> = [{ text: `${system}\n\n${userText}` }];
    if (imageBase64 && imageMime) {
      parts.push({
        inline_data: {
          mime_type: imageMime,
          data: imageBase64,
        },
      });
    }
    const modelId = model.replace(/^models\//, '');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: jsonMode
          ? {
              responseMimeType: 'application/json',
            }
          : {
              temperature: 0.7,
            },
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const errMsg =
        (data.error as { message?: string } | undefined)?.message ||
        `Google returned ${res.status}`;
      throw Object.assign(new Error(errMsg), { status: 502 });
    }
    const candidates = data.candidates as
      | Array<{ content?: { parts?: Array<{ text?: string }> } }>
      | undefined;
    const text = candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
    if (!text) throw Object.assign(new Error('Empty AI response.'), { status: 502 });
    return text;
  }

  throw Object.assign(new Error(`Unsupported AI provider: ${provider}`), { status: 400 });
}

/** Text completion using the model configured for a feature (e.g. agent_chat). */
export async function completeConfiguredChat(opts: {
  userId: number;
  featureId: AiFeatureId;
  system: string;
  userText: string;
}): Promise<{ reply: string; modelLabel: string }> {
  const pool = await getPool();
  const { row, apiKey, customInstructions, provider } = await resolveFeatureModel(
    pool,
    opts.userId,
    opts.featureId
  );
  const system = [opts.system, customInstructions ? `Extra instructions:\n${customInstructions}` : '']
    .filter(Boolean)
    .join('\n\n');
  const reply = await completeWithProvider({
    provider,
    apiKey,
    model: String(row.model || '').trim(),
    system,
    userText: opts.userText,
    jsonMode: false,
  });
  return {
    reply: reply.trim(),
    modelLabel: String(row.name || row.model || 'AI model'),
  };
}

export function registerAiParseRoutes(app: Express) {
  app.post('/api/ai/parse-statement', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const body = req.body || {};
      const text = String(body.text || '').trim();
      const imageBase64 = body.imageBase64 ? String(body.imageBase64).replace(/^data:[^;]+;base64,/, '') : '';
      const imageMime = String(body.imageMime || body.mimeType || 'image/png').slice(0, 64);
      const fileName = String(body.fileName || '').slice(0, 256);

      if (!text && !imageBase64) {
        return res.status(400).json({
          ok: false,
          message: 'Provide statement text or an image to parse.',
        });
      }

      // Cap payload size (~120k chars / ~4MB image)
      const clippedText = text.slice(0, 120_000);
      if (imageBase64 && imageBase64.length > 5_500_000) {
        return res.status(400).json({ ok: false, message: 'Image is too large for AI parsing.' });
      }

      const pool = await getPool();
      const { row, apiKey, customInstructions } = await resolveFeatureModel(
        pool,
        user.id,
        'statement_parser'
      );

      const system = buildSystemPrompt(customInstructions);
      const userText = [
        fileName ? `File name: ${fileName}` : '',
        clippedText
          ? `Statement text:\n${clippedText}`
          : 'Extract all transactions visible in the attached statement image/screenshot.',
      ]
        .filter(Boolean)
        .join('\n\n');

      const raw = await completeWithProvider({
        provider: asProvider(row.provider),
        apiKey,
        model: String(row.model || ''),
        system,
        userText,
        imageBase64: imageBase64 || undefined,
        imageMime: imageBase64 ? imageMime : undefined,
      });

      const parsed = normalizeTransactions(extractJsonObject(raw));
      return res.json({
        ok: true,
        transactions: parsed,
        model: {
          id: String(row.id),
          name: row.name,
          model: row.model,
          provider: asProvider(row.provider),
        },
        count: parsed.length,
      });
    } catch (error) {
      console.error('[ai] parse-statement failed', error);
      const status =
        error && typeof error === 'object' && 'status' in error
          ? Number((error as { status: number }).status) || 500
          : 500;
      const message =
        error instanceof Error ? error.message : 'Unable to parse statement with AI.';
      return res.status(status).json({ ok: false, message });
    }
  });

  app.post('/api/ai/parse-invoice', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const body = req.body || {};
      const text = String(body.text || '').trim();
      const imageBase64 = body.imageBase64 ? String(body.imageBase64).replace(/^data:[^;]+;base64,/, '') : '';
      const imageMime = String(body.imageMime || body.mimeType || 'image/png').slice(0, 64);
      const fileName = String(body.fileName || '').slice(0, 256);
      const directionHint = String(body.direction || '').toLowerCase() === 'received' ? 'received' : 'paid';

      if (!text && !imageBase64) {
        return res.status(400).json({
          ok: false,
          message: 'Provide invoice text or an image to read.',
        });
      }

      const clippedText = text.slice(0, 120_000);
      if (imageBase64 && imageBase64.length > 5_500_000) {
        return res.status(400).json({ ok: false, message: 'Invoice image is too large for AI reading.' });
      }

      const pool = await getPool();
      const { row, apiKey, customInstructions } = await resolveFeatureModel(
        pool,
        user.id,
        'invoice_matching'
      );

      const system = buildInvoiceSystemPrompt(customInstructions);
      const userText = [
        fileName ? `File name: ${fileName}` : '',
        `The user indicated they ${directionHint === 'received' ? 'got paid' : 'paid this'}.`,
        clippedText
          ? `Invoice text:\n${clippedText}`
          : 'Read the attached invoice or receipt image.',
      ]
        .filter(Boolean)
        .join('\n\n');

      const raw = await completeWithProvider({
        provider: asProvider(row.provider),
        apiKey,
        model: String(row.model || ''),
        system,
        userText,
        imageBase64: imageBase64 || undefined,
        imageMime: imageBase64 ? imageMime : undefined,
      });

      const invoice = normalizeInvoicePayload(extractJsonObject(raw));
      if (!(invoice.total > 0) && !invoice.merchant && !invoice.date) {
        return res.status(422).json({
          ok: false,
          message: 'AI could not read the invoice total, date, or merchant.',
          invoice,
        });
      }
      return res.json({
        ok: true,
        invoice,
        model: {
          id: String(row.id),
          name: row.name,
          model: row.model,
          provider: asProvider(row.provider),
        },
      });
    } catch (error) {
      console.error('[ai] parse-invoice failed', error);
      const status =
        error && typeof error === 'object' && 'status' in error
          ? Number((error as { status: number }).status) || 500
          : 500;
      const message =
        error instanceof Error ? error.message : 'Unable to read invoice with AI.';
      return res.status(status).json({ ok: false, message });
    }
  });

  app.post('/api/ai/parse-cibil', requireAuth, async (req, res) => {
    try {
      const user = authUser(req);
      const body = req.body || {};
      const text = String(body.text || '').trim();
      const imageBase64 = body.imageBase64
        ? String(body.imageBase64).replace(/^data:[^;]+;base64,/, '')
        : '';
      const imageMime = String(body.imageMime || body.mimeType || 'image/png').slice(0, 64);
      const fileName = String(body.fileName || '').slice(0, 256);

      if (!text && !imageBase64) {
        return res.status(400).json({
          ok: false,
          message: 'Provide CIBIL report text or an image to parse.',
        });
      }

      const clippedText = text.slice(0, 120_000);
      if (imageBase64 && imageBase64.length > 5_500_000) {
        return res.status(400).json({ ok: false, message: 'Image is too large for AI parsing.' });
      }

      const pool = await getPool();
      const { row, apiKey, customInstructions } = await resolveFeatureModel(
        pool,
        user.id,
        'statement_parser'
      );

      const system = buildCibilSystemPrompt(customInstructions);
      const userText = [
        fileName ? `File name: ${fileName}` : '',
        clippedText
          ? `CIBIL / bureau report text:\n${clippedText}`
          : 'Extract the credit score and all bureau records visible in the attached report image.',
      ]
        .filter(Boolean)
        .join('\n\n');

      const raw = await completeWithProvider({
        provider: asProvider(row.provider),
        apiKey,
        model: String(row.model || ''),
        system,
        userText,
        imageBase64: imageBase64 || undefined,
        imageMime: imageBase64 ? imageMime : undefined,
      });

      const parsed = normalizeCibilPayload(extractJsonObject(raw));
      return res.json({
        ok: true,
        ...parsed,
        model: {
          id: String(row.id),
          name: row.name,
          model: row.model,
          provider: asProvider(row.provider),
        },
      });
    } catch (error) {
      console.error('[ai] parse-cibil failed', error);
      const status =
        error && typeof error === 'object' && 'status' in error
          ? Number((error as { status: number }).status) || 500
          : 500;
      const message =
        error instanceof Error ? error.message : 'Unable to parse CIBIL report with AI.';
      return res.status(status).json({ ok: false, message });
    }
  });
}
