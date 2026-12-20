import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createTestEnv, signupTenant, type TestEnv, type Tenant } from './helpers.js';

let env: TestEnv; let t: Tenant;
describe('Industry templates', () => {
  before(async () => { env = await createTestEnv(); t = await signupTenant(env, 'Tpl Co'); });
  after(async () => { await env.close(); });
  it('lists many industries and every template creates a valid employee', async () => {
    const r = await t.client.get('/ai/templates');
    assert.equal(r.status, 200);
    const items = r.body.items as any[];
    assert.ok(items.length >= 30);
    assert.equal(new Set(items.map((i) => i.id)).size, items.length);
    for (const x of items) {
      assert.ok(x.tasks.length > 0 && x.checklist.length > 0 && x.samples.length > 0, x.id);
      const c = await t.client.post('/ai-employees', { name: x.nameEn, jobTitle: x.jobTitle, description: x.description, personality: x.personality, tasks: x.tasks, dialect: x.dialect, permissions: x.permissions, language: 'ar' });
      assert.equal(c.status, 201, `${x.id}: ${JSON.stringify(c.body)}`);
    }
  });
});
