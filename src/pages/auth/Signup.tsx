import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { Check, CheckCircle2, Lock, Minus, Plus, ArrowLeft, Printer, Share2 } from 'lucide-react';
import api, { type SignupInput } from '@/api';
import type { Account, BillingCycle, PlanKey } from '@/api/types';
import { applyPromo, PLANS, PROMO_CODES, subscriptionTotalMix, totalSeats, type PlanSeats } from '@/api/calc';
import { AddressInput, Field, Seg, Stepper } from '@/components/ui';
import { fmtDate, inputPhone, money, today } from '@/lib/format';
import logo from '@/assets/breeze-logo.png';

const STEPS = ['Plan', 'Account', 'Company', 'Terms', 'Payment', 'Done'];

const accountSchema = z.object({
  name: z.string().trim().min(2, 'Enter your full name'),
  title: z.string().trim().min(1, 'Enter your job title'),
  email: z.string().trim().email('Enter a valid email'),
  password: z.string().min(8, 'Use at least 8 characters').regex(/[A-Z]/, 'Add an uppercase letter').regex(/[0-9]/, 'Add a number'),
  confirm: z.string(),
}).refine((v) => v.password === v.confirm, { path: ['confirm'], message: 'Passwords do not match' });

const phone = z.string().trim().regex(/^\(\d{3}\) \d{3}-\d{4}$/, 'Enter a 10-digit phone number');
const companySchema = z.object({
  name: z.string().trim().min(2, 'Enter the company name'),
  phone,
  email: z.string().trim().email('Enter a valid email'),
  address: z.string().trim().min(3, 'Enter the street address'),
  city: z.string().trim().min(2, 'Enter the city'),
  state: z.string().trim().regex(/^[A-Za-z]{2}$/, 'Use the 2-letter state code'),
  zip: z.string().trim().regex(/^\d{5}(-\d{4})?$/, 'Enter a 5-digit ZIP'),
  licenseNo: z.string().trim().optional().default(''),
});

const termsSchema = z.object({
  terms: z.literal(true, { errorMap: () => ({ message: 'You need to accept the Terms of Service' }) }),
  privacy: z.literal(true, { errorMap: () => ({ message: 'You need to accept the Privacy Policy' }) }),
  signer: z.string().trim().min(2, 'Type your full name to sign'),
});

type AccountF = z.infer<typeof accountSchema>;
type CompanyF = z.infer<typeof companySchema>;
type TermsF = z.infer<typeof termsSchema>;

/** The wizard's draft, saved just before handing off to Stripe's hosted Checkout page (which is a real
 *  navigation away from the app, so component state doesn't survive the round trip) and read back once
 *  Stripe sends the buyer back to /signup?checkout=done|canceled. */
const DRAFT_KEY = 'breeze.signupDraft';
interface SignupDraft { planSeats: PlanSeats; cycle: BillingCycle; acct: AccountF; company: CompanyF; terms: TermsF; promo: string }

/** Reads a shared-cart link's plan/seat mix back out of the URL (e.g. /signup?basic=10&growth=10&platinum=5&cycle=annual&promo=X).
 *  Anything malformed or outside the normal 1-25 seat range is ignored so the wizard just falls back to its default. */
function planSeatsFromSearch(search: string): { planSeats: PlanSeats; cycle?: BillingCycle; promo?: string } | null {
  const params = new URLSearchParams(search);
  const keys: PlanKey[] = ['basic', 'growth', 'platinum'];
  const seats: PlanSeats = {};
  let any = false;
  for (const k of keys) {
    const raw = params.get(k);
    if (raw == null) continue;
    any = true;
    seats[k] = Math.max(0, Math.min(25, parseInt(raw, 10) || 0));
  }
  if (!any) return null;
  const n = totalSeats(seats);
  if (n < 1 || n > 25) return null;
  const cycleParam = params.get('cycle');
  const cycle: BillingCycle | undefined = cycleParam === 'monthly' || cycleParam === 'annual' ? cycleParam : undefined;
  const promo = params.get('promo') ?? undefined;
  return { planSeats: seats, cycle, promo };
}

