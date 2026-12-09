/**
 * TinyFish Search API client (`https://api.search.tinyfish.ai`).
 * Uses `X-API-Key` authentication, checks outbound URLs via optional `guardUrl` (`safety.mjs`),
 * deduplicates and filters results, and never leaks the API key into errors or logs.
 */

export const TINYFISH_SEARCH_URL = 'https://api.search.tinyfish.ai';
export const TINYFISH_TIMEOUT_MS = 12_000;
export const TIME_RANGE_MINUTES = {
  day: 1440,
  week: 10_080,
  month: 43_200,
  year: 525_600,
};

/** Validates that a pasted or loaded TinyFish API key uses printable non-whitespace ASCII characters. */
export function isValidTinyfishKey(key) {
  const s = typeof key === 'string' ? key.trim() : '';
  return /^[\x21-\x7e]{8,512}$/.test(s);
}

/** Strips scheme, path, wildcard, and `www.` prefix to normalize a domain rule or URL hostname. */
export function normalizeHost(domain) {
  return String(domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/^\*\./, '')
    .replace(/^www\./, '');
}

/** Returns true when `host` equals `domain` or is a subdomain of `domain`. */
export function hostMatches(host, domain) {
  const h = normalizeHost(host);
  const d = normalizeHost(domain);
  return !!h && !!d && (h === d || h.endsWith(`.${d}`));
}

/** Builds the TinyFish Search GET URL with clamped `max_results` and optional domain/recency filters. */
export function buildTinyfishSearchUrl({ query, maxResults = 5, includeDomains = [], excludeDomains = [], timeRange } = {}) {
  const q = String(query ?? '').trim();
  const limit = Math.min(Math.max(1, Number(maxResults) || 5), 20);
  const u = new URL(TINYFISH_SEARCH_URL);
  u.searchParams.set('query', q);
  u.searchParams.set('max_results', String(limit));
  const inc = (Array.isArray(includeDomains) ? includeDomains : []).map(normalizeHost).filter(Boolean);
  const exc = (Array.isArray(excludeDomains) ? excludeDomains : []).map(normalizeHost).filter(Boolean);
  if (inc.length) u.searchParams.set('include_domains', inc.join(','));
  if (exc.length) u.searchParams.set('exclude_domains', exc.join(','));
  const mins = timeRange ? TIME_RANGE_MINUTES[timeRange] : undefined;
  if (mins) u.searchParams.set('recency_minutes', String(mins));
  return u.toString();
}

function normalizeResultUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

function cleanSnippet(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > 500 ? `${s.slice(0, 497)}...` : s;
}

function filterFooter({ includeDomains = [], excludeDomains = [], timeRange } = {}) {
  const parts = [];
  if (includeDomains.length) parts.push(`site:${includeDomains.join(',')}`);
  if (excludeDomains.length) parts.push(`-site:${excludeDomains.join(',')}`);
  if (timeRange) parts.push(`past ${timeRange}`);
  return parts.length ? ` · ${parts.join(' · ')}` : '';
}

/** Filters, deduplicates, slices, and formats raw TinyFish search entries as ranked Markdown. */
export function filterAndFormatTinyfishResults({ query, rawResults = [], maxResults = 5, includeDomains = [], excludeDomains = [], timeRange } = {}) {
  const q = String(query ?? '').trim();
  const limit = Math.min(Math.max(1, Number(maxResults) || 5), 20);
  const inc = (Array.isArray(includeDomains) ? includeDomains : []).map(normalizeHost).filter(Boolean);
  const exc = (Array.isArray(excludeDomains) ? excludeDomains : []).map(normalizeHost).filter(Boolean);
  const seen = new Set();
  const kept = [];

  for (const item of Array.isArray(rawResults) ? rawResults : []) {
    const parsed = normalizeResultUrl(item?.url);
    if (!parsed) continue;
    const title = String(item?.title ?? '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const host = parsed.hostname;
    if (inc.length && !inc.some((d) => hostMatches(host, d))) continue;
    if (exc.length && exc.some((d) => hostMatches(host, d))) continue;
    const canon = parsed.href;
    if (seen.has(canon)) continue;
    seen.add(canon);
    kept.push({
      title,
      url: canon,
      date: typeof item?.date === 'string' ? item.date.replace(/\s+/g, ' ').trim() : '',
      snippet: cleanSnippet(item?.snippet ?? ''),
    });
    if (kept.length >= limit) break;
  }

  const footer = filterFooter({ includeDomains: inc, excludeDomains: exc, timeRange });
  if (!kept.length) {
    return {
      text: `No search results found for: "${q}".`,
      count: 0,
      results: [],
    };
  }

  let out = `Web search results for: "${q}"\n\n`;
  for (let i = 0; i < kept.length; i++) {
    const r = kept[i];
    out += `${i + 1}. [${r.title}](${r.url})\n`;
    const prefix = r.date ? `[${r.date}] ` : '';
    if (prefix || r.snippet) out += `   ${prefix}${r.snippet}\n`;
    out += '\n';
  }
  out += `(${kept.length} results from TinyFish${footer})`;
  return { text: out, count: kept.length, results: kept };
}

function mapHttpError(status) {
  if (status === 401 || status === 403) return new Error('TinyFish rejected the API key');
  if (status === 402) return new Error('TinyFish account has insufficient credits');
  if (status === 429) return new Error('TinyFish rate limit exceeded');
  return new Error(`TinyFish search failed with HTTP ${status}`);
}

/** Queries TinyFish Search API and returns filtered, Markdown-formatted search results. */
export async function searchTinyfish({ query, maxResults = 5, includeDomains = [], excludeDomains = [], timeRange, apiKey, signal, fetchImpl = fetch, guardUrl = null } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('Search query must not be empty');
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) throw new Error('TinyFish API key is missing');

  const url = buildTinyfishSearchUrl({ query: q, maxResults, includeDomains, excludeDomains, timeRange });
  if (typeof guardUrl === 'function') {
    const blocked = await guardUrl(url);
    if (blocked) throw new Error(String(blocked));
  }

  const timeout = AbortSignal.timeout(TINYFISH_TIMEOUT_MS);
  const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { 'X-API-Key': key, Accept: 'application/json' },
    signal: reqSignal,
  });
  if (!res.ok) throw mapHttpError(res.status);

  const data = await res.json();
  const formatted = filterAndFormatTinyfishResults({
    query: q,
    rawResults: data?.results,
    maxResults,
    includeDomains,
    excludeDomains,
    timeRange,
  });
  return { ...formatted, engine: 'tinyfish' };
}

/** Verifies whether a candidate TinyFish API key works against the search endpoint. */
export async function probeTinyfishKey(apiKey, { fetchImpl = fetch, guardUrl = null } = {}) {
  if (!isValidTinyfishKey(apiKey)) return { ok: false, reason: 'format' };
  const key = String(apiKey).trim();
  const url = `${TINYFISH_SEARCH_URL}?query=test&max_results=1`;
  try {
    if (typeof guardUrl === 'function') {
      const blocked = await guardUrl(url);
      if (blocked) return { ok: false, reason: 'reach' };
    }
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { 'X-API-Key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'key' };
    if (res.status === 402) return { ok: false, reason: 'credits' };
    if (!res.ok) return { ok: false, reason: 'reach' };
    const data = await res.json();
    if (!data || !Array.isArray(data.results)) return { ok: false, reason: 'reach' };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'reach' };
  }
}
