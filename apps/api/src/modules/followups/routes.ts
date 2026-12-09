import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../../agent/employee.js';
import { createFollowup } from '../../followups/engine.js';
import { AppError, notFound } from '../../shared/errors.js';

const idParam = z.object({ id: z.uuid() });

const createBody = z
  .object({
    conversationId: z.uuid(),
    mode: z.enum(['at_time', 'after_silence']),
    runAt: z.string().datetime().optional(),
    delayMinutes: z.number().int().min(5).max(43200).optional(),
    maxSends: z.number().int().min(1).max(5).default(1),
    intervalHours: z.number().int().min(1).max(168).default(24),
    message: z.string().trim().min(1).max(1000).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .superRefine((b, ctx) => {
    if (b.mode === 'at_time' && !b.runAt) ctx.addIssue({ code: 'custom', path: ['runAt'], message: 'Choose when to send it' });
    if (b.mode === 'after_silence' && !b.delayMinutes) ctx.addIssue({ code: 'custom', path: ['delayMinutes'], message: 'Choose how long to wait after the customer’s last message' });
  });

const COLS = `f.id, f.source, f.mode, f.run_at AS "runAt", f.delay_minutes AS "delayMinutes", f.max_sends AS "maxSends", f.interval_hours AS "intervalHours",
  f.message, f.note, f.status, f.stop_reason AS "stopReason", f.sends_done AS "sendsDone", f.next_run_at AS "nextRunAt", f.last_sent_at AS "lastSentAt", f.created_at AS "createdAt",
  f.conversation_id AS "conversationId", cv.platform, ct.name AS "contactName", ct.phone AS "contactPhone", u.full_name AS "createdByName"`;
const FROM = `FROM followups f JOIN conversations cv ON cv.id = f.conversation_id JOIN contacts ct ON ct.id = f.contact_id LEFT JOIN users u ON u.id = f.created_by`;

export async function followupRoutes(app: FastifyInstance): Promise<void> {
  const read = [app.authenticate, app.requirePermission('conversations:read')];
  const write = [app.authenticate, app.requirePermission('conversations:reply')];

  app.get('/followups', { preHandler: read }, async (req) => {
    const q = z
      .object({
        view: z.enum(['active', 'finished']).default('active'),
        conversationId: z.uuid().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(100),
      })
      .parse(req.query);
    const { rows, counts } = await app.tenantTx(req, async (c) => {
      const where = [q.view === 'active' ? `f.status = 'scheduled'` : `f.status <> 'scheduled'`];
      const params: unknown[] = [];
      if (q.conversationId) { params.push(q.conversationId); where.push(`f.conversation_id = $${params.length}`); }
      params.push(q.limit);
      const rows = (await c.query(`SELECT ${COLS} ${FROM} WHERE ${where.join(' AND ')} ORDER BY ${q.view === 'active' ? 'f.next_run_at ASC' : 'f.created_at DESC'} LIMIT $${params.length}`, params)).rows;
      const counts = (await c.query(`SELECT count(*) FILTER (WHERE status = 'scheduled')::int AS active, count(*) FILTER (WHERE status <> 'scheduled')::int AS finished FROM followups`)).rows[0];
      return { rows, counts };
    });
    return { items: rows, counts };
  });

  app.post('/followups', { preHandler: write }, async (req, reply) => {
    const b = createBody.parse(req.body);
    const a = req.auth!;
    const runAt = b.runAt ? new Date(b.runAt) : null;
    if (runAt && runAt.getTime() < Date.now() - 60_000) throw new AppError(400, 'time_in_past', 'Choose a time in the future');
    const created = await app.tenantTx(req, async (c) => {
      const cv = (await c.query(`SELECT 1 FROM conversations WHERE id = $1`, [b.conversationId])).rows[0];
      if (!cv) throw notFound('Conversation not found');
      const r = await createFollowup(c, a.tenantId!, { conversationId: b.conversationId, source: 'person', mode: b.mode, runAt, delayMinutes: b.delayMinutes, maxSends: b.maxSends, intervalHours: b.intervalHours, message: b.message ?? null, note: b.note ?? null, userId: a.userId });
      await audit(c, a.tenantId!, a.userId, 'followup.create', 'conversation', b.conversationId, { mode: b.mode, maxSends: b.maxSends });
      return r;
    });
    return reply.status(201).send(created);
  });

  app.post('/followups/:id/cancel', { preHandler: write }, async (req) => {
    const { id } = idParam.parse(req.params);
    const a = req.auth!;
    const ok = await app.tenantTx(req, async (c) => {
      const r = (await c.query(`UPDATE followups SET status = 'cancelled', stop_reason = 'cancelled_by_user' WHERE id = $1 AND status = 'scheduled' RETURNING id, conversation_id`, [id])).rows[0];
      if (r) await audit(c, a.tenantId!, a.userId, 'followup.cancel', 'conversation', r.conversation_id, {});
      return !!r;
    });
    if (!ok) throw notFound('This follow-up is not waiting any more');
    return { ok: true };
  });
}
