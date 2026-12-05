import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { AlertTriangle, Link2, MessagesSquare, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Button, Card, EmptyState, ErrorState, FormError, Modal, SelectField, Skeleton, TextAreaField, TextField } from '../../components/ui/primitives';
import { useToast } from '../../components/ui/Toast';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import type { CommentChannel, CommentEvent, CommentRule, CommentStatus, PostItem } from '../../lib/types';

const STATUS: Record<CommentStatus, { label: string; tone: 'gray' | 'green' | 'burgundy' | 'amber' | 'red' }> = {
  received: { label: 'Working on it', tone: 'gray' }, replied: { label: 'Answered', tone: 'green' }, partial: { label: 'Half done', tone: 'amber' },
  failed: { label: 'Failed', tone: 'red' }, needs_review: { label: 'Needs a person', tone: 'amber' }, skipped: { label: 'Not answered', tone: 'gray' },
};
const platform = (t: string) => (t === 'instagram' ? 'Instagram' : 'Facebook');
const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`;
};

export default function Comments() {
  const { can } = useAuth();
  const manage = can('channels:manage');
  const channels = useQuery({ queryKey: ['comment-channels'], queryFn: () => api<{ items: CommentChannel[] }>('/comments/channels') });
  const [tab, setTab] = useState<'rules' | 'activity'>('rules');
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-semibold text-mist-900">Comments</h2>
        <p className="mt-1 text-[15px] text-mist-500">Answer comments on your Facebook Page and Instagram posts. Set a keyword on a post (for example “price”) and the person gets a reply under the comment and a private message with the link you choose.</p>
      </div>

      {channels.isPending ? <Skeleton className="h-32 rounded-2xl" /> : channels.isError ? <Card><ErrorState error={channels.error} onRetry={() => channels.refetch()} /></Card> : channels.data.items.length === 0 ? (
        <Card><EmptyState icon={MessagesSquare} title="Connect a Facebook Page or Instagram account first" description="Comment replies work through your Messenger or Instagram channel. TikTok, YouTube and X are not connected to this platform yet." action={<Link to="/app/channels" className="text-sm font-medium text-burgundy-700 underline">Go to Channels</Link>} /></Card>
      ) : (
        <>
          <div className="grid gap-3 lg:grid-cols-2">{channels.data.items.map((c) => <ChannelCard key={c.id} c={c} manage={manage} />)}</div>
          <div role="tablist" className="flex gap-1 border-b border-mist-200">
            {(['rules', 'activity'] as const).map((t) => (
              <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={clsx('-mb-px border-b-2 px-4 py-2 text-sm font-medium', tab === t ? 'border-burgundy-700 text-burgundy-800' : 'border-transparent text-mist-500 hover:text-mist-800')}>{t === 'rules' ? 'Keyword rules' : 'Activity'}</button>
            ))}
          </div>
          {tab === 'rules' ? <Rules channels={channels.data.items} manage={manage} /> : <Activity channels={channels.data.items} manage={manage} />}
        </>
      )}
    </div>
  );
}

function ChannelCard({ c, manage }: { c: CommentChannel; manage: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (body: { enabled?: boolean; aiReply?: boolean }) => api(`/comments/channels/${c.id}/settings`, { method: 'PUT', body }),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['comment-channels'] }); },
    onError: (e) => toast.error(e.message),
  });
  const connected = c.status === 'connected';
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <div><p className="font-medium text-mist-900">{c.name}</p><p className="text-xs text-mist-500">{platform(c.type)} · {connected ? 'connected' : c.status}</p></div>
        {c.attention ? <Badge tone="amber">{c.attention} need attention</Badge> : <Badge tone="gray">{c.last7days} this week</Badge>}
      </div>
      <label className="flex items-start gap-2 text-sm text-mist-800">
        <input type="checkbox" className="mt-0.5 size-4 accent-burgundy-700" checked={c.commentsEnabled} disabled={!manage || save.isPending || !connected} onChange={(e) => save.mutate({ enabled: e.target.checked })} />
        <span><strong>Reply to comments</strong><br /><span className="text-xs text-mist-500">{c.commentsEnabled ? 'On: your keyword rules answer comments on this account.' : 'Off. Turning it on asks Meta to send comments to the platform. The access token needs comment permissions (see the note below).'}</span></span>
      </label>
      <label className="flex items-start gap-2 text-sm text-mist-800">
        <input type="checkbox" className="mt-0.5 size-4 accent-burgundy-700" checked={c.commentAiReply} disabled={!manage || save.isPending || !c.commentsEnabled} onChange={(e) => save.mutate({ aiReply: e.target.checked })} />
        <span><strong>Let the AI employee answer other comments</strong><br /><span className="text-xs text-mist-500">For comments no rule matches. Short public answers, checked by the same safety rules as chat. When the AI is not sure, the comment is marked “Needs a person” and nothing is posted.{!c.employeeId ? ' This channel has no AI employee yet.' : ''}</span></span>
      </label>
      <FormError error={save.error} />
      {c.type === 'messenger'
        ? <p className="text-xs text-mist-500">Page token permissions: <code>pages_manage_engagement</code>, <code>pages_read_user_content</code>, <code>pages_messaging</code>.</p>
        : <p className="text-xs text-mist-500">Token permissions: <code>instagram_manage_comments</code>, <code>instagram_manage_messages</code>.</p>}
    </Card>
  );
}

function Rules({ channels, manage }: { channels: CommentChannel[]; manage: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const rules = useQuery({ queryKey: ['comment-rules'], queryFn: () => api<{ items: CommentRule[] }>('/comment-rules') });
  const [editing, setEditing] = useState<CommentRule | 'new' | null>(null);
  const toggle = useMutation({
    mutationFn: (r: CommentRule) => api(`/comment-rules/${r.id}`, { method: 'PATCH', body: { active: !r.active } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['comment-rules'] }),
    onError: (e) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/comment-rules/${id}`, { method: 'DELETE' }),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['comment-rules'] }); toast.success('Rule deleted'); },
    onError: (e) => toast.error(e.message),
  });
  const chName = (id: string) => channels.find((c) => c.id === id)?.name ?? 'Channel';
  return (
    <div className="space-y-3">
      {manage ? <Button icon={Plus} onClick={() => setEditing('new')}>New keyword rule</Button> : null}
      {rules.isPending ? <Skeleton className="h-32 rounded-2xl" /> : rules.isError ? <Card><ErrorState error={rules.error} onRetry={() => rules.refetch()} /></Card> : rules.data.items.length === 0 ? (
        <Card><EmptyState icon={Link2} title="No rules yet" description="Example: on your Friday-offer post, when someone comments “price”, reply “Sent you a message ✅” and privately send the order link." /></Card>
      ) : rules.data.items.map((r) => (
        <Card key={r.id} className={clsx('space-y-2 p-4', !r.active && 'opacity-60')}>
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-medium text-mist-900">{r.name}</p>
            <Badge tone="burgundy">{chName(r.channelId)}</Badge>
            <Badge tone="gray">{r.postId ? 'One post' : 'All posts'}</Badge>
            {!r.active ? <Badge tone="amber">Paused</Badge> : null}
            {manage ? (
              <span className="ml-auto flex items-center gap-3">
                <button className="text-[13px] font-medium text-burgundy-700 underline" onClick={() => toggle.mutate(r)}>{r.active ? 'Pause' : 'Resume'}</button>
                <button aria-label={`Edit ${r.name}`} className="text-mist-500 hover:text-mist-900" onClick={() => setEditing(r)}><Pencil className="size-4" /></button>
                <button aria-label={`Delete ${r.name}`} className="text-mist-400 hover:text-red-600" onClick={() => { if (confirm(`Delete the rule “${r.name}”?`)) remove.mutate(r.id); }}><Trash2 className="size-4" /></button>
              </span>
            ) : null}
          </div>
          {r.postId ? <p className="text-xs text-mist-500">Post: {r.postLabel ? `“${r.postLabel.slice(0, 90)}”` : r.postId}{r.postUrl ? <> · <a className="underline" href={r.postUrl} target="_blank" rel="noreferrer">open</a></> : null}</p> : null}
          <p className="text-sm text-mist-700">When a comment {r.matchMode === 'exact' ? 'is exactly' : 'contains'}: {r.keywords.map((k) => <code key={k} className="mr-1 rounded bg-mist-100 px-1.5 py-0.5 text-[13px]">{k}</code>)}</p>
          {r.replyPublic ? <p className="text-sm text-mist-600"><strong className="font-medium">Public reply:</strong> {r.replyPublic}</p> : null}
          {r.dmText || r.linkUrl ? <p className="text-sm text-mist-600"><strong className="font-medium">Private message:</strong> {r.dmText} {r.linkUrl ? <a className="break-all underline" href={r.linkUrl} target="_blank" rel="noreferrer">{r.linkUrl}</a> : null}</p> : null}
        </Card>
      ))}
      <FormError error={remove.error} />
      {editing ? <RuleEditor rule={editing === 'new' ? null : editing} channels={channels} onClose={() => setEditing(null)} /> : null}
    </div>
  );
}

