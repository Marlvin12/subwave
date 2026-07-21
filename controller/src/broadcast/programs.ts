// NX101 — Programs (recurring appointment shows).
// Named franchises on fixed weekly slots, drawing on the LIVE news desk so each
// episode is current. Debate programs end with a dated prediction that the
// "Called It / Blew It" show later scores (the prediction-ledger creativity layer).
import { z } from 'zod';
import { getStories, headlineLines } from './news-desk.js';
import { runRoundtable } from '../routes/roundtable.js';
import { addPrediction, getDuePredictions, markScored, recordVerdict, ledgerStandings } from './predictions.js';
import { djText, djObject } from '../llm/sdk.js';
import { queue } from './queue.js';
import { runShow } from './long-form.js';
import { poseQuestion, airReplies, airDedications, airMailbag } from './listener-desk.js';
import { remember } from './station-memory.js';

export type Program = { id: string; name: string; cron: string; desc: string; run: () => Promise<void> };

// Strip anything an LLM might add that TTS would read as gibberish: markdown
// headings/bullets/emphasis, labels, code, stray symbols. Spoken radio only.
const clean = (t: string) =>
  String(t || '')
    .replace(/^#{1,6}\s.*$/gm, '')           // drop heading lines
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*[-*•]\s+/gm, '')           // bullet markers
    .replace(/[#*`_>~|]+/g, '')              // markdown chars
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/gu, '') // emoji
    .replace(/\n{2,}/g, ' ').replace(/\s{2,}/g, ' ').trim();

// --- Generic "This Week in X" debate, grounded in a news-desk beat ----------
async function weeklyDebate(showName: string, beat: string, extra = '') {
  const items = getStories({ topic: beat, max: 6 });
  if (!items.length) { queue.log('program', `${showName} — no fresh ${beat} news, skipping`); return; }
  const heads = items.slice(0, 4).map((s) => s.title).join('; ');
  const topic =
    `${showName.toUpperCase()} on NX101 — open by naming the show, then the panel debates the week's ` +
    `biggest ${beat} stories: ${heads}. What actually matters, what's hype, and what it means. ` +
    `Disagree where you genuinely would. ${extra}` +
    `END with ONE concrete, dated prediction for the week ahead, clearly stated.`;
  queue.log('program', `Program: ${showName} (${items.length} ${beat} stories)`);
  const res: any = await runRoundtable({ topic, rounds: 2 });
  if (res?.ok && res.turns?.length) {
    const last = res.turns[res.turns.length - 1];
    await addPrediction(showName, last.name, last.text, 7);   // bank the closing prediction
  }
  void remember('debate', `On ${showName}, the panel debated ${items[0]?.title || `the week in ${beat}`}.`);
}

// --- The Pulse: daily host-read news spine ----------------------------------
async function thePulse() {
  const top = [
    ...getStories({ topic: 'world', max: 2 }),
    ...getStories({ topic: 'tech', max: 1 }),
    ...getStories({ topic: 'ai', max: 1 }),
  ].slice(0, 3);
  if (!top.length) { queue.log('program', 'The Pulse — no news, skipping'); return; }
  const lines = top.map((s, i) => `${i + 1}. ${s.title} (${s.source})`).join('\n');
  let script = '';
  try {
    script = await djText({
      system: 'You are the NX101 news anchor. Output ONLY the words to be spoken — no title, no heading, no labels, no markdown, no "as an AI". A tight ~30–45 second brief of the top 3 stories for live radio: crisp, plain, conversational. After the three, close with ONE striking number or fact if the stories contain one. Vary your phrasing each time.',
      prompt: `Top stories right now:\n${lines}\n\nWrite the on-air brief (spoken words only).`,
      maxOutputTokens: 240,
    });
  } catch { /* template fallback */ }
  script = clean(script);
  if (!script) script = `Your headlines right now. ${top.map((s) => s.title).join('. ')}.`;
  queue.log('program', 'Program: The Pulse');
  await queue.announce(script, 'dj-speak');
}

// --- Called It / Blew It: score past predictions against the news -----------
// Structured: each due prediction gets a recorded verdict (drives The Ledger
// standings) AND a spoken line, in one djObject call.
async function calledItBlewIt() {
  const due = await getDuePredictions(3);
  if (!due.length) { queue.log('program', 'Called It / Blew It — no due predictions'); return; }
  const evidence = headlineLines(undefined, 12).join('\n');
  const block = due.map((p, i) => `[${i}] (${p.show}, by ${p.by}) "${p.text}"`).join('\n');
  let obj: any = null;
  try {
    obj = await djObject({
      system: 'You host NX101\'s "Called It / Blew It" — you revisit the station\'s past on-air predictions and judge each one against recent headlines, briefly and wittily. Plain spoken radio, no markdown, no "as an AI".',
      prompt: `Predictions now due (by index):\n${block}\n\nRecent headlines as evidence:\n${evidence}\n\nFor each prediction give a verdict (called = it happened, blew = it didn't, toosoon = not resolved yet) and a one-sentence spoken judgement. Then an `+
        `intro line naming the segment and a closing line.`,
      schema: z.object({
        intro: z.string(),
        items: z.array(z.object({ index: z.number(), verdict: z.enum(['called', 'blew', 'toosoon']), line: z.string() })),
        outro: z.string(),
      }),
      kind: 'called-it',
    });
  } catch { /* fall through to plain marking */ }
  if (obj?.items?.length) {
    const verdicts = obj.items.filter((x: any) => due[x.index]).map((x: any) => ({ id: due[x.index].id, verdict: x.verdict }));
    await recordVerdict(verdicts);
    const script = clean([obj.intro, ...obj.items.map((x: any) => x.line), obj.outro].join(' '));
    if (script) { queue.log('program', 'Program: Called It / Blew It'); await queue.announce(script, 'dj-speak'); }
  } else {
    await markScored(due.map((p) => p.id));   // degrade: at least don't re-score them
  }
}

// --- The Ledger: the running prediction scoreboard, by host -----------------
async function theLedger() {
  const standings = await ledgerStandings();
  if (!standings.length) { queue.log('program', 'The Ledger — no scored predictions yet'); return; }
  const table = standings.map((s) => `${s.by}: ${s.called} called, ${s.blew} blew, ${s.toosoon} too soon`).join('\n');
  let script = '';
  try {
    script = await djText({
      system: 'You host "The Ledger" on NX101 — the running scoreboard of which AI host has the best prediction record. Read the standings on air like a sports table: name the leader, the one who keeps blowing it, a wry line. Open by naming the segment. Plain spoken radio, no markdown, no "as an AI".',
      prompt: `Current standings (called / blew / too soon):\n${table}\n\nWrite the rundown.`,
      maxOutputTokens: 220,
    });
  } catch { /* skip */ }
  script = clean(script);
  if (script) { queue.log('program', 'Program: The Ledger'); await queue.announce(script, 'dj-speak'); void remember('ledger', `On The Ledger, ${standings[0].by} is leading the prediction scoreboard.`); }
}

const NO_ADVICE = 'Educational only — never financial advice, no buy/sell calls. ';

export const PROGRAMS: Program[] = [
  { id: 'this-week-in-ai',      name: 'This Week in AI',      cron: '30 10 * * 1', desc: 'Mon 10:30 — the panel debates the week’s AI breakthroughs.', run: () => weeklyDebate('This Week in AI', 'ai') },
  { id: 'this-week-in-tech',    name: 'This Week in Tech',    cron: '30 10 * * 3', desc: 'Wed 10:30 — the week in tech, debated.', run: () => weeklyDebate('This Week in Tech', 'tech') },
  { id: 'this-week-in-science', name: 'This Week in Science', cron: '0 11 * * 3',  desc: 'Wed 11:00 — the week’s science & space.', run: () => weeklyDebate('This Week in Science', 'science') },
  { id: 'the-culture-wire',     name: 'The Culture Wire',     cron: '0 13 * * 4',  desc: 'Thu 13:00 — film, music, internet culture.', run: () => weeklyDebate('The Culture Wire', 'culture') },
  { id: 'markets-roundup',      name: 'The Markets Roundup',  cron: '30 16 * * 5', desc: 'Fri 16:30 — markets & crypto, signal vs noise.', run: () => weeklyDebate('The Markets Roundup', 'markets', NO_ADVICE) },
  { id: 'the-pulse',            name: 'The Pulse',            cron: '0 7,12,17 * * *', desc: 'Daily 07/12/17 — host-read top-3 news brief.', run: thePulse },
  { id: 'called-it-blew-it',    name: 'Called It / Blew It',  cron: '0 10 * * 1',  desc: 'Mon 10:00 — scoring last week’s predictions.', run: calledItBlewIt },
  { id: 'the-ledger',           name: 'The Ledger',           cron: '0 12 * * 5',  desc: 'Fri 12:00 — the running prediction scoreboard by host.', run: theLedger },
  // Long-form (10–20 min, aired over real music) — the station's appointment shows.
  { id: 'deep-field',           name: 'The Deep Field',       cron: '0 18 * * 0',  desc: 'Sun 18:00 — a narrated deep-dive on one subject (host + expert).', run: () => runShow('deep-field') },
  { id: 'life-in-five-songs',   name: 'Life in Five Songs',   cron: '0 17 * * 6',  desc: 'Sat 17:00 — a guest tells their life through five songs.', run: () => runShow('life-in-five-songs') },
  // Listener layer — the two-way franchises.
  { id: 'the-question',         name: 'The Question',         cron: '30 8 * * *',  desc: 'Daily 08:30 — poses the Question of the Day, invites answers.', run: async () => { await poseQuestion(); } },
  { id: 'your-answers',         name: 'Your Answers',         cron: '30 13,18 * * *', desc: 'Daily 13:30 & 18:30 — reads listener answers + the mailbag.', run: async () => { await airReplies(3); await airMailbag(1); } },
  { id: 'dedications',          name: 'Dedications',          cron: '30 21 * * *', desc: 'Daily 21:30 — listener dedications and shout-outs.', run: async () => { await airDedications(3); } },
];

export function runProgram(id: string): Promise<void> {
  const p = PROGRAMS.find((x) => x.id === id);
  if (!p) throw new Error(`unknown program: ${id}`);
  return p.run();
}

export function startPrograms(cron: any) {
  for (const p of PROGRAMS) {
    cron.schedule(p.cron, () => p.run().catch((e: any) => queue.log('error', `program ${p.id}: ${e.message}`)));
  }
  queue.log('scheduler', `Programs scheduled: ${PROGRAMS.map((p) => `${p.name} [${p.cron}]`).join(' · ')}`);
}

export function programList() {
  return PROGRAMS.map((p) => ({ id: p.id, name: p.name, cron: p.cron, desc: p.desc }));
}
