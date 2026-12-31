// "Send to client" for invoices and pay applications: who it goes to and an optional note, then the email goes out
// from the server. When email isn't set up on the server yet, the document is still marked sent and this dialog
// offers the client link (and the PDF) so the office can send it by hand.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Printer, Send } from 'lucide-react';
import type { ApiError, SendResult } from '@/api';
import { Field, Modal, useToast } from '@/components/ui';

export default function SendDialog({ what, number, defaultTo, clientName, onClose, send, skip }: {
  /** "invoice" or "pay application", for the wording. */
  what: string;
  number: string;
  defaultTo: string;
  clientName?: string;
  onClose: () => void;
  send: (to: string, message: string) => Promise<SendResult>;
  /** For a draft: mark it sent without an email (the client gets it another way, e.g. a GC portal). */
  skip?: { label: string; run: () => Promise<unknown> };
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [to, setTo] = useState(defaultTo);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState<SendResult | null>(null);

  const go = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const email = to.trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) { setError('Enter a valid email'); return; }
    setBusy(true);
    try {
      const r = await send(email, message.trim());
      qc.invalidateQueries();
      if (r.emailed) { toast.success(`Emailed ${number} to ${r.to}`); onClose(); }
      else setManual(r);
    } catch (err) {
      setError((err as ApiError).message || 'Something went wrong. Please try again.');
    } finally { setBusy(false); }
  };

  if (manual) {
    const copy = async () => {
      try { await navigator.clipboard.writeText(manual.link!); toast.success('Link copied'); } catch { toast.error("Couldn't copy. Select the link and copy it instead."); }
    };
    return (
      <Modal open onClose={onClose} title={`${number} is marked as sent`} size="narrow"
        footer={<><button className="btn btn-secondary" onClick={() => { onClose(); setTimeout(() => window.print(), 100); }}><Printer size={15} />Print / PDF</button><button className="btn btn-primary" onClick={onClose}><Check size={15} />Done</button></>}>
        <div className="stack">
          <p>Sorry, email isn't turned on for your workspace yet, so we couldn't email it for you. We've let our team know.</p>
          <p className="muted">Please send it to {manual.to} yourself for now{manual.link ? ' with this link, which opens the PDF without signing in' : ', from the printed PDF'}.</p>
          {manual.link && <Field label="Link for your client">
            <div className="row" style={{ gap: 8 }}>
              <input className="input mono" readOnly value={manual.link} onFocus={(e) => e.currentTarget.select()} />
              <button className="btn btn-secondary" onClick={copy}><Copy size={15} />Copy</button>
            </div>
          </Field>}
        </div>
      </Modal>
    );
  }

  return (
    <Modal open onClose={onClose} title={`Send ${number}`} sub={`We'll email ${clientName ?? 'your client'} a link to the ${what} PDF. Replies come back to you.`} size="narrow"
      footer={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        {skip && <button className="btn btn-secondary" disabled={busy} onClick={async () => { setBusy(true); try { if (await skip.run()) onClose(); } finally { setBusy(false); } }}>{skip.label}</button>}
        <button className="btn btn-primary" disabled={busy} onClick={() => go()}><Send size={15} />{busy ? 'Sending…' : 'Send'}</button></>}>
      <form onSubmit={go} className="stack">
        <Field label="To" error={error}>
          <input className={`input ${error ? 'invalid' : ''}`} type="email" autoComplete="email" value={to} onChange={(e) => { setTo(e.target.value); setError(undefined); }} />
        </Field>
        <Field label="Message" optional>
          <textarea className="input" rows={3} placeholder="Thanks for the work. Let us know if you have any questions." value={message} onChange={(e) => setMessage(e.target.value)} />
        </Field>
      </form>
    </Modal>
  );
}
