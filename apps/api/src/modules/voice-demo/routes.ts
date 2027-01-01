import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { fitConversation, readModelAnswer } from '../../ai/context.js';
import type { ChatMessage } from '../../ai/types.js';
import { AiError } from '../../ai/types.js';
import { synthesizeSpeech, TtsError } from '../../ai/tts.js';
import { VOICE_WIDGET_SCRIPT } from '../../channels/voice-widget-script.js';
import { withoutTenant } from '../../db/tx.js';
import { pgCode } from '../../shared/errors.js';
import { hashPassword } from '../../shared/security.js';

/**
 * A public, self-contained demo of a voice-controlled sales employee for a web store — and an embeddable widget
 * (`GET /voice-widget.js`) that puts the same employee on ANY website with one script tag. No signup, no tenant
 * dashboard: everything (catalog, prompt, actions) lives in this module so it can be shown today.
 *
 * Speech-to-text runs in the visitor's browser (Web Speech API, free). Speech OUT is real Gemini TTS (see
 * `ai/tts.ts`) — a noticeably better voice than the browser's own, and the reason these routes cost real money per
 * reply and are rate-limited accordingly. These endpoints are deliberately open to any origin (no cookies, no
 * secrets, nothing tenant-specific yet) so the same widget script works when embedded on a third-party site.
 *
 * Phase 2 (for a real customer): move the catalog into `knowledge_items`, reuse `runTurn`'s policy engine for
 * `add_to_cart`, meter TTS like every other AI call, and make the actions apply to the merchant's real platform
 * (Shopify/Salla/WooCommerce/custom) instead of this demo page's in-memory cart.
 */

export interface DemoProduct {
  id: string;
  name: string;
  category: string;
  color: string;
  price: number;
  currency: string;
  sizes: string[];
  image: string;
}

export const DEMO_CATALOG: DemoProduct[] = [
  { id: 'sw-black', name: 'Classic Sweatshirt — Black', category: 'sweatshirt', color: 'black', price: 650, currency: 'EGP', sizes: ['S', 'M', 'L', 'XL', 'XXL'], image: '🖤' },
  { id: 'sw-grey', name: 'Classic Sweatshirt — Grey', category: 'sweatshirt', color: 'grey', price: 650, currency: 'EGP', sizes: ['S', 'M', 'L', 'XL', 'XXL'], image: '🩶' },
  { id: 'hd-navy', name: 'Zip Hoodie — Navy', category: 'hoodie', color: 'navy', price: 850, currency: 'EGP', sizes: ['M', 'L', 'XL', 'XXL'], image: '🔵' },
  { id: 'ts-white', name: 'Essential T-Shirt — White', category: 't-shirt', color: 'white', price: 350, currency: 'EGP', sizes: ['S', 'M', 'L', 'XL'], image: '⚪' },
];

/** Simple weight → size rule, told to the model as a chart (not computed in code) so it reasons the way a sales employee would. */
const SIZE_CHART = `Weight-to-size guide (approximate, adult): under 60kg -> S, 60-75kg -> M, 75-90kg -> L, 90-105kg -> XL, over 105kg -> XXL. Height can shift this by one size; ask if unsure.`;

const ACTIONS = `- search_product {"category"?: string, "color"?: string}: filter/show matching products on screen.
- show_product {"id": string}: open one product's detail view (use the exact id from the catalog).
- select_size {"size": string}: set the size on the currently open product.
- select_color {"id": string}: switch to a different color/variant (use the exact id from the catalog).
- add_to_cart {}: add the currently open product (with its selected size) to the cart. Only do this after the customer clearly confirms, and only once a size is selected.`;

function systemPrompt(): string {
  const catalog = DEMO_CATALOG.map((p) => `- id=${p.id} | ${p.name} | ${p.color} | ${p.price} ${p.currency} | sizes: ${p.sizes.join(', ')}`).join('\n');
  return [
    'You are a friendly voice sales employee inside a demo clothing store website. The customer is talking to you out loud; your replies are read aloud by the browser, so keep them short, natural and spoken (1-2 sentences), never written-style lists.',
    'Reply in the same language and dialect the customer uses (Egyptian Arabic if they write Arabic, unless they clearly use another dialect).',
    `\n## Catalog (the ONLY products that exist)\n${catalog}`,
    `\n## Sizing\n${SIZE_CHART}`,
    '\n## How to behave\nGreet briefly if this is the first message. When the customer wants an item, ask what you still need (e.g. color, weight for sizing) one question at a time. Once you know enough, actually show it with an action — do not just describe it. Never invent a product, color, size or price outside the catalog above. Never say "added to cart" unless you actually emit an add_to_cart action.',
    `\n## Actions you may emit (the page executes these for real)\n${ACTIONS}`,
    '\n## Output format\nReply with ONLY a JSON object: {"reply": "<short spoken reply>", "actions": [{"type": "<action>", "params": {...}}]}. "actions" may be empty. No text outside the JSON.',
  ].join('\n');
}

