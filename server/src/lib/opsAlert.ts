// Problems with outside services (AI credit or a refused key, email that can't go out) never show in the app.
// They go by email to the operator instead (OPS_ALERT_EMAIL), at most once per kind of problem per hour.
import { config } from '../config';
import { sendMail } from './mail';

const lastSent = new Map<string, number>();
const HOUR = 60 * 60_000;

const AI_FOOTER = 'The app kept working, with fewer AI checks until it\'s fixed.';

export async function opsAlert(kind: string, details: string, log: { info: (o: object, s: string) => void; warn?: (o: object, s: string) => void } = console as never, footer = AI_FOOTER) {
  const to = config.ops.alertEmail;
  const now = Date.now();
  if ((lastSent.get(kind) ?? 0) > now - HOUR) return;
  lastSent.set(kind, now);
  if (!to) { if (log.warn) log.warn({ kind, details }, 'ops alert (OPS_ALERT_EMAIL not set, not sent)'); else log.info({ kind, details }, 'ops alert (OPS_ALERT_EMAIL not set, not sent)'); return; }
  const text = `Breeze.Ai needs attention on ${config.appUrl || 'the server'}.\n\n${details}\n\nUsers were not shown this message. ${footer}`;
  try { await sendMail({ to, subject: `Breeze.Ai alert: ${kind}`, text }, log); }
  catch (e) { if (log.warn) log.warn({ kind, err: (e as Error).message }, 'ops alert email failed'); else log.info({ kind, err: (e as Error).message }, 'ops alert email failed'); }
}
