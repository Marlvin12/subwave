// NX101 — the Daypart Grid (the MACRO grid).
//
// Real radio runs on two nested grids: dayparts (the shape of the day) and the
// hot clock (the shape of the hour). This file is the daypart grid as DATA,
// lifted straight from the programming research (research/radio_dayparts.csv):
// each block carries its audience-appropriate mood, music:talk ratio, energy
// band + target tempo, and host persona. Energy is a CURVE — it ramps up into
// the two commute peaks (breakfast + drive-home) and down into overnight — not
// a constant. Weekends bend the grid (Saturday-night party, Sunday-morning calm,
// the Sunday chart countdown), so we model three day-types.
//
// Everything daypart-aware (the schedule grid, talk cadence, music energy, host
// enthusiasm, the hot clock) reads from here so the whole station moves on ONE
// coherent clock instead of scattered guesses.

export type TalkLevel = 'heavy' | 'light' | 'music-only';
export type Energy = 'low' | 'medium' | 'high';

export interface Daypart {
  key: string;
  name: string;          // on-air display name
  mood: string;          // one of settings.SHOW_MOODS — steers music selection
  talk: number;          // talk fraction 0..1 (1 - music:talk). 0.5 = 50:50 morning show
  energy: Energy;        // music energy band the picker soft-prefers
  bpm: [number, number]; // target tempo window (from the research)
  persona: string;       // host persona name → its own ElevenLabs voice
  blurb: string;         // what the block is for (used in the schedule UI)
}

// The block dictionary. Keys are stable ids used by the schedule grid + hot clock.
export const DAYPARTS: Record<string, Daypart> = {
  overnight:     { key: 'overnight',     name: 'Overnight',         mood: 'night',      talk: 0.10, energy: 'low',    bpm: [70, 100],  persona: 'Vesper',  blurb: 'Soft music for insomniacs, shift workers and night drivers. Deep cuts, gold, minimal interruptions.' },
  morning:       { key: 'morning',       name: 'Morning Drive',     mood: 'morning',    talk: 0.50, energy: 'high',   bpm: [100, 128], persona: 'Vega',    blurb: 'The flagship. Biggest audience — news, weather, banter and hits to start the day.' },
  midday:        { key: 'midday',        name: 'Midday',            mood: 'energetic',  talk: 0.25, energy: 'medium', bpm: [95, 120],  persona: 'Marlowe', blurb: 'The at-work companion: more music, fewer breaks, requests and lunchtime features.' },
  afternoon:     { key: 'afternoon',     name: 'Afternoon Drive',   mood: 'driving',    talk: 0.45, energy: 'high',   bpm: [105, 128], persona: 'Rhodes',  blurb: "The second peak. Recaps the day's news, upbeat hits, drive-home energy." },
  evening:       { key: 'evening',       name: 'Evening',           mood: 'evening',    talk: 0.35, energy: 'medium', bpm: [100, 125], persona: 'Lux',     blurb: 'Appointment listening — specialty shows, new music, themed nights.' },
  latenight:     { key: 'latenight',     name: 'Late Night',        mood: 'calm',       talk: 0.20, energy: 'low',    bpm: [70, 105],  persona: 'Vesper',  blurb: 'The wind-down: mellow music, dedications, underground gets airtime.' },
  // --- weekend overlay ---
  wkndBreakfast: { key: 'wkndBreakfast', name: 'Weekend Breakfast', mood: 'sunny',      talk: 0.40, energy: 'medium', bpm: [95, 120],  persona: 'Vega',    blurb: 'A slower weekend breakfast — lighter chat, brunch vibe, no commute urgency.' },
  wkndMidday:    { key: 'wkndMidday',    name: 'Weekend Day',       mood: 'energetic',  talk: 0.30, energy: 'medium', bpm: [100, 120], persona: 'Marlowe', blurb: 'Leisure listening — throwbacks, music marathons, weekend features.' },
  satNight:      { key: 'satNight',      name: 'Saturday Night',    mood: 'celebratory',talk: 0.15, energy: 'high',   bpm: [120, 135], persona: 'Lux',     blurb: 'The big specialty night — continuous club/dance/party mixes, dancefloor energy.' },
  sunMorning:    { key: 'sunMorning',    name: 'Sunday Morning',    mood: 'spiritual',  talk: 0.45, energy: 'low',    bpm: [80, 110],  persona: 'Vesper',  blurb: 'Gentle Sunday — reflective, easy listening, brunch jazz and calm talk.' },
  sunCountdown:  { key: 'sunCountdown',  name: 'The Sunday Countdown', mood: 'celebratory', talk: 0.30, energy: 'high', bpm: [100, 128], persona: 'Rhodes', blurb: 'The chart rundown — a global Sunday institution. Big hits, listener votes, appointment listening.' },
  sunEvening:    { key: 'sunEvening',    name: 'Sunday Wind-down',  mood: 'reflective', talk: 0.20, energy: 'low',    bpm: [70, 100],  persona: 'Vesper',  blurb: 'Easing into the week — quiet, smooth, reflective, dedications.' },
};

