import { eq } from 'drizzle-orm';

import { env } from '../config/env';
import { db } from '../db/client';
import { emailTemplates, organizations } from '../db/schema';
import { badRequest } from './errors';
import { ownerEmails, sendEmail, track, type Email } from './mail';

/*
 * The emails Fortis sends by itself, and the wording staff can change in the admin area. Details go in as
 * {{name}}. Links to sign in, set a password or warn about a changed account aren't here: their wording is
 * part of keeping accounts safe, so it stays in the code.
 */

type Var = { label: string; sample: string };
export type Template = {
  name: string;
  when: string;
  group: 'automatic' | 'billing';
  /** Staff switch these on and off. Billing emails always go out. */
  optional?: boolean;
  /** News and tips: confirmed addresses only, with an unsubscribe link. */
  tip?: boolean;
  vars: Record<string, Var>;
  /** Details the email makes no sense without. */
  required?: string[];
  subject: string;
  body: string;
  button?: { label: string; path: string };
};

const firstName: Var = { label: 'First name', sample: 'Ada' };
const workspace: Var = { label: 'Workspace', sample: 'PayWave' };
const plan: Var = { label: 'Plan', sample: 'Fortis Core' };
const date = (label: string): Var => ({ label, sample: '18 Jan 2027' });
const BILLING = '/settings#billing';