export default function Signup() {
  const [step, setStep] = useState(0);
  const [planSeats, setPlanSeats] = useState<PlanSeats>({ growth: 25 });
  const [cycle, setCycle] = useState<BillingCycle>('annual');
  const [acct, setAcct] = useState<AccountF | null>(null);
  const [company, setCompany] = useState<CompanyF | null>(null);
  const [terms, setTerms] = useState<TermsF | null>(null);
  const [result, setResult] = useState<Account | null>(null);
  const [promo, setPromo] = useState('');
  const [finishing, setFinishing] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');
  const total = applyPromo(subscriptionTotalMix(planSeats, cycle), promo);
  const back = () => setStep((s) => Math.max(0, s - 1));

  // Picks the wizard back up after Stripe's hosted Checkout page sends the buyer back here: the draft saved
  // just before the redirect has everything register() needs, since this is a fresh page load.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const checkout = params.get('checkout');
    if (checkout !== 'done' && checkout !== 'canceled') return;
    const sessionId = params.get('session_id');
    window.history.replaceState(null, '', '/signup');
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) { setCheckoutError('Your session expired before the payment was confirmed. Please start over.'); return; }
    const draft = JSON.parse(raw) as SignupDraft;
    setPlanSeats(draft.planSeats); setCycle(draft.cycle);
    setAcct(draft.acct); setCompany(draft.company); setTerms(draft.terms); setPromo(draft.promo ?? '');
    setStep(4);
    if (checkout === 'canceled' || !sessionId) return;
    setFinishing(true);
    (async () => {
      try {
        const input: SignupInput = {
          planSeats: draft.planSeats, cycle: draft.cycle,
          user: { name: draft.acct.name, email: draft.acct.email, password: draft.acct.password, title: draft.acct.title },
          company: { ...draft.company, licenseNo: draft.company.licenseNo ?? '' }, termsSigner: draft.terms.signer, checkoutSessionId: sessionId, promoCode: draft.promo, sampleData: false,
        };
        const r = await api.auth.register(input);
        sessionStorage.removeItem(DRAFT_KEY);
        setResult(r ?? (await api.auth.session().catch(() => null)) ?? null);
        setStep(5);
      } catch (e) {
        setCheckoutError(e instanceof Error ? e.message : 'The payment went through, but we could not finish setting up your account. Contact us and we will sort it out.');
      } finally {
        setFinishing(false);
      }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Picks up a shared-cart link's plan/seat mix, if one was pasted in (and this isn't a Stripe return, handled above).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const checkout = params.get('checkout');
    if (checkout === 'done' || checkout === 'canceled') return;
    const shared = planSeatsFromSearch(window.location.search);
    if (!shared) return;
    setPlanSeats(shared.planSeats);
    if (shared.cycle) setCycle(shared.cycle);
    if (shared.promo) setPromo(shared.promo);
    window.history.replaceState(null, '', '/signup');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="onb">
      <div className="onb-top">
        <Link to="/login"><img src={logo} alt="Breeze.Ai" /></Link>
        <span style={{ flex: 1 }} />
        <span className="small hide-sm" style={{ color: '#a9b8d6' }}>Already have an account?</span>
        <Link to="/login" className="btn btn-secondary btn-sm">Sign in</Link>
      </div>
      <div className="onb-wrap">
        {checkoutError && !acct ? (
          <div className="card card-pad" style={{ maxWidth: 480, margin: '0 auto', textAlign: 'center' }}>
            <StepHead title="Let's start over" sub={checkoutError} />
            <button className="btn btn-primary btn-lg" onClick={() => { setCheckoutError(''); setStep(0); }}>Start over</button>
          </div>
        ) : (
          <>
        <div className="card mb16" style={{ padding: '14px 20px', marginBottom: 26 }}><Stepper steps={STEPS} current={step} /></div>
        {step === 0 && (
          <PlanStep planSeats={planSeats} setPlanSeats={setPlanSeats} cycle={cycle} setCycle={setCycle} total={total} promo={promo} setPromo={setPromo} onNext={() => setStep(1)} />
        )}
        {step === 1 && <AccountStep initial={acct} onBack={back} onNext={(v) => { setAcct(v); setStep(2); }} />}
        {step === 2 && <CompanyStep initial={company} onBack={back} onNext={(v) => { setCompany(v); setStep(3); }} />}
        {step === 3 && <TermsStep initial={terms} name={acct?.name ?? ''} companyName={company?.name ?? ''} onBack={back} onNext={(v) => { setTerms(v); setStep(4); }} />}
        {step === 4 && acct && company && terms && finishing && (
          <div className="card card-pad" style={{ maxWidth: 480, margin: '0 auto', textAlign: 'center' }}>
            <StepHead title="Finishing setup…" sub="Your payment went through. Setting up your workspace now." />
          </div>
        )}
        {step === 4 && acct && company && terms && !finishing && (
          <PaymentStep planSeats={planSeats} cycle={cycle} total={total} acct={acct} company={company} terms={terms} promo={promo} error={checkoutError} onBack={back} />
        )}
        {step === 5 && result && <DoneStep account={result} />}
        {step === 5 && !result && (
          <div className="card card-pad" style={{ maxWidth: 560, margin: '0 auto', textAlign: 'center' }}>
            <CheckCircle2 size={44} color="var(--ok)" />
            <h1 className="mt8">You're all set</h1>
            <p className="muted mt8">Open your dashboard to get started. If it asks, sign in with the email and password you just chose.</p>
            <div className="row mt24" style={{ justifyContent: 'center' }}><a className="btn btn-primary btn-lg" href="/">Go to my dashboard</a></div>
          </div>
        )}
          </>
        )}
      </div>
    </div>
  );
}

