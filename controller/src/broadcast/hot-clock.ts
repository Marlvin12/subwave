// NX101 — the Hot Clock (the MICRO grid).
//
// Inside every hour, real radio lays content on a repeating 60-minute wheel:
// news + ID at the top, music sweeps, a "stop set" (ads) at :15/:45, a time
// check + headlines at the bottom of the hour, an imaging sweeper, a tease over
// the :00. This is why every hour of radio "rhymes." NX101 substitutes the
// commercial stop set with a station promo / AI-disclosure ident — no ads — and
// reads live AI-desk news instead of a wire bulletin, but keeps the SHAPE.
//
// The wheel is data (mirrors research/radio_hot_clock.csv). A per-minute
// conductor (hotClockTick) consults the wheel AND the current daypart's talk
// density: a heavy daypart (morning/drive, 50:50) runs the full wheel; a light
// daypart (midday) runs the news+headlines spine; a music-only daypart
// (overnight, Saturday-night mixes) runs only the top-of-hour anchor and lets
// the music breathe. One element per minute, so voice segments never stack.

import { queue } from './queue.js';
import { getFullContext } from '../context.js';
import * as dj from '../llm/dj.js';
import { djText } from '../llm/sdk.js';
import { runCapability } from '../skills/_agent.js';
import { getStories } from './news-desk.js';
import { daypartAt, talkLevelOf, type Daypart, type TalkLevel } from './dayparts.js';
import { pickLiner } from './liners.js';
import { airOnePending } from './listener-desk.js';
import { callbackLine } from './station-memory.js';
import * as session from './session.js';
import { djCallsAllowed } from './listeners.js';
import { optionalSegmentsAllowed } from './dj-budget.js';
import { withTrace } from '../observability/events.js';

type SlotType = 'top-of-hour' | 'news' | 'feature' | 'weather' | 'headlines' | 'ident' | 'tease' | 'listener';

interface Slot { m: number; type: SlotType; levels: TalkLevel[]; }

// The hour wheel. `levels` = which daypart talk-densities run this slot.
// music-only runs ONLY the top-of-hour anchor; light adds the news spine; heavy
// runs everything. Minutes are spaced so two slots never share a minute.
export const WHEEL: Slot[] = [
  { m: 0,  type: 'top-of-hour', levels: ['heavy', 'light', 'music-only'] }, // ID + time check (the anchor)
  { m: 2,  type: 'news',        levels: ['heavy', 'light'] },               // top-of-hour news beat (live desk)
  { m: 12, type: 'feature',     levels: ['heavy'] },                        // rotating feature
  { m: 25, type: 'weather',     levels: ['heavy', 'light'] },               // time + micro-weather drop
  { m: 30, type: 'headlines',   levels: ['heavy', 'light'] },               // bottom-of-hour headlines
  { m: 38, type: 'listener',    levels: ['heavy', 'light'] },               // surface a pending listener message fast
  { m: 42, type: 'feature',     levels: ['heavy', 'light'] },               // rotating feature
  { m: 48, type: 'ident',       levels: ['heavy'] },                        // stop-set substitute (promo/ident)
  { m: 56, type: 'tease',       levels: ['heavy'] },                        // tease next hour over the :00
];

// Fallback idents if the liner bank can't supply one. These carry the legally-
// expected AI disclosure (FTC + EU AI Act); the bank's legal_station_id/ai_meta
// liners carry it too, and we force a disclosure category on every other ident.
const IDENTS = [
  'NX101. Every voice you hear is artificial intelligence — no humans in the booth.',
  "You're with NX101 — the hosts are AI, the music is real, the opinions are debatable.",
  'NX101 — assembled by machines, broadcasting from everywhere and nowhere.',
];
let identIdx = 0;

// When a long segment is on air (the Roundtable debate, a breaking flash, an
// appointment program), it calls holdHotClock() so the wheel doesn't stack a
// voice drop on top of it. The top-of-hour session roll is exempt (it's silent).
let quietUntil = 0;
export function holdHotClock(ms: number) { quietUntil = Math.max(quietUntil, Date.now() + ms); }

// Rotating short features — the variety engine (this-day / space / cosmos / …).
// runCapability AIRS the segment itself and returns the text; each skill's own
// cooldown + dedup keep it fresh. We just rotate the entry point.
const FEATURES = ['this-day-in-history', 'zero-in-20', 'space-desk', 'cosmos', 'counterfactual', 'word-of-the-day', 'fun-fact', 'oddity', 'sky-report'];
let featureIdx = 0;
let newsIdx = 0;

// ---- slot handlers -------------------------------------------------------

async function rollSession() {
  try { await session.maybeRoll(await getFullContext()); }
  catch (e: any) { queue.log('error', `session roll: ${e.message}`); }
}

// :00 — the top-of-hour anchor: the host checks in with the time, in character.
// This is the load-bearing "every hour rhymes" beat. Session rolls here too
// (the natural show boundary), which happens even when talk is otherwise muted.
async function topOfHour() {
  await rollSession();
  if (!optionalSegmentsAllowed()) return;
  await withTrace({ kind: 'hourly' }, async () => {
    const ctx = await getFullContext();
    const script = await dj.generateHourlyTime(ctx.time, ctx.weather, {
      recap: queue.getDjRecap(), context: ctx, recentOpeners: queue.getRecentOpeners(),
    });
    await queue.announce(script, 'hourly-check');
  });
}

