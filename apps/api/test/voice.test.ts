import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestEnv, signupTenant, type TestEnv, type Tenant } from './helpers.js';

let env: TestEnv; let t: Tenant; let chId: string; let key: string; let secret: string; let instance: string;
const reply = (text: string) => JSON.stringify({ reply: text, actions: [] });
const hook = (payload: unknown) => env.app.inject({ method: 'POST', url: `/api/v1/webhooks/channel/${key}`, payload: payload as object, headers: { 'x-microagent-secret': secret } });
const voice = (id: string) => ({ event: 'messages.upsert', instance, data: { key: { remoteJid: '201000000009@s.whatsapp.net', fromMe: false, id }, pushName: 'Sara', message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 5, ptt: true } }, messageTimestamp: Math.floor(Date.now() / 1000) } });

describe('Voice notes are transcribed', () => {
  before(async () => {
    env = await createTestEnv();
    t = await signupTenant(env, 'Voice Co');
    const emp = (await t.client.post('/ai-employees', { name: 'Nour', tasks: ['customer_support'] })).body.id;
    await env.owner.query(`UPDATE ai_employees SET status = 'active' WHERE id = $1`, [emp]);
    env.fake.responder = (body: any) => (JSON.stringify(body.messages.at(-1)?.content ?? '').includes('input_audio') ? 'عايزة أحجز بكرة الساعة 5' : reply('تمام'));
    const ch = (await t.client.post('/channels', { type: 'whatsapp', name: 'WA', employeeId: emp })).body;
    chId = ch.id;
    await t.client.post(`/channels/${chId}/connect`, {});
    key = (await env.owner.query('SELECT public_key FROM channels WHERE id = $1', [chId])).rows[0].public_key;
    instance = (await env.owner.query('SELECT external_account_id FROM channels WHERE id = $1', [chId])).rows[0].external_account_id;
    secret = env.evo.calls.filter((c) => c.path === '/instance/create').pop()!.body.webhook.headers['x-microagent-secret'];
    env.evo.setState(instance, 'open');
    assert.equal((await t.client.get(`/channels/${chId}/status`)).body.status, 'connected');
  });
  after(async () => { await env.close(); });

  it('stores the transcript in meta.voice, meters it, and shows it to the AI', async () => {
    assert.equal((await hook(voice('VN-1'))).statusCode, 200);
    await env.app.channels.idle();
    const m = (await env.owner.query(`SELECT meta FROM messages WHERE channel_id = $1 AND direction = 'in'`, [chId])).rows[0];
    assert.equal(m.meta.voice.status, 'done');
    assert.equal(m.meta.voice.text, 'عايزة أحجز بكرة الساعة 5');
    assert.equal((await env.owner.query(`SELECT count(*)::int AS n FROM ai_usage WHERE purpose = 'transcription'`)).rows[0].n, 1);
    const seen = JSON.stringify(env.fake.chatCalls.map((c: any) => (c.body ?? c).messages));
    assert.ok(seen.includes('[voice note, transcribed] عايزة أحجز بكرة الساعة 5'));
  });
});
