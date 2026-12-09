import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestEnv, signupTenant, type TestEnv, type Tenant } from './helpers.js';

/** The AI employee must see the WHOLE conversation: messages the owner sent himself, and what was said before it was connected. */
let env: TestEnv;
let t: Tenant;
let chId: string;
let key: string;
let secret: string;
let instance: string;

const reply = (text: string) => JSON.stringify({ reply: text, actions: [] });
const settle = () => env.app.channels.idle();
const hook = (payload: unknown) => env.app.inject({ method: 'POST', url: `/api/v1/webhooks/channel/${key}`, payload: payload as object, headers: { 'x-microagent-secret': secret } });
const now = () => Math.floor(Date.now() / 1000);
const rec = (jid: string, id: string, fromMe: boolean, text: string, ago: number) => ({ key: { remoteJid: jid, fromMe, id }, pushName: fromMe ? 'Owner' : 'Mona', message: { conversation: text }, messageTimestamp: now() - ago });
const live = (jid: string, id: string, fromMe: boolean, text: string) => ({ event: 'messages.upsert', instance, data: rec(jid, id, fromMe, text, 0) });
const rows = async () => (await env.owner.query('SELECT direction, sender_type, external_id, body, ai_state, meta FROM messages WHERE channel_id = $1 ORDER BY created_at, id', [chId])).rows;
const sentToModel = (i = -1): string[] => {
  const call = (env.fake.chatCalls.at(i) as any).body ?? env.fake.chatCalls.at(i)!;
  return call.messages.filter((m: any) => m.role !== 'system').map((m: any) => `${m.role}: ${m.content}`);
};

describe('Conversation memory: owner messages and earlier history', () => {
  before(async () => {
    env = await createTestEnv();
    env.app.config.appUrl = 'https://app.example.test';
    t = await signupTenant(env, 'Cafe Nile');
    const emp = (await t.client.post('/ai-employees', { name: 'Nour', tasks: ['sales_assistant', 'customer_support', 'human_handoff'] })).body.id;
    await env.owner.query(`UPDATE ai_employees SET status = 'active' WHERE id = $1`, [emp]);
    env.fake.responder = () => reply('Sure, the delivery is free as the owner said.');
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

  it('a message the owner sends to someone who never wrote here is not imported (no personal chats in the inbox)', async () => {
    const r = await hook(live('201000000001@s.whatsapp.net', 'OWN-0', true, 'happy birthday!'));
    assert.equal(r.statusCode, 200);
    await settle();
    assert.equal((await rows()).length, 0);
    assert.equal((await env.owner.query('SELECT count(*)::int AS n FROM conversations WHERE channel_id = $1', [chId])).rows[0].n, 0);
  });

  it('first message from a customer: the chat that happened BEFORE (owner + customer) is read and shown to the AI', async () => {
    const jid = '201001234567@s.whatsapp.net';
    env.evo.history.set(jid, [
      rec(jid, 'OLD-1', true, 'Hi Mona, the delivery to Maadi is free this week', 7200),
      rec(jid, 'OLD-2', false, 'Thanks, I will think about it', 3600),
      rec(jid, 'NEW-1', false, 'ok I want to order', 0), // the message that triggers us: must NOT be duplicated
    ]);
    await hook(live(jid, 'NEW-1', false, 'ok I want to order, is the delivery really free?'));
    await settle();
    const r = await rows();
    assert.deepEqual(r.map((x) => `${x.direction}:${x.sender_type}:${x.external_id}`), ['out:human:OLD-1', 'in:customer:OLD-2', 'in:customer:NEW-1', 'out:ai:EVO-OUT-1']);
    assert.equal(r[1].ai_state, 'skipped', 'old customer messages are context only, never answered');
    const seen = sentToModel();
    assert.ok(seen.some((m) => m.startsWith('assistant: Hi Mona, the delivery to Maadi is free')), seen.join(' | '));
    assert.ok(seen.some((m) => m.startsWith('user: Thanks, I will think about it')));
    assert.equal(seen.at(-1), 'user: ok I want to order, is the delivery really free?');
  });

  it('a message the owner types on his phone during the chat is recorded as a human message; it does not take the chat over', async () => {
    const jid = '201001234567@s.whatsapp.net';
    const calls = env.fake.chatCalls.length;
    await hook(live(jid, 'OWN-1', true, 'By the way, I added a free coffee to your order'));
    await hook(live(jid, 'OWN-1', true, 'By the way, I added a free coffee to your order')); // replay
    await settle();
    const r = (await rows()).filter((x) => x.external_id === 'OWN-1');
    assert.equal(r.length, 1);
    assert.equal(r[0].sender_type, 'human');
    assert.equal(r[0].direction, 'out');
    assert.equal(env.fake.chatCalls.length, calls, 'recording the owner message does not call the model');
    assert.equal((await env.owner.query('SELECT handler FROM conversations WHERE channel_id = $1', [chId])).rows[0].handler, 'ai');
    // ...and the next customer message is answered knowing it
    await hook(live(jid, 'IN-2', false, 'what did you add?'));
    await settle();
    assert.ok(sentToModel().some((m) => m.includes('free coffee')));
  });

  it('the owner texted a NEW person from his phone first; that person answers later; the provider remembers nothing: the AI still knows what the owner said', async () => {
    const jid = '971509443809@s.whatsapp.net';
    await hook(live(jid, 'OUT-PITCH', true, 'Good evening, shall we build a smart website for your car rental bookings?'));
    await settle();
    assert.equal((await env.owner.query('SELECT count(*)::int AS n FROM owner_outbox WHERE channel_id = $1 AND contact_external_id = $2', [chId, jid])).rows[0].n, 1);
    env.evo.history.delete(jid);
    await hook(live(jid, 'IN-HI', false, 'Hi'));
    await settle();
    const seen = sentToModel();
    assert.ok(seen.some((m) => m.startsWith('assistant: Good evening, shall we build a smart website')), seen.join(' | '));
    assert.equal(seen.at(-1), 'user: Hi');
    assert.equal((await env.owner.query('SELECT count(*)::int AS n FROM owner_outbox WHERE channel_id = $1 AND contact_external_id = $2', [chId, jid])).rows[0].n, 0, 'imported once, then forgotten');
  });

  it('what THIS platform sent comes back as an echo and is not stored twice', async () => {
    const jid = '201001234567@s.whatsapp.net';
    const before = (await rows()).length;
    const ours = (await rows()).filter((x) => x.sender_type === 'ai').at(-1)!;
    await hook(live(jid, ours.external_id, true, ours.body));
    await settle();
    assert.equal((await rows()).length, before);
  });

  it('if the owner answers by hand while the AI is still waiting to reply, the AI does not answer the same question again', async () => {
    const jid = '201001234567@s.whatsapp.net';
    await env.owner.query(`UPDATE channels SET reply_delay_seconds = 30 WHERE id = $1`, [chId]);
    const calls = env.fake.chatCalls.length;
    await hook(live(jid, 'IN-3', false, 'are you open now?'));
    await hook({ event: 'messages.upsert', instance, data: { ...rec(jid, 'OWN-2', true, 'Yes we are open until 11pm', 0), messageTimestamp: now() + 1 } });
    const r = (await rows()).filter((x) => x.external_id === 'IN-3')[0]!;
    assert.equal(r.ai_state, 'skipped');
    assert.equal(env.fake.chatCalls.length, calls);
  });
});
