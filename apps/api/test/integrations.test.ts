import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { readModelAnswer } from '../src/ai/context.js';
import { validateGraph, type Graph } from '../src/workflows/graph.js';
import { createTestEnv, signupTenant, type TestEnv, type Tenant } from './helpers.js';

let env: TestEnv; let a: Tenant; let emp: string;
let tg: { id: string; key: string; secret: string };
const TOKEN = '888888:XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
let n = 40000;
const hook = (payload: unknown) => env.app.inject({ method: 'POST', url: `/api/v1/webhooks/channel/${tg.key}`, payload: payload as object, headers: { 'x-telegram-bot-api-secret-token': tg.secret } });
const update = (chat: number, text: string) => ({ update_id: ++n, message: { message_id: n, date: Math.floor(Date.now() / 1000), from: { id: chat, is_bot: false, first_name: 'Layla' }, chat: { id: chat, type: 'private' }, text } });
const settle = async () => { for (let i = 0; i < 3; i++) { await env.app.channels.idle(); await env.app.workflows.idle(); } };
const sentTo = (chat: number | string) => env.tg.callsTo('sendMessage').filter((c) => String(c.body.chat_id) === String(chat)).map((c) => String(c.body.text));

type NodeSpec = [string, string, Record<string, unknown>];
const G = (nodes: NodeSpec[], edges: Array<[string, string, string?]>): Graph => ({
  nodes: nodes.map(([id, type, data], i) => ({ id, type, position: { x: i * 200, y: 100 }, data })) as Graph['nodes'],
  edges: edges.map(([s, t, h], i) => ({ id: `e${i}`, source: s, target: t, ...(h ? { sourceHandle: h } : {}) })),
});
async function make(name: string, graph: Graph, activate = false) {
  const w = (await a.client.post('/workflows', { name })).body;
  const s = await a.client.put(`/workflows/${w.id}/graph`, { graph, baseVersion: 1 });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  if (activate) assert.equal((await a.client.post(`/workflows/${w.id}/activate`, {})).status, 200);
  return w.id as string;
}

describe('readModelAnswer (never show raw JSON to a customer)', () => {
  it('reads normal JSON, fenced JSON and plain text', () => {
    assert.equal(readModelAnswer('{"reply":"hi","actions":[]}').reply, 'hi');
    assert.equal(readModelAnswer('```json\n{"reply":"hi"}\n```').reply, 'hi');
    assert.deepEqual([readModelAnswer('Just text').reply, readModelAnswer('Just text').broken], ['Just text', false]);
  });
  it('repairs a cut-off answer (the bug seen in production)', () => {
    const cut = '{"reply": "أهلاً بك يا محمد، فريقنا هيتصل معاك دلوقتي.",';
    assert.equal(readModelAnswer(cut).reply, 'أهلاً بك يا محمد، فريقنا هيتصل معاك دلوقتي.');
    assert.equal(readModelAnswer('{"reply": "Half a sent').reply, 'Half a sent');
    assert.equal(readModelAnswer('{"reply": "Line\\nbreak and \\"quote\\"').reply, 'Line\nbreak and "quote"');
  });
  it('unreadable JSON is flagged, never returned as text', () => {
    const r = readModelAnswer('{"actions": [{"type": "x"');
    assert.equal(r.broken, true); assert.equal(r.reply, '');
  });
});

