const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/** @param {string} value */
export function isUserEmail(value) {
  return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(String(value ?? '').trim());
}

/** @param {string} text */
export function extractEmailsFromText(text) {
  const matches = String(text ?? '').match(EMAIL_RE) || [];
  return [...new Set(matches.map((e) => e.trim().toLowerCase()).filter(isUserEmail))];
}

/** @param {unknown} value */
export function collectEmailsFromParsedJson(value) {
  /** @type {string[]} */
  const out = [];

  /** @param {unknown} v */
  function walk(v) {
    if (typeof v === 'string') {
      if (isUserEmail(v)) out.push(v.trim().toLowerCase());
      return;
    }
    if (Array.isArray(v)) {
      if (v.length > 0 && v.every((item) => typeof item === 'string' && isUserEmail(item))) {
        v.forEach((item) => out.push(String(item).trim().toLowerCase()));
        return;
      }
      v.forEach((item) => walk(item));
      return;
    }
    if (v && typeof v === 'object') {
      for (const [key, val] of Object.entries(v)) {
        if (/email/i.test(key)) {
          if (typeof val === 'string' && isUserEmail(val)) {
            out.push(val.trim().toLowerCase());
          } else if (Array.isArray(val)) {
            val.forEach((item) => {
              if (typeof item === 'string' && isUserEmail(item)) out.push(item.trim().toLowerCase());
            });
          }
        } else {
          walk(val);
        }
      }
    }
  }

  walk(value);
  return [...new Set(out.filter(isUserEmail))];
}

