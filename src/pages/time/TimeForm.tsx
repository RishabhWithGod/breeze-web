import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import api from '@/api';
import type { TimeEntry } from '@/api/types';
import { useAction, useList } from '@/api/hooks';
import { useLookup } from '@/lib/useLookup';
import { Field, Modal } from '@/components/ui';
import { hm, today, workedMinutes } from '@/lib/format';

const schema = z.object({
  memberId: z.string().min(1, 'Choose who worked'),
  jobId: z.string().min(1, 'Choose a job'),
  taskId: z.string(),
  date: z.string().min(1, 'Pick a date').refine((d) => d <= today(), 'Time can’t be logged in the future'),
  start: z.string().regex(/^\d{2}:\d{2}$/, 'Start time'),
  end: z.string().regex(/^\d{2}:\d{2}$/, 'End time'),
  breakMin: z.coerce.number().min(0, 'Can’t be negative').max(240, 'Up to 240 minutes'),
  billable: z.boolean(),
  description: z.string().trim().min(3, 'Say what was done'),
}).refine((v) => workedMinutes(v.start, v.end, 0) > v.breakMin, { path: ['breakMin'], message: 'Break is longer than the shift' })
  .refine((v) => workedMinutes(v.start, v.end, 0) <= 16 * 60, { path: ['end'], message: 'Shifts over 16 hours need two entries' });
type F = z.infer<typeof schema>;

export default function TimeForm({ open, onClose, entry, jobId, onSaved }: { open: boolean; onClose: () => void; entry?: TimeEntry; jobId?: string; onSaved?: (t: TimeEntry) => void }) {
  const L = useLookup();
  const tasks = useList('tasks').data;
  const { register, handleSubmit, reset, watch, formState: { errors } } = useForm<F>({ resolver: zodResolver(schema) });
  useEffect(() => {
    if (!open) return;
    reset(entry ? { ...entry, taskId: entry.taskId ?? '' } : { memberId: '', jobId: jobId ?? '', taskId: '', date: today(), start: '07:00', end: '15:30', breakMin: 30, billable: true, description: '' });
  }, [open, entry, jobId, reset]);
  const create = useAction(api.time.create, { success: (t) => `Logged ${hm(workedMinutes(t.start, t.end, t.breakMin))}` });
  const update = useAction(api.time.update, { success: 'Time entry updated' });
  const v = watch();
  const mins = v.start && v.end ? workedMinutes(v.start, v.end, +v.breakMin || 0) : 0;
  const job = L.job(v.jobId);
  const submit = (status: TimeEntry['status']) => handleSubmit(async (f) => {
    const data = { ...f, taskId: f.taskId || null };
    const r = entry ? await update.run(entry.id, data) : await create.run({ ...data, status, source: 'Web' });
    if (r) { onClose(); onSaved?.(r); }
  });
  return (
    <Modal open={open} onClose={onClose} title={entry ? `Edit time entry #${entry.number}` : 'Log time'} sub="Log a block of time against a job and task. Hours are worked out for you."
      footer={entry ? <><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={submit(entry.status)}>Save</button></> : <>
        <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn btn-secondary" onClick={submit('Draft')}>Save draft</button>
        <button className="btn btn-primary" onClick={submit('Submitted')}>Submit for approval</button>
      </>}>
      <form className="stack" noValidate onSubmit={submit('Submitted')}>
        <div className="grid g2">
          <Field label="Who" error={errors.memberId?.message}>
            <select className={`select ${errors.memberId ? 'invalid' : ''}`} {...register('memberId')} disabled={!!entry}><option value="">Choose…</option>{L.members.map((m) => <option key={m.id} value={m.id}>{m.name} · {m.role}</option>)}</select>
          </Field>
          <Field label="Date" error={errors.date?.message}><input type="date" className={`input ${errors.date ? 'invalid' : ''}`} max={today()} {...register('date')} /></Field>
          <Field label="Job" error={errors.jobId?.message}>
            <select className={`select ${errors.jobId ? 'invalid' : ''}`} {...register('jobId')}><option value="">Choose…</option>{L.jobs.filter((j) => j.status !== 'Completed' || j.id === entry?.jobId).map((j) => <option key={j.id} value={j.id}>{j.number} · {j.name}</option>)}</select>
          </Field>
          <Field label="Task" optional>
            <select className="select" {...register('taskId')}><option value="">No specific task</option>{tasks.filter((t) => t.jobId === v.jobId).map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}</select>
          </Field>
        </div>
        <div className="grid g4" style={{ alignItems: 'start' }}>
          <Field label="Start" error={errors.start?.message}><input type="time" className="input" {...register('start')} /></Field>
          <Field label="End" error={errors.end?.message}><input type="time" className={`input ${errors.end ? 'invalid' : ''}`} {...register('end')} /></Field>
          <Field label="Break (min)" error={errors.breakMin?.message}><input className={`input ${errors.breakMin ? 'invalid' : ''}`} inputMode="numeric" {...register('breakMin')} /></Field>
          <Field label="Hours"><div className="input" style={{ display: 'flex', alignItems: 'center', fontWeight: 600, background: 'var(--surface-2)' }}>{(mins / 60).toFixed(2)} ({hm(mins)})</div></Field>
        </div>
        {mins > 480 && <div className="alert warn">{hm(mins - 480)} of this is overtime (over 8 hours in a day).</div>}
        <Field label="What was done" error={errors.description?.message}><textarea className={`textarea ${errors.description ? 'invalid' : ''}`} placeholder="Rough-in for break room receptacles, pulled #12 THHN." {...register('description')} /></Field>
        <label className="check"><input type="checkbox" {...register('billable')} />Billable{job ? ` to ${L.clientOfProject(job.projectId)?.name}` : ''}</label>
        <button hidden />
      </form>
    </Modal>
  );
}
