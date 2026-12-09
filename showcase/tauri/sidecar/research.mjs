// Instant structured readers for YouTube transcripts and Reddit discussion threads (zero external dependencies).

const YT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REDDIT_UA = 'JarvisDesktopResearch/0.2 (Windows; personal assistant)';
const RAW_YT_ID = /^[A-Za-z0-9_-]{11}$/;

/** Extract an 11-character YouTube video ID from a URL or raw ID, or null if unrecognized. */
export function parseYouTubeId(urlOrId) {
  const s = String(urlOrId ?? '').trim();
  if (!s) return null;
  if (RAW_YT_ID.test(s)) return s;
  let u;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.replace(/^\/+/, '').split('/')[0];
    return RAW_YT_ID.test(id) ? id : null;
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com') {
    const v = u.searchParams.get('v');
    if (v && RAW_YT_ID.test(v)) return v;
    const parts = u.pathname.replace(/^\/+/, '').split('/');
    if (['shorts', 'live', 'embed', 'v'].includes(parts[0]) && RAW_YT_ID.test(parts[1] ?? '')) {
      return parts[1];
    }
  }
  return null;
}

const fmtSec = (sec) => {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};

const parseTimestampSec = (ts) => {
  const parts = String(ts).split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
};

/** Extract the ytInitialPlayerResponse JSON object from YouTube watch HTML via balanced-brace scanning. */
function extractPlayerResponse(html) {
  const m = /ytInitialPlayerResponse\s*=\s*/.exec(html);
  if (!m) return null;
  const start = html.indexOf('{', m.index + m[0].length);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, i + 1)); }
        catch { return null; }
      }
    }
  }
  return null;
}

const parseChapters = (description) => {
  const out = [];
  for (const raw of String(description ?? '').split(/\r?\n/)) {
    const m = /^(\d{1,2}:\d{2}(?::\d{2})?)\s+[-–—]?\s*(.+)$/.exec(raw.trim());
    if (!m) continue;
    out.push({ time: m[1], seconds: parseTimestampSec(m[1]), title: m[2].trim() });
  }
  return out;
};

const pickCaptionTrack = (tracks, lang) => {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const norm = (s) => String(s ?? '').toLowerCase();
  const want = norm(lang || 'en');
  const matchLang = (t, code) => norm(t.languageCode) === code || norm(t.languageCode).startsWith(`${code}-`);
  const manual = tracks.filter((t) => t?.kind !== 'asr');
  const asr = tracks.filter((t) => t?.kind === 'asr');
  return manual.find((t) => matchLang(t, want))
    ?? manual.find((t) => matchLang(t, 'bn'))
    ?? manual.find((t) => matchLang(t, 'en'))
    ?? asr.find((t) => matchLang(t, want))
    ?? asr.find((t) => matchLang(t, 'bn'))
    ?? asr.find((t) => matchLang(t, 'en'))
    ?? manual[0]
    ?? tracks[0];
};

const decodeEntities = (s) => String(s ?? '')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));

function parseJson3Segments(json) {
  if (!Array.isArray(json?.events)) return [];
  const segs = [];
  for (const ev of json.events) {
    if (!Array.isArray(ev?.segs)) continue;
    const text = ev.segs.map((s) => s?.utf8 ?? '').join('').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    segs.push({ startSec: (Number(ev.tStartMs) || 0) / 1000, text });
  }
  return segs;
}

function parseXmlSegments(xml) {
  const segs = [];
  const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = re.exec(String(xml ?? ''))) !== null) {
    const startMatch = /\bstart="([^"]+)"/i.exec(m[1]);
    const startSec = startMatch ? Number(startMatch[1]) || 0 : 0;
    const raw = m[2].replace(/<[^>]+>/g, '');
    const text = decodeEntities(raw).replace(/\s+/g, ' ').trim();
    if (text) segs.push({ startSec, text });
  }
  return segs;
}

