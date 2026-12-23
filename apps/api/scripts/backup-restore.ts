/**
 * npm run backup:restore -- file.mabak
 * Target = DATABASE_URL_OWNER (an EMPTY database prepared by infra/db/bootstrap.mjs or setup.sh). Runs the migrations first, then loads the data.
 * Prefer a superuser URL in ADMIN_DATABASE_URL (fastest, order independent); without it foreign keys are made deferrable and checked at the end.
 */
import { createReadStream } from 'node:fs';
import { runMigrations } from '../src/db/migrate.js';
import { restoreBackup } from '../src/backup/archive.js';

const file = process.argv[2];
const owner = process.env.DATABASE_URL_OWNER;
if (!file || !owner) { console.error('usage: DATABASE_URL_OWNER=... npm run backup:restore -- file.mabak'); process.exit(1); }
await runMigrations(owner);
const r = await restoreBackup(createReadStream(file), process.env.ADMIN_DATABASE_URL ?? owner, { log: console.log });
console.log(`restored (${r.mode} mode):`, JSON.stringify(r.tables));
