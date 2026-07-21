// Scheduler — drives autonomous behaviour:
//   - refreshes the auto-playlist file Liquidsoap falls back to
//   - hourly time check (top of every hour, in character)
//   - station IDs (every ~45 min, varied by frequency setting)
//   - agentic segment tick (weather, news, traffic, facts, web search) every 5 min

import cron from 'node-cron';
import { writeFile } from 'node:fs/promises';
import { config } from '../config.js';
import * as subsonic from '../music/subsonic.js';
import * as dj from '../llm/dj.js';
import * as library from '../music/library.js';
import * as settings from '../settings.js';
import { artistKey } from '../music/recency.js';
import { normGenre, genreMatches, inYearRange, preferEnergy } from '../music/show-filter.js';
import { getFullContext } from '../context.js';
import { queue } from './queue.js';
import { cleanupOldVoices } from '../audio/tts.js';
import { djCallsAllowed } from './listeners.js';
import { optionalSegmentsAllowed } from './dj-budget.js';
import { skillCatalog } from '../skills/_agent.js';
import { withTrace } from '../observability/events.js';
import { runRoundtable } from '../routes/roundtable.js';
import { ensurePlan, planDay, topicForNow, commitTopic, isDebateNight } from './program-director.js';
import { refreshNews, getBreaking, markBreakingAired } from './news-desk.js';
import { startPrograms } from './programs.js';
import { djText } from '../llm/sdk.js';
import { hotClockTick, holdHotClock } from './hot-clock.js';

const TARGET_POOL = 30;
const MOOD_WEIGHT = 12;          // up to this many mood-tagged tracks per pool
const PLAYLIST_WEIGHT = 6;       // mood-matched Navidrome playlists
const RECENT_WEIGHT = 4;         // recently-added albums
const FREQUENT_WEIGHT = 4;       // frequent / scrobble-favourite albums
const STARRED_WEIGHT = 6;        // hand-starred tracks
const AUTO_MAX_PER_ARTIST = 2;   // cap any one artist's share of the fallback pool
// When a scheduled show pins a genre/era, a dedicated Navidrome-genre source
// becomes the dominant pool contributor and the off-genre sources shrink by
// SHOW_NARROW_FACTOR so the show's genre/era actually fills the fallback (#629).
const SHOW_GENRE_WEIGHT = 14;        // dedicated show-genre source (soft lean)
const SHOW_GENRE_STRICT_WEIGHT = 24; // strict: this source carries most of the pool
const SHOW_NARROW_FACTOR = 0.5;      // shrink mood/playlist/recent/etc. for shows

function shuffle<T>(arr: T[]): T[] {
  return [...arr].sort(() => Math.random() - 0.5);
}

async function tracksFromAlbums(albums: any[], perAlbum: number, max: number) {
  const out: any[] = [];
  for (const a of albums) {
    if (out.length >= max) break;
    try {
      const songs = await subsonic.getAlbum(a.id);
      out.push(...shuffle(songs).slice(0, perAlbum));
    } catch {}
  }
  return out;
}

// ---------------------------------------------------------------------------
// AUTO-PLAYLIST REFRESH
// Writes an M3U with mood-appropriate tracks for Liquidsoap's fallback source.
// ---------------------------------------------------------------------------

export async function refreshAutoPlaylist() {
  return withTrace({ kind: 'auto-playlist' }, () => refreshAutoPlaylistInner());
}

