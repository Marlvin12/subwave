// NX101 — Prediction Ledger ("Called It / Blew It").
// Programs end with a dated prediction; this stores them and resurfaces the
// due ones for an on-air verdict — a running track record across episodes, the
// cross-show memory/callback the research says makes a station feel alive.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { STATE_DIR } from '../config.js';

const FILE = `${STATE_DIR}/predictions.json`;

export type Verdict = 'called' | 'blew' | 'toosoon';
export type Prediction = { id: string; show: string; by: string; text: string; madeAt: number; dueAt: number; scored: boolean; verdict?: Verdict };

async function load(): Promise<Prediction[]> {
  if (!existsSync(FILE)) return [];
  try { return JSON.parse(await readFile(FILE, 'utf8')); } catch { return []; }
}
// atomic write (temp + rename) so a crash mid-write can't corrupt the ledger
async function save(list: Prediction[]) {
  await mkdir(STATE_DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(list, null, 2));
  await rename(tmp, FILE);
}

const DAY = 24 * 60 * 60 * 1000;

export async function addPrediction(show: string, by: string, text: string, dueInDays = 7): Promise<void> {
  const t = (text || '').trim();
  if (t.length < 12) return;
  const list = await load();
  list.push({
    id: `p_${list.length}_${Math.floor(Math.random() * 1e6)}`,
    show, by, text: t.slice(0, 500), madeAt: Date.now(), dueAt: Date.now() + dueInDays * DAY, scored: false,
  });
  // keep the ledger bounded
  await save(list.slice(-200));
}

export async function getDuePredictions(max = 3): Promise<Prediction[]> {
  const now = Date.now();
  return (await load()).filter((p) => !p.scored && p.dueAt <= now).slice(0, max);
}

export async function getRecent(max = 5): Promise<Prediction[]> {
  return (await load()).slice(-max).reverse();
}

export async function markScored(ids: string[]): Promise<void> {
  const set = new Set(ids);
  const list = await load();
  for (const p of list) if (set.has(p.id)) p.scored = true;
  await save(list);
}

// Record the verdict for a scored prediction (drives The Ledger standings).
export async function recordVerdict(verdicts: { id: string; verdict: Verdict }[]): Promise<void> {
  const map = new Map(verdicts.map((v) => [v.id, v.verdict]));
  const list = await load();
  for (const p of list) if (map.has(p.id)) { p.verdict = map.get(p.id); p.scored = true; }
  await save(list);
}

// Per-host running record (called / blew / too-soon) across all scored predictions.
export async function ledgerStandings(): Promise<{ by: string; called: number; blew: number; toosoon: number }[]> {
  const tally: Record<string, { called: number; blew: number; toosoon: number }> = {};
  for (const p of await load()) {
    if (!p.verdict) continue;
    const t = (tally[p.by] ||= { called: 0, blew: 0, toosoon: 0 });
    if (p.verdict === 'called') t.called++;
    else if (p.verdict === 'blew') t.blew++;
    else t.toosoon++;
  }
  return Object.entries(tally).map(([by, t]) => ({ by, ...t })).sort((a, b) => (b.called - b.blew) - (a.called - a.blew));
}
