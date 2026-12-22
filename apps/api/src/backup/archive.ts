import { createGzip, createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Readable, PassThrough } from 'node:stream';
import pg from 'pg';

/**
 * Full-data backup without pg_dump (works on any host, including the Railway container).
 * File = gzip of newline-delimited JSON:  {"t":"manifest",…}  {"t":"table",name,columns}  {"t":"rows",table,rows:[…]}  {"t":"end"}
 * Rows are exported with to_jsonb() and re-imported with jsonb_populate_recordset(), so every column type (jsonb, bytea,
 * timestamptz, arrays, citext, numeric) round-trips exactly. The schema is NOT in the file: restore first runs the
 * migrations on the empty target database, then loads the rows.
 */
export const BACKUP_FORMAT = 1;
const BATCH = 500;
const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

export interface BackupManifest { format: number; createdAt: string; migrations: string[]; tables: Record<string, number> }

async function listTables(c: pg.Client): Promise<string[]> {
  const { rows } = await c.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations' ORDER BY table_name`);
  return rows.map((r) => r.table_name as string);
}

/** Streams a consistent snapshot (one REPEATABLE READ transaction) as gzip. Call from a connection that can read every table (owner). */
export function exportBackup(ownerUrl: string, onDone?: (m: BackupManifest) => void): Readable {
  const out = new PassThrough();
  const gz = createGzip();
  gz.pipe(out);
  const write = async (o: unknown) => { if (!gz.write(JSON.stringify(o) + '\n')) await new Promise((r) => gz.once('drain', r)); };
  (async () => {
    const c = new pg.Client({ connectionString: ownerUrl });
    await c.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const migrations = (await c.query(`SELECT name FROM schema_migrations ORDER BY name`)).rows.map((r) => r.name as string);
      const tables = await listTables(c);
      const counts: Record<string, number> = {};
      await write({ t: 'manifest', format: BACKUP_FORMAT, createdAt: new Date().toISOString(), migrations, tables });
      for (const name of tables) {
        await write({ t: 'table', name });
        let total = 0;
        const cur = 'bk_cur'; // a cursor inside the snapshot keeps memory flat and the data consistent
        await c.query(`DECLARE ${cur} NO SCROLL CURSOR FOR SELECT to_jsonb(t) AS j FROM ${q(name)} t`);
        for (;;) {
          const { rows } = await c.query(`FETCH ${BATCH} FROM ${cur}`);
          if (!rows.length) break;
          total += rows.length;
          await write({ t: 'rows', table: name, rows: rows.map((r) => r.j) });
        }
        await c.query(`CLOSE ${cur}`);
        counts[name] = total;
      }
      await c.query('COMMIT');
      await write({ t: 'end', tables: counts });
      onDone?.({ format: BACKUP_FORMAT, createdAt: new Date().toISOString(), migrations, tables: counts });
      gz.end();
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      gz.destroy(e as Error);
      out.destroy(e as Error);
    } finally {
      await c.end().catch(() => undefined);
    }
  })();
  return out;
}

export interface RestoreResult { tables: Record<string, number>; mode: 'replica' | 'ordered' }

/** Loads a backup into a database whose schema already exists (migrations applied) and whose data tables are empty. */
export async function restoreBackup(file: Readable, targetUrl: string, opts: { allowNonEmpty?: boolean; log?: (m: string) => void } = {}): Promise<RestoreResult> {
  const log = opts.log ?? (() => undefined);
  const c = new pg.Client({ connectionString: targetUrl });
  await c.connect();
  try {
    const target = await listTables(c);
    if (!opts.allowNonEmpty) {
      for (const t of target) {
        const n = Number((await c.query(`SELECT count(*)::int AS n FROM ${q(t)}`)).rows[0].n);
        if (n > 0) throw new Error(`Target database is not empty (table "${t}" has ${n} rows). Restore only into a fresh database.`);
      }
    }
    const applied = new Set((await c.query(`SELECT name FROM schema_migrations`)).rows.map((r) => r.name as string));
    await c.query('BEGIN');
    let mode: 'replica' | 'ordered' = 'replica';
    try { await c.query(`SET LOCAL session_replication_role = replica`); } catch { mode = 'ordered'; await c.query('ROLLBACK'); await c.query('BEGIN'); }
    // Without superuser we cannot switch FK triggers off, so we defer what we can and the file is loaded parent-first.
    const order = mode === 'ordered' ? await fkOrder(c, target) : null;
    const lines = createInterface({ input: file.pipe(createGunzip()), crlfDelay: Infinity });
    const counts: Record<string, number> = {};
    let manifest: { migrations: string[] } | null = null;
    const buffered: Record<string, unknown[][]> = {};
    for await (const line of lines) {
      if (!line.trim()) continue;
      const o = JSON.parse(line);
      if (o.t === 'manifest') {
        manifest = o;
        const missing = (o.migrations as string[]).filter((m) => !applied.has(m));
        if (missing.length) throw new Error(`The backup was made by a newer version (unknown migrations: ${missing.join(', ')}). Deploy the newer code first.`);
      } else if (o.t === 'rows') {
        if (!manifest) throw new Error('Invalid backup file (no manifest).');
        if (!target.includes(o.table)) { log(`skipping unknown table ${o.table}`); continue; }
        if (order) (buffered[o.table] ??= []).push(o.rows);
        else await insertRows(c, o.table, o.rows, counts);
      } else if (o.t === 'end') break;
    }
    if (!manifest) throw new Error('Invalid backup file (no manifest).');
    if (order) for (const t of order) for (const rows of buffered[t] ?? []) await insertRows(c, t, rows, counts);
    // Sequences (if any table uses one) must continue after the restored ids.
    const seqs = await c.query(`SELECT schemaname, sequencename FROM pg_sequences WHERE schemaname = 'public'`);
    for (const s of seqs.rows) log(`note: sequence ${s.sequencename} not adjusted (none expected)`);
    await c.query('COMMIT');
    return { tables: counts, mode };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end().catch(() => undefined);
  }
}

