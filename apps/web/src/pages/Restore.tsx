import { useState } from 'react';

/** One-time page: upload the backup file into a new, empty server. Works only while RESTORE_TOKEN is set on the server. */
export default function Restore() {
  const [token, setToken] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [state, setState] = useState<{ busy: boolean; msg: string; ok?: boolean }>({ busy: false, msg: '' });
  const run = async () => {
    if (!file) return;
    setState({ busy: true, msg: 'Uploading and restoring… this can take a minute.' });
    try {
      const res = await fetch('/api/v1/setup/restore', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-restore-token': token.trim() }, body: file });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j?.error?.message ?? j?.message ?? `Failed (${res.status})`);
      setState({ busy: false, ok: true, msg: `Done. Restored: ${Object.entries(j.tables as Record<string, number>).map(([k, v]) => `${k} ${v}`).join(', ')}` });
    } catch (e) { setState({ busy: false, ok: false, msg: (e as Error).message }); }
  };
  return (
    <div className="mx-auto max-w-lg p-6">
      <h1 className="mb-1 text-xl font-semibold">Restore a backup</h1>
      <p className="mb-4 text-sm text-neutral-500">Use once on a new, empty server. Choose the .mabak data file and enter the restore token.</p>
      <div className="space-y-3">
        <input className="w-full rounded border p-2" placeholder="Restore token" value={token} onChange={(e) => setToken(e.target.value)} />
        <input type="file" accept=".mabak" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        <button className="rounded bg-black px-4 py-2 text-white disabled:opacity-40" disabled={!token || !file || state.busy} onClick={run}>{state.busy ? 'Working…' : 'Restore'}</button>
        {state.msg ? <p className={`text-sm ${state.ok === false ? 'text-red-600' : state.ok ? 'text-green-700' : ''}`}>{state.msg}</p> : null}
      </div>
    </div>
  );
}
