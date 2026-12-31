import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Eye, EyeOff, Sparkles } from 'lucide-react';
import api, { ApiError, DEMO_LOGIN } from '@/api';
import { API_URL, useServer } from '@/api/http';
import { Field, useToast } from '@/components/ui';
import logo from '@/assets/breeze-logo.png';
import { twoFactorPrompt, type TwoFactorPrompt } from '@/api/twoFactor';
import TwoFactorStep from './TwoFactorStep';

const schema = z.object({
  email: z.string().trim().min(1, 'Enter your email').email('Enter a valid email'),
  password: z.string().min(1, 'Enter your password'),
});
type Form = z.infer<typeof schema>;

/** The sample-data box. Always offered with browser storage; a server build offers it only with VITE_SHOW_DEMO=true,
 *  so a live site never shows a demo sign-in. */
const SHOW_DEMO = !API_URL || import.meta.env.VITE_SHOW_DEMO === 'true';

export function AuthHero() {
  return (
    <div className="auth-hero">
      <div className="blueprint">
        <svg className="wires" viewBox="0 0 600 800" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <path d="M-20 520 H180 V380 H420 V260 H640" /><path className="b" d="M-20 640 H260 V500 H520 V420 H640" />
          <path d="M120 -20 V200 H300 V320" /><path className="b" d="M480 -20 V140 H360 V260" />
          <circle cx="180" cy="380" r="3.5" /><circle cx="420" cy="260" r="3.5" /><circle cx="260" cy="500" r="3" /><circle cx="300" cy="320" r="3.5" /><circle cx="520" cy="420" r="3" />
        </svg>
        <span className="bp-corner tl" /><span className="bp-corner br" />
        <img className="logo" src={logo} alt="Breeze.Ai — Smarter Software. Stronger Projects." />
        <span className="eyebrow" style={{ marginTop: 'auto' }}>Electrical estimating, powered by AI</span>
        <h1 style={{ marginTop: 16 }}>From the first drawing <em>to the final invoice.</em></h1>
        <p>Electrical estimating and job management in one place, built for contractors.</p>
        <ul>
          {['AI takeoff counts symbols and devices on every sheet', 'Estimates priced from your own price list and labor rates', 'Jobs, tasks, crews and schedules that stay in sync', 'Change orders, time approval and invoicing without re-typing'].map((t) => (
            <li key={t}><Check size={18} />{t}</li>
          ))}
        </ul>
        <div className="small" style={{ color: '#7f92b8', fontFamily: 'var(--font-mono)', fontSize: 11 }}>breezeestimating.ai · info@breezeestimating.ai · (614) 512-1635</div>
      </div>
    </div>
  );
}

export default function Login() {
  const nav = useNavigate();
  const loc = useLocation();
  const qc = useQueryClient();
  const toast = useToast();
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [second, setSecond] = useState<TwoFactorPrompt | null>(null);
  const { register, handleSubmit, setError, setValue, getValues, formState: { errors } } = useForm<Form>({ resolver: zodResolver(schema) });
  const dest = (loc.state as { from?: string } | null)?.from ?? '/';

  const done = () => { qc.clear(); nav(dest, { replace: true }); };
  const onSubmit = async (f: Form) => {
    setBusy(true);
    try {
      await api.auth.login(f.email, f.password);
      done();
    } catch (e) {
      const prompt = twoFactorPrompt(e);
      if (prompt) { setSecond(prompt); return; }
      const err = e as ApiError;
      setError(err.field === 'password' ? 'password' : 'email', { message: err.message });
    } finally { setBusy(false); }
  };
  const demo = async () => {
    setBusy(true);
    await api.auth.loadDemo();
    done();
  };

  return (
    <div className="auth-shell">
      <AuthHero />
      <div className="auth-form">
        <div className="box">
          {second ? <TwoFactorStep prompt={second} onDone={done} onBack={() => { setSecond(null); setValue('password', ''); }} /> : <>
          <h2>Sign in</h2>
          <p className="muted" style={{ marginBottom: 24 }}>Welcome back. Sign in to your Breeze workspace.</p>
          <form onSubmit={handleSubmit(onSubmit)} className="stack" noValidate>
            <Field label="Email" error={errors.email?.message}>
              <input className={`input ${errors.email ? 'invalid' : ''}`} type="email" autoComplete="email" {...register('email')} />
            </Field>
            <Field label={<span className="row between" style={{ display: 'flex' }}>Password<button type="button" className="btn btn-ghost btn-sm" style={{ height: 'auto', padding: 0, color: 'var(--brand)' }} onClick={() => (useServer ? nav(`/forgot-password?email=${encodeURIComponent(getValues('email') ?? '')}`) : toast.success('Password reset emails come with the real backend. For now, use the demo account or sign up again.'))}>Forgot password?</button></span>} error={errors.password?.message}>
              <div className="input-group">
                <input className={`input has-post ${errors.password ? 'invalid' : ''}`} type={show ? 'text' : 'password'} autoComplete="current-password" {...register('password')} />
                <button type="button" className="btn btn-ghost btn-icon btn-sm" style={{ position: 'absolute', right: 4 }} onClick={() => setShow((s) => !s)} aria-label="Show password">
                  {show ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </Field>
            <button className="btn btn-primary btn-lg btn-block" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
          </form>
          {SHOW_DEMO && <>
          <div className="divider" style={{ margin: '24px 0' }} />
          <div className="demo-box">
            <div className="row" style={{ marginBottom: 6 }}><Sparkles size={16} color="var(--brand)" /><b>Explore with sample data</b></div>
            <p className="muted small" style={{ marginBottom: 12 }}>
              Opens the ABC Electric CO workspace with clients, a takeoff, estimates, jobs, crews and invoices.
              Sign in as <b>{DEMO_LOGIN.email}</b> / <b>{DEMO_LOGIN.password}</b>, or:
            </p>
            <div className="row">
              <button className="btn btn-secondary btn-block" onClick={demo} disabled={busy}>Open the demo workspace</button>
              <button className="btn btn-ghost btn-sm" type="button" onClick={() => { setValue('email', DEMO_LOGIN.email); setValue('password', DEMO_LOGIN.password); }}>Fill in</button>
            </div>
          </div>
          </>}
          {import.meta.env.VITE_SIGNUP !== 'off' && <p className="muted" style={{ marginTop: 24, textAlign: 'center' }}>New to Breeze? <Link to="/signup">Pick a plan and create your account</Link></p>}
          </>}
        </div>
      </div>
    </div>
  );
}
