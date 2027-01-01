import type { Express, Request, Response } from 'express';
import { GoogleGenAI, Type } from '@google/genai';
import { registerAuthRoutes } from './auth.js';
import { registerAppMenuRoutes } from './appMenus.js';
import { registerBanksAccountsRoutes } from './appBanksAccounts.js';
import { registerVehicleRoutes } from './vehicles.js';
import { registerAccountGroupRoutes } from './accountGroups.js';
import { ensureNotificationDevicesTable, ensureNotificationsTable, registerNotificationRoutes } from './notifications.js';
import { startNotificationJobs } from './notificationJobs.js';
import { registerAlertRoutes } from './alerts.js';
import { registerAppearanceRoutes } from './appearance.js';
import { registerPlacesRoutes } from './places.js';
import { registerTagRoutes } from './tags.js';
import { registerPayeeRoutes } from './payees.js';
import { registerCategoryRoutes } from './categories.js';
import { registerCurrencyRoutes } from './currencies.js';
import { registerUserSettingsRoutes } from './userSettings.js';
import { registerSharingRoutes } from './sharing.js';
import { registerBackupRoutes } from './backup.js';
import { registerAiSettingsRoutes } from './aiSettings.js';
import { completeConfiguredChat, registerAiParseRoutes } from './aiParse.js';
import { registerTransactionRoutes } from './transactions.js';
import { registerTrackerRoutes } from './trackers.js';
import { registerBudgetRoutes } from './budgets.js';
import { registerGoalRoutes } from './goals.js';
import { registerLoanRoutes } from './loans.js';
import { registerTransactionGroupRoutes } from './transactionGroups.js';
import { registerCibilReportRoutes } from './cibilReports.js';
import { registerInvestmentRoutes } from './investments.js';
import { registerPaymentRoutes } from './payments.js';
import { registerHelpRoutes } from './helpContent.js';
import { requireAuth, withProfileScope, type AuthUser } from './auth.js';
import { ensureAuthTables, getPool } from './db.js';
import { registerSyncRoutes } from './sync.js';
import { ensureScaleSchema, runRetention } from './scaleSchema.js';
import { deleteChatFile, mergeAndWriteChat, readChatFile } from './chatSync.js';

const MODEL_NAME = 'gemini-4-hydrogen';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function handleApiError(res: Response, err: unknown) {
  const message = err instanceof Error ? err.message : 'Unexpected server error';
  const lower = message.toLowerCase();
  if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('not configured')) {
    return res.status(403).json({
      error: 'Gemini API key is missing or invalid. Please check Settings > Secrets.',
      details: message,
    });
  }
  if (lower.includes('resource_exhausted') || lower.includes('429')) {
    return res.status(429).json({
      error: 'API rate limit reached. Please wait a moment and try again.',
      details: message,
    });
  }
  return res.status(500).json({
    error: 'Failed to process financial analysis request.',
    details: message,
  });
}