function StepHead({ title, sub }: { title: string; sub: string }) {
  return <div style={{ marginBottom: 22 }}><h1>{title}</h1><p className="muted mt8">{sub}</p></div>;
}
function Nav({ onBack, next = 'Continue', busy }: { onBack?: () => void; next?: string; busy?: boolean }) {
  return (
    <div className="row between mt24">
      {onBack ? <button type="button" className="btn btn-ghost" onClick={onBack}><ArrowLeft size={16} />Back</button> : <span />}
      <button className="btn btn-primary btn-lg" disabled={busy}>{busy ? 'Please wait…' : next}</button>
    </div>
  );
}

function PlanStep(p: { planSeats: PlanSeats; setPlanSeats: (v: PlanSeats) => void; cycle: BillingCycle; setCycle: (c: BillingCycle) => void; total: number; promo: string; setPromo: (v: string) => void; onNext: () => void }) {
  const promoValid = p.promo.trim() !== '' && (PROMO_CODES[p.promo.trim().toUpperCase()] ?? 0) > 0;
  const seats = totalSeats(p.planSeats);
  const [error, setError] = useState('');
  const setSeatsFor = (k: PlanKey, n: number) => {
    const others = seats - (p.planSeats[k] ?? 0);
    p.setPlanSeats({ ...p.planSeats, [k]: Math.max(0, Math.min(n, 25 - others)) });
  };
  const submit = () => {
    if (seats < 1) { setError('Add at least one seat to continue.'); return; }
    setError('');
    p.onNext();
  };
  return (
    <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <StepHead title="Choose the plan that matches your growth" sub="Mix and match seats across plans — up to 25 seats total. Change any time from Settings." />
      <div className="plan-grid">
        {(Object.keys(PLANS) as PlanKey[]).map((k) => {
          const n = p.planSeats[k] ?? 0;
          return (
            <div key={k} className={`plan ${n > 0 ? 'on' : ''}`}>
              {k === 'growth' && <span className="tag">Most popular</span>}
              <div className="row between"><h3>{PLANS[k].name}</h3></div>
              <div className="price">${PLANS[k].price}<small> /user/month</small></div>
              <p className="muted small">{PLANS[k].tagline}</p>
              <ul>{PLANS[k].features.map((f) => <li key={f}><Check size={15} />{f}</li>)}</ul>
              <div className="row mt8">
                <button type="button" className="btn btn-secondary btn-icon" onClick={() => setSeatsFor(k, n - 1)} aria-label={`Fewer ${PLANS[k].name} seats`} disabled={n <= 0}><Minus size={16} /></button>
                <input className="input mono" style={{ width: 64, textAlign: 'center' }} value={n} inputMode="numeric"
                  onChange={(e) => setSeatsFor(k, parseInt(e.target.value.replace(/\D/g, '') || '0', 10))} />
                <button type="button" className="btn btn-secondary btn-icon" onClick={() => setSeatsFor(k, n + 1)} aria-label={`More ${PLANS[k].name} seats`} disabled={seats >= 25}><Plus size={16} /></button>
                <span className="muted small" style={{ marginLeft: 'auto' }}>seats</span>
              </div>
            </div>
          );
        })}
      </div>
      <div className="card card-pad mt24">
        <div className="grid g3" style={{ alignItems: 'end' }}>
          <Field label="Seats selected" hint="One seat per office user or crew member. 25 total across all plans." error={error || undefined}>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{seats} <span className="muted small" style={{ fontWeight: 400 }}>/ 25</span></div>
          </Field>
          <Field label="Billing">
            <Seg options={[{ key: 'monthly', label: 'Monthly' }, { key: 'annual', label: 'Annual' }]} value={p.cycle} onChange={p.setCycle} />
          </Field>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 26, fontWeight: 700 }}>{money(p.total)}</div>
            <div className="muted small">{`due today, billed ${p.cycle === 'annual' ? 'annually' : 'monthly'}`}</div>
          </div>
        </div>
        <div className="divider" />
        <div className="row between wrap" style={{ alignItems: 'flex-end' }}>
          <Field label="Promo code" optional
            hint={promoValid ? `Applied: $${PROMO_CODES[p.promo.trim().toUpperCase()]} off your first charge.` : undefined}
            error={p.promo.trim() && !promoValid ? "That code isn't valid." : undefined}>
            <input className="input mono" style={{ maxWidth: 220, textTransform: 'uppercase' }} placeholder="Have a code?" value={p.promo} onChange={(e) => p.setPromo(e.target.value)} />
          </Field>
          <ShareCartButton planSeats={p.planSeats} cycle={p.cycle} promo={p.promo} />
        </div>
      </div>
      <Nav next="Continue with this plan" />
    </form>
  );
}

