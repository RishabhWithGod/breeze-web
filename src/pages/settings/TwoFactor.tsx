// Settings > My profile: turn two-step sign-in on or off, switch between the authenticator app and email codes, and
// get fresh backup codes.
import { useEffect, useState } from 'react';
import { Copy, Download, KeyRound, Mail, ShieldCheck, Smartphone } from 'lucide-react';
import type { ApiError } from '@/api';
import { twoFactor, twoFactorAvailable, type TwoFactorMethod, type TwoFactorStatus } from '@/api/twoFactor';
import { Badge, Card, Field, Modal, useToast } from '@/components/ui';
import { fmtDate } from '@/lib/format';

type Dialog = null | 'totp' | 'email' | 'codes' | 'regen' | 'disable';
const LABEL: Record<TwoFactorMethod, string> = { totp: 'Authenticator app', email: 'Email codes' };

export default function TwoFactorCard() {
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [codes, setCodes] = useState<string[]>([]);
  useEffect(() => { if (twoFactorAvailable) twoFactor.status().then(setStatus).catch(() => {}); }, []);

  const title = <span className="row" style={{ gap: 8 }}><ShieldCheck size={18} />Two-step sign-in</span>;
  if (!twoFactorAvailable) {
    return <Card title={title} sub="Ask for a code after your password, from an authenticator app or by email.">
      <p className="muted small">Available once your workspace runs on the Breeze server.</p>
    </Card>;
  }
  if (!status) return <Card title={title}><p className="muted small">Loading…</p></Card>;

  const enabled = (r: { backupCodes: string[]; status: TwoFactorStatus }) => { setStatus(r.status); setCodes(r.backupCodes); setDialog('codes'); };
  return (
    <Card title={title} sub="After your password, Breeze asks for a 6-digit code, so a stolen password alone can't open your account."
      actions={status.enabled ? <Badge tone="ok">On</Badge> : <Badge tone="gray">Off</Badge>}>
      {status.enabled ? (
        <div className="stack">
          <div className="list-row">
            <div><b>{LABEL[status.method!]}</b><div className="muted small">On since {fmtDate(status.enabledAt?.slice(0, 10))}. You can always ask for a code by email at sign-in.</div></div>
          </div>
          <div className="list-row">
            <div><b>Backup codes</b><div className="muted small">{status.backupCodesLeft} of 10 left. Each works once if you can't get a code.</div></div>
          </div>
          <div className="row wrap">
            {status.method === 'email'
              ? <button className="btn btn-secondary" onClick={() => setDialog('totp')}><Smartphone size={15} />Switch to an authenticator app</button>
              : <button className="btn btn-secondary" onClick={() => setDialog('email')}><Mail size={15} />Switch to email codes</button>}
            <button className="btn btn-secondary" onClick={() => setDialog('regen')}><KeyRound size={15} />New backup codes</button>
            <button className="btn btn-ghost" style={{ color: 'var(--danger)' }} onClick={() => setDialog('disable')}>Turn off</button>
          </div>
        </div>
      ) : (
        <div className="row wrap">
          <button className="btn btn-primary" onClick={() => setDialog('totp')}><Smartphone size={15} />Use an authenticator app</button>
          <button className="btn btn-secondary" onClick={() => setDialog('email')}><Mail size={15} />Use email codes</button>
        </div>
      )}
      {dialog === 'totp' && <TotpSetup onClose={() => setDialog(null)} onEnabled={enabled} />}
      {dialog === 'email' && <EmailSetup onClose={() => setDialog(null)} onEnabled={enabled} />}
      {dialog === 'codes' && <BackupCodesDialog codes={codes} onClose={() => setDialog(null)} />}
      {dialog === 'regen' && <PasswordDialog title="New backup codes" sub="Your old backup codes stop working." label="Make new codes"
        onClose={() => setDialog(null)} run={async (pw) => enabled(await twoFactor.regenerateBackupCodes(pw))} />}
      {dialog === 'disable' && <PasswordDialog title="Turn off two-step sign-in?" sub="Your password alone will open your account again." label="Turn off" danger
        onClose={() => setDialog(null)} run={async (pw) => { setStatus(await twoFactor.disable(pw)); setDialog(null); }} />}
    </Card>
  );
}

/** A 6-digit code box with its error, shared by both setup dialogs. */
function CodeInput({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string }) {
  return (
    <Field label="Verification code" error={error}>
      <input className={`input mono ${error ? 'invalid' : ''}`} style={{ fontSize: 18, letterSpacing: 5, maxWidth: 200 }} autoFocus inputMode="numeric"
        autoComplete="one-time-code" maxLength={7} placeholder="123456" value={value} onChange={(e) => onChange(e.target.value.replace(/[^\d ]/g, ''))} />
    </Field>
  );
}

