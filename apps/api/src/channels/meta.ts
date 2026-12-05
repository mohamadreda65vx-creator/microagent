import { createHmac } from 'node:crypto';
import { safeEqual } from './crypto.js';
import { http, providerBody } from './http.js';
import {
  ChannelError,
  type AttachmentMeta,
  type ChannelType,
  type Connector,
  type ConnectorContext,
  type ConnectResult,
  type HealthResult,
  type OutboundMessage,
  type PostSummary,
  type SendResult,
  type StatusResult,
  type WebhookEvent,
  type WebhookRequest,
} from './types.js';

export interface MetaConfig { appId?: string; appSecret?: string; verifyToken?: string; graphBase: string; version: string }

/**
 * Official Meta integration for Messenger and Instagram (Facebook Login OAuth + Graph API + one app-level webhook).
 *
 * STATUS: PREPARED, NOT VERIFIED AGAINST META. It has been exercised only against a local stand-in of the Graph API.
 * Meta requires, before it works for real customers: a Meta app, the permissions below approved through App Review
 * (Advanced Access) and Business Verification, plus a public HTTPS callback. Until a REAL message from Meta arrives,
 * a channel is never shown as "connected": it stays in "awaiting_approval".
 */
export const META_SCOPES: Record<'messenger' | 'instagram', string[]> = {
  messenger: ['pages_show_list', 'pages_manage_metadata', 'pages_messaging', 'pages_read_engagement'],
  instagram: ['pages_show_list', 'pages_manage_metadata', 'pages_read_engagement', 'instagram_basic', 'instagram_manage_messages'],
};

export interface MetaPage { id: string; name: string; igId?: string; igUsername?: string; token: string }

export class MetaPlatform {
  constructor(readonly cfg: MetaConfig) {}

  get configured(): boolean {
    return !!(this.cfg.appId && this.cfg.appSecret && this.cfg.verifyToken);
  }

  graph(path: string) {
    return `${this.cfg.graphBase}/${this.cfg.version}${path}`;
  }

  need() {
    if (!this.configured) throw new ChannelError('provider_not_configured', 'Meta is not configured on this server. Set META_APP_ID, META_APP_SECRET and META_VERIFY_TOKEN after creating a Meta app.', { status: 503 });
    return { appId: this.cfg.appId!, appSecret: this.cfg.appSecret!, verifyToken: this.cfg.verifyToken! };
  }

