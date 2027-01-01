import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { and, desc, eq, gt, inArray, like, lte, ne, or, sql } from 'drizzle-orm';

import { PLANS, isPlanId, type PlanId } from '@fortis/shared';

import { env } from '../config/env';
import { db, type DbOrTx } from '../db/client';
import { auditLog, billingPayments, billingSubscriptions, discountCodes, organizations, planGrants, users } from '../db/schema';
import { carriedDiscount, findCode, takeOff, type Discount } from './discounts';
import { AppError, badRequest, conflict } from './errors';
import { customerInvoices } from './invoices';
import { mailIdle, ownerEmails, sendEmail, setMailTransport, track, type Email } from './mail';
import { open, seal } from './secret-box';
import { notifyOwnersWith, templateEmail } from './templates';

/*
 * Paying for a plan in naira through Paystack.
 *
 * - An owner picks Core or Plus and pays on Paystack's page by card, bank transfer, USSD or bank.
 *   The plan switches when Paystack confirms the payment, by webhook or when the owner comes back.
 * - Each month the saved card is charged (a cron calls runDueBilling). A workspace that paid by
 *   transfer gets a reminder and pays again.
 * - A failed renewal keeps the plan for BILLING_GRACE_DAYS, then the workspace steps down to Free.
 *   Findings and history stay; only the paid features switch off.
 * - Every payment, plan change and step down is in the audit log.
 */

export type PaidPlan = 'core' | 'plus';
export const SELF_SERVE: readonly PaidPlan[] = ['core', 'plus'];
const RANK: Record<PlanId, number> = { free: 0, core: 1, plus: 2, enterprise: 3 };
const MIN_CHARGE_KOBO = 100_00;
const DAY = 24 * 60 * 60 * 1000;
const REMIND_BEFORE_MS = 3 * DAY;

export const billingReady = () => Boolean(env.PAYSTACK_SECRET_KEY);

/* ---------------- money and dates ---------------- */

export function vatOn(baseKobo: number) {
  return Math.round((baseKobo * env.BILLING_VAT_PERCENT) / 100);
}

export type Price = { base: number; vat: number; total: number; discount: number; credit?: number };

/** A month of a plan, less any discount, plus VAT. */
export function priceFor(plan: PaidPlan, code: Discount | null = null): Price {
  const list = PLANS[plan].monthlyPriceKobo ?? 0;
  const discount = Math.min(takeOff(list, plan, code), Math.max(0, list - MIN_CHARGE_KOBO));
  const base = list - discount;
  const vat = vatOn(base);
  return { base, vat, total: base + vat, discount };
}

/** One calendar month later; the 31st becomes the last day of a shorter month. */
export function addMonth(d: Date): Date {
  const out = new Date(d);
  const day = out.getUTCDate();
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + 1);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

/** What an upgrade costs now: the new plan's price, less the unused part of what was paid for the old one. `paid` is that amount before VAT, when it wasn't the full price. */
export function upgradePrice(from: PaidPlan, to: PaidPlan, periodStart: Date, periodEnd: Date, { now = new Date(), paid, code = null }: { now?: Date; paid?: number | null; code?: Discount | null } = {}) {
  const length = periodEnd.getTime() - periodStart.getTime();
  const left = Math.max(0, Math.min(length, periodEnd.getTime() - now.getTime()));
  const credit = length > 0 ? Math.round((Math.min(PLANS[from].monthlyPriceKobo ?? 0, paid ?? Infinity) * left) / length) : 0;
  const { base: month, discount } = priceFor(to, code);
  const base = Math.max(MIN_CHARGE_KOBO, month - credit);
  const vat = vatOn(base);
  return { base, vat, total: base + vat, credit, discount };
}

export const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: kobo % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
export const day = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' });

/* ---------------- Paystack ---------------- */

type Sender = typeof fetch;
let send: Sender = (...args) => fetch(...args);
/** Tests replace the network calls (Paystack and the email API). */
export function setBillingTransport(fn: Sender | null) {
  setMailTransport(fn);
  send = fn ?? ((...args) => fetch(...args));
}

export type PaystackAuthorization = {
  authorization_code?: string;
  reusable?: boolean;
  channel?: string;
  brand?: string;
  last4?: string;
  exp_month?: string;
  exp_year?: string;
};
export type PaystackTransaction = {
  id?: number;
  reference: string;
  status: string;
  amount: number;
  currency: string;
  channel?: string;
  gateway_response?: string;
  authorization?: PaystackAuthorization;
  customer?: { email?: string };
};

