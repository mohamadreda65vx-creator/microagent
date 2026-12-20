import type { FastifyInstance } from 'fastify';
import { runTurn } from '../agent/runtime.js';
import { withTenant } from '../db/tx.js';

/**
 * Follow-ups: messages sent to a customer later, by a person's schedule or by the AI employee's own decision.
 *
 * Rules (all enforced here, never left to the model):
 *  - at_time: sent at run_at. after_silence: sent once the customer has been quiet for delay_minutes since THEIR last message,
 *    and only when we spoke last (a customer who is waiting for an answer is never "followed up").
 *  - max_sends > 1 repeats every interval_hours. A repeat is only sent while the customer has NOT answered the previous one.
 *  - The moment the customer writes after a follow-up went out, the rest are stopped (see stopOnCustomerReply).
 *  - Opted-out or unreachable contacts, an inactive AI employee (when the AI writes the text) or a channel that stays disconnected stop it.
 */

export interface FollowupInput {
  conversationId: string;
  source: 'ai' | 'person';
  mode: 'at_time' | 'after_silence';
  runAt?: Date | null;
  delayMinutes?: number | null;
  maxSends?: number;
  intervalHours?: number;
  message?: string | null;
  note?: string | null;
  userId?: string | null;
}

const MIN = 60_000;
/** A follow-up that is more than a day late (channel down...) is dropped instead of being sent at a strange moment. */
const MAX_LATE_MS = 24 * 60 * MIN;
const CHANNEL_RETRY_MS = 30 * MIN;

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

/** Create a follow-up for a conversation. A newer AI follow-up replaces an older still-waiting AI one (no pile-ups). */
export async function createFollowup(c: Db, tenantId: string, i: FollowupInput): Promise<{ id: string; nextRunAt: Date }> {
  const cv = (await c.query(`SELECT cv.id, cv.channel_id, cv.contact_id, cv.last_inbound_at FROM conversations cv WHERE cv.id = $1`, [i.conversationId])).rows[0];
  if (!cv) throw new Error('conversation_not_found');
  const next = i.mode === 'at_time' ? (i.runAt as Date) : new Date(new Date(cv.last_inbound_at ?? Date.now()).getTime() + (i.delayMinutes as number) * MIN);
  if (i.source === 'ai') await c.query(`UPDATE followups SET status = 'cancelled', stop_reason = 'replaced' WHERE conversation_id = $1 AND source = 'ai' AND status = 'scheduled'`, [i.conversationId]);
  const r = await c.query(
    `INSERT INTO followups (tenant_id, channel_id, conversation_id, contact_id, source, mode, run_at, delay_minutes, max_sends, interval_hours, message, note, next_run_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id, next_run_at`,
    [tenantId, cv.channel_id, i.conversationId, cv.contact_id, i.source, i.mode, i.mode === 'at_time' ? i.runAt : null, i.mode === 'after_silence' ? i.delayMinutes : null,
      i.maxSends ?? 1, i.intervalHours ?? 24, i.message?.trim() || null, i.note?.trim() || null, next, i.userId ?? null],
  );
  return { id: r.rows[0].id as string, nextRunAt: r.rows[0].next_run_at as Date };
}

/** The customer wrote: follow-ups that already went out once are finished (they answered, or at least reacted). */
export async function stopOnCustomerReply(c: Db, conversationId: string): Promise<void> {
  await c.query(`UPDATE followups SET status = 'stopped', stop_reason = 'customer_replied' WHERE conversation_id = $1 AND status = 'scheduled' AND sends_done > 0`, [conversationId]);
}

type Outcome = { sent: true } | { sent: false; stop?: string; retryAt?: Date; reschedule?: Date };

/** Everything that is due now. Returns how many messages were sent. */
export async function runDueFollowups(app: FastifyInstance): Promise<number> {
  const due = await app.pools.app.query('SELECT * FROM worker_due_followups(20)');
  let sent = 0;
  for (const r of due.rows as Array<{ tenant_id: string; followup_id: string }>) {
    try {
      if (await processFollowup(app, r.tenant_id, r.followup_id)) sent++;
    } catch (e) {
      app.log.error({ err: e, followup: r.followup_id }, 'follow-up failed');
    }
  }
  return sent;
}

export async function processFollowup(app: FastifyInstance, tenantId: string, id: string): Promise<boolean> {
  // Claim: pushes next_run_at forward so a slow send is never picked up twice.
  const f = await withTenant(app.pools.app, tenantId, async (c) =>
    (await c.query(`UPDATE followups SET next_run_at = now() + interval '10 minutes' WHERE id = $1 AND status = 'scheduled' AND next_run_at <= now() RETURNING *`, [id])).rows[0],
  );
  if (!f) return false;
  const due = new Date(f.next_run_at).getTime() - 10 * MIN; // the time it was due
  let out: Outcome;
  try {
    out = await decide(app, tenantId, f, due);
  } catch (e) {
    app.log.error({ err: e, followup: id }, 'follow-up send failed');
    out = { sent: false, retryAt: new Date(Date.now() + CHANNEL_RETRY_MS) };
  }
  await withTenant(app.pools.app, tenantId, async (c) => {
    if (out.sent) {
      const done = f.sends_done + 1 >= f.max_sends;
      await c.query(
        `UPDATE followups SET sends_done = sends_done + 1, last_sent_at = now(), status = $2, stop_reason = CASE WHEN $2 = 'completed' THEN 'all_sent' ELSE NULL END,
           next_run_at = now() + make_interval(hours => $3) WHERE id = $1`,
        [id, done ? 'completed' : 'scheduled', f.interval_hours],
      );
    } else if (out.stop) {
      await c.query(`UPDATE followups SET status = 'stopped', stop_reason = $2 WHERE id = $1`, [id, out.stop]);
    } else {
      await c.query(`UPDATE followups SET next_run_at = $2 WHERE id = $1`, [id, out.retryAt ?? out.reschedule ?? new Date(Date.now() + CHANNEL_RETRY_MS)]);
    }
  });
  return out.sent;
}

