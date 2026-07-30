/** @param {string | null | undefined} retryAfterHeader */
export function parseOpenAiRetryDelayMs(errorMessage, retryAfterHeader) {
  if (retryAfterHeader != null && String(retryAfterHeader).trim() !== '') {
    const sec = Number(retryAfterHeader);
    if (Number.isFinite(sec) && sec > 0) return Math.ceil(sec * 1000) + 150;
  }
  const m = String(errorMessage || '').match(/try again in ([\d.]+)\s*s/i);
  if (m) {
    const sec = Number(m[1]);
    if (Number.isFinite(sec) && sec > 0) return Math.ceil(sec * 1000) + 200;
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST to OpenAI chat/completions with retry on rate limits and transient server errors.
 * @param {string} url
 * @param {RequestInit} init
 * @param {{ maxRetries?: number }} [opts]
 * @returns {Promise<{ response: Response, json: Record<string, unknown> }>}
 */
export async function fetchOpenAiChatCompletions(url, init, opts = {}) {
  const maxRetries = Number.isFinite(opts.maxRetries) ? Math.max(0, opts.maxRetries) : 5;
  let lastJson = /** @type {Record<string, unknown>} */ ({});
  let lastResponse = /** @type {Response | null} */ (null);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const response = await fetch(url, init);
    const json = await response.json().catch(() => ({}));
    lastResponse = response;
    lastJson = json;

    if (response.ok) {
      return { response, json };
    }

    const errObj = json?.error && typeof json.error === 'object' ? json.error : null;
    const message = String(errObj?.message || json?.message || 'OpenAI request failed.');
    const isRateLimit =
      response.status === 429 || /rate limit reached/i.test(message) || /tokens per min/i.test(message);
    const isTransient = response.status >= 500 && response.status <= 599;

    if ((isRateLimit || isTransient) && attempt < maxRetries) {
      const delay =
        parseOpenAiRetryDelayMs(message, response.headers.get('retry-after')) ??
        Math.min(1500 * 2 ** attempt, 45000);
      await sleep(delay);
      continue;
    }

    return { response, json };
  }

  return { response: lastResponse, json: lastJson };
}

/** @param {Record<string, unknown>} json @param {number} status @param {string} fallback */
export function openAiErrorMessage(json, status, fallback) {
  const errObj = json?.error && typeof json.error === 'object' ? json.error : null;
  const message = String(errObj?.message || json?.message || fallback).trim();
  if (/rate limit reached/i.test(message) || status === 429) {
    return `${message} If this persists, switch agents to gpt-4o-mini, reduce concurrent runs, or raise your OpenAI TPM limit.`;
  }
  return message || fallback;
}
