import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, FormError, Modal, SelectField, TextAreaField, TextField } from '../ui/primitives';
import { useToast } from '../ui/Toast';
import { api } from '../../lib/api';

const UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
type Unit = keyof typeof UNITS;
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

/** Schedule a follow-up for one conversation: when, how many times, and what to say (or let the AI employee write it). */
export function FollowupForm({ conversationId, customerName, onClose }: { conversationId: string; customerName: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [mode, setMode] = useState<'after_silence' | 'at_time'>('after_silence');
  const [amount, setAmount] = useState('24');
  const [unit, setUnit] = useState<Unit>('hours');
  const [runAt, setRunAt] = useState(localInput(new Date(Date.now() + 24 * 3600_000)));
  const [many, setMany] = useState(false);
  const [maxSends, setMaxSends] = useState('2');
  const [gap, setGap] = useState('24');
  const [who, setWho] = useState<'ai' | 'text'>('ai');
  const [message, setMessage] = useState('');
  const [note, setNote] = useState('');

  const save = useMutation({
    mutationFn: () => {
      const minutes = Math.round(Number(amount) * UNITS[unit]);
      return api('/followups', {
        method: 'POST',
        body: {
          conversationId,
          mode,
          ...(mode === 'at_time' ? { runAt: new Date(runAt).toISOString() } : { delayMinutes: minutes }),
          maxSends: many ? Number(maxSends) : 1,
          intervalHours: Number(gap) || 24,
          ...(who === 'text' ? { message: message.trim() } : note.trim() ? { note: note.trim() } : {}),
        },
      });
    },
    onSuccess: () => {
      toast.success('Follow-up scheduled');
      void qc.invalidateQueries({ queryKey: ['followups'] });
      onClose();
    },
  });
  const invalid = (mode === 'after_silence' && !(Number(amount) > 0)) || (mode === 'at_time' && !runAt) || (who === 'text' && !message.trim());

  return (
    <Modal open onClose={onClose} title="Follow up with this customer" description={`${customerName}. Nothing is sent if the customer opted out, and it stops by itself when they answer.`}>
      <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="space-y-4">
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium text-mist-800">When</legend>
          <label className="flex items-start gap-2 text-sm"><input type="radio" className="mt-1" checked={mode === 'after_silence'} onChange={() => setMode('after_silence')} /><span><b>After the customer goes quiet</b><br /><span className="text-mist-500">Counted from their last message. If they write again, the clock restarts.</span></span></label>
          {mode === 'after_silence' ? (
            <div className="ml-6 flex gap-2">
              <TextField label="Wait" type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} className="w-24" />
              <SelectField label="Unit" value={unit} onChange={(e) => setUnit(e.target.value as Unit)}><option value="minutes">minutes</option><option value="hours">hours</option><option value="days">days</option></SelectField>
            </div>
          ) : null}
          <label className="flex items-start gap-2 text-sm"><input type="radio" className="mt-1" checked={mode === 'at_time'} onChange={() => setMode('at_time')} /><span><b>At a specific time</b></span></label>
          {mode === 'at_time' ? <div className="ml-6"><TextField label="Send at" type="datetime-local" value={runAt} onChange={(e) => setRunAt(e.target.value)} /></div> : null}
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium text-mist-800">How many times</legend>
          <label className="flex items-center gap-2 text-sm"><input type="radio" checked={!many} onChange={() => setMany(false)} /> Once. If the customer does not answer, that is the end.</label>
          <label className="flex items-center gap-2 text-sm"><input type="radio" checked={many} onChange={() => setMany(true)} /> More than once, while the customer stays silent</label>
          {many ? (
            <div className="ml-6 flex gap-2">
              <SelectField label="Up to" value={maxSends} onChange={(e) => setMaxSends(e.target.value)}>{[2, 3, 4, 5].map((n) => <option key={n} value={n}>{n} messages</option>)}</SelectField>
              <TextField label="Every (hours)" type="number" min={1} max={168} value={gap} onChange={(e) => setGap(e.target.value)} className="w-28" />
            </div>
          ) : null}
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium text-mist-800">The message</legend>
          <label className="flex items-center gap-2 text-sm"><input type="radio" checked={who === 'ai'} onChange={() => setWho('ai')} /> The AI employee writes it from the conversation</label>
          {who === 'ai' ? <div className="ml-6"><TextField label="What should it aim for? (optional)" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Ask if they still want the offer" /></div> : null}
          <label className="flex items-center gap-2 text-sm"><input type="radio" checked={who === 'text'} onChange={() => setWho('text')} /> I write it</label>
          {who === 'text' ? <div className="ml-6"><TextAreaField label="Message" value={message} maxLength={1000} onChange={(e) => setMessage(e.target.value)} rows={3} /></div> : null}
        </fieldset>

        <FormError error={save.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={save.isPending} disabled={invalid}>Schedule follow-up</Button>
        </div>
      </form>
    </Modal>
  );
}