// Hour → daypart key, one 24-slot map per day-type. This is the shape of the day.
// Energy ramps up into the 08:00 + 17:00 peaks and down into overnight.
const H = (key: string, from: number, to: number, map: string[]) => { for (let h = from; h <= to; h++) map[h] = key; };

function weekdayMap(): string[] {
  const m = Array(24).fill('overnight');
  H('overnight', 0, 4, m); H('morning', 5, 9, m); H('midday', 10, 14, m);
  H('afternoon', 15, 18, m); H('evening', 19, 21, m); H('latenight', 22, 23, m);
  return m;
}
function saturdayMap(): string[] {
  const m = Array(24).fill('overnight');
  H('overnight', 0, 5, m); H('wkndBreakfast', 6, 9, m); H('wkndMidday', 10, 14, m);
  H('afternoon', 15, 18, m); H('satNight', 19, 23, m);
  return m;
}
function sundayMap(): string[] {
  const m = Array(24).fill('overnight');
  H('overnight', 0, 5, m); H('sunMorning', 6, 11, m); H('sunCountdown', 12, 17, m);
  H('sunEvening', 18, 23, m);
  return m;
}

// day index 0=Sun … 6=Sat, matching JS Date.getDay() and subwave's schedule grid.
const WEEKDAY = weekdayMap(), SATURDAY = saturdayMap(), SUNDAY = sundayMap();
function mapForDay(day: number): string[] {
  return day === 0 ? SUNDAY : day === 6 ? SATURDAY : WEEKDAY;
}

/** The daypart in effect at `date` (local time). */
export function daypartAt(date = new Date()): Daypart {
  const key = mapForDay(date.getDay())[date.getHours()] || 'overnight';
  return DAYPARTS[key] || DAYPARTS.overnight;
}

/** How chatty the booth should be right now — derived from the music:talk ratio. */
export function talkLevelOf(dp: Daypart): TalkLevel {
  if (dp.talk < 0.22) return 'music-only';
  if (dp.talk >= 0.45) return 'heavy';
  return 'light';
}
export function talkLevelAt(date = new Date()): TalkLevel { return talkLevelOf(daypartAt(date)); }
export function energyAt(date = new Date()): Energy { return daypartAt(date).energy; }

// 7×24 grid of daypart keys — what syncShows paints the schedule from, and the
// player mirrors. day 0=Sun … 6=Sat.
export function scheduleGrid(): string[][] {
  return Array.from({ length: 7 }, (_, day) => mapForDay(day).slice());
}

// The distinct dayparts that become subwave "shows", in the order they should be
// created. Each is a real, manager-owned show with its own host + voice.
export function showDayparts(): Daypart[] {
  const seen = new Set<string>(); const out: Daypart[] = [];
  for (const day of [1, 6, 0]) for (const key of mapForDay(day)) {
    if (!seen.has(key)) { seen.add(key); out.push(DAYPARTS[key]); }
  }
  return out;
}
