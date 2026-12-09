import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Bot, BellRing, UserRound, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Button, Card, EmptyState, ErrorState, Skeleton } from '../../components/ui/primitives';
import { useToast } from '../../components/ui/Toast';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { PlatformBadge, platformOf } from '../../lib/platforms';
import type { Followup } from '../../lib/types';

const REASON: Record<string, string> = {
  all_sent: 'All messages were sent', customer_replied: 'The customer answered, so it stopped', cancelled_by_user: 'Cancelled', replaced: 'Replaced by a newer follow-up',
  opted_out: 'The customer opted out', unreachable: 'The platform says the customer is unreachable', no_ai_employee: 'No live AI employee to write it', missed: 'Missed: the channel was down for more than a day',
  send_failed: 'The message could not be sent', conversation_missing: 'Conversation not found', channel_not_connected: 'Channel not connected',
};
const fmt = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const span = (min: number) => (min % 1440 === 0 ? `${min / 1440} day${min === 1440 ? '' : 's'}` : min % 60 === 0 ? `${min / 60} hour${min === 60 ? '' : 's'}` : `${min} minutes`);
const rule = (f: Followup) =>
  `${f.mode === 'at_time' ? `At ${fmt(f.runAt!)}` : `${span(f.delayMinutes!)} after the customer's last message`}${f.maxSends > 1 ? `, up to ${f.maxSends} times (every ${f.intervalHours} h) while they stay silent` : ', once'}`;

export default function Followups() {
  const { can } = useAuth();
  const canEdit = can('conversations:reply');
  const toast = useToast();
  const qc = useQueryClient();
  const [view, setView] = useState<'active' | 'finished'>('active');
  const q = useQuery({ queryKey: ['followups', view], queryFn: () => api<{ items: Followup[]; counts: { active: number; finished: number } }>(`/followups?view=${view}`), refetchInterval: 30_000 });
  const cancel = useMutation({
    mutationFn: (id: string) => api(`/followups/${id}/cancel`, { method: 'POST', body: {} }),
    onSuccess: () => { toast.success('Follow-up cancelled'); void qc.invalidateQueries({ queryKey: ['followups'] }); },
    onError: (e) => toast.error(e.message),
  });

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-2xl font-semibold text-mist-900">Follow-ups</h2>
        <p className="mt-1 max-w-2xl text-sm text-mist-600">Messages that go out later to customers who went quiet. A follow-up never repeats once the customer answers, and never goes past the limit you set. Create one from any conversation in the inbox, or let an AI employee schedule it.</p>
      </div>
      <div role="tablist" className="flex gap-2">
        {(['active', 'finished'] as const).map((v) => (
          <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)} className={clsx('inline-flex items-center rounded-full px-3.5 py-1.5 text-sm font-medium ring-1 ring-inset', view === v ? 'bg-burgundy-700 text-white ring-burgundy-700' : 'bg-white text-mist-700 ring-mist-200 hover:bg-mist-50')}>
            {v === 'active' ? 'Waiting' : 'Finished'} {q.data ? `(${q.data.counts[v]})` : ''}
          </button>
        ))}
      </div>
      {q.isError ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : q.isLoading ? <Skeleton className="h-40" /> : !q.data?.items.length ? (
        <Card><EmptyState icon={BellRing} title={view === 'active' ? 'No follow-ups waiting' : 'Nothing finished yet'} description={view === 'active' ? 'Open a conversation and press “Follow up” to schedule one.' : 'Sent, stopped and cancelled follow-ups show up here.'} /></Card>
      ) : (
        <ul className="space-y-3">
          {q.data.items.map((f) => (
            <li key={f.id}>
              <Card className="flex flex-wrap items-start gap-3 p-4">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <PlatformBadge type={f.platform} size="sm" />
                    <Link to={`/app/inbox/${(platformOf(f.platform)?.slug ?? f.platform)}?c=${f.conversationId}`} className="font-medium text-mist-900 hover:underline">{f.contactName ?? f.contactPhone ?? 'Customer'}</Link>
                    <Badge tone={f.source === 'ai' ? 'burgundy' : 'gray'}>{f.source === 'ai' ? <span className="inline-flex items-center gap-1"><Bot className="size-3" />AI employee</span> : <span className="inline-flex items-center gap-1"><UserRound className="size-3" />{f.createdByName ?? 'Team'}</span>}</Badge>
                    {f.status !== 'scheduled' ? <Badge tone={f.status === 'completed' ? 'green' : 'amber'}>{f.status === 'completed' ? 'Done' : f.status === 'cancelled' ? 'Cancelled' : 'Stopped'}</Badge> : null}
                  </div>
                  <p className="text-sm text-mist-700">{rule(f)}</p>
                  <p className="text-sm text-mist-500">{f.message ? `“${f.message}”` : f.note ? `The AI employee writes it. Goal: ${f.note}` : 'The AI employee writes it from the conversation.'}</p>
                  <p className="text-xs text-mist-500">
                    Sent {f.sendsDone} of {f.maxSends}
                    {f.status === 'scheduled' ? ` · next check ${fmt(f.nextRunAt)}` : f.stopReason ? ` · ${REASON[f.stopReason] ?? f.stopReason}` : ''}
                  </p>
                </div>
                {f.status === 'scheduled' && canEdit ? <Button size="sm" variant="secondary" icon={X} loading={cancel.isPending && cancel.variables === f.id} onClick={() => cancel.mutate(f.id)}>Cancel</Button> : null}
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
