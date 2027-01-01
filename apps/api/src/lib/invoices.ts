import { and, desc, eq, ne, sql } from 'drizzle-orm';

import { env } from '../config/env';
import { db, type DbOrTx } from '../db/client';
import { billingPayments, billingSubscriptions, companyDetails, invoices, organizations, planGrants, type InvoiceBuyer } from '../db/schema';
import { addMonth, day, loadGrant, loadSubscription, log, naira, planName, sendReceipt, vatOn } from './billing';
import { conflict, notFound } from './errors';
import { ownerEmails, sendEmail, track } from './mail';
import { sign, signedBy } from './secret-box';
import { templateEmail } from './templates';

/*
 * Invoices for companies that pay by bank transfer. Staff issue one, the customer's finance team opens it from a
 * signed link without an account, and when the money arrives staff mark it paid, which switches the plan on.
 */

export type Invoice = typeof invoices.$inferSelect;
export const numberOf = (i: { seq: number }) => `INV-${String(i.seq).padStart(4, '0')}`;
const webUrl = () => env.WEB_URL.replace(/\/+$/, '');
/** After the #, so the link's secret part never reaches a server log. */
export const invoiceUrl = (id: string) => `${webUrl()}/invoice#token=${id}.${sign('invoice', id)}`;
export function readInvoiceToken(token: string): string | null {
  const [id, proof, extra] = token.split('.');
  return id && proof && extra === undefined && /^[0-9a-f-]{36}$/.test(id) && signedBy('invoice', id, proof) ? id : null;
}

export const whatFor = (i: Pick<Invoice, 'plan' | 'months'>) => `${planName(i.plan)}, ${i.months} ${i.months === 1 ? 'month' : 'months'}`;

export async function company() {
  const [row] = await db.select().from(companyDetails).limit(1);
  return row ?? null;
}

export function addMonths(d: Date, n: number): Date {
  const anchor = d.getUTCDate();
  let out = d;
  for (let i = 0; i < n; i++) out = addMonth(out);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(anchor, last));
  return out;
}

/** What paying this invoice today would cover. Time already paid for on the same plan comes first. */
export async function periodFor(orgId: string, plan: string, months: number, tx: DbOrTx = db, now = new Date()) {
  const sub = await loadSubscription(orgId, tx);
  const live = sub && sub.status !== 'ended' ? sub : null;
  const grant = live ? null : await loadGrant(orgId, tx);
  const covered = live?.plan === plan ? live.currentPeriodEnd : grant?.plan === plan && grant.kind === 'agreement' ? grant.endsAt : null;
  const start = covered && covered > now ? covered : now;
  return { start, end: addMonths(start, months), live };
}

export async function issueInvoice(tx: DbOrTx, input: { orgId: string; plan: string; months: number; baseKobo: number; buyer: InvoiceBuyer; note: string; dueAt: Date; by: string }): Promise<Invoice> {
  // One at a time, so numbers have no gaps and no repeats.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('fortis-invoice-number'))`);
  const [seller] = await tx.select().from(companyDetails).limit(1);
  if (!seller) throw conflict('Add your company and bank details first. They go on every invoice.', 'NO_COMPANY');
  const [last] = await tx.select({ n: sql<number>`coalesce(max(${invoices.seq}), 0)::int` }).from(invoices);
  const { legalName, address, taxId, bankName, accountName, accountNumber } = seller;
  const [row] = await tx
    .insert(invoices)
    .values({ seq: last!.n + 1, orgId: input.orgId, plan: input.plan, months: input.months, baseKobo: input.baseKobo, vatKobo: vatOn(input.baseKobo), vatPercent: env.BILLING_VAT_PERCENT, seller: { legalName, address, taxId, bankName, accountName, accountNumber }, buyer: input.buyer, note: input.note, dueAt: input.dueAt, createdBy: input.by })
    .returning();
  return row!;
}

/** Emails the invoice to the address on it and to the workspace's owners. */
export function emailInvoice(i: Invoice) {
  track(
    (async () => {
      const to = [...new Set([i.buyer.email, ...(i.orgId ? await ownerEmails(i.orgId) : [])].map((e) => e.toLowerCase()))];
      const email = await templateEmail('invoice', i.orgId!, { number: numberOf(i), what: whatFor(i), total: naira(i.baseKobo + i.vatKobo), date: day(i.dueAt) });
      if (email.button) email.button.url = invoiceUrl(i.id);
      if (await sendEmail(to, email)) await db.update(invoices).set({ sentAt: new Date() }).where(eq(invoices.id, i.id));
    })(),
  );
}