/** @param {string} text @param {string} open @param {string} close */
function extractBalancedJson(text, open, close) {
  const start = text.indexOf(open);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth += 1;
    else if (text[i] === close) {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** @param {readonly unknown[]} records */
export function collectEmailsFromRecords(records) {
  if (!Array.isArray(records) || !records.length) return [];
  return collectEmailsFromParsedJson(records);
}

/** @param {unknown} record */
export function extractEmailFromRecord(record) {
  if (!record || typeof record !== 'object') return '';
  const o = record;
  for (const k of ['email', 'Email', 'user_email', 'userEmail', 'mail', 'address']) {
    const v = o[k];
    if (typeof v === 'string' && isUserEmail(v)) return v.trim().toLowerCase();
  }
  for (const v of Object.values(o)) {
    if (typeof v === 'string' && isUserEmail(v)) return v.trim().toLowerCase();
  }
  return '';
}

/** @param {unknown} record */
export function extractNameFromRecord(record) {
  if (!record || typeof record !== 'object') return '';
  const o = record;
  for (const k of ['name', 'full_name', 'fullName', 'first_name', 'firstName', 'display_name', 'displayName', 'user_name', 'username']) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/** @param {string} userMessage */
export function parseDataFeedJsonFromRunMessage(userMessage) {
  const raw = String(userMessage ?? '');
  const block = raw.match(/--- Data feed[\s\S]*?--- Workflow execution facts/i);
  if (!block) return null;
  const section = block[0];
  return extractBalancedJson(section, '[', ']') ?? extractBalancedJson(section, '{', '}');
}

/** @param {string} userMessage @param {readonly unknown[]} [dataFeedRecords] */
export function parseWorkflowEmailsFromRunMessage(userMessage, dataFeedRecords = []) {
  if (Array.isArray(dataFeedRecords) && dataFeedRecords.length) {
    const fromRecords = collectEmailsFromRecords(dataFeedRecords);
    if (fromRecords.length) return fromRecords;
  }

  const raw = String(userMessage ?? '');

  const dataFeedBlock = raw.match(
    /--- Data feed[\s\S]*?--- Workflow execution facts/i
  );
  if (dataFeedBlock) {
    const section = dataFeedBlock[0];
    const parsed =
      extractBalancedJson(section, '[', ']') ?? extractBalancedJson(section, '{', '}');
    if (parsed) {
      const fromJson = collectEmailsFromParsedJson(parsed);
      if (fromJson.length) return fromJson;
    }
    const fromText = extractEmailsFromText(section);
    if (fromText.length) return fromText;
  }

  const block = raw.match(/--- User emails from workflow[\s\S]*?--- Facts from workflow/i);
  if (block) {
    const fromBlock = extractEmailsFromText(block[0]);
    if (fromBlock.length) return fromBlock;
  }
  const facts = raw.match(/--- Facts from workflow execution[\s\S]*?--- Task ---/i);
  const haystack = facts ? facts[0] : raw;
  return extractEmailsFromText(haystack);
}

/** Extract target folder name from agent instructions / run message (no hardcoded defaults). */
export function parseFolderNameFromInstructions(text) {
  const raw = String(text ?? '');

  /** @param {string} value */
  const cleanName = (value) => {
    let name = String(value ?? '')
      .trim()
      .replace(/^["']|["']$/g, '')
      .replace(/\s+(?:and|then|if|where|to|for each|with)\s+.*$/i, '')
      .trim();
    if (name.length < 2 || name.length > 120) return null;
    return name;
  };

  const quotedPatterns = [
    /folder\s+(?:named|called|with\s+name)\s+["']([^"']+)["']/i,
    /(?:create|make|ensure)\s+(?:a\s+)?folder\s+(?:named|called)?\s*["']([^"']+)["']/i,
    /folder\s+["']([^"']+)["']/i,
    /(?:in|inside|within)\s+(?:the\s+)?folder\s+["']([^"']+)["']/i,
    /["']([^"']+)["']\s+folder/i,
  ];
  for (const pattern of quotedPatterns) {
    const m = raw.match(pattern);
    if (m?.[1]) {
      const name = cleanName(m[1]);
      if (name) return name;
    }
  }

  const unquotedPatterns = [
    /folder\s+(?:named|called)\s+[-–:]\s*([^\n.]+?)(?:\s*$|\s*[\n.]|(?:\s+and\b))/i,
    /folder\s+(?:named|called)\s+([A-Za-z0-9][A-Za-z0-9 _\-./]{1,120}?)(?:\s*$|\s*[\n.]|(?:\s+and\b))/i,
    /(?:create|make|ensure)\s+(?:a\s+)?folder\s+(?:named|called)\s+[-–:]?\s*([^\n.]+?)(?:\s*$|\s*[\n.]|(?:\s+and\b))/i,
    /(?:open|use|target)\s+(?:the\s+)?folder\s+[-–:]?\s*([^\n.]+?)(?:\s*$|\s*[\n.]|(?:\s+and\b))/i,
    /(?:in|inside|within)\s+(?:the\s+)?folder\s+[-–:]?\s*([^\n.]+?)(?:\s*$|\s*[\n.]|(?:\s+and\b))/i,
    /folder\s+name\s*[:=]\s*([^\n.]+?)(?:\s*$|\s*[\n.])/i,
  ];
  for (const pattern of unquotedPatterns) {
    const m = raw.match(pattern);
    if (m?.[1]) {
      const name = cleanName(m[1]);
      if (name) return name;
    }
  }

  return null;
}

/** @param {string} userMessage @param {readonly unknown[]} [dataFeedRecords] */
export function parseDisplayNameForEmail(userMessage, email, dataFeedRecords = []) {
  if (Array.isArray(dataFeedRecords) && dataFeedRecords.length) {
    const target = String(email ?? '').trim().toLowerCase();
    for (const record of dataFeedRecords) {
      const rowEmail = extractEmailFromRecord(record);
      if (rowEmail === target) return extractNameFromRecord(record);
    }
    return extractNameFromRecord(dataFeedRecords[0]);
  }
  const parsed = parseDataFeedJsonFromRunMessage(userMessage);
  if (!parsed) return '';
  const target = String(email ?? '').trim().toLowerCase();
  /** @param {unknown} row */
  function nameFromRow(row) {
    if (!row || typeof row !== 'object') return '';
    const o = row;
    for (const k of ['name', 'full_name', 'fullName', 'first_name', 'firstName', 'display_name', 'displayName', 'user_name', 'username']) {
      const v = o[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  }
  if (Array.isArray(parsed)) {
    for (const row of parsed) {
      if (!row || typeof row !== 'object') continue;
      const rowEmail = String(row.email ?? row.Email ?? row.user_email ?? '').trim().toLowerCase();
      if (rowEmail === target) return nameFromRow(row);
    }
    return nameFromRow(parsed[0]);
  }
  if (typeof parsed === 'object') return nameFromRow(parsed);
  return '';
}

/** Instructions ask to send mail / log to sheet — must use LLM + Gmail/Sheets MCP, not folder-create shortcut. */
export function instructionsNeedGmailOrSheetUpdate(systemPrompt, userMessage) {
  const lower = `${systemPrompt ?? ''}\n${userMessage ?? ''}`.toLowerCase();
  return (
    /gmail|send\s+(?:the\s+|an\s+)?email|compose|introduction email|mail mcp/.test(lower) ||
    /insert|append|add\s+(?:a\s+)?row|log.*sheet|update.*spreadsheet|email content|email sent date/.test(lower)
  );
}

/** Detect folder + email spreadsheet workflow from instructions + data feed. */
export function detectFolderEmailSheetAutomation(userMessage, systemPrompt, dataFeedRecords = []) {
  const combined = `${systemPrompt ?? ''}\n${userMessage ?? ''}`;
  const lower = combined.toLowerCase();
  if (instructionsNeedGmailOrSheetUpdate(systemPrompt, userMessage)) return null;
  const emails = parseWorkflowEmailsFromRunMessage(userMessage, dataFeedRecords);
  if (!emails.length) return null;
  if (!/folder/.test(lower)) return null;
  if (!/spreadsheet|excel|sheet/.test(lower)) return null;
  if (/create.*spreadsheet|if not.*create|no duplicate|don't create|do not create/.test(lower) === false && /send|compose|gmail/.test(lower)) {
    return null;
  }
  const folderName = parseFolderNameFromInstructions(combined);
  if (!folderName) return null;
  return { folderName, emails };
}

/** Gmail intro email + log row to user spreadsheet in Drive folder. */
export function detectGmailSheetLogWorkflow(userMessage, systemPrompt, dataFeedRecords = []) {
  const combined = `${systemPrompt ?? ''}\n${userMessage ?? ''}`;
  const lower = combined.toLowerCase();
  const emails = parseWorkflowEmailsFromRunMessage(userMessage, dataFeedRecords);
  if (!emails.length) return null;
  if (!/gmail|send.*email|compose.*email|introduction email|send the email|gmail mcp|email composer/.test(lower)) {
    return null;
  }
  const folderName = parseFolderNameFromInstructions(combined) || undefined;
  return { folderName, emails, dataFeedRecords: Array.isArray(dataFeedRecords) ? dataFeedRecords : [] };
}

/** @param {readonly string[]} emails */
export function formatWorkflowEmailsBlock(emails) {
  if (!emails.length) {
    return '(none found — connect a Data List with user emails on this workflow path, or add email fields in Data nodes)';
  }
  const lines = emails.map((e, i) => `${i + 1}. ${e}`);
  return [...lines, '', `Total: ${emails.length}`].join('\n');
}