export const TEMPLATES = {
  welcome: {
    name: 'Welcome',
    when: 'When a new person confirms their email',
    group: 'automatic',
    optional: true,
    vars: { first_name: firstName, workspace },
    subject: 'Welcome to Fortis',
    body: "Hello {{first_name}},\n\n{{workspace}} is ready. Fortis checks your code before each release for leaked keys, unsafe payment code and packages with known problems.\n\nStart by adding a project. You'll get a key and the command that runs your first scan.\n\nIf you get stuck, reply to this email.",
    button: { label: 'Add a project', path: '/projects' },
  },
  first_scan: {
    name: 'First scan reminder',
    when: "Three days after sign-up, if a workspace's key hasn't been used",
    group: 'automatic',
    optional: true,
    tip: true,
    vars: { first_name: firstName, workspace },
    subject: 'Ready for your first scan?',
    body: "Hello {{first_name}},\n\nWe haven't seen {{workspace}} connect a project yet. Add one, copy its key, and run the command shown there.\n\nIf something is in the way, reply and tell us. We'll help.",
    button: { label: 'Add a project', path: '/projects' },
  },
  quiet: {
    name: 'Gone quiet',
    when: '30 days after the last scan, on a paid plan or a trial',
    group: 'automatic',
    optional: true,
    tip: true,
    vars: { first_name: firstName, workspace, last_scan: date('Last scan') },
    subject: '{{workspace}} has no scans since {{last_scan}}',
    body: "Hello {{first_name}},\n\nThe last scan for {{workspace}} was on {{last_scan}}. Releases since then haven't been checked by Fortis.\n\nIf a pipeline or a key changed, Projects shows how to connect it again. If it's something else, reply and tell us.",
    button: { label: 'Open Projects', path: '/projects' },
  },
  trial_started: {
    name: 'Trial started',
    when: 'When Fortis gives a free trial',
    group: 'billing',
    vars: { workspace, plan, date: date('Trial ends') },
    required: ['date'],
    subject: 'Your {{plan}} trial has started',
    body: "{{workspace}} is now on {{plan}} until {{date}}.\n\nThere's nothing to pay. To keep it after the trial, choose a plan in Settings.",
    button: { label: 'See your plan', path: BILLING },
  },
  trial_ending: {
    name: 'Trial ending',
    when: 'Three days before a free trial ends',
    group: 'billing',
    vars: { workspace, plan, date: date('Trial ends') },
    required: ['date'],
    subject: 'Your {{plan}} trial ends on {{date}}',
    body: 'Your {{plan}} trial ends on {{date}}. After that {{workspace}} moves to Fortis Free. Your findings and history are kept.\n\nTo keep it, choose a plan in Settings.',
    button: { label: 'Choose a plan', path: BILLING },
  },
  trial_ended: {
    name: 'Trial ended',
    when: 'When a free trial ends',
    group: 'billing',
    vars: { workspace, plan },
    subject: 'Your workspace is now on Fortis Free',
    body: 'Your {{plan}} trial has ended, so {{workspace}} is on Fortis Free. Your findings, scans and history are all kept.\n\nChoose a plan any time in Settings.',
    button: { label: 'Choose a plan', path: BILLING },
  },
  receipt: {
    name: 'Receipt',
    when: 'After every payment',
    group: 'billing',
    vars: { workspace, plan, plan_dates: { label: 'Plan and dates', sample: 'Fortis Core, 19 Dec 2026 to 18 Jan 2027' }, total: { label: 'Total', sample: '₦483,750' }, amount: { label: 'Amount with VAT', sample: '₦450,000 + VAT ₦33,750 = ₦483,750 (paid by card)' }, reference: { label: 'Reference', sample: 'fts-4f8a9c2b' } },
    required: ['plan_dates', 'amount', 'reference'],
    subject: 'Fortis receipt: {{plan}}, {{total}}',
    body: 'Thank you. Payment received for {{workspace}}.\n\n{{plan_dates}}\n\nAmount: {{amount}}\n\nReference: {{reference}}. Every payment is listed in Settings.',
    button: { label: 'See your payments', path: BILLING },
  },
  invoice: {
    name: 'Invoice',
    when: 'When staff send an invoice, or send it again',
    group: 'billing',
    vars: { workspace, number: { label: 'Invoice number', sample: 'INV-0012' }, what: { label: 'What it covers', sample: 'Fortis Plus, 12 months' }, total: { label: 'Total', sample: '₦9,675,000' }, date: date('Pay by') },
    required: ['number', 'total', 'date'],
    subject: 'Invoice {{number}} from Fortis, {{total}}',
    body: 'Here is invoice {{number}} for {{workspace}}.\n\n{{what}}: {{total}}, VAT included. Please pay by {{date}}.\n\nOpen it to see the bank details, print it or save it as a PDF. Use {{number}} as the transfer reference, and we will switch the plan on once the money arrives.',
    button: { label: 'Open the invoice', path: '/invoice' },
  },
  refund: {
    name: 'Refund',
    when: 'When staff refund a payment',
    group: 'billing',
    vars: { workspace, plan, amount: { label: 'Amount', sample: '₦483,750' }, reference: { label: 'Payment reference', sample: 'fts-4f8a9c2b' } },
    required: ['amount', 'reference'],
    subject: "We've refunded {{amount}}",
    body: "We've sent back {{amount}} for {{workspace}}, from payment {{reference}}.\n\nIt goes to the card or bank account that paid. Banks can take up to 10 working days to show it.\n\nIf it hasn't arrived by then, reply to this email.",
    button: { label: 'See your payments', path: BILLING },
  },
  renewal_reminder: {
    name: 'Renewal reminder',
    when: 'Three days before a plan renews, when no card is saved',
    group: 'billing',
    vars: { workspace, plan, date: date('Renews on') },
    required: ['date'],
    subject: 'Your {{plan}} plan renews on {{date}}',
    body: "Your {{plan}} plan is paid up to {{date}}.\n\nThere's no card saved, so pay for the next month in Settings before then (card, transfer, USSD or bank).",
    button: { label: 'Pay in Settings', path: BILLING },
  },
  payment_failed: {
    name: 'Payment failed',
    when: "When a renewal can't be collected",
    group: 'billing',
    vars: { workspace, plan, date: date('Plan stays on until'), reason: { label: 'What happened', sample: 'We tried to charge your saved card and Paystack said: Insufficient funds' } },
    required: ['date', 'reason'],
    subject: "We couldn't renew your {{plan}} plan",
    body: '{{reason}}\n\nYour plan stays on until {{date}}. Pay in Settings before then to keep it.\n\nAfter that the workspace moves to Fortis Free. Your findings and history are kept.',
    button: { label: 'Pay in Settings', path: BILLING },
  },
  plan_ending: {
    name: 'Agreed plan ending',
    when: 'Three days before a plan agreed directly with Fortis ends',
    group: 'billing',
    vars: { workspace, plan, date: date('Plan ends') },
    required: ['date'],
    subject: 'Your {{plan}} plan ends on {{date}}',
    body: 'Your {{plan}} plan ends on {{date}}. After that {{workspace}} moves to Fortis Free. Your findings and history are kept.\n\nTo keep it, reply to this email.',
  },
  plan_ended: {
    name: 'Plan ended',
    when: 'When a plan ends, by choice or unpaid',
    group: 'billing',
    vars: { workspace, plan, reason: { label: 'Why it ended', sample: 'Your Fortis Core plan ended as you asked.' } },
    required: ['reason'],
    subject: 'Your workspace is now on Fortis Free',
    body: '{{reason}}\n\nYour findings, scans and history are all kept. Paid features are off until you choose a plan again.',
    button: { label: 'Choose a plan', path: BILLING },
  },
} satisfies Record<string, Template>;

