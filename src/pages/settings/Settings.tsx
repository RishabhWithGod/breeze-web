import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Download, KeyRound, RotateCcw, Printer, Link2 } from 'lucide-react';
import { billsCsv, customersCsv, downloadText, invoicesCsv } from '@/lib/quickbooks';
import api, { type ApiError } from '@/api';
import { useServer } from '@/api/http';
import { useAccount, useAction, useList, useSnapshot } from '@/api/hooks';
import { PLANS, subscriptionTotal } from '@/api/calc';
import type { BillingCycle, PlanKey } from '@/api/types';
import { AddressInput, Card, Field, Modal, PageHeader, Seg, Tabs, useConfirm, useToast } from '@/components/ui';
import { fmtDate, inputPhone, money, today } from '@/lib/format';
import { getTheme, setTheme, type Theme } from '@/lib/theme';
import TwoFactorCard from './TwoFactor';
import FailuresTab from './Failures';
import { useRole } from '@/lib/role';

type Tab = 'company' | 'subscription' | 'profile' | 'integrations' | 'preferences' | 'failures';

const companySchema = z.object({
  name: z.string().trim().min(2, 'Enter the company name'),
  phone: z.string().trim().regex(/^\(\d{3}\) \d{3}-\d{4}$/, 'Enter a 10-digit phone number'),
  email: z.string().trim().email('Enter a valid email'),
  address: z.string().trim().min(3, 'Enter the address'),
  city: z.string().trim().min(2, 'Enter the city'),
  state: z.string().trim().regex(/^[A-Za-z]{2}$/, '2-letter code'),
  zip: z.string().trim().regex(/^\d{5}(-\d{4})?$/, '5-digit ZIP'),
  licenseNo: z.string().optional().default(''),
  defaultLaborRate: z.coerce.number().positive('Enter a rate'),
  defaultMarkupPct: z.coerce.number().min(0).max(200),
  defaultTaxPct: z.coerce.number().min(0).max(25),
});
type CF = z.infer<typeof companySchema>;

export default function Settings() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) ?? 'company';
  const { field } = useRole();
  return (
    <div className="page" style={{ maxWidth: 1040 }}>
      <PageHeader title="Settings" />
      <Tabs value={tab} onChange={(t) => setParams(t === 'company' ? {} : { tab: t })} tabs={[{ key: 'company', label: 'Company' }, { key: 'subscription', label: 'Plan & billing' }, { key: 'profile', label: 'My profile' }, { key: 'integrations', label: 'Integrations' }, { key: 'preferences', label: 'Preferences & data' }, ...(field ? [] : [{ key: 'failures' as Tab, label: 'Failures' }])]} />
      {tab === 'company' && <CompanyTab />}
      {tab === 'subscription' && <SubscriptionTab />}
      {tab === 'profile' && <ProfileTab />}
      {tab === 'preferences' && <PreferencesTab />}
      {tab === 'integrations' && <IntegrationsTab />}
      {tab === 'failures' && !field && <FailuresTab />}
    </div>
  );
}