/** Copies a link that pre-fills this exact seat mix/cycle/promo back into the wizard — for sharing a quote with
 *  someone else who'll complete their own signup (e.g. a sales rep sending a prospect their configured cart). */
function ShareCartButton({ planSeats, cycle, promo }: { planSeats: PlanSeats; cycle: BillingCycle; promo: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const params = new URLSearchParams();
    (Object.keys(planSeats) as PlanKey[]).forEach((k) => { if ((planSeats[k] ?? 0) > 0) params.set(k, String(planSeats[k])); });
    params.set('cycle', cycle);
    if (promo.trim()) params.set('promo', promo.trim());
    const url = `${window.location.origin}/signup?${params.toString()}`;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      window.prompt('Copy this link:', url);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <button type="button" className="btn btn-ghost btn-sm" onClick={copy}>
      <Share2 size={14} />{copied ? 'Link copied!' : 'Share this cart'}
    </button>
  );
}

function AccountStep({ initial, onBack, onNext }: { initial: AccountF | null; onBack: () => void; onNext: (v: AccountF) => void }) {
  const { register, handleSubmit, setError, formState: { errors, isSubmitting } } = useForm<AccountF>({ resolver: zodResolver(accountSchema), defaultValues: initial ?? { title: 'Project Manager' } });
  const submit = async (v: AccountF) => {
    if (!(await api.auth.emailAvailable(v.email))) return setError('email', { message: 'An account with this email already exists. Sign in instead.' });
    onNext(v);
  };
  return (
    <form onSubmit={handleSubmit(submit)} noValidate className="card card-pad" style={{ maxWidth: 560, margin: '0 auto' }}>
      <StepHead title="Create your account" sub="You'll be the owner of your company's workspace." />
      <div className="stack">
        <div className="grid g2">
          <Field label="Full name" error={errors.name?.message}><input className={`input ${errors.name ? 'invalid' : ''}`} autoComplete="name" {...register('name')} /></Field>
          <Field label="Job title" error={errors.title?.message}><input className="input" {...register('title')} /></Field>
        </div>
        <Field label="Work email" error={errors.email?.message}><input className={`input ${errors.email ? 'invalid' : ''}`} type="email" autoComplete="email" {...register('email')} /></Field>
        <div className="grid g2">
          <Field label="Password" error={errors.password?.message} hint="8+ characters, an uppercase letter and a number"><input className={`input ${errors.password ? 'invalid' : ''}`} type="password" autoComplete="new-password" {...register('password')} /></Field>
          <Field label="Confirm password" error={errors.confirm?.message}><input className={`input ${errors.confirm ? 'invalid' : ''}`} type="password" autoComplete="new-password" {...register('confirm')} /></Field>
        </div>
      </div>
      <Nav onBack={onBack} busy={isSubmitting} />
    </form>
  );
}