function RuleEditor({ rule, channels, onClose }: { rule: CommentRule | null; channels: CommentChannel[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [channelId, setChannelId] = useState(rule?.channelId ?? channels[0]?.id ?? '');
  const [name, setName] = useState(rule?.name ?? '');
  const [scope, setScope] = useState<'all' | 'one'>(rule?.postId ? 'one' : 'all');
  const [post, setPost] = useState<{ id: string; label: string | null; url: string | null } | null>(rule?.postId ? { id: rule.postId, label: rule.postLabel, url: rule.postUrl } : null);
  const [keywords, setKeywords] = useState((rule?.keywords ?? []).join('\n'));
  const [matchMode, setMatchMode] = useState<'contains' | 'exact'>(rule?.matchMode ?? 'contains');
  const [replyPublic, setReplyPublic] = useState(rule?.replyPublic ?? '');
  const [dmText, setDmText] = useState(rule?.dmText ?? '');
  const [linkUrl, setLinkUrl] = useState(rule?.linkUrl ?? '');
  const posts = useQuery({ queryKey: ['comment-posts', channelId], queryFn: () => api<{ items: PostItem[] }>(`/comments/channels/${channelId}/posts?limit=30`), enabled: false, retry: false });
  useEffect(() => { if (scope === 'one' && channelId && !posts.data && !posts.isFetching && !posts.isError && !post) void posts.refetch(); }, [scope, channelId]); // eslint-disable-line react-hooks/exhaustive-deps
  const kw = useMemo(() => [...new Set(keywords.split(/[\n,،]+/).map((k) => k.trim()).filter(Boolean))], [keywords]);
  const save = useMutation({
    mutationFn: () => {
      const body = { channelId, name: name.trim() || kw[0] || 'Rule', postId: scope === 'one' ? post?.id ?? null : null, postLabel: scope === 'one' ? post?.label ?? null : null, postUrl: scope === 'one' ? post?.url ?? null : null, keywords: kw, matchMode, replyPublic: replyPublic.trim() || null, dmText: dmText.trim() || null, linkUrl: linkUrl.trim() || null, active: rule?.active ?? true };
      return rule ? api(`/comment-rules/${rule.id}`, { method: 'PATCH', body }) : api('/comment-rules', { method: 'POST', body });
    },
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['comment-rules'] }); toast.success('Rule saved'); onClose(); },
  });
  const blocked = !channelId || kw.length === 0 || (scope === 'one' && !post) || !(replyPublic.trim() || dmText.trim() || linkUrl.trim());
  return (
    <Modal open onClose={onClose} title={rule ? 'Edit rule' : 'New keyword rule'} description="Say which comments to answer and what to send. Nothing here uses AI: the person gets exactly the words you write.">
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField label="Account" value={channelId} disabled={!!rule} onChange={(e) => { setChannelId(e.target.value); setPost(null); }}>{channels.map((c) => <option key={c.id} value={c.id}>{c.name} ({platform(c.type)})</option>)}</SelectField>
          <TextField label="Rule name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Friday offer link" />
        </div>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-mist-800">Which posts?</legend>
          <label className="flex items-center gap-2 text-sm"><input type="radio" checked={scope === 'all'} onChange={() => setScope('all')} /> Every post on this account</label>
          <label className="flex items-center gap-2 text-sm"><input type="radio" checked={scope === 'one'} onChange={() => setScope('one')} /> One specific post</label>
          {scope === 'one' ? (
            <div className="rounded-xl border border-mist-200 p-2">
              {post ? <div className="flex items-start justify-between gap-2 p-1 text-sm"><span>{post.label ? `“${post.label.slice(0, 120)}”` : post.id}</span><button className="shrink-0 text-xs underline" onClick={() => setPost(null)}>Change</button></div> : posts.isFetching ? <Skeleton className="h-20" /> : posts.isError ? (
                <div className="space-y-2 p-1"><FormError error={posts.error} /><Button size="sm" variant="secondary" icon={RefreshCw} onClick={() => posts.refetch()}>Try again</Button></div>
              ) : (posts.data?.items.length ?? 0) === 0 ? <p className="p-1 text-sm text-mist-500">No posts found.</p> : (
                <ul className="max-h-56 space-y-1 overflow-auto">{posts.data!.items.map((p) => (
                  <li key={p.id}><button className="w-full rounded-lg p-2 text-left text-sm hover:bg-mist-50" onClick={() => setPost({ id: p.id, label: p.text, url: p.url })}><span className="line-clamp-2">{p.text}</span><span className="text-xs text-mist-500">{p.at ? new Date(p.at).toLocaleDateString() : ''}</span></button></li>
                ))}</ul>
              )}
            </div>
          ) : null}
        </fieldset>
        <TextAreaField label="Keywords" rows={3} value={keywords} onChange={(e) => setKeywords(e.target.value)} hint="One per line or separated by commas. Arabic spelling variants and prefixes are matched (سعر also matches بالسعر). Plurals are separate words: add الأسعار too." />
        <SelectField label="Match" value={matchMode} onChange={(e) => setMatchMode(e.target.value as 'contains' | 'exact')}>
          <option value="contains">The comment contains a keyword</option>
          <option value="exact">The comment is only the keyword</option>
        </SelectField>
        <TextAreaField label="Public reply under the comment (optional)" rows={2} maxLength={500} value={replyPublic} onChange={(e) => setReplyPublic(e.target.value)} hint="Use {{name}} for the person's first name. Example: Sent you a message ✅" />
        <TextAreaField label="Private message (optional)" rows={3} maxLength={900} value={dmText} onChange={(e) => setDmText(e.target.value)} hint="Sent to the person's inbox. Meta allows ONE private message per comment, within 7 days." />
        <TextField label="Link to send (optional)" type="url" value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} placeholder="https://" hint="Added under the private message." />
        <p className="rounded-lg bg-mist-50 p-2 text-xs text-mist-600">The same person gets this reply only once per post every 24 hours, so repeated comments are not spammed. A rule for one post wins over a rule for all posts.</p>
        <FormError error={save.error} />
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={blocked} onClick={() => save.mutate()}>Save rule</Button></div>
      </div>
    </Modal>
  );
}

