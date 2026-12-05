/**
 * Comment replies for Facebook Pages and Instagram.
 *  1. Keyword rules (optionally tied to ONE post): public reply and/or a private message with a link. No AI involved, so the
 *     business controls exactly what is said.
 *  2. Optional AI reply for comments no rule matched (guarded like every AI answer; a person is asked to review when unsure).
 * Every comment is stored once (the platform's comment id is the idempotency key) and every outcome, including failures, is visible.
 */
import type { FastifyInstance } from 'fastify';
import { runTurn } from '../agent/runtime.js';
import type { Client } from '../db/pool.js';
import { ChannelError, type Connector, type ConnectorContext, type InboundComment } from './types.js';

export interface CommentChannel { id: string; tenantId: string; type: string; status: string; employeeId: string | null; autoReply: boolean; commentsEnabled: boolean; commentAiReply: boolean }
export interface CommentDeps {
  tx<T>(tenantId: string, fn: (c: Client) => Promise<T>): Promise<T>;
  channel(tenantId: string, channelId: string): Promise<CommentChannel & Record<string, any>>;
  connectorOf(ch: any): Connector;
  context(ch: any): ConnectorContext;
}
export interface RuleRow { id: string; name: string; post_id: string | null; keywords: string[]; match_mode: 'contains' | 'exact'; reply_public: string | null; dm_text: string | null; link_url: string | null }

/** Lower-case, no diacritics, one spelling for the Arabic letters people mix (أ إ آ ا, ى ي, ة ه). */
export function norm(s: string): string {
  return s.toLowerCase().normalize('NFKC').replace(/[ً-ٰٟـ]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/\s+/g, ' ').trim();
}
const hasArabic = (s: string) => /[؀-ۿ]/.test(s);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Arabic keywords match inside words (للسعر, بالسعر). Latin keywords match whole words only ("ok" must not match "book"). */
export function keywordMatches(rule: Pick<RuleRow, 'keywords' | 'match_mode'>, text: string): boolean {
  const t = norm(text);
  const bare = t.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return rule.keywords.some((raw) => {
    const k = norm(raw);
    if (!k) return false;
    if (rule.match_mode === 'exact') return bare === k.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
    return hasArabic(k) ? t.includes(k) : new RegExp(`(?<![\\p{L}\\p{N}])${esc(k)}(?![\\p{L}\\p{N}])`, 'u').test(t);
  });
}

export function pickRule(rules: RuleRow[], postId: string | null, text: string): RuleRow | null {
  // A rule tied to this exact post wins over a rule for all posts.
  const ordered = [...rules.filter((r) => r.post_id && r.post_id === postId), ...rules.filter((r) => !r.post_id)];
  return ordered.find((r) => keywordMatches(r, text)) ?? null;
}

export const fillName = (tpl: string, name?: string | null) => tpl.replace(/\{\{\s*name\s*\}\}/gi, (name ?? '').split(/\s+/)[0] ?? '').replace(/\s+([،,!.؟?])/g, '$1').replace(/\s{2,}/g, ' ').trim();
const dmBody = (r: RuleRow, name?: string | null) => [r.dm_text ? fillName(r.dm_text, name) : '', r.link_url ?? ''].filter(Boolean).join('\n\n');

const AI_PER_HOUR = 60;
const oneLine = (e: unknown) => (e instanceof Error ? e.message : 'failed').slice(0, 300);

export class CommentHandler {
  constructor(private readonly app: FastifyInstance, private readonly deps: CommentDeps) {}

  /** Store the comment once. Returns the event id, or null when this comment was already seen. */
  async record(tenantId: string, channelId: string, c: InboundComment): Promise<string | null> {
    return this.deps.tx(tenantId, async (db) => {
      const r = await db.query(
        `INSERT INTO comment_events (tenant_id, channel_id, external_id, post_external_id, author_external_id, author_name, text, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (channel_id, external_id) DO NOTHING RETURNING id`,
        [tenantId, channelId, c.externalId, c.postExternalId, c.authorExternalId, c.authorName ?? null, c.text.slice(0, 2000), c.at],
      );
      return (r.rows[0]?.id as string | undefined) ?? null;
    });
  }

