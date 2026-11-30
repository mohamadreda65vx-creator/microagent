import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isPrivateIp } from '../discovery/fetcher.js';

export interface SafeRequest { url: string; method: string; headers: Array<{ name: string; value: string }>; body: string | null; timeoutMs: number; allowPrivate: boolean }
export interface SafeResponse { status: number; text: string; json: unknown | null }

const MAX_BYTES = 256 * 1024;

/**
 * Outbound HTTP for workflows. The server must not become a doorway into private networks (SSRF): http/https only,
 * no credentials in the address, the DNS answer is checked when connecting (no DNS-rebinding), redirects are NOT followed
 * (a 3xx is returned as a failure), the answer is capped at 256 KB and the wait at the configured time.
 */
export async function safeRequest(o: SafeRequest): Promise<SafeResponse> {
  let url: URL;
  try { url = new URL(o.url); } catch { throw new Error('That is not a valid web address.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http and https addresses are allowed.');
  if (url.username || url.password) throw new Error('Put keys in the headers, not in the address.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!o.allowPrivate && net.isIP(host) && isPrivateIp(host)) throw new Error('That address is not allowed (private network).');
  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, { all: true }, (err, addrs) => {
      if (err) return (cb as (e: Error | null, ...r: unknown[]) => void)(err);
      if (!o.allowPrivate && addrs.some((a) => isPrivateIp(a.address))) return (cb as (e: Error | null) => void)(new Error('That address is not allowed (private network).'));
      if ((options as { all?: boolean }).all) return (cb as (e: null, a: unknown) => void)(null, addrs);
      return (cb as (e: null, a: string, f: number) => void)(null, addrs[0]!.address, addrs[0]!.family);
    });
  };
  const headers: Record<string, string> = { 'user-agent': 'MicroAgentWorkflow/1.0', accept: 'application/json, text/plain;q=0.9, */*;q=0.5' };
  for (const h of o.headers) if (!/^(host|content-length|connection|transfer-encoding)$/i.test(h.name)) headers[h.name.toLowerCase()] = h.value;
  const payload = o.body !== null ? Buffer.from(o.body, 'utf8') : null;
  if (payload) { headers['content-length'] = String(payload.length); if (!headers['content-type']) headers['content-type'] = /^\s*[[{]/.test(o.body!) ? 'application/json' : 'text/plain; charset=utf-8'; }

  const res = await new Promise<{ status: number; type: string; body: Buffer }>((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method: o.method, lookup, headers, timeout: o.timeoutMs }, (r) => {
      const chunks: Buffer[] = []; let size = 0;
      r.on('data', (d: Buffer) => { size += d.length; if (size > MAX_BYTES) { req.destroy(new Error('The answer is larger than 256 KB.')); return; } chunks.push(d); });
      r.on('end', () => resolve({ status: r.statusCode ?? 0, type: String(r.headers['content-type'] ?? ''), body: Buffer.concat(chunks) }));
      r.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('The server took too long to answer.')));
    req.on('error', (e) => reject(e instanceof Error && /allowed|256 KB|too long/.test(e.message) ? e : new Error(`Could not reach the server (${(e as NodeJS.ErrnoException).code ?? 'network error'}).`)));
    if (payload) req.write(payload);
    req.end();
  });
  const text = res.body.toString('utf8');
  let json: unknown | null = null;
  if (/json/i.test(res.type) || /^\s*[[{]/.test(text)) { try { json = JSON.parse(text); } catch { json = null; } }
  return { status: res.status, text: text.slice(0, 20000), json };
}