function TotpSetup({ onClose, onEnabled }: { onClose: () => void; onEnabled: (r: { backupCodes: string[]; status: TwoFactorStatus }) => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string; qrSvg: string } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => { twoFactor.startTotp().then(setSetup).catch((e) => setError((e as ApiError).message)); }, []);
  const confirm = async () => {
    setBusy(true);
    try { onEnabled(await twoFactor.confirmTotp(code)); } catch (e) { setError((e as ApiError).message); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Set up an authenticator app" sub="Google Authenticator, Microsoft Authenticator, 1Password, Authy and similar apps all work."
      footer={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || code.replace(/\s/g, '').length !== 6} onClick={confirm}>Turn on</button></>}>
      <div className="stack">
        <p><b>1.</b> In the app, add an account and scan this code.</p>
        {setup ? (
          <div className="row wrap" style={{ alignItems: 'center', gap: 20 }}>
            <div style={{ width: 168, height: 168, background: '#fff', padding: 6, borderRadius: 8 }} aria-label="QR code for your authenticator app" dangerouslySetInnerHTML={{ __html: setup.qrSvg }} />
            <div className="small" style={{ flex: 1, minWidth: 180 }}>
              <div className="muted">Can't scan it? Enter this key instead:</div>
              <div className="mono" style={{ fontSize: 14, margin: '6px 0', wordBreak: 'break-all' }}>{setup.secret}</div>
              <a href={setup.uri} className="small">Open in an app on this device</a>
            </div>
          </div>
        ) : !error && <p className="muted small">Preparing your code…</p>}
        <p><b>2.</b> Enter the 6-digit code the app shows.</p>
        <CodeInput value={code} onChange={(v) => { setCode(v); setError(undefined); }} error={error} />
      </div>
    </Modal>
  );
}

function EmailSetup({ onClose, onEnabled }: { onClose: () => void; onEnabled: (r: { backupCodes: string[]; status: TwoFactorStatus }) => void }) {
  const toast = useToast();
  const [hint, setHint] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    try { setHint((await twoFactor.startEmail()).emailHint); } catch (e) { toast.error((e as ApiError).message); } finally { setBusy(false); }
  };
  useEffect(() => { send(); }, []);
  const confirm = async () => {
    setBusy(true);
    try { onEnabled(await twoFactor.confirmEmail(code)); } catch (e) { setError((e as ApiError).message); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Use email codes" sub="Each time you sign in, we email a 6-digit code to your sign-in address."
      footer={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || code.replace(/\s/g, '').length !== 6} onClick={confirm}>Turn on</button></>}>
      <div className="stack">
        <p className="muted">{hint ? `We sent a code to ${hint}. Enter it below to confirm the inbox works.` : 'Sending a code…'}</p>
        <CodeInput value={code} onChange={(v) => { setCode(v); setError(undefined); }} error={error} />
        <button type="button" className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={send}><Mail size={14} />Send a new code</button>
      </div>
    </Modal>
  );
}

function BackupCodesDialog({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  const toast = useToast();
  const text = `Breeze backup codes (each works once)\n\n${codes.join('\n')}\n`;
  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = 'breeze-backup-codes.txt';
    a.click();
  };
  return (
    <Modal open onClose={onClose} title="Save your backup codes" sub="If you lose your phone and can't get an email, each of these signs you in once. We won't show them again."
      footer={<button className="btn btn-primary" onClick={onClose}>I saved them</button>}>
      <div className="stack">
        <div className="mono" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px 24px', fontSize: 15, padding: 16, background: 'var(--surface-2)', borderRadius: 8 }}>
          {codes.map((c) => <span key={c}>{c}</span>)}
        </div>
        <div className="row wrap">
          <button className="btn btn-secondary btn-sm" onClick={async () => { try { await navigator.clipboard.writeText(text); toast.success('Copied'); } catch { toast.error('Copy failed. Download them instead.'); } }}><Copy size={14} />Copy</button>
          <button className="btn btn-secondary btn-sm" onClick={download}><Download size={14} />Download</button>
        </div>
      </div>
    </Modal>
  );
}

function PasswordDialog({ title, sub, label, danger, onClose, run }: { title: string; sub: string; label: string; danger?: boolean; onClose: () => void; run: (pw: string) => Promise<void> }) {
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const go = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    try { await run(pw); } catch (err) { setError((err as ApiError).message); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title={title} sub={sub} size="narrow"
      footer={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={busy || !pw} onClick={() => go()}>{label}</button></>}>
      <form onSubmit={go}>
        <Field label="Your password" error={error}>
          <input className={`input ${error ? 'invalid' : ''}`} type="password" autoFocus autoComplete="current-password" value={pw} onChange={(e) => { setPw(e.target.value); setError(undefined); }} />
        </Field>
      </form>
    </Modal>
  );
}