export class PaystackError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function paystack<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await send(`https://api.paystack.co${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new PaystackError(0, "Couldn't reach Paystack.");
  }
  const json = (await res.json().catch(() => null)) as { status?: boolean; message?: string; data?: T } | null;
  if (!json) throw new PaystackError(res.status, 'Paystack sent an unreadable response.');
  if (!res.ok || json.status === false) throw new PaystackError(res.status, json.message || `Paystack answered ${res.status}.`);
  return json.data as T;
}

const unavailable = () => new AppError(502, 'PAYSTACK_UNAVAILABLE', "Paystack didn't answer. Nothing was charged; try again in a minute.");

/** Paystack signs each webhook with HMAC-SHA512 of the raw body, keyed with the secret key. */
export function validWebhookSignature(rawBody: string, signature: string | undefined): boolean {
  if (!env.PAYSTACK_SECRET_KEY || !signature) return false;
  const expected = Buffer.from(createHmac('sha512', env.PAYSTACK_SECRET_KEY).update(rawBody).digest('hex'));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/* ---------------- records ---------------- */

export async function log(tx: DbOrTx, orgId: string, action: string, meta: Record<string, unknown>, actorUserId: string | null = null, ip: string | null = null) {
  await tx.insert(auditLog).values({ orgId, actorUserId, action, targetType: 'organization', targetId: orgId, meta, ip });
}

export async function loadSubscription(orgId: string, tx: DbOrTx = db) {
  const [row] = await tx.select().from(billingSubscriptions).where(eq(billingSubscriptions.orgId, orgId)).limit(1);
  return row ?? null;
}

export async function loadGrant(orgId: string, tx: DbOrTx = db) {
  const [row] = await tx.select().from(planGrants).where(eq(planGrants.orgId, orgId)).limit(1);
  return row ?? null;
}

/** What was paid for the current month, before VAT and less refunds: an upgrade never credits money that wasn't kept. Null when no payment matches. */
async function paidForMonth(sub: Sub): Promise<number | null> {
  const [p] = await db
    .select({ amount: billingPayments.amountKobo, vat: billingPayments.vatKobo, back: refundedKobo })
    .from(billingPayments)
    .leftJoin(users, eq(users.id, billingPayments.createdBy))
    .where(and(eq(billingPayments.orgId, sub.orgId), eq(billingPayments.status, 'success'), eq(billingPayments.periodStart, sub.currentPeriodStart)))
    .orderBy(desc(billingPayments.paidAt))
    .limit(1);
  if (!p || !p.amount) return null;
  return Math.max(0, Math.round((p.amount - p.vat) * (1 - p.back / p.amount)));
}

/** Sent back or on its way back, for one payment. For queries that join, so the column keeps its table name. */
export const refundedKobo = sql<number>`coalesce((select sum(r.amount_kobo) from billing_refunds r where r.payment_id = ${billingPayments.id} and r.status <> 'failed'), 0)`.mapWith(Number);

/** What Settings shows: the subscription without the card authorization, prices and recent payments. */
export async function presentBilling(orgId: string, plan: string) {
  const [sub, grant, invoices, payments] = await Promise.all([
    loadSubscription(orgId),
    loadGrant(orgId),
    customerInvoices(orgId),
    db
      .select({
        reference: billingPayments.reference,
        kind: billingPayments.kind,
        plan: billingPayments.plan,
        amountKobo: billingPayments.amountKobo,
        vatKobo: billingPayments.vatKobo,
        discountKobo: billingPayments.discountKobo,
        refundedKobo,
        status: billingPayments.status,
        channel: billingPayments.channel,
        failureReason: billingPayments.failureReason,
        periodStart: billingPayments.periodStart,
        periodEnd: billingPayments.periodEnd,
        createdAt: billingPayments.createdAt,
        paidAt: billingPayments.paidAt,
        by: sql<string | null>`case when ${billingPayments.kind} = 'invoice' then null else ${users.name} end`,
      })
      .from(billingPayments)
      .leftJoin(users, eq(users.id, billingPayments.createdBy))
      .where(and(eq(billingPayments.orgId, orgId), or(ne(billingPayments.status, 'pending'), gt(billingPayments.createdAt, new Date(Date.now() - DAY)))))
      .orderBy(desc(billingPayments.createdAt))
      .limit(24),
  ]);
  const unpaid = plan !== 'free' && (!sub || sub.status === 'ended');
  const trial = unpaid && grant?.kind === 'trial';
  const code = await carriedDiscount(sub);
  const paid = sub?.status === 'active' ? await paidForMonth(sub) : null;
  return {
    ready: billingReady(),
    plan,
    /** A paid plan with no subscription was set by Fortis (a design partner, Enterprise). On a trial, the owner can pay to keep it. */
    managed: unpaid && !trial,
    trial: trial ? { plan: grant!.plan, endsAt: grant!.endsAt } : null,
    vatPercent: env.BILLING_VAT_PERCENT,
    graceDays: env.BILLING_GRACE_DAYS,
    prices: { core: priceFor('core', code), plus: priceFor('plus', code) },
    /** A code that lowers the coming payments. */
    discount: code ? { code: code.code, percentOff: code.percentOff, amountOffKobo: code.amountOffKobo, plan: code.plan, monthsLeft: sub!.discountMonthsLeft } : null,
    invoices,
    subscription: sub
      ? {
          plan: sub.plan,
          status: sub.status,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
          nextPlan: sub.nextPlan,
          card: sub.authorization ? { brand: sub.cardBrand, last4: sub.cardLast4, exp: sub.cardExp } : null,
          billingEmail: sub.billingEmail,
          graceEndsAt: sub.graceEndsAt,
          upgradeQuotes:
            sub.status === 'active' && isPlanId(sub.plan) && sub.plan !== 'enterprise' && sub.plan !== 'free'
              ? Object.fromEntries(SELF_SERVE.filter((p) => RANK[p] > RANK[sub.plan as PlanId]).map((p) => [p, upgradePrice(sub.plan as PaidPlan, p, sub.currentPeriodStart, sub.paidThrough ?? sub.currentPeriodEnd, { paid, code })]))
              : {},
        }
      : null,
    payments,
  };
}

/* ---------------- changing plan ---------------- */

export type ChangeResult =
  | { action: 'pay'; authorizationUrl: string; reference: string; amountKobo: number; kind: string }
  | { action: 'scheduled'; plan: string; effectiveAt: Date }
  | { action: 'resumed'; plan: string };

type Actor = { userId: string; email: string; ip: string | null };

type Quote = { kind: 'checkout' | 'upgrade' | 'renewal'; price: Price; email: string | null; code: Discount | null };

/** What an owner would pay now for a plan, with a code they typed or one they already have. */
async function quote(orgId: string, live: Sub | null, plan: PaidPlan, typed?: string): Promise<Quote> {
  const code = typed ? await findCode(orgId, typed, plan) : await carriedDiscount(live);
  if (!live) return { kind: 'checkout', price: priceFor(plan, code), email: null, code };
  if (plan === live.plan && live.status === 'past_due') return { kind: 'renewal', price: priceFor(plan, code), email: live.billingEmail, code };
  // Upgrade: credit for the unused part of a paid month; an unpaid month earns no credit.
  if (live.status === 'active' && (live.plan === 'core' || live.plan === 'plus') && RANK[plan] > RANK[live.plan]) {
    return { kind: 'upgrade', price: upgradePrice(live.plan, plan, live.currentPeriodStart, live.paidThrough ?? live.currentPeriodEnd, { paid: await paidForMonth(live), code }), email: live.billingEmail, code };
  }
  return { kind: 'checkout', price: priceFor(plan, code), email: live.billingEmail, code };
}

const liveOnly = (sub: Sub | null) => (sub && (sub.status === 'active' || sub.status === 'past_due') ? sub : null);

/** Checks a code and says what it makes the price. */
export async function quoteWithCode(orgId: string, plan: PaidPlan, typed: string) {
  const { price, code } = await quote(orgId, liveOnly(await loadSubscription(orgId)), plan, typed);
  return { code: code!.code, percentOff: code!.percentOff, amountOffKobo: code!.amountOffKobo, months: code!.months, price };
}

async function startPayment(orgId: string, actor: Actor, plan: PaidPlan, { kind, price, email: billingEmail, code }: Quote): Promise<ChangeResult> {
  const email = billingEmail ?? actor.email;
  const reference = `fts-${randomBytes(10).toString('hex')}`;
  await db.insert(billingPayments).values({ orgId, reference, kind, plan, amountKobo: price.total, vatKobo: price.vat, ...(price.discount ? { discountId: code!.id, discountKobo: price.discount } : {}), createdBy: actor.userId });
  const settings = `${env.WEB_URL.replace(/\/+$/, '')}/settings`;
  let started: { authorization_url: string };
  try {
    started = await paystack<{ authorization_url: string }>('/transaction/initialize', {
      email,
      amount: String(price.total),
      currency: 'NGN',
      reference,
      callback_url: `${settings}?billing=return`,
      channels: ['card', 'bank_transfer', 'ussd', 'bank'],
      metadata: { org_id: orgId, plan, kind, cancel_action: settings },
    });
  } catch (e) {
    await db.update(billingPayments).set({ status: 'failed', failureReason: e instanceof Error ? e.message : 'Paystack error' }).where(eq(billingPayments.reference, reference));
    throw unavailable();
  }
  await log(db, orgId, 'billing.checkout_started', { reference, plan, kind, amountKobo: price.total }, actor.userId, actor.ip);
  return { action: 'pay', authorizationUrl: started.authorization_url, reference, amountKobo: price.total, kind };
}

/**
 * An owner chooses a plan. Paying starts a Paystack checkout; moving to a cheaper plan, or to Free,
 * happens at the end of the month already paid for; choosing the current plan again undoes that.
 */
export async function changePlan(org: { id: string; plan: string }, actor: Actor, target: string, typed?: string): Promise<ChangeResult> {
  if (!billingReady()) throw new AppError(503, 'BILLING_OFF', "Paying online isn't set up yet. Email hello@fortiswatchdog.com to change plan.");
  if (target === 'enterprise') throw badRequest('Enterprise is set up with our team. Email hello@fortiswatchdog.com and we will be in touch the same day.', 'ENTERPRISE_SALES');
  if (!isPlanId(target)) throw badRequest('Unknown plan.');
  const sub = await loadSubscription(org.id);
  const live = liveOnly(sub);
  const trial = !live && org.plan !== 'free' && (await loadGrant(org.id))?.kind === 'trial';
  if (!live && org.plan !== 'free' && !trial) throw conflict('Your plan was set up with Fortis directly. Email hello@fortiswatchdog.com to change it.', 'PLAN_MANAGED');

  if (target === 'free') {
    if (!live) throw conflict(trial ? 'Your trial moves to Fortis Free by itself when it ends.' : 'This workspace is already on Fortis Free.', 'SAME_PLAN');
    if (live.cancelAtPeriodEnd) return { action: 'scheduled', plan: 'free', effectiveAt: live.currentPeriodEnd };
    await db.transaction(async (tx) => {
      await tx.update(billingSubscriptions).set({ cancelAtPeriodEnd: true, nextPlan: null, updatedAt: new Date() }).where(eq(billingSubscriptions.orgId, org.id));
      await log(tx, org.id, 'billing.canceled', { plan: live.plan, endsAt: live.currentPeriodEnd.toISOString() }, actor.userId, actor.ip);
    });
    return { action: 'scheduled', plan: 'free', effectiveAt: live.currentPeriodEnd };
  }

  const plan = target as PaidPlan;
  if (!live) return startPayment(org.id, actor, plan, await quote(org.id, null, plan, typed));

  if (plan === live.plan) {
    if (live.cancelAtPeriodEnd || live.nextPlan) {
      await db.transaction(async (tx) => {
        await tx.update(billingSubscriptions).set({ cancelAtPeriodEnd: false, nextPlan: null, updatedAt: new Date() }).where(eq(billingSubscriptions.orgId, org.id));
        await log(tx, org.id, 'billing.resumed', { plan }, actor.userId, actor.ip);
      });
      return { action: 'resumed', plan };
    }
    if (live.status === 'past_due') return startPayment(org.id, actor, plan, await quote(org.id, live, plan, typed));
    throw conflict(`This workspace is already on ${PLANS[plan].name}.`, 'SAME_PLAN');
  }

  if (RANK[plan] < RANK[live.plan as PlanId]) {
    await db.transaction(async (tx) => {
      await tx.update(billingSubscriptions).set({ nextPlan: plan, cancelAtPeriodEnd: false, updatedAt: new Date() }).where(eq(billingSubscriptions.orgId, org.id));
      await log(tx, org.id, 'billing.downgrade_scheduled', { from: live.plan, to: plan, at: live.currentPeriodEnd.toISOString() }, actor.userId, actor.ip);
    });
    return { action: 'scheduled', plan, effectiveAt: live.currentPeriodEnd };
  }

  return startPayment(org.id, actor, plan, await quote(org.id, live, plan, typed));
}

/* ---------------- settling a payment ---------------- */

export type SettleResult = 'applied' | 'already' | 'pending' | 'failed' | 'unknown';

/**
 * Applies a payment Paystack reports (webhook, verify, or a renewal charge). Only references Fortis
 * created count, the amount and currency must match, and each payment is applied once.
 */
export async function settle(tx0: PaystackTransaction, source: 'webhook' | 'verify' | 'renewal'): Promise<SettleResult> {
  const [payment] = await db.select().from(billingPayments).where(eq(billingPayments.reference, tx0.reference)).limit(1);
  if (!payment) return 'unknown';
  if (payment.status === 'success') return 'already';

  if (tx0.status !== 'success') {
    if (['failed', 'abandoned', 'reversed'].includes(tx0.status)) {
      const status = tx0.status === 'abandoned' ? 'abandoned' : 'failed';
      await db.update(billingPayments).set({ status, failureReason: tx0.gateway_response ?? tx0.status }).where(and(eq(billingPayments.id, payment.id), eq(billingPayments.status, 'pending')));
      return 'failed';
    }
    return 'pending';
  }

  if (tx0.currency !== 'NGN' || Number(tx0.amount) !== payment.amountKobo) {
    await db.transaction(async (tx) => {
      await tx.update(billingPayments).set({ status: 'failed', failureReason: 'Amount or currency did not match' }).where(eq(billingPayments.id, payment.id));
      await log(tx, payment.orgId, 'billing.payment_mismatch', { reference: payment.reference, expected: payment.amountKobo, got: Number(tx0.amount), currency: tx0.currency, source });
    });
    return 'failed';
  }

  const applied = await db.transaction(async (tx) => {
    const now = new Date();
    const [claimed] = await tx
      .update(billingPayments)
      .set({ status: 'success', paidAt: now, channel: tx0.channel ?? null, failureReason: null })
      .where(and(eq(billingPayments.id, payment.id), inArray(billingPayments.status, ['pending', 'failed', 'abandoned'])))
      .returning({ id: billingPayments.id });
    if (!claimed) return null;

    const [org] = await tx.select({ plan: organizations.plan }).from(organizations).where(eq(organizations.id, payment.orgId)).for('update').limit(1);
    if (!org) return null;
    const sub = await loadSubscription(payment.orgId, tx);
    const start = payment.kind === 'renewal' && sub ? sub.currentPeriodEnd : now;
    const end = addMonth(start);
    const a = tx0.authorization;
    const card =
      a?.reusable && a.authorization_code && (a.channel ?? tx0.channel) === 'card'
        ? { authorization: seal(a.authorization_code), cardBrand: a.brand ?? null, cardLast4: a.last4 ?? null, cardExp: a.exp_month && a.exp_year ? `${a.exp_month}/${a.exp_year.slice(-2)}` : null }
        : {};
    // A code already in use has one month fewer left. A new one starts counting after this payment.
    const [code] = payment.discountId ? await tx.select({ months: discountCodes.months }).from(discountCodes).where(eq(discountCodes.id, payment.discountId)).limit(1) : [];
    const before = code && sub && sub.status !== 'ended' && sub.discountId === payment.discountId ? sub.discountMonthsLeft : (code?.months ?? null);
    const discount = code ? { discountId: payment.discountId, discountMonthsLeft: before === null ? null : Math.max(0, before - 1) } : payment.kind === 'checkout' ? { discountId: null, discountMonthsLeft: null } : {};
    const values = {
      plan: payment.plan,
      status: 'active',
      currentPeriodStart: start,
      currentPeriodEnd: end,
      paidThrough: null,
      cancelAtPeriodEnd: false,
      nextPlan: null,
      graceEndsAt: null,
      failedAttempts: 0,
      lastAttemptAt: null,
      reminderSentAt: null,
      updatedAt: now,
      ...discount,
      ...card,
    };
    const billingEmail = sub?.billingEmail ?? tx0.customer?.email ?? '';
    await tx.insert(billingSubscriptions).values({ orgId: payment.orgId, billingEmail, ...values }).onConflictDoUpdate({ target: billingSubscriptions.orgId, set: values });
    await tx.update(billingPayments).set({ periodStart: start, periodEnd: end }).where(eq(billingPayments.id, payment.id));
    await tx.update(organizations).set({ plan: payment.plan }).where(eq(organizations.id, payment.orgId));
    await tx.delete(planGrants).where(eq(planGrants.orgId, payment.orgId));
    await log(tx, payment.orgId, 'billing.payment_succeeded', { reference: payment.reference, plan: payment.plan, kind: payment.kind, amountKobo: payment.amountKobo, channel: tx0.channel ?? null, source }, source === 'renewal' ? null : payment.createdBy);
    if (org.plan !== payment.plan) await log(tx, payment.orgId, 'plan.changed', { from: org.plan, to: payment.plan, by: 'billing', reference: payment.reference });
    return { start, end };
  });
  if (!applied) return 'already';
  track(sendReceipt(payment.reference));
  return 'applied';
}

/** Asks Paystack about a payment (the owner came back from checkout) and applies it if it went through. */
export async function verifyPayment(reference: string): Promise<SettleResult> {
  let t: PaystackTransaction;
  try {
    t = await paystack<PaystackTransaction>(`/transaction/verify/${encodeURIComponent(reference)}`);
  } catch (e) {
    if (e instanceof PaystackError && e.status === 400) return 'pending';
    throw unavailable();
  }
  return settle(t, 'verify');
}

/* ---------------- renewals ---------------- */

type RunReport = { renewed: string[]; failed: string[]; reminded: string[]; ended: string[]; pending: string[] };

/** Called daily by a cron: reminders, renewals, retries and stepping down after the grace period. */
export async function runDueBilling(now = new Date()): Promise<RunReport> {
  const report: RunReport = { renewed: [], failed: [], reminded: [], ended: [], pending: [] };
  if (!billingReady()) return report;
  // A suspended workspace isn't charged, reminded or stepped down. Reopening it picks up from there.
  const notSuspended = sql`not exists (select 1 from ${organizations} where ${organizations.id} = ${billingSubscriptions.orgId} and ${organizations.suspendedAt} is not null)`;
  const due = await db
    .select()
    .from(billingSubscriptions)
    .where(and(notSuspended, inArray(billingSubscriptions.status, ['active', 'past_due']), lte(billingSubscriptions.currentPeriodEnd, new Date(now.getTime() + REMIND_BEFORE_MS))))
    .limit(200);

  for (const sub of due) {
    try {
      await runOne(sub, now, report);
    } catch (e) {
      report.failed.push(sub.orgId);
      console.error('billing run failed for', sub.orgId, e instanceof Error ? e.message : e);
    }
  }
  return report;
}

type Sub = typeof billingSubscriptions.$inferSelect;

async function runOne(sub: Sub, now: Date, report: RunReport) {
  const orgId = sub.orgId;

  // Not due yet: remind workspaces that pay by transfer.
  if (sub.currentPeriodEnd > now) {
    if (!sub.authorization && !sub.cancelAtPeriodEnd && !sub.reminderSentAt && sub.status === 'active') {
      const [claimed] = await db.update(billingSubscriptions).set({ reminderSentAt: now }).where(and(eq(billingSubscriptions.orgId, orgId), sql`${billingSubscriptions.reminderSentAt} is null`)).returning({ orgId: billingSubscriptions.orgId });
      if (claimed) {
        notifyOwnersWith(orgId, 'renewal_reminder', { plan: planName(sub.nextPlan ?? sub.plan), date: day(sub.currentPeriodEnd) });
        report.reminded.push(orgId);
      }
    }
    return;
  }

  if (sub.cancelAtPeriodEnd) return stepDown(sub, 'canceled', report);
  if (sub.status === 'past_due' && sub.graceEndsAt && sub.graceEndsAt <= now) return stepDown(sub, 'unpaid', report);

  // A cheaper plan chosen for the next month starts now.
  let plan = sub.plan as PaidPlan;
  if (sub.nextPlan && (sub.nextPlan === 'core' || sub.nextPlan === 'plus')) {
    const from = sub.plan;
    plan = sub.nextPlan;
    await db.transaction(async (tx) => {
      await tx.update(billingSubscriptions).set({ plan, nextPlan: null, updatedAt: now }).where(eq(billingSubscriptions.orgId, orgId));
      await tx.update(organizations).set({ plan }).where(eq(organizations.id, orgId));
      await log(tx, orgId, 'plan.changed', { from, to: plan, by: 'billing', reason: 'scheduled' });
    });
  }

  // Due: the plan stays on through the grace period while we try to collect.
  let enteredGrace = false;
  if (sub.status === 'active') {
    const graceEndsAt = new Date(sub.currentPeriodEnd.getTime() + env.BILLING_GRACE_DAYS * DAY);
    const [moved] = await db
      .update(billingSubscriptions)
      .set({ status: 'past_due', graceEndsAt, updatedAt: now })
      .where(and(eq(billingSubscriptions.orgId, orgId), eq(billingSubscriptions.status, 'active')))
      .returning({ orgId: billingSubscriptions.orgId });
    enteredGrace = Boolean(moved);
    sub = { ...sub, status: 'past_due', graceEndsAt };
  }

  if (!sub.authorization) {
    if (enteredGrace) {
      await log(db, orgId, 'billing.past_due', { plan, graceEndsAt: sub.graceEndsAt?.toISOString(), reason: 'no saved card' });
      notifyOwnersWith(orgId, 'payment_failed', { plan: planName(plan), date: day(sub.graceEndsAt!), reason: pastDueReason(plan, null) });
    }
    report.pending.push(orgId);
    return;
  }

  // One try a day. A charge still processing is checked first, so a card is never charged twice.
  if (sub.lastAttemptAt && now.getTime() - sub.lastAttemptAt.getTime() < 20 * 60 * 60 * 1000) return;
  const period = `fts-renew-${orgId.replace(/-/g, '').slice(0, 12)}-${Math.floor(sub.currentPeriodEnd.getTime() / 1000)}`;
  const [open_] = await db
    .select({ reference: billingPayments.reference })
    .from(billingPayments)
    .where(and(eq(billingPayments.orgId, orgId), eq(billingPayments.status, 'pending'), like(billingPayments.reference, `${period}-%`)))
    .limit(1);
  if (open_) {
    const r = await verifyPayment(open_.reference).catch(() => 'pending' as const);
    if (r === 'applied' || r === 'already') return void report.renewed.push(orgId);
    if (r === 'pending') return void report.pending.push(orgId);
  }

  const code = await carriedDiscount(sub);
  const price = priceFor(plan, code);
  const reference = `${period}-${Math.floor(now.getTime() / DAY)}`;
  const [created] = await db.insert(billingPayments).values({ orgId, reference, kind: 'renewal', plan, amountKobo: price.total, vatKobo: price.vat, ...(price.discount ? { discountId: code!.id, discountKobo: price.discount } : {}) }).onConflictDoNothing().returning({ id: billingPayments.id });
  if (!created) return;
  await db.update(billingSubscriptions).set({ lastAttemptAt: now }).where(eq(billingSubscriptions.orgId, orgId));

  let result: PaystackTransaction | null = null;
  let reason = 'The card was declined.';
  try {
    result = await paystack<PaystackTransaction>('/transaction/charge_authorization', {
      authorization_code: open(sub.authorization),
      email: sub.billingEmail,
      amount: String(price.total),
      currency: 'NGN',
      reference,
      metadata: { org_id: orgId, plan, kind: 'renewal' },
    });
  } catch (e) {
    reason = e instanceof PaystackError && e.status ? e.message : "Couldn't reach Paystack.";
    if (!(e instanceof PaystackError) || !e.status) {
      // Paystack may not have seen it: leave the payment pending and check it tomorrow.
      report.pending.push(orgId);
      return;
    }
  }

  if (result?.status === 'success') {
    const r = await settle(result, 'renewal');
    if (r === 'applied' || r === 'already') return void report.renewed.push(orgId);
  } else if (result && !['failed', 'reversed', 'abandoned'].includes(result.status)) {
    report.pending.push(orgId);
    return;
  }

  reason = result?.gateway_response || reason;
  await db.transaction(async (tx) => {
    await tx.update(billingPayments).set({ status: 'failed', failureReason: reason }).where(and(eq(billingPayments.reference, reference), eq(billingPayments.status, 'pending')));
    await tx.update(billingSubscriptions).set({ failedAttempts: sql`${billingSubscriptions.failedAttempts} + 1`, updatedAt: now }).where(eq(billingSubscriptions.orgId, orgId));
    await log(tx, orgId, 'billing.renewal_failed', { reference, plan, amountKobo: price.total, reason, attempt: sub.failedAttempts + 1 });
  });
  if (sub.failedAttempts === 0) notifyOwnersWith(orgId, 'payment_failed', { plan: planName(plan), date: day(sub.graceEndsAt!), reason: pastDueReason(plan, reason) });
  report.failed.push(orgId);
}

async function stepDown(sub: Sub, reason: 'canceled' | 'unpaid', report: RunReport) {
  const done = await db.transaction(async (tx) => {
    const [moved] = await tx
      .update(billingSubscriptions)
      .set({ status: 'ended', cancelAtPeriodEnd: false, nextPlan: null, updatedAt: new Date() })
      .where(and(eq(billingSubscriptions.orgId, sub.orgId), inArray(billingSubscriptions.status, ['active', 'past_due'])))
      .returning({ orgId: billingSubscriptions.orgId });
    if (!moved) return false;
    const [org] = await tx.select({ plan: organizations.plan }).from(organizations).where(eq(organizations.id, sub.orgId)).limit(1);
    await tx.update(organizations).set({ plan: 'free' }).where(eq(organizations.id, sub.orgId));
    await log(tx, sub.orgId, 'billing.ended', { plan: sub.plan, reason });
    if (org && org.plan !== 'free') await log(tx, sub.orgId, 'plan.changed', { from: org.plan, to: 'free', by: 'billing', reason });
    return true;
  });
  if (!done) return;
  notifyOwnersWith(sub.orgId, 'plan_ended', {
    plan: planName(sub.plan),
    reason: reason === 'canceled' ? `Your ${planName(sub.plan)} plan ended as you asked.` : `We couldn't collect payment for ${planName(sub.plan)}, so the workspace has moved to Fortis Free.`,
  });
  report.ended.push(sub.orgId);
}

