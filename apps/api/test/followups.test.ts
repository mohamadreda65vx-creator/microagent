import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestEnv, signupTenant, type TestEnv, type Tenant } from './helpers.js';

/** Follow-ups: sent later, repeated only while the customer stays silent, stopped when they answer. */
let env: TestEnv;
let t: Tenant;
let chId: string;
let key: string;
let secret: string;
let instance: string;
let n = 0;

const reply = (text: string) => JSON.stringify({ reply: text, actions: [] });
const settle = () => env.app.channels.idle();
const hook = (payload: unknown) => env.app.inject({ method: 'POST', url: `/api/v1/webhooks/channel/${key}`, payload: payload as object, headers: { 'x-microagent-secret': secret } });
const inbound = async (jid: string, text: string) => {
  await hook({ event: 'messages.upsert', instance, data: { key: { remoteJid: jid, fromMe: false, id: `FU-IN-${++n}` }, pushName: 'Mona', message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) } });
  await settle();
};
const conv = async (jid: string) => (await env.owner.query(`SELECT cv.id FROM conversations cv JOIN contacts c ON c.id = cv.contact_id WHERE c.external_id = $1`, [jid])).rows[0].id as string;
/** Pretend `minutes` have passed since everything in the conversation happened. */
const age = (id: string, minutes: number) => env.owner.query(`UPDATE messages SET created_at = created_at - make_interval(mins => $2) WHERE conversation_id = $1`, [id, minutes]);
const due = (fid: string) => env.owner.query(`UPDATE followups SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [fid]);
const tick = async () => { await env.app.channels.tick({ health: false }); await settle(); };
const fu = async (id: string) => (await env.owner.query('SELECT status, stop_reason, sends_done FROM followups WHERE id = $1', [id])).rows[0];
const sentFollowups = async (cid: string) => (await env.owner.query(`SELECT body, sender_type, meta FROM messages WHERE conversation_id = $1 AND meta ? 'followup' ORDER BY created_at, id`, [cid])).rows;

describe('Follow-ups', () => {
  before(async () => {
    env = await createTestEnv();
    env.app.config.appUrl = 'https://app.example.test';
    t = await signupTenant(env, 'Cafe Nile');
    const emp = (await t.client.post('/ai-employees', { name: 'Nour', tasks: ['sales_assistant', 'customer_support', 'follow_up'] })).body.id;
    await env.owner.query(`UPDATE ai_employees SET status = 'active' WHERE id = $1`, [emp]);
    env.fake.responder = () => reply('Our menu is on the page.');
    chId = (await t.client.post('/channels', { type: 'whatsapp', name: 'WA', employeeId: emp })).body.id;
    await t.client.post(`/channels/${chId}/connect`, {});
    key = (await env.owner.query('SELECT public_key FROM channels WHERE id = $1', [chId])).rows[0].public_key;
    instance = (await env.owner.query('SELECT external_account_id FROM channels WHERE id = $1', [chId])).rows[0].external_account_id;
    secret = env.evo.calls.filter((c) => c.path === '/instance/create').pop()!.body.webhook.headers['x-microagent-secret'];
    env.evo.setState(instance, 'open');
    assert.equal((await t.client.get(`/channels/${chId}/status`)).body.status, 'connected');
  });
  after(async () => { await env.close(); });

  it('after-silence, once: waits for the quiet time, sends, then is finished and never sends again', async () => {
    const jid = '201001110001@s.whatsapp.net';
    await inbound(jid, 'how much is the large latte?');
    const cid = await conv(jid);
    const r = await t.client.post('/followups', { conversationId: cid, mode: 'after_silence', delayMinutes: 120, message: 'Hi Mona, still thinking about the latte?' });
    assert.equal(r.status, 201);
    const id = r.body.id as string;
    await tick();
    assert.equal((await sentFollowups(cid)).length, 0, 'not due yet: the customer wrote a moment ago');
    await age(cid, 130);
    await due(id);
    await tick();
    const sent = await sentFollowups(cid);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body, 'Hi Mona, still thinking about the latte?');
    assert.equal(sent[0].sender_type, 'human');
    assert.deepEqual({ ...(await fu(id)) }, { status: 'completed', stop_reason: 'all_sent', sends_done: 1 });
    await due(id);
    await tick();
    assert.equal((await sentFollowups(cid)).length, 1, 'no second message');
  });

  it('after-silence: if the customer is waiting for US, or wrote meanwhile, nothing is sent', async () => {
    const jid = '201001110002@s.whatsapp.net';
    await inbound(jid, 'hello');
    const cid = await conv(jid);
    const id = (await t.client.post('/followups', { conversationId: cid, mode: 'after_silence', delayMinutes: 60, message: 'ping' })).body.id as string;
    await age(cid, 90);
    // the customer writes again (the AI answers this one too): their clock restarts
    await inbound(jid, 'one more question');
    await due(id);
    await tick();
    assert.equal((await sentFollowups(cid)).length, 0);
    assert.equal((await fu(id)).status, 'scheduled');
    // the last message is theirs and still unanswered: we owe THEM an answer, so no follow-up
    await env.owner.query(`DELETE FROM messages WHERE conversation_id = $1 AND direction = 'out'`, [cid]);
    await age(cid, 90);
    await due(id);
    await tick();
    assert.equal((await sentFollowups(cid)).length, 0);
    assert.equal((await fu(id)).status, 'scheduled');
  });

  it('several follow-ups: repeats while the customer is silent, stops for good when they answer', async () => {
    const jid = '201001110003@s.whatsapp.net';
    await inbound(jid, 'maybe later');
    const cid = await conv(jid);
    const id = (await t.client.post('/followups', { conversationId: cid, mode: 'after_silence', delayMinutes: 30, maxSends: 3, intervalHours: 2, message: 'Just checking in' })).body.id as string;
    await age(cid, 40);
    await due(id);
    await tick();
    assert.equal((await sentFollowups(cid)).length, 1);
    assert.equal((await fu(id)).status, 'scheduled', 'two more to go');
    await due(id);
    await tick();
    assert.equal((await sentFollowups(cid)).length, 2);
    await inbound(jid, 'ok I am interested now');
    assert.deepEqual({ ...(await fu(id)) }, { status: 'stopped', stop_reason: 'customer_replied', sends_done: 2 });
    await due(id);
    await tick();
    assert.equal((await sentFollowups(cid)).length, 2, 'the third one is never sent');
  });

  it('several follow-ups to a customer who never answers: stops at the limit', async () => {
    const jid = '201001110004@s.whatsapp.net';
    await inbound(jid, 'hi');
    const cid = await conv(jid);
    const id = (await t.client.post('/followups', { conversationId: cid, mode: 'at_time', runAt: new Date(Date.now() + 3600_000).toISOString(), maxSends: 2, intervalHours: 1, message: 'Reminder' })).body.id as string;
    for (let i = 0; i < 4; i++) { await due(id); await tick(); }
    assert.equal((await sentFollowups(cid)).length, 2);
    assert.equal((await fu(id)).status, 'completed');
  });

  it('the AI employee writes the text when none is given, and sees the conversation + the goal', async () => {
    const jid = '201001110005@s.whatsapp.net';
    await inbound(jid, 'do you deliver to Maadi?');
    const cid = await conv(jid);
    const id = (await t.client.post('/followups', { conversationId: cid, mode: 'at_time', runAt: new Date(Date.now() + 60_000).toISOString(), note: 'Ask if they want to order today' })).body.id as string;
    env.fake.responder = () => reply('Hi Mona! Would you like to place the order today?');
    await due(id);
    await tick();
    const s = await sentFollowups(cid);
    assert.equal(s.length, 1);
    assert.equal(s[0].sender_type, 'ai');
    assert.equal(s[0].body, 'Hi Mona! Would you like to place the order today?');
    const call = (env.fake.chatCalls.at(-1) as any).body ?? env.fake.chatCalls.at(-1)!;
    const text = call.messages.map((m: any) => `${m.role}: ${m.content}`).join('\n');
    assert.ok(text.includes('do you deliver to Maadi?') && text.includes('Ask if they want to order today'));
    env.fake.responder = () => reply('Our menu is on the page.');
  });

  it('an opted-out customer is never followed up; a cancelled follow-up is not sent; the past is refused', async () => {
    const jid = '201001110006@s.whatsapp.net';
    await inbound(jid, 'hello');
    const cid = await conv(jid);
    const a = (await t.client.post('/followups', { conversationId: cid, mode: 'at_time', runAt: new Date(Date.now() + 60_000).toISOString(), message: 'x' })).body.id as string;
    await env.owner.query(`UPDATE contacts SET consent_status = 'opted_out' WHERE external_id = $1`, [jid]);
    await due(a);
    await tick();
    assert.deepEqual({ ...(await fu(a)) }, { status: 'stopped', stop_reason: 'opted_out', sends_done: 0 });
    await env.owner.query(`UPDATE contacts SET consent_status = 'unknown' WHERE external_id = $1`, [jid]);
    const b = (await t.client.post('/followups', { conversationId: cid, mode: 'at_time', runAt: new Date(Date.now() + 60_000).toISOString(), message: 'y' })).body.id as string;
    assert.equal((await t.client.post(`/followups/${b}/cancel`, {})).status, 200);
    await due(b);
    await tick();
    assert.equal((await sentFollowups(cid)).length, 0);
    assert.equal((await t.client.post(`/followups/${b}/cancel`, {})).status, 404);
    assert.equal((await t.client.post('/followups', { conversationId: cid, mode: 'at_time', runAt: new Date(Date.now() - 3600_000).toISOString(), message: 'z' })).status, 400);
    assert.equal((await t.client.post('/followups', { conversationId: cid, mode: 'after_silence', message: 'z' })).status, 400);
  });

  it('the AI employee’s own schedule_followup decision creates a real follow-up (one at a time)', async () => {
    const jid = '201001110007@s.whatsapp.net';
    env.fake.responder = () => JSON.stringify({ reply: 'Take your time, I will check in tomorrow.', actions: [{ type: 'schedule_followup', params: { delay_hours: 24, note: 'Ask about the offer' } }] });
    await inbound(jid, 'let me think');
    const cid = await conv(jid);
    let rows = (await env.owner.query(`SELECT source, mode, delay_minutes, note, status FROM followups WHERE conversation_id = $1`, [cid])).rows;
    assert.deepEqual(rows, [{ source: 'ai', mode: 'after_silence', delay_minutes: 1440, note: 'Ask about the offer', status: 'scheduled' }]);
    await inbound(jid, 'still thinking');
    rows = (await env.owner.query(`SELECT status FROM followups WHERE conversation_id = $1 ORDER BY created_at`, [cid])).rows;
    assert.deepEqual(rows.map((r) => r.status), ['cancelled', 'scheduled'], 'the newer one replaces the older');
    env.fake.responder = () => reply('Our menu is on the page.');
  });

  it('another company cannot see or cancel these', async () => {
    const other = await signupTenant(env, 'Other Co');
    assert.equal((await other.client.get('/followups')).body.items.length, 0);
    const any = (await env.owner.query(`SELECT id FROM followups LIMIT 1`)).rows[0].id;
    assert.equal((await other.client.post(`/followups/${any}/cancel`, {})).status, 404);
  });
});