function CompanyTab() {
  const { data: account } = useAccount();
  const save = useAction(api.account.updateCompany, { success: 'Company profile saved' });
  const { register, handleSubmit, reset, setValue, formState: { errors, isDirty } } = useForm<CF>({ resolver: zodResolver(companySchema) });
  useEffect(() => { if (account) reset({ ...account.company, phone: inputPhone(account.company.phone ?? '') }); }, [account, reset]);
  const qc = useQueryClient();
  const e = (k: keyof CF) => errors[k]?.message as string | undefined;
  const c = (k: keyof CF) => `input ${errors[k] ? 'invalid' : ''}`;
  return (
    <form onSubmit={handleSubmit(async (v) => { if (await save.run(v)) { qc.invalidateQueries({ queryKey: ['account'] }); reset(v); } })} noValidate className="stack">
      <Card title="Company profile" sub="Shown on estimates, change orders and invoices.">
        <div className="stack">
          <div className="grid g2">
            <Field label="Company name" error={e('name')}><input className={c('name')} {...register('name')} /></Field>
            <Field label="Electrical license #" optional><input className="input" {...register('licenseNo')} /></Field>
            <Field label="Phone" error={e('phone')}><input className={c('phone')} type="tel" inputMode="tel" maxLength={14} placeholder="(614) 555-1234" {...register('phone', { onChange: (ev) => { ev.target.value = inputPhone(ev.target.value); } })} /></Field>
            <Field label="Billing email" error={e('email')}><input className={c('email')} {...register('email')} /></Field>
          </div>
          <Field label="Street address" error={e('address')}><AddressInput className={c('address')} fill="street" {...register('address')} onPlace={(a) => { const o = { shouldDirty: true, shouldValidate: true }; if (a.city) setValue('city', a.city, o); if (a.state) setValue('state', a.state, o); if (a.zip) setValue('zip', a.zip, o); }} /></Field>
          <div className="grid g3">
            <Field label="City" error={e('city')}><input className={c('city')} {...register('city')} /></Field>
            <Field label="State" error={e('state')}><input className={c('state')} maxLength={2} {...register('state')} /></Field>
            <Field label="ZIP" error={e('zip')}><input className={c('zip')} {...register('zip')} /></Field>
          </div>
        </div>
      </Card>
      <Card title="Estimating defaults" sub="Used for new estimates and change orders. A client's own labor rate wins.">
        <div className="grid g3">
          <Field label="Default labor rate" error={e('defaultLaborRate')}><div className="input-group"><span className="pre">$</span><input className={`${c('defaultLaborRate')} has-pre has-post`} {...register('defaultLaborRate')} /><span className="post">/hr</span></div></Field>
          <Field label="Default markup" error={e('defaultMarkupPct')}><div className="input-group"><input className={`${c('defaultMarkupPct')} has-post`} {...register('defaultMarkupPct')} /><span className="post">%</span></div></Field>
          <Field label="Default sales tax" error={e('defaultTaxPct')}><div className="input-group"><input className={`${c('defaultTaxPct')} has-post`} {...register('defaultTaxPct')} /><span className="post">%</span></div></Field>
        </div>
      </Card>
      <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn btn-primary" disabled={!isDirty || save.pending}>Save changes</button></div>
    </form>
  );
}

