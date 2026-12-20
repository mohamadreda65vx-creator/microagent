import type { AiService } from './service.js';

/** Map a WhatsApp/Telegram audio mime type to the format name the provider expects. */
export function audioFormat(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('wav')) return 'wav';
  if (m.includes('aac')) return 'aac';
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('flac')) return 'flac';
  if (m.includes('webm')) return 'webm';
  return 'ogg';
}

const PROMPT =
  'Transcribe this voice message exactly as spoken. Keep the original language and dialect (Egyptian, Gulf or other Arabic dialects, English, or a mix) and write Arabic in Arabic letters. Do not translate, summarise, correct or add anything. Do not describe the audio. If there is no speech, or it cannot be understood, answer with exactly: [unclear]. Output only the transcript.';

export async function transcribeAudio(ai: AiService, tenantId: string, file: { data: Buffer; mime: string }, model: string): Promise<{ text: string; model: string; costUsd: number | null } | null> {
  const r = await ai.complete({ tenantId, purpose: 'transcription' }, { model, temperature: 0, maxTokens: 1500, messages: [{ role: 'user', content: PROMPT }], audio: { data: file.data.toString('base64'), format: audioFormat(file.mime) } });
  const text = r.text.trim();
  if (!text || /^\[unclear\]$/i.test(text)) return null;
  return { text, model: r.model, costUsd: r.costUsd };
}
