import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../db/client';
import { billingPayments, billingRefunds, users } from '../db/schema';
import { naira, paystack, PaystackError, planName } from './billing';
import { badRequest, conflict, notFound } from './errors';
import { notifyOwnersWith } from './templates';

/*
 * Sending money back through Paystack. The refund is saved first and Paystack asked second. If the answer is lost
 * the refund stays 'sending', which blocks another one for that payment until Paystack's own list shows whether it
 * arrived. Nothing is ever asked for twice.
 */

export type RefundRow = typeof billingRefunds.$inferSelect;
const OPEN = ['sending', 'pending', 'processing', 'needs_attention'];
/** Long enough for a slow request to have shown up in Paystack's list. */
const LOST_AFTER_MS = 15 * 60_000;

type Theirs = { id?: number; status?: string; amount?: number; transaction_reference?: string };
const statusOf = (s: string | undefined) => {
  const v = (s ?? '').replace(/-/g, '_');
  return ['processing', 'needs_attention', 'processed', 'failed'].includes(v) ? v : 'pending';
};
const refused = (e: unknown): e is PaystackError => e instanceof PaystackError && e.status >= 400 && e.status < 500;

/** Saves what Paystack says, and tells the customer once it has been accepted. */
async function apply(r: RefundRow, theirs: Theirs): Promise<RefundRow> {
  const status = statusOf(theirs.status);
  const now = new Date();
  const [saved] = await db
    .update(billingRefunds)
    .set({ status, paystackId: theirs.id ? String(theirs.id) : r.paystackId, failureReason: status === 'failed' ? "Paystack couldn't complete it. The money stays in your Paystack balance." : null, processedAt: status === 'processed' ? (r.processedAt ?? now) : null, updatedAt: now })
    .where(eq(billingRefunds.id, r.id))
    .returning();
  if (status !== 'failed') await tell(saved!);
  return saved!;
}

/** One email for each refund, however many times Paystack reports it. */
async function tell(r: RefundRow) {
  if (!r.notify) return;
  const [claimed] = await db.update(billingRefunds).set({ emailedAt: new Date() }).where(and(eq(billingRefunds.id, r.id), sql`${billingRefunds.emailedAt} is null`)).returning({ id: billingRefunds.id });
  if (!claimed) return;
  const [p] = await db.select().from(billingPayments).where(eq(billingPayments.id, r.paymentId)).limit(1);
  if (p) notifyOwnersWith(r.orgId, 'refund', { plan: planName(p.plan), amount: naira(r.amountKobo), reference: p.reference });
}

/** Starts a refund. An invoice was paid by bank transfer, so this only records money staff sent back themselves. */
export async function startRefund(input: { orgId: string; reference: string; amountKobo?: number; notify: boolean; by: string }) {
  const { refund, payment } = await db.transaction(async (tx) => {
    const [p] = await tx.select().from(billingPayments).where(and(eq(billingPayments.reference, input.reference), eq(billingPayments.orgId, input.orgId))).for('update').limit(1);
    if (!p) throw notFound('Payment not found.');
    if (p.status !== 'success') throw conflict("This payment didn't go through, so there's nothing to refund.", 'NOT_PAID');
    const earlier = await tx.select().from(billingRefunds).where(eq(billingRefunds.paymentId, p.id));
    if (earlier.some((r) => r.status === 'sending')) throw conflict("We don't know yet if Paystack received the last refund. Check it again before you start another.", 'REFUND_UNCLEAR');
    const left = p.amountKobo - earlier.filter((r) => r.status !== 'failed').reduce((t, r) => t + r.amountKobo, 0);
    const amount = input.amountKobo ?? left;
    if (left <= 0) throw conflict('This payment has already been refunded in full.', 'REFUNDED');
    if (amount > left) throw badRequest(`You can refund up to ${naira(left)} of this payment.`, 'TOO_MUCH');
    const method = p.kind === 'invoice' ? 'bank' : 'paystack';
    const [r] = await tx
      .insert(billingRefunds)
      .values({ orgId: p.orgId, paymentId: p.id, amountKobo: amount, vatKobo: Math.round((p.vatKobo * amount) / p.amountKobo), status: method === 'bank' ? 'processed' : 'sending', method, notify: input.notify, createdBy: input.by, processedAt: method === 'bank' ? new Date() : null })
      .returning();
    return { refund: r!, payment: p };
  });
  if (refund.method === 'bank') {
    await tell(refund);
    return { refund, payment };
  }
  try {
    const theirs = await paystack<Theirs>('/refund', { transaction: payment.reference, amount: refund.amountKobo, currency: 'NGN', customer_note: 'Refund from Fortis' });
    return { refund: await apply(refund, theirs), payment };
  } catch (e) {
    if (refused(e)) {
      await db.update(billingRefunds).set({ status: 'failed', failureReason: e.message, updatedAt: new Date() }).where(eq(billingRefunds.id, refund.id));
      throw badRequest(`Paystack refused it: ${e.message}`, 'REFUND_REFUSED');
    }
    // It may or may not have arrived. Stays 'sending' until Paystack's list answers.
    console.error('refund answer lost', refund.id, e instanceof Error ? e.message : e);
    return { refund, payment };
  }
}

