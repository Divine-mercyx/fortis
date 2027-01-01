import { and, eq, sql } from 'drizzle-orm';

import { db } from '../db/client';
import { billingPayments, discountCodes, type billingSubscriptions } from '../db/schema';
import { badRequest } from './errors';

/* Discount codes. Staff make them, an owner types one when paying, and it can lower the renewals after that too. */

export type Discount = Pick<typeof discountCodes.$inferSelect, 'id' | 'code' | 'percentOff' | 'amountOffKobo' | 'plan' | 'months'>;

export const cleanCode = (typed: string) => typed.trim().toUpperCase();

/** What a code takes off a month's price, before VAT. */
export function takeOff(listKobo: number, plan: string, d: Discount | null): number {
  if (!d || (d.plan && d.plan !== plan)) return 0;
  return d.percentOff ? Math.round((listKobo * d.percentOff) / 100) : (d.amountOffKobo ?? 0);
}

/** The code a paying workspace still has months left on. */
export async function carriedDiscount(sub: typeof billingSubscriptions.$inferSelect | null): Promise<Discount | null> {
  if (!sub?.discountId || sub.status === 'ended' || sub.discountMonthsLeft === 0) return null;
  const [d] = await db.select().from(discountCodes).where(eq(discountCodes.id, sub.discountId)).limit(1);
  return d ?? null;
}

/** Workspaces that have paid with a code. Someone who only opened the payment page doesn't use one up. */
export const usesOf = (codeId: string) =>
  db.select({ n: sql<number>`count(distinct ${billingPayments.orgId})::int` }).from(billingPayments).where(and(eq(billingPayments.discountId, codeId), eq(billingPayments.status, 'success'))).then((r) => r[0]!.n);

/** A code someone typed, or the reason it can't be used. */
export async function findCode(orgId: string, typed: string, plan: string): Promise<Discount> {
  const [d] = await db.select().from(discountCodes).where(eq(discountCodes.code, cleanCode(typed))).limit(1);
  if (!d || d.endedAt || (d.expiresAt && d.expiresAt <= new Date())) throw badRequest("That code isn't valid, or it has ended.", 'BAD_DISCOUNT');
  if (d.plan && d.plan !== plan) throw badRequest("That code is for a different plan.", 'BAD_DISCOUNT');
  const [used] = await db.select({ id: billingPayments.id }).from(billingPayments).where(and(eq(billingPayments.orgId, orgId), eq(billingPayments.discountId, d.id), eq(billingPayments.status, 'success'))).limit(1);
  if (used) throw badRequest('This workspace has already used that code.', 'BAD_DISCOUNT');
  if (d.maxUses !== null && (await usesOf(d.id)) >= d.maxUses) throw badRequest('That code has been used up.', 'BAD_DISCOUNT');
  return d;
}
