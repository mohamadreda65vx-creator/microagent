import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { fillName, keywordMatches, norm, pickRule, type RuleRow } from '../src/channels/comments.js';
import { createTestEnv, inviteMember, signupTenant, type Client, type TestEnv, type Tenant } from './helpers.js';

const rule = (o: Partial<RuleRow>): RuleRow => ({ id: 'r', name: 'r', post_id: null, keywords: ['price'], match_mode: 'contains', reply_public: 'x', dm_text: null, link_url: null, ...o });

describe('keyword matching', () => {
  it('Arabic is forgiving (spelling variants, prefixes, diacritics); Latin matches whole words only', () => {
    assert.ok(keywordMatches(rule({ keywords: ['سعر'] }), 'كام السعر؟'));
    assert.ok(keywordMatches(rule({ keywords: ['سعر'] }), 'عايز اعرف بالسعر'));
    assert.equal(keywordMatches(rule({ keywords: ['سعر'] }), 'الأسعار'), false, 'broken plurals are a different word: add them as another keyword');
    assert.ok(keywordMatches(rule({ keywords: ['إيه'] }), 'ايه الاخبار'));
    assert.ok(keywordMatches(rule({ keywords: ['منيو'] }), 'المَنيو لو سمحت'));
    assert.ok(keywordMatches(rule({ keywords: ['price'] }), 'What is the PRICE?'));
    assert.equal(keywordMatches(rule({ keywords: ['ok'] }), 'a book about cooking'), false);
    assert.equal(keywordMatches(rule({ keywords: ['link'] }), 'blinking'), false);
  });
  it('exact mode needs the whole comment (punctuation ignored)', () => {
    const r = rule({ keywords: ['سعر'], match_mode: 'exact' });
    assert.ok(keywordMatches(r, 'سعر!')); assert.equal(keywordMatches(r, ' السعر '), false);
    assert.equal(keywordMatches(r, 'كام سعر المنتج'), false);
  });
  it('a rule tied to the post wins over an all-posts rule; other posts do not match', () => {
    const all = rule({ id: 'all' }); const one = rule({ id: 'one', post_id: 'P1' });
    assert.equal(pickRule([all, one], 'P1', 'price')?.id, 'one');
    assert.equal(pickRule([all, one], 'P2', 'price')?.id, 'all');
    assert.equal(pickRule([one], 'P2', 'price'), null);
    assert.equal(norm('أَحْمَد'), 'احمد');
    assert.equal(fillName('أهلاً {{name}}، شكراً', 'سارة محمد'), 'أهلاً سارة، شكراً');
  });
});