async function refreshAutoPlaylistInner() {
  const ctx = await getFullContext();
  const mood = ctx.dominantMood;
  // Match the auto-DJ picker's window (dj-agent.pickViaAgent) — 12h.
  const recent = queue.recentlyPlayedIds(12);

  // The fallback is what airs when the live AI picks pause (e.g. pause-when-empty
  // with zero listeners). When a show is scheduled for this hour, the fallback
  // should stay on-brand exactly as the picker does — so we steer the pool by the
  // active show's genre / era / energy, mirroring music/picker.ts (issue #629).
  const show: any = settings.resolveActiveShow();
  const showGenre: string = show?.genre || '';
  const fromYear: number | null = show?.fromYear ?? null;
  const toYear: number | null = show?.toYear ?? null;
  const showEnergy: string = show?.energy || '';
  // A genre or a year window narrows the pool; energy alone only soft-leans
  // (mirrors picker.hasMusicFilter). Strict opts the GENRE into a hard filter.
  const narrow = !!(show && (showGenre || fromYear != null || toYear != null));
  const strict = !!(show?.genreStrict && showGenre);

  // Resolve the show's free-text genre to the library's exact tag once, up front.
  // A resolution failure / absent genre leaves genreName null, which disables the
  // strict hard-filter and the genre-targeted fetches — the documented degrade
  // path (a misspelled / library-absent genre falls back to the normal pool).
  let genreName: string | null = null;
  if (showGenre) {
    try { genreName = await subsonic.resolveGenreName(showGenre); } catch {}
  }
  const strictGenreNorm = strict && genreName ? normGenre(genreName) : null;
  // Strict: hard-drop off-genre tracks from every discovery source (even if that
  // empties the source) — the auto playlist airs in full with no LLM gatekeeper,
  // so never-starve off-genre filler would actually play. The dedicated genre
  // source + genre-targeted random carry the pool; an unresolved genre disables
  // this (genreName null → no filter). Soft mode is a no-op here.
  const enforce = (items: any[]) =>
    strictGenreNorm ? items.filter((t: any) => genreMatches(t, strictGenreNorm)) : items;
  // Shrink the off-genre sources so the dedicated show-genre source dominates.
  const nz = (cap: number) => (narrow ? Math.max(2, Math.ceil(cap * SHOW_NARROW_FACTOR)) : cap);

  // Length cap: the active show's override or the station default (issue #447),
  // resolved in seconds. null = no cap. Now that the fallback honours the show's
  // genre/era it honours its track-length cap too.
  const maxDurationSec = settings.effectiveMaxTrackSec(show);

  const pool: any[] = [];
  const fromSource: Record<string, number> = { 'show-genre': 0, mood: 0, playlist: 0, recent: 0, frequent: 0, starred: 0, random: 0 };
  // Cap each artist's share of the pool. Without this, a deep-catalogue artist
  // (many mood-tagged / starred / frequent tracks) can dominate the fallback
  // playlist, so whenever Liquidsoap coasts on auto.m3u the same artist clusters
  // on air — e.g. one artist's tracks airing 7× purely from this source.
  const artistInPool = new Map<string, number>();
  const take = (label: string, items: any[], cap: number) => {
    let n = 0;
    for (const t of items) {
      if (n >= cap || pool.length >= TARGET_POOL) break;
      if (!t?.id || recent.has(t.id) || pool.find((p: any) => p.id === t.id)) continue;
      const ak = artistKey(t);
      if (ak && (artistInPool.get(ak) || 0) >= AUTO_MAX_PER_ARTIST) continue;
      pool.push({ ...t, _source: label });
      fromSource[label] = (fromSource[label] || 0) + 1;
      if (ak) artistInPool.set(ak, (artistInPool.get(ak) || 0) + 1);
      n++;
    }
  };

  await library.load();

  // 0. Dedicated show-genre / era source — the dominant contributor whenever a
  // show pins a genre or a year window. Both Navidrome queries filter server-side,
  // so this source is inherently genre/era-pure (no never-starve pollution). Soft
  // energy lean on top. Placed first so genre-native tracks fill the pool before
  // the (shrunk) discovery sources add variety.
  if (narrow) {
    try {
      const collected: any[] = [];
      collected.push(...await subsonic.getRandomSongs({
        size: strict ? 60 : 40,
        genre: genreName || undefined,
        fromYear: fromYear ?? undefined,
        toYear: toYear ?? undefined,
      }));
      if (genreName) {
        const g = await subsonic.getSongsByGenre(genreName, { count: strict ? 100 : 60 });
        const ranged = inYearRange(g, { fromYear, toYear });
        collected.push(...(ranged.length ? ranged : g));
      }
      const leaned = preferEnergy(collected, showEnergy);
      take('show-genre', shuffle(leaned), strict ? SHOW_GENRE_STRICT_WEIGHT : SHOW_GENRE_WEIGHT);
    } catch (err) {
      queue.log('error', `Show-genre fetch failed: ${err.message}`);
    }
  }

  // 1. Mood-tagged from the LLM-built library (only if tagger has run).
  if (mood) {
    take('mood', enforce(shuffle(preferEnergy(library.songsByMood(mood), showEnergy))), nz(MOOD_WEIGHT));
  }

  // 2. Navidrome playlists whose name matches the mood — operator's hand curation.
  if (mood) {
    try {
      const playlists = await subsonic.getPlaylists();
      const matched = playlists.filter((p: any) => p.name?.toLowerCase().includes(mood.toLowerCase()));
      const tracks: any[] = [];
      for (const pl of matched.slice(0, 2)) {
        try {
          const songs = await subsonic.getPlaylist(pl.id);
          tracks.push(...songs);
        } catch {}
      }
      take('playlist', enforce(shuffle(tracks)), nz(PLAYLIST_WEIGHT));
    } catch (err) {
      queue.log('error', `Playlist fetch failed: ${err.message}`);
    }
  }

  // 3. Recently-added albums — surfaces new music without any tagging.
  try {
    const recentAlbums = await subsonic.getRecentlyAddedAlbums({ size: 8 });
    const tracks = await tracksFromAlbums(shuffle(recentAlbums).slice(0, 4), 2, RECENT_WEIGHT * 2);
    take('recent', enforce(tracks), nz(RECENT_WEIGHT));
  } catch (err) {
    queue.log('error', `Recent-albums fetch failed: ${err.message}`);
  }

  // 4. Frequent albums — Navidrome's scrobble-backed favourites.
  try {
    const freqAlbums = await subsonic.getFrequentAlbums({ size: 8 });
    const tracks = await tracksFromAlbums(shuffle(freqAlbums).slice(0, 4), 2, FREQUENT_WEIGHT * 2);
    take('frequent', enforce(tracks), nz(FREQUENT_WEIGHT));
  } catch (err) {
    queue.log('error', `Frequent-albums fetch failed: ${err.message}`);
  }

  // 5. Starred — hand-curated.
  try {
    const starred = shuffle(await subsonic.getStarred());
    take('starred', enforce(starred), nz(STARRED_WEIGHT));
  } catch (err) {
    queue.log('error', `Starred fetch failed: ${err.message}`);
  }

  // 6. Top up with random to TARGET_POOL. For a show, bias the fill toward its
  // genre/era (Navidrome filters server-side, so it stays pure).
  if (pool.length < TARGET_POOL) {
    try {
      const random = narrow
        ? await subsonic.getRandomSongs({ size: TARGET_POOL, genre: genreName || undefined, fromYear: fromYear ?? undefined, toYear: toYear ?? undefined })
        : await subsonic.getRandomSongs({ size: TARGET_POOL });
      take('random', shuffle(random), TARGET_POOL);
    } catch (err) {
      queue.log('error', `Random fetch failed: ${err.message}`);
    }
    // Soft shows: if the genre/era-biased fill couldn't reach TARGET_POOL,
    // never-starve with unfiltered random (variety over purity). Strict shows
    // skip this — better a short, looping in-genre playlist than off-genre filler.
    if (narrow && !strict && pool.length < TARGET_POOL) {
      try {
        take('random', shuffle(await subsonic.getRandomSongs({ size: TARGET_POOL })), TARGET_POOL);
      } catch {}
    }
  }

  // NEVER-STARVE: on a small library the recency exclusion can empty the pool
  // (every track counts as "recently played"), leaving auto.m3u blank — so when
  // the live picker pauses, Liquidsoap has no fallback. If we came up short, refill
  // from the whole library IGNORING recency: a tiny rotation beats dead air, and a
  // non-empty fallback is what stops the same handful of songs looping on silence.
  const FALLBACK_FLOOR = Math.min(TARGET_POOL, 12);
  if (pool.length < FALLBACK_FLOOR) {
    try {
      const all = shuffle(await subsonic.getRandomSongs({ size: TARGET_POOL * 2 }));
      for (const t of all) {
        if (pool.length >= TARGET_POOL) break;
        if (!t?.id || pool.find((p: any) => p.id === t.id)) continue;
        pool.push({ ...t, _source: 'never-starve' });
        fromSource['never-starve'] = (fromSource['never-starve'] || 0) + 1;
      }
    } catch (err) {
      queue.log('error', `Never-starve fill failed: ${err.message}`);
    }
  }

  // Stamp the station cap on every fallback entry (#447). max-track-length is a
  // pure on-air cue_out cut, not a selection filter, so over-length tracks stay
  // in the pool and simply crossfade out at the cap when the queue runs dry.
  const lines = ['#EXTM3U', ...pool.map((t: any) => subsonic.getAnnotatedUri(t, { maxDurationSec }))];
  await writeFile(config.liquidsoap.autoPlaylist, lines.join('\n'));

  // Make the show-scoping visible to the operator (acceptance criteria #629):
  // a misspelled / absent strict genre that silently degraded, and a strict show
  // whose genre is too thin to fill the pool, are both worth surfacing.
  if (strict && !genreName) {
    queue.log('scheduler', `Auto-playlist: strict genre "${showGenre}" not found in library — fallback left unfiltered`);
  } else if (strict && genreName && pool.length < TARGET_POOL) {
    queue.log('scheduler', `Auto-playlist: only ${pool.length} in-genre tracks for ${genreName} — looping a short genre-pure fallback`);
  }

  const showInfo = show
    ? `, show=${show.name}` +
      (showGenre ? ` genre=${genreName || showGenre} (${strict ? 'strict' : 'soft'})` : '') +
      (fromYear != null || toYear != null ? ` year=${fromYear ?? ''}-${toYear ?? ''}` : '') +
      (showEnergy ? ` energy=${showEnergy}` : '')
    : '';
  queue.log('scheduler',
    `Auto-playlist refreshed: ${pool.length} tracks (` +
    Object.entries(fromSource).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(' ') +
    `, mood=${mood || 'none'}${showInfo})`);
}

