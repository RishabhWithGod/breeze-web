import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { HardHat, Plus } from 'lucide-react';
import { JOB_TYPES, type JobType, type Role } from '@/api/types';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { estimateTotals } from '@/api/calc';
import { useLookup } from '@/lib/useLookup';
import { AddressInput, Avatar, Card, Field, Modal, PageHeader } from '@/components/ui';
import { addDays, inputPhone, money, today } from '@/lib/format';

const schema = z.object({
  projectId: z.string().min(1, 'Choose a project'),
  estimateIds: z.array(z.string()),
  name: z.string().trim().min(2, 'Enter a job name'),
  siteAddress: z.string().trim().min(3, 'Enter the site address'),
  startDate: z.string().min(1, 'Pick a start date'),
  endDate: z.string().min(1, 'Pick an end date'),
  teamId: z.string(),
  memberIds: z.array(z.string()).min(1, 'Assign at least one crew member'),
  type: z.enum(JOB_TYPES as [JobType, ...JobType[]]),
  description: z.string().optional().default(''),
  starterTasks: z.boolean(),
}).refine((v) => v.endDate >= v.startDate, { path: ['endDate'], message: 'End date must be on or after the start date' });
type F = z.infer<typeof schema>;

export default function JobNew() {
  const [params] = useSearchParams();
  const [adding, setAdding] = useState<'member' | 'team' | null>(null);
  const [newTeam, setNewTeam] = useState<string | null>(null);
  const nav = useNavigate();
  const L = useLookup();
  const estimates = useList('estimates').data;
  const create = useAction(api.jobs.create, { success: (j) => `Job ${j.number} created` });
  const addTask = useAction(api.tasks.create);
  const { register, handleSubmit, watch, setValue, getValues, control, reset, formState: { errors, isSubmitting } } = useForm<F>({
    resolver: zodResolver(schema),
    defaultValues: { projectId: '', estimateIds: [], name: '', siteAddress: '', startDate: addDays(today(), 1), endDate: addDays(today(), 10), teamId: '', memberIds: [], type: 'Commercial', description: '', starterTasks: true },
  });

  // Prefill from ?estimate= or ?project=
  useEffect(() => {
    const e = estimates.find((x) => x.id === params.get('estimate'));
    const pid = e?.projectId ?? params.get('project') ?? '';
    const p = L.project(pid);
    if (!p) return;
    reset({
      projectId: p.id, estimateIds: e ? [e.id] : estimates.filter((x) => x.projectId === p.id && x.status === 'Approved' && !x.jobId).map((x) => x.id),
      name: p.name, siteAddress: p.address, startDate: p.startDate >= today() ? p.startDate : addDays(today(), 1), endDate: p.endDate > today() ? p.endDate : addDays(today(), 10),
      teamId: '', memberIds: p.memberIds.filter((id) => ['Foreman', 'Journeyman', 'Apprentice'].includes(L.member(id)?.role ?? '')), type: 'Commercial',
      description: e ? `Per ${e.number}: ${e.title}` : p.description, starterTasks: true,
    });
  }, [estimates.length, L.projects.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const pid = watch('projectId');
  const chosen = watch('estimateIds');
  const available = useMemo(() => estimates.filter((e) => e.projectId === pid && !e.jobId && e.status !== 'Declined'), [estimates, pid]);
  const selected = available.filter((e) => chosen.includes(e.id));
  const total = selected.reduce((a, e) => a + estimateTotals(e).total, 0);
  const crew = L.members.filter((m) => m.role !== 'Owner');
  // A team made here is picked once it shows up in the list (the select can't hold a value it has no option for).
  useEffect(() => { if (newTeam && L.teams.some((t) => t.id === newTeam)) { setValue('teamId', newTeam); setNewTeam(null); } }, [newTeam, L.teams, setValue]);

  const submit = async (v: F) => {
    const { starterTasks, ...data } = v;
    const j = await create.run({ ...data, teamId: data.teamId || null });
    if (!j) return;
    if (starterTasks) {
      const foreman = v.memberIds.find((id) => L.member(id)?.role === 'Foreman') ?? null;
      // Spread starter tasks across every worker on the crew, not just the first one found.
      const workers = v.memberIds.filter((id) => L.member(id)?.role !== 'Foreman');
      const pool = workers.length ? workers : foreman ? [foreman] : [];
      const sections = new Map<string, number>();
      selected.forEach((e) => e.lines.forEach((l) => sections.set(l.section, (sections.get(l.section) ?? 0) + l.qty * l.laborHours)));
      let day = 0;
      let i = 0;
      for (const [s, hrs] of sections) {
        if (hrs < 1) continue;
        const days = Math.max(1, Math.ceil(hrs / 16));
        const assigneeId = pool.length ? pool[i % pool.length] : null;
        i++;
        await addTask.run({ jobId: j.id, title: `${s} installation`, description: `From ${selected.map((e) => e.number).join(', ')}`, assigneeId, foremanId: foreman, startDate: addDays(v.startDate, day), dueDate: addDays(v.startDate, Math.min(day + days, Math.max(0, (new Date(v.endDate).getTime() - new Date(v.startDate).getTime()) / 864e5))), plannedHours: Math.round(hrs), status: 'To do', checklist: [] });
        day += Math.max(1, Math.floor(days / 2));
      }
    }
    nav(`/jobs/${j.id}`);
  };

  return (
    <div className="page" style={{ maxWidth: 980 }}>
      <PageHeader crumbs={[['Jobs', '/jobs'], ['New job']]} title="Create job" sub="One step turns an approved estimate into a job with a site, dates and crew." />
      <form onSubmit={handleSubmit(submit)} noValidate className="stack">
        <Card title="Scope">
          <div className="stack">
            <Field label="Project" error={errors.projectId?.message}>
              <select className={`select ${errors.projectId ? 'invalid' : ''}`} {...register('projectId', { onChange: (e) => { const p = L.project(e.target.value); if (p) { setValue('name', p.name); setValue('siteAddress', p.address); setValue('estimateIds', estimates.filter((x) => x.projectId === p.id && x.status === 'Approved' && !x.jobId).map((x) => x.id)); } } })}>
                <option value="">Choose a project…</option>
                {L.projects.filter((p) => p.status !== 'Completed').map((p) => <option key={p.id} value={p.id}>{p.name} · {L.client(p.clientId)?.name}</option>)}
              </select>
            </Field>
            {pid && (
              <Field label="Estimates to include" hint={available.length ? 'Pick which estimates and addenda make up this job.' : 'No open estimates on this project. You can still create the job and add scope later.'}>
                <Controller control={control} name="estimateIds" render={({ field }) => (
                  <div className="stack" style={{ gap: 8 }}>
                    {available.map((e) => {
                      const on = field.value.includes(e.id);
                      return (
                        <label key={e.id} className={`radio-card ${on ? 'on' : ''}`}>
                          <input type="checkbox" checked={on} onChange={() => field.onChange(on ? field.value.filter((x) => x !== e.id) : [...field.value, e.id])} />
                          <div style={{ flex: 1 }}><b>{e.number}</b> · {e.title}<div className="muted small">{e.status}{e.status !== 'Approved' && ' (will be marked approved)'}</div></div>
                          <b className="mono">{money(estimateTotals(e).total)}</b>
                        </label>
                      );
                    })}
                    {available.length > 0 && <div className="row between"><span className="muted">Contract value</span><b className="mono" style={{ fontSize: 18 }}>{money(total)}</b></div>}
                  </div>
                )} />
              </Field>
            )}
          </div>
        </Card>
        <Card title="Job details">
          <div className="stack">
            <div className="grid g2">
              <Field label="Job name" error={errors.name?.message}><input className={`input ${errors.name ? 'invalid' : ''}`} {...register('name')} /></Field>
              <Field label="Site address" error={errors.siteAddress?.message} hint="Crew check-in is geofenced to this address"><AddressInput className={`input ${errors.siteAddress ? 'invalid' : ''}`} {...register('siteAddress')} /></Field>
              <Field label="Start date" error={errors.startDate?.message}><input type="date" className="input" {...register('startDate')} /></Field>
              <Field label="End date" error={errors.endDate?.message}><input type="date" className={`input ${errors.endDate ? 'invalid' : ''}`} {...register('endDate')} /></Field>
            </div>
            <Field label="Job type">
              <div className="radio-cards">{JOB_TYPES.map((t) => (
                <label key={t} className={`radio-card ${watch('type') === t ? 'on' : ''}`}><input type="radio" value={t} {...register('type')} />{t}</label>
              ))}</div>
            </Field>
            <Field label="Description" optional><textarea className="textarea" {...register('description')} /></Field>
          </div>
        </Card>
        <Card title="Crew" sub="Tasks on this job are handed to this crew.">
          <div className="stack">
            <Field label={<span className="row between" style={{ display: 'flex' }}>Team<button type="button" className="btn btn-ghost btn-sm" style={{ height: 'auto', padding: 0, color: 'var(--brand)' }} onClick={() => setAdding('team')}><Plus size={14} />New team</button></span>} optional>
              <select className="select" {...register('teamId', { onChange: (e) => { if (e.target.value) setValue('memberIds', L.members.filter((m) => m.teamId === e.target.value).map((m) => m.id), { shouldValidate: true }); } })}>
                <option value="">No team, pick people below</option>
                {L.teams.map((t) => <option key={t.id} value={t.id}>{t.name} ({L.members.filter((m) => m.teamId === t.id).length})</option>)}
              </select>
            </Field>
            <Controller control={control} name="memberIds" render={({ field }) => (
              <div className="grid g3" style={{ gap: 8 }}>
                {crew.map((m) => {
                  const on = field.value.includes(m.id);
                  return (
                    <label key={m.id} className={`radio-card ${on ? 'on' : ''}`} style={{ padding: '8px 10px', alignItems: 'center' }}>
                      <input type="checkbox" checked={on} onChange={() => field.onChange(on ? field.value.filter((x) => x !== m.id) : [...field.value, m.id])} />
                      <Avatar name={m.name} /><div><div className="strong small">{m.name}</div><div className="muted small">{m.role}</div></div>
                    </label>
                  );
                })}
              </div>
            )} />
            <div><button type="button" className="btn btn-secondary btn-sm" onClick={() => setAdding('member')}><Plus size={14} />Add member</button></div>
            {errors.memberIds && <span className="small" style={{ color: 'var(--danger)' }}>{errors.memberIds.message}</span>}
            <label className="check"><input type="checkbox" {...register('starterTasks')} />Create starter tasks from the estimate sections, with planned hours from the estimate's labor</label>
          </div>
        </Card>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-secondary" onClick={() => nav(-1)}>Cancel</button>
          <button className="btn btn-primary btn-lg" disabled={isSubmitting}><HardHat size={16} />Create job</button>
        </div>
      </form>
      <QuickMember open={adding === 'member'} onClose={() => setAdding(null)} onAdded={(id) => setValue('memberIds', [...getValues('memberIds'), id], { shouldValidate: true })} />
      <QuickTeam open={adding === 'team'} onClose={() => setAdding(null)} ticked={watch('memberIds')} onAdded={setNewTeam} />
    </div>
  );
}

const CREW_ROLES: Role[] = ['Foreman', 'Journeyman', 'Apprentice', 'Project Manager', 'Estimator', 'Admin'];

/** Adds a team member without leaving the job; they get the usual invitation and come back ticked. */
function QuickMember({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: (id: string) => void }) {
  const [f, setF] = useState({ name: '', email: '', phone: '', role: 'Journeyman' as Role });
  const [err, setErr] = useState('');
  const invite = useAction(api.members.invite, { success: (m) => `${m.name} added. An invitation went to ${m.email}`, silentError: true });
  useEffect(() => { if (open) { setF({ name: '', email: '', phone: '', role: 'Journeyman' }); setErr(''); } }, [open]);
  const save = async () => {
    if (f.name.trim().length < 2) return setErr('Enter their name');
    if (!/^\S+@\S+\.\S+$/.test(f.email.trim())) return setErr('Enter a valid email, so they can sign in to the app');
    try {
      const m = await invite.run({ name: f.name.trim(), email: f.email.trim(), phone: f.phone.trim(), role: f.role, teamId: null, hourlyCost: 35 });
      if (m) { onAdded(m.id); onClose(); }
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal open={open} onClose={onClose} title="Add a team member" sub="They are added to your team and ticked for this job. Set their pay rate later on the Team page."
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button><button type="button" className="btn btn-primary" disabled={invite.pending} onClick={save}>Add member</button></>}>
      <div className="stack">
        <div className="grid g2">
          <Field label="Full name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="Role"><select className="select" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as Role })}>{CREW_ROLES.map((r) => <option key={r}>{r}</option>)}</select></Field>
          <Field label="Email"><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
          <Field label="Mobile" optional><input className="input" type="tel" inputMode="tel" maxLength={14} placeholder="(614) 555-1234" value={f.phone} onChange={(e) => setF({ ...f, phone: inputPhone(e.target.value) })} /></Field>
        </div>
        {err && <div className="alert danger">{err}</div>}
      </div>
    </Modal>
  );
}

/** Makes a new team without leaving the job. The people already ticked join it, and it's picked for this job. */
function QuickTeam({ open, onClose, ticked, onAdded }: { open: boolean; onClose: () => void; ticked: string[]; onAdded: (id: string) => void }) {
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const add = useAction(api.teams.create, { success: (t) => `Team ${t.name} created` });
  const move = useAction(api.members.update);
  useEffect(() => { if (open) { setName(''); setErr(''); } }, [open]);
  const save = async () => {
    if (name.trim().length < 2) return setErr('Enter a team name');
    const t = await add.run({ name: name.trim() });
    if (!t) return;
    for (const id of ticked) await move.run(id, { teamId: t.id });
    onAdded(t.id); onClose();
  };
  return (
    <Modal open={open} onClose={onClose} title="New team" size="narrow"
      sub={ticked.length ? `The ${ticked.length} ${ticked.length === 1 ? 'person' : 'people'} ticked below join this team.` : 'Tick people below first to put them on it, or add them later on the Team page.'}
      footer={<><button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button><button type="button" className="btn btn-primary" disabled={add.pending} onClick={save}>Create team</button></>}>
      <Field label="Team name" error={err || undefined}><input className="input" value={name} placeholder="e.g. Crew B" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }} /></Field>
    </Modal>
  );
}