function CompanyStep({ initial, onBack, onNext }: { initial: CompanyF | null; onBack: () => void; onNext: (v: CompanyF) => void }) {
  const { register, handleSubmit, setValue, formState: { errors } } = useForm<CompanyF>({ resolver: zodResolver(companySchema), defaultValues: initial ?? { state: 'OH' } });
  const inp = (k: keyof CompanyF, extra: Record<string, unknown> = {}) => <input className={`input ${errors[k] ? 'invalid' : ''}`} {...register(k)} {...extra} />;
  return (
    <form onSubmit={handleSubmit(onNext)} noValidate className="card card-pad" style={{ maxWidth: 680, margin: '0 auto' }}>
      <StepHead title="Company profile" sub="Entered once and used on estimates, change orders and invoices." />
      <div className="stack">
        <div className="grid g2">
          <Field label="Company name" error={errors.name?.message}>{inp('name')}</Field>
          <Field label="Electrical license #" optional>{inp('licenseNo')}</Field>
          <Field label="Phone" error={errors.phone?.message}><input className={`input ${errors.phone ? 'invalid' : ''}`} type="tel" inputMode="tel" maxLength={14} placeholder="(614) 555-1234" {...register('phone', { onChange: (ev) => { ev.target.value = inputPhone(ev.target.value); } })} /></Field>
          <Field label="Billing email" error={errors.email?.message}>{inp('email', { type: 'email' })}</Field>
        </div>
        <Field label="Street address" error={errors.address?.message}><AddressInput className={`input ${errors.address ? 'invalid' : ''}`} fill="street" {...register('address')} onPlace={(a) => { const o = { shouldDirty: true, shouldValidate: true }; if (a.city) setValue('city', a.city, o); if (a.state) setValue('state', a.state, o); if (a.zip) setValue('zip', a.zip, o); }} /></Field>
        <div className="grid g3">
          <Field label="City" error={errors.city?.message}>{inp('city')}</Field>
          <Field label="State" error={errors.state?.message}>{inp('state', { maxLength: 2, style: { textTransform: 'uppercase' } })}</Field>
          <Field label="ZIP" error={errors.zip?.message}>{inp('zip', { inputMode: 'numeric' })}</Field>
        </div>
      </div>
      <Nav onBack={onBack} />
    </form>
  );
}

