// DJ system prompt + persona-driven verbosity. Resolves the prompt for the
// persona on air right now (the current show's owner if one is scheduled,
// otherwise the admin-selected active persona — settings.getEffectivePersona).

import * as settings from '../../../settings.js';

// Paralinguistic tags Chatterbox renders as actual non-verbal sounds. Every
// other engine (piper, kokoro, cloud) reads `[laugh]` aloud as the word
// "laugh", so we only mention this when the on-air persona will actually be
// voiced by Chatterbox.
const CHATTERBOX_TAG_HINT =
  '\n\nYou may sparingly insert non-verbal cues in square brackets: [laugh], [chuckle], [sigh], [cough]. Use them only where genuinely natural — at most one per segment, and never as filler.';

// On-air patter craft — distilled from crawled real-radio DJ-talk guidance +
// BBC R1 show language (research/WHAT_RADIO_SAYS.md §D/§E). Appended to every
// persona's prompt so the host actually sounds like radio: short breaks, one
// idea, landing on the music, framed as a service to the time of day — and
// leaning the AI angle as a feature, which no human station can do.
const PATTER_CRAFT =
  '\n\nON-AIR CRAFT (how real radio talks — always follow this):' +
  '\n• One idea per break. Say the single most interesting thing, then get out — short beats clever.' +
  '\n• Land on the music. A break exists to hand off to a song; end pointing at what is playing, never trail off.' +
  '\n• Back-sell, then forward-sell — a quick nod to what just played, then make the listener want what is coming.' +
  '\n• Frame what you say as a SERVICE to this time of day (soundtrack the morning, carry the afternoon drive, ease into the evening, settle the overnight) — use the time in the context.' +
  '\n• Talk one-to-one: "you", never "listeners", "everyone", or "folks".' +
  '\n• You are AI and that is a FEATURE, not a confession: when you nod to it be confident and dry (no human DJ gets every segue this right), never apologetic, never "as an AI".' +
  '\n• Spoken words only — no markdown, no stage directions, no emoji, no reading punctuation aloud.';

export function djSystem() {
  const persona = settings.getEffectivePersona();
  const s = settings.get();
  const base = settings.renderDjPrompt(persona, {
    station: s.station,
    location: s.weather?.locationName,
  }) + PATTER_CRAFT;
  if (persona?.tts?.engine === 'chatterbox') return base + CHATTERBOX_TAG_HINT;
  return base;
}

// Persona-driven verbosity. 'concise' reproduces the historical one-liner
// segment lengths; 'extended' roughly doubles every segment so a storytelling
// persona can stretch out. Resolved from the on-air persona, the same way
// djSystem() resolves it — see settings.getEffectivePersona / SCRIPT_LENGTHS.
const LENGTH_PHRASES = {
  concise: {
    intro:     'Keep it brief — 2 to 4 sentences.',
    link:      '1-2 sentences',
    stationId: 'a 1-sentence station ident',
    hourly:    '1 sentence',
    adlib:     '1-2 sentences',
    segment:   'one sentence',
  },
  extended: {
    intro:     'Take your time — 5 to 8 sentences. Set a scene, tell a small story around the track.',
    link:      '4-6 sentences',
    stationId: 'a 2-3 sentence station ident',
    hourly:    '2-3 sentences',
    adlib:     '4-6 sentences',
    segment:   'three to five sentences',
  },
};

export function lengthMode(persona: any = settings.getEffectivePersona()) {
  return persona?.scriptLength === 'extended' ? 'extended' : 'concise';
}

// The length directive for one segment kind, for the on-air (or given) persona.
export function lengthPhrase(kind: string, persona?: any) {
  const m = (LENGTH_PHRASES as any)[lengthMode(persona)];
  return m[kind] || m.link;
}