  oauthUrl(type: 'messenger' | 'instagram', redirectUri: string, state: string): string {
    const { appId } = this.need();
    const q = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, state, response_type: 'code', scope: META_SCOPES[type].join(',') });
    return `https://www.facebook.com/${this.cfg.version}/dialog/oauth?${q}`;
  }

  /** code -> long-lived user token -> the Pages the user manages (with their page tokens). */
  async pagesFromCode(code: string, redirectUri: string): Promise<MetaPage[]> {
    const { appId, appSecret } = this.need();
    const secrets = [appSecret, code];
    const short = await this.guard(() => http<{ access_token: string }>(`${this.graph('/oauth/access_token')}?${new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code })}`, { secrets }));
    const long = await this.guard(() => http<{ access_token: string }>(`${this.graph('/oauth/access_token')}?${new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: short.data.access_token })}`, { secrets: [...secrets, short.data.access_token] }));
    const userToken = long.data.access_token;
    const r = await this.guard(() => http<{ data: Array<{ id: string; name: string; access_token: string; instagram_business_account?: { id: string; username?: string } }> }>(`${this.graph('/me/accounts')}?${new URLSearchParams({ fields: 'id,name,access_token,instagram_business_account{id,username}', limit: '50' })}`, { headers: { authorization: `Bearer ${userToken}` }, secrets: [userToken] }));
    return (r.data.data ?? []).map((p) => ({ id: p.id, name: p.name, token: p.access_token, igId: p.instagram_business_account?.id, igUsername: p.instagram_business_account?.username }));
  }

  /**
   * "Own app" mode (like n8n): the customer brings their own Meta app (App ID + App Secret) and a Page access token.
   * Because the customer owns the app and administers the Page, Meta needs no App Review for it.
   * We validate the token against the app, check the permissions, and register this channel's webhook on THEIR app.
   */
  async inspectOwnApp(type: 'messenger' | 'instagram', appId: string, appSecret: string, pageToken: string): Promise<{ pageId: string; pageName: string; igId?: string; igUsername?: string; neverExpires: boolean; expiresAt: number | null }> {
    const secrets = [appSecret, pageToken];
    const appToken = `${appId}|${appSecret}`;
    const dbg = await this.guard(() => http<{ data?: { app_id?: string; type?: string; is_valid?: boolean; expires_at?: number; scopes?: string[]; profile_id?: string; error?: { message?: string } } }>(`${this.graph('/debug_token')}?${new URLSearchParams({ input_token: pageToken, access_token: appToken })}`, { secrets: [...secrets, appToken] }).catch((e) => { throw mapOwnAppError(e); }));
    const d = dbg.data.data;
    if (!d) throw new ChannelError('invalid_token', 'Meta did not recognise this token.', { status: 400, retryable: false });
    if (String(d.app_id) !== appId) throw new ChannelError('token_other_app', 'This token was created by a different Meta app than the App ID you entered. Generate the token from the same app.', { status: 400, retryable: false });
    if (!d.is_valid) throw new ChannelError('invalid_token', d.error?.message ?? 'This access token is not valid (expired or revoked). Generate a new one.', { status: 400, retryable: false });
    if (d.type !== 'PAGE') throw new ChannelError('not_a_page_token', 'This is a User token, not a Page token. Use the Page Access Token of the Facebook Page (see the guide, step “Get the Page token”).', { status: 400, retryable: false });
    const need = type === 'instagram' ? ['pages_messaging', 'pages_manage_metadata', 'instagram_basic', 'instagram_manage_messages'] : ['pages_messaging', 'pages_manage_metadata'];
    if (Array.isArray(d.scopes) && d.scopes.length) {
      const missing = need.filter((x) => !d.scopes!.includes(x));
      if (missing.length) throw new ChannelError('missing_permissions', `The token is missing these permissions: ${missing.join(', ')}. Generate the token again and tick them.`, { status: 400, retryable: false });
    }
    const pageId = String(d.profile_id ?? '');
    if (!pageId) throw new ChannelError('not_a_page_token', 'Could not read the Page id from this token.', { status: 400, retryable: false });
    const page = await this.guard(() => http<{ id: string; name?: string; instagram_business_account?: { id: string; username?: string } }>(`${this.graph(`/${pageId}`)}?${new URLSearchParams({ fields: 'id,name,instagram_business_account{id,username}' })}`, { headers: { authorization: `Bearer ${pageToken}` }, secrets }));
    const exp = d.expires_at && d.expires_at > 0 ? d.expires_at : null;
    return { pageId, pageName: page.data.name ?? pageId, igId: page.data.instagram_business_account?.id, igUsername: page.data.instagram_business_account?.username, neverExpires: !exp, expiresAt: exp };
  }

  /** Point the customer's app webhook at this channel and let Meta verify it (our GET handler answers the challenge). */
  async registerOwnAppWebhook(type: 'messenger' | 'instagram', appId: string, appSecret: string, callbackUrl: string, verifyToken: string, withComments = false): Promise<void> {
    const appToken = `${appId}|${appSecret}`;
    const q = new URLSearchParams({
      object: type === 'instagram' ? 'instagram' : 'page',
      callback_url: callbackUrl,
      verify_token: verifyToken,
      fields: (type === 'instagram' ? 'messages,messaging_postbacks,message_reactions' : 'messages,messaging_postbacks,message_deliveries,message_reads') + (withComments ? (type === 'instagram' ? ',comments' : ',feed') : ''),
      access_token: appToken,
    });
    await this.guard(() => http(`${this.graph(`/${appId}/subscriptions`)}?${q}`, { method: 'POST', secrets: [appSecret, appToken, verifyToken] }).catch((e) => { throw mapOwnAppError(e); }));
  }

  verifySignatureWith(secret: string, rawBody: Buffer, header: string | undefined): boolean {
    const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
    return safeEqual(header, expected);
  }

  async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw mapGraphError(e);
    }
  }

  /** Meta signs every webhook POST with the APP secret: X-Hub-Signature-256 = sha256=HMAC(rawBody). */
  verifySignature(rawBody: Buffer, header: string | undefined): boolean {
    const { appSecret } = this.need();
    const expected = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
    return safeEqual(header, expected);
  }
}

