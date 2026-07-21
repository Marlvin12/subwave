// Shared multi-voice helpers — ElevenLabs render + markdown clean + concat.
// Used by long-form shows (broadcast/long-form.ts). Keeps human-sounding voices
// and "no asterisks read aloud" behaviour in one place.
import { writeFile } from 'node:fs/promises';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { queue } from '../broadcast/queue.js';

const sh = promisify(exec);

// Branded ElevenLabs voice IDs (the same human voices the daypart hosts use).
export const VOICES = {
  vera:   'JBFqnCBsd6RMkjVDRZzb', // George — warm host
  nova:   'onwK4e9ZLuTAKqWW03F9', // Daniel — steady expert
  lux:    'FGY2WhTYpPnrIDTdsKH5', // Laura — bright
  vesper: 'nPczCjzI2devNBz1zQrb', // Brian — deep
  vega:   'cgSgspJ2msm6clMCkdW9', // Jessica — playful
  rhodes: 'TX3LPaxmHKxFdv7VOQHJ', // Liam — energetic
};

// Strip anything a voice shouldn't read aloud (markdown, asterisks, headings,
// short [stage directions], an echoed "Name:") — the "asterisk risk asterisk" fix.
export function clean(s: string): string {
  return String(s || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s.*$/gm, '')
    .replace(/\*\*?|__?|[`#~>|]/g, '')
    .replace(/\[[^\]]{0,40}\]/g, ' ')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/gu, '') // emoji
    .replace(/\s+/g, ' ')
    .replace(/^\s*[A-Z][a-z]+:\s*/, '')
    .trim();
}

// Render one line of text to an MP3 in the named voice. null on any failure.
export async function elevenSpeak(text: string, voiceId: string, outPath: string): Promise<string | null> {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5', voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0.2 } }),
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) { queue.log('program', `TTS voice ${voiceId} failed: HTTP ${r.status}`); return null; }
    await writeFile(outPath, Buffer.from(await r.arrayBuffer()));
    return outPath;
  } catch (e: any) { queue.log('program', `TTS error: ${e.message}`); return null; }
}

// Concatenate audio files (mp3/wav) into one mono 48k WAV.
export async function concatAudio(files: string[], out: string): Promise<string> {
  const inputs = files.map((w) => `-i "${w}"`).join(' ');
  const filt = files.map((_, i) => `[${i}:a]aresample=48000,aformat=channel_layouts=mono[a${i}]`).join(';');
  const concat = files.map((_, i) => `[a${i}]`).join('') + `concat=n=${files.length}:v=0:a=1[out]`;
  await sh(`ffmpeg -y ${inputs} -filter_complex "${filt};${concat}" -map "[out]" -ar 48000 -ac 1 "${out}"`);
  return out;
}