function TermsStep({ initial, name, companyName, onBack, onNext }: { initial: TermsF | null; name: string; companyName: string; onBack: () => void; onNext: (v: TermsF) => void }) {
  const { register, handleSubmit, formState: { errors } } = useForm<TermsF>({ resolver: zodResolver(termsSchema), defaultValues: initial ?? { signer: name } as Partial<TermsF> });
  return (
    <form onSubmit={handleSubmit(onNext)} noValidate className="card card-pad" style={{ maxWidth: 680, margin: '0 auto' }}>
      <StepHead title="Terms and consent" sub="Please review and accept. The signer's name and date are recorded on your account." />
      <div className="card" style={{ height: 220, overflowY: 'auto', padding: 16, background: 'var(--surface-2)', fontSize: 13 }}>
        <b>Breeze.Ai Terms of Service (summary)</b>
        <p className="mt8">These terms govern {companyName || 'your company'}'s use of the Breeze.Ai platform. Subscriptions are billed per seat for the selected billing period and renew automatically until canceled. You can add or remove seats at any time; changes are prorated on the next invoice.</p>
        <p className="mt8">You own your data, including drawings, price lists, estimates and time records. Breeze processes that data only to provide the service. AI takeoff results are estimates and must be reviewed by a qualified person before pricing or construction.</p>
        <p className="mt8">Calculators provided in Electrical Tools are references based on the NEC and do not replace engineering judgment or local code requirements.</p>
        <p className="mt8"><b>Privacy Policy (summary).</b> We collect account, company and usage information to run the service. Crew location is collected only during check-in for geofenced time tracking. We never sell your data.</p>
      </div>
      <div className="stack mt16">
        <label className="check"><input type="checkbox" {...register('terms')} />I agree to the Terms of Service</label>
        {errors.terms && <span className="err small" style={{ color: 'var(--danger)' }}>{errors.terms.message}</span>}
        <label className="check"><input type="checkbox" {...register('privacy')} />I agree to the Privacy Policy</label>
        {errors.privacy && <span className="err small" style={{ color: 'var(--danger)' }}>{errors.privacy.message}</span>}
        <div className="grid g2">
          <Field label="Signed by" error={errors.signer?.message}><input className={`input ${errors.signer ? 'invalid' : ''}`} {...register('signer')} /></Field>
          <Field label="Date"><input className="input" readOnly value={fmtDate(today())} /></Field>
        </div>
      </div>
      <Nav onBack={onBack} next="Accept and continue" />
    </form>
  );
}

/** Sends the buyer to Stripe's own hosted Checkout page for the card entry, instead of collecting it on this
 *  page. The wizard's draft is saved to sessionStorage first, since the redirect is a real navigation away
 *  from the app — Stripe sends them back to /signup?checkout=done|canceled when they're done. */
/** One row per tier in use, for order summaries. */
function PlanLines({ planSeats }: { planSeats: PlanSeats }) {
  return <>{(Object.keys(planSeats) as PlanKey[]).filter((k) => (planSeats[k] ?? 0) > 0).map((k) => (
    <div className="list-row" key={k}><span>{PLANS[k].name} × {planSeats[k]}</span><span className="ml-auto mono">{money(PLANS[k].price, 0)}/user/mo</span></div>
  ))}</>;
}

