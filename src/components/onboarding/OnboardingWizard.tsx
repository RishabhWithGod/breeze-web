// First-run setup for a new company: check the company profile, invite the team, add the first project.
// Shown once to an owner or admin. Every step can be skipped, and so can the whole thing.
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { CheckCircle2, FolderKanban, Plus, ScanLine, Trash2, Users } from 'lucide-react';
import api from '@/api';
import { useAccount, useList } from '@/api/hooks';
import type { Project } from '@/api/types';
import { Field, Modal, Stepper, useConfirm, useToast } from '@/components/ui';
import { addDays, inputPhone, today } from '@/lib/format';
import { useRole } from '@/lib/role';
import { ONBOARDING_STEPS, INVITE_ROLES, checkFirstProject, checkInvites, needsOnboarding, type InviteRow } from '@/lib/onboarding';

const DONE = ONBOARDING_STEPS.length;

export default function OnboardingWizard() {
  const { data: account } = useAccount();
  const membersQ = useList('members');
  const me = membersQ.isSuccess ? membersQ.data.find((m) => m.email.toLowerCase() === account?.user.email.toLowerCase()) : undefined;
  const { previewing } = useRole();
  const due = needsOnboarding(account, me, previewing);
  // Once open, stay open until the person closes it, even after the server marks setup done on the last step.
  const [open, setOpen] = useState(false);
  useEffect(() => { if (due) setOpen(true); }, [due]);

  const [step, setStep] = useState(0);
  const [project, setProject] = useState<Project | null>(null);
  const qc = useQueryClient();
  const nav = useNavigate();
  const confirm = useConfirm();
  const asking = useRef(false);

  const markDone = async () => {
    try { await api.account.completeOnboarding(); } catch { /* shown again next time; nothing else to do */ }
    qc.invalidateQueries({ queryKey: ['account'] });
  };
  const close = () => setOpen(false);
  const skipAll = async () => {
    if (asking.current) return;
    asking.current = true;
    const ok = await confirm({ title: 'Skip setup?', body: 'You can fill these in any time from Settings, Team and Projects.', confirmLabel: 'Skip setup', cancelLabel: 'Keep going' });
    asking.current = false;
    if (ok) { await markDone(); close(); }
  };
  const goNext = async () => {
    const n = step + 1;
    setStep(n);
    if (n === DONE) await markDone();
  };
  if (!open || !account) return null;
  const finished = step === DONE;
  return (
    <Modal open size="wide" onClose={finished ? close : skipAll}
      title={finished ? 'You’re all set' : `Welcome to Breeze, ${account.user.name.split(' ')[0]}`}
      sub={finished ? 'Here are a few good places to start.' : 'Three quick steps to get your workspace ready. You can skip any of them.'}>
      <div className="stack">
        <Stepper steps={[...ONBOARDING_STEPS]} current={step} />
        {step === 0 && <CompanyStep onNext={goNext} onSkipAll={skipAll} />}
        {step === 1 && <InviteStep onNext={goNext} onBack={() => setStep(0)} onSkipAll={skipAll} />}
        {step === 2 && <ProjectStep onNext={(p) => { setProject(p); void goNext(); }} onBack={() => setStep(1)} onSkipAll={skipAll} />}
        {finished && <DoneStep project={project} go={(to) => { close(); nav(to); }} />}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ shared footer */
function Foot({ onBack, onSkipAll, onSkip, primary, pending }: { onBack?: () => void; onSkipAll: () => void; onSkip?: () => void; primary: string; pending?: boolean }) {
  return (
    <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
      <button type="button" className="btn btn-ghost" onClick={onSkipAll}>Skip setup</button>
      <div className="row" style={{ gap: 8 }}>
        {onBack && <button type="button" className="btn btn-secondary" onClick={onBack}>Back</button>}
        {onSkip && <button type="button" className="btn btn-secondary" onClick={onSkip}>Skip this step</button>}
        <button type="submit" className="btn btn-primary" disabled={pending}>{pending ? 'Saving…' : primary}</button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 1. company profile */
const optional = (re: RegExp, msg: string) => z.string().trim().refine((v) => !v || re.test(v), msg);
const companySchema = z.object({
  name: z.string().trim().min(2, 'Enter the company name'),
  phone: z.union([z.literal(''), z.string().trim().regex(/^\(\d{3}\) \d{3}-\d{4}$/, 'Enter a 10-digit phone number')]).optional().default(''),
  email: z.string().trim().refine((v) => !v || z.string().email().safeParse(v).success, 'Enter a valid email'),
  address: z.string().trim(),
  city: z.string().trim(),
  state: optional(/^[A-Za-z]{2}$/, '2-letter code'),
  zip: optional(/^\d{5}(-\d{4})?$/, '5-digit ZIP'),
  licenseNo: z.string().trim(),
  defaultLaborRate: z.coerce.number().positive('Enter a rate').max(10000),
  defaultMarkupPct: z.coerce.number().min(0, 'Can’t be negative').max(200),
  defaultTaxPct: z.coerce.number().min(0, 'Can’t be negative').max(25),
});
type CF = z.infer<typeof companySchema>;

function CompanyStep({ onNext, onSkipAll }: { onNext: () => void; onSkipAll: () => void }) {
  const { data: account } = useAccount();
  const toast = useToast();
  const qc = useQueryClient();
  const [pending, setPending] = useState(false);
  const { register, handleSubmit, reset, formState: { errors, isDirty } } = useForm<CF>({ resolver: zodResolver(companySchema) });
  useEffect(() => { if (account) reset({ ...account.company, state: account.company.state.toUpperCase(), phone: inputPhone(account.company.phone ?? '') }); }, [account?.company.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const e = (k: keyof CF) => errors[k]?.message as string | undefined;
  const c = (k: keyof CF) => `input ${errors[k] ? 'invalid' : ''}`;
  const submit = async (v: CF) => {
    if (!isDirty) return onNext();
    setPending(true);
    try {
      await api.account.updateCompany({ ...v, state: v.state.toUpperCase() });
      qc.invalidateQueries({ queryKey: ['account'] });
      onNext();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Couldn’t save the company profile. Please try again.');
    } finally { setPending(false); }
  };
  return (
    <form className="stack" noValidate onSubmit={handleSubmit(submit)}>
      <div className="muted">This shows on your estimates, change orders and invoices. Check it over and fill in anything missing.</div>
      <div className="grid g2">
        <Field label="Company name" error={e('name')}><input className={c('name')} {...register('name')} /></Field>
        <Field label="Electrical license #" optional><input className="input" {...register('licenseNo')} /></Field>
        <Field label="Phone" optional error={e('phone')}><input className={c('phone')} type="tel" inputMode="tel" maxLength={14} placeholder="(614) 555-1234" {...register('phone', { onChange: (ev) => { ev.target.value = inputPhone(ev.target.value); } })} /></Field>
        <Field label="Billing email" optional error={e('email')}><input className={c('email')} type="email" {...register('email')} /></Field>
      </div>
      <Field label="Street address" optional><input className="input" {...register('address')} /></Field>
      <div className="grid g3">
        <Field label="City" optional><input className="input" {...register('city')} /></Field>
        <Field label="State" optional error={e('state')}><input className={c('state')} maxLength={2} {...register('state')} /></Field>
        <Field label="ZIP" optional error={e('zip')}><input className={c('zip')} {...register('zip')} /></Field>
      </div>
      <div className="grid g3">
        <Field label="Default labor rate" error={e('defaultLaborRate')}><div className="input-group"><span className="pre">$</span><input className={`${c('defaultLaborRate')} has-pre has-post`} inputMode="decimal" {...register('defaultLaborRate')} /><span className="post">/hr</span></div></Field>
        <Field label="Default markup" error={e('defaultMarkupPct')}><div className="input-group"><input className={`${c('defaultMarkupPct')} has-post`} inputMode="decimal" {...register('defaultMarkupPct')} /><span className="post">%</span></div></Field>
        <Field label="Default sales tax" error={e('defaultTaxPct')}><div className="input-group"><input className={`${c('defaultTaxPct')} has-post`} inputMode="decimal" {...register('defaultTaxPct')} /><span className="post">%</span></div></Field>
      </div>
      <Foot onSkipAll={onSkipAll} primary="Save and continue" pending={pending} />
    </form>
  );
}

/* ------------------------------------------------------------------ 2. invite the team */
const blankRow = (): InviteRow => ({ name: '', email: '', role: 'Journeyman' });

function InviteStep({ onNext, onBack, onSkipAll }: { onNext: () => void; onBack: () => void; onSkipAll: () => void }) {
  const { data: account } = useAccount();
  const members = useList('members').data;
  const toast = useToast();
  const qc = useQueryClient();
  const [rows, setRows] = useState<InviteRow[]>([blankRow()]);
  const [errors, setErrors] = useState<Record<number, { name?: string; email?: string }>>({});
  const [seatsError, setSeatsError] = useState<string>();
  const [pending, setPending] = useState(false);
  const openSeats = Math.max(0, (account?.subscription.seats ?? 0) - members.length);
  const set = (i: number, patch: Partial<InviteRow>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const check = checkInvites(rows, members.map((m) => m.email), openSeats);
    setErrors(check.errors);
    setSeatsError(check.seatsError);
    if (Object.keys(check.errors).length || check.seatsError) return;
    if (!check.ready.length) return onNext();
    setPending(true);
    const failed: InviteRow[] = [];
    const failErrors: Record<number, { email?: string }> = {};
    for (const r of check.ready) {
      try {
        await api.members.invite({ ...r, phone: '', teamId: null, hourlyCost: 35 });
      } catch (err) {
        failErrors[failed.length] = { email: err instanceof Error ? err.message : 'Couldn’t send this invitation' };
        failed.push(r);
      }
    }
    setPending(false);
    qc.invalidateQueries({ queryKey: ['members'] });
    const sent = check.ready.length - failed.length;
    if (sent) toast.success(`${sent} invitation${sent === 1 ? '' : 's'} sent`);
    if (failed.length) { setRows(failed); setErrors(failErrors); return; }
    onNext();
  };

  return (
    <form className="stack" noValidate onSubmit={submit}>
      <div className="muted">Each person gets an email with a link to join. Field roles use the Field App on their phone. {openSeats > 0 ? `You have ${openSeats} open seat${openSeats === 1 ? '' : 's'}.` : 'All seats on your plan are in use; you can add seats later in Settings.'}</div>
      {rows.map((r, i) => (
        <div key={i} className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.3fr) minmax(0,1fr) auto', gap: 8, alignItems: 'start' }}>
          <Field label={i === 0 ? 'Name' : ''} error={errors[i]?.name}><input className={`input ${errors[i]?.name ? 'invalid' : ''}`} aria-label="Name" placeholder="Full name" value={r.name} onChange={(e) => set(i, { name: e.target.value })} /></Field>
          <Field label={i === 0 ? 'Email' : ''} error={errors[i]?.email}><input className={`input ${errors[i]?.email ? 'invalid' : ''}`} aria-label="Email" type="email" placeholder="name@company.com" value={r.email} onChange={(e) => set(i, { email: e.target.value })} /></Field>
          <Field label={i === 0 ? 'Role' : ''}><select className="select" aria-label="Role" value={r.role} onChange={(e) => set(i, { role: e.target.value as InviteRow['role'] })}>{INVITE_ROLES.map((x) => <option key={x}>{x}</option>)}</select></Field>
          <div style={{ paddingTop: i === 0 ? 24 : 0 }}>
            <button type="button" className="btn btn-ghost btn-icon" aria-label="Remove this person" disabled={rows.length === 1}
              onClick={() => { setRows((x) => x.filter((_, j) => j !== i)); setErrors({}); }}><Trash2 size={16} /></button>
          </div>
        </div>
      ))}
      <div><button type="button" className="btn btn-secondary btn-sm" onClick={() => setRows((x) => [...x, blankRow()])}><Plus size={15} />Add another person</button></div>
      {seatsError && <div className="small" style={{ color: 'var(--danger-text)' }} role="alert">{seatsError}</div>}
      <Foot onBack={onBack} onSkip={onNext} onSkipAll={onSkipAll} primary={rows.some((r) => r.name.trim() || r.email.trim()) ? 'Send invitations' : 'Continue'} pending={pending} />
    </form>
  );
}

/* ------------------------------------------------------------------ 3. first project */
const NEW_CLIENT = '__new';

function ProjectStep({ onNext, onBack, onSkipAll }: { onNext: (p: Project | null) => void; onBack: () => void; onSkipAll: () => void }) {
  const { data: account } = useAccount();
  const clients = useList('clients').data;
  const members = useList('members').data;
  const toast = useToast();
  const qc = useQueryClient();
  const [clientId, setClientId] = useState(NEW_CLIENT);
  const [newClientName, setNewClientName] = useState('');
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [errors, setErrors] = useState<Partial<Record<'client' | 'name', string>>>({});
  const [pending, setPending] = useState(false);
  const me = members.find((m) => m.email.toLowerCase() === account?.user.email.toLowerCase());

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const existing = clientId === NEW_CLIENT ? '' : clientId;
    const errs = checkFirstProject({ clientId: existing, newClientName, name, address });
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setPending(true);
    try {
      const cid = existing || (await api.clients.create({
        name: newClientName.trim(), contactName: '', email: '', phone: '', address: '', notes: '',
        laborRate: account?.company.defaultLaborRate ?? 50, createdAt: today(),
      })).id;
      const p = await api.projects.create({
        clientId: cid, name: name.trim(), address: address.trim(), startDate: today(), endDate: addDays(today(), 30),
        memberIds: me ? [me.id] : [], status: 'Bidding', description: '', createdAt: today(),
      });
      qc.invalidateQueries();
      toast.success(`Project ${p.name} added`);
      onNext(p);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Couldn’t add the project. Please try again.');
    } finally { setPending(false); }
  };

  return (
    <form className="stack" noValidate onSubmit={submit}>
      <div className="muted">A project ties a client, a job site and your crew together. Takeoffs, estimates and jobs all hang off it.</div>
      <div className="grid g2">
        <Field label="Client or general contractor" error={errors.client}>
          {clients.length > 0
            ? <select className={`select ${errors.client ? 'invalid' : ''}`} value={clientId} onChange={(e) => setClientId(e.target.value)}>
                <option value={NEW_CLIENT}>+ New client…</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            : <input className={`input ${errors.client ? 'invalid' : ''}`} placeholder="e.g. Turner Construction" value={newClientName} onChange={(e) => setNewClientName(e.target.value)} />}
        </Field>
        <Field label="Project name" error={errors.name}><input className={`input ${errors.name ? 'invalid' : ''}`} placeholder="e.g. Main St. office build-out" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      </div>
      {clients.length > 0 && clientId === NEW_CLIENT && (
        <Field label="New client name" error={errors.client}><input className={`input ${errors.client ? 'invalid' : ''}`} value={newClientName} onChange={(e) => setNewClientName(e.target.value)} /></Field>
      )}
      <Field label="Site address" optional><input className="input" value={address} onChange={(e) => setAddress(e.target.value)} /></Field>
      <Foot onBack={onBack} onSkip={() => onNext(null)} onSkipAll={onSkipAll} primary="Add project" pending={pending} />
    </form>
  );
}

/* ------------------------------------------------------------------ done */
function DoneStep({ project, go }: { project: Project | null; go: (to: string) => void }) {
  const tiles = [
    project
      ? { icon: <FolderKanban size={20} />, title: `Open ${project.name}`, body: 'Add dates, the crew and notes.', to: `/projects/${project.id}` }
      : { icon: <FolderKanban size={20} />, title: 'Add a project', body: 'Link a client, a site and your crew.', to: '/projects?new=1' },
    { icon: <ScanLine size={20} />, title: 'Start a takeoff', body: 'Upload drawings and get counts to review.', to: '/takeoffs?new=1' },
    { icon: <Users size={20} />, title: 'Manage your team', body: 'Roles, crews and invitations.', to: '/team' },
  ];
  return (
    <div className="stack">
      <div className="row" style={{ gap: 10 }}><CheckCircle2 size={22} style={{ color: 'var(--ok-text)' }} /><span>Your workspace is ready. You can change anything here later in Settings.</span></div>
      <div className="radio-cards">
        {tiles.map((t) => (
          <button key={t.to} type="button" className="radio-card" style={{ flexDirection: 'column', textAlign: 'left' }} onClick={() => go(t.to)}>
            {t.icon}<b>{t.title}</b><span className="muted small">{t.body}</span>
          </button>
        ))}
      </div>
      <div className="row" style={{ justifyContent: 'flex-end', borderTop: '1px solid var(--border)', paddingTop: 14 }}>
        <button type="button" className="btn btn-primary" onClick={() => go('/')}>Go to dashboard</button>
      </div>
    </div>
  );
}
