import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { exportBackup, restoreBackup } from '../src/backup/archive.js';
import { createPlatformAdmin, createTestEnv, PASSWORD, signupTenant, type Client, type TestEnv, type Tenant } from './helpers.js';

let env: TestEnv; let t: Tenant; let admin: Client;
const ownerUrl = () => env.app.config.db.owner;
const collect = async (r: Readable) => { const b: Buffer[] = []; for await (const x of r) b.push(x as Buffer); return Buffer.concat(b); };
const tables = async () => (await env.owner.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'`)).rows.map((r) => r.table_name as string);
const fingerprint = async () => {
  const out: Record<string, string> = {};
  for (const n of await tables()) out[n] = JSON.stringify((await env.owner.query(`SELECT md5(coalesce(string_agg(to_jsonb(x)::text, '|' ORDER BY to_jsonb(x)::text), '')) AS h, count(*)::int AS n FROM "${n}" x`)).rows[0]);
  return out;
};

describe('Full backup', () => {
  before(async () => {
    env = await createTestEnv();
    t = await signupTenant(env, 'Backup Co');
    await t.client.post('/ai-employees', { name: 'Nour', tasks: ['customer_support'] });
    admin = await createPlatformAdmin(env);
  });
  after(async () => { await env.close(); });

  it('exports every table and restores it exactly into an emptied database', async () => {
    const before = await fingerprint();
    assert.ok(Number(JSON.parse(before.users!).n) >= 2 && Number(JSON.parse(before.ai_employees!).n) >= 1);
    const file = await collect(exportBackup(ownerUrl()));
    assert.ok(file.length > 500);
    // wipe all data (keeps the schema), as a fresh server would be
    await env.owner.query(`TRUNCATE ${(await tables()).map((n) => `"${n}"`).join(', ')} CASCADE`);
    assert.equal((await env.owner.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 0);
    const r = await restoreBackup(Readable.from(file), ownerUrl());
    assert.ok((r.tables.users ?? 0) >= 2);
    assert.deepEqual(await fingerprint(), before);
    // next auto id must not collide with restored rows
    await env.owner.query(`INSERT INTO system_errors (source, code, message) VALUES ('test', 'after_restore', 'x')`);
    await env.owner.query(`INSERT INTO system_errors (source, code, message) VALUES ('test', 'after_restore2', 'x')`);
  });

  it('one-time /setup/restore: off without a token, token required, loads the file into an empty database', async () => {
    const post = (headers: Record<string, string>, payload: Buffer) => env.app.inject({ method: 'POST', url: '/api/v1/setup/restore', payload, headers: { 'content-type': 'application/octet-stream', ...headers } });
    const file = await collect(exportBackup(ownerUrl()));
    const before = await fingerprint();
    delete before.system_errors; // failed attempts below are logged here
    assert.equal((await post({}, file)).statusCode, 404);
    process.env.RESTORE_TOKEN = 'tok-tok-tok-tok-1234';
    try {
      assert.equal((await post({ 'x-restore-token': 'nope' }, file)).statusCode, 403);
      assert.equal((await post({ 'x-restore-token': process.env.RESTORE_TOKEN }, file)).statusCode, 409); // data exists → refused
      await env.owner.query(`TRUNCATE ${(await tables()).map((n) => `"${n}"`).join(', ')} CASCADE`);
      const ok = await post({ 'x-restore-token': process.env.RESTORE_TOKEN }, file);
      assert.equal(ok.statusCode, 200, ok.body + JSON.stringify((await env.owner.query('SELECT count(*)::int n FROM users')).rows));
      const after = await fingerprint();
      delete after.system_errors;
      assert.deepEqual(after, before);
    } finally { delete process.env.RESTORE_TOKEN; }
  });

  it('refuses to restore over existing data', async () => {
    const file = await collect(exportBackup(ownerUrl()));
    await assert.rejects(restoreBackup(Readable.from(file), ownerUrl()), /not empty/);
  });

  it('download endpoints need a platform admin and their password', async () => {
    assert.equal((await t.client.post('/platform/backup/data', { password: PASSWORD })).status, 403);
    assert.equal((await admin.post('/platform/backup/data', { password: 'wrong-password-123' })).status, 403);
    const ok = await env.app.inject({ method: 'POST', url: '/api/v1/platform/backup/data', payload: { password: PASSWORD }, headers: { cookie: `ma_session=${admin.cookie}` } });
    assert.equal(ok.statusCode, 200);
    assert.ok(ok.rawPayload.length > 500);
    const e = await env.app.inject({ method: 'POST', url: '/api/v1/platform/backup/env', payload: { password: PASSWORD }, headers: { cookie: `ma_session=${admin.cookie}` } });
    assert.equal(e.statusCode, 200);
    assert.match(e.body, /DATABASE_URL_OWNER=/);
  });
});
