import type { Config } from '../config/env.js';

export type TtsErrorCode = 'tts_not_configured' | 'tts_text_too_long' | 'tts_unavailable' | 'tts_bad_response';

export class TtsError extends Error {
  constructor(
    public readonly code: TtsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TtsError';
  }
}

interface GeminiPart {
  inlineData?: { data?: string; mimeType?: string };
}
interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: GeminiPart[] } }>;
  error?: { message?: string };
}

/** Gemini's TTS models return raw PCM; the mime type names the sample rate, e.g. "audio/L16;codec=pcm;rate=24000". */
function sampleRateOf(mimeType: string | undefined): number {
  const m = /rate=(\d+)/.exec(mimeType ?? '');
  return m ? Number(m[1]) : 24000;
}

/** Wrap headerless 16-bit mono PCM in a minimal WAV (RIFF) header so any <audio> element can play it directly. */
function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  const dataSize = pcm.length;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate (16-bit mono)
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcm]);
}

export interface TtsOptions {
  fetchImpl?: typeof fetch;
}

/**
 * Speech synthesis via the Gemini API, called directly (OpenRouter does not carry audio output for these models).
 * Returns a playable WAV file. Never invents audio: a provider error or an empty response throws.
 */
export async function synthesizeSpeech(cfg: Config['tts'], text: string, opts: TtsOptions = {}): Promise<{ wav: Buffer; model: string; characters: number }> {
  if (!cfg.apiKey) throw new TtsError('tts_not_configured', 'Text-to-speech is not configured on this server.');
  const clean = text.trim();
  if (clean.length > cfg.maxChars) throw new TtsError('tts_text_too_long', `Text is too long to speak (max ${cfg.maxChars} characters).`);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetchImpl(`${cfg.baseUrl}/models/${cfg.model}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: clean }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice } } } },
      }),
    });
    const body = (await res.json().catch(() => null)) as GeminiResponse | null;
    if (!res.ok || !body) throw new TtsError('tts_unavailable', body?.error?.message ?? `TTS provider returned HTTP ${res.status}`);
    const part = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part?.inlineData?.data) throw new TtsError('tts_bad_response', 'TTS provider returned no audio.');
    const pcm = Buffer.from(part.inlineData.data, 'base64');
    if (pcm.length === 0) throw new TtsError('tts_bad_response', 'TTS provider returned empty audio.');
    return { wav: pcmToWav(pcm, sampleRateOf(part.inlineData.mimeType)), model: cfg.model, characters: clean.length };
  } catch (err) {
    if (err instanceof TtsError) throw err;
    const aborted = err instanceof Error && err.name === 'AbortError';
    throw new TtsError('tts_unavailable', aborted ? 'TTS provider timed out.' : err instanceof Error ? err.message : 'network error');
  } finally {
    clearTimeout(timer);
  }
}