  /** Decide and act. Safe to run twice: a handled event is never handled again; a retry only repeats the failed part. */
  async process(tenantId: string, eventId: string, opts: { retry?: boolean } = {}): Promise<void> {
    const ev = await this.deps.tx(tenantId, async (db) => (await db.query('SELECT * FROM comment_events WHERE id = $1', [eventId])).rows[0]);
    if (!ev) return;
    if (ev.status !== 'received' && !(opts.retry && ['failed', 'partial'].includes(ev.status))) return;
    const ch = await this.deps.channel(tenantId, ev.channel_id);
    const done = (patch: Record<string, unknown>) => this.deps.tx(tenantId, (db) => {
      const keys = Object.keys(patch);
      return db.query(`UPDATE comment_events SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, handled_at = now() WHERE id = $1`, [eventId, ...keys.map((k) => patch[k])]);
    });
    if (!ch.commentsEnabled || !['connected', 'awaiting_approval'].includes(ch.status)) return void (await done({ status: 'skipped', note: 'Comment replies are turned off for this channel.' }));
    if (!/[\p{L}\p{N}]/u.test(ev.text)) return void (await done({ status: 'skipped', note: 'No text to answer (emoji or tag only).' }));

    const connector = this.deps.connectorOf(ch);
    const ctx = this.deps.context(ch);
    const rules = (await this.deps.tx(tenantId, (db) => db.query(`SELECT id, name, post_id, keywords, match_mode, reply_public, dm_text, link_url FROM comment_rules WHERE channel_id = $1 AND active ORDER BY created_at`, [ev.channel_id]))).rows as RuleRow[];
    const rule = ev.rule_id ? rules.find((r) => r.id === ev.rule_id) ?? null : pickRule(rules, ev.post_external_id, ev.text);

    if (rule) {
      // The same person is not answered twice by the same rule under the same post (people comment the keyword again and again).
      if (!opts.retry) {
        const dup = await this.deps.tx(tenantId, (db) => db.query(`SELECT 1 FROM comment_events WHERE channel_id = $1 AND rule_id = $2 AND author_external_id = $3 AND post_external_id IS NOT DISTINCT FROM $4 AND id <> $5 AND status IN ('replied', 'partial') AND created_at > now() - interval '24 hours' LIMIT 1`, [ev.channel_id, rule.id, ev.author_external_id, ev.post_external_id, ev.id]));
        if (dup.rows[0]) return void (await done({ status: 'skipped', rule_id: rule.id, note: 'This person already got this reply under this post in the last 24 hours.' }));
      }
      let pub: string | null = opts.retry && ev.public_status === 'sent' ? 'sent' : null;
      let dm: string | null = opts.retry && ev.dm_status === 'sent' ? 'sent' : null;
      const errors: string[] = [];
      const publicText = rule.reply_public ? fillName(rule.reply_public, ev.author_name) : null;
      if (publicText && pub !== 'sent') {
        if (!connector.replyToComment) pub = 'failed', errors.push('This platform cannot reply to comments.');
        else try { await connector.replyToComment(ctx, ev.external_id, publicText); pub = 'sent'; } catch (e) { pub = 'failed'; errors.push(`Public reply: ${oneLine(e)}`); }
      }
      const dmText = rule.dm_text || rule.link_url ? dmBody(rule, ev.author_name) : null;
      if (dmText && dm !== 'sent') {
        if (!connector.privateReply) dm = 'failed', errors.push('This platform cannot send a private reply.');
        else try { await connector.privateReply(ctx, ev.external_id, dmText); dm = 'sent'; } catch (e) { dm = 'failed'; errors.push(`Private message: ${oneLine(e)}`); }
      }
      const failed = pub === 'failed' || dm === 'failed';
      const any = pub === 'sent' || dm === 'sent';
      await done({ status: failed ? (any ? 'partial' : 'failed') : 'replied', rule_id: rule.id, public_status: pub, dm_status: dm, reply_text: [publicText, dmText].filter(Boolean).join('\n---\n') || null, error: errors.join(' | ') || null });
      return;
    }

    // No rule matched: optional AI answer.
    if (!ch.commentAiReply) return void (await done({ status: 'skipped', note: 'No rule matched and AI replies to comments are off.' }));
    if (!ch.employeeId) return void (await done({ status: 'needs_review', note: 'AI replies are on but no AI employee is assigned to this channel.' }));
    const emp = (await this.deps.tx(tenantId, (db) => db.query(`SELECT status FROM ai_employees WHERE id = $1`, [ch.employeeId]))).rows[0];
    if (emp?.status !== 'active') return void (await done({ status: 'needs_review', note: 'The assigned AI employee is not live yet.' }));
    const used = await this.deps.tx(tenantId, (db) => db.query(`SELECT count(*)::int AS n FROM comment_events WHERE channel_id = $1 AND by_ai AND created_at > now() - interval '1 hour'`, [ev.channel_id]));
    if (used.rows[0].n >= AI_PER_HOUR) return void (await done({ status: 'needs_review', note: `More than ${AI_PER_HOUR} AI comment replies this hour: paused to protect your budget.` }));
    let turn;
    try {
      turn = await runTurn(this.app, { tenantId, employeeId: ch.employeeId, mode: 'live', history: [], message: ev.text, persist: false, surface: 'comment' });
    } catch (e) {
      return void (await done({ status: 'needs_review', by_ai: true, error: oneLine(e) }));
    }
    // Anything the guards replaced (price unknown, hand-off, AI down...) is a signal that a person should look, not a public answer.
    if (turn.handoff || turn.error || turn.findings.some((f) => f.severity === 'block') || turn.decisions.some((d) => d.decision !== 'allowed') || !turn.usedModel) {
      return void (await done({ status: 'needs_review', by_ai: true, note: turn.handoff ? `The AI asked for a person: ${turn.handoff.reason}` : 'The AI was not confident enough to answer in public.', reply_text: turn.modelReply ?? null }));
    }
    const text = turn.reply.slice(0, 480);
    if (!connector.replyToComment) return void (await done({ status: 'failed', by_ai: true, error: 'This platform cannot reply to comments.' }));
    try {
      await connector.replyToComment(ctx, ev.external_id, text);
      await done({ status: 'replied', by_ai: true, public_status: 'sent', reply_text: text });
    } catch (e) {
      await done({ status: 'failed', by_ai: true, public_status: 'failed', reply_text: text, error: `Public reply: ${oneLine(e)}` });
    }
  }
}

export { ChannelError };