// ---------------------------------------------------------------------------
// HOURLY TIME CHECK
// At the top of every hour, the DJ checks in.
// ---------------------------------------------------------------------------

// Gate-free runner — also called directly by the /dj/segment command route as
// an operator override. The cron wrapper below adds the frequency gate.
export async function runHourlyCheck() {
  return withTrace({ kind: 'hourly' }, async () => {
    const ctx = await getFullContext();
    const script = await dj.generateHourlyTime(ctx.time, ctx.weather, {
      recap: queue.getDjRecap(),
      context: ctx,
      recentOpeners: queue.getRecentOpeners(),
    });
    await queue.announce(script, 'hourly-check');
    return script;
  });
}

// (The top-of-hour time check + session roll are now driven by the hot clock's
//  :00 anchor — see broadcast/hot-clock.ts. runHourlyCheck stays as the gate-free
//  runner the /dj/segment command route calls.)

// Generate and air a between-track DJ link for whatever is playing now.
// Gate-free; used by the /dj/segment command route.
export async function runLink() {
  return withTrace({ kind: 'link' }, async () => {
    const current = queue.current?.track;
    if (!current) throw new Error('nothing is playing — no track to link from');
    const previous = queue.history[0]?.track || null;
    const ctx = await getFullContext();
    const script = await dj.generateLink({
      previous,
      current,
      context: ctx,
      recap: queue.getDjRecap(),
      recentTracks: queue.getRecentTracks(),
      recentOpeners: queue.getRecentOpeners(),
    });
    await queue.announce(script, 'link');
    return script;
  });
}

