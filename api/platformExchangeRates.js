const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'GBP', 'INR', 'AUD', 'CAD', 'JPY', 'AED', 'SGD'];
const CACHE_TTL_MS = 60 * 60 * 1000;

let cache = {
  rates: { USD: 1 },
  fetchedAt: 0,
};

function normalizeRates(raw) {
  const rates = { USD: 1 };
  for (const code of SUPPORTED_CURRENCIES) {
    if (code === 'USD') continue;
    const value = raw?.[code];
    rates[code] =
      value != null && Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
  }
  return rates;
}

async function fetchFrankfurterRates() {
  const targets = SUPPORTED_CURRENCIES.filter((c) => c !== 'USD').join(',');
  const url = `https://api.frankfurter.app/latest?from=USD&to=${targets}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Frankfurter returned HTTP ${res.status}`);
  }
  const data = await res.json();
  return normalizeRates({ USD: 1, ...(data?.rates || {}) });
}

async function fetchOpenErApiRates() {
  const res = await fetch('https://open.er-api.com/v6/latest/USD');
  if (!res.ok) {
    throw new Error(`open.er-api.com returned HTTP ${res.status}`);
  }
  const data = await res.json();
  if (data?.result !== 'success' || !data?.rates) {
    throw new Error('open.er-api.com returned an invalid payload');
  }
  return normalizeRates(data.rates);
}

function mergeRates(primary, fallback) {
  const merged = { USD: 1 };
  for (const code of SUPPORTED_CURRENCIES) {
    if (code === 'USD') continue;
    merged[code] = primary?.[code] ?? fallback?.[code] ?? null;
  }
  return merged;
}

async function fetchRatesFromProvider() {
  let frankfurter = null;
  let openEr = null;

  try {
    frankfurter = await fetchFrankfurterRates();
  } catch {
    /* try fallback provider */
  }

  const missing = SUPPORTED_CURRENCIES.filter(
    (code) => code !== 'USD' && (!frankfurter?.[code] || frankfurter[code] <= 0)
  );

  if (missing.length > 0) {
    try {
      openEr = await fetchOpenErApiRates();
    } catch {
      /* use whatever we have */
    }
  }

  if (frankfurter && openEr) {
    return mergeRates(frankfurter, openEr);
  }
  if (frankfurter) return frankfurter;
  if (openEr) return openEr;
  throw new Error('Unable to load exchange rates from any provider.');
}

async function getCachedRates() {
  const now = Date.now();
  if (cache.fetchedAt && now - cache.fetchedAt < CACHE_TTL_MS && cache.rates?.USD === 1) {
    return cache;
  }
  const rates = await fetchRatesFromProvider();
  cache = { rates, fetchedAt: now };
  return cache;
}

/** GET /api/platform/exchange-rates — USD-base FX rates for pricing display */
export const getPlatformExchangeRates = async (_req, res) => {
  try {
    const { rates, fetchedAt } = await getCachedRates();
    return res.json({
      ok: true,
      base: 'USD',
      rates,
      fetchedAt,
      currencies: SUPPORTED_CURRENCIES,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load exchange rates.';
    if (cache.fetchedAt && cache.rates) {
      return res.json({
        ok: true,
        base: 'USD',
        rates: cache.rates,
        fetchedAt: cache.fetchedAt,
        currencies: SUPPORTED_CURRENCIES,
        stale: true,
        message: 'Showing last known exchange rates.',
      });
    }
    return res.status(503).json({ ok: false, message });
  }
};
