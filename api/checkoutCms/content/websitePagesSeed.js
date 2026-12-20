import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

let cached = null;

export function getWebsitePagesSeed() {
  if (cached) return cached;
  const raw = readFileSync(join(__dirname, 'websitePagesSeed.json'), 'utf8');
  cached = JSON.parse(raw);
  return cached;
}

export function getSeedPageBySlug(slug) {
  const { pages } = getWebsitePagesSeed();
  return (pages || []).find((p) => p.slug === slug) || null;
}

export function getAllSeedFaqs() {
  return getWebsitePagesSeed().allFaqs || [];
}
