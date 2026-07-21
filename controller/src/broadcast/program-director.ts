// NX101 — Program Director.
// A "manager" agent that plans the day's run-of-show IN ADVANCE, the way a real
// station's PD does: an overall theme, daypart moods/focus, which recurring
// features to lean on, and a small set of debate topics for the (occasional)
// evening Roundtable specialty. The station is MUSIC-first all day; talk is
// short links + rotating features. Debate is ONE evening specialty, not the spine.
import { writeFile, readFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { djObject } from '../llm/sdk.js';
import { STATE_DIR } from '../config.js';
import { queue } from './queue.js';
import * as settings from '../settings.js';
import { DAYPARTS, showDayparts, scheduleGrid, talkLevelAt, type Daypart } from './dayparts.js';

const PLAN_FILE = `${STATE_DIR}/day-plan.json`;

// atomic write (temp + rename) so a crash mid-write can't corrupt the plan.
async function writePlan(obj: any) {
  await mkdir(STATE_DIR, { recursive: true });
  const tmp = `${PLAN_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(obj, null, 2));
  await rename(tmp, PLAN_FILE);
}

const PlanSchema = z.object({
  theme: z.string().describe("the day's overall on-air vibe, one line"),
  dayparts: z.array(z.object({
    name: z.string(),                 // e.g. "Morning Drive"
    hours: z.string(),                // e.g. "6–10am"
    mood: z.string(),                 // music energy/mood for the block
    talk: z.string().describe('how chatty: "heavy" (morning show), "light", or "music-only"'),
    focus: z.string().describe('what the short talk/features lean into this block'),
  })),
  featureEmphasis: z.array(z.string()).describe('which recurring short features to lean on today, e.g. this-day-in-history, fun-fact, word-of-the-day, sky-report, space-desk, cosmos'),
  debateTopics: z.array(z.string()).describe('5–8 DISTINCT debate questions for the evening Roundtable specialty on debate nights'),
});

function today(): string { return new Date().toISOString().slice(0, 10); }

// Debate is a WEEKNIGHT evening specialty — Tue / Wed / Thu — where real radio
// puts its genre/specialty hours. Kept off the weekend so it never collides with
// Saturday-night party mixes or the Sunday countdown/wind-down.
export function isDebateNight(d = new Date()): boolean {
  return [2, 3, 4].includes(d.getDay());
}

async function rssTitles(url: string, n = 5): Promise<string[]> {
  try {
    const xml = await (await fetch(url, { signal: AbortSignal.timeout(6000) })).text();
    const items = xml.split('<item>').slice(1, n + 1);
    const out: string[] = [];
    for (const it of items) {
      const m = it.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
      if (m && m[1]?.trim()) out.push(m[1].trim());
    }
    return out;
  } catch { return []; }
}

async function headlines(): Promise<string[]> {
  // HN (tech) + BBC world (general) → broad current-affairs grounding, not just tech.
  const hn: string[] = [];
  try {
    const ids = await (await fetch('https://hacker-news.firebaseio.com/v0/topstories.json', { signal: AbortSignal.timeout(6000) })).json();
    for (const id of ids.slice(0, 8)) {
      try {
        const it = await (await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { signal: AbortSignal.timeout(5000) })).json();
        if (it?.title) hn.push(it.title);
      } catch { /* skip */ }
      if (hn.length >= 6) break;
    }
  } catch { /* none */ }
  const world = await rssTitles('https://feeds.bbci.co.uk/news/world/rss.xml', 6);
  return [...hn, ...world].slice(0, 12);
}

export async function planDay(): Promise<any> {
  const heads = await headlines();
  const material = heads.length
    ? `Today's real headlines (use to keep talk current, but range wider):\n- ${heads.join('\n- ')}`
    : `(No live headlines — plan from evergreen themes.)`;

  const plan = await djObject({
    system:
      'You are the Program Director for NX101, a 24/7 AI-run MUSIC station. Like a real PD, ' +
      'you plan a day that is music-first: short DJ links and rotating short features between songs, ' +
      'with energy that shifts by daypart (high-energy mornings, easy middays, upbeat afternoon drive, ' +
      'mellow evenings, quiet overnights). Talk is seasoning, not the main event. The Roundtable debate ' +
      'is ONE evening specialty on some nights — not all-day content.',
    prompt:
      `Plan the run-of-show for ${today()}.\n\n${material}\n\n` +
      `Return: an overall theme; dayparts (Morning Drive, Midday, Afternoon Drive, Evening, Overnight) ` +
      `each with mood, talk level, and focus; which recurring features to emphasize today; and 5–8 ` +
      `DISTINCT debate questions (current + provocative) for the evening Roundtable on debate nights.`,
    schema: PlanSchema,
    kind: 'program-director',
  });

  const record = { date: today(), ...plan, usedTopics: 0, createdAt: new Date().toISOString() };
  await mkdir(STATE_DIR, { recursive: true });
  await writePlan(record);
  queue.log('program-director', `Planned ${today()} · theme: ${plan.theme} · features: ${(plan.featureEmphasis || []).join(', ')}`);
  await syncShows(record);
  return record;
}

export async function getDayPlan(): Promise<any | null> {
  if (!existsSync(PLAN_FILE)) return null;
  try {
    const p = JSON.parse(await readFile(PLAN_FILE, 'utf8'));
    return p?.date === today() ? p : null;
  } catch { return null; }
}

// --- Agentic Shows: the manager writes subwave's schedule grid -----------
// The shows[] + schedule[day][hour] are painted from the DAYPART GRID
// (broadcast/dayparts.ts) — the macro grid lifted from radio programming
// research — so the Schedule page shows a real weekday+weekend lineup, each
// block has its own host/voice + mood + energy, and dominantMood follows the
// active show. The LLM day plan still flavours each block's TOPIC (its focus for
// the day) and supplies the debate topics, but the SHAPE of the week is data,
// not a daily guess — which is more reliable and matches how stations actually
// run a stable, recognisable grid.

// Pull the LLM plan's focus line for a daypart, if the plan named a matching block.
function planFocusFor(dp: Daypart, plan: any): string {
  const blocks: any[] = plan?.dayparts || [];
  const hit = blocks.find((b: any) => {
    const n = String(b.name || '').toLowerCase();
    return n && (dp.name.toLowerCase().includes(n) || n.includes(dp.name.toLowerCase().split(' ')[0]));
  });
  return String(hit?.focus || '').slice(0, 240);
}

export async function syncShows(plan: any): Promise<void> {
  try {
    const s: any = settings.get();
    const fallbackPid = s.personas?.[0]?.id || s.activePersonaId;
    if (!fallbackPid) return;
    const pidByName = (name: string) => (s.personas || []).find((p: any) => p.name === name)?.id || fallbackPid;
    // Reuse existing show ids by name so ids are STABLE across boots/replans —
    // otherwise the DJ session (keyed show:<id>) tears down on every restart.
    const existingId = (name: string) => (s.shows || []).find((x: any) => x.name === name)?.id;
    const withId = (name: string, obj: any) => { const id = existingId(name); return id ? { id, ...obj } : obj; };
    const validMood = (m: string) => (settings.SHOW_MOODS.includes(m) ? m : 'energetic');

    // Step 1: upsert one show per distinct daypart (weekday + weekend overlay).
    // Each carries its research-derived mood + energy band and its own host
    // persona → its own ElevenLabs voice. Topic = the day plan's focus or the
    // block's blurb.
    const showDefs = showDayparts().map((dp) =>
      withId(dp.name, {
        name: dp.name,
        personaId: pidByName(dp.persona),
        mood: validMood(dp.mood),
        energy: dp.energy,                                  // 'low' | 'medium' | 'high' — soft music steer
        topic: (planFocusFor(dp, plan) || dp.blurb).slice(0, 300),
        genre: '', themeId: '',
      }));
    showDefs.push(withId('The Roundtable', { name: 'The Roundtable', personaId: pidByName('Nova'), mood: 'reflective',
                    energy: '', topic: "NX101's AI panel debates the day's big questions.", genre: '', themeId: '' }));
    await settings.update({ shows: showDefs });

    // Step 2: read back the minted ids by name, then paint the 7×24 grid from the
    // daypart grid. Debate-night evenings (19–21) overlay The Roundtable.
    const idByName: Record<string, string> = {};
    for (const x of (settings.get().shows || [])) idByName[x.name] = x.id;
    const grid = scheduleGrid();                            // [day][hour] → daypart key
    const schedule: (string | null)[][] = Array.from({ length: 7 }, () => Array(24).fill(null));
    for (let day = 0; day < 7; day++) {
      for (let h = 0; h < 24; h++) {
        const dp = DAYPARTS[grid[day][h]];
        const debateEvening = dp?.key === 'evening' && isDebateNight(new Date(2000, 0, 2 + day)) && h >= 19 && h <= 21;
        schedule[day][h] = debateEvening ? (idByName['The Roundtable'] || null) : (dp ? idByName[dp.name] || null : null);
      }
    }
    await settings.update({ schedule });
    queue.log('program-director', `Shows synced from daypart grid: ${showDefs.map((x) => x.name).join(', ')}`);
  } catch (err: any) {
    queue.log('error', `syncShows failed: ${err.message}`);
  }
}

export async function ensurePlan(): Promise<any> {
  const existing = await getDayPlan();
  if (existing) { await syncShows(existing); return existing; }
  try { return await planDay(); }
  catch (err: any) { queue.log('error', `planDay failed: ${err.message}`); return null; }
}

// --- Daypart rhythm: how chatty the DJ should be right now ---------------
// Now derived straight from the daypart grid's music:talk ratio (dayparts.ts) —
// heavy drive times, light middays, music-only overnights / party mixes. Kept as
// an async export for call-site compatibility.
export async function currentTalkLevel(date = new Date()): Promise<'heavy' | 'light' | 'music-only'> {
  return talkLevelAt(date);
}

// Next unused debate topic from today's plan (advances the cursor). For the
// evening Roundtable on debate nights. null if no plan / topics left.
export async function topicForNow(): Promise<string | null> {
  // PEEK only — do not advance. The cursor is committed (commitTopic) only after
  // a debate actually airs, so a skipped/failed Roundtable never burns a topic.
  let plan = await getDayPlan();
  if (!plan) plan = await ensurePlan();
  if (!plan?.debateTopics?.length) return null;
  const i = plan.usedTopics || 0;
  return i < plan.debateTopics.length ? plan.debateTopics[i] : null;
}

export async function commitTopic(): Promise<void> {
  const plan = await getDayPlan();
  if (!plan?.debateTopics?.length) return;
  plan.usedTopics = (plan.usedTopics || 0) + 1;
  try { await writePlan(plan); } catch { /* best effort */ }
}