function SubscriptionTab() {
  const { data: account } = useAccount();
  const members = useList('members').data;
  const qc = useQueryClient();
  const confirm = useConfirm();
  const s = account?.subscription;
  const [plan, setPlan] = useState<PlanKey>('growth');
  const [seats, setSeats] = useState(1);
  const [cycle, setCycle] = useState<BillingCycle>('annual');
  useEffect(() => { if (s) { setPlan(s.plan); setSeats(s.seats); setCycle(s.cycle); } }, [s]);
  const change = useAction(api.account.changePlan, { success: 'Plan updated' });
  const activate = useAction(api.account.activate, { success: 'Subscription active. Thanks!' });
  const [card, setCard] = useState('');
  // Real card payments on: the card is entered on Stripe's page, never here.
  const live = useQuery({ queryKey: ['onlinePay'], queryFn: api.onlinePay.status }).data?.cards ?? false;
  const checkout = useAction(api.account.checkout, {});
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const back = params.get('checkout');
  useEffect(() => {
    if (!back) return;
    if (back === 'done') { toast.success('Thanks! Your subscription turns active as soon as the payment is confirmed.'); qc.invalidateQueries({ queryKey: ['account'] }); }
    setParams({ tab: 'subscription' }, { replace: true });
  }, [back]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!account || !s) return null;
  const digits = card.replace(/\D/g, '');
  const changed = plan !== s.plan || seats !== s.seats || cycle !== s.cycle;
  const tooFew = seats < members.length;
  return (
    <div className="stack">
      {s.status === 'trialing' && <Card title="Free trial" sub={`Ends ${fmtDate(s.trialEndsAt)}. Add a card to keep your workspace running after that.`}>
        {live ? <div className="row wrap between">
          <span className="muted small">You enter your card on Stripe's secure page, then come straight back here.</span>
          <button className="btn btn-primary" disabled={checkout.pending} onClick={async () => { const r = await checkout.run(); if (r) window.location.assign(r.url); }}>
            Subscribe for {money(subscriptionTotal(s.plan, s.seats, s.cycle))}/{s.cycle === 'annual' ? 'yr' : 'mo'}
          </button>
        </div> : <div className="row wrap" style={{ alignItems: 'flex-end' }}>
          <Field label="Card number" hint="Test mode: no payment is taken."><input className="input mono" style={{ width: 240 }} inputMode="numeric" placeholder="4242 4242 4242 4242" value={card} onChange={(e) => setCard(e.target.value.replace(/[^\d ]/g, '').slice(0, 19))} /></Field>
          <button className="btn btn-ghost" onClick={() => setCard('4242 4242 4242 4242')}>Use test card</button>
          <button className="btn btn-primary" disabled={digits.length < 13 || activate.pending} onClick={async () => { if (await activate.run({ last4: digits.slice(-4), brand: /^4/.test(digits) ? 'Visa' : /^5/.test(digits) ? 'Mastercard' : 'Card' })) qc.invalidateQueries({ queryKey: ['account'] }); }}>
            Subscribe for {money(subscriptionTotal(s.plan, s.seats, s.cycle))}/{s.cycle === 'annual' ? 'yr' : 'mo'}
          </button>
        </div>}
      </Card>}
      <Card title="Current plan">
        <div className="row wrap between">
          <div><b style={{ fontSize: 18 }}>{PLANS[s.plan].name}</b><div className="muted">{s.seats} seats · billed {s.cycle === 'annual' ? 'annually' : 'monthly'} · {s.status === 'trialing' ? `trial ends ${fmtDate(s.trialEndsAt)}` : `renews ${fmtDate(s.renewsAt)}`}</div></div>
          <div className="right"><b style={{ fontSize: 18 }}>{money(subscriptionTotal(s.plan, s.seats, s.cycle))}</b><div className="muted small">per {s.cycle === 'annual' ? 'year' : 'month'} · {s.status === 'trialing' ? 'no card yet' : `${s.cardBrand} •••• ${s.cardLast4}`}</div></div>
        </div>
      </Card>
      <Card title="Change plan or seats">
        <div className="plan-grid">
          {(Object.keys(PLANS) as PlanKey[]).map((k) => (
            <div key={k} className={`plan ${plan === k ? 'on' : ''}`} onClick={() => setPlan(k)} role="radio" aria-checked={plan === k} tabIndex={0}>
              <div className="row between"><h3>{PLANS[k].name}</h3>{s.plan === k && <span className="badge b-ok">Current</span>}</div>
              <div className="price" style={{ fontSize: 26 }}>${PLANS[k].price}<small> /user/month</small></div>
              <ul>{PLANS[k].features.slice(0, 4).map((f) => <li key={f}><Check size={14} />{f}</li>)}</ul>
            </div>
          ))}
        </div>
        <div className="grid g3 mt16" style={{ alignItems: 'end' }}>
          <Field label="Seats" error={tooFew ? `You have ${members.length} members` : undefined}><input className={`input ${tooFew ? 'invalid' : ''}`} inputMode="numeric" value={seats} onChange={(e) => setSeats(Math.max(1, parseInt(e.target.value.replace(/\D/g, '') || '1', 10)))} /></Field>
          <Field label="Billing"><Seg value={cycle} onChange={setCycle} options={[{ key: 'monthly', label: 'Monthly' }, { key: 'annual', label: 'Annual' }]} /></Field>
          <div className="right"><div className="muted small">New total</div><b style={{ fontSize: 20 }}>{money(subscriptionTotal(plan, seats, cycle))}</b><div className="muted small">per {cycle === 'annual' ? 'year' : 'month'}</div></div>
        </div>
        <div className="row mt16" style={{ justifyContent: 'flex-end' }}>
          <button className="btn btn-primary" disabled={!changed || tooFew} onClick={async () => {
            if (await confirm({ title: 'Update your plan?', body: `${PLANS[plan].name}, ${seats} seats, billed ${cycle}. ${live ? "Your plan changes now, and we'll confirm the new price with you before your next bill." : 'No charge is taken here.'}`, confirmLabel: 'Update plan' }) && (await change.run(plan, seats, cycle))) qc.invalidateQueries({ queryKey: ['account'] });
          }}>Update plan</button>
        </div>
      </Card>
      <Card title="Receipts" pad={false}>
        <table className="table"><thead><tr><th>Receipt</th><th>Date</th><th>Description</th><th className="num">Amount</th><th /></tr></thead><tbody>
          {account.receipts.map((r) => <tr key={r.id}><td className="strong">{r.number}</td><td>{fmtDate(r.date)}</td><td>{r.description}</td><td className="num">{money(r.amount)}</td><td className="right"><button className="btn btn-ghost btn-icon btn-sm" onClick={() => window.print()} aria-label="Print receipt"><Printer size={14} /></button></td></tr>)}
        </tbody></table>
      </Card>
      <p className="muted small">Terms accepted by {account.termsSigner} on {fmtDate(account.termsAcceptedAt)}.</p>
    </div>
  );
}

