import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestEnv, inviteMember, signupTenant, type Client, type TestEnv, type Tenant } from './helpers.js';

let env: TestEnv;
let a: Tenant;
let b: Tenant;
let aViewer: Client;
let emp: string;
const OWN = { appId: '555555555', appSecret: 'OWNSECRET1234567890abcdef', pageToken: 'OWN-PAGE-TOKEN-abcdefghijklmnopqrstuvwxyz' };

describe('Business knowledge from a connected Facebook Page / Instagram + AI-written employee profile', () => {
  let msn: string; let ign: string; let src: string;
  before(async () => {
    env = await createTestEnv();
    env.app.config.appUrl = 'https://app.example.test';
    a = await signupTenant(env, 'Cafe Nile');
    b = await signupTenant(env, 'Gadget Shop');
    aViewer = await inviteMember(env, a, 'viewer');
    emp = (await a.client.post('/ai-employees', { name: 'Nour', jobTitle: 'Support', tasks: ['customer_support'] })).body.id;
    msn = (await a.client.post('/channels', { type: 'messenger', name: 'Nile page' })).body.id;
    assert.equal((await a.client.post(`/channels/${msn}/connect`, OWN)).status, 200);
    ign = (await a.client.post('/channels', { type: 'instagram', name: 'Nile IG' })).body.id;
    assert.equal((await a.client.post(`/channels/${ign}/connect`, OWN)).status, 200);
    src = (await a.client.post('/knowledge/sources', { type: 'social', name: 'Facebook', postLimit: 30, config: { platform: 'facebook' } })).body.id;
  });
  after(async () => { await env.close(); });

  it('imports the latest posts through the channel token (text posts only) and keeps their dates', async () => {
    const r = await a.client.post(`/knowledge/sources/${src}/import`, { channelId: msn });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.stored, 2); assert.equal(r.body.withDates, 2);
    const rows = (await env.owner.query(`SELECT content, published_at, ref FROM source_contents WHERE source_id = $1 ORDER BY published_at DESC`, [src])).rows;
    assert.equal(rows.length, 2); assert.match(rows[0].content, /مقهى النيل/); assert.equal(rows[0].ref, 'https://facebook.com/nile/posts/1');
    assert.equal((await a.client.post(`/knowledge/sources/${src}/import`, { channelId: msn })).body.stored, 2, 'importing again updates, it does not duplicate');
    assert.equal((await env.owner.query(`SELECT count(*)::int AS n FROM source_contents WHERE source_id = $1`, [src])).rows[0].n, 2);
    const ig = await a.client.post(`/knowledge/sources/${src}/import`, { channelId: ign });
    assert.equal(ig.body.stored, 2);
  });

  it('respects the post limit, other companies\' channels and missing permissions', async () => {
    await a.client.patch(`/knowledge/sources/${src}`, { postLimit: 1 });
    assert.equal((await a.client.post(`/knowledge/sources/${src}/import`, { channelId: msn })).body.stored, 1);
    assert.equal((await b.client.post(`/knowledge/sources/${src}/import`, { channelId: msn })).status, 404, 'B cannot read A\'s source');
    const bSrc = (await b.client.post('/knowledge/sources', { type: 'social', name: 'Mine', config: {} })).body.id;
    assert.ok([400, 404].includes((await b.client.post(`/knowledge/sources/${bSrc}/import`, { channelId: msn })).status), 'B cannot use A\'s channel token');
    assert.equal((await aViewer.post(`/knowledge/sources/${src}/import`, { channelId: msn })).status, 403);
    const web = (await a.client.post('/knowledge/sources', { type: 'website', name: 'Site', config: { url: 'https://example.com' } })).body.id;
    assert.equal((await a.client.post(`/knowledge/sources/${web}/import`, { channelId: msn })).status, 400);
    const p2 = (await a.client.post('/channels', { type: 'messenger', name: 'Page 2' })).body.id;
    assert.equal((await a.client.post(`/channels/${p2}/connect`, { ...OWN, pageToken: 'OWN-PAGE2-TOKEN-abcdefghijklmnopqrstuvwxyz' })).status, 200);
    const denied = await a.client.post(`/knowledge/sources/${src}/import`, { channelId: p2 });
    assert.equal(denied.status, 400); assert.equal(denied.body.error.code, 'missing_permission'); assert.match(denied.body.error.message, /pages_read_engagement/);
    const tg = (await a.client.post('/channels', { type: 'website', name: 'Widget' })).body.id;
    assert.equal((await a.client.post(`/knowledge/sources/${src}/import`, { channelId: tg })).status, 400);
  });

  it('writes a draft profile from the business\'s own material, without saving it', async () => {
    let prompt = '';
    env.fake.responder = (body) => {
      prompt = body.messages.map((m: any) => m.content).join('\n');
      return JSON.stringify({ description: 'أنت نور، موظفة دعم مقهى النيل. ساعدي العملاء في المنيو والعروض.', personality: 'ودودة، مصرية، تستخدم الإيموجي بخفة.', topics: ['قهوة', 'حلويات'], language: 'ar', dialect: 'egyptian' });
    };
    const before = (await a.client.get(`/ai-employees/${emp}`)).body;
    const r = await a.client.post(`/ai-employees/${emp}/suggest-profile`, {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.description, /مقهى النيل/); assert.equal(r.body.dialect, 'egyptian'); assert.deepEqual(r.body.topics, ['قهوة', 'حلويات']);
    assert.equal(r.body.basedOn.posts, 2);
    assert.ok(prompt.includes('قهوتنا محمصة طازجة') && prompt.includes('Cafe Nile'), 'the model was given the business\'s own posts');
    const after = (await a.client.get(`/ai-employees/${emp}`)).body;
    assert.equal(after.description, before.description, 'nothing is saved until the owner saves it');
  });

  it('refuses when there is no material, for viewers, and for another company\'s employee', async () => {
    const bEmp = (await b.client.post('/ai-employees', { name: 'Bob', tasks: ['customer_support'] })).body.id;
    assert.equal((await b.client.post(`/ai-employees/${bEmp}/suggest-profile`, {})).body.error.code, 'no_material');
    assert.equal((await aViewer.post(`/ai-employees/${emp}/suggest-profile`, {})).status, 403);
    assert.equal((await b.client.post(`/ai-employees/${emp}/suggest-profile`, {})).status, 404);
  });
});