/* ---------------- email ---------------- */

/** Emails still being sent, so tests can wait for them. */
export const billingIdle = mailIdle;

export const settingsUrl = () => `${env.WEB_URL.replace(/\/+$/, '')}/settings#billing`;
export const planName = (p: string) => (isPlanId(p) ? PLANS[p].name : p);

const pastDueReason = (plan: string, reason: string | null) =>
  reason ? `We tried to charge your saved card and Paystack said: ${reason}` : `Your ${planName(plan)} month has ended and there's no card saved to renew it.`;

/** Sends an email to a workspace's owners, in the background. */
export async function notifyOwners(orgId: string, email: Email) {
  track(ownerEmails(orgId).then((to) => sendEmail(to, email)));
}

/** The receipt for a payment, to the workspace's owners and the billing email. Sent once. */
export async function sendReceipt(reference: string) {
  const [p] = await db.select().from(billingPayments).where(eq(billingPayments.reference, reference)).limit(1);
  if (!p || p.status !== 'success' || p.receiptSentAt) return;
  const sub = await loadSubscription(p.orgId);
  const to = [...new Set([...(await ownerEmails(p.orgId)), ...(sub?.billingEmail ? [sub.billingEmail] : [])])];
  const sent = await sendEmail(
    to,
    await templateEmail('receipt', p.orgId, {
      plan: planName(p.plan),
      total: naira(p.amountKobo),
      plan_dates: `${planName(p.plan)}${p.periodStart && p.periodEnd ? `, ${day(p.periodStart)} to ${day(p.periodEnd)}` : ''}`,
      amount: `${naira(p.amountKobo - p.vatKobo)}${p.discountKobo ? `, after ${naira(p.discountKobo)} discount` : ''}${p.vatKobo ? ` + VAT ${naira(p.vatKobo)} = ${naira(p.amountKobo)}` : ''}${p.channel ? ` (paid by ${p.channel.replace('_', ' ')})` : ''}`,
      reference: p.reference,
    }),
  );
  if (sent) await db.update(billingPayments).set({ receiptSentAt: new Date() }).where(eq(billingPayments.id, p.id));
}
