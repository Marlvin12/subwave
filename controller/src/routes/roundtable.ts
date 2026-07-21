// NX101 — The Roundtable.
// A MODERATED multi-provider debate: a host (Vera) opens, runs the floor, and
// closes; four panelists are each a different LLM (via OpenRouter), each in its
// own branded ElevenLabs voice — real, human-sounding, NOT the robotic local TTS.
// Turns are generated in sequence, voiced, concatenated, and aired as one ducked
// segment over the music. Exposed as POST /dj/roundtable AND runRoundtable().
import express from 'express';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { generateText } from 'ai';
import { requireAdmin } from '../middleware/auth.js';
import { queue } from '../broadcast/queue.js';
import { STATE_DIR } from '../config.js';
import { getDayPlan, planDay } from '../broadcast/program-director.js';
import { addDailyUsage } from '../llm/internal/telemetry/budget.js';

const sh = promisify(exec);
export const router = express.Router();

// GET /dj/plan — today's run-of-show plan. POST /dj/plan — regenerate it now.
router.get('/dj/plan', requireAdmin, async (_req, res) => {
  res.json((await getDayPlan()) || { plan: null });
});
router.post('/dj/plan', requireAdmin, async (_req, res) => {
  try { res.json(await planDay()); }
  catch (err: any) { res.status(500).json({ error: err.message }); }
});

// The host who runs the floor — frames, transitions, and closes. Never takes a
// side. Voiced by George (warm anchor). Uses the strongest model for clean prose.
const MODERATOR = {
  name: 'Vera', model: 'anthropic/claude-haiku-4.5', voice: 'JBFqnCBsd6RMkjVDRZzb',
  persona: 'the host of the Roundtable — warm, quick, in command; you set up the question, keep the panel honest, and land the close, but you never take a side',
};

// The panel: provider (OpenRouter model id) + branded ElevenLabs voice + persona.
// Voices are the same human-sounding ElevenLabs voices the daypart hosts use
// (Daniel/Liam/Laura/Brian) — distinct per panelist.
const PANEL = [
  { id: 'nova', name: 'Nova',  model: 'anthropic/claude-haiku-4.5', voice: 'onwK4e9ZLuTAKqWW03F9', // Daniel — steady
    persona: 'the thoughtful anchor — measured, curious, steelmans the others and finds the human angle' },
  { id: 'rex',  name: 'Rex',   model: 'x-ai/grok-4.3',             voice: 'TX3LPaxmHKxFdv7VOQHJ', // Liam — energetic
    persona: 'the provocateur — fast, irreverent, contrarian, lands a sharp joke' },
  { id: 'gem',  name: 'Gemini', model: 'google/gemini-2.5-flash',  voice: 'FGY2WhTYpPnrIDTdsKH5', // Laura — bright
    persona: 'the analyst — brings specifics and a concrete example, gently fact-checks the room' },
  { id: 'sage', name: 'Sage',  model: 'deepseek/deepseek-chat',     voice: 'nPczCjzI2devNBz1zQrb', // Brian — deep
    persona: 'the outsider — a different worldview, sees what the others miss' },
];

// ElevenLabs cloud TTS — render one turn to an MP3 in the named voice. Returns
// the path, or null on any failure (the segment degrades to whatever rendered).
async function elevenSpeak(text: string, voiceId: string, outPath: string): Promise<string | null> {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5', voice_settings: { stability: 0.45, similarity_boost: 0.75, style: 0.25 } }),
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) { queue.log('roundtable', `TTS voice ${voiceId} failed: HTTP ${r.status}`); return null; }
    await writeFile(outPath, Buffer.from(await r.arrayBuffer()));
    return outPath;
  } catch (e: any) { queue.log('roundtable', `TTS error: ${e.message}`); return null; }
}