export type TemplateKey = keyof typeof TEMPLATES;
export const TEMPLATE_KEYS = Object.keys(TEMPLATES) as TemplateKey[];
export const templateOf = (key: TemplateKey): Template => TEMPLATES[key];

const webUrl = (path: string) => `${env.WEB_URL.replace(/\/+$/, '')}${path}`;
const HOLE = /\{\{\s*([^{}]*?)\s*\}\}/g;
/** Filled once, so a name that itself contains {{…}} stays as typed. */
export const fill = (text: string, vars: Record<string, string>) => text.replace(HOLE, (_, name: string) => vars[name] ?? '');
export const paragraphs = (body: string) => body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

export type Wording = { subject: string; body: string; buttonLabel: string | null };
type Saved = typeof emailTemplates.$inferSelect;

export const wordingOf = (key: TemplateKey, saved?: Saved | null): Wording => {
  const t = templateOf(key);
  return { subject: saved?.subject ?? t.subject, body: saved?.body ?? t.body, buttonLabel: t.button ? (saved?.buttonLabel ?? t.button.label) : null };
};
/** Automatic emails start switched off, so nothing goes to customers before someone has read it. */
export const isOn = (key: TemplateKey, saved?: Saved | null) => (templateOf(key).optional ? (saved?.enabled ?? false) : true);

export async function savedTemplate(key: TemplateKey): Promise<Saved | null> {
  const [row] = await db.select().from(emailTemplates).where(eq(emailTemplates.key, key)).limit(1);
  return row ?? null;
}

/** Refuses wording that would send an email with a hole in it. */
export function checkWording(names: readonly string[], required: readonly string[], w: { subject: string; body: string }) {
  const used = [...`${w.subject}\n${w.body}`.matchAll(HOLE)].map((m) => m[1]!);
  const unknown = used.find((u) => !names.includes(u));
  if (unknown !== undefined) throw badRequest(`{{${unknown}}} isn't a detail this email can fill in. Use the buttons above the message.`, 'UNKNOWN_DETAIL');
  const inBody = [...w.body.matchAll(HOLE)].map((m) => m[1]!);
  const missing = required.find((r) => !inBody.includes(r));
  if (missing) throw badRequest(`Keep {{${missing}}} in the message. People need it.`, 'MISSING_DETAIL');
}

export function compose(key: TemplateKey, w: Wording, vars: Record<string, string>, extra: Partial<Email> = {}): Email {
  const t = templateOf(key);
  return {
    subject: fill(w.subject, vars),
    lines: paragraphs(w.body).map((p) => fill(p, vars).trim()).filter(Boolean),
    ...(t.button ? { button: { label: w.buttonLabel || t.button.label, url: webUrl(t.button.path) } } : {}),
    ...extra,
  };
}

export const sampleVars = (key: TemplateKey) => Object.fromEntries(Object.entries(templateOf(key).vars).map(([k, v]) => [k, v.sample]));

/** One of our emails, filled in for a workspace. */
export async function templateEmail(key: TemplateKey, orgId: string, vars: Record<string, string>): Promise<Email> {
  const [saved, [org]] = await Promise.all([savedTemplate(key), db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, orgId)).limit(1)]);
  return compose(key, wordingOf(key, saved), { workspace: org?.name ?? 'your workspace', ...vars });
}

/** Sends one of our emails to a workspace's owners, in the background. */
export function notifyOwnersWith(orgId: string, key: TemplateKey, vars: Record<string, string>) {
  track((async () => sendEmail(await ownerEmails(orgId), await templateEmail(key, orgId, vars)))());
}
