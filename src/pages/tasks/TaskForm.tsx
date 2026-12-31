import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import api from '@/api';
import type { Task } from '@/api/types';
import { useAction } from '@/api/hooks';
import { useLookup } from '@/lib/useLookup';
import { Field, Modal } from '@/components/ui';
import { addDays, today, uid } from '@/lib/format';
import { useRole } from '@/lib/role';

const schema = z.object({
  jobId: z.string().min(1, 'Choose a job'),
  title: z.string().trim().min(2, 'Enter a task title'),
  description: z.string().optional().default(''),
  assigneeId: z.string(),
  foremanId: z.string(),
  startDate: z.string().min(1, 'Pick a start date'),
  dueDate: z.string().min(1, 'Pick a due date'),
  plannedHours: z.coerce.number({ invalid_type_error: 'Enter hours' }).min(0.5, 'At least 0.5 hours').max(2000, 'Too many hours'),
  status: z.enum(['To do', 'In progress', 'Done']),
  checklist: z.string().optional().default(''),
}).refine((v) => v.dueDate >= v.startDate, { path: ['dueDate'], message: 'Due date must be on or after the start date' });
type F = z.infer<typeof schema>;

export default function TaskForm({ open, onClose, task, jobId }: { open: boolean; onClose: () => void; task?: Task; jobId?: string }) {
  const L = useLookup();
  const { can } = useRole();
  const { register, handleSubmit, reset, watch, setValue, formState: { errors } } = useForm<F>({ resolver: zodResolver(schema) });
  useEffect(() => {
    if (!open) return;
    if (task) reset({ ...task, assigneeId: task.assigneeId ?? '', foremanId: task.foremanId ?? '', checklist: task.checklist.map((c) => c.label).join('\n') });
    else {
      const j = L.job(jobId);
      reset({ jobId: jobId ?? '', title: '', description: '', assigneeId: '', foremanId: j?.memberIds.find((id) => L.member(id)?.role === 'Foreman') ?? '', startDate: j && j.startDate > today() ? j.startDate : today(), dueDate: addDays(j && j.startDate > today() ? j.startDate : today(), 2), plannedHours: 8, status: 'To do', checklist: '' });
    }
  }, [open, task, jobId]); // eslint-disable-line react-hooks/exhaustive-deps
  const create = useAction(api.tasks.create, { success: (t) => `Task “${t.title}” added` });
  const update = useAction(api.tasks.update, { success: 'Task updated' });
  const remove = useAction(api.tasks.remove, { success: 'Task deleted' });
  const jid = watch('jobId');
  const job = L.job(jid);
  const people = L.members.filter((m) => m.role !== 'Owner');
  const crewFirst = [...people].sort((a, b) => Number(job?.memberIds.includes(b.id)) - Number(job?.memberIds.includes(a.id)));

  const submit = async (v: F) => {
    const labels = (v.checklist ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
    const checklist = labels.map((label) => task?.checklist.find((c) => c.label === label) ?? { id: uid('ck-'), label, done: false });
    const data = { ...v, assigneeId: v.assigneeId || null, foremanId: v.foremanId || null, checklist };
    const r = task ? await update.run(task.id, data) : await create.run(data);
    if (r) onClose();
  };
  return (
    <Modal open={open} onClose={onClose} title={task ? 'Edit task' : 'Add task'} sub="Tasks carry the foreman, crew member, dates and planned hours." size="wide"
      footer={<>
        {task && <button className="btn btn-ghost" style={{ marginRight: 'auto', color: 'var(--danger)' }} onClick={async () => { if (await remove.run(task.id)) onClose(); }}>Delete</button>}
        <button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={handleSubmit(submit)}>{task ? 'Save' : 'Add task'}</button>
      </>}>
      <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
        <div className="grid g2">
          <Field label="Job" error={errors.jobId?.message}>
            <select className={`select ${errors.jobId ? 'invalid' : ''}`} {...register('jobId')} disabled={!!jobId && !task}>
              <option value="">Choose a job…</option>
              {L.jobs.filter((j) => j.status !== 'Completed' || j.id === task?.jobId).map((j) => <option key={j.id} value={j.id}>{j.number} · {j.name}</option>)}
            </select>
          </Field>
          <Field label="Title" error={errors.title?.message}><input className={`input ${errors.title ? 'invalid' : ''}`} {...register('title')} /></Field>
          <Field label="Assigned to" hint={job ? 'Crew on this job is listed first' : undefined}>
            <select className="select" {...register('assigneeId')}><option value="">Unassigned</option>{crewFirst.map((m) => <option key={m.id} value={m.id}>{m.name} · {m.role}{job?.memberIds.includes(m.id) ? '' : ' (not on job)'}</option>)}</select>
          </Field>
          <Field label="Foreman"><select className="select" {...register('foremanId')}><option value="">None</option>{people.filter((m) => m.role === 'Foreman').map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
        </div>
        <div className="grid g4">
          <Field label="Start" error={errors.startDate?.message}><input type="date" className="input" {...register('startDate', { onChange: (e) => { if (watch('dueDate') < e.target.value) setValue('dueDate', e.target.value); } })} /></Field>
          <Field label="Due" error={errors.dueDate?.message}><input type="date" className={`input ${errors.dueDate ? 'invalid' : ''}`} {...register('dueDate')} /></Field>
          <Field label="Planned hours" error={errors.plannedHours?.message}><input className={`input ${errors.plannedHours ? 'invalid' : ''}`} inputMode="decimal" {...register('plannedHours')} /></Field>
          <Field label="Status"><select className="select" {...register('status')}>{['To do', 'In progress', 'Done'].filter((s) => s !== 'Done' || can('completeTask') || task?.status === 'Done').map((s) => <option key={s}>{s}</option>)}</select></Field>
        </div>
        <Field label="Description" optional><textarea className="textarea" {...register('description')} /></Field>
        <Field label="Checklist" optional hint="One step per line. The crew ticks these off in the app."><textarea className="textarea" placeholder={'Layout boxes\nPull wire\nMake up devices'} {...register('checklist')} /></Field>
        <button hidden />
      </form>
    </Modal>
  );
}