/** Friendlier messages for the "own app" setup mistakes people actually make. */
function mapOwnAppError(e: unknown): unknown {
  if (!(e instanceof ChannelError)) return e;
  const err = (providerBody(e) as { error?: { code?: number; message?: string } } | undefined)?.error;
  if (!err) return e;
  if (err.code === 190 || err.code === 101) return new ChannelError('invalid_app_credentials', 'Meta rejected the App ID / App Secret. Re-copy them from App settings → Basic (the secret is hidden until you click Show).', { status: 400, retryable: false });
  if (err.code === 100) return new ChannelError('app_setup_problem', `Meta refused the webhook setup: ${err.message ?? ''} Check that the app is in Live/Development mode, has the Messenger product added, and the Page is yours.`, { status: 400, retryable: false });
  return e;
}

function mapGraphError(e: unknown): unknown {
  if (!(e instanceof ChannelError)) return e;
  const err = (providerBody(e) as { error?: { code?: number; error_subcode?: number; message?: string } } | undefined)?.error;
  if (!err) return e;
  const msg = err.message ?? e.message;
  if (err.code === 190) return new ChannelError('auth_expired', 'Meta says the access token is no longer valid. Reconnect the page.', { retryable: false, status: 401 });
  if (err.code === 551 || err.code === 10 || err.error_subcode === 2018278) return new ChannelError('outside_messaging_window', 'Meta only allows replying within 24 hours of the customer’s last message.', { retryable: false });
  if ([4, 17, 32, 613].includes(err.code ?? 0)) return new ChannelError('rate_limited', `Meta rate limit: ${msg}`, { retryable: true });
  if (err.code === 2 || err.code === 1) return new ChannelError('provider_temporary', `Meta temporary error: ${msg}`, { retryable: true });
  if (err.code === 200 || err.code === 299) return new ChannelError('permission_denied', `Meta denied the permission: ${msg}`, { retryable: false });
  if (err.code === 100) return new ChannelError('recipient_not_found', `Meta could not find that recipient: ${msg}`, { retryable: false });
  return new ChannelError(`meta_${err.code ?? 'error'}`, msg, { retryable: e.retryable });
}

export class MetaConnector implements Connector {
  readonly provider = 'meta' as const;
  readonly available = true;
  readonly capabilities = { sendFiles: true, deliveryStatus: true, replyWindowHours: 24, maxTextLength: 1900 };

  constructor(readonly type: Extract<ChannelType, 'messenger' | 'instagram'>, private readonly platform: MetaPlatform) {}