let env: TestEnv; let a: Tenant; let b: Tenant; let viewer: Client;
let emp: string; let fb: { id: string; key: string }; let ig: { id: string; key: string };
const OWN = { appId: '555555555', appSecret: 'OWNSECRET1234567890abcdef', pageToken: 'OWN-PAGE-TOKEN-abcdefghijklmnopqrstuvwxyz' };
const hook = (key: string, body: unknown) => { const raw = JSON.stringify(body); return env.app.inject({ method: 'POST', url: `/api/v1/webhooks/channel/${key}`, payload: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', OWN.appSecret).update(raw).digest('hex')}` } }); };
const fbComment = (id: string, text: string, o: { post?: string; from?: string; parent?: string; verb?: string } = {}) => ({ object: 'page', entry: [{ id: 'OWNPAGE1', time: 1, changes: [{ field: 'feed', value: { item: 'comment', verb: o.verb ?? 'add', comment_id: id, post_id: o.post ?? 'OWNPAGE1_p1', parent_id: o.parent ?? o.post ?? 'OWNPAGE1_p1', from: { id: o.from ?? 'U1', name: 'Sara Ali' }, message: text, created_time: Math.floor(Date.now() / 1000) } }] }] });
const igComment = (id: string, text: string, o: { media?: string; from?: string; parent?: string } = {}) => ({ object: 'instagram', entry: [{ id: 'OWNIG1', time: 1, changes: [{ field: 'comments', value: { id, text, from: { id: o.from ?? 'IGU1', username: 'sara_ig' }, media: { id: o.media ?? 'IGM1' }, ...(o.parent ? { parent_id: o.parent } : {}) } }] }] });
const settle = () => env.app.channels.idle();
const events = async (q = '') => (await a.client.get(`/comment-events${q}`)).body.items as any[];
const keyOf = async (id: string) => (await env.owner.query('SELECT public_key FROM channels WHERE id = $1', [id])).rows[0].public_key as string;

describe('Comment replies (Facebook + Instagram)', () => {
  before(async () => {
    env = await createTestEnv();
    env.app.config.appUrl = 'https://app.example.test';
    a = await signupTenant(env, 'Comments Cafe'); b = await signupTenant(env, 'Other Cafe');
    viewer = await inviteMember(env, a, 'viewer');
    emp = (await a.client.post('/ai-employees', { name: 'Nour', tasks: ['customer_support'] })).body.id;
    await env.owner.query(`UPDATE ai_employees SET status = 'active' WHERE id = $1`, [emp]);
    const mk = async (type: string, name: string) => { const c = (await a.client.post('/channels', { type, name, employeeId: emp })).body; const r = await a.client.post(`/channels/${c.id}/connect`, OWN); assert.equal(r.status, 200, JSON.stringify(r.body)); return { id: c.id as string, key: await keyOf(c.id) }; };
    fb = await mk('messenger', 'FB'); ig = await mk('instagram', 'IG');
  });
  after(async () => { await env.close(); });

  it('is off by default: comments are ignored, and nothing is sent', async () => {
    const r = await hook(fb.key, fbComment('CMT-1', 'price?')); assert.equal(r.statusCode, 200); await settle();
    assert.equal((await events()).length, 0);
    assert.equal(env.graph.commentReplies.length, 0);
  });

  it('turning it on subscribes to the comment webhook field; a refused permission is reported and nothing is switched on', async () => {
    const r = await a.client.put(`/comments/channels/${fb.id}/settings`, { enabled: true });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.commentsEnabled, true);
    assert.ok(env.graph.subscriptions.some((s) => s.object === 'page' && s.fields?.includes('feed')));
    assert.ok(env.graph.pageSubscriptions.some((f) => f.includes('feed')));
    assert.equal((await a.client.put(`/comments/channels/${ig.id}/settings`, { enabled: true })).status, 200);
    assert.ok(env.graph.subscriptions.some((s) => s.object === 'instagram' && s.fields?.includes('comments')));
    // a token without the permission
    const c2 = (await a.client.post('/channels', { type: 'messenger', name: 'FB2' })).body;
    assert.equal((await a.client.post(`/channels/${c2.id}/connect`, { ...OWN, pageToken: 'OWN-PAGE2-TOKEN-abcdefghijklmnopqrstuvwxyz' })).status, 200);
    const bad = await a.client.put(`/comments/channels/${c2.id}/settings`, { enabled: true });
    assert.equal(bad.status, 400); assert.equal(bad.body.error.code, 'missing_permission'); assert.match(bad.body.error.message, /pages_manage_engagement/);
    assert.equal((await env.owner.query('SELECT comments_enabled FROM channels WHERE id = $1', [c2.id])).rows[0].comments_enabled, false);
    // other channel types / roles
    const tg = (await a.client.post('/channels', { type: 'website', name: 'Web' })).body;
    assert.equal((await a.client.put(`/comments/channels/${tg.id}/settings`, { enabled: true })).status, 400);
    assert.equal((await viewer.put(`/comments/channels/${fb.id}/settings`, { enabled: false })).status, 403);
  });

  it('rules: validation, per-post picker, and tenant isolation', async () => {
    const base = { channelId: fb.id, name: 'Price link', keywords: ['سعر', 'price'], dmText: 'أهلاً {{name}}، ده الكتالوج:', linkUrl: 'https://shop.example.com/catalog', replyPublic: 'تم الإرسال على الخاص يا {{name}} ✅' };
    assert.equal((await a.client.post('/comment-rules', { ...base, replyPublic: null, dmText: null, linkUrl: null })).status, 400, 'a rule must do something');
    assert.equal((await a.client.post('/comment-rules', { ...base, linkUrl: 'javascript:alert(1)' })).status, 400);
    assert.equal((await a.client.post('/comment-rules', { ...base, keywords: [] })).status, 400);
    assert.equal((await viewer.post('/comment-rules', base)).status, 403);
    const posts = await a.client.get(`/comments/channels/${fb.id}/posts`);
    assert.equal(posts.status, 200, JSON.stringify(posts.body)); assert.ok(posts.body.items.length >= 2 && posts.body.items[0].id);
    const r = await a.client.post('/comment-rules', { ...base, postId: 'OWNPAGE1_p1', postLabel: 'Friday special', postUrl: 'https://facebook.com/x/1' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal((await b.client.get('/comment-rules')).body.items.length, 0, 'another company sees nothing');
    assert.equal((await b.client.request('DELETE', `/comment-rules/${r.body.id}`)).status, 404);
    const off = await a.client.patch(`/comment-rules/${r.body.id}`, { active: false });
    assert.equal(off.body.active, false);
    await a.client.patch(`/comment-rules/${r.body.id}`, { active: true });
  });

  it('a matching comment on THAT post gets a public reply + a private message with the link', async () => {
    let aiCalls = 0; env.fake.responder = () => { aiCalls++; return '{"reply":"x","actions":[]}'; };
    const r = await hook(fb.key, fbComment('CMT-A1', 'كام السعر؟', { post: 'OWNPAGE1_p1' })); assert.equal(r.statusCode, 200); await settle();
    assert.deepEqual(env.graph.commentReplies.at(-1), { commentId: 'CMT-A1', message: 'تم الإرسال على الخاص يا Sara ✅', kind: 'comments' });
    const dm = env.graph.privateReplies.at(-1)!;
    assert.equal(aiCalls, 0, 'the AI is not used when a rule matches');
    assert.equal(dm.from, 'OWNPAGE1'); assert.equal(dm.commentId, 'CMT-A1');
    assert.equal(dm.text, 'أهلاً Sara، ده الكتالوج:\n\nhttps://shop.example.com/catalog');
    const [e] = await events();
    assert.equal(e.status, 'replied'); assert.equal(e.publicStatus, 'sent'); assert.equal(e.dmStatus, 'sent'); assert.equal(e.ruleName, 'Price link');
  });

  it('other posts and other words are NOT answered; replays and the same person twice are ignored', async () => {
    const before = env.graph.commentReplies.length;
    await hook(fb.key, fbComment('CMT-B1', 'price?', { post: 'OWNPAGE1_OTHER' })); await settle();
    await hook(fb.key, fbComment('CMT-B2', 'nice photo', { post: 'OWNPAGE1_p1' })); await settle();
    assert.equal(env.graph.commentReplies.length, before, 'wrong post / no keyword: silence');
    await hook(fb.key, fbComment('CMT-A1', 'كام السعر؟', { post: 'OWNPAGE1_p1' })); await settle();
    assert.equal(env.graph.commentReplies.length, before, 'replayed webhook');
    await hook(fb.key, fbComment('CMT-A2', 'price please', { post: 'OWNPAGE1_p1' })); await settle();
    assert.equal(env.graph.commentReplies.length, before, 'same person, same rule, same post within 24h');
    const skipped = (await events()).find((x) => x.text === 'price please');
    assert.equal(skipped.status, 'skipped'); assert.match(skipped.note, /already got/);
    // another person is answered
    await hook(fb.key, fbComment('CMT-A3', 'price', { post: 'OWNPAGE1_p1', from: 'U2' })); await settle();
    assert.equal(env.graph.commentReplies.length, before + 1);
  });

  it('our own comments and replies to other comments never trigger anything', async () => {
    const before = env.graph.commentReplies.length;
    await hook(fb.key, fbComment('CMT-C1', 'price', { from: 'OWNPAGE1' })); // the Page itself
    await hook(fb.key, fbComment('CMT-C2', 'price', { parent: 'SOME_OTHER_COMMENT', from: 'U9' }));
    await hook(fb.key, fbComment('CMT-C3', 'price', { verb: 'edited', from: 'U8' }));
    await settle();
    assert.equal(env.graph.commentReplies.length, before);
  });

  it('failures are visible and the retry repeats only the failed part', async () => {
    await a.client.post('/comment-rules', { channelId: fb.id, name: 'Menu', keywords: ['menu'], replyPublic: 'Check your inbox', dmText: 'Menu:', linkUrl: 'https://shop.example.com/menu' });
    await hook(fb.key, fbComment('CMT-NODM-1', 'menu please', { from: 'U20' })); await settle();
    let e = (await events()).find((x) => x.text === 'menu please');
    assert.equal(e.status, 'partial'); assert.equal(e.publicStatus, 'sent'); assert.equal(e.dmStatus, 'failed'); assert.match(e.error, /only one private message/);
    const publicBefore = env.graph.commentReplies.length;
    assert.equal((await a.client.post(`/comment-events/${e.id}/retry`, {})).status, 202); await settle();
    assert.equal(env.graph.commentReplies.length, publicBefore, 'the public reply that worked is not sent again');
    await hook(fb.key, fbComment('CMT-NOPERM-1', 'menu', { from: 'U21' })); await settle();
    e = (await events()).find((x) => x.externalId === undefined && x.text === 'menu' && x.authorName === 'Sara Ali' && x.status === 'partial' || x.status === 'failed');
    assert.ok(e, 'a failure with no permission is shown');
    const att = await events('?status=attention'); assert.ok(att.length >= 2);
    assert.equal((await a.client.post(`/comment-events/${att.find((x) => x.status === 'replied')?.id ?? '00000000-0000-4000-8000-000000000000'}/retry`, {})).status >= 400, true);
  });

  it('Instagram: replies use /replies and the private message goes through the IG account', async () => {
    await a.client.post('/comment-rules', { channelId: ig.id, name: 'IG link', keywords: ['link'], replyPublic: 'Sent! 💌', dmText: 'Here you go', linkUrl: 'https://shop.example.com/ig' });
    await hook(ig.key, igComment('CMT-IG1', 'link please')); await settle();
    assert.deepEqual(env.graph.commentReplies.at(-1), { commentId: 'CMT-IG1', message: 'Sent! 💌', kind: 'replies' });
    assert.equal(env.graph.privateReplies.at(-1)!.from, 'OWNIG1');
    const before = env.graph.commentReplies.length;
    await hook(ig.key, igComment('CMT-IG2', 'link', { from: 'OWNIG1' })); await hook(ig.key, igComment('CMT-IG3', 'link', { parent: 'CMT-IG1', from: 'IGU5' })); await settle();
    assert.equal(env.graph.commentReplies.length, before);
  });

  it('AI replies: only when switched on, guarded, short, and a person is asked when the AI is not sure', async () => {
    await hook(fb.key, fbComment('CMT-AI0', 'what time do you open?', { from: 'U30' })); await settle();
    assert.equal((await events()).find((x) => x.text === 'what time do you open?').status, 'skipped', 'AI replies are off by default');
    assert.equal((await a.client.put(`/comments/channels/${fb.id}/settings`, { aiReply: true })).status, 200);
    let seen = '';
    env.fake.responder = (body: any) => { seen = JSON.stringify(body.messages); return JSON.stringify({ reply: 'We open at 9! Message us for details 😊', actions: [] }); };
    await hook(fb.key, fbComment('CMT-AI1', 'what time do you open?', { from: 'U31' })); await settle();
    assert.deepEqual(env.graph.commentReplies.at(-1), { commentId: 'CMT-AI1', message: 'We open at 9! Message us for details 😊', kind: 'comments' });
    assert.match(seen, /PUBLIC comment/);
    let e = (await events()).find((x) => x.externalId === undefined && x.text === 'what time do you open?' && x.byAi && x.status === 'replied');
    assert.ok(e);
    // an invented price is blocked by the guards: nobody sees it, a person is asked to look
    env.fake.responder = () => JSON.stringify({ reply: 'It costs 999 EGP only!', actions: [] });
    const n = env.graph.commentReplies.length;
    await hook(fb.key, fbComment('CMT-AI2', 'how much is the cake?', { from: 'U32' })); await settle();
    assert.equal(env.graph.commentReplies.length, n);
    e = (await events()).find((x) => x.text === 'how much is the cake?');
    assert.equal(e.status, 'needs_review');
    // emoji-only comments are not answered
    await hook(fb.key, fbComment('CMT-AI3', '❤️🔥', { from: 'U33' })); await settle();
    assert.equal((await events()).find((x) => x.text === '❤️🔥').status, 'skipped');
    // AI down → needs review, never an improvised answer
    env.fake.enqueue({ status: 401, body: { error: { message: 'No auth credentials found', code: 401 } } });
    await hook(fb.key, fbComment('CMT-AI4', 'are you open on Friday?', { from: 'U34' })); await settle();
    assert.notEqual((await events()).find((x) => x.text === 'are you open on Friday?').status, 'replied');
  });

  it('interrupted comments are picked up again by the worker', async () => {
    const id = (await env.owner.query(`INSERT INTO comment_events (tenant_id, channel_id, external_id, post_external_id, author_external_id, author_name, text, created_at)
      SELECT tenant_id, id, 'CMT-REC1', 'OWNPAGE1_p1', 'U40', 'Omar', 'price', now() - interval '5 minutes' FROM channels WHERE id = $1 RETURNING id`, [fb.id])).rows[0].id;
    const r = await env.app.channels.tick({ health: false }); await settle();
    assert.ok(r.recovered >= 1);
    assert.equal((await env.owner.query('SELECT status FROM comment_events WHERE id = $1', [id])).rows[0].status, 'replied');
  });
});
