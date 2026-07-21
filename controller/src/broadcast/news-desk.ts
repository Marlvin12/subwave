// NX101 — Live News Desk.
// A rolling, multi-source story pool refreshed continuously (not a daily batch),
// so programs/hosts/debates always have CURRENT material. Topic lanes (world,
// tech, ai, markets) let shows like "This Week in AI" pull exactly what they need.
// Read by the Program Director, the Roundtable, features, and breaking-news logic.
import { queue } from './queue.js';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { STATE_DIR } from '../config.js';

const SEEN_FILE = `${STATE_DIR}/news-seen.json`;
let seenLoaded = false;
async function loadSeen() {
  if (seenLoaded) return;
  seenLoaded = true;
  try {
    if (!existsSync(SEEN_FILE)) return;
    const o = JSON.parse(await readFile(SEEN_FILE, 'utf8'));
    for (const [k, v] of Object.entries(o)) everSeen.set(k, v as any);
  } catch { /* fresh start */ }
}
async function saveSeen() {
  try {
    await mkdir(STATE_DIR, { recursive: true });
    const tmp = `${SEEN_FILE}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(everSeen)));
    await rename(tmp, SEEN_FILE);
  } catch { /* best effort */ }
}

export type Story = { title: string; source: string; url: string; topic: string; ts: number; breadth?: number };

let stories: Story[] = [];
let lastRefresh = 0;
// Cross-refresh memory for breaking detection: when a story was first seen and
// whether we've already aired it as breaking.
const everSeen = new Map<string, { firstSeen: number; aired: boolean }>();
const normKey = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').slice(0, 60);
// High-signal terms that mark a fresh story as plausibly "breaking".
// True breaking-event terms only (PR-ish "launches/unveils/acquires" excluded —
// business news still qualifies via cross-source breadth≥2, not a single press release).
const BREAKING_TERMS = /\b(breaking|dies|dead|killed|death|resign|steps down|ousted|elected|attack|explosion|earthquake|wildfire|hostage|ceasefire|invasion|war|shooting|bankrupt|collapse|crash|outage|recall|evacuat|emergency|storm|flood|hurricane|verdict|indicted|arrested)\b/i;

function decode(s: string) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();
}

async function rss(url: string, source: string, topic: string, n = 8): Promise<Story[]> {
  try {
    const xml = await (await fetch(url, { signal: AbortSignal.timeout(7000) })).text();
    const items = xml.split('<item>').slice(1, n + 1);
    const out: Story[] = [];
    for (const it of items) {
      const tm = it.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
      const lm = it.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/);
      const dm = it.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
      if (tm?.[1]?.trim()) {
        out.push({
          title: decode(tm[1]), source, url: (lm?.[1] || '').trim(), topic,
          ts: dm ? Date.parse(dm[1]) || Date.now() : Date.now(),
        });
      }
    }
    return out;
  } catch { return []; }
}

async function hn(n = 10): Promise<Story[]> {
  try {
    const ids = await (await fetch('https://hacker-news.firebaseio.com/v0/topstories.json', { signal: AbortSignal.timeout(6000) })).json();
    const out: Story[] = [];
    for (const id of ids.slice(0, n + 4)) {
      try {
        const it = await (await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { signal: AbortSignal.timeout(5000) })).json();
        if (it?.title) out.push({ title: it.title, source: 'Hacker News', url: it.url || `https://news.ycombinator.com/item?id=${id}`, topic: 'tech', ts: (it.time || 0) * 1000 || Date.now() });
      } catch { /* skip */ }
      if (out.length >= n) break;
    }
    return out;
  } catch { return []; }
}

const gnews = (q: string) =>
  `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

export async function refreshNews(): Promise<void> {
  await loadSeen();   // restore the breaking-news ledger so old stories don't re-fire after a restart
  const batches = await Promise.all([
    hn(10),
    rss('https://feeds.bbci.co.uk/news/world/rss.xml', 'BBC World', 'world', 10),
    rss(gnews('artificial intelligence when:7d'), 'Google News', 'ai', 12),
    rss(gnews('crypto OR bitcoin OR markets when:2d'), 'Google News', 'markets', 8),
    rss(gnews('science OR research OR space when:7d'), 'Google News', 'science', 8),
    rss(gnews('film OR music OR culture OR entertainment when:5d'), 'Google News', 'culture', 8),
  ]);
  const next = batches.flat();
  // dedupe by normalized title; keep freshest, count distinct sources (breadth).
  const byKey = new Map<string, Story>();
  const srcByKey = new Map<string, Set<string>>();
  for (const s of next) {
    const k = normKey(s.title);
    if (!srcByKey.has(k)) srcByKey.set(k, new Set());
    srcByKey.get(k)!.add(s.source);
    const prev = byKey.get(k);
    if (!prev || s.ts > prev.ts) byKey.set(k, s);
  }
  const now = Date.now();
  stories = [...byKey.entries()].map(([k, s]) => {
    s.breadth = srcByKey.get(k)!.size;
    if (!everSeen.has(k)) everSeen.set(k, { firstSeen: now, aired: false });
    return s;
  }).sort((a, b) => b.ts - a.ts);
  // prune the ledger so it can't grow forever
  if (everSeen.size > 600) for (const k of [...everSeen.keys()].slice(0, 200)) everSeen.delete(k);
  lastRefresh = now;
  await saveSeen();
  const byTopic = stories.reduce((m: any, s) => ((m[s.topic] = (m[s.topic] || 0) + 1), m), {});
  queue.log('news-desk', `refreshed: ${stories.length} stories (${JSON.stringify(byTopic)})`);
}

export function getStories({ topic, max = 12 }: { topic?: string; max?: number } = {}): Story[] {
  const s = topic ? stories.filter((x) => x.topic === topic) : stories;
  return s.slice(0, max);
}
export function getAINews(max = 10): Story[] { return getStories({ topic: 'ai', max }); }
export function headlineLines(topic?: string, max = 10): string[] {
  return getStories({ topic, max }).map((s) => `- ${s.title}${s.source ? ` (${s.source})` : ''}`);
}
export function newsAgeMinutes(): number | null { return lastRefresh ? Math.round((Date.now() - lastRefresh) / 60000) : null; }

// Breaking candidates: recently first-seen, still fresh, not yet aired, and
// either corroborated across multiple sources (breadth≥2) or carrying a
// high-signal term. Sorted strongest-first. (v1 heuristic; GDELT velocity later.)
export function getBreaking(): Story[] {
  const now = Date.now();
  return stories
    .filter((s) => {
      const seen = everSeen.get(normKey(s.title));
      if (!seen || seen.aired) return false;
      if (now - seen.firstSeen > 40 * 60 * 1000) return false;   // first seen in last ~40 min
      if (now - s.ts > 90 * 60 * 1000) return false;             // story itself fresh (<90 min)
      return (s.breadth || 1) >= 2 || BREAKING_TERMS.test(s.title);
    })
    .sort((a, b) => (b.breadth || 1) - (a.breadth || 1) || b.ts - a.ts);
}

export function markBreakingAired(title: string): void {
  const seen = everSeen.get(normKey(title));
  if (seen) { seen.aired = true; void saveSeen(); }   // persist so it stays aired across restarts
}