async function decide(app: FastifyInstance, tenantId: string, f: any, dueMs: number): Promise<Outcome> {
  if (Date.now() - dueMs > MAX_LATE_MS) return { sent: false, stop: 'missed' };
  const ctx = await withTenant(app.pools.app, tenantId, async (c) => {
    const cv = (
      await c.query(
        `SELECT cv.id, cv.last_inbound_at, ct.consent_status, ct.unreachable_at, ch.status AS "channelStatus", ch.employee_id AS "employeeId", e.status AS "employeeStatus",
                (SELECT direction FROM messages m WHERE m.conversation_id = cv.id AND m.status <> 'failed' ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS "lastDirection",
                (SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = cv.id AND m.direction = 'in') AS "lastIn"
           FROM conversations cv JOIN contacts ct ON ct.id = cv.contact_id JOIN channels ch ON ch.id = cv.channel_id LEFT JOIN ai_employees e ON e.id = ch.employee_id
          WHERE cv.id = $1`,
        [f.conversation_id],
      )
    ).rows[0];
    if (!cv) return null;
    const hist = f.message
      ? []
      : (await c.query(
          `SELECT direction, body, attachments, meta -> 'voice' ->> 'text' AS voice FROM messages WHERE conversation_id = $1 AND status <> 'failed' AND sender_type <> 'system' AND (body <> '' OR jsonb_array_length(attachments) > 0) ORDER BY created_at DESC, id DESC LIMIT 40`,
          [f.conversation_id],
        )).rows.reverse();
    return { cv, hist };
  });
  if (!ctx) return { sent: false, stop: 'conversation_missing' };
  const { cv, hist } = ctx;
  if (cv.consent_status === 'opted_out') return { sent: false, stop: 'opted_out' };
  if (cv.unreachable_at) return { sent: false, stop: 'unreachable' };
  if (!['connected', 'awaiting_approval'].includes(cv.channelStatus)) return { sent: false, retryAt: new Date(Date.now() + CHANNEL_RETRY_MS) };

  // A repeat is only sent while the customer stayed silent since our previous follow-up.
  if (f.sends_done > 0 && f.last_sent_at && cv.lastIn && new Date(cv.lastIn) > new Date(f.last_sent_at)) return { sent: false, stop: 'customer_replied' };

  if (f.mode === 'after_silence' && f.sends_done === 0) {
    const quietUntil = new Date(cv.lastIn ?? f.created_at).getTime() + f.delay_minutes * MIN;
    if (quietUntil > Date.now()) return { sent: false, reschedule: new Date(quietUntil) }; // the customer wrote meanwhile: the clock restarts
    if (cv.lastDirection === 'in') return { sent: false, reschedule: new Date(Date.now() + f.delay_minutes * MIN) }; // they are waiting for US: not a follow-up
  }

  let text: string | null = f.message;
  if (!text) {
    if (!cv.employeeId || cv.employeeStatus !== 'active') return { sent: false, stop: 'no_ai_employee' };
    const history = hist.map((h: { direction: string; body: string; attachments: Array<{ kind: string }>; voice: string | null }) => ({
      role: h.direction === 'in' ? ('user' as const) : ('assistant' as const),
      content: h.body || (h.voice ? `[voice note, transcribed] ${h.voice}` : `[${h.attachments.map((a) => a.kind).join(', ') || 'file'} sent]`),
    }));
    const n = f.sends_done + 1;
    const ask =
      `[Internal instruction, not from the customer] The customer has not answered for a while. Write ONE short, friendly follow-up message in the customer's language and dialect ` +
      `(${n > 1 ? `this is reminder ${n} of ${f.max_sends}, do not repeat the previous wording, keep it lighter` : 'first follow-up'}). Refer to what was discussed. ` +
      `Do not invent offers, prices or facts. Do not pressure. ${f.note ? `Goal of this follow-up: ${f.note}` : ''}`;
    const r = await runTurn(app, { tenantId, employeeId: cv.employeeId, mode: 'live', history, message: ask, conversationId: f.conversation_id, persist: false });
    if (!r.reply.trim() || r.handoff || r.error) return { sent: false, retryAt: new Date(Date.now() + CHANNEL_RETRY_MS) };
    text = r.reply;
  }

  const res = await app.channels.sendMessage(tenantId, {
    conversationId: f.conversation_id,
    text,
    senderType: f.message ? 'human' : 'ai',
    userId: f.created_by ?? null,
    takeover: false,
    meta: { followup: { id: f.id, n: f.sends_done + 1, of: f.max_sends } },
  });
  if (res.status === 'failed') return { sent: false, stop: 'send_failed' };
  return { sent: true };
}
