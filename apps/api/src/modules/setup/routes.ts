import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { restoreBackup } from '../../backup/archive.js';
import { forbidden, notFound } from '../../shared/errors.js';

/**
 * One-time restore of a backup file into a brand-new server (before anyone has signed up).
 * Disabled unless RESTORE_TOKEN is set; delete the variable when done. Refuses to run when the database already has data.
 */
export async function setupRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
  const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

  app.get('/setup/restore', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async () => ({ enabled: Boolean(process.env.RESTORE_TOKEN) }));

  app.post('/setup/restore', { bodyLimit: 512 * 1024 * 1024, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req: FastifyRequest) => {
    const token = process.env.RESTORE_TOKEN;
    if (!token) throw notFound('Not found');
    if (!same(String(req.headers['x-restore-token'] ?? ''), token)) throw forbidden('Wrong restore token', 'bad_token');
    const target = process.env.ADMIN_DATABASE_URL ?? app.config.db.owner;
    const r = await restoreBackup(req.body as Readable, target, { log: (m) => req.log.info(m) }).catch((e: Error) => {
      throw /not empty|newer version|Invalid backup/.test(e.message) ? Object.assign(new Error(e.message), { statusCode: 409, code: 'restore_refused' }) : e;
    });
    req.log.warn({ tables: r.tables }, 'backup restored through /setup/restore');
    return { ok: true, mode: r.mode, tables: r.tables };
  });
}