// :02 / :30 — news. Top of the hour reads the freshest live-desk story; the
// bottom of the hour reads a different one as "headlines." Rotating so the two
// reads in an hour are never the same story.
async function newsBeat(label: string) {
  const stories = getStories({ max: 8 });
  if (!stories.length) return;
  const story = stories[newsIdx % stories.length];
  newsIdx++;
  let line = '';
  try {
    line = await djText({
      system: 'You are the NX101 news desk. Read this as ONE crisp on-air headline — spoken words only, no markdown, no preamble, no "as an AI". Lead with the news.',
      prompt: `${label} headline (${story.source}): ${story.title}`,
      maxOutputTokens: 90,
    });
  } catch { /* templated fallback */ }
  await queue.announce((line && line.trim()) || `${story.title}.`, 'news');
}

// :12 / :42 — rotating feature. Forced (bypasses the segment director's silence
// bias); each skill's cooldown decides if it actually has something fresh.
async function featureDrop() {
  const ctx = await getFullContext().catch(() => ({}));
  for (let n = 0; n < FEATURES.length; n++) {
    const name = FEATURES[(featureIdx + n) % FEATURES.length];
    try {
      const text = await runCapability(name, ctx);   // airs once internally
      if (text && text.trim()) { featureIdx = (featureIdx + n + 1) % FEATURES.length; return; }
    } catch { /* not ready / dry → next */ }
  }
}

// :25 — time + micro-weather drop (the "traffic on the fives" analogue).
async function weatherDrop() {
  const ctx = await getFullContext().catch(() => null);
  try { await runCapability('weather', ctx); } catch { /* no change / dry → skip */ }
}

// :48 — the stop-set substitute: a station ident drawn from the 70-liner bank,
// daypart-aware and non-repeating. Every OTHER ident forces a disclosure-bearing
// category (legal_station_id / ai_meta) so the "this is AI" disclosure airs on a
// regular cadence; the rest pull positioning slogans + sweepers for variety.
async function identDrop(dp: Daypart) {
  const ctx = await getFullContext().catch(() => ({}));
  (ctx as any).nowPlaying = queue.current?.track || null;
  const disclosureTurn = (identIdx % 2 === 1);
  identIdx++;
  const categories = disclosureTurn
    ? ['legal_station_id', 'ai_meta']
    : ['positioning_slogan', 'sweeper'];
  const line = pickLiner({ categories, daypartKey: dp.key, ctx })
    || IDENTS[identIdx % IDENTS.length];
  await queue.announce(line, 'station-id');
}

// :56 — tease the next hour, riding over into the top-of-hour news.
async function teaseDrop(date: Date) {
  const next = daypartAt(new Date(date.getTime() + 60 * 60 * 1000));
  const callback = await callbackLine().catch(() => '');   // something that actually aired today
  let line = '';
  try {
    line = await djText({
      system: 'You are a NX101 host. Tease what is coming up in ONE or two short, spoken sentences — no markdown, no preamble. Keep the listener through the top of the hour. If a callback is given, naturally reference it ("earlier…") before the tease.',
      prompt: `Coming up next hour: ${next.name}. ${next.blurb}` + (callback ? `\nCallback (something that aired today): ${callback}` : '') + `\n\nWrite the tease.`,
      maxOutputTokens: 90,
    });
  } catch { /* fallback */ }
  await queue.announce((line && line.trim()) || `Stay with us — ${next.name} is coming up next on NX101.`, 'dj-speak');
}

// ---- the conductor -------------------------------------------------------

// Fired once a minute. Picks the wheel slot for this minute (if any) and runs it
// only when the current daypart's talk density allows — so the hour rhymes the
// same way every time, but morning is busy and overnight breathes.
export async function hotClockTick(date = new Date()) {
  if (process.env.HOT_CLOCK_ENABLED === '0') return;
  const slot = WHEEL.find((s) => s.m === date.getMinutes());
  if (!slot) return;
  if (!djCallsAllowed()) return;                 // nobody listening → coast on music
  const dp: Daypart = daypartAt(date);
  const level = talkLevelOf(dp);
  if (!slot.levels.includes(level)) {
    if (slot.type === 'top-of-hour') await rollSession(); // still mark the show boundary
    return;
  }
  if (slot.type !== 'top-of-hour' && Date.now() < quietUntil) return; // a long segment is airing
  if (slot.type === 'top-of-hour' && Date.now() < quietUntil) { await rollSession(); return; }
  try {
    switch (slot.type) {
      case 'top-of-hour': await topOfHour(); break;
      case 'news':        if (optionalSegmentsAllowed()) await newsBeat('Top-of-hour'); break;
      case 'headlines':   if (optionalSegmentsAllowed()) await newsBeat('Bottom-of-hour'); break;
      case 'feature':     if (optionalSegmentsAllowed()) await featureDrop(); break;
      case 'listener':    if (optionalSegmentsAllowed()) await airOnePending(); break;  // dedications/mailbag/answers
      case 'weather':     if (optionalSegmentsAllowed()) await weatherDrop(); break;
      case 'ident':       await identDrop(dp); break;  // branding/disclosure — always allowed
      case 'tease':       if (optionalSegmentsAllowed()) await teaseDrop(date); break;
    }
  } catch (e: any) {
    queue.log('error', `hot-clock ${slot.type}: ${e.message}`);
  }
}

// For the UI / API: which minutes fire at each density, so the player can render
// the live hour wheel.
export function describeHotClock() {
  return {
    wheel: WHEEL.map((s) => ({ minute: s.m, type: s.type, levels: s.levels })),
    legend: {
      heavy: 'Morning / Drive — the full wheel',
      light: 'Midday / Weekend — news spine + a feature',
      'music-only': 'Overnight / party mixes — top-of-hour anchor only',
    },
  };
}
