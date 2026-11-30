import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestEnv, inviteMember, signupTenant, type Client, type TestEnv, type Tenant } from './helpers.js';

let env: TestEnv;
let a: Tenant;
let b: Tenant;
let aViewer: Client;
let aEmp: string;
let aEmp2: string;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const PDF = Buffer.from('%PDF-1.4 fake pdf body');
const upload = (t: Tenant | Client, filename: string, data: Buffer, fields: Record<string, string> = {}, cookie?: string) => {
  const boundary = '----m' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--\r\n`));
  const c = 'client' in t ? t.client : t;
  return env.app.inject({ method: 'POST', url: '/api/v1/media', payload: Buffer.concat(parts), headers: { cookie: `ma_session=${cookie ?? c.cookie}`, 'content-type': `multipart/form-data; boundary=${boundary}` } });
};
const lastUser = (body: any): string => [...body.messages].reverse().find((m: any) => m.role === 'user')?.content ?? '';

describe('Media library (images & files the AI employee can send)', () => {
  before(async () => {
    env = await createTestEnv();
    env.app.config.appUrl = 'https://app.example.test';
    a = await signupTenant(env, 'Cafe Nile');
    b = await signupTenant(env, 'Gadget Shop');
    aViewer = await inviteMember(env, a, 'viewer');
    aEmp = (await a.client.post('/ai-employees', { name: 'Nour', tasks: ['sales_assistant', 'customer_support'] })).body.id;
    aEmp2 = (await a.client.post('/ai-employees', { name: 'Omar', tasks: ['customer_support'] })).body.id;
  });
  after(async () => { await env.close(); });

  it('stores allowed files, decides the type from the bytes, and never returns the file data in the list', async () => {
    const r = await upload(a, 'menu.png', PNG, { name: 'Menu photo', description: 'Our menu. Send when asked for the menu.' });
    assert.equal(r.statusCode, 201, r.body);
    const item = r.json();
    assert.equal(item.mime, 'image/png'); assert.equal(item.name, 'Menu photo'); assert.equal(item.employeeId, null);
    assert.ok(!('data' in item));
    const pdf = await upload(a, 'prices.pdf', PDF);
    assert.equal(pdf.json().mime, 'application/pdf'); assert.equal(pdf.json().name, 'prices');
    const list = (await a.client.get('/media')).body;
    assert.equal(list.items.length, 2); assert.equal(list.maxFileBytes, 5 * 1024 * 1024);
    assert.ok(!JSON.stringify(list).includes('data'));
    const file = await env.app.inject({ method: 'GET', url: `/api/v1/media/${item.id}/file`, headers: { cookie: `ma_session=${a.client.cookie}` } });
    assert.equal(file.statusCode, 200); assert.equal(file.headers['content-type'], 'image/png'); assert.equal(file.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(file.rawPayload, PNG);
  });

  it('rejects fake extensions, scripts, executables and oversize files', async () => {
    assert.equal((await upload(a, 'evil.png', Buffer.from('<script>alert(1)</script>'))).json().error.code, 'file_type_not_allowed');
    assert.equal((await upload(a, 'run.exe', Buffer.from('MZ\x90\x00'))).json().error.code, 'file_type_not_allowed');
    assert.equal((await upload(a, 'page.html', Buffer.from('<html></html>'))).json().error.code, 'file_type_not_allowed');
    assert.equal((await upload(a, 'doc.docx', Buffer.from('not a zip'))).json().error.code, 'file_type_not_allowed');
    const big = await upload(a, 'big.png', Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]));
    assert.equal(big.statusCode, 413);
  });

  it('needs permission to upload; viewers can look but not change', async () => {
    assert.equal((await upload(aViewer, 'x.png', PNG)).statusCode, 403);
    assert.equal((await aViewer.get('/media')).status, 200);
    const id = (await a.client.get('/media')).body.items[0].id;
    assert.equal((await aViewer.request('DELETE', `/media/${id}`)).status, 403);
    assert.equal((await env.app.inject({ method: 'GET', url: '/api/v1/media' })).statusCode, 401);
  });

  it('is private to each company (list, download, edit and delete)', async () => {
    const id = (await a.client.get('/media')).body.items[0].id;
    assert.equal((await b.client.get('/media')).body.items.length, 0);
    assert.equal((await env.app.inject({ method: 'GET', url: `/api/v1/media/${id}/file`, headers: { cookie: `ma_session=${b.client.cookie}` } })).statusCode, 404);
    assert.equal((await b.client.patch(`/media/${id}`, { name: 'x' })).status, 404);
    assert.equal((await b.client.request('DELETE', `/media/${id}`)).status, 404);
    assert.equal((await upload(b, 'x.png', PNG, { employeeId: aEmp })).json().error.code, 'employee_not_found', 'cannot attach to another company\'s employee');
  });

  it('can be edited, limited to one employee, and deleted', async () => {
    const r = await upload(a, 'omar.png', PNG, { name: 'Omar only', employeeId: aEmp2 });
    assert.equal(r.json().employeeId, aEmp2);
    const p = await a.client.patch(`/media/${r.json().id}`, { description: 'updated', employeeId: null });
    assert.equal(p.body.description, 'updated'); assert.equal(p.body.employeeId, null);
    assert.equal((await a.client.request('DELETE', `/media/${r.json().id}`)).status, 204);
    assert.equal((await a.client.get('/media')).body.items.find((i: any) => i.id === r.json().id), undefined);
  });

  it('the AI employee sends a library file on Telegram only when it is in the library; unknown ids are ignored', async () => {
    const TOKEN = '333333:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    env.tg.addBot(TOKEN, 333333, 'nile_bot');
    const menu = (await a.client.get('/media')).body.items.find((i: any) => i.name === 'Menu photo');
    const ch = (await a.client.post('/channels', { type: 'telegram', name: 'Nile bot', employeeId: aEmp })).body;
    assert.equal((await a.client.post(`/channels/${ch.id}/connect`, { botToken: TOKEN })).status, 200);
    await env.owner.query(`UPDATE ai_employees SET status = 'active' WHERE id = $1`, [aEmp]);
    const key = (await env.owner.query('SELECT public_key, external_account_id FROM channels WHERE id = $1', [ch.id])).rows[0];
    const secret = env.tg.webhooks.get(TOKEN)!.secret;
    let prompt = '';
    env.fake.responder = (body) => {
      prompt = body.messages[0].content;
      return JSON.stringify({ reply: /menu/i.test(lastUser(body)) ? 'Here is our menu.' : 'Hello!', actions: [], media: /menu/i.test(lastUser(body)) ? [menu.id, '11111111-1111-4111-8111-111111111111'] : [] });
    };
    const send = async (id: number, text: string) => {
      const r = await env.app.inject({ method: 'POST', url: `/api/v1/webhooks/channel/${key.public_key}`, headers: { 'x-telegram-bot-api-secret-token': secret }, payload: { update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), from: { id: 777, is_bot: false, first_name: 'Sara' }, chat: { id: 777, type: 'private', first_name: 'Sara' }, text } } });
      assert.equal(r.statusCode, 200, r.body);
      await env.app.channels.idle();
    };
    env.tg.reset();
    await send(1, 'hi there');
    assert.equal(env.tg.callsTo('sendPhoto').length + env.tg.callsTo('sendDocument').length, 0, 'no file when the model chose none');
    assert.ok(prompt.includes(menu.id) && prompt.includes('Menu photo'), 'the library is described to the model');
    env.tg.reset();
    await send(2, 'can I see the menu?');
    assert.equal(env.tg.callsTo('sendPhoto').length, 1, 'exactly the one valid file is sent (the unknown id is dropped)');
    const out = (await env.owner.query(`SELECT attachments, status FROM messages WHERE channel_id = $1 AND direction = 'out' ORDER BY created_at DESC LIMIT 1`, [ch.id])).rows[0];
    assert.equal(out.status, 'sent'); assert.equal(out.attachments.length, 1); assert.equal(out.attachments[0].name, 'menu.png');
  });

  it('an employee never sees files meant for another employee', async () => {
    const r = await upload(a, 'secret.png', PNG, { name: 'Only Omar', employeeId: aEmp2 });
    assert.equal(r.statusCode, 201);
    const row = await env.owner.query(`SELECT id FROM media_assets WHERE employee_id = $1`, [aEmp]);
    assert.equal(row.rowCount, 0);
    let prompt = '';
    env.fake.responder = (body) => { prompt = body.messages[0].content; return JSON.stringify({ reply: 'ok', actions: [] }); };
    await a.client.post(`/ai-employees/${aEmp}/simulate`, { message: 'hello' });
    assert.ok(!prompt.includes('Only Omar'));
  });
});
