import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../../agent/employee.js';
import { AppError, notFound } from '../../shared/errors.js';

export const MEDIA_MAX_BYTES = 5 * 1024 * 1024; // matches the chat file limit
const MAX_ASSETS = 200;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;

const idParam = z.object({ id: z.uuid() });
const COLS = `id, employee_id AS "employeeId", name, description, filename, mime, size, created_at AS "createdAt"`;

/** Decide the real type from the bytes (the browser-supplied type is not trusted). */
export function sniffMime(b: Buffer, filename: string): string | null {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp' && ext === 'mp4') return 'video/mp4';
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b) {
    if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (ext === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (ext === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
  if ((ext === 'txt' || ext === 'csv') && !b.includes(0)) return ext === 'csv' ? 'text/csv' : 'text/plain';
  return null;
}

export async function mediaRoutes(app: FastifyInstance): Promise<void> {
  await app.register(multipart, { limits: { fileSize: MEDIA_MAX_BYTES, files: 1, fields: 5 } });
  const read = [app.authenticate, app.requirePermission('knowledge:read')];
  const write = [app.authenticate, app.requirePermission('knowledge:write')];

  app.get('/media', { preHandler: read }, async (req) => {
    const { rows } = await app.tenantTx(req, (c) => c.query(`SELECT ${COLS} FROM media_assets ORDER BY created_at DESC LIMIT 300`));
    const total = rows.reduce((s: number, r: { size: number }) => s + r.size, 0);
    return { items: rows, usedBytes: total, maxBytes: MAX_TOTAL_BYTES, maxFileBytes: MEDIA_MAX_BYTES, maxFiles: MAX_ASSETS };
  });

  app.post('/media', { preHandler: write }, async (req, reply) => {
    const file = await req.file();
    if (!file) throw new AppError(400, 'file_required', 'Choose a file to upload');
    const field = (k: string): string => { const v = file.fields[k] as { value?: unknown } | undefined; return typeof v?.value === 'string' ? v.value : ''; };
    const meta = z.object({
      name: z.string().trim().max(120),
      description: z.string().trim().max(1000),
      employeeId: z.union([z.uuid(), z.literal('')]),
    }).parse({ name: field('name'), description: field('description'), employeeId: field('employeeId') });
    const data = await file.toBuffer(); // throws 413 on files over the limit
    if (file.file.truncated) throw new AppError(413, 'file_too_large', 'The file is larger than 5 MB');
    const filename = (file.filename || 'file').replace(/[\\/\0]/g, '_').slice(0, 200);
    const mime = sniffMime(data, filename);
    if (!mime) throw new AppError(400, 'file_type_not_allowed', 'Allowed: JPG, PNG, WebP, GIF, PDF, DOCX, XLSX, PPTX, TXT, CSV, MP4');
    const name = (meta.name || filename.replace(/\.[^.]+$/, '')).slice(0, 120) || 'File';
    const row = await app.tenantTx(req, async (c) => {
      const used = (await c.query(`SELECT count(*)::int AS n, COALESCE(sum(size), 0)::bigint AS bytes FROM media_assets`)).rows[0];
      if (used.n >= MAX_ASSETS) throw new AppError(409, 'media_limit', `You can keep up to ${MAX_ASSETS} files. Delete some first.`);
      if (Number(used.bytes) + data.length > MAX_TOTAL_BYTES) throw new AppError(409, 'media_quota', 'Your file storage is full. Delete some files first.');
      if (meta.employeeId) {
        const e = await c.query('SELECT 1 FROM ai_employees WHERE id = $1', [meta.employeeId]);
        if (!e.rowCount) throw new AppError(400, 'employee_not_found', 'That AI employee does not exist');
      }
      const r = await c.query(
        `INSERT INTO media_assets (tenant_id, employee_id, name, description, filename, mime, size, data, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${COLS}`,
        [req.auth!.tenantId, meta.employeeId || null, name, meta.description, filename, mime, data.length, data, req.auth!.userId],
      );
      await audit(c, req.auth!.tenantId!, req.auth!.userId, 'media.uploaded', 'media_asset', r.rows[0].id, { mime, size: data.length });
      return r.rows[0];
    });
    return reply.status(201).send(row);
  });

  app.patch('/media/:id', { preHandler: write }, async (req) => {
    const { id } = idParam.parse(req.params);
    const b = z.object({ name: z.string().trim().min(1).max(120), description: z.string().trim().max(1000), employeeId: z.uuid().nullable() }).partial().refine((v) => Object.keys(v).length > 0).parse(req.body);
    const row = await app.tenantTx(req, async (c) => {
      if (b.employeeId) {
        const e = await c.query('SELECT 1 FROM ai_employees WHERE id = $1', [b.employeeId]);
        if (!e.rowCount) throw new AppError(400, 'employee_not_found', 'That AI employee does not exist');
      }
      const r = await c.query(
        `UPDATE media_assets SET name = COALESCE($2, name), description = COALESCE($3, description), employee_id = CASE WHEN $4 THEN $5::uuid ELSE employee_id END WHERE id = $1 RETURNING ${COLS}`,
        [id, b.name ?? null, b.description ?? null, 'employeeId' in b, b.employeeId ?? null],
      );
      return r.rows[0];
    });
    if (!row) throw notFound('File not found');
    return row;
  });

  app.delete('/media/:id', { preHandler: write }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const n = await app.tenantTx(req, async (c) => {
      const r = await c.query('DELETE FROM media_assets WHERE id = $1', [id]);
      if (r.rowCount) await audit(c, req.auth!.tenantId!, req.auth!.userId, 'media.deleted', 'media_asset', id);
      return r.rowCount ?? 0;
    });
    if (!n) throw notFound('File not found');
    return reply.status(204).send();
  });

  /** Preview/download for signed-in staff only. Served as an attachment unless it is an image, and never sniffed. */
  app.get('/media/:id/file', { preHandler: read }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const row = (await app.tenantTx(req, (c) => c.query('SELECT filename, mime, data FROM media_assets WHERE id = $1', [id]))).rows[0];
    if (!row) throw notFound('File not found');
    const inline = row.mime.startsWith('image/');
    return reply
      .header('content-type', row.mime)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.filename)}`)
      .send(row.data);
  });
}
