/** npm run backup:export [-- out.mabak]   Needs DATABASE_URL_OWNER (or ADMIN_DATABASE_URL). Writes the data file and prints the counts. */
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { exportBackup } from '../src/backup/archive.js';

const url = process.env.DATABASE_URL_OWNER ?? process.env.ADMIN_DATABASE_URL;
if (!url) { console.error('DATABASE_URL_OWNER is not set'); process.exit(1); }
const out = process.argv[2] ?? `microagent-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.mabak`;
let manifest;
await pipeline(exportBackup(url, (m) => { manifest = m; }), createWriteStream(out, { mode: 0o600 }));
console.log(`backup written: ${out}`);
console.log(JSON.stringify(manifest));
