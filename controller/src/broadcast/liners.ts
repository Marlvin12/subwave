// NX101 — the Liner Bank.
//
// 70 curated, tone-tagged on-air liners (research/radio_zero_punchlines.csv,
// mined from real station slogan banks + BBC R1 show language + DJ-patter craft),
// bundled as liners.json. They give the most-repeated talk — station IDs,
// sweepers, greetings, sign-offs — a deep, branded, NON-repeating pool instead of
// a hardcoded handful, and carry the AI-self-aware voice no human station can use
// ("No DJ ever calls in sick"). Liners are filtered by category + daypart + tone,
// have their [SLOT]s filled from live context, and won't repeat until the pool
// for that category cycles.

import { readFileSync } from 'node:fs';

export interface Liner { id: string; category: string; daypart: string; tone: string; text: string; note: string; }

let BANK: Liner[] = [];
try {
  BANK = JSON.parse(readFileSync(new URL('./liners.json', import.meta.url), 'utf8'));
} catch { BANK = []; }

// Map a daypart KEY (dayparts.ts) to the coarse daypart families the liner CSV
// tags with, so a "morning"-tagged liner matches Morning Drive / Weekend Breakfast.
function daypartFamily(key?: string): string {
  if (!key) return 'any';
  if (/morning|breakfast/.test(key)) return 'morning';
  if (/midday|wkndMidday|countdown/.test(key)) return 'midday';
  if (/afternoon/.test(key)) return 'afternoon';
  if (/evening/.test(key)) return 'evening';
  if (/overnight|latenight|satNight|sunEvening/.test(key)) return 'overnight';
  return 'any';
}

// Fill [SLOT] placeholders from live context. Returns null if the liner needs a
// slot we can't supply (so we never air "good morning, [NAME]").
function fillSlots(text: string, ctx: any): string | null {
  const now = new Date();
  const h = now.getHours();
  const sub: Record<string, string | null> = {
    TIME: `${((h % 12) || 12)}:${String(now.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`,
    HOUR: String((h % 12) || 12),
    ARTIST: ctx?.nowPlaying?.artist || ctx?.track?.artist || null,
    TRACK: ctx?.nowPlaying?.title || ctx?.track?.title || null,
    TEMP: ctx?.weather?.temp != null ? `${ctx.weather.temp} degrees` : null,
    HIGH: ctx?.weather?.high != null ? `${ctx.weather.high} degrees` : null,
    CONDITION: ctx?.weather?.condition ? String(ctx.weather.condition).toLowerCase() : null,
    PLACE: ctx?.location || null,
    NAME: null,   // no listener identity → liners needing [NAME] are skipped
  };
  let out = text; const need = text.match(/\[[A-Z]+\]/g) || [];
  for (const slot of need) {
    const k = slot.slice(1, -1); const v = sub[k];
    if (v == null) return null;
    out = out.split(slot).join(v);
  }
  return out;
}

// Per-category ring buffer of recently aired liner ids → don't repeat until the
// category's eligible pool cycles.
const recent: Record<string, string[]> = {};
function remember(cat: string, id: string) {
  (recent[cat] ||= []).push(id);
  if (recent[cat].length > 12) recent[cat].shift();
}

export interface PickOpts { categories: string[]; daypartKey?: string; tone?: string; ctx?: any; }

/**
 * Pick one liner: filter by category, then daypart (with 'any' always eligible)
 * and optional tone, drop any whose slots can't be filled, prefer ones not aired
 * recently, and fill placeholders. Relaxes daypart→tone→recency before giving up.
 * Returns the spoken string, or null if nothing fits.
 */
export function pickLiner(opts: PickOpts): string | null {
  const fam = daypartFamily(opts.daypartKey);
  const inCats = BANK.filter((l) => opts.categories.includes(l.category));
  // candidate filters, from strict to loose
  const tries = [
    (l: Liner) => (l.daypart === 'any' || l.daypart === fam) && (!opts.tone || l.tone === opts.tone),
    (l: Liner) => (l.daypart === 'any' || l.daypart === fam),
    (_l: Liner) => true,
  ];
  for (const pred of tries) {
    const pool = inCats.filter(pred)
      .map((l) => ({ l, text: fillSlots(l.text, opts.ctx) }))
      .filter((x) => x.text) as { l: Liner; text: string }[];
    if (!pool.length) continue;
    const cat = opts.categories[0];
    const fresh = pool.filter((x) => !(recent[cat] || []).includes(x.l.id));
    const chosen = (fresh.length ? fresh : pool)[Math.floor(Math.random() * (fresh.length ? fresh.length : pool.length))];
    remember(cat, chosen.l.id);
    return chosen.text;
  }
  return null;
}

export function linerBankSize(): number { return BANK.length; }