// ---------------------------------------------------------------------------
// STATION ID
// ---------------------------------------------------------------------------

// Gate-free runner — also called directly by the /dj/segment command route.
export async function runStationId() {
  return withTrace({ kind: 'station-id' }, async () => {
    const ctx = await getFullContext();
    const script = await dj.generateStationId({
      recap: queue.getDjRecap(),
      context: ctx,
      recentOpeners: queue.getRecentOpeners(),
    });
    await queue.announce(script, 'station-id');
    return script;
  });
}

// (Station IDs are now placed by the hot clock's :48 stop-set slot — see
//  hot-clock.ts. runStationId stays as the gate-free /dj/segment runner.)

// ---------------------------------------------------------------------------
// CLEAN UP — old voice WAVs
// ---------------------------------------------------------------------------

async function cleanup() {
  try {
    await cleanupOldVoices();
  } catch (err) {
    queue.log('error', `Cleanup failed: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// START
// ---------------------------------------------------------------------------

// The Roundtable show — multi-provider debate. The evening specialty (appointment
// listening) on debate nights ONLY, and only in the evening daypart so it sits
// where real radio puts genre/specialty hours. It holds the hot clock while it
// airs so no wheel drop stacks on the debate. Gated by env, the OpenRouter key,
// and the LLM budget (it's expensive). ROUNDTABLE_CRON tunes the cadence.
const ROUNDTABLE_HOURS = (process.env.ROUNDTABLE_HOURS || '19,20,21').split(',').map((h) => parseInt(h, 10));
async function roundtableTick() {
  if (process.env.ROUNDTABLE_ENABLED === '0') return;
  if (!process.env.OPENROUTER_API_KEY) return;
  if (!isDebateNight()) { queue.log('roundtable', 'not a debate night — music & features tonight'); return; }
  if (!ROUNDTABLE_HOURS.includes(new Date().getHours())) return;   // evening specialty slot only
  if (!djCallsAllowed()) { queue.log('roundtable', 'skipped — no listeners (coasting on music)'); return; }
  if (!optionalSegmentsAllowed()) { queue.log('roundtable', 'skipped — LLM budget'); return; }
  try {
    holdHotClock(12 * 60 * 1000);                        // ~debate length — keep the wheel quiet
    const NIGHT: Record<number, string> = { 2: 'Tech & Power', 3: 'Culture & Society', 4: 'Big Questions' };
    const theme = NIGHT[new Date().getDay()] || 'Open Floor';
    const base = (await topicForNow()) || '';            // PEEK — distinct each time
    const topic = `THE ROUNDTABLE — "${theme}" night on NX101. Open by naming the show and tonight's theme. ${base}`.trim();
    const res: any = await withTrace({ kind: 'roundtable' }, () => runRoundtable({ topic, rounds: 2 }));
    if (res?.ok) await commitTopic();                   // only burn the topic on a confirmed air
  } catch (err: any) {
    queue.log('error', `roundtable tick failed: ${err.message}`);
  }
}

// (Daypart chattiness, the rotating features, and the AI-disclosure idents are
//  all now placed by the hot clock — broadcast/hot-clock.ts — which adapts the
//  talk density to the current daypart instead of firing on fixed offsets.)

// Breaking-news interrupt — the "alive" feature. Checks the live desk for a
// surge/high-signal story and, on one, ducks the music with a flash bulletin
// (announce → say.txt heavy-duck, so it lands over whatever's playing). Cooldown
// + aired-ledger prevent spam/repeats. Skips when nobody's listening / over budget.
let lastBreakingAt = 0;
const BREAKING_COOLDOWN_MS = parseInt(process.env.BREAKING_COOLDOWN_MS || String(20 * 60 * 1000), 10);
async function breakingTick() {
  if (process.env.BREAKING_ENABLED === '0') return;
  if (!djCallsAllowed()) return;
  if (Date.now() - lastBreakingAt < BREAKING_COOLDOWN_MS) return;
  if (!optionalSegmentsAllowed()) return;
  const cands = getBreaking();
  if (!cands.length) return;
  const story = cands[0];
  let flash = '';
  try {
    flash = await djText({
      system: 'You are the NX101 news desk. Write a single calm-but-urgent BREAKING NEWS flash of 1–2 sentences for live radio. No markdown, no preamble, no "as an AI" — start with the news itself.',
      prompt: `Breaking story (${story.source}): ${story.title}\n\nWrite the on-air flash.`,
      maxOutputTokens: 120,
    });
  } catch { /* fall back to a templated flash */ }
  if (!flash || !flash.trim()) flash = `${story.title}. More on that as it develops.`;
  try {
    holdHotClock(60 * 1000);                             // don't let a wheel drop land on the flash
    await queue.announce(`This just in, from the NX101 news desk. ${flash.trim()}`, 'dj-speak');
    markBreakingAired(story.title);
    lastBreakingAt = Date.now();
    queue.log('scheduler', `BREAKING aired (breadth ${story.breadth}): ${story.title.slice(0, 80)}`);
  } catch (e: any) { queue.log('error', `breakingTick: ${e.message}`); }
}

export function startScheduler() {
  // Initial run
  refreshAutoPlaylist().catch(err => queue.log('error', `Initial playlist failed: ${err.message}`));

  // ── THE HOT CLOCK ──────────────────────────────────────────────────────
  // The micro grid. One tick a minute consults the hour wheel (hot-clock.ts)
  // AND the current daypart's talk density, then airs the right element —
  // top-of-hour ID/time, news beat, time+weather, bottom-of-hour headlines,
  // rotating features, the stop-set ident, the next-hour tease — so every hour
  // "rhymes" the way real radio does, busy in drive time and quiet overnight.
  // This single conductor replaces the old scattered feature/ident/hourly/
  // station-ID/segment crons (which fired on fixed offsets, ignoring daypart).
  cron.schedule('* * * * *', () => hotClockTick().catch(e => queue.log('error', `hotClock: ${e.message}`)));
  // Bring the booth alive shortly after boot (don't wait for the next :00).
  setTimeout(() => hotClockTick().catch(e => queue.log('error', `hotClock boot: ${e.message}`)), 18000);

  // Breaking-news interrupt — check every 5 min (cooldown-gated). Interrupts the
  // wheel and holds it briefly so nothing stacks on the flash.
  cron.schedule('*/5 * * * *', () => breakingTick().catch(e => queue.log('error', `breakingTick: ${e.message}`)));
  // One check ~35s after boot (after the news desk's first refresh).
  setTimeout(() => breakingTick().catch(e => queue.log('error', `breakingTick: ${e.message}`)), 35000);

  // Live News Desk — keep a fresh rolling story pool (every 20 min + on boot) so
  // the hot clock's news beats, programs, and debates always have current material.
  refreshNews().catch(e => queue.log('error', `news refresh: ${e.message}`));
  cron.schedule('*/20 * * * *', () => refreshNews().catch(e => queue.log('error', `news refresh: ${e.message}`)));

  // Recurring appointment programs (This Week in AI, Markets Roundup, …).
  startPrograms(cron);

  // Program Director: ensure today's run-of-show plan exists on boot, and replan
  // just after midnight each day.
  ensurePlan().catch(err => queue.log('error', `ensurePlan failed: ${err.message}`));
  cron.schedule('5 0 * * *', () => planDay().catch(err => queue.log('error', `planDay failed: ${err.message}`)));

  // Auto-playlist refresh — the music fallback, steered by the active daypart's
  // mood + energy (resolveActiveShow). Every autoQueueRefreshMinutes.
  cron.schedule(`*/${config.show.autoQueueRefreshMinutes} * * * *`, refreshAutoPlaylist);

  // Cleanup every hour
  cron.schedule('0 * * * *', cleanup);

  // The Roundtable show — the evening specialty on debate nights. Checked hourly;
  // the handler self-gates to debate nights + the evening hours.
  const rtCron = process.env.ROUNDTABLE_CRON || '20 * * * *';
  if (process.env.ROUNDTABLE_ENABLED !== '0' && process.env.OPENROUTER_API_KEY) {
    cron.schedule(rtCron, roundtableTick);
    queue.log('scheduler', `Roundtable show scheduled · cron "${rtCron}" · debate nights, evening only`);
  }

  queue.log('scheduler', `Scheduler started · hot clock live · skills: ${skillCatalog().map((s: any) => s.name).join(', ')}`);
}
