// Outgoing email through any SMTP provider. Without SMTP_URL (development) messages are written to the log.
import nodemailer from 'nodemailer';
import { config } from '../config';

const transport = config.mail.smtpUrl ? nodemailer.createTransport(config.mail.smtpUrl) : null;
export const outbox: { to: string; subject: string; text: string }[] = []; // last few dev emails, used by tests

export interface Mail {
  to: string; subject: string; text: string; html?: string; replyTo?: string; attachments?: { filename: string; content: Buffer }[];
  /** Skips the admin BCC below: for anything carrying a one-time token (password reset, 2FA code, invite link)
   *  that would let whoever reads the BCC'd copy sign in as that person. */
  sensitive?: boolean;
}

/** Every non-sensitive email also goes to the people watching the whole portal. */
const ADMIN_BCC = ['james@breezeestimating.ai', 'info@breezeestimating.ai'];

/** True when an SMTP provider is set up, so emails really go out. */
export const mailReady = !!transport;

/** Sends the email. Resolves to true when it went out by SMTP, false when SMTP isn't set up (it is only logged). */
export async function sendMail(m: Mail, log: { info: (o: object, s: string) => void } = console as never): Promise<boolean> {
  if (!transport) {
    outbox.unshift({ to: m.to, subject: m.subject, text: m.text });
    outbox.length = Math.min(outbox.length, 50);
    log.info({ to: m.to, subject: m.subject, text: m.text }, 'email (SMTP_URL not set, not sent)');
    return false;
  }
  const { sensitive, ...mail } = m;
  await transport.sendMail({ from: config.mail.from, ...(sensitive ? {} : { bcc: ADMIN_BCC }), ...mail });
  return true;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
/** Plain, readable HTML version of a text email with one button. */
export const htmlEmail = (text: string, button?: { label: string; url: string }) =>
  `<div style="font-family:Inter,Arial,sans-serif;font-size:15px;line-height:1.5;color:#0f172a;max-width:560px">` +
  text.split('\n\n').map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('') +
  (button ? `<p><a href="${esc(button.url)}" style="display:inline-block;background:#1d4ed8;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${esc(button.label)}</a></p>` : '') +
  `<p style="color:#64748b;font-size:12px">Sent by Breeze.Ai</p></div>`;
