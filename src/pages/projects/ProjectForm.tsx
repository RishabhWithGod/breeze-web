import { useEffect, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import api from '@/api';
import type { Project } from '@/api/types';
import { useAccount, useAction, useList } from '@/api/hooks';
import { AddressInput, Avatar, Field, Modal } from '@/components/ui';
import { addDays, today } from '@/lib/format';
import ClientForm from '@/pages/clients/ClientForm';

const NEW_CLIENT = '__new';

const schema = z.object({
  clientId: z.string().min(1, 'Choose a client'),
  name: z.string().trim().min(2, 'Enter a project name'),
  address: z.string().trim().optional().default(''),
  startDate: z.string().min(1, 'Pick a start date'),
  endDate: z.string().min(1, 'Pick an end date'),
  status: z.enum(['Bidding', 'Active', 'Completed', 'On Hold']),
  memberIds: z.array(z.string()),
  description: z.string().optional().default(''),
}).refine((v) => v.endDate >= v.startDate, { path: ['endDate'], message: 'End date must be on or after the start date' });
type F = z.infer<typeof schema>;

export default function ProjectForm({ open, onClose, project, clientId, onSaved }: { open: boolean; onClose: () => void; project?: Project; clientId?: string; onSaved?: (p: Project) => void }) {
  const clients = useList('clients').data;
  const members = useList('members').data;
  const { data: account } = useAccount();
  const me = members.find((m) => m.email.toLowerCase() === account?.user.email.toLowerCase());
  const [newClient, setNewClient] = useState(false);
  const { register, handleSubmit, reset, control, setValue, formState: { errors } } = useForm<F>({ resolver: zodResolver(schema) });
  useEffect(() => {
    if (open) reset(project ?? { clientId: clientId ?? '', status: 'Bidding', startDate: today(), endDate: addDays(today(), 30), memberIds: me ? [me.id] : [], description: '', name: '', address: '' });
  }, [open, project, clientId, reset, me?.id]);
  const create = useAction(api.projects.create, { success: (p) => `Project ${p.name} added` });
  const update = useAction(api.projects.update, { success: 'Project updated' });
  const submit = async (v: F) => {
    const r = project ? await update.run(project.id, v) : await create.run({ ...v, createdAt: today() });
    if (r) { onClose(); onSaved?.(r); }
  };
  return (
    <Modal open={open} onClose={onClose} title={project ? 'Edit project' : 'Add project'} sub="A project links the client, site, dates and crew." size="wide"
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={handleSubmit(submit)}>{project ? 'Save changes' : 'Add project'}</button></>}>
      <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
        <div className="grid g2">
          <Field label="Client" error={errors.clientId?.message}>
            <Controller control={control} name="clientId" render={({ field }) => (
              <select className={`select ${errors.clientId ? 'invalid' : ''}`} name={field.name} ref={field.ref} onBlur={field.onBlur} value={field.value ?? ''}
                onChange={(e) => (e.target.value === NEW_CLIENT ? setNewClient(true) : field.onChange(e.target.value))}>
                <option value="">{clients.length ? 'Choose a client…' : 'No clients yet'}</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                <option value={NEW_CLIENT}>+ New client…</option>
              </select>
            )} />
          </Field>
          <Field label="Project name" error={errors.name?.message}><input className={`input ${errors.name ? 'invalid' : ''}`} {...register('name')} /></Field>
        </div>
        <Field label="Site address" optional error={errors.address?.message}><AddressInput className={`input ${errors.address ? 'invalid' : ''}`} {...register('address')} /></Field>
        <div className="grid g3">
          <Field label="Start date" error={errors.startDate?.message}><input type="date" className="input" {...register('startDate')} /></Field>
          <Field label="End date" error={errors.endDate?.message}><input type="date" className={`input ${errors.endDate ? 'invalid' : ''}`} {...register('endDate')} /></Field>
          <Field label="Status"><select className="select" {...register('status')}>{['Bidding', 'Active', 'On Hold', 'Completed'].map((s) => <option key={s}>{s}</option>)}</select></Field>
        </div>
        <Field label="Project team" hint="Who can see and work on this project">
          <Controller control={control} name="memberIds" render={({ field }) => (
            <div className="grid g3" style={{ gap: 8 }}>
              {members.map((m) => {
                const on = field.value?.includes(m.id);
                return (
                  <label key={m.id} className={`radio-card ${on ? 'on' : ''}`} style={{ padding: '8px 10px', alignItems: 'center' }}>
                    <input type="checkbox" checked={!!on} onChange={() => field.onChange(on ? field.value.filter((x) => x !== m.id) : [...(field.value ?? []), m.id])} />
                    <Avatar name={m.name} /><div style={{ minWidth: 0 }}><div className="truncate strong small">{m.name}</div><div className="muted small">{m.role}</div></div>
                  </label>
                );
              })}
            </div>
          )} />
        </Field>
        <Field label="Description" optional><textarea className="textarea" {...register('description')} /></Field>
        <button hidden />
      </form>
      <ClientForm open={newClient} onClose={() => setNewClient(false)} onSaved={(c) => setValue('clientId', c.id, { shouldValidate: true })} />
    </Modal>
  );
}