export function ProfileTab() {
  const { data: account } = useAccount();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  useEffect(() => { if (account) { setName(account.user.name); setTitle(account.user.title); } }, [account]);
  const save = useAction(api.account.updateUser, { success: 'Profile saved' });
  return (
    <div className="stack">
    <Card title="My profile">
      <div className="grid g2">
        <Field label="Full name" error={name.trim().length < 2 ? 'Enter your name' : undefined}><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Job title"><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label="Email" hint="Contact support to change your sign-in email"><input className="input" value={account?.user.email ?? ''} readOnly /></Field>
      </div>
      <div className="row mt16" style={{ justifyContent: 'flex-end' }}><button className="btn btn-primary" disabled={name.trim().length < 2} onClick={async () => { if (await save.run({ name: name.trim(), title: title.trim() })) qc.invalidateQueries({ queryKey: ['account'] }); }}>Save</button></div>
    </Card>
    <PasswordCard />
    <TwoFactorCard />
    </div>
  );
}

function PasswordCard() {
  const toast = useToast();
  const email = useAccount().data?.user.email ?? '';
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [errors, setErrors] = useState<{ current?: string; password?: string; again?: string }>({});
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const errs: typeof errors = {};
    if (!current) errs.current = 'Enter your current password';
    if (next.length < 8) errs.password = 'Use at least 8 characters';
    else if (next === current) errs.password = 'Choose a password different from your current one';
    if (!errs.password && again !== next) errs.again = "The passwords don't match";
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      await api.auth.changePassword(current, next);
      setCurrent(''); setNext(''); setAgain('');
      toast.success(useServer ? 'Password changed. Other devices were signed out.' : 'Password changed');
    } catch (err) {
      const x = err as ApiError;
      setErrors(x.field === 'current' ? { current: x.message } : { password: x.message });
    } finally { setBusy(false); }
  };
  return (
    <Card title={<span className="row" style={{ gap: 8 }}><KeyRound size={18} />Password</span>} sub="Change the password you sign in with. You'll stay signed in here.">
      <form onSubmit={submit} noValidate aria-label="Change password">
        <input type="text" autoComplete="username" value={email} readOnly hidden />
        <div className="grid g3">
          <Field label="Current password" error={errors.current}><input className={`input ${errors.current ? 'invalid' : ''}`} type="password" autoComplete="current-password" value={current} onChange={(e) => { setCurrent(e.target.value); setErrors({ ...errors, current: undefined }); }} /></Field>
          <Field label="New password" hint={errors.password ? undefined : 'At least 8 characters'} error={errors.password}><input className={`input ${errors.password ? 'invalid' : ''}`} type="password" autoComplete="new-password" value={next} onChange={(e) => { setNext(e.target.value); setErrors({ ...errors, password: undefined }); }} /></Field>
          <Field label="Confirm new password" error={errors.again}><input className={`input ${errors.again ? 'invalid' : ''}`} type="password" autoComplete="new-password" value={again} onChange={(e) => { setAgain(e.target.value); setErrors({ ...errors, again: undefined }); }} /></Field>
        </div>
        <div className="row mt16" style={{ justifyContent: 'flex-end' }}><button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Change password'}</button></div>
      </form>
    </Card>
  );
}

/** Downloads everything this person can see as one JSON file, straight from where the data lives. */
async function downloadBackup() {
  const db = await api.snapshot();
  downloadText(`breeze-backup-${today()}.json`, JSON.stringify(db, null, 2), 'application/json');
}

