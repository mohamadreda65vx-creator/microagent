import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { File as FileIcon, FileText, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { api, uploadFile } from '../../lib/api';
import type { AiEmployee, MediaAsset, MediaList } from '../../lib/types';
import { Button, Card, EmptyState, ErrorState, FormError, Modal, SelectField, Skeleton, TextAreaField, TextField } from '../../components/ui/primitives';
import { useToast } from '../../components/ui/Toast';

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 1024 * 1024 * 10 ? 1 : 0)} MB`;
const ACCEPT = '.jpg,.jpeg,.png,.webp,.gif,.pdf,.docx,.xlsx,.pptx,.txt,.csv,.mp4';

/** Files and images the AI employees may send to customers in chat (menu photo, price list PDF, brochure...). */
export function MediaLibrary({ canWrite }: { canWrite: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({ queryKey: ['media'], queryFn: () => api<MediaList>('/media') });
  const employees = useQuery({ queryKey: ['ai-employees'], queryFn: () => api<{ items: AiEmployee[] }>('/ai-employees') });
  const [adding, setAdding] = useState<File | null>(null);
  const [editing, setEditing] = useState<MediaAsset | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api(`/media/${id}`, { method: 'DELETE' }),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['media'] }); toast.success('File deleted'); },
  });
  const nameOf = (id: string | null) => (id ? employees.data?.items.find((e) => e.id === id)?.name ?? 'One employee' : 'All employees');
  return (
    <div className="space-y-4">
      <Card className="p-4">
        <p className="text-sm text-mist-700">Upload the images and files your business wants to share with customers: a menu photo, a price list, a brochure, product pictures. Write a short note for each one that says <strong>when</strong> to send it. The AI employee sends a file in the chat only when it fits what the customer asked.</p>
        <p className="mt-2 text-xs text-mist-500">JPG, PNG, WebP, GIF, PDF, Word, Excel, PowerPoint, TXT, CSV or MP4, up to {mb(list.data?.maxFileBytes ?? 5 * 1024 * 1024)} each. Messenger and Instagram send images and videos; documents go on Telegram, WhatsApp and website chat. Instagram cannot send documents.</p>
        {canWrite ? (
          <div className="mt-3">
            <input ref={input} type="file" accept={ACCEPT} className="sr-only" aria-label="Choose a file to upload" onChange={(e) => { const f = e.target.files?.[0]; if (f) setAdding(f); e.target.value = ''; }} />
            <Button icon={Upload} onClick={() => input.current?.click()}>Upload a file</Button>
            {list.data ? <span className="ml-3 text-xs text-mist-500">{list.data.items.length} / {list.data.maxFiles} files · {mb(list.data.usedBytes)} of {mb(list.data.maxBytes)} used</span> : null}
          </div>
        ) : null}
      </Card>

      {list.isPending ? <Skeleton className="h-40 rounded-2xl" /> : list.isError ? <Card><ErrorState error={list.error} onRetry={() => list.refetch()} /></Card> : list.data.items.length === 0 ? (
        <Card><EmptyState icon={FileIcon} title="No files yet" description="Upload your first image or file and your AI employees can send it to customers." /></Card>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {list.data.items.map((m) => (
            <Card key={m.id} className="flex gap-3 p-3">
              {m.mime.startsWith('image/') ? (
                <img src={`/api/v1/media/${m.id}/file`} alt={m.name} loading="lazy" className="size-20 shrink-0 rounded-lg border border-mist-200 object-cover" />
              ) : (
                <div className="grid size-20 shrink-0 place-items-center rounded-lg border border-mist-200 bg-mist-50 text-mist-500"><FileText className="size-7" /></div>
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-mist-900" title={m.name}>{m.name}</p>
                <p className="text-xs text-mist-500">{m.filename} · {mb(m.size)} · {nameOf(m.employeeId)}</p>
                <p className="mt-1 line-clamp-2 text-[13px] text-mist-600">{m.description || <span className="text-amber-700">No note yet: add when to send it.</span>}</p>
                <div className="mt-2 flex gap-2">
                  <a className="text-[13px] font-medium text-burgundy-700 underline" href={`/api/v1/media/${m.id}/file`} target="_blank" rel="noreferrer">Open</a>
                  {canWrite ? <button className="text-[13px] font-medium text-burgundy-700 underline" onClick={() => setEditing(m)}>Edit</button> : null}
                  {canWrite ? <button className="ml-auto text-mist-400 hover:text-red-600" aria-label={`Delete ${m.name}`} onClick={() => { if (confirm(`Delete “${m.name}”? AI employees will stop sending it.`)) remove.mutate(m.id); }}><Trash2 className="size-4" /></button> : null}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      <FormError error={remove.error} />
      {adding ? <UploadModal file={adding} employees={employees.data?.items ?? []} onClose={() => setAdding(null)} /> : null}
      {editing ? <EditModal asset={editing} employees={employees.data?.items ?? []} onClose={() => setEditing(null)} /> : null}
    </div>
  );
}

function UploadModal({ file, employees, onClose }: { file: File; employees: AiEmployee[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(file.name.replace(/\.[^.]+$/, ''));
  const [description, setDescription] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const up = useMutation({
    mutationFn: () => uploadFile('/media', file, { name: name.trim(), description: description.trim(), employeeId }),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['media'] }); toast.success('File uploaded'); onClose(); },
  });
  return (
    <Modal open onClose={onClose} title="Add a file" description={`${file.name} · ${mb(file.size)}`}>
      <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) up.mutate(); }} className="space-y-4">
        <FormError error={up.error} />
        <TextField label="Name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
        <TextAreaField label="When should it be sent?" hint="e.g. “Our menu with prices. Send it when a customer asks what we sell or how much things cost.”" rows={4} value={description} maxLength={1000} onChange={(e) => setDescription(e.target.value)} />
        <SelectField label="Who can send it" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
          <option value="">All AI employees</option>
          {employees.map((e) => <option key={e.id} value={e.id}>{e.name} only</option>)}
        </SelectField>
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" loading={up.isPending} disabled={!name.trim()}>Upload</Button></div>
      </form>
    </Modal>
  );
}

function EditModal({ asset, employees, onClose }: { asset: MediaAsset; employees: AiEmployee[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(asset.name);
  const [description, setDescription] = useState(asset.description);
  const [employeeId, setEmployeeId] = useState(asset.employeeId ?? '');
  const save = useMutation({
    mutationFn: () => api(`/media/${asset.id}`, { method: 'PATCH', body: { name: name.trim(), description: description.trim(), employeeId: employeeId || null } }),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['media'] }); onClose(); },
  });
  return (
    <Modal open onClose={onClose} title="Edit file">
      <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) save.mutate(); }} className="space-y-4">
        <FormError error={save.error} />
        <TextField label="Name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
        <TextAreaField label="When should it be sent?" rows={4} value={description} maxLength={1000} onChange={(e) => setDescription(e.target.value)} />
        <SelectField label="Who can send it" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
          <option value="">All AI employees</option>
          {employees.map((e) => <option key={e.id} value={e.id}>{e.name} only</option>)}
        </SelectField>
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" loading={save.isPending}>Save</Button></div>
      </form>
    </Modal>
  );
}