  /** `input` = { pageId, pageToken, igId? } chosen after OAuth. Subscribes the Page to our app's webhook. */
  async connect(input: Record<string, string>, ctx: ConnectorContext): Promise<ConnectResult> {
    if (input.appId) return this.connectOwnApp(input, ctx);
    this.platform.need();
    const pageId = input.pageId;
    const token = input.pageToken;
    if (!pageId || !token) throw new ChannelError('invalid_input', 'Missing page', { status: 400 });
    const account = this.type === 'instagram' ? input.igId : pageId;
    if (!account) throw new ChannelError('no_instagram_account', 'This Facebook Page has no Instagram professional account linked.', { status: 400 });
    await this.platform.guard(() =>
      http(this.platform.graph(`/${pageId}/subscribed_apps`), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        json: { subscribed_fields: ['messages', 'messaging_postbacks', 'message_deliveries', 'message_reads'].join(',') },
        secrets: [token],
      }),
    );
    return {
      status: 'awaiting_approval',
      creds: { pageId, pageToken: token },
      externalAccountId: account,
      config: { pageName: input.pageName ?? null, igUsername: input.igUsername ?? null, verified: false },
      message: 'Connected to Meta. It is NOT verified yet: it becomes active when the first real message arrives (Meta app review is required for customers outside your team).',
    };
  }

  /** input = { appId, appSecret, pageToken, verifyToken } (verifyToken is derived by the server per channel). */
  private async connectOwnApp(input: Record<string, string>, ctx: ConnectorContext): Promise<ConnectResult> {
    const appId = (input.appId ?? '').trim();
    const appSecret = (input.appSecret ?? '').trim();
    const pageToken = (input.pageToken ?? '').trim();
    const verifyToken = input.verifyToken;
    if (!/^\d{6,24}$/.test(appId)) throw new ChannelError('invalid_input', 'App ID must be the numeric id from App settings → Basic.', { status: 400 });
    if (appSecret.length < 16 || pageToken.length < 20 || !verifyToken) throw new ChannelError('invalid_input', 'Enter the App Secret and the Page Access Token.', { status: 400 });
    const info = await this.platform.inspectOwnApp(this.type, appId, appSecret, pageToken);
    const account = this.type === 'instagram' ? info.igId : info.pageId;
    if (!account) throw new ChannelError('no_instagram_account', 'This Facebook Page has no Instagram professional account linked.', { status: 400 });
    // 1) the app-level callback (Meta calls our GET handler to verify it) 2) subscribe the Page to the app.
    await this.platform.registerOwnAppWebhook(this.type, appId, appSecret, ctx.webhookUrl, verifyToken);
    await this.platform.guard(() =>
      http(this.platform.graph(`/${info.pageId}/subscribed_apps`), {
        method: 'POST',
        headers: { authorization: `Bearer ${pageToken}` },
        json: { subscribed_fields: ['messages', 'messaging_postbacks', 'message_deliveries', 'message_reads'].join(',') },
        secrets: [pageToken],
      }),
    );
    return {
      status: 'connected',
      creds: { pageId: info.pageId, pageToken, appId, appSecret, verifyToken },
      externalAccountId: account,
      config: { mode: 'own_app', appId, pageName: info.pageName, igUsername: info.igUsername ?? null, verified: true, tokenNeverExpires: info.neverExpires, tokenExpiresAt: info.expiresAt },
      message: info.neverExpires ? 'Connected. Send a message to the Page from another account to test it.' : 'Connected, but this token expires. Use a long-lived Page token so the connection does not stop (see the guide).',
    };
  }

  async disconnect(ctx: ConnectorContext): Promise<void> {
    const { pageId, pageToken } = ctx.creds;
    if (!pageId || !pageToken) return;
    await this.platform
      .guard(() => http(this.platform.graph(`/${pageId}/subscribed_apps`), { method: 'DELETE', headers: { authorization: `Bearer ${pageToken}` }, secrets: [pageToken] }))
      .catch(() => undefined);
  }

  async status(ctx: ConnectorContext): Promise<StatusResult> {
    const h = await this.health(ctx);
    return { state: h.status === 'down' ? 'disconnected' : 'connected', detail: h.detail };
  }

  async health(ctx: ConnectorContext): Promise<HealthResult> {
    const token = ctx.creds.pageToken;
    if (!token) return { status: 'down', detail: 'No page token', needsReconnect: true };
    try {
      await this.platform.guard(() => http(this.platform.graph('/me'), { headers: { authorization: `Bearer ${token}` }, secrets: [token] }));
      return { status: 'healthy' };
    } catch (e) {
      const code = (e as ChannelError).code;
      return { status: 'down', detail: (e as Error).message, needsReconnect: code === 'auth_expired' };
    }
  }

  /** The signature was already verified for the whole request by the webhook route; `req.body` here is ONE entry. */
  async parseWebhook(_ctx: ConnectorContext, req: WebhookRequest): Promise<WebhookEvent[]> {
    // Own-app channels: this app's secret signs the request (shared-app requests were already verified by the route).
    if (_ctx.creds.appSecret) {
      const sig = req.headers['x-hub-signature-256'];
      if (!this.platform.verifySignatureWith(_ctx.creds.appSecret, req.rawBody, Array.isArray(sig) ? sig[0] : sig)) throw new ChannelError('invalid_signature', 'Bad signature', { status: 401, retryable: false });
    }
    const body = req.body as { entry?: Array<{ id?: string; messaging?: any[]; changes?: any[] }> } | undefined;
    const events: WebhookEvent[] = [];
    for (const entry of body?.entry ?? []) {
      for (const ch of entry.changes ?? []) {
        const c = this.parseComment(_ctx, ch);
        if (c) events.push(c);
      }
      for (const ev of entry.messaging ?? []) {
        const sender = String(ev.sender?.id ?? '');
        if (ev.message) {
          const m = ev.message;
          if (m.is_echo) { events.push({ kind: 'ignored', reason: 'echo of our own message' }); continue; }
          if (!sender || !m.mid) { events.push({ kind: 'ignored', reason: 'message without sender or id' }); continue; }
          const atts: AttachmentMeta[] = (m.attachments ?? []).map((a: any): AttachmentMeta => ({
            kind: a.type === 'image' ? 'image' : a.type === 'video' ? 'video' : a.type === 'audio' ? 'audio' : a.type === 'file' ? 'document' : 'other',
            ref: a.payload?.url,
          }));
          const text = String(m.text ?? '').trim();
          events.push({
            kind: 'message',
            message: { externalId: String(m.mid), contactExternalId: sender, text: text || (atts.length ? '' : '[unsupported message type]'), attachments: atts.length || text ? atts : [{ kind: 'other' }], at: new Date(Number(ev.timestamp) || Date.now()) },
          });
        } else if (ev.delivery?.mids) {
          for (const mid of ev.delivery.mids) events.push({ kind: 'status', externalId: String(mid), status: 'delivered' });
        } else if (ev.read) {
          if (ev.read.mid) events.push({ kind: 'status', externalId: String(ev.read.mid), status: 'read' });
          else if (ev.read.watermark && sender) events.push({ kind: 'read_until', contactExternalId: sender, at: new Date(Number(ev.read.watermark)) });
        } else events.push({ kind: 'ignored', reason: 'event type not used' });
      }
    }
    return events.length ? events : [{ kind: 'ignored', reason: 'no messaging events' }];
  }

  /** Facebook: field "feed" (item comment, verb add). Instagram: field "comments". Replies to comments and our own comments are ignored. */
  private parseComment(ctx: ConnectorContext, change: { field?: string; value?: any }): WebhookEvent | null {
    const v = change.value ?? {};
    const own = new Set([ctx.creds.pageId, ctx.channel.externalAccountId].filter(Boolean).map(String));
    if (this.type === 'messenger' && change.field === 'feed') {
      if (v.item !== 'comment') return null;
      if (v.verb !== 'add') return { kind: 'ignored', reason: `comment ${String(v.verb ?? 'event')} not used` };
      const from = String(v.from?.id ?? '');
      if (!v.comment_id || !from) return { kind: 'ignored', reason: 'comment without id or author' };
      if (own.has(from)) return { kind: 'ignored', reason: 'our own comment' };
      if (v.parent_id && String(v.parent_id) !== String(v.post_id)) return { kind: 'ignored', reason: 'reply to another comment' };
      return { kind: 'comment', comment: { externalId: String(v.comment_id), postExternalId: v.post_id ? String(v.post_id) : null, authorExternalId: from, authorName: v.from?.name ? String(v.from.name) : undefined, text: String(v.message ?? '').trim(), at: new Date(Number(v.created_time) * 1000 || Date.now()) } };
    }
    if (this.type === 'instagram' && change.field === 'comments') {
      const from = String(v.from?.id ?? '');
      if (!v.id || !from) return { kind: 'ignored', reason: 'comment without id or author' };
      if (own.has(from)) return { kind: 'ignored', reason: 'our own comment' };
      if (v.parent_id) return { kind: 'ignored', reason: 'reply to another comment' };
      return { kind: 'comment', comment: { externalId: String(v.id), postExternalId: v.media?.id ? String(v.media.id) : null, authorExternalId: from, authorName: v.from?.username ? String(v.from.username) : undefined, text: String(v.text ?? '').trim(), at: new Date() } };
    }
    return null;
  }

  /**
   * Comments arrive through extra webhook fields. They are switched on ONLY when the business enables them, so a missing
   * permission can never break the normal chat connection. Own-app channels re-register their own callback with the extra field.
   */
  async enableComments(ctx: ConnectorContext): Promise<void> {
    const { pageId, pageToken, appId, appSecret, verifyToken } = ctx.creds;
    if (!pageId || !pageToken) throw new ChannelError('not_connected', 'This channel has no page token', { status: 400 });
    const missing = (e: unknown) => {
      const code = (providerBody(e) as { error?: { code?: number } } | undefined)?.error?.code;
      if (code === 10 || code === 200 || code === 299 || code === 190 || code === 100) throw new ChannelError('missing_permission', this.type === 'instagram' ? 'Meta did not allow comment access. Generate the token again with instagram_manage_comments and instagram_manage_messages, then reconnect.' : 'Meta did not allow comment access. Generate the Page token again with pages_manage_engagement, pages_read_user_content and pages_messaging, then reconnect.', { status: 400, retryable: false });
      throw e;
    };
    if (appId && appSecret && verifyToken) {
      await this.platform.registerOwnAppWebhook(this.type, appId, appSecret, ctx.webhookUrl, verifyToken, true).catch((e) => { throw e; });
    }
    if (this.type === 'messenger') {
      await this.platform.guard(() => http(this.platform.graph(`/${pageId}/subscribed_apps`), { method: 'POST', headers: { authorization: `Bearer ${pageToken}` }, json: { subscribed_fields: ['messages', 'messaging_postbacks', 'message_deliveries', 'message_reads', 'feed'].join(',') }, secrets: [pageToken] }).catch(missing));
    }
  }

  async replyToComment(ctx: ConnectorContext, commentId: string, text: string): Promise<SendResult> {
    const { pageToken } = ctx.creds;
    if (!pageToken) throw new ChannelError('not_connected', 'This channel has no page token');
    const path = this.type === 'instagram' ? `/${commentId}/replies` : `/${commentId}/comments`;
    const r = await this.platform.guard(() => http<{ id?: string }>(this.platform.graph(path), { method: 'POST', headers: { authorization: `Bearer ${pageToken}` }, json: { message: text }, secrets: [pageToken] }));
    return { externalId: r.data?.id ?? null };
  }

  async privateReply(ctx: ConnectorContext, commentId: string, text: string): Promise<SendResult> {
    const { pageId, pageToken } = ctx.creds;
    if (!pageId || !pageToken) throw new ChannelError('not_connected', 'This channel has no page token');
    const r = await this.platform.guard(() => http<{ message_id?: string }>(this.platform.graph(`/${this.type === 'instagram' ? ctx.channel.externalAccountId : pageId}/messages`), { method: 'POST', headers: { authorization: `Bearer ${pageToken}` }, json: { recipient: { comment_id: commentId }, message: { text } }, secrets: [pageToken] })).catch((e) => {
      // The 24-hour chat-window wording does not apply here: a comment gets ONE private message, within 7 days.
      if (e instanceof ChannelError && (e.code === 'outside_messaging_window' || e.code === 'recipient_not_found')) throw new ChannelError('private_reply_refused', 'Meta refused the private message. A comment can receive only one private message, within 7 days of the comment.', { retryable: false });
      throw e;
    });
    return { externalId: r.data?.message_id ?? null };
  }

  async send(ctx: ConnectorContext, out: OutboundMessage): Promise<SendResult> {
    const { pageId, pageToken } = ctx.creds;
    if (!pageId || !pageToken) throw new ChannelError('not_connected', 'This channel has no page token');
    const guarded = <T>(fn: () => Promise<T>) => this.platform.guard(fn);
    let lastId: string | null = null;
    // Files first would delay the answer; text first means the customer always gets the words even if a file is refused.
    if (out.text.trim() || !out.files.length) {
      const r = await guarded(() =>
        http<{ message_id?: string }>(this.platform.graph(`/${pageId}/messages`), {
          method: 'POST',
          headers: { authorization: `Bearer ${pageToken}` },
          json: { recipient: { id: out.contactExternalId }, messaging_type: 'RESPONSE', message: { text: out.text } },
          secrets: [pageToken],
        }),
      );
      lastId = r.data?.message_id ?? null;
    }
    for (const f of out.files) {
      const type = f.kind === 'image' ? 'image' : f.kind === 'video' ? 'video' : f.kind === 'audio' ? 'audio' : 'file';
      if (this.type === 'instagram' && type === 'file') throw new ChannelError('attachments_not_supported', 'Instagram only accepts images, videos and audio files.', { retryable: false });
      const form = new FormData();
      form.set('recipient', JSON.stringify({ id: out.contactExternalId }));
      form.set('messaging_type', 'RESPONSE');
      form.set('message', JSON.stringify({ attachment: { type, payload: { is_reusable: false } } }));
      form.set('filedata', new Blob([new Uint8Array(f.data)], { type: f.mime }), f.name);
      const r = await guarded(() => http<{ message_id?: string }>(this.platform.graph(`/${pageId}/messages`), { method: 'POST', headers: { authorization: `Bearer ${pageToken}` }, form, timeoutMs: 30_000, secrets: [pageToken] }));
      lastId = r.data?.message_id ?? lastId;
    }
    return { externalId: lastId };
  }

  async listPosts(ctx: ConnectorContext, limit: number): Promise<PostSummary[]> {
    const { pageId, pageToken } = ctx.creds;
    if (!pageToken || !pageId) throw new ChannelError('not_connected', 'This channel has no page token');
    const igId = ctx.channel.externalAccountId;
    const first = this.type === 'instagram'
      ? `${this.platform.graph(`/${igId}/media`)}?${new URLSearchParams({ fields: 'id,caption,timestamp,permalink', limit: String(Math.min(limit, 50)) })}`
      : `${this.platform.graph(`/${pageId}/published_posts`)}?${new URLSearchParams({ fields: 'id,message,created_time,permalink_url', limit: String(Math.min(limit, 50)) })}`;
    const out: PostSummary[] = [];
    let url: string | undefined = first;
    for (let page = 0; url && out.length < limit && page < 6; page++) {
      const u: string = url;
      const r: { data: { data?: Array<{ id?: string; message?: string; caption?: string; created_time?: string; timestamp?: string; permalink_url?: string; permalink?: string }>; paging?: { next?: string } } } = await this.platform
        .guard(() => http(u, { headers: { authorization: `Bearer ${pageToken}` }, secrets: [pageToken] }).catch((e) => {
          const code = (providerBody(e) as { error?: { code?: number } } | undefined)?.error?.code;
          if (code === 10 || code === 200 || code === 299 || code === 100) throw new ChannelError('missing_permission', this.type === 'instagram' ? 'Meta did not allow reading the posts. The token needs the instagram_basic permission.' : 'Meta did not allow reading the posts. The token needs the pages_read_engagement permission (add it when you generate the Page token).', { status: 400, retryable: false });
          throw e;
        }));
      for (const p of r.data.data ?? []) {
        const text = String(p.message ?? p.caption ?? '').trim();
        if (text && p.id) out.push({ id: String(p.id), text, url: p.permalink_url ?? p.permalink ?? null, at: p.created_time || p.timestamp ? new Date(String(p.created_time ?? p.timestamp)) : null });
      }
      url = r.data.paging?.next && r.data.paging.next.startsWith('https://') ? r.data.paging.next : undefined;
    }
    return out.slice(0, limit);
  }

  async profile(ctx: ConnectorContext, id: string): Promise<{ name?: string }> {
    const token = ctx.creds.pageToken;
    if (!token) return {};
    try {
      const r = await this.platform.guard(() => http<{ name?: string; first_name?: string; last_name?: string; username?: string }>(`${this.platform.graph(`/${id}`)}?fields=${this.type === 'instagram' ? 'name,username' : 'name'}`, { headers: { authorization: `Bearer ${token}` }, secrets: [token] }));
      return { name: r.data.name ?? r.data.username };
    } catch {
      return {};
    }
  }
}
