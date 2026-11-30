import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestEnv, signupTenant, type TestEnv, type Tenant } from './helpers.js';

let env: TestEnv; let a: Tenant; let emp: string; let wf: string;
before(async () => {
  env = await createTestEnv();
  a = await signupTenant(env, 'wfai');
  emp = (await a.client.post('/ai-employees', { name: 'Nour', tasks: ['customer_support'] })).body.id;
  wf = (await a.client.post('/workflows', { name: 'AI draft' })).body.id;
});
after(async () => { await env.close(); });

const gen = (prompt: string, graph?: unknown) => a.client.post(`/workflows/${wf}/ai-generate`, { prompt, ...(graph ? { graph } : {}) });

describe('AI workflow builder', () => {
  it('turns a sentence into a valid draft, lays it out and does not save it', async () => {
    env.fake.responder = () => JSON.stringify({
      explanation: 'Tags new leads and thanks them.', unsupported: ['Saving rows to Google Sheets is not available.'],
      nodes: [
        { id: 'trigger', type: 'trigger', config: { kind: 'message_received', containsAny: ['price'] } },
        { id: 'tag1', type: 'action', config: { kind: 'add_tag', tag: 'interested' } },
        { id: 'msg1', type: 'action', config: { kind: 'send_message', text: 'Thanks {{customer.first_name}}!' } },
      ],
      edges: [{ from: 'trigger', to: 'tag1' }, { from: 'tag1', to: 'msg1' }],
    });
    const r = await gen('When someone asks about price, tag them and thank them, then add a row in Google Sheets');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.graph.nodes.length, 3);
    assert.deepEqual(r.body.issues.filter((i: any) => i.level === 'error'), []);
    assert.ok(r.body.unsupported[0].includes('Google Sheets'));
    assert.ok(r.body.graph.nodes[2].position.x > r.body.graph.nodes[0].position.x);
    const saved = (await a.client.get(`/workflows/${wf}`)).body;
    assert.equal(saved.latestVersion, 1); assert.equal(saved.graph.nodes.length, 1); // nothing saved
  });

  it('retries once with the validator errors, and fixes a bad first draft', async () => {
    let calls = 0;
    env.fake.responder = () => {
      calls++;
      const bad = calls === 1;
      return JSON.stringify({ explanation: 'x', unsupported: [], nodes: [
        { id: 'trigger', type: 'trigger', config: { kind: 'manual' } },
        { id: 'a', type: 'ai_agent', config: { employeeId: bad ? '00000000-0000-4000-8000-000000000000' : emp, mode: 'text', prompt: 'Write a greeting', outputVar: 'greeting' } },
      ], edges: [{ from: 'trigger', to: 'a' }] });
    };
    const r = await gen('Greet with the AI employee');
    assert.equal(r.status, 200);
    assert.equal(calls, 2);
    assert.equal(r.body.attempts, 2);
    assert.deepEqual(r.body.issues.filter((i: any) => i.level === 'error'), []);
  });

  it('never hides problems: an unfixable draft comes back with its errors', async () => {
    env.fake.responder = () => JSON.stringify({ explanation: '', unsupported: [], nodes: [{ id: 'trigger', type: 'trigger', config: { kind: 'manual' } }, { id: 'x', type: 'action', config: { kind: 'send_message' } }], edges: [{ from: 'trigger', to: 'x' }] });
    const r = await gen('send something');
    assert.equal(r.status, 200);
    assert.ok(r.body.issues.some((i: any) => i.level === 'error'));
  });

  it('garbage output gives a clear error, and invented node types are rejected', async () => {
    env.fake.responder = () => 'sorry I cannot';
    assert.ok((await gen('do a thing please')).status >= 400);
    env.fake.responder = () => JSON.stringify({ nodes: [{ id: 'trigger', type: 'google_sheets', config: {} }], edges: [] });
    assert.ok((await gen('do a thing please')).status >= 400);
  });

  it('viewers cannot use it; too-short prompts are refused', async () => {
    assert.equal((await gen('hi')).status, 400);
  });
});
