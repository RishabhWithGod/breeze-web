import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { UserPlus, Users, Pencil, Trash2, Send, Check, Plus } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import type { Member, Role } from '@/api/types';
import { Avatar, Badge, Card, Field, Menu, Modal, PageHeader, Progress, SearchInput, useConfirm } from '@/components/ui';
import { fmtDate, inputPhone, money } from '@/lib/format';
import { useRole } from '@/lib/role';
import { PermissionsCard } from './Permissions';

const ROLES: Role[] = ['Admin', 'Project Manager', 'Estimator', 'Foreman', 'Journeyman', 'Apprentice'];
const schema = z.object({
  name: z.string().trim().min(2, 'Enter a name'),
  email: z.string().trim().email('Enter a valid email'),
  phone: z.string().trim().refine((v) => !v || /^\(\d{3}\) \d{3}-\d{4}$/.test(v), 'Enter a 10-digit phone number'),
  role: z.enum(['Owner', 'Admin', 'Project Manager', 'Estimator', 'Foreman', 'Journeyman', 'Apprentice']),
  teamId: z.string(),
  hourlyCost: z.coerce.number().min(0, 'Can’t be negative').max(500),
});
type F = z.infer<typeof schema>;

export default function Team() {
  const { role } = useRole();
  const isAdmin = role === 'Owner' || role === 'Admin';
  const { data: account } = useAccount();
  const members = useList('members').data;
  const teams = useList('teams').data;
  const confirm = useConfirm();
  const [q, setQ] = useState('');
  const [form, setForm] = useState<Member | 'new' | null>(null);
  const [activating, setActivating] = useState<Member | null>(null);
  const [teamName, setTeamName] = useState('');
  const resend = useAction(api.members.resend, { success: (m) => `Invitation re-sent to ${m.email}` });
  const remove = useAction(api.members.remove, { success: 'Member removed' });
  const addTeam = useAction(api.teams.create, { success: (t) => `Team ${t.name} added` });
  const delTeam = useAction(api.teams.remove, { success: 'Team removed' });
  const seats = account?.subscription.seats ?? 0;
  const rows = members.filter((m) => !q || `${m.name} ${m.email} ${m.role}`.toLowerCase().includes(q.toLowerCase()));

  return (
    <div className="page">
      <PageHeader title="Team" sub="Invite the crew, set roles and teams. Seats are tracked automatically."
        actions={isAdmin && <button className="btn btn-primary" onClick={() => setForm('new')} disabled={members.length >= seats}><UserPlus size={16} />Invite member</button>} />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)', alignItems: 'start' }}>
        <Card pad={false}>
          <div className="toolbar"><SearchInput value={q} onChange={setQ} placeholder="Search people" /></div>
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Name</th><th>Role</th><th className="hide-sm">Team</th><th className="num hide-sm">Cost/hr</th><th>Status</th><th /></tr></thead>
            <tbody>{rows.map((m) => (
              <tr key={m.id}>
                <td><div className="row"><Avatar name={m.name} /><div><b>{m.name}</b><div className="muted small">{m.email}</div></div></div></td>
                <td>{m.role}</td>
                <td className="hide-sm">{teams.find((t) => t.id === m.teamId)?.name ?? <span className="muted">—</span>}</td>
                <td className="num hide-sm">{money(m.hourlyCost)}</td>
                <td><Badge>{m.status}</Badge>{m.status === 'Invited' && <div className="muted small">sent {fmtDate(m.invitedAt)}</div>}</td>
                <td className="right">{isAdmin && <Menu>
                  <button onClick={() => setForm(m)}><Pencil size={15} />Edit</button>
                  {m.status === 'Invited' && <button onClick={() => resend.run(m.id)}><Send size={15} />Resend invitation</button>}
                  {m.status === 'Invited' && <button onClick={() => setActivating(m)}><Check size={15} />Mark as accepted</button>}
                  {m.role !== 'Owner' && <button className="danger" onClick={async () => { if (await confirm({ title: `Remove ${m.name}?`, body: 'They lose access right away and their seat is freed.', confirmLabel: 'Remove', danger: true })) remove.run(m.id); }}><Trash2 size={15} />Remove</button>}
                </Menu>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
        <div className="stack">
          <Card title="Seats">
            <div className="row between"><b style={{ fontSize: 22 }}>{members.length} / {seats}</b><span className="muted">{seats - members.length} available</span></div>
            <div className="mt8"><Progress value={(members.length / Math.max(1, seats)) * 100} /></div>
            <Link to="/settings?tab=subscription" className="btn btn-secondary btn-sm mt16">Change seats</Link>
          </Card>
          <PermissionsCard />
          <Card title="Teams" sub="Crews you schedule together">
            {teams.map((t) => (
              <div key={t.id} className="list-row"><Users size={16} className="muted" /><b style={{ flex: 1 }}>{t.name}</b><span className="muted small">{members.filter((m) => m.teamId === t.id).length} people</span>
                <button className="btn btn-ghost btn-icon btn-sm" aria-label={`Remove ${t.name}`} onClick={async () => { if (await confirm({ title: `Remove ${t.name}?`, body: 'Members stay on the account without a team.', confirmLabel: 'Remove', danger: true })) delTeam.run(t.id); }}><Trash2 size={14} /></button></div>
            ))}
            <form className="row mt16" onSubmit={async (e) => { e.preventDefault(); if (teamName.trim().length >= 2 && (await addTeam.run({ name: teamName.trim() }))) setTeamName(''); }}>
              <input className="input" placeholder="New team name" value={teamName} onChange={(e) => setTeamName(e.target.value)} />
              <button className="btn btn-secondary" disabled={teamName.trim().length < 2}><Plus size={15} />Add</button>
            </form>
          </Card>
        </div>
      </div>
      <MemberForm member={form} onClose={() => setForm(null)} />
      <ActivateMember member={activating} onClose={() => setActivating(null)} />
    </div>
  );
}

/** Gives an invited member a password directly, so they can actually sign in without the email step. */
function ActivateMember({ member, onClose }: { member: Member | null; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const activate = useAction(api.members.activate, { success: (m) => `${m.name} can now sign in`, silentError: true });
  useEffect(() => { if (member) { setPassword(''); setErr(''); } }, [member]);
  const submit = async () => {
    if (password.length < 8) return setErr('Use at least 8 characters');
    if (!member) return;
    try { if (await activate.run(member.id, password)) onClose(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Modal open={!!member} onClose={onClose} title="Mark as accepted" sub={member ? `Set a password for ${member.name} so they can sign in right away, without the invitation email.` : undefined}
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={activate.pending} onClick={submit}>Activate</button></>}>
      <Field label="Temporary password" hint={err ? undefined : 'At least 8 characters. Share it with them directly.'} error={err}>
        <input className={`input ${err ? 'invalid' : ''}`} type="password" autoComplete="new-password" value={password} onChange={(e) => { setPassword(e.target.value); setErr(''); }} />
      </Field>
    </Modal>
  );
}

function MemberForm({ member, onClose }: { member: Member | 'new' | null; onClose: () => void }) {
  const teams = useList('teams').data;
  const { register, handleSubmit, reset, setError, formState: { errors } } = useForm<F>({ resolver: zodResolver(schema) });
  useEffect(() => {
    if (member === 'new') reset({ name: '', email: '', phone: '', role: 'Journeyman', teamId: '', hourlyCost: 35 });
    else if (member) reset({ ...member, teamId: member.teamId ?? '', phone: inputPhone(member.phone ?? '') });
  }, [member, reset]);
  const invite = useAction(api.members.invite, { success: (m) => `Invitation sent to ${m.email}`, silentError: true });
  const update = useAction(api.members.update, { success: 'Member updated' });
  const submit = async (v: F) => {
    const data = { ...v, teamId: v.teamId || null };
    if (member === 'new') {
      try { if (await invite.run(data)) onClose(); } catch (e) { setError('email', { message: (e as Error).message }); }
    } else if (member && (await update.run(member.id, data))) onClose();
  };
  const isOwner = member !== 'new' && member?.role === 'Owner';
  return (
    <Modal open={!!member} onClose={onClose} title={member === 'new' ? 'Invite a team member' : 'Edit member'} sub={member === 'new' ? 'They get an email with a link to set up the Field App.' : undefined}
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={handleSubmit(submit)}>{member === 'new' ? 'Send invitation' : 'Save'}</button></>}>
      <form className="stack" noValidate onSubmit={handleSubmit(submit)}>
        <div className="grid g2">
          <Field label="Full name" error={errors.name?.message}><input className={`input ${errors.name ? 'invalid' : ''}`} {...register('name')} /></Field>
          <Field label="Email" error={errors.email?.message}><input className={`input ${errors.email ? 'invalid' : ''}`} type="email" disabled={member !== 'new'} {...register('email')} /></Field>
          <Field label="Mobile" optional error={errors.phone?.message}><input className={`input ${errors.phone ? 'invalid' : ''}`} type="tel" inputMode="tel" maxLength={14} placeholder="(614) 555-1234" {...register('phone', { onChange: (ev) => { ev.target.value = inputPhone(ev.target.value); } })} /></Field>
          <Field label="Role"><select className="select" disabled={isOwner} {...register('role')}>{(isOwner ? ['Owner', ...ROLES] : ROLES).map((r) => <option key={r}>{r}</option>)}</select></Field>
          <Field label="Team" optional><select className="select" {...register('teamId')}><option value="">No team</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>
          <Field label="Employee Pay Rate" hint="Hourly. Used for job costing, never shown to the crew" error={errors.hourlyCost?.message}><div className="input-group"><span className="pre">$</span><input className="input has-pre has-post" inputMode="decimal" {...register('hourlyCost')} /><span className="post">/hr</span></div></Field>
        </div>
        <button hidden />
      </form>
    </Modal>
  );
}