describe('Integrations: reply delay, HTTP request, send to a number', () => {
  let srv: http.Server; let port = 0; const hits: Array<{ method: string; url: string; body: string; headers: http.IncomingHttpHeaders }> = [];
  before(async () => {
    env = await createTestEnv();
    env.app.config.appUrl = 'https://app.example.test';
    a = await signupTenant(env, 'Integrations Cafe');
    emp = (await a.client.post('/ai-employees', { name: 'Nour', tasks: ['customer_support'] })).body.id;
    await env.owner.query(`UPDATE ai_employees SET status = 'active' WHERE id = $1`, [emp]);
    env.tg.addBot(TOKEN, 888888, 'bot_888');
    const ch = (await a.client.post('/channels', { type: 'telegram', name: 'Bot', employeeId: emp })).body;
    const cn = await a.client.post(`/channels/${ch.id}/connect`, { botToken: TOKEN }); assert.equal(cn.status, 200, JSON.stringify(cn.body));
    tg = { id: ch.id, key: (await env.owner.query('SELECT public_key FROM channels WHERE id = $1', [ch.id])).rows[0].public_key, secret: env.tg.webhooks.get(TOKEN)!.secret };
    srv = http.createServer((req, res) => {
      let body = ''; req.on('data', (d) => (body += d));
      req.on('end', () => {
        hits.push({ method: req.method!, url: req.url!, body, headers: req.headers });
        if (req.url === '/fail') { res.statusCode = 500; res.end('boom'); return; }
        res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, plan: 'gold', echo: body }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as { port: number }).port;
  });
  after(async () => { srv?.close(); await env.close(); });

  it('a cut-off model answer reaches the customer as clean text', async () => {
    env.fake.responder = () => '{"reply": "أهلاً بك، فريقنا هيتصل معاك دلوقتي.",';
    await hook(update(101, 'hello')); await settle();
    const out = sentTo(101);
    assert.equal(out.length, 1);
    assert.equal(out[0], 'أهلاً بك، فريقنا هيتصل معاك دلوقتي.');
    env.fake.responder = () => '{"actions": [{"type": "x"';
    await hook(update(102, 'hello')); await settle();
    const bad = sentTo(102);
    assert.equal(bad.length, 1);
    assert.ok(!/[{}"]/.test(bad[0]!), `no JSON in: ${bad[0]}`);
  });

  it('reply delay: the answer waits, and a burst of messages gets ONE answer', async () => {
    assert.equal((await a.client.patch(`/channels/${tg.id}`, { replyDelaySeconds: 2000 })).status, 400);
    const p = await a.client.patch(`/channels/${tg.id}`, { replyDelaySeconds: 1 });
    assert.equal(p.status, 200, JSON.stringify(p.body)); assert.equal(p.body.replyDelaySeconds, 1);
    env.fake.responder = () => JSON.stringify({ reply: 'Got it', actions: [] });
    const t0 = Date.now();
    await hook(update(103, 'one')); await hook(update(103, 'two'));
    assert.equal(sentTo(103).length, 0, 'nothing is sent immediately');
    await settle();
    assert.ok(Date.now() - t0 >= 900, 'waited about a second');
    assert.equal(sentTo(103).length, 1, 'two quick messages, one answer');
    await a.client.patch(`/channels/${tg.id}`, { replyDelaySeconds: 0 });
  });

  it('HTTP request: validation, test run (GET runs, POST is only described) and a live POST with placeholders', async () => {
    env.app.workflows.httpAllowPrivate = true;
    const bad = validateGraph(G([['t', 'trigger', { kind: 'manual' }], ['h', 'http_request', { method: 'GET', url: 'ftp://x', outputVar: 'r' }]], [['t', 'h']]), { employees: new Map(), workflows: new Map() });
    assert.ok(bad.some((i) => i.code === 'bad_url'));

    const get = await make('Get plan', G([['t', 'trigger', { kind: 'manual' }], ['h', 'http_request', { method: 'GET', url: `http://127.0.0.1:${port}/plan`, outputVar: 'r' }], ['x', 'notification', { roles: ['owner'], title: 'Plan {{vars.r.body.plan}}' }]], [['t', 'h'], ['h', 'x']]));
    const r1 = await a.client.post(`/workflows/${get}/test`, { payload: {} });
    assert.equal(r1.body.run.status, 'completed', JSON.stringify(r1.body));
    assert.equal(r1.body.run.vars.r.body.plan, 'gold');
    assert.ok(hits.some((h) => h.method === 'GET' && h.url === '/plan'));

    const hitsBefore = hits.length;
    const post = await make('Post lead', G([
      ['t', 'trigger', { kind: 'message_received' }],
      ['h', 'http_request', { method: 'POST', url: `http://127.0.0.1:${port}/lead`, headers: [{ name: 'X-Api-Key', value: 'k-123' }], body: '{"name":"{{customer.name}}","msg":"{{trigger.message.text}}"}', outputVar: 'r' }],
    ], [['t', 'h']]), true);
    const dry = await a.client.post(`/workflows/${post}/test`, { payload: { message: { text: 'hi' }, customer: { name: 'Sara' } } });
    assert.equal(dry.body.run.status, 'completed');
    assert.equal(hits.length, hitsBefore, 'a test run never sends a POST');
    await hook(update(104, 'I want a cake')); await settle();
    const lead = hits.find((h) => h.url === '/lead');
    assert.ok(lead, 'the live run called the server');
    assert.equal(lead.method, 'POST'); assert.equal(lead.headers['x-api-key'], 'k-123');
    assert.deepEqual(JSON.parse(lead.body), { name: 'Layla', msg: 'I want a cake' });
    await env.owner.query(`UPDATE workflows SET status = 'paused' WHERE id = $1`, [post]);
  });

  it('HTTP failures: follow the error output, or fail the run visibly; private addresses are blocked', async () => {
    env.app.workflows.httpAllowPrivate = true;
    const withErr = await make('Fail with error path', G([['t', 'trigger', { kind: 'manual' }], ['h', 'http_request', { method: 'GET', url: `http://127.0.0.1:${port}/fail`, outputVar: 'r' }], ['x', 'notification', { roles: ['owner'], title: 'Call failed' }]], [['t', 'h'], ['h', 'x', 'error']]));
    const r1 = await a.client.post(`/workflows/${withErr}/test`, { payload: {} });
    assert.equal(r1.body.run.status, 'completed');
    assert.equal(r1.body.steps.find((s: any) => s.nodeId === 'h').output.error, 'The server answered with status 500.');
    const noErr = await make('Fail no path', G([['t', 'trigger', { kind: 'manual' }], ['h', 'http_request', { method: 'GET', url: `http://127.0.0.1:${port}/fail`, outputVar: 'r' }]], [['t', 'h']]));
    assert.equal((await a.client.post(`/workflows/${noErr}/test`, { payload: {} })).body.run.status, 'failed');
    env.app.workflows.httpAllowPrivate = false;
    const blocked = (await a.client.post(`/workflows/${noErr}/test`, { payload: {} })).body;
    assert.equal(blocked.run.status, 'failed');
    assert.match(JSON.stringify(blocked.steps), /not allowed/);
    const meta = await make('Metadata', G([['t', 'trigger', { kind: 'manual' }], ['h', 'http_request', { method: 'GET', url: 'http://169.254.169.254/latest/meta-data', outputVar: 'r' }]], [['t', 'h']]));
    assert.equal((await a.client.post(`/workflows/${meta}/test`, { payload: {} })).body.run.status, 'failed');
    env.app.workflows.httpAllowPrivate = true;
  });

  it('Send to a number: a new customer triggers a message to the owner with the customer data', async () => {
    const wf = await make('Alert owner', G([
      ['t', 'trigger', { kind: 'new_contact' }],
      ['m', 'channel_message', { channelId: tg.id, to: '555000', text: 'New customer {{customer.name}} wrote: {{trigger.message.text}}' }],
    ], [['t', 'm']]), true);
    env.fake.responder = () => JSON.stringify({ reply: 'Welcome', actions: [] });
    await hook(update(105, 'Do you deliver?')); await settle();
    assert.deepEqual(sentTo(555000), ['New customer Layla wrote: Do you deliver?']);
    await hook(update(105, 'Second message')); await settle();
    assert.equal(sentTo(555000).length, 1, 'only the FIRST message of a customer fires new_contact');
    await env.owner.query(`UPDATE workflows SET status = 'paused' WHERE id = $1`, [wf]);
    // only WhatsApp / Telegram channels can be used, and recipients are fixed text, not templates
    const badTo = validateGraph(G([['t', 'trigger', { kind: 'manual' }], ['m', 'channel_message', { channelId: tg.id, to: '{{customer.phone}}', text: 'x' }]], [['t', 'm']]), { employees: new Map(), workflows: new Map() });
    assert.ok(badTo.some((i) => i.code === 'bad_config'));
  });

  it('the AI assistant knows the new nodes and the real channels', async () => {
    const w = (await a.client.post('/workflows', { name: 'AI integ' })).body.id;
    let seen = '';
    env.fake.responder = (body: any) => { seen = JSON.stringify(body.messages); return JSON.stringify({ explanation: 'Alerts you.', unsupported: [], nodes: [
      { id: 'trigger', type: 'trigger', config: { kind: 'new_contact' } },
      { id: 'm', type: 'channel_message', config: { channelId: tg.id, to: '201001234567', text: 'New: {{customer.name}}' } },
    ], edges: [{ from: 'trigger', to: 'm' }] }); };
    const r = await a.client.post(`/workflows/${w}/ai-generate`, { prompt: 'Message me on Telegram when a new customer writes' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(seen.includes(tg.id) && seen.includes('http_request'));
    assert.deepEqual(r.body.issues.filter((i: any) => i.level === 'error'), []);
  });
});
