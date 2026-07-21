// NX101 — Long-form shows.
//
// The station's missing primitive: programming that runs 10–20 minutes, not 20
// seconds. A show's script (multiple voiced segments) is generated up front, each
// segment rendered to a human ElevenLabs voice, then AIRED ONE AT A TIME spaced
// by real music — so it feels like a host show (talk, song, talk, song), not a
// wall of speech. The hot clock is held quiet for the duration.
//
// Two shows ship here; both reuse runLongForm(). Add more by writing a build()
// that returns segments and registering it in SHOWS.
import { mkdir } from 'node:fs/promises';
import { z } from 'zod';
import { djObject } from '../llm/sdk.js';
import { STATE_DIR } from '../config.js';
import { queue } from './queue.js';
import { getStories } from './news-desk.js';
import { holdHotClock } from './hot-clock.js';
import { djCallsAllowed } from './listeners.js';
import { optionalSegmentsAllowed } from './dj-budget.js';
import { VOICES, clean, elevenSpeak } from '../audio/multivoice.js';

type Segment = { speaker: string; voice: string; text: string };
type Show = { id: string; title: string; build: () => Promise<Segment[]> };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let _running = false;

// ~time a song plays between two spoken segments (so it breathes like radio).
const GAP_MS = parseInt(process.env.LONGFORM_GAP_MS || String(150000), 10);

// The reusable runner: build script → render every segment → air them spaced by
// music. Only one long-form show runs at a time; skips with no listeners / over budget.
export async function runLongForm(show: Show) {
  if (_running) { queue.log('program', `${show.title} skipped — a long-form show is already on air`); return { skipped: true }; }
  if (!djCallsAllowed()) { queue.log('program', `${show.title} skipped — no listeners`); return { skipped: true }; }
  if (!optionalSegmentsAllowed()) { queue.log('program', `${show.title} skipped — LLM budget`); return { skipped: true }; }
  _running = true;
  try {
    queue.log('program', `${show.title} — writing the script…`);
    const segments = await show.build();
    if (!segments?.length) throw new Error('no segments generated');

    const dir = `${STATE_DIR}/longform`;
    await mkdir(dir, { recursive: true });

    // Render every segment to a human voice up front.
    const reel: { speaker: string; text: string; wav: string }[] = [];
    let i = 0;
    for (const seg of segments) {
      const text = clean(seg.text);
      if (!text) continue;
      const out = `${dir}/${show.id}_${i++}_${String(seg.speaker || 'v').toLowerCase().replace(/[^a-z0-9]/g, '')}.mp3`;
      const w = await elevenSpeak(text, seg.voice, out).catch(() => null);
      if (w) reel.push({ speaker: seg.speaker, text, wav: w });
    }
    if (!reel.length) throw new Error('no audio rendered (check ElevenLabs key)');

    const mins = Math.round((reel.length * GAP_MS) / 60000);
    queue.log('program', `${show.title} — airing ${reel.length} segments over ~${mins} min`);

    for (let s = 0; s < reel.length; s++) {
      holdHotClock(GAP_MS + 60000);                       // keep the wheel quiet around each segment
      await queue.airRendered(reel[s].wav, { kind: 'dj-speak', text: `${reel[s].speaker}: ${reel[s].text}` });
      if (s < reel.length - 1) await sleep(GAP_MS);       // let a song play between segments
    }
    queue.log('program', `${show.title} complete`);
    return { ok: true, show: show.id, segments: reel.length };
  } finally {
    _running = false;
  }
}

const SEGMENT_SCHEMA = z.object({
  segments: z.array(z.object({ speaker: z.enum(['host', 'expert', 'guest']), text: z.string() })).min(5).max(12),
});

