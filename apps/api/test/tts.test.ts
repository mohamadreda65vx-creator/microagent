import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { synthesizeSpeech, TtsError } from '../src/ai/tts.js';
import type { Config } from '../src/config/env.js';

/** A local stand-in for the Gemini TTS endpoint: speaks the same wire shape (inlineData base64 PCM). */
function fakeGemini(body: unknown, status = 200): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

const baseCfg = (baseUrl: string): Config['tts'] => ({ apiKey: 'test-key', baseUrl, model: 'gemini-test-tts', voice: 'Kore', maxChars: 600, timeoutMs: 2000 });

describe('Text-to-speech (Gemini, direct)', () => {
  let fake: { url: string; close: () => Promise<void> } | null = null;
  after(async () => { await fake?.close(); });

  it('wraps the provider PCM in a playable WAV file', async () => {
    const pcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]); // 4 fake 16-bit samples
    fake = await fakeGemini({ candidates: [{ content: { parts: [{ inlineData: { data: pcm.toString('base64'), mimeType: 'audio/L16;rate=24000' } }] } }] });
    const r = await synthesizeSpeech(baseCfg(fake.url), 'Hello there');
    assert.equal(r.wav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(r.wav.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(r.wav.readUInt32LE(24), 24000); // sample rate field
    assert.equal(r.wav.subarray(44).toString('hex'), pcm.toString('hex')); // PCM payload preserved exactly
  });

  it('refuses text over the configured limit without calling the provider', async () => {
    await assert.rejects(() => synthesizeSpeech(baseCfg('http://127.0.0.1:9'), 'x'.repeat(700)), (e: unknown) => e instanceof TtsError && e.code === 'tts_text_too_long');
  });

  it('refuses to run without an API key', async () => {
    await assert.rejects(() => synthesizeSpeech({ ...baseCfg('http://127.0.0.1:9'), apiKey: undefined }, 'hi'), (e: unknown) => e instanceof TtsError && e.code === 'tts_not_configured');
  });

  it('turns a provider error into a TtsError instead of throwing raw', async () => {
    const bad = await fakeGemini({ error: { message: 'quota exceeded' } }, 429);
    await assert.rejects(() => synthesizeSpeech(baseCfg(bad.url), 'hi'), (e: unknown) => e instanceof TtsError && e.code === 'tts_unavailable');
    await bad.close();
  });

  it('turns an empty/unreadable response into a TtsError', async () => {
    const empty = await fakeGemini({ candidates: [{ content: { parts: [] } }] });
    await assert.rejects(() => synthesizeSpeech(baseCfg(empty.url), 'hi'), (e: unknown) => e instanceof TtsError && e.code === 'tts_bad_response');
    await empty.close();
  });
});
