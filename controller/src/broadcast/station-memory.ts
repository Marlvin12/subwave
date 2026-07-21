// NX101 — Station Memory.
//
// The connective tissue: a rolling log of notable things that have actually
// aired (a dedication, the Question of the Day, a debate, a striking feature).
// The host can CALL BACK to them ("earlier you were telling us cereal is soup…")
// so the station feels like it remembers its own day, not a fresh feed each hour.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { STATE_DIR } from '../config.js';

const FILE = `${STATE_DIR}/moments.json`;
export type Moment = { kind: string; text: string; ts: number };

let _moments: Moment[] | null = null;

async function load(): Promise<Moment[]> {
  if (_moments) return _moments;
  if (!existsSync(FILE)) { _moments = []; return _moments; }
  try { _moments = JSON.parse(await readFile(FILE, 'utf8')); } catch { _moments = []; }
  return _moments!;
}
async function save() {
  try {
    await mkdir(STATE_DIR, { recursive: true });
    const tmp = `${FILE}.tmp`;
    await writeFile(tmp, JSON.stringify((_moments || []).slice(-50), null, 2));
    await rename(tmp, FILE);
  } catch { /* best effort */ }
}

// Record a notable on-air moment. Fire-and-forget from the air paths.
export async function remember(kind: string, text: string): Promise<void> {
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!t) return;
  const list = await load();
  list.push({ kind, text: t, ts: Date.now() });
  await save();
}

// Recent moments (newest first), optionally fresh within `maxAgeH` hours.
export async function recentMoments(n = 5, maxAgeH = 12): Promise<Moment[]> {
  const cutoff = Date.now() - maxAgeH * 3600 * 1000;
  return (await load()).filter((m) => m.ts >= cutoff).slice(-n).reverse();
}

// A short callback phrase the host can weave in — a random recent moment, or ''.
// e.g. "Earlier today: we asked whether cereal counts as soup."
export async function callbackLine(): Promise<string> {
  const m = await recentMoments(6, 10);
  if (!m.length) return '';
  const pick = m[Math.floor(Math.random() * m.length)];
  return pick.text;
}
