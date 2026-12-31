// The second step of sign-in: a code from the authenticator app, a code by email, or a backup code.
import { useState } from 'react';
import { ArrowLeft, Mail, ShieldCheck } from 'lucide-react';
import { ApiError } from '@/api';
import { twoFactor, type TwoFactorPrompt } from '@/api/twoFactor';
import { Field, useToast } from '@/components/ui';

export default function TwoFactorStep({ prompt, onDone, onBack }: { prompt: TwoFactorPrompt; onDone: () => void; onBack: () => void }) {
  const toast = useToast();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [useBackup, setUseBackup] = useState(false);
  const [emailed, setEmailed] = useState(prompt.method === 'email');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) { setError(useBackup ? 'Enter one of your backup codes' : 'Enter the 6-digit code'); return; }
    setBusy(true);
    try {
      await twoFactor.verify(prompt.challenge, code);
      onDone();
    } catch (err) {
      const msg = (err as ApiError).message;
      setError(msg);
      // An expired or locked sign-in needs the password again.
      if (/password again/.test(msg)) { toast.error(msg); onBack(); }
    } finally { setBusy(false); }
  };
  const sendEmail = async () => {
    setBusy(true);
    try {
      const r = await twoFactor.emailCode(prompt.challenge);
      setEmailed(true); setUseBackup(false); setCode(''); setError(undefined);
      toast.success(`Code sent to ${r.emailHint}`);
    } catch (err) {
      setError((err as ApiError).message);
    } finally { setBusy(false); }
  };

  const intro = useBackup
    ? 'Enter one of the backup codes you saved when you turned on two-step sign-in. Each code works once.'
    : emailed
      ? `We emailed a 6-digit code to ${prompt.emailHint}. It works for 10 minutes.`
      : 'Open your authenticator app and enter the 6-digit code for Breeze.';

  return (
    <>
      <div className="row" style={{ marginBottom: 6 }}><ShieldCheck size={22} color="var(--brand)" /><h2 style={{ margin: 0 }}>Verify it's you</h2></div>
      <p className="muted" style={{ marginBottom: 24 }}>{intro}</p>
      <form onSubmit={submit} className="stack" noValidate>
        <Field label={useBackup ? 'Backup code' : 'Verification code'} error={error}>
          <input
            className={`input mono ${error ? 'invalid' : ''}`} style={{ fontSize: 20, letterSpacing: useBackup ? 1 : 6, textAlign: 'center' }}
            autoFocus autoComplete="one-time-code" inputMode={useBackup ? 'text' : 'numeric'} maxLength={useBackup ? 14 : 7}
            placeholder={useBackup ? 'xxxxx-xxxxx' : '123456'} value={code}
            onChange={(e) => { setCode(useBackup ? e.target.value : e.target.value.replace(/[^\d ]/g, '')); setError(undefined); }}
          />
        </Field>
        <button className="btn btn-primary btn-lg btn-block" disabled={busy}>{busy ? 'Checking…' : 'Verify and sign in'}</button>
      </form>
      <div className="stack" style={{ marginTop: 20, gap: 4 }}>
        <button type="button" className="btn btn-ghost btn-sm" style={{ justifyContent: 'flex-start' }} onClick={sendEmail} disabled={busy}>
          <Mail size={15} />{emailed ? 'Send a new code by email' : 'Email me a code instead'}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" style={{ justifyContent: 'flex-start' }} onClick={() => { setUseBackup((b) => !b); setCode(''); setError(undefined); }}>
          <ShieldCheck size={15} />{useBackup ? 'Use a 6-digit code instead' : 'Use a backup code'}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" style={{ justifyContent: 'flex-start' }} onClick={onBack}>
          <ArrowLeft size={15} />Back to sign in
        </button>
      </div>
    </>
  );
}
