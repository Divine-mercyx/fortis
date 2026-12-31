import { and, eq } from 'drizzle-orm';

import { env } from '../config/env';
import { db } from '../db/client';
import { memberships, users } from '../db/schema';

/* Plain service emails through Resend: receipts, reminders, links to confirm an address or set a password. */

export type Email = { subject: string; lines: string[]; button?: { label: string; url: string } };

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

export async function sendEmail(to: string[], email: Email) {
  if (!env.RESEND_API_KEY || !to.length) return false;
  const { button } = email;
  const text = `${email.lines.join('\n\n')}${button ? `\n\n${button.label}: ${button.url}` : ''}\n\nFortis`;
  const html = `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#0b1b33">${email.lines.map((l) => `<p>${esc(l)}</p>`).join('')}${
    button ? `<p style="margin:24px 0"><a href="${esc(button.url)}" style="display:inline-block;background:#0e7a55;color:#fff;font-weight:600;padding:12px 18px;border-radius:8px;text-decoration:none">${esc(button.label)}</a></p>` : ''
  }<p style="color:#5b6b85">Fortis</p></div>`;
  const res = await send('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.ALERTS_FROM, to, subject: email.subject, text, html }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Email API answered ${res.status}`);
  return true;
}

export async function ownerEmails(orgId: string): Promise<string[]> {
  const rows = await db.select({ email: users.email }).from(memberships).innerJoin(users, eq(users.id, memberships.userId)).where(and(eq(memberships.orgId, orgId), eq(memberships.role, 'owner')));
  return rows.map((r) => r.email);
}