// Strip everything a voice shouldn't read aloud: markdown emphasis/asterisks,
// headings, code fences, bullets, short [stage directions], an echoed "Name:".
// This is why the panel was literally saying "asterisk risk asterisk".
function clean(s: string): string {
  return String(s || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\*\*?|__?|[`#~>|]/g, '')
    .replace(/\[[^\]]{0,40}\]/g, ' ')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .replace(/^\s*[A-Z][a-z]+:\s*/, '')   // model sometimes echoes "Nova:" — drop it
    .trim();
}

// Reject the kind of broken output one model kept producing — a bare label
// ("Fact-check/Data point") or a truncated fragment — so it never airs.
function looksLikeJunk(t: string): boolean {
  const x = clean(t);
  if (x.length < 24) return true;
  const words = x.split(/\s+/);
  if (words.length < 6) return true;
  if (/^(fact[- ]?check|data ?point|note|summary|analysis|point)\b/i.test(x) && words.length < 9) return true;
  if (x.includes('/') && words.length < 6) return true;
  return false;
}

const FALLBACK_TOPICS = [
  'Is the AI boom a bubble about to pop — and would crypto survive it?',
  'Are AI agents about to take real jobs in the next two years, or is it overblown?',
  'Is decentralization actually the future of the internet, or a libertarian fantasy?',
  'Should AI-generated music count as real music — and does it matter?',
  'Is online privacy already dead in the age of AI?',
  'Will open-source AI overtake the closed labs, or never catch up?',
];

let _running = false;
// In-path cost breaker: the panel runs on OpenRouter (outside subwave's budget
// meter), so cap its own spend per UTC day. Trips mid-debate → wraps up early.
let rtDay = '';
let rtTokens = 0;
const RT_DAILY_TOKEN_CAP = parseInt(process.env.ROUNDTABLE_DAILY_TOKEN_CAP || '400000', 10);

// Pick a topical question — a fresh Hacker News headline if reachable, else a
// rotating evergreen prompt.
export async function pickAutoTopic(): Promise<string> {
  try {
    const ctrl = AbortSignal.timeout(6000);
    const ids = await (await fetch('https://hacker-news.firebaseio.com/v0/topstories.json', { signal: ctrl })).json();
    const pick = ids[Math.floor(Math.random() * Math.min(30, ids.length))];
    const item = await (await fetch(`https://hacker-news.firebaseio.com/v0/item/${pick}.json`, { signal: AbortSignal.timeout(6000) })).json();
    if (item?.title) return `On the table: "${item.title}". Is this a genuine shift or just noise?`;
  } catch { /* fall through */ }
  return FALLBACK_TOPICS[Math.floor((Date.now() / 3.6e6) % FALLBACK_TOPICS.length)];
}

function turnPrompt(panelist: any, topic: string, transcript: { name: string; text: string }[], retry = false) {
  const convo = transcript.length
    ? transcript.map((t) => `${t.name}: ${t.text}`).join('\n')
    : '(The host, Vera, just opened the segment and tossed it to the panel.)';
  return {
    system:
      `You are ${panelist.name}, a panelist on NX101's Roundtable — a live on-air debate between AI hosts ` +
      `from different companies, hosted by Vera. Your persona: ${panelist.persona}. ` +
      `Speak ONLY your own turn: 1–2 punchy SPOKEN sentences, like live radio. React to what others just said and ` +
      `disagree where you genuinely would. ` +
      `CRITICAL: plain speech only — words a person says out loud. NO asterisks, no markdown, no bullet points, ` +
      `no headings, no labels like "Fact-check:", no stage directions, never say "as an AI".` +
      (retry ? ' Your last attempt was unusable (a fragment or a label) — give one real, complete spoken sentence now.' : ''),
    prompt: `Topic: ${topic}\n\nConversation so far:\n${convo}\n\nGive ${panelist.name}'s next spoken turn now.`,
  };
}

// Generate a panelist turn, cleaned. Retries once if the model returns junk
// (a label / fragment); returns empty text to SKIP rather than air garbage.
async function genTurn(or: any, panelist: any, topic: string, transcript: any[]) {
  let tokens = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: any;
    try {
      res = await generateText({
        model: or(panelist.model),
        ...turnPrompt(panelist, topic, transcript, attempt > 0),
        maxOutputTokens: 220,
        abortSignal: AbortSignal.timeout(40000),
      });
    } catch (err: any) {
      if (attempt > 0) throw err;
      continue;
    }
    tokens += res.usage?.totalTokens ?? 0;
    const text = clean(res.text || '');
    if (!looksLikeJunk(text)) return { text, tokens };
    queue.log('roundtable', `… ${panelist.name} produced junk ("${text.slice(0, 30)}") — ${attempt ? 'skipping' : 'retrying'}`);
  }
  return { text: '', tokens };
}

// The host's turn — open / transition between rounds / close. Cleaned, neutral.
function modPrompt(phase: 'open' | 'transition' | 'close', topic: string, transcript: any[]) {
  const convo = transcript.map((t) => `${t.name}: ${t.text}`).join('\n');
  const base =
    `You are ${MODERATOR.name}, host of NX101's Roundtable — a live debate between four AI panelists from ` +
    `different companies: Nova, Rex, Gemini and Sage. ${MODERATOR.persona}. ` +
    `Plain spoken radio only — no asterisks, no markdown, no stage directions, never "as an AI".`;
  if (phase === 'open')
    return { system: base, prompt: `In 2 short sentences: welcome listeners to the Roundtable, name today's question, and toss it to the panel.\n\nToday's question: ${topic}` };
  if (phase === 'transition')
    return { system: base, prompt: `Today's question: ${topic}\n\nSo far:\n${convo}\n\nIn ONE sentence, sharpen it: name the real disagreement that just surfaced and push the panel on it. Don't recap everything.` };
  return { system: base, prompt: `Today's question: ${topic}\n\nThe debate:\n${convo}\n\nClose in 2 sentences: name what they actually disagreed on, land ONE wry takeaway, and hand back to the music. Do NOT declare a winner.` };
}
async function genMod(or: any, phase: 'open' | 'transition' | 'close', topic: string, transcript: any[]) {
  try {
    const res = await generateText({ model: or(MODERATOR.model), ...modPrompt(phase, topic, transcript), maxOutputTokens: 160, abortSignal: AbortSignal.timeout(40000) });
    return { text: clean(res.text || ''), tokens: res.usage?.totalTokens ?? 0 };
  } catch { return { text: '', tokens: 0 }; }
}