/** The money arrived: records the payment, switches the plan on and stops any automatic payments. */
export async function payInvoice(tx: DbOrTx, id: string, input: { paidAt: Date; by: string }) {
  const [i] = await tx.select().from(invoices).where(eq(invoices.id, id)).for('update').limit(1);
  if (!i) throw notFound('Invoice not found.');
  if (i.status !== 'open') throw conflict(i.status === 'paid' ? 'This invoice is already paid.' : 'This invoice was cancelled.', 'INVOICE_CLOSED');
  const [org] = i.orgId ? await tx.select().from(organizations).where(eq(organizations.id, i.orgId)).for('update').limit(1) : [];
  if (!org) throw conflict('This workspace no longer exists.', 'NO_WORKSPACE');
  const { start, end, live } = await periodFor(org.id, i.plan, i.months, tx);
  await tx.insert(billingPayments).values({ orgId: org.id, reference: numberOf(i), kind: 'invoice', plan: i.plan, amountKobo: i.baseKobo + i.vatKobo, vatKobo: i.vatKobo, status: 'success', channel: 'bank_transfer', periodStart: start, periodEnd: end, createdBy: input.by, paidAt: input.paidAt });
  if (live) await tx.update(billingSubscriptions).set({ status: 'ended', cancelAtPeriodEnd: false, nextPlan: null, graceEndsAt: null, updatedAt: new Date() }).where(eq(billingSubscriptions.orgId, org.id));
  await tx.delete(planGrants).where(eq(planGrants.orgId, org.id));
  await tx.insert(planGrants).values({ orgId: org.id, plan: i.plan, kind: 'agreement', endsAt: end, createdBy: input.by });
  await tx.update(organizations).set({ plan: i.plan }).where(eq(organizations.id, org.id));
  await tx.update(invoices).set({ status: 'paid', paidAt: input.paidAt, periodStart: start, periodEnd: end }).where(eq(invoices.id, i.id));
  await log(tx, org.id, 'billing.invoice_paid', { number: numberOf(i), plan: i.plan, amountKobo: i.baseKobo + i.vatKobo, until: end.toISOString(), by: 'fortis' });
  if (org.plan !== i.plan) await log(tx, org.id, 'plan.changed', { from: org.plan, to: i.plan, by: 'fortis', reference: numberOf(i) });
  return { invoice: i, org, end, stopped: Boolean(live) };
}
export const invoiceReceipt = (i: Invoice) => track(sendReceipt(numberOf(i)));

/** What the customer sees in Settings. */
export async function customerInvoices(orgId: string) {
  const rows = await db.select().from(invoices).where(and(eq(invoices.orgId, orgId), ne(invoices.status, 'void'))).orderBy(desc(invoices.seq)).limit(24);
  return rows.map((i) => ({ number: numberOf(i), what: whatFor(i), totalKobo: i.baseKobo + i.vatKobo, status: i.status, dueAt: i.dueAt, paidAt: i.paidAt, url: invoiceUrl(i.id) }));
}

/** The invoice itself, for its page. */
export const presentInvoice = (i: Invoice) => ({
  number: numberOf(i),
  status: i.status,
  seller: i.seller,
  buyer: i.buyer,
  plan: planName(i.plan),
  months: i.months,
  baseKobo: i.baseKobo,
  vatKobo: i.vatKobo,
  vatPercent: i.vatPercent,
  totalKobo: i.baseKobo + i.vatKobo,
  note: i.note,
  issuedAt: i.createdAt,
  dueAt: i.dueAt,
  paidAt: i.paidAt,
  periodStart: i.periodStart,
  periodEnd: i.periodEnd,
});

/** One row for staff. */
export const staffInvoice = (i: Invoice) => ({
  id: i.id,
  number: numberOf(i),
  orgId: i.orgId,
  customer: i.buyer.name,
  email: i.buyer.email,
  plan: i.plan,
  months: i.months,
  totalKobo: i.baseKobo + i.vatKobo,
  vatKobo: i.vatKobo,
  status: i.status,
  dueAt: i.dueAt,
  paidAt: i.paidAt,
  sentAt: i.sentAt,
  createdAt: i.createdAt,
  url: invoiceUrl(i.id),
});
