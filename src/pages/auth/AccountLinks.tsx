// The pages that emailed links open: accept an invitation, ask for a reset link, set a new password.
// They need the Breeze server (VITE_API_URL); with browser storage there are no emails to follow.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Eye, EyeOff, Smartphone } from 'lucide-react';
import { ApiError } from '@/api';
import { request, useServer } from '@/api/http';
import { Field, Spinner } from '@/components/ui';
import { AuthHero } from './Login';

const FIELD_ROLES = ['Foreman', 'Journeyman', 'Apprentice'];

function Shell({ title, sub, children }: { title: string; sub?: ReactNode; children: ReactNode }) {
  return (
    <div className="auth-shell">
      <AuthHero />
      <div className="auth-form">
        <div className="box">
          <h2>{title}</h2>
          {sub ? <p className="muted" style={{ marginBottom: 24 }}>{sub}</p> : null}
          {children}
        </div>
      </div>
    </div>
  );
}

function PasswordInput({ value, onChange, error, label = 'New password' }: { value: string; onChange: (v: string) => void; error?: string; label?: string }) {
  const [show, setShow] = useState(false);
  return (
    <Field label={label} error={error} hint="At least 8 characters">
      <div className="input-group">
        <input className={`input has-post ${error ? 'invalid' : ''}`} type={show ? 'text' : 'password'} autoComplete="new-password" value={value} onChange={(e) => onChange(e.target.value)} />
        <button type="button" className="btn btn-ghost btn-icon btn-sm" style={{ position: 'absolute', right: 4 }} onClick={() => setShow((s) => !s)} aria-label="Show password">
          {show ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
    </Field>
  );
}

const NoServer = () => <Shell title="Not available here" sub="Emailed links work on the Breeze server. This copy keeps its data in your browser."><Link to="/login">Back to sign in</Link></Shell>;
const msg = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong. Try again.');

export function AcceptInvite() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const nav = useNavigate();
  const qc = useQueryClient();
  const [info, setInfo] = useState<{ name: string; email: string; role: string; company: string } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [doneField, setDoneField] = useState(false);

  useEffect(() => {
    if (!useServer) return;
    request<{ name: string; email: string; role: string; company: string }>('GET', `/auth/invite/${encodeURIComponent(token)}`)
      .then((r) => { setInfo(r); setName(r.name); })
      .catch((e) => setLoadError(msg(e)));
  }, [token]);

  if (!useServer) return <NoServer />;
  if (loadError) return <Shell title="This invitation can't be used" sub={loadError}><Link to="/login">Go to sign in</Link></Shell>;
  if (!info) return <Spinner />;
  if (doneField) {
    return (
      <Shell title="You're all set" sub={<>Your sign-in for {info.company} is ready.</>}>
        <div className="demo-box">
          <div className="row" style={{ marginBottom: 6 }}><Smartphone size={16} color="var(--brand)" /><b>Use the Breeze Field app</b></div>
          <p className="muted small">Open the Breeze Field app on your phone and sign in with <b>{info.email}</b> and the password you just chose.</p>
        </div>
      </Shell>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < 8) { setError('Use at least 8 characters'); return; }
    setBusy(true); setError('');
    try {
      await request('POST', '/auth/accept-invite', { token, password, name });
      if (FIELD_ROLES.includes(info.role)) setDoneField(true);
      else { qc.clear(); nav('/', { replace: true }); }
    } catch (err) { setError(msg(err)); } finally { setBusy(false); }
  };

  return (
    <Shell title={`Join ${info.company}`} sub={<>You're invited as <b>{info.role}</b>. Choose a password for <b>{info.email}</b>.</>}>
      <form onSubmit={submit} className="stack" noValidate>
        <Field label="Your name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" /></Field>
        <PasswordInput value={password} onChange={setPassword} error={error} />
        <button className="btn btn-primary btn-lg btn-block" disabled={busy}>{busy ? 'Setting up…' : 'Accept invitation'}</button>
      </form>
    </Shell>
  );
}

export function ForgotPassword() {
  const [params] = useSearchParams();
  const [email, setEmail] = useState(params.get('email') ?? '');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!useServer) return <NoServer />;
  if (sent) return <Shell title="Check your email" sub={<>If <b>{email}</b> has a Breeze sign-in, a link to set a new password is on its way. It works for one hour.</>}><Link to="/login">Back to sign in</Link></Shell>;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) { setError('Enter a valid email'); return; }
    setBusy(true); setError('');
    try { await request('POST', '/auth/forgot-password', { email: email.trim() }); setSent(true); } catch (err) { setError(msg(err)); } finally { setBusy(false); }
  };
  return (
    <Shell title="Forgot your password?" sub="Enter your email and we'll send you a link to set a new one.">
      <form onSubmit={submit} className="stack" noValidate>
        <Field label="Email" error={error}><input className={`input ${error ? 'invalid' : ''}`} type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <button className="btn btn-primary btn-lg btn-block" disabled={busy}>{busy ? 'Sending…' : 'Send the link'}</button>
      </form>
      <p className="muted" style={{ marginTop: 24, textAlign: 'center' }}><Link to="/login">Back to sign in</Link></p>
    </Shell>
  );
}

export function ResetPassword() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  if (!useServer) return <NoServer />;
  if (done) return <Shell title="Password changed" sub="Sign in with your new password, on the web or in the Breeze Field app."><Link className="btn btn-primary btn-block" to="/login">Go to sign in</Link></Shell>;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < 8) { setError('Use at least 8 characters'); return; }
    setBusy(true); setError('');
    try { await request('POST', '/auth/reset-password', { token, password }); setDone(true); } catch (err) { setError(msg(err)); } finally { setBusy(false); }
  };
  return (
    <Shell title="Set a new password">
      <form onSubmit={submit} className="stack" noValidate>
        <PasswordInput value={password} onChange={setPassword} error={error} />
        <button className="btn btn-primary btn-lg btn-block" disabled={busy}>{busy ? 'Saving…' : 'Save new password'}</button>
      </form>
      <p className="muted" style={{ marginTop: 24, textAlign: 'center' }}>Link expired? <Link to="/forgot-password">Send a new one</Link></p>
    </Shell>
  );
}