function PreferencesTab() {
  const [theme, setT] = useState<Theme>(getTheme());
  const toast = useToast();
  const { data: account } = useAccount();
  const [resetOpen, setResetOpen] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const isOwner = useRole().real === 'Owner' || !useServer;
  const backup = async () => {
    setBackingUp(true);
    try { await downloadBackup(); } catch { toast.error("Sorry, we couldn't make the backup just now. Please try again."); } finally { setBackingUp(false); }
  };
  return (
    <div className="stack">
      <Card title="Appearance">
        <Field label="Theme"><Seg value={theme} onChange={(t) => { setTheme(t); setT(t); }} options={[{ key: 'light', label: 'Light' }, { key: 'dark', label: 'Dark' }]} /></Field>
      </Card>
      <Card title="Your data" sub={useServer ? 'Your workspace is saved on the Breeze server. Download a copy of everything you can see any time.' : 'In this preview, everything is stored in this browser only.'}>
        <div className="row wrap">
          <button className="btn btn-secondary" onClick={backup} disabled={backingUp}><Download size={15} />{backingUp ? 'Preparing…' : 'Download a backup (JSON)'}</button>
          {isOwner && <button className="btn btn-secondary" onClick={() => setResetOpen(true)}><RotateCcw size={15} />{useServer ? 'Erase and load sample data' : 'Reset to sample data'}</button>}
        </div>
      </Card>
      {resetOpen && account && <ResetDialog company={account.company.name} onClose={() => setResetOpen(false)} onBackup={backup} />}
    </div>
  );
}

/** Replacing a workspace with the sample data can't be undone, so the owner types the company name first. */
function ResetDialog({ company, onClose, onBackup }: { company: string; onClose: () => void; onBackup: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [typed, setTyped] = useState('');
  const reset = useAction(api.account.resetSampleData, { success: 'Sample data loaded' });
  const norm = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
  const ok = norm(typed) !== '' && norm(typed) === norm(company);
  const go = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!ok || reset.pending) return;
    if (await reset.run(typed)) { qc.invalidateQueries(); onClose(); nav('/'); }
  };
  return (
    <Modal open onClose={onClose} title="Erase your workspace?" size="narrow"
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-danger" disabled={!ok || reset.pending} onClick={() => go()}>Erase and load sample data</button></>}>
      <form onSubmit={go} className="stack">
        <div className="alert danger">This permanently deletes every client, project, estimate, job, invoice, pay application and time entry in {company}, and puts the ABC Electric sample data in their place. It can't be undone.</div>
        <p className="muted small">Your sign-in and company profile stay. If you might need anything later, <button type="button" onClick={onBackup} style={{ background: 'none', border: 0, padding: 0, color: 'var(--brand)', cursor: 'pointer', font: 'inherit', textDecoration: 'underline' }}>download a backup</button> first.</p>
        <Field label={<>Type <b>{company}</b> to confirm</>}>
          <input className="input" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
        </Field>
      </form>
    </Modal>
  );
}

