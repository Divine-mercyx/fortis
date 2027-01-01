import { and, eq } from 'drizzle-orm';

import { env } from '../config/env';
import { db } from '../db/client';
import { memberships, users } from '../db/schema';

/* Service emails through Resend, in one plain layout: receipts, reminders, links, and messages staff write. */

export type Email = {
  subject: string;
  /** Paragraphs. A line break inside one is kept. */
  lines: string[];
  button?: { label: string; url: string };
  /** For news and tips: where to stop them, and the address mail apps call for one-click unsubscribe. */
  unsubscribe?: { page: string; oneClick: string };
};

export const HELP_EMAIL = 'hello@fortiswatchdog.com';
const API = 'https://api.resend.com';

type Sender = typeof fetch;
let send: Sender = (...args) => fetch(...args);
/** Tests replace the network call. */
export function setMailTransport(fn: Sender | null) {
  send = fn ?? ((...args) => fetch(...args));
}

const pending = new Set<Promise<unknown>>();
/** Lets an email finish in the background. A failure is logged and never breaks the request that caused it. */
export function track(p: Promise<unknown>) {
  const q = p.catch((e) => console.error('email failed', e instanceof Error ? e.message : e)).finally(() => pending.delete(q));
  pending.add(q);
}
/** Emails still being sent, so tests can wait for them. */
export async function mailIdle() {
  while (pending.size) await Promise.allSettled([...pending]);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Tables and inline styles, because that's what mail apps agree on. No images, so nothing is blocked or tracked. */
export function emailHtml({ lines, button, unsubscribe }: Email): string {
  const font = "font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f9;${font}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9"><tr><td align="center" style="padding:28px 14px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;${font}">
<tr><td style="padding:0 4px 14px;font-size:20px;font-weight:800;letter-spacing:-.02em;color:#0b1b33">fortis</td></tr>
<tr><td style="background:#ffffff;border:1px solid #e7e9ef;border-top:4px solid #0e7a55;border-radius:12px;padding:28px 28px 14px;font-size:15.5px;line-height:1.6;color:#26344d;overflow-wrap:anywhere">
${lines.map((l) => `<p style="margin:0 0 16px">${esc(l).replace(/\n/g, '<br>')}</p>`).join('\n')}${
    button ? `\n<p style="margin:22px 0"><a href="${esc(button.url)}" style="display:inline-block;background:#0e7a55;color:#ffffff;font-weight:700;padding:13px 20px;border-radius:9px;text-decoration:none">${esc(button.label)}</a></p>` : ''
  }
</td></tr>
<tr><td style="padding:16px 4px;font-size:12.5px;line-height:1.6;color:#667085">Questions? Reply to this email or write to ${HELP_EMAIL}.${
    unsubscribe ? `<br>Don't want news and tips? <a href="${esc(unsubscribe.page)}" style="color:#667085">Unsubscribe</a>. You'll still get receipts and security emails.` : ''
  }</td></tr>
</table></td></tr></table></body></html>`;
}

export function emailText({ lines, button, unsubscribe }: Email): string {
  return [...lines, ...(button ? [`${button.label}: ${button.url}`] : []), 'Fortis', ...(unsubscribe ? [`Unsubscribe from news and tips: ${unsubscribe.page}`] : [])].join('\n\n');
}

const payload = (to: string[], email: Email) => ({
  from: env.ALERTS_FROM,
  to,
  reply_to: HELP_EMAIL,
  // Names typed by customers can end up in a subject: keep it to one line.
  subject: email.subject.replace(/\s+/g, ' ').trim(),
  text: emailText(email),
  html: emailHtml(email),
  ...(email.unsubscribe ? { headers: { 'List-Unsubscribe': `<${email.unsubscribe.oneClick}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } } : {}),
});

export class MailError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Email API answered ${status}${code ? ` (${code})` : ''}`);
  }
  /** The account can't send any more for now, or at all: trying the next email won't help. */
  get stops() {
    return this.status === 429 || this.status === 401 || this.status === 403 || this.status >= 500;
  }
}

const TRIES = 4;
/** Resend allows a few requests a second. A short wait clears that; a used-up daily or monthly allowance doesn't. */
async function call(path: string, body: unknown, idempotencyKey?: string) {
  for (let attempt = 1; ; attempt++) {
    const res = await send(`${API}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json', ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return;
    const code = await res.json().then((b) => String((b as { name?: string }).name ?? ''), () => '');
    if (res.status !== 429 || code.includes('quota') || attempt === TRIES) throw new MailError(res.status, code);
    const wait = Math.min(Number(res.headers.get('retry-after')) || 1, 5);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}

export async function sendEmail(to: string[], email: Email) {
  if (!env.RESEND_API_KEY || !to.length) return false;
  await call('/emails', payload(to, email));
  return true;
}

export const BATCH = 100;
/** Up to 100 emails in one request. The key stops a repeat of the same request from sending twice. */
export async function sendBatch(emails: { to: string; email: Email }[], idempotencyKey: string) {
  await call('/emails/batch', emails.map((e) => payload([e.to], e.email)), idempotencyKey);
}

export async function ownerEmails(orgId: string): Promise<string[]> {
  const rows = await db.select({ email: users.email }).from(memberships).innerJoin(users, eq(users.id, memberships.userId)).where(and(eq(memberships.orgId, orgId), eq(memberships.role, 'owner')));
  return rows.map((r) => r.email);
}
