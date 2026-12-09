// Step 2: research.mjs tests — YouTube transcript/chapters and Reddit comment consensus (mocked fetch, offline).
import assert from 'node:assert/strict';
import { parseYouTubeId, readReddit, readYouTube } from '../research.mjs';

// ---------- parseYouTubeId ----------
assert.equal(parseYouTubeId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.equal(parseYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s'), 'dQw4w9WgXcQ');
assert.equal(parseYouTubeId('https://youtu.be/abcDEF12345?si=xyz'), 'abcDEF12345');
assert.equal(parseYouTubeId('https://www.youtube.com/shorts/shortID_901'), 'shortID_901');
assert.equal(parseYouTubeId('https://www.youtube.com/live/live_id_123'), 'live_id_123');
assert.equal(parseYouTubeId('not-a-valid-id'), null);

// ---------- readYouTube (chapters, json3, maxChars) ----------
{
  const player = {
    videoDetails: {
      videoId: 'dQw4w9WgXcQ',
      title: 'Step 2 Demo Video',
      author: 'Jarvis Lab',
      lengthSeconds: '215',
      shortDescription: 'Intro notes\n00:00 Intro\n01:05 - Core Benchmarks\n02:15 — Final Verdict',
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { baseUrl: 'https://timedtext.example/asr', languageCode: 'en', kind: 'asr' },
          { baseUrl: 'https://timedtext.example/manual', languageCode: 'en' },
        ],
      },
    },
  };
  const html = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script></html>`;
  const json3 = {
    events: [
      { tStartMs: 0, segs: [{ utf8: 'Welcome' }, { utf8: ' back.' }] },
      { tStartMs: 12000, segs: [{ utf8: 'First benchmark.' }] },
      { tStartMs: 35000, segs: [{ utf8: 'Second section starts here.' }] },
    ],
  };

  const fetched = [];
  const fakeFetch = async (url) => {
    fetched.push(String(url));
    if (String(url).includes('youtube.com/watch?v=')) return { ok: true, status: 200, text: async () => html };
    if (String(url).includes('manual') && String(url).includes('fmt=json3')) {
      return { ok: true, status: 200, json: async () => json3 };
    }
    return { ok: false, status: 404 };
  };

  for (const input of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://www.youtube.com/shorts/dQw4w9WgXcQ',
  ]) {
    const r = await readYouTube(input, { fetchImpl: fakeFetch });
    assert.equal(r.ok, true);
    assert.equal(r.videoId, 'dQw4w9WgXcQ');
    assert.equal(r.title, 'Step 2 Demo Video');
    assert.equal(r.durationSec, 215);
    assert.equal(r.language, 'en');
    assert.equal(r.chapters.length, 3);
    assert.deepEqual(r.chapters[1], { time: '01:05', seconds: 65, title: 'Core Benchmarks' });
    assert.match(r.transcript, /\[00:00\] Welcome back\. First benchmark\./);
    assert.match(r.transcript, /\[00:35\] Second section starts here\./);
    assert.equal(r.truncated, false);
  }
  assert.ok(fetched.some((u) => u.startsWith('https://timedtext.example/manual?fmt=json3')), 'manual track preferred over asr');

  // Verify maxChars caps output and flags truncated
  const bigSegs = Array.from({ length: 40 }, (_, i) => ({ tStartMs: i * 31000, segs: [{ utf8: `Chunk number ${i} with repeated details.` }] }));
  const capped = await readYouTube('https://youtu.be/dQw4w9WgXcQ', {
    maxChars: 240,
    fetchImpl: async (u) => String(u).includes('watch')
      ? { ok: true, text: async () => html }
      : { ok: true, json: async () => ({ events: bigSegs }) },
  });
  assert.equal(capped.truncated, true);
  assert.ok(capped.transcript.length <= 240);
}
console.log('readYouTube tests: passed');

// ---------- readReddit (flattening, filtering, 403 -> old.reddit.com retry, maxDepth/maxComments) ----------
{
  const payload = [
    {
      data: {
        children: [{
          data: {
            subreddit: 'LocalLLaMA',
            title: 'Best voice agent stack?',
            author: 'fahim',
            score: 412,
            upvote_ratio: 0.94,
            num_comments: 35,
            selftext: 'Comparing latency and stability.',
            url: 'https://www.reddit.com/r/LocalLLaMA/comments/abc123/best_voice_agent/',
            created_utc: 1700000000,
          },
        }],
      },
    },
    {
      data: {
        children: [
          {
            kind: 't1',
            data: {
              author: 'AutoModerator',
              score: 999,
              body: 'Beep boop sticky.',
            },
          },
          {
            kind: 't1',
            data: {
              author: 'dev_low',
              score: 15,
              body: 'Lower score top comment.',
            },
          },
          {
            kind: 't1',
            data: {
              author: 'dev_high',
              score: 120,
              body: 'Top consensus is stabilize IPC first.',
              replies: {
                data: {
                  children: [
                    { kind: 't1', data: { author: '[deleted]', score: 10, body: '[deleted]' } },
                    {
                      kind: 't1',
                      data: {
                        author: 'reply_lvl1',
                        score: 50,
                        body: 'Agreed on CDP inspection.',
                        replies: {
                          data: {
                            children: [
                              {
                                kind: 't1',
                                data: {
                                  author: 'reply_lvl2_too_deep',
                                  score: 8,
                                  body: 'Should be skipped when maxDepth=2.',
                                },
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  ];

  const urls = [];
  const r = await readReddit('https://www.reddit.com/r/LocalLLaMA/comments/abc123/best_voice_agent/?utm_source=share', {
    maxDepth: 2,
    maxComments: 2,
    fetchImpl: async (url, opts) => {
      urls.push({ url: String(url), ua: opts?.headers?.['User-Agent'] });
      if (String(url).startsWith('https://www.reddit.com/')) return { ok: false, status: 403 };
      return { ok: true, status: 200, json: async () => payload };
    },
  });

  assert.equal(urls.length, 2);
  assert.match(urls[0].url, /^https:\/\/www\.reddit\.com\/r\/LocalLLaMA\/comments\/abc123\/best_voice_agent\.json\?/);
  assert.match(urls[1].url, /^https:\/\/old\.reddit\.com\//, 'retries old.reddit.com on 403');
  assert.match(urls[0].ua, /JarvisDesktopResearch/);
  assert.equal(r.ok, true);
  assert.equal(r.subreddit, 'LocalLLaMA');
  assert.equal(r.comments.length, 2, 'maxComments cap respected');
  assert.equal(r.comments[0].author, 'dev_high', 'sorted by highest score first');
  assert.equal(r.comments[0].depth, 0);
  assert.equal(r.comments[1].author, 'reply_lvl1');
  assert.equal(r.comments[1].depth, 1);
  assert.equal(r.comments.some((c) => c.author === 'AutoModerator'), false);
  assert.equal(r.comments.some((c) => c.author === 'reply_lvl2_too_deep'), false, 'maxDepth=2 skips depth 2');
  assert.match(r.formatted, /Top consensus is stabilize IPC first/);
}
console.log('readReddit tests: passed');
