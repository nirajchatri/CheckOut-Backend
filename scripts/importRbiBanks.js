/**
 * Parse RBI Banks in India page, align categories with app_master bank_category,
 * download logo images, and upsert into dbo.app_bank.
 *
 * Usage: node scripts/importRbiBanks.js
 */
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import sql from 'mssql';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(root, '.env'), quiet: true });
dotenv.config({ path: path.join(root, '../.env'), quiet: true });

const RBI_URL = 'https://www.rbi.org.in/commonman/english/scripts/banksinindia.aspx';
const LOGO_DIR = path.resolve(root, '../CheckOut-Frontend/public/bank-logos');
const ADMIN_LOGO_DIR = path.resolve(root, '../CheckOut-Admin/public/bank-logos');

const SECTION_RULES = [
  {
    test: (h) => h.includes('sbi') && h.includes('nationalised'),
    category: 'nationalised_banks',
    splitSbi: true,
  },
  {
    test: (h) => h.includes('domestic private'),
    category: 'private_sector_indian_banks',
  },
  {
    test: (h) => h.includes('list of private sector banks in india'),
    category: 'private_sector_indian_banks',
  },
  {
    test: (h) => h.includes('small finance'),
    category: 'private_sector_small_finance_banks',
  },
  {
    test: (h) => h.includes('payments bank'),
    category: 'private_sector_payments_banks',
  },
  {
    test: (h) => h.includes('local area'),
    category: 'private_sector_local_area_banks',
  },
  {
    test: (h) => h.includes('regional rural'),
    category: 'regional_rural_banks',
  },
  {
    test: (h) => h.includes('foreign'),
    category: 'private_sector_foreign_banks',
  },
  {
    test: (h) => h.includes('state co-operative') || h.includes('state cooperative'),
    category: 'cooperative_banks_state_cooperative_banks',
  },
];

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function normalizeName(raw) {
  return String(raw || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\*+$/g, '')
    .replace(/\s*\(Subsidiary of[^)]+\)\s*$/i, '')
    .replace(/\s*\(Wholly Owned[^)]+\)\s*$/i, '')
    .trim();
}

function bankKey(name) {
  return normalizeName(name)
    .toLowerCase()
    .replace(/[^a-z0-9& ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortNameFor(name) {
  const n = normalizeName(name)
    .replace(/\bLimited\b/gi, '')
    .replace(/\bLtd\.?\b/gi, '')
    .replace(/\bPLC\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return n.length <= 40 ? n : n.slice(0, 40).trim();
}

function isJunkName(name) {
  const n = bankKey(name);
  if (!n || n.length < 4) return true;
  if (['top', 'sr no', 'name of the bank', 'name of bank', 'sl no', 'name of the rrb'].includes(n)) return true;
  if (/^\d+$/.test(n)) return true;
  // Address leakage: too many commas / pincodes
  if (/\b\d{6}\b/.test(name) && name.length > 50) return true;
  if ((name.match(/,/g) || []).length >= 2 && name.length > 60) return true;
  return false;
}

function domainFromHref(href) {
  if (!href || !/^https?:\/\//i.test(href)) return '';
  try {
    const host = new URL(href).hostname.replace(/^www\./, '');
    if (!host || /rbi\.org|rbidocs/i.test(host)) return '';
    return host;
  } catch {
    return '';
  }
}

function logoUrlForDomain(domain) {
  if (!domain) return '';
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`;
}

function slugify(name) {
  return (
    bankKey(name)
      .replace(/&/g, 'and')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'bank'
  );
}

/**
 * Prefer the clean linked summary tables (bank.in websites).
 * Fall back to first-line of address cells for co-op banks.
 */
function parseRbiBanks(html) {
  const banks = [];
  const seen = new Set();

  function add(category, name, href = '') {
    const bankName = normalizeName(name);
    if (isJunkName(bankName)) return;
    // Require bank-ish token for most categories
    if (
      category !== 'regional_rural_banks' &&
      !/bank|n\.?a\.?|plc|limited|ltd|lab|gramin|grameen|grama|rural/i.test(bankName)
    ) {
      return;
    }
    let cat = category;
    if (category === 'nationalised_banks' && /^state bank of india$/i.test(bankName)) {
      cat = 'state_bank_of_india';
    }
    const key = bankKey(bankName);
    if (seen.has(key)) {
      // Enrich website if missing
      const prev = banks.find((b) => bankKey(b.bankName) === key);
      if (prev && !prev.website && href) {
        prev.website = href;
        prev.domain = domainFromHref(href) || prev.domain;
      }
      return;
    }
    seen.add(key);
    banks.push({
      bankName,
      shortName: shortNameFor(bankName),
      bankCategory: cat,
      website: href || '',
      domain: domainFromHref(href),
    });
  }

  // Find section title headers (colspan) and take content until next colspan header
  const headerRe =
    /<tr[^>]*class=["']?tableheader["']?[^>]*>\s*<th[^>]*(?:colspan|align=["']center["'])[^>]*>([\s\S]*?)<\/th>/gi;
  const headers = [];
  let hm;
  while ((hm = headerRe.exec(html))) {
    const title = stripTags(hm[1]).toLowerCase();
    if (!title || title === 'sr.no.' || title.startsWith('sr.') || title.startsWith('name of')) continue;
    if (title.length > 120) continue;
    headers.push({ title, index: hm.index, end: hm.index + hm[0].length });
  }

  for (let i = 0; i < headers.length; i++) {
    const { title, end } = headers[i];
    const nextStart = i + 1 < headers.length ? headers[i + 1].index : html.length;
    const body = html.slice(end, nextStart);
    const rule = SECTION_RULES.find((r) => r.test(title));
    if (!rule) continue;

    const linkRe = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    let linked = 0;
    while ((m = linkRe.exec(body))) {
      const href = m[1];
      const name = stripTags(m[2]);
      if (/rbi\.org|rbidocs|\.pdf/i.test(href)) continue;
      add(rule.category, name, href);
      linked += 1;
    }

    // Co-op / detailed tables without links: first line before <br>
    if (linked === 0 || rule.category === 'cooperative_banks_state_cooperative_banks') {
      const cellRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
      while ((m = cellRe.exec(body))) {
        const first = stripTags((m[1] || '').split(/<br\s*\/?>/i)[0] || '');
        if (!first || /^\d+\.?$/.test(first)) continue;
        if (first.length > 100) continue;
        add(rule.category, first);
      }
    }
  }

  return banks;
}

async function ensureSchema(pool) {
  await pool.request().query(`
    IF COL_LENGTH(N'dbo.app_bank', N'bank_category') IS NULL
    BEGIN
      ALTER TABLE dbo.app_bank ADD bank_category NVARCHAR(80) NULL;
    END
  `);
}

async function downloadLogo(domain, slug) {
  if (!domain) return '';
  fs.mkdirSync(LOGO_DIR, { recursive: true });
  fs.mkdirSync(ADMIN_LOGO_DIR, { recursive: true });
  const fileName = `${slug}.png`;
  const dest = path.join(LOGO_DIR, fileName);
  const adminDest = path.join(ADMIN_LOGO_DIR, fileName);
  const sources = [
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`,
    `https://logo.clearbit.com/${encodeURIComponent(domain)}`,
  ];
  for (const url of sources) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'CheckOutBankImport/1.0' },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) continue;
      const ctype = String(res.headers.get('content-type') || '');
      if (!ctype.includes('image') && !ctype.includes('octet-stream')) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 80) continue;
      fs.writeFileSync(dest, buf);
      fs.writeFileSync(adminDest, buf);
      return `/bank-logos/${fileName}`;
    } catch {
      /* next */
    }
  }
  return logoUrlForDomain(domain);
}