function groupSegments(segments, chunkSec = 30) {
  if (!segments.length) return '';
  const lines = [];
  let bucketStart = segments[0].startSec;
  let parts = [];
  for (const seg of segments) {
    if (parts.length && seg.startSec - bucketStart >= chunkSec) {
      lines.push(`[${fmtSec(bucketStart)}] ${parts.join(' ')}`);
      bucketStart = seg.startSec;
      parts = [];
    }
    parts.push(seg.text);
  }
  if (parts.length) lines.push(`[${fmtSec(bucketStart)}] ${parts.join(' ')}`);
  return lines.join('\n');
}

async function checkUrlGuard(url, guardUrl) {
  if (typeof guardUrl !== 'function') return;
  const blocked = await guardUrl(url);
  if (blocked) throw new Error(blocked);
}

/**
 * Fetch metadata, chapters, and timestamped captions from a YouTube video without DOM scrolling.
 */
export async function readYouTube(urlOrId, { lang = 'en', maxChars = 18000, fetchImpl = fetch, guardUrl = null } = {}) {
  const videoId = parseYouTubeId(urlOrId);
  if (!videoId) throw new Error('Invalid YouTube URL or video ID.');
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  await checkUrlGuard(watchUrl, guardUrl);

  const res = await fetchImpl(watchUrl, {
    headers: { 'User-Agent': YT_UA, 'Accept-Language': 'en-US,en;q=0.9,bn;q=0.8' },
  });
  if (!res?.ok) throw new Error(`Failed to fetch YouTube video (${res?.status ?? 'network error'}).`);
  const html = await res.text();
  const player = extractPlayerResponse(html);
  if (!player?.videoDetails) throw new Error('Could not find ytInitialPlayerResponse in YouTube page.');

  const details = player.videoDetails;
  const chapters = parseChapters(details.shortDescription);
  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const track = pickCaptionTrack(tracks, lang);

  let segments = [];
  if (track?.baseUrl) {
    const sep = track.baseUrl.includes('?') ? '&' : '?';
    const json3Url = `${track.baseUrl}${sep}fmt=json3`;
    await checkUrlGuard(json3Url, guardUrl);
    let gotJson = false;
    try {
      const jr = await fetchImpl(json3Url, { headers: { 'User-Agent': YT_UA } });
      if (jr?.ok) {
        const data = await jr.json();
        segments = parseJson3Segments(data);
        if (segments.length) gotJson = true;
      }
    } catch { /* fall back to XML below */ }
    if (!gotJson) {
      await checkUrlGuard(track.baseUrl, guardUrl);
      const xr = await fetchImpl(track.baseUrl, { headers: { 'User-Agent': YT_UA } });
      if (xr?.ok) {
        segments = parseXmlSegments(await xr.text());
      }
    }
  }

  const fullTranscript = groupSegments(segments);
  const cap = Math.max(200, Number(maxChars) || 18000);
  const truncated = fullTranscript.length > cap;
  const transcript = truncated ? fullTranscript.slice(0, cap) : fullTranscript;

  return {
    ok: true,
    videoId,
    url: watchUrl,
    title: String(details.title ?? ''),
    author: String(details.author ?? ''),
    durationSec: Number(details.lengthSeconds) || 0,
    chapters,
    language: track?.languageCode ?? null,
    transcript,
    truncated,
  };
}

function normalizeRedditUrl(input, maxDepth) {
  const s = String(input ?? '').trim();
  if (!s) throw new Error('A Reddit URL is required.');
  let u;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw new Error('Invalid Reddit URL.');
  }
  const host = u.hostname.toLowerCase();
  if (host === 'redd.it' || host === 'www.redd.it') {
    const id = u.pathname.replace(/^\/+/, '').split('/')[0];
    if (!id) throw new Error('Invalid redd.it short URL.');
    u = new URL(`https://www.reddit.com/comments/${id}`);
  } else if (!(host === 'reddit.com' || host.endsWith('.reddit.com'))) {
    throw new Error('URL must be a reddit.com or redd.it link.');
  }
  const sortParam = u.searchParams.get('sort');
  const sort = sortParam && /^(top|best|new|hot|controversial|old|qa)$/i.test(sortParam) ? sortParam.toLowerCase() : 'top';
  let basePath = u.pathname.replace(/\/+$/, '');
  if (!basePath.endsWith('.json')) basePath = `${basePath}.json`;
  const depth = Math.max(1, Math.min(8, Number(maxDepth) || 3));
  const normalized = new URL(`https://${u.hostname}${basePath}`);
  normalized.searchParams.set('limit', '60');
  normalized.searchParams.set('depth', String(depth));
  normalized.searchParams.set('sort', sort);
  return normalized.toString();
}

