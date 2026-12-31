import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import api from '@/api';
import type { Client } from '@/api/types';
import { useAction, useAccount } from '@/api/hooks';
import { AddressInput, Field, Modal } from '@/components/ui';
import { today, inputPhone } from '@/lib/format';

const schema = z.object({
  name: z.string().trim().min(2, 'Enter the client name'),
  // Only the name is needed to get started; the rest can be filled in later.
  contactName: z.string().trim().optional().default(''),
  email: z.union([z.literal(''), z.string().trim().email('Enter a valid email')]).optional().default(''),
  phone: z.union([z.literal(''), z.string().trim().regex(/^\(\d{3}\) \d{3}-\d{4}$/, 'Enter a 10-digit phone number')]).optional().default(''),
  address: z.string().trim().optional().default(''),
  laborRate: z.coerce.number({ invalid_type_error: 'Enter a rate' }).positive('Must be more than $0').max(500, 'That rate looks too high'),
  notes: z.string().optional().default(''),
});
type F = z.infer<typeof schema>;

export default function ClientForm({ open, onClose, client, onSaved }: { open: boolean; onClose: () => void; client?: Client; onSaved?: (c: Client) => void }) {
  const { data: account } = useAccount();
  const { register, handleSubmit, reset, formState: { errors } } = useForm<F>({ resolver: zodResolver(schema) });
  useEffect(() => {
    if (open) reset(client ? { ...client, phone: inputPhone(client.phone ?? '') } : { laborRate: account?.company.defaultLaborRate ?? 50, notes: '' } as F);
  }, [open, client, account, reset]);
  const create = useAction(api.clients.create, { success: (c) => `Client ${c.name} added` });
  const update = useAction(api.clients.update, { success: 'Client updated' });
  const submit = async (v: F) => {
    const r = client ? await update.run(client.id, v) : await create.run({ ...v, createdAt: today() });
    if (r) { onClose(); onSaved?.(r); }
  };
  const err = (k: keyof F) => errors[k]?.message as string | undefined;
  const cls = (k: keyof F) => `input ${errors[k] ? 'invalid' : ''}`;
  return (
    <Modal open={open} onClose={onClose} title={client ? 'Edit client' : 'Add client'} sub="A client carries its own labor rate, so every estimate is priced right."
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={handleSubmit(submit)} disabled={create.pending || update.pending}>{client ? 'Save changes' : 'Add client'}</button></>}>
      <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
        <div className="grid g2">
          <Field label="Client name" error={err('name')}><input className={cls('name')} {...register('name')} /></Field>
          <Field label="Labor rate" error={err('laborRate')} hint="Used on this client's estimates">
            <div className="input-group"><span className="pre">$</span><input className={`${cls('laborRate')} has-pre has-post`} inputMode="decimal" {...register('laborRate')} /><span className="post">/hr</span></div>
          </Field>
          <Field label="Contact name" optional error={err('contactName')}><input className={cls('contactName')} {...register('contactName')} /></Field>
          <Field label="Phone" optional error={err('phone')}>
            <input className={cls('phone')} type="tel" inputMode="tel" maxLength={14} placeholder="(614) 555-1234"
              {...register('phone', { onChange: (e) => { e.target.value = inputPhone(e.target.value); } })} />
          </Field>
        </div>
        <Field label="Email" optional error={err('email')}><input className={cls('email')} type="email" {...register('email')} /></Field>
        <Field label="Address" optional error={err('address')}><AddressInput className={cls('address')} {...register('address')} /></Field>
        <Field label="Notes" optional><textarea className="textarea" {...register('notes')} /></Field>
        <button hidden />
      </form>
    </Modal>
  );
}
