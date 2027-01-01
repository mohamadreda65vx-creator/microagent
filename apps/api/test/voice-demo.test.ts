import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestEnv, type TestEnv } from './helpers.js';

let env: TestEnv;

describe('Voice demo (public, no tenant)', () => {
  before(async () => { env = await createTestEnv(); });
  after(async () => { await env.close(); });

  it('serves the demo catalog', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/api/v1/voice-demo/catalog' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.products) && body.products.length > 0);
    assert.ok(body.products[0].id && body.products[0].sizes.length > 0);
  });

  it('runs a turn and returns only allow-listed, catalog-valid actions', async () => {
    env.fake.responder = () => JSON.stringify({ reply: 'تمام، هوريك السويت شيرت الأسود', actions: [{ type: 'show_product', params: { id: 'sw-black' } }, { type: 'delete_everything', params: {} }, { type: 'show_product', params: { id: 'does-not-exist' } }] });
    const res = await env.app.inject({ method: 'POST', url: '/api/v1/voice-demo/turn', payload: { history: [], message: 'عايز سويت شيرت أسود' } });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.reply, 'تمام، هوريك السويت شيرت الأسود');
    assert.deepEqual(body.actions, [{ type: 'show_product', params: { id: 'sw-black' } }]);
  });

  it('gives a safe fallback when the model answer is unreadable', async () => {
    env.fake.responder = () => 'not json at all';
    const res = await env.app.inject({ method: 'POST', url: '/api/v1/voice-demo/turn', payload: { history: [], message: 'hi' } });
    assert.equal(res.statusCode, 200);
    assert.ok(res.json().reply.length > 0);
  });

  it('rejects an empty message', async () => {
    const res = await env.app.inject({ method: 'POST', url: '/api/v1/voice-demo/turn', payload: { history: [], message: '' } });
    assert.equal(res.statusCode, 400);
  });

  it('answers with open CORS so the widget works when embedded on another site', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/api/v1/voice-demo/catalog', headers: { origin: 'https://a-customers-shop.example' } });
    assert.equal(res.headers['access-control-allow-origin'], '*');
  });

  it('/speak fails safely (503) when no TTS key is configured, instead of crashing', async () => {
    const res = await env.app.inject({ method: 'POST', url: '/api/v1/voice-demo/speak', payload: { text: 'أهلاً بيك' } });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'tts_not_configured');
  });

  it('serves the embeddable voice widget script', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/api/v1/voice-widget.js' });
    assert.equal(res.statusCode, 200);
    assert.ok(res.headers['content-type']!.includes('javascript'));
    assert.ok(res.body.includes('voice-demo'));
  });
});