const clipText = (s, n) => {
  const t = String(s ?? '').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * Fetch and flatten a Reddit thread's post metadata and top comment consensus tree.
 */
export async function readReddit(url, { maxComments = 40, maxDepth = 3, maxChars = 16000, fetchImpl = fetch, guardUrl = null } = {}) {
  const depthCap = Math.max(1, Math.min(8, Number(maxDepth) || 3));
  const commentCap = Math.max(1, Math.min(100, Number(maxComments) || 40));
  const charCap = Math.max(400, Number(maxChars) || 16000);

  let jsonUrl = normalizeRedditUrl(url, depthCap);
  await checkUrlGuard(jsonUrl, guardUrl);

  const headers = { 'User-Agent': REDDIT_UA, 'Accept': 'application/json' };
  let res = await fetchImpl(jsonUrl, { headers });
  if ((res?.status === 403 || res?.status === 429) && !/^https:\/\/old\.reddit\.com\//i.test(jsonUrl)) {
    const parsed = new URL(jsonUrl);
    parsed.hostname = 'old.reddit.com';
    jsonUrl = parsed.toString();
    await checkUrlGuard(jsonUrl, guardUrl);
    res = await fetchImpl(jsonUrl, { headers });
  }
  if (!res?.ok) throw new Error(`Failed to fetch Reddit thread (${res?.status ?? 'network error'}).`);

  const data = await res.json();
  const post = data?.[0]?.data?.children?.[0]?.data;
  if (!post) throw new Error('Unexpected Reddit JSON payload.');

  const comments = [];
  const topChildren = [...(data?.[1]?.data?.children ?? [])].sort((a, b) => (b?.data?.score ?? 0) - (a?.data?.score ?? 0));

  function walk(children, depth) {
    if (!Array.isArray(children) || depth >= depthCap || comments.length >= commentCap) return;
    for (const item of children) {
      if (comments.length >= commentCap) break;
      if (item?.kind !== 't1' || !item.data) continue;
      const d = item.data;
      const author = String(d.author ?? '');
      const body = String(d.body ?? '').trim();
      if (author && author !== 'AutoModerator' && author !== '[deleted]' && body && !/^\[(deleted|removed)\]$/i.test(body)) {
        comments.push({
          depth,
          author,
          score: Number(d.score) || 0,
          body: clipText(body.replace(/\s+/g, ' '), 500),
        });
      }
      const replies = d.replies?.data?.children;
      if (Array.isArray(replies) && replies.length) walk(replies, depth + 1);
    }
  }
  walk(topChildren, 0);

  const selftext = clipText(post.selftext ?? '', 3000);
  const lines = [
    `r/${post.subreddit ?? 'reddit'} — ${post.title ?? ''}`,
    `Author: u/${post.author ?? 'unknown'} | Score: ${post.score ?? 0} (${Math.round((Number(post.upvote_ratio) || 0) * 100)}% upvoted) | Comments: ${post.num_comments ?? 0}`,
  ];
  if (selftext) lines.push('', selftext);
  if (comments.length) {
    lines.push('', 'Top Comments:');
    for (const c of comments) {
      const indent = '  '.repeat(c.depth);
      lines.push(`${indent}- [${c.score}] u/${c.author}: ${c.body}`);
    }
  }
  const formatted = clipText(lines.join('\n'), charCap);

  return {
    ok: true,
    subreddit: String(post.subreddit ?? ''),
    title: String(post.title ?? ''),
    author: String(post.author ?? ''),
    score: Number(post.score) || 0,
    upvoteRatio: Number(post.upvote_ratio) || 0,
    numComments: Number(post.num_comments) || 0,
    selftext,
    url: String(post.url ?? url),
    createdUtc: Number(post.created_utc) || 0,
    comments,
    formatted,
  };
}