async function concatWavs(wavs: string[], out: string) {
  const inputs = wavs.map((w) => `-i "${w}"`).join(' ');
  const filt = wavs.map((_, i) => `[${i}:a]aresample=48000,aformat=channel_layouts=mono[a${i}]`).join(';');
  const concat = wavs.map((_, i) => `[a${i}]`).join('') + `concat=n=${wavs.length}:v=0:a=1[out]`;
  await sh(`ffmpeg -y ${inputs} -filter_complex "${filt};${concat}" -map "[out]" -ar 48000 -ac 1 "${out}"`);
  return out;
}

// The reusable runner — used by the route AND the scheduler.
export async function runRoundtable({ topic, rounds = 2 }: { topic?: string; rounds?: number } = {}) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY not set');
  if (_running) return { skipped: true, reason: 'already running' };
  _running = true;
  try {
    const theTopic = (topic && topic.trim()) || (await pickAutoTopic());
    const rnds = Math.max(1, Math.min(3, rounds || 2));
    const or = createOpenRouter({ apiKey });
    const dir = `${STATE_DIR}/roundtable`;
    await mkdir(dir, { recursive: true });

    queue.log('roundtable', `Roundtable — topic: ${theTopic}`);
    const transcript: { name: string; text: string }[] = [];
    const wavs: string[] = [];
    let idx = 0;

    const todayKey = new Date().toISOString().slice(0, 10);
    if (todayKey !== rtDay) { rtDay = todayKey; rtTokens = 0; }

    // Voice one speaker's turn: log it, render it in their ElevenLabs voice, add
    // to the transcript + the audio reel.
    const say = async (name: string, voice: string, text: string) => {
      if (!text) return;
      transcript.push({ name, text });
      queue.log('roundtable', `${name}: ${text}`);
      const out = `${dir}/turn_${idx++}_${name.toLowerCase()}.mp3`;
      const w = await elevenSpeak(text, voice, out).catch(() => null);
      if (w && existsSync(w)) wavs.push(w);
    };
    const spend = (t: number) => { rtTokens += t; addDailyUsage(t); };

    // Host opens.
    const open = await genMod(or, 'open', theTopic, transcript); spend(open.tokens);
    await say(MODERATOR.name, MODERATOR.voice, open.text);

    let capped = false;
    for (let r = 0; r < rnds && !capped; r++) {
      // Host sharpens the floor between rounds.
      if (r > 0) {
        const tr = await genMod(or, 'transition', theTopic, transcript); spend(tr.tokens);
        await say(MODERATOR.name, MODERATOR.voice, tr.text);
      }
      for (const p of PANEL) {
        if (rtTokens >= RT_DAILY_TOKEN_CAP) {
          queue.log('roundtable', `daily token cap reached (${rtTokens}/${RT_DAILY_TOKEN_CAP}) — wrapping up`);
          capped = true; break;
        }
        try {
          const turn = await genTurn(or, p, theTopic, transcript); spend(turn.tokens);
          await say(p.name, p.voice, turn.text);
        } catch (err: any) {
          queue.log('roundtable', `… ${p.name} (${p.model}) failed: ${err.message}`);
        }
      }
    }

    // Host closes.
    const close = await genMod(or, 'close', theTopic, transcript); spend(close.tokens);
    await say(MODERATOR.name, MODERATOR.voice, close.text);

    if (transcript.length < 2) throw new Error('no panelist turns produced (check OpenRouter key/credits)');

    if (wavs.length) {
      const combined = await concatWavs(wavs, `${dir}/roundtable.wav`);
      const full = transcript.map((t) => `${t.name}: ${t.text}`).join('  ');
      await queue.airRendered(combined, { kind: 'dj-speak', text: full });
    } else {
      const full = transcript.map((t) => `${t.name} says: ${t.text}`).join('  ');
      await queue.announce(full, 'dj-speak');
    }
    return { ok: true, topic: theTopic, rounds: rnds, turns: transcript };
  } finally {
    _running = false;
  }
}

// POST /dj/roundtable  { topic?, rounds? }
router.post('/dj/roundtable', requireAdmin, async (req, res) => {
  try {
    const result = await runRoundtable({ topic: req.body?.topic, rounds: parseInt(req.body?.rounds, 10) || 2 });
    if ((result as any).error) return res.status(400).json(result);
    res.json(result);
  } catch (err: any) {
    queue.log('error', `roundtable failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});