/** The company's own Stripe account: clients pay invoices online and the money goes to the contractor's bank. */
function OnlinePaymentsCard() {
  const { role } = useRole();
  const admin = role === 'Owner' || role === 'Admin';
  const toast = useToast();
  const confirm = useConfirm();
  const [params, setParams] = useSearchParams();
  const { data: s } = useQuery({ queryKey: ['onlinePay'], queryFn: api.onlinePay.status });
  const start = useAction(api.onlinePay.start, {});
  const stop = useAction(api.onlinePay.stop, { success: 'Online payments are off' });
  const back = params.get('payments');
  useEffect(() => {
    if (!back || !s) return;
    if (s.connected) toast.success('Online payments are on. Your invoices now carry a Pay online link');
    else if (back === 'again') toast.error('That setup page ran out of time. Press Continue setup to pick up where you left off.');
    setParams({ tab: 'integrations' }, { replace: true });
  }, [back, s]); // eslint-disable-line react-hooks/exhaustive-deps
  const go = async () => { const r = await start.run(); if (r) window.location.assign(r.url); };
  const off = async () => {
    if (await confirm({ title: 'Turn off online payments?', body: 'Clients can no longer pay invoices online, and links already sent stop working. Your Stripe account stays yours.', confirmLabel: 'Turn off', danger: true })) await stop.run();
  };
  const note = !s ? '' : s.connected ? `Invoice emails include a Pay online link, and payments mark the invoice paid on their own.${s.payouts ? '' : ' Stripe still needs a detail before it can pay out to your bank.'}`
    : s.started ? 'Stripe still needs a few details, or is checking the ones you gave. It can take a little while.'
    : s.available ? "Takes about 10 minutes on Stripe's secure pages. Have your business details, tax ID and bank account ready. Stripe takes its processing fee from each payment."
    : useServer ? 'Online payments are being switched on. Until then, record payments on each invoice.' : 'Available once Breeze runs on a server.';
  if (useServer && !s?.available) return null; // not offered yet
  return (
    <Card title="Get paid online" sub="Connect your bank once. Clients then pay invoices by card or bank transfer, and the money goes straight to you.">
      {!s ? <p className="muted small">Loading…</p> : (
        <div className="row wrap between">
          <div><b>{s.connected ? 'Connected' : s.started ? 'Setup not finished' : 'Not connected'}</b><div className="muted small">{note}</div></div>
          <div className="row">
            {s.started && admin && <button className="btn btn-ghost" disabled={stop.pending} onClick={off}>Turn off</button>}
            {(!s.connected || !s.payouts) && <button className="btn btn-primary" disabled={!s.available || !admin || start.pending} title={admin ? undefined : 'An owner or admin sets this up'} onClick={go}><Link2 size={15} />{s.started ? 'Continue setup' : 'Connect your bank'}</button>}
          </div>
        </div>
      )}
    </Card>
  );
}

function IntegrationsTab() {
  // The exports read the same data as every other screen: the Breeze server when the app runs on it.
  const { data: db } = useSnapshot();
  const stamp = today();
  if (!db) return <Card title="QuickBooks Online"><p className="muted small">Loading…</p></Card>;
  const counts = { customers: db.clients.length, invoices: db.invoices.filter((i) => i.status !== 'Draft' && i.status !== 'Void').length + db.payApps.filter((p) => p.status !== 'Draft').length, bills: db.bills.length };
  return (
    <div className="stack">
      <OnlinePaymentsCard />
      <Card title="QuickBooks Online" sub="Export in QuickBooks' own import format: Settings (gear) > Import data in QuickBooks, then pick the file.">
        <div className="grid g3">
          <button className="btn btn-secondary" onClick={() => downloadText(`breeze-qbo-customers-${stamp}.csv`, customersCsv(db))}><Download size={15} />Customers ({counts.customers})</button>
          <button className="btn btn-secondary" onClick={() => downloadText(`breeze-qbo-invoices-${stamp}.csv`, invoicesCsv(db))}><Download size={15} />Invoices &amp; pay apps ({counts.invoices})</button>
          <button className="btn btn-secondary" onClick={() => downloadText(`breeze-qbo-bills-${stamp}.csv`, billsCsv(db))}><Download size={15} />Supplier bills ({counts.bills})</button>
        </div>
        <div className="divider" />
        <div className="row wrap between">
          <div><b>Live sync</b><div className="muted small">{useServer ? "Two-way sync of customers, invoices, payments and bills is coming soon. Until then, the exports above have everything QuickBooks needs." : "Two-way sync of customers, invoices, payments and bills. Needs an Intuit developer app and the Breeze server for sign-in, which this preview doesn't have yet."}</div></div>
          <button className="btn btn-secondary" disabled title={useServer ? 'Coming soon' : 'Available once Breeze runs on a server'}><Link2 size={15} />Connect QuickBooks</button>
        </div>
      </Card>
      {!useServer && <Card title="Coming with the Breeze server" sub="These need accounts outside the app. The data model and screens are ready for them.">
        {[['Email', 'Send invoices, pay apps, proposals and T&M tickets straight to the client.'], ['Team sign-in', 'Each person logs in on their own phone and sees their role.'], ['File storage', 'Drawings, photos and signed tickets kept in the cloud instead of this browser.'], ['Payments', 'Card and ACH payments on invoices and the subscription.']].map(([t, d]) => (
          <div className="list-row" key={t}><div><b>{t}</b><div className="muted small">{d}</div></div><span className="ml-auto badge b-gray">Needs server</span></div>
        ))}
      </Card>}
    </div>
  );
}