/** Personal-finance app APIs and MSSQL access, previously hosted in CheckOut-Frontend. */
export function registerFinanceAppRoutes(app: Express) {
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  registerAuthRoutes(app);
  registerAppMenuRoutes(app);
  registerBanksAccountsRoutes(app);
  registerVehicleRoutes(app);
  registerAccountGroupRoutes(app);
  registerNotificationRoutes(app);
  registerAlertRoutes(app);
  registerAppearanceRoutes(app);
  registerPlacesRoutes(app);
  registerTagRoutes(app);
  registerPayeeRoutes(app);
  registerCategoryRoutes(app);
  registerCurrencyRoutes(app);
  registerUserSettingsRoutes(app);
  registerSharingRoutes(app);
  registerBackupRoutes(app);
  registerAiSettingsRoutes(app);
  registerAiParseRoutes(app);
  registerTransactionRoutes(app);
  registerTrackerRoutes(app);
  registerBudgetRoutes(app);
  registerGoalRoutes(app);
  registerLoanRoutes(app);
  registerTransactionGroupRoutes(app);
  registerCibilReportRoutes(app);
  registerInvestmentRoutes(app);
  registerPaymentRoutes(app);
  registerHelpRoutes(app);
  registerSyncRoutes(app);

  void getPool()
    .then(async (pool) => {
      await ensureAuthTables(pool);
      await ensureScaleSchema(pool);
      await ensureNotificationsTable(pool);
      await ensureNotificationDevicesTable(pool);
      await runRetention(pool);
      startNotificationJobs();
    })
    .catch((error) => {
      console.error('[scale] startup migration failed', error);
    });

  app.get('/api/finance/health', async (_req: Request, res: Response) => {
    try {
      const pool = await getPool();
      await ensureAuthTables(pool);
      const db = await pool.request().query('SELECT DB_NAME() AS db');
      res.json({
        ok: true,
        database: db.recordset?.[0]?.db || null,
        readReplica: Boolean(String(process.env.MSSQL_READ_SERVER || '').trim()),
        redisSessions: Boolean(String(process.env.REDIS_URL || '').trim()),
        blobRoot: Boolean(String(process.env.BLOB_ROOT || '').trim()) || true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Database unavailable';
      res.status(503).json({ ok: false, message });
    }
  });

  app.get('/api/agent/chat-sync', requireAuth, async (req: Request, res: Response) => {
    try {
      const user = withProfileScope((req as Request & { authUser: AuthUser }).authUser);
      const stored = await readChatFile(user.id);
      return res.json({ ok: true, messages: stored.messages, updatedAt: stored.updatedAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load chat.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.put('/api/agent/chat-sync', requireAuth, async (req: Request, res: Response) => {
    try {
      const user = withProfileScope((req as Request & { authUser: AuthUser }).authUser);
      const body = req.body as { messages?: unknown; replace?: unknown };
      if (body?.replace === true) {
        await deleteChatFile(user.id);
        const stored = await mergeAndWriteChat(user.id, body.messages);
        return res.json({ ok: true, messages: stored.messages, updatedAt: stored.updatedAt });
      }
      const stored = await mergeAndWriteChat(user.id, body?.messages);
      return res.json({ ok: true, messages: stored.messages, updatedAt: stored.updatedAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save chat.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.delete('/api/agent/chat-sync', requireAuth, async (req: Request, res: Response) => {
    try {
      const user = withProfileScope((req as Request & { authUser: AuthUser }).authUser);
      await deleteChatFile(user.id);
      return res.json({ ok: true, messages: [], updatedAt: '' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to clear chat.';
      return res.status(500).json({ ok: false, message });
    }
  });

  app.post('/api/agent/chat', requireAuth, async (req: Request, res: Response) => {
    try {
      const user = withProfileScope((req as Request & { authUser: AuthUser }).authUser);
      const { message, language, icp, history, financialSnapshot, webSearch } = req.body as {
        message?: string;
        language?: string;
        icp?: 'personal' | 'business';
        history?: Array<{ role: 'user' | 'assistant'; content: string }>;
        financialSnapshot?: Record<string, unknown>;
        webSearch?: boolean;
      };

      if (!message || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: 'Message is required.' });
      }

      const targetLanguage = language?.trim() || 'English';
      const activeIcp = icp === 'business' ? 'business' : 'personal';
      const knowPerksContext =
        /Know your perks for my credit card/i.test(message) ||
        /Tell me the latest/i.test(message) ||
        (Array.isArray(history) &&
          history.some((h) => /Know your perks for my credit card/i.test(String(h?.content || ''))));
      const useWebSearch = webSearch === true || knowPerksContext;

      const personaLine =
        activeIcp === 'business'
          ? `You are Nia, the CheckOut.pe financial agent for business. You are a trusted multilingual commercial finance advisor helping MSMEs, startups, and companies manage working capital, expense policies, GST Input Tax Credit (ITC), corporate cards, and institutional lending. If you introduce yourself, say you are Nia, the user's financial agent.`
          : `You are Nia, the CheckOut.pe financial agent. You are a trusted multilingual personal banking, credit, expense, and wealth advisor connecting individuals with banks and NBFCs. If you introduce yourself, say you are Nia, the user's financial agent.`;

      const groundingLine =
        activeIcp === 'business'
          ? `Ground your advice in the business's live financial profile below (treasury runway, GST ITC eligibility, department expense budgets, commercial bureau rank/score, working capital OD vs invoice discounting APRs, SaaS/vendor leaks, and corporate card FX savings). Give concrete INR savings and liquidity recommendations.`
          : `Ground your advice in the customer's live financial profile below (monthly cashflow, household expense budgets, CIBIL score & credit utilization, bank/NBFC APR comparisons, EMI repayment prioritization, and tax-saving investments). Give concrete rupee-denominated savings steps and honest eligibility guidance.`;

      const webLine = useWebSearch
        ? `Use the latest publicly available information for this exact credit card and bank in India. Prefer official issuer pages / MITC. Be specific to the chosen topic only. If uncertain, say so and give best-known current details.`
        : '';

      const dataRules = [
        `DATA RULES (mandatory):`,
        `- For card balances, utilised amount, credit limit, utilization %, available credit, and last-30-day spending: use ONLY numbers from financialSnapshot.liveAccounts (creditCards / creditTotals / spendingLast30d*). Quote those exact figures.`,
        `- Use only live data from financialSnapshot.liveAccounts, financialSnapshot.activeSubscriptions, and financialSnapshot.recentExpenses. Never invent balances, scores, subscriptions, expenses, loans, or income.`,
        `- If financialSnapshot.activeSubscriptions is missing or empty, and the user asks about subscriptions, say exactly that there is no subscription. Do not invent FitClub, StreamMax, Netflix, or any other plan.`,
        `- If creditOrCommercialScore or liveAccounts.creditScore is missing, say the CIBIL score is not recorded. Never assume 712 or any other demo score.`,
        `- Do not invent APR, monthly interest, or GST unless that exact field exists in the snapshot; if missing, say APR is not recorded in CheckOut and skip interest math.`,
        `- When discussing a named card, match it to liveAccounts.creditCards by name and report its utilisedINR, creditLimitINR, utilizationPct, and spendingLast30d if available.`,
      ].join('\n');

      const systemInstruction = [
        personaLine,
        `CRITICAL LANGUAGE RULE: Respond strictly and naturally in ${targetLanguage}. Use the native script for ${targetLanguage} (e.g., Devanagari for Hindi/Marathi, Tamil script for Tamil, Telugu script for Telugu, Bengali script for Bengali, Gujarati script for Gujarati, Kannada script for Kannada) while keeping financial terms (like CIBIL, GST, ITC, OD, EMI, APR, FD, SIP, NBFC) clear and easy to understand.`,
        groundingLine,
        dataRules,
        webLine,
        `Keep responses crisp, in short paragraphs, under 220 words unless a detailed breakdown is requested.`,
        `Write in paragraph mode. Use plain sentences. Put each key pointer on its own line, numbered or bulleted, and mark that pointer in bold with **double asterisks**. Follow each pointer with a short paragraph. Do not use markdown tables, pipe characters, separator lines, or code fences.`,
        `${activeIcp === 'business' ? 'Business' : 'Customer'} Live Financial Snapshot: ${JSON.stringify(financialSnapshot ?? {})}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const recentHistory = Array.isArray(history)
        ? history
            .slice(-6)
            .map((h) => `${h.role === 'user' ? (activeIcp === 'business' ? 'Founder/Finance' : 'Customer') : 'Advisor'}: ${h.content}`)
            .join('\n')
        : '';

      const prompt = recentHistory
        ? `Previous conversation:\n${recentHistory}\n\nCustomer's new question: ${message.trim()}`
        : message.trim();

      try {
        const { reply, modelLabel } = await completeConfiguredChat({
          userId: user.id,
          featureId: 'agent_chat',
          system: systemInstruction,
          userText: prompt,
        });
        if (!reply) {
          return res.status(502).json({ error: 'Received an empty response from the advisor.' });
        }
        return res.json({ reply, language: targetLanguage, model: modelLabel });
      } catch (settingsErr) {
        const status = (settingsErr as { status?: number })?.status;
        if (status && status !== 400) throw settingsErr;
        if (!process.env.GEMINI_API_KEY) throw settingsErr;

        const ai = getGeminiClient();
        const response = await ai.models.generateContent({
          model: MODEL_NAME,
          contents: prompt,
          config: {
            systemInstruction,
            ...(useWebSearch ? { tools: [{ googleSearch: {} }] } : {}),
          },
        });
        const reply = response.text?.trim();
        if (!reply) {
          return res.status(502).json({ error: 'Received an empty response from the advisor.' });
        }
        return res.json({ reply, language: targetLanguage, model: MODEL_NAME });
      }
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  app.post('/api/agent/analyze-statement', async (req: Request, res: Response) => {
    try {
      const { statementText, language, bankName, icp } = req.body as {
        statementText?: string;
        language?: string;
        bankName?: string;
        icp?: 'personal' | 'business';
      };

      if (!statementText || typeof statementText !== 'string' || statementText.trim().length < 20) {
        return res.status(400).json({ error: 'Please provide bank statement text or CSV rows to analyze.' });
      }

      const targetLanguage = language?.trim() || 'English';
      const activeIcp = icp === 'business' ? 'business' : 'personal';
      const ai = getGeminiClient();

      const prompt = [
        `Analyze the following ${activeIcp === 'business' ? 'business current account' : 'personal bank'} statement${bankName ? ` from ${bankName}` : ''}.`,
        activeIcp === 'business'
          ? `Identify recurring SaaS/software licenses, duplicate vendor/cloud retainers, forex markups, OD interest/bank penalty charges, high-cost working capital outflows, and unoptimized operating cash leaks.`
          : `Identify recurring subscriptions, duplicate services, bank penalty/overdraft charges, high-interest EMI outflows, and discretionary cash leaks.`,
        `Return the narrative, recommendations, and action steps written clearly in ${targetLanguage}.`,
        `Amounts should be numeric values in INR.`,
        `\nBank Statement Data:\n${statementText.slice(0, 12000)}`,
      ].join('\n');

      const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents: prompt,
        config: {
          systemInstruction: `You are an expert ${activeIcp === 'business' ? 'corporate treasury and current-account auditor' : 'personal bank statement auditor and cash-flow optimizer'}. Respond accurately in JSON matching the schema, with all human-readable descriptions in ${targetLanguage}.`,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              totalInflow: { type: Type.NUMBER },
              totalOutflow: { type: Type.NUMBER },
              netSavings: { type: Type.NUMBER },
              savingsRatePct: { type: Type.NUMBER },
              monthlyLeakTotal: { type: Type.NUMBER },
              narrative: { type: Type.STRING },
              subscriptions: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING },
                    category: { type: Type.STRING },
                    monthlyCost: { type: Type.NUMBER },
                    annualCost: { type: Type.NUMBER },
                    status: { type: Type.STRING },
                    recommendation: { type: Type.STRING },
                  },
                },
              },
              cashLeaks: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    monthlyWaste: { type: Type.NUMBER },
                    reason: { type: Type.STRING },
                    actionStep: { type: Type.STRING },
                  },
                },
              },
            },
          },
        },
      });

      const raw = (response.text ?? '{}').trim();
      const parsed = JSON.parse(raw);
      return res.json({ analysis: parsed, language: targetLanguage });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  app.post('/api/agent/explain-product', async (req: Request, res: Response) => {
    try {
      const { productType, productName, details, language, creditScore, icp } = req.body as {
        productType?: string;
        productName?: string;
        details?: string;
        language?: string;
        creditScore?: number;
        icp?: 'personal' | 'business';
      };

      if (!productName) {
        return res.status(400).json({ error: 'Product name is required.' });
      }

      const targetLanguage = language?.trim() || 'English';
      const activeIcp = icp === 'business' ? 'business' : 'personal';
      const ai = getGeminiClient();

      const scoreText =
        typeof creditScore === 'number' && Number.isFinite(creditScore) && creditScore >= 300
          ? String(creditScore)
          : 'not recorded';
      const profileContext =
        activeIcp === 'business'
          ? `a business account whose commercial credit score / rating is ${scoreText}`
          : `a personal customer whose CIBIL credit score is ${scoreText}`;

      const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents: `Explain this ${productType || 'financial product'} ("${productName}") for ${profileContext}. Details: ${details ?? 'Standard terms'}. Cover: 1) How it works in simple everyday words, 2) Key benefits and hidden costs/lock-in${activeIcp === 'business' ? '/GST or collateral rules' : ''} to watch out for, 3) Whether it fits their profile right now and next smart step.`,
        config: {
          systemInstruction: `You are CheckOut.pe Multilingual ${activeIcp === 'business' ? 'Corporate Treasury &' : ''} Product Educator. Write strictly in ${targetLanguage} using clear everyday examples, zero confusing jargon, and concise bullet points under 180 words.`,
        },
      });

      const explanation = response.text?.trim();
      if (!explanation) {
        return res.status(502).json({ error: 'Unable to generate explanation.' });
      }

      return res.json({ explanation, language: targetLanguage });
    } catch (err) {
      return handleApiError(res, err);
    }
  });
}