function Activity({ channels, manage }: { channels: CommentChannel[]; manage: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [filter, setFilter] = useState('');
  const list = useQuery({ queryKey: ['comment-events', filter], queryFn: () => api<{ items: CommentEvent[] }>(`/comment-events${filter ? `?status=${filter}` : ''}`), refetchInterval: 15_000 });
  const retry = useMutation({
    mutationFn: (id: string) => api(`/comment-events/${id}/retry`, { method: 'POST', body: {} }),
    onSuccess: async () => { toast.success('Trying again…'); setTimeout(() => void qc.invalidateQueries({ queryKey: ['comment-events'] }), 2500); },
    onError: (e) => toast.error(e.message),
  });
  const chName = (id: string) => channels.find((c) => c.id === id)?.name ?? '';
  return (
    <div className="space-y-3">
      <div className="max-w-xs"><SelectField label="Show" value={filter} onChange={(e) => setFilter(e.target.value)}>
        <option value="">All comments</option><option value="attention">Needs attention</option><option value="replied">Answered</option><option value="skipped">Not answered</option>
      </SelectField></div>
      {list.isPending ? <Skeleton className="h-40 rounded-2xl" /> : list.isError ? <Card><ErrorState error={list.error} onRetry={() => list.refetch()} /></Card> : list.data.items.length === 0 ? (
        <Card><EmptyState icon={MessagesSquare} title="No comments yet" description="Comments appear here after you turn on “Reply to comments”. Make a test comment from another account to check your rule." /></Card>
      ) : list.data.items.map((e) => (
        <Card key={e.id} className="space-y-1.5 p-4">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium text-mist-900">{e.authorName ?? 'Someone'}</span>
            <span className="text-xs text-mist-500">{chName(e.channelId)} · {ago(e.createdAt)}</span>
            <Badge tone={STATUS[e.status].tone}>{STATUS[e.status].label}</Badge>
            {e.byAi ? <Badge tone="burgundy">AI</Badge> : e.ruleName ? <Badge tone="gray">Rule: {e.ruleName}</Badge> : null}
            {manage && (e.status === 'failed' || e.status === 'partial') ? <Button size="sm" variant="secondary" icon={RefreshCw} loading={retry.isPending && retry.variables === e.id} onClick={() => retry.mutate(e.id)}>Retry</Button> : null}
          </div>
          <p className="text-sm text-mist-800">{e.text || '(no text)'}</p>
          {e.replyText ? <p className="whitespace-pre-line rounded-lg bg-mist-50 p-2 text-[13px] text-mist-600">{e.replyText}</p> : null}
          {e.publicStatus || e.dmStatus ? <p className="text-xs text-mist-500">{e.publicStatus ? `Public reply: ${e.publicStatus === 'sent' ? 'sent' : 'failed'}` : ''}{e.publicStatus && e.dmStatus ? ' · ' : ''}{e.dmStatus ? `Private message: ${e.dmStatus === 'sent' ? 'sent' : 'failed'}` : ''}</p> : null}
          {e.note ? <p className="text-xs text-mist-500">{e.note}</p> : null}
          {e.error ? <p className="flex items-start gap-1 text-xs text-red-700"><AlertTriangle className="mt-0.5 size-3 shrink-0" />{e.error}</p> : null}
        </Card>
      ))}
    </div>
  );
}