/** Asks Paystack where a refund stands. */
export async function refreshRefund(r: RefundRow, now = new Date()): Promise<RefundRow> {
  if (r.method !== 'paystack' || !OPEN.includes(r.status)) return r;
  if (r.paystackId) return apply(r, await paystack<Theirs>(`/refund/${encodeURIComponent(r.paystackId)}`));
  const [p] = await db.select({ reference: billingPayments.reference }).from(billingPayments).where(eq(billingPayments.id, r.paymentId)).limit(1);
  const from = new Date(r.createdAt.getTime() - 10 * 60_000).toISOString();
  for (let page = 1; page <= 20; page++) {
    const list = await paystack<Theirs[]>(`/refund?perPage=100&page=${page}&from=${encodeURIComponent(from)}`);
    const match = list.filter((t) => t.id && t.transaction_reference === p!.reference && Number(t.amount) === r.amountKobo);
    const known = match.length ? await db.select({ id: billingRefunds.paystackId }).from(billingRefunds).where(inArray(billingRefunds.paystackId, match.map((t) => String(t.id)))) : [];
    const found = match.find((t) => !known.some((k) => k.id === String(t.id)));
    if (found) return apply(r, found);
    if (list.length < 100) {
      if (now.getTime() - r.createdAt.getTime() < LOST_AFTER_MS) return r;
      const [gone] = await db.update(billingRefunds).set({ status: 'failed', failureReason: 'It never reached Paystack, so no money moved. You can try again.', updatedAt: now }).where(eq(billingRefunds.id, r.id)).returning();
      return gone!;
    }
  }
  return r;
}

/** A webhook said something changed on this payment. */
export async function refreshRefundsOf(reference: string) {
  const rows = await db.select({ r: billingRefunds }).from(billingRefunds).innerJoin(billingPayments, eq(billingPayments.id, billingRefunds.paymentId)).where(and(eq(billingPayments.reference, reference), inArray(billingRefunds.status, OPEN)));
  // One still being sent is left to the request that is sending it.
  for (const { r } of rows) if (r.paystackId) await refreshRefund(r);
}

/** Daily, in case a webhook was missed. */
export async function runDueRefunds(now = new Date()) {
  const due = await db.select().from(billingRefunds).where(and(eq(billingRefunds.method, 'paystack'), inArray(billingRefunds.status, OPEN))).orderBy(asc(billingRefunds.updatedAt)).limit(100);
  const changed: string[] = [];
  for (const r of due) {
    try {
      if ((await refreshRefund(r, now)).status !== r.status) changed.push(r.id);
    } catch (e) {
      console.error('refund check failed for', r.id, e instanceof Error ? e.message : e);
    }
  }
  return changed;
}

export const refundsOf = (orgId: string) =>
  db
    .select({ id: billingRefunds.id, reference: billingPayments.reference, amountKobo: billingRefunds.amountKobo, status: billingRefunds.status, method: billingRefunds.method, failureReason: billingRefunds.failureReason, createdAt: billingRefunds.createdAt, processedAt: billingRefunds.processedAt, by: users.name })
    .from(billingRefunds)
    .innerJoin(billingPayments, eq(billingPayments.id, billingRefunds.paymentId))
    .leftJoin(users, eq(users.id, billingRefunds.createdBy))
    .where(eq(billingRefunds.orgId, orgId))
    .orderBy(desc(billingRefunds.createdAt));
