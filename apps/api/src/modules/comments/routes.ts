import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../../agent/employee.js';
import { AppError, notFound } from '../../shared/errors.js';

const idParam = z.object({ id: z.uuid() });
const text = (max: number) => z.string().trim().min(1).max(max);
const optText = (max: number) => z.union([z.string().trim().max(max), z.null()]).optional().transform((v) => (v ? v : null));

const ruleBody = z.object({
  channelId: z.uuid(),
  name: text(120),
  postId: z.string().trim().min(1).max(100).nullable().optional(),
  postLabel: z.string().trim().max(300).nullable().optional(),
  postUrl: z.string().trim().url().max(500).nullable().optional(),
  keywords: z.array(text(60)).min(1).max(20),
  matchMode: z.enum(['contains', 'exact']).default('contains'),
  replyPublic: optText(500),
  dmText: optText(900),
  linkUrl: z.union([z.string().trim().url().max(1000).regex(/^https?:\/\//i, 'The link must start with https://'), z.literal(''), z.null()]).optional().transform((v) => (v ? v : null)),
  active: z.boolean().default(true),
}).strict().refine((b) => b.replyPublic || b.dmText || b.linkUrl, { message: 'Write a public reply, a private message or add a link: a rule must do something.', path: ['replyPublic'] });

const RULE_COLS = `id, channel_id AS "channelId", name, post_id AS "postId", post_label AS "postLabel", post_url AS "postUrl", keywords, match_mode AS "matchMode", reply_public AS "replyPublic", dm_text AS "dmText", link_url AS "linkUrl", active, created_at AS "createdAt"`;
const EVENT_COLS = `e.id, e.channel_id AS "channelId", e.post_external_id AS "postId", e.author_name AS "authorName", e.text, e.status, e.rule_id AS "ruleId", r.name AS "ruleName", e.by_ai AS "byAi",
  e.public_status AS "publicStatus", e.dm_status AS "dmStatus", e.reply_text AS "replyText", e.note, e.error, e.created_at AS "createdAt"`;

export async function commentRoutes(app: FastifyInstance): Promise<void> {
  const read = [app.authenticate, app.requirePermission('channels:read')];
  const manage = [app.authenticate, app.requirePermission('channels:manage')];

  async function metaChannel(c: { query: (sql: string, p?: unknown[]) => Promise<{ rows: any[] }> }, id: string) {
    const r = (await c.query(`SELECT id, type, status, comments_enabled AS "commentsEnabled", comment_ai_reply AS "commentAiReply" FROM channels WHERE id = $1`, [id])).rows[0];
    if (!r) throw notFound('Channel not found');
    if (r.type !== 'messenger' && r.type !== 'instagram') throw new AppError(400, 'comments_not_supported', 'Comment replies are available for Facebook Pages and Instagram only.');
    return r as { id: string; type: string; status: string; commentsEnabled: boolean; commentAiReply: boolean };
  }

  /** Facebook / Instagram channels with their comment settings. */
  app.get('/comments/channels', { preHandler: read }, async (req) =>
    app.tenantTx(req, async (c) => ({
      items: (await c.query(`SELECT id, type, name, status, comments_enabled AS "commentsEnabled", comment_ai_reply AS "commentAiReply", employee_id AS "employeeId",
          (SELECT count(*)::int FROM comment_events e WHERE e.channel_id = channels.id AND e.created_at > now() - interval '7 days') AS "last7days",
          (SELECT count(*)::int FROM comment_events e WHERE e.channel_id = channels.id AND e.status IN ('needs_review', 'failed', 'partial')) AS "attention"
        FROM channels WHERE type IN ('messenger', 'instagram') ORDER BY created_at`)).rows,
    })),
  );

  app.put('/comments/channels/:id/settings', { preHandler: manage }, async (req) => {
    const { id } = idParam.parse(req.params);
    const b = z.object({ enabled: z.boolean().optional(), aiReply: z.boolean().optional() }).strict().parse(req.body);
    const tenantId = req.auth!.tenantId!;
    await app.tenantTx(req, (c) => metaChannel(c, id));
    await app.channels.setComments(tenantId, id, b);
    await app.tenantTx(req, (c) => audit(c, tenantId, req.auth!.userId, 'comments.settings', 'channel', id, b));
    return app.tenantTx(req, (c) => metaChannel(c, id));
  });

  /** Recent posts of the connected account, so the business can pick the post a rule belongs to (read with the channel's own token). */
  app.get('/comments/channels/:id/posts', { preHandler: manage }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25) }).parse(req.query);
    await app.tenantTx(req, (c) => metaChannel(c, id));
    const posts = await app.channels.importPosts(req.auth!.tenantId!, id, limit);
    return { items: posts.map((p) => ({ id: p.id, text: p.text.slice(0, 300), url: p.url, at: p.at })) };
  });

  app.get('/comment-rules', { preHandler: read }, async (req) => {
    const q = z.object({ channelId: z.uuid().optional() }).parse(req.query);
    return app.tenantTx(req, async (c) => ({ items: (await c.query(`SELECT ${RULE_COLS} FROM comment_rules WHERE ($1::uuid IS NULL OR channel_id = $1) ORDER BY created_at DESC`, [q.channelId ?? null])).rows }));
  });

  app.post('/comment-rules', { preHandler: manage }, async (req, reply) => {
    const b = ruleBody.parse(req.body);
    const tenantId = req.auth!.tenantId!;
    const row = await app.tenantTx(req, async (c) => {
      await metaChannel(c, b.channelId);
      const r = await c.query(
        `INSERT INTO comment_rules (tenant_id, channel_id, name, post_id, post_label, post_url, keywords, match_mode, reply_public, dm_text, link_url, active, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${RULE_COLS}`,
        [tenantId, b.channelId, b.name, b.postId ?? null, b.postLabel ?? null, b.postUrl ?? null, [...new Set(b.keywords)], b.matchMode, b.replyPublic, b.dmText, b.linkUrl, b.active, req.auth!.userId],
      );
      await audit(c, tenantId, req.auth!.userId, 'comment_rule.create', 'comment_rule', r.rows[0].id, { channelId: b.channelId, postId: b.postId ?? null });
      return r.rows[0];
    });
    return reply.code(201).send(row);
  });

  app.patch('/comment-rules/:id', { preHandler: manage }, async (req) => {
    const { id } = idParam.parse(req.params);
    const raw = z.object({ active: z.boolean() }).strict().safeParse(req.body);
    const tenantId = req.auth!.tenantId!;
    return app.tenantTx(req, async (c) => {
      if (raw.success) {
        const r = await c.query(`UPDATE comment_rules SET active = $2, updated_at = now() WHERE id = $1 RETURNING ${RULE_COLS}`, [id, raw.data.active]);
        if (!r.rows[0]) throw notFound('Rule not found');
        return r.rows[0];
      }
      const b = ruleBody.parse(req.body);
      await metaChannel(c, b.channelId);
      const r = await c.query(
        `UPDATE comment_rules SET name = $2, post_id = $3, post_label = $4, post_url = $5, keywords = $6, match_mode = $7, reply_public = $8, dm_text = $9, link_url = $10, active = $11, updated_at = now()
         WHERE id = $1 AND channel_id = $12 RETURNING ${RULE_COLS}`,
        [id, b.name, b.postId ?? null, b.postLabel ?? null, b.postUrl ?? null, [...new Set(b.keywords)], b.matchMode, b.replyPublic, b.dmText, b.linkUrl, b.active, b.channelId],
      );
      if (!r.rows[0]) throw notFound('Rule not found');
      await audit(c, tenantId, req.auth!.userId, 'comment_rule.update', 'comment_rule', id, {});
      return r.rows[0];
    });
  });

  app.delete('/comment-rules/:id', { preHandler: manage }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    await app.tenantTx(req, async (c) => {
      const r = await c.query('DELETE FROM comment_rules WHERE id = $1 RETURNING id', [id]);
      if (!r.rows[0]) throw notFound('Rule not found');
      await audit(c, req.auth!.tenantId!, req.auth!.userId, 'comment_rule.delete', 'comment_rule', id, {});
    });
    return reply.code(204).send();
  });

  app.get('/comment-events', { preHandler: read }, async (req) => {
    const q = z.object({ channelId: z.uuid().optional(), status: z.enum(['received', 'replied', 'partial', 'failed', 'needs_review', 'skipped', 'attention']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    return app.tenantTx(req, async (c) => ({
      items: (await c.query(
        `SELECT ${EVENT_COLS} FROM comment_events e LEFT JOIN comment_rules r ON r.id = e.rule_id
         WHERE ($1::uuid IS NULL OR e.channel_id = $1) AND ($2::text IS NULL OR e.status = $2 OR ($2 = 'attention' AND e.status IN ('needs_review', 'failed', 'partial')))
         ORDER BY e.created_at DESC LIMIT $3`,
        [q.channelId ?? null, q.status ?? null, q.limit],
      )).rows,
    }));
  });

  /** Try again after a failure (e.g. the token was fixed). Only the part that failed is repeated. */
  app.post('/comment-events/:id/retry', { preHandler: manage }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const ev = await app.tenantTx(req, async (c) => (await c.query(`SELECT channel_id, status FROM comment_events WHERE id = $1`, [id])).rows[0]);
    if (!ev) throw notFound('Comment not found');
    if (!['failed', 'partial'].includes(ev.status)) throw new AppError(409, 'not_retryable', 'Only failed or half-done replies can be retried.');
    app.channels.enqueueComment(req.auth!.tenantId!, ev.channel_id, id, { retry: true });
    return reply.code(202).send({ ok: true });
  });
}