function PaymentStep({ planSeats, cycle, total, acct, company, terms, promo, error, onBack }: {
  planSeats: PlanSeats; cycle: BillingCycle; total: number; acct: AccountF; company: CompanyF; terms: TermsF; promo: string; error: string; onBack: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(error);
  const goToStripe = async () => {
    setBusy(true);
    setErr('');
    try {
      const draft: SignupDraft = { planSeats, cycle, acct, company, terms, promo };
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      const { url } = await api.auth.signupCheckout({ planSeats, cycle, promoCode: promo || undefined });
      window.location.href = url;
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not start checkout. Please try again.');
      setBusy(false);
    }
  };
  const gross = subscriptionTotalMix(planSeats, cycle);
  return (
    <form onSubmit={(e) => { e.preventDefault(); void goToStripe(); }}>
      <StepHead title="Secure checkout" sub="Review your order, then pay on Stripe's own secure payment page." />
      <div className="card card-pad" style={{ maxWidth: 480, margin: '0 auto' }}>
        <h2>Order summary</h2>
        <div className="mt8"><PlanLines planSeats={planSeats} /></div>
        <div className="list-row"><span>Seats</span><span className="ml-auto mono">{totalSeats(planSeats)}</span></div>
        <div className="list-row"><span>Billing</span><span className="ml-auto">{cycle === 'annual' ? 'Annual (12 months)' : 'Monthly'}</span></div>
        {promo && applyPromo(gross, promo) < gross && (
          <div className="list-row"><span>Promo ({promo.trim().toUpperCase()})</span><span className="ml-auto mono">-{money(gross - total)}</span></div>
        )}
        <div className="list-row"><b>Total due today</b><b className="ml-auto mono" style={{ fontSize: 20 }}>{money(total)}</b></div>
        <p className="muted small mt8"><Lock size={12} /> You'll enter your card on Stripe's own secure page. Breeze never sees or stores your full card number.</p>
        {err && <div className="alert danger mt16">{err}</div>}
      </div>
      <Nav onBack={onBack} next={busy ? 'Redirecting to Stripe…' : 'Continue to payment'} busy={busy} />
    </form>
  );
}

function DoneStep({ account }: { account: Account }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const s = account.subscription;
  const r = account.receipts[0];
  return (
    <div style={{ maxWidth: 720, margin: '0 auto' }} className="stack">
      <div className="card card-pad" style={{ textAlign: 'center' }}>
        <CheckCircle2 size={44} color="var(--ok)" />
        <h1 className="mt8">You're all set, {account.user.name.split(' ')[0]}</h1>
        <p className="muted mt8">{PLANS[s.plan].name} is active for {account.company.name}. Confirmation <b>{s.confirmation}</b>. Next billing date {fmtDate(s.renewsAt)}.</p>
        <div className="row mt24" style={{ justifyContent: 'center' }}>
          <button className="btn btn-primary btn-lg" onClick={() => { qc.clear(); nav('/'); }}>Go to my dashboard</button>
        </div>
      </div>
      <div className="grid g2">
        {r && <div className="card card-pad">
          <div className="row between"><h2>Payment receipt</h2><button className="btn btn-ghost btn-sm" onClick={() => window.print()}><Printer size={15} />Print</button></div>
          <div className="list-row mt8"><span className="muted">Receipt</span><span className="ml-auto">{r.number}</span></div>
          <div className="list-row"><span className="muted">Date</span><span className="ml-auto">{fmtDate(r.date)}</span></div>
          <div className="list-row"><span className="muted">Item</span><span className="ml-auto right">{r.description}</span></div>
          <div className="list-row"><span className="muted">Paid with</span><span className="ml-auto">{s.cardBrand} •••• {r.cardLast4}</span></div>
          <div className="list-row"><b>Amount paid</b><b className="ml-auto">{money(r.amount)}</b></div>
        </div>}
        <div className="card card-pad">
          <h2>Next steps</h2>
          <div className="stack mt16" style={{ gap: 10 }}>
            {[['Invite your crew', '/team'], ['Upload your price list', '/commodities'], ['Add your first client', '/clients?new=1'], ['Run an AI takeoff', '/takeoffs?new=1']].map(([l, to], i) => (
              <button key={l} className="btn btn-secondary" style={{ justifyContent: 'flex-start' }} onClick={() => { qc.clear(); nav(to); }}>
                <span className="avatar" style={{ background: 'var(--brand)', width: 22, height: 22, fontSize: 11 }}>{i + 1}</span>{l}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