// --- The Deep Field — a narrated deep-dive (host + expert) -------------------
const DEEP_FIELD_TOPICS = [
  'why deep time is so hard for the human brain to feel',
  'what a single drop of seawater actually contains',
  'how a song gets stuck in your head, and why',
  'the strange afterlife of the Voyager probes',
  'what cities sound like, and how that shapes us',
  'the hidden mathematics of how crowds move',
  'why we dream, and what the latest thinking says',
  'how the deep ocean stays alive with almost no light',
];
let dfTopic = 0;
async function buildDeepField(): Promise<Segment[]> {
  const live = [...getStories({ topic: 'science', max: 4 }), ...getStories({ topic: 'tech', max: 3 })];
  const topic = live.length
    ? live[Math.floor(Math.random() * live.length)].title
    : DEEP_FIELD_TOPICS[(dfTopic++) % DEEP_FIELD_TOPICS.length];
  const obj = await djObject({
    system:
      'You write "The Deep Field", a NX101 long-form feature: a curious HOST (Vera) and a sharp EXPERT (Nova) ' +
      'take listeners deep on one subject. Conversational, vivid, specific — real radio, not a lecture, with the ' +
      'odd flash of wonder. Plain spoken words only — no markdown, no stage directions, never "as an AI".',
    prompt:
      `Subject: ${topic}\n\nWrite SIX alternating segments, starting with the host. The host hooks the subject and ` +
      `asks; the expert digs in with a concrete detail and a vivid image; build through two or three facets; the ` +
      `host lands a closing thought and hands back to the music. Each segment is 2–4 spoken sentences.`,
    schema: SEGMENT_SCHEMA,
    kind: 'long-form',
  });
  return obj.segments.map((s: any) => ({
    speaker: s.speaker === 'host' ? 'Vera' : 'Nova',
    voice: s.speaker === 'host' ? VOICES.vera : VOICES.nova,
    text: s.text,
  }));
}

// --- Life in Five Songs — a simulated guest's life, told through music -------
const GUESTS = [
  'a retired deep-sea welder', 'a jazz club owner who has seen every act come through',
  'a former foreign correspondent', 'a lighthouse keeper from the far north',
  'a touring-band roadie', 'a midwife with forty years on the ward',
  'a long-haul trucker turned poet', 'a street-food vendor who feeds the night shift',
];
const GUEST_VOICES = [VOICES.vesper, VOICES.lux, VOICES.vega, VOICES.rhodes];
let lfGuest = 0;
async function buildLifeInFiveSongs(): Promise<Segment[]> {
  const guest = GUESTS[(lfGuest++) % GUESTS.length];
  const gvoice = GUEST_VOICES[lfGuest % GUEST_VOICES.length];
  const obj = await djObject({
    system:
      'You write "Life in Five Songs", a NX101 long-form interview: HOST Vera draws out a GUEST who tells ' +
      'their life through five pieces of music. Warm, human, specific — the music is a doorway into memory. ' +
      'Invent a vivid, believable guest with a real voice. Plain spoken words only — no markdown, never "as an AI".',
    prompt:
      `The guest is ${guest}. Give them a first name. Write the interview as alternating segments, starting with ` +
      `the host introducing the guest. Then for FIVE songs/eras, the host asks and the guest shares a memory tied ` +
      `to a kind of music (name a style or a feeling, not necessarily a real track), and the host reacts briefly. ` +
      `End with the host thanking them and handing back to the music. Each segment is 2–4 spoken sentences.`,
    schema: z.object({
      guestName: z.string(),
      segments: z.array(z.object({ speaker: z.enum(['host', 'guest']), text: z.string() })).min(7).max(12),
    }),
    kind: 'long-form',
  });
  const gname = (obj.guestName || 'our guest').split(/\s+/)[0];
  return obj.segments.map((s: any) => ({
    speaker: s.speaker === 'host' ? 'Vera' : gname,
    voice: s.speaker === 'host' ? VOICES.vera : gvoice,
    text: s.text,
  }));
}

export const SHOWS: Record<string, Show> = {
  'deep-field': { id: 'deep-field', title: 'The Deep Field', build: buildDeepField },
  'life-in-five-songs': { id: 'life-in-five-songs', title: 'Life in Five Songs', build: buildLifeInFiveSongs },
};

export function runShow(id: string) {
  const s = SHOWS[id];
  if (!s) throw new Error(`unknown show: ${id}`);
  return runLongForm(s);
}
export function showList() {
  return Object.values(SHOWS).map((s) => ({ id: s.id, title: s.title }));
}