async function insertRows(c: pg.Client, table: string, rows: unknown[], counts: Record<string, number>): Promise<void> {
  if (!rows.length) return;
  await c.query(`INSERT INTO ${q(table)} SELECT * FROM jsonb_populate_recordset(null::${q(table)}, $1::jsonb)`, [JSON.stringify(rows)]);
  counts[table] = (counts[table] ?? 0) + rows.length;
}

/** Parent tables first (self references ignored). Cycles fall back to alphabetical for the rest. */
async function fkOrder(c: pg.Client, tables: string[]): Promise<string[]> {
  const { rows } = await c.query(`SELECT cl.relname AS child, pr.relname AS parent FROM pg_constraint k JOIN pg_class cl ON cl.oid = k.conrelid JOIN pg_class pr ON pr.oid = k.confrelid JOIN pg_namespace n ON n.oid = cl.relnamespace WHERE k.contype = 'f' AND n.nspname = 'public' AND cl.oid <> pr.oid`);
  const deps = new Map<string, Set<string>>(tables.map((t) => [t, new Set()]));
  for (const r of rows) deps.get(r.child)?.add(r.parent);
  const done: string[] = []; const left = new Set(tables);
  while (left.size) {
    const ready = [...left].filter((t) => [...(deps.get(t) ?? [])].every((p) => !left.has(p) || p === t));
    const next = ready.length ? ready : [...left].slice(0, 1);
    for (const t of next) { done.push(t); left.delete(t); }
  }
  return done;
}

/** Environment file with everything the app needs (read from the running process). Includes secrets: treat it like a password. */
const ENV_KEYS = ['NODE_ENV', 'HOST', 'PORT', 'APP_URL', 'TRUST_PROXY', 'DATABASE_URL_OWNER', 'DATABASE_URL_APP', 'DATABASE_URL_PLATFORM', 'ADMIN_DATABASE_URL', 'OWNER_PW', 'APP_PW', 'PLATFORM_PW', 'DB_POOL_MAX', 'SESSION_TTL_DAYS', 'CHANNEL_SECRET_KEY', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'OPENROUTER_API_KEY', 'OPENROUTER_DEFAULT_MODEL', 'OPENROUTER_MODELS', 'AI_MONTHLY_TOKEN_LIMIT', 'AI_TRANSCRIBE_MODEL', 'AI_VOICE_MAX_BYTES', 'GEMINI_API_KEY', 'EVOLUTION_API_URL', 'EVOLUTION_API_KEY', 'META_APP_ID', 'META_APP_SECRET', 'META_VERIFY_TOKEN', 'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'RAILPACK_NODE_VERSION'];
export function buildEnvFile(env: NodeJS.ProcessEnv = process.env): string {
  const lines = [
    '# MicroAgent — environment backup (CONTAINS SECRETS: keep it private, never commit it).',
    `# Created ${new Date().toISOString()}.`,
    '# DATABASE_URL_* / ADMIN_DATABASE_URL point at the OLD database host: change the host/port/password to the NEW database before use (see docs/BACKUP_AND_MOVE.md).',
    '# CHANNEL_SECRET_KEY must stay EXACTLY the same, otherwise connected WhatsApp/Telegram/Meta channels cannot be decrypted.',
  ];
  for (const k of ENV_KEYS) if (env[k] !== undefined && env[k] !== '') lines.push(`${k}=${/[\s#"'$`\\]/.test(env[k]!) ? JSON.stringify(env[k]) : env[k]}`);
  return lines.join('\n') + '\n';
}