async function main() {
  console.log('Fetching RBI page…');
  const res = await fetch(RBI_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CheckOutBankImport/1.0)' },
  });
  if (!res.ok) throw new Error(`RBI fetch failed HTTP ${res.status}`);
  const html = await res.text();
  fs.writeFileSync(path.join(__dirname, 'rbi_banks_cache.html'), html);

  let banks = parseRbiBanks(html);
  banks = banks.sort((a, b) => {
    if (a.bankCategory !== b.bankCategory) return a.bankCategory.localeCompare(b.bankCategory);
    return a.bankName.localeCompare(b.bankName);
  });

  const byCat = {};
  for (const b of banks) byCat[b.bankCategory] = (byCat[b.bankCategory] || 0) + 1;
  console.log(`Parsed unique banks: ${banks.length}`);
  console.log('By category:', byCat);

  const cfg = {
    server: process.env.MSSQL_SERVER,
    port: Number(process.env.MSSQL_PORT || 1433),
    database: process.env.MSSQL_DATABASE || 'checkout',
    user: process.env.MSSQL_USER,
    password: String(process.env.MSSQL_PASSWORD || '').replace(/^"|"$/g, ''),
    options: {
      encrypt: process.env.MSSQL_ENCRYPT === 'true',
      trustServerCertificate: process.env.MSSQL_TRUST_SERVER_CERTIFICATE !== 'false',
    },
  };
  if (!cfg.server) throw new Error('MSSQL_SERVER not set');

  const pool = await sql.connect(cfg);
  await ensureSchema(pool);

  // Replace previous import with clean RBI set
  await pool.request().query(`DELETE FROM dbo.app_bank`);
  console.log('Cleared dbo.app_bank');

  let order = 1;
  let logosOk = 0;
  const popularKeys = new Set(
    [
      'state bank of india',
      'hdfc bank limited',
      'hdfc bank',
      'icici bank limited',
      'icici bank',
      'axis bank limited',
      'axis bank',
      'kotak mahindra bank limited',
      'kotak mahindra bank',
      'punjab national bank',
      'bank of baroda',
      'canara bank',
      'union bank of india',
      'bank of india',
      'indian bank',
      'airtel payments bank limited',
      'airtel payments bank',
      'india post payments bank limited',
      'india post payments bank',
    ].map(bankKey)
  );

  for (const b of banks) {
    const slug = slugify(b.bankName);
    process.stdout.write(`\r[${order}/${banks.length}] ${b.shortName.slice(0, 42).padEnd(42)}`);
    const imagePath = await downloadLogo(b.domain, slug);
    if (imagePath) logosOk += 1;
    const isPopular = popularKeys.has(bankKey(b.bankName)) ? 1 : 0;

    await pool
      .request()
      .input('bankName', sql.NVarChar, b.bankName)
      .input('shortName', sql.NVarChar, b.shortName)
      .input('imageUrl', sql.NVarChar(sql.MAX), imagePath || null)
      .input('bankCategory', sql.NVarChar, b.bankCategory)
      .input('isPopular', sql.Bit, isPopular)
      .input('orderNo', sql.Int, order).query(`
        INSERT INTO dbo.app_bank (bank_name, short_name, image_url, bank_category, is_popular, is_active, order_no)
        VALUES (@bankName, @shortName, @imageUrl, @bankCategory, @isPopular, 1, @orderNo)
      `);
    order += 1;
  }

  const count = await pool.request().query(`
    SELECT bank_category, COUNT(*) AS n FROM dbo.app_bank GROUP BY bank_category ORDER BY bank_category
  `);
  console.log(`\nDone. rows=${banks.length} logos=${logosOk}`);
  console.log(count.recordset);
  await pool.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