const ALLOWED_TYPES = new Set(['search_product', 'show_product', 'select_size', 'select_color', 'add_to_cart']);

function sanitizeActions(raw: unknown): Array<{ type: string; params: Record<string, unknown> }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ type: string; params: Record<string, unknown> }> = [];
  for (const a of raw.slice(0, 4)) {
    if (!a || typeof a !== 'object') continue;
    const type = (a as { type?: unknown }).type;
    if (typeof type !== 'string' || !ALLOWED_TYPES.has(type)) continue;
    const params = (a as { params?: unknown }).params;
    const p = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
    if ((type === 'show_product' || type === 'select_color') && !DEMO_CATALOG.some((c) => c.id === p.id)) continue;
    out.push({ type, params: p });
  }
  return out;
}

const historySchema = z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(1000) })).max(12);
const turnSchema = z.object({ history: historySchema.default([]), message: z.string().trim().min(1).max(500) });

/**
 * The demo runs under one fixed tenant, created lazily on first use through the same `auth_signup` path real
 * signups use (there is no direct INSERT grant on `tenants` — only narrow SECURITY DEFINER functions). Idempotent:
 * if the demo account already exists (e.g. after a restart), we just look it up via the platform pool, which is
 * allowed to read any tenant.
 */
let demoTenantId: string | null = null;
const DEMO_EMAIL = 'voice-demo@microagent.internal';

async function demoTenant(app: FastifyInstance): Promise<string> {
  if (demoTenantId) return demoTenantId;
  try {
    const passwordHash = await hashPassword(randomBytes(24).toString('hex'));
    const { rows } = await withoutTenant(app.pools.app, (c) =>
      c.query<{ tenant_id: string }>('SELECT * FROM auth_signup($1, $2, $3, $4, $5)', [
        'Voice Demo Store',
        'voice-demo-store',
        DEMO_EMAIL,
        passwordHash,
        'Voice Demo',
      ]),
    );
    return (demoTenantId = rows[0]!.tenant_id);
  } catch (err) {
    if (pgCode(err) !== '23505') throw err;
    const { rows } = await app.pools.platform.query(`SELECT id FROM tenants WHERE slug = 'voice-demo-store'`);
    if (!rows[0]) throw err;
    return (demoTenantId = rows[0].id as string);
  }
}

const speakSchema = z.object({ text: z.string().trim().min(1).max(600) });

/** Open CORS (any origin): these routes carry no cookies/secrets and must work when embedded on a third-party site. */
function cors(reply: FastifyReply): void {
  reply.header('Access-Control-Allow-Origin', '*').header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS').header('Access-Control-Allow-Headers', 'Content-Type');
}

export async function voiceDemoRoutes(app: FastifyInstance): Promise<void> {
  app.get('/voice-widget.js', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (_req, reply) =>
    reply.header('Content-Type', 'application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('Cross-Origin-Resource-Policy', 'cross-origin').send(VOICE_WIDGET_SCRIPT),
  );

  app.options('/voice-demo/*', async (_req, reply) => { cors(reply); return reply.status(204).send(); });

  app.get('/voice-demo/catalog', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (_req, reply) => {
    cors(reply);
    return { products: DEMO_CATALOG };
  });

  app.post('/voice-demo/turn', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    cors(reply);
    const body = turnSchema.parse(req.body);
    const tenantId = await demoTenant(app);
    const messages: ChatMessage[] = [...body.history, { role: 'user', content: body.message }];
    const fit = fitConversation(systemPrompt(), messages, 4000);
    try {
      const res = await app.ai.complete({ tenantId, purpose: 'agent_reply' }, { model: app.ai.defaultModel, messages: fit.messages, temperature: 0.3, maxTokens: 400, json: true });
      const a = readModelAnswer(res.text);
      if (a.broken || !a.reply) return { reply: 'ممكن تعيد تاني؟ ما سمعتش كويس.', actions: [] };
      return { reply: a.reply, actions: sanitizeActions(a.actions) };
    } catch (err) {
      if (err instanceof AiError) return reply.status(err.aiCode === 'ai_budget_exceeded' ? 429 : 503).send({ error: { code: err.aiCode, message: err.message } });
      throw err;
    }
  });

  // Real, higher-quality speech (Gemini TTS) — costs money per call, so it is rate-limited harder than the text turn.
  app.post('/voice-demo/speak', { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } }, async (req, reply) => {
    cors(reply);
    const { text } = speakSchema.parse(req.body);
    try {
      const { wav } = await synthesizeSpeech(app.config.tts, text);
      return reply.header('Content-Type', 'audio/wav').header('Cache-Control', 'no-store').send(wav);
    } catch (err) {
      if (err instanceof TtsError) {
        const status = err.code === 'tts_not_configured' ? 503 : err.code === 'tts_text_too_long' ? 413 : 502;
        return reply.status(status).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });
}
