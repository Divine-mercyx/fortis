import { and, count, desc, eq, lt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { PLANS } from '@fortis/shared';

import { env } from '../config/env';
import { db } from '../db/client';
import { billingRefunds, billingSubscriptions, companyDetails, discountCodes, invoices, organizations, planGrants, users } from '../db/schema';
import { loadGrant, loadSubscription, log, settingsUrl, day, planName, notifyOwners } from '../lib/billing';
import { cleanCode } from '../lib/discounts';
import { AppError, badRequest, conflict, notFound } from '../lib/errors';
import { company, emailInvoice, invoiceReceipt, issueInvoice, numberOf, payInvoice, presentInvoice, readInvoiceToken, staffInvoice } from '../lib/invoices';
import { refreshRefund, startRefund } from '../lib/refunds';
import { recordStaff, requireStaff } from '../lib/staff';
import { parse } from '../lib/validate';
import { customerDetail } from './admin.routes';

/* Money in the admin area: refunds, discount codes and invoices. Owners and Finance only. */

const PAGE = 25;
const DAY = 86_400_000;
const PAID_PLANS = ['core', 'plus', 'enterprise'] as const;
const orgParams = z.object({ orgId: z.string().uuid() });
const idParams = z.object({ id: z.string().uuid() });
const paymentParams = orgParams.extend({ reference: z.string().regex(/^[\w.=-]{6,100}$/) });
const reason = z.string().trim().min(5, 'Say why, in a few words').max(500);
const kobo = z.number().int().positive().max(1_000_000_000_00);
const refundBody = z.object({
  /** Left out: everything not refunded yet. */
  amountKobo: kobo.optional(),
  /** 'keep' the plan, 'stop' it renewing, or 'end' it now. */
  plan: z.enum(['keep', 'stop', 'end']).default('keep'),
  notify: z.boolean().default(true),
  reason,
});
const codeBody = z
  .object({
    code: z.string().transform(cleanCode).pipe(z.string().regex(/^[A-Z0-9]{4,20}$/, 'Use 4 to 20 letters and numbers, with no spaces')),
    percentOff: z.number().int().min(1).max(90, 'The most a code can take off is 90%. To give it free, start a trial').nullish(),
    amountOffKobo: kobo.nullish(),
    plan: z.enum(['core', 'plus']).nullish(),
    months: z.number().int().min(1).max(36).nullish(),
    maxUses: z.number().int().min(1).max(100_000).nullish(),
    expiresAt: z.coerce.date().refine((d) => d.getTime() > Date.now(), 'Choose a date in the future').nullish(),
  })
  .refine((b) => Boolean(b.percentOff) !== Boolean(b.amountOffKobo), { message: 'Choose a percentage or an amount', path: ['percentOff'] });
const line = (max: number) => z.string().trim().max(max);
const companyBody = z.object({
  legalName: line(160).min(2),
  address: line(400).min(5),
  taxId: line(60).default(''),
  bankName: line(100).min(2),
  accountName: line(160).min(2),
  accountNumber: z.string().trim().regex(/^\d{10}$/, 'A Nigerian account number has 10 digits'),
});
const invoiceBody = z.object({
  plan: z.enum(PAID_PLANS),
  months: z.number().int().min(1).max(36),
  /** For the whole invoice, before VAT. */
  baseKobo: kobo.min(100_00),
  buyer: z.object({ name: line(160).min(2), address: line(400).default(''), taxId: line(60).default(''), email: z.string().trim().toLowerCase().email().max(254) }),
  note: line(500).default(''),
  dueAt: z.coerce.date().refine((d) => d.getTime() > Date.now() - DAY, "Choose a date that hasn't passed").refine((d) => d.getTime() < Date.now() + 366 * DAY, 'Choose a date within a year'),
});
const paidBody = z.object({ paidAt: z.coerce.date().refine((d) => d.getTime() <= Date.now() + DAY, "The money can't arrive in the future").refine((d) => d.getTime() > Date.now() - 366 * DAY, 'Choose a date within the last year'), notify: z.boolean().default(true), reason });
const reasonBody = z.object({ reason });
const invoiceQuery = z.object({ state: z.enum(['open', 'overdue', 'paid', 'void']).optional(), page: z.coerce.number().int().min(1).max(10_000).default(1) });

export async function moneyRoutes(app: FastifyInstance) {
  app.addHook('onSend', async (_req, reply) => void reply.header('cache-control', 'no-store'));

  /* ---------- refunds ---------- */

  app.post('/v1/admin/customers/:orgId/payments/:reference/refund', async (req) => {
    const { orgId, reference } = parse(paymentParams, req.params);
    const input = parse(refundBody, req.body);
    const { user } = await requireStaff(req, 'money', { fresh: true });
    const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!org) throw notFound('Customer not found.');
    const { refund, payment } = await startRefund({ orgId, reference, amountKobo: input.amountKobo, notify: input.notify, by: user.id });
    const unclear = refund.status === 'sending';
    const moving = !unclear && refund.status !== 'failed';
    let planDone: string | null = null;
    await db.transaction(async (tx) => {
      // Unless the money is really on its way, the plan stays as it is.
      if (input.plan !== 'keep' && moving) {
        const [o] = await tx.select({ plan: organizations.plan }).from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
        const sub = await loadSubscription(orgId, tx);
        const live = sub && sub.status !== 'ended' ? sub : null;
        const grant = live ? null : await loadGrant(orgId, tx);
        if (input.plan === 'stop' && live && !live.cancelAtPeriodEnd) {
          await tx.update(billingSubscriptions).set({ cancelAtPeriodEnd: true, nextPlan: null, updatedAt: new Date() }).where(eq(billingSubscriptions.orgId, orgId));
          await log(tx, orgId, 'billing.canceled', { plan: live.plan, endsAt: live.currentPeriodEnd.toISOString(), by: 'fortis' });
          planDone = 'stop';
        }
        if (input.plan === 'end' && o && o.plan !== 'free' && (live || grant)) {
          if (live) await tx.update(billingSubscriptions).set({ status: 'ended', cancelAtPeriodEnd: false, nextPlan: null, graceEndsAt: null, updatedAt: new Date() }).where(eq(billingSubscriptions.orgId, orgId));
          await tx.delete(planGrants).where(eq(planGrants.orgId, orgId));
          await tx.update(organizations).set({ plan: 'free' }).where(eq(organizations.id, orgId));
          await log(tx, orgId, 'plan.changed', { from: o.plan, to: 'free', by: 'fortis', reason: 'refunded' });
          planDone = 'end';
        }
      }
      await log(tx, orgId, 'billing.refunded', { reference, amountKobo: refund.amountKobo, by: 'fortis' });
      await recordStaff(tx, req, { action: 'payment.refunded', org, reason: input.reason, meta: { reference, amountKobo: refund.amountKobo, method: refund.method, ...(planDone ? { plan: planDone } : {}), ...(unclear ? { unclear: true } : {}) } });
    });
    if (input.notify && planDone) {
      const ends = planDone === 'stop' ? (await loadSubscription(orgId))?.currentPeriodEnd : null;
      await notifyOwners(orgId, ends
        ? { subject: `Your ${planName(org.plan)} plan won't renew`, lines: [`${org.name} stays on ${planName(org.plan)} until ${day(ends)}, and nothing more is charged. After that it moves to Fortis Free. Your findings and history are kept.`] }
        : { subject: 'Your workspace is now on Fortis Free', lines: [`We've ended the ${planName(payment.plan)} plan for ${org.name}, and nothing more is charged. Your findings, scans and history are all kept.`, `Choose a plan any time in Settings: ${settingsUrl()}`] });
    }
    return { ...(await customerDetail(orgId)), unclear };
  });

  /** Asks Paystack where a refund stands. */
  app.post('/v1/admin/refunds/:id/check', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(idParams, req.params);
    await requireStaff(req, 'money');
    const [r] = await db.select().from(billingRefunds).where(eq(billingRefunds.id, id)).limit(1);
    if (!r) throw notFound('Refund not found.');
    try {
      await refreshRefund(r);
    } catch {
      throw new AppError(502, 'PAYSTACK_UNAVAILABLE', "Paystack didn't answer. Try again in a minute.");
    }
    return customerDetail(r.orgId);
  });

  /* ---------- discount codes ---------- */

  async function listCodes() {
    const rows = await db
      .select({
        c: discountCodes,
        by: users.name,
        uses: sql<number>`(select count(distinct p.org_id)::int from billing_payments p where p.discount_id = ${discountCodes.id} and p.status = 'success')`,
        given: sql<number>`coalesce((select sum(p.discount_kobo) from billing_payments p where p.discount_id = ${discountCodes.id} and p.status = 'success'), 0)`.mapWith(Number),
      })
      .from(discountCodes)
      .leftJoin(users, eq(users.id, discountCodes.createdBy))
      .orderBy(desc(discountCodes.createdAt))
      .limit(200);
    return { codes: rows.map(({ c, by, uses, given }) => ({ id: c.id, code: c.code, percentOff: c.percentOff, amountOffKobo: c.amountOffKobo, plan: c.plan, months: c.months, maxUses: c.maxUses, expiresAt: c.expiresAt, endedAt: c.endedAt, createdAt: c.createdAt, by, uses, givenKobo: given })) };
  }

  app.get('/v1/admin/discounts', async (req) => {
    await requireStaff(req, 'money');
    return listCodes();
  });

  app.post('/v1/admin/discounts', async (req) => {
    const input = parse(codeBody, req.body);
    const { user } = await requireStaff(req, 'money', { fresh: true });
    const cheapest = PLANS[input.plan ?? 'core'].monthlyPriceKobo ?? 0;
    if (input.amountOffKobo && input.amountOffKobo > cheapest * 0.9) throw badRequest(`That's more than 90% of ${planName(input.plan ?? 'core')}. Take off less, or start a free trial instead.`, 'TOO_MUCH');
    await db.transaction(async (tx) => {
      const [made] = await tx
        .insert(discountCodes)
        .values({ code: input.code, percentOff: input.percentOff ?? null, amountOffKobo: input.amountOffKobo ?? null, plan: input.plan ?? null, months: input.months ?? null, maxUses: input.maxUses ?? null, expiresAt: input.expiresAt ?? null, createdBy: user.id })
        .onConflictDoNothing()
        .returning({ id: discountCodes.id });
      if (!made) throw conflict('That code has been used before. Choose a different one.', 'CODE_TAKEN');
      await recordStaff(tx, req, { action: 'discount.added', meta: { code: input.code, percentOff: input.percentOff ?? null, amountOffKobo: input.amountOffKobo ?? null, months: input.months ?? null } });
    });
    return listCodes();
  });

  /** Nobody new can use it. Customers already on it keep it for the months they were promised. */
  app.post('/v1/admin/discounts/:id/stop', async (req) => {
    const { id } = parse(idParams, req.params);
    await requireStaff(req, 'money', { fresh: true });
    await db.transaction(async (tx) => {
      const [c] = await tx.update(discountCodes).set({ endedAt: new Date() }).where(and(eq(discountCodes.id, id), sql`${discountCodes.endedAt} is null`)).returning({ code: discountCodes.code });
      if (!c) throw notFound('Code not found, or already stopped.');
      await recordStaff(tx, req, { action: 'discount.stopped', meta: { code: c.code } });
    });
    return listCodes();
  });

  /* ---------- company details ---------- */

  const presentCompany = (c: Awaited<ReturnType<typeof company>>) => ({ company: c ? { legalName: c.legalName, address: c.address, taxId: c.taxId, bankName: c.bankName, accountName: c.accountName, accountNumber: c.accountNumber, updatedAt: c.updatedAt } : null, vatPercent: env.BILLING_VAT_PERCENT });

  app.get('/v1/admin/company', async (req) => {
    await requireStaff(req, 'money');
    return presentCompany(await company());
  });

  /** Where customers send money, so only owners can change it. Invoices already sent keep what they said. */
  app.put('/v1/admin/company', async (req) => {
    const input = parse(companyBody, req.body);
    const { user } = await requireStaff(req, 'company', { fresh: true });
    await db.transaction(async (tx) => {
      const [before] = await tx.select().from(companyDetails).for('update').limit(1);
      const values = { ...input, updatedBy: user.id, updatedAt: new Date() };
      await tx.insert(companyDetails).values({ id: 1, ...values }).onConflictDoUpdate({ target: companyDetails.id, set: values });
      const moved = !before || before.accountNumber !== input.accountNumber || before.bankName !== input.bankName;
      await recordStaff(tx, req, { action: 'company.changed', meta: moved ? { account: { from: before ? `${before.bankName} ending ${before.accountNumber.slice(-4)}` : 'none', to: `${input.bankName} ending ${input.accountNumber.slice(-4)}` } } : {} });
    });
    return presentCompany(await company());
  });

  /* ---------- invoices ---------- */

  const overdue = and(eq(invoices.status, 'open'), lt(invoices.dueAt, sql`now()`));

  app.get('/v1/admin/invoices', async (req) => {
    await requireStaff(req, 'money');
    const { state, page } = parse(invoiceQuery, req.query);
    const where = state === 'overdue' ? overdue : state ? eq(invoices.status, state) : undefined;
    const [list, [total], [sums], seller] = await Promise.all([
      db.select().from(invoices).where(where).orderBy(desc(invoices.seq)).limit(PAGE).offset((page - 1) * PAGE),
      db.select({ n: count() }).from(invoices).where(where),
      db
        .select({
          open: sql<number>`coalesce(sum(${invoices.baseKobo} + ${invoices.vatKobo}) filter (where ${invoices.status} = 'open'), 0)`.mapWith(Number),
          openCount: sql<number>`count(*) filter (where ${invoices.status} = 'open')::int`,
          late: sql<number>`coalesce(sum(${invoices.baseKobo} + ${invoices.vatKobo}) filter (where ${overdue}), 0)`.mapWith(Number),
          lateCount: sql<number>`count(*) filter (where ${overdue})::int`,
          paid: sql<number>`coalesce(sum(${invoices.baseKobo} + ${invoices.vatKobo}) filter (where ${invoices.status} = 'paid' and ${invoices.paidAt} > now() - interval '30 days'), 0)`.mapWith(Number),
        })
        .from(invoices),
      company(),
    ]);
    return { invoices: list.map(staffInvoice), total: total!.n, page, pageSize: PAGE, totals: sums!, hasCompany: Boolean(seller) };
  });

  app.post('/v1/admin/customers/:orgId/invoices', async (req) => {
    const { orgId } = parse(orgParams, req.params);
    const input = parse(invoiceBody, req.body);
    const { user } = await requireStaff(req, 'money', { fresh: true });
    const invoice = await db.transaction(async (tx) => {
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
      if (!org) throw notFound('Customer not found.');
      const made = await issueInvoice(tx, { ...input, orgId, by: user.id });
      await log(tx, orgId, 'billing.invoice_sent', { number: numberOf(made), by: 'fortis' });
      await recordStaff(tx, req, { action: 'invoice.sent', org, meta: { number: numberOf(made), amountKobo: made.baseKobo + made.vatKobo, plan: made.plan, months: made.months, to: made.buyer.email } });
      return made;
    });
    emailInvoice(invoice);
    return { ...(await customerDetail(orgId)), number: numberOf(invoice) };
  });

  async function openInvoice(id: string) {
    const [i] = await db.select().from(invoices).where(eq(invoices.id, id)).limit(1);
    if (!i) throw notFound('Invoice not found.');
    return i;
  }
  const answer = async (id: string) => {
    const i = await openInvoice(id);
    return { invoice: staffInvoice(i), customer: i.orgId ? await customerDetail(i.orgId) : null };
  };

  app.post('/v1/admin/invoices/:id/send', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(idParams, req.params);
    await requireStaff(req, 'money', { fresh: true });
    const i = await openInvoice(id);
    if (i.status !== 'open' || !i.orgId) throw conflict('Only an unpaid invoice can be sent again.', 'INVOICE_CLOSED');
    await recordStaff(db, req, { action: 'invoice.resent', org: { id: i.orgId, name: i.buyer.name }, meta: { number: numberOf(i), to: i.buyer.email } });
    emailInvoice(i);
    return answer(id);
  });

  app.post('/v1/admin/invoices/:id/paid', async (req) => {
    const { id } = parse(idParams, req.params);
    const input = parse(paidBody, req.body);
    const { user } = await requireStaff(req, 'money', { fresh: true });
    const invoice = await db.transaction(async (tx) => {
      const r = await payInvoice(tx, id, { paidAt: input.paidAt, by: user.id });
      await recordStaff(tx, req, { action: 'invoice.paid', org: r.org, reason: input.reason, meta: { number: numberOf(r.invoice), amountKobo: r.invoice.baseKobo + r.invoice.vatKobo, plan: r.invoice.plan, until: r.end.toISOString(), ...(r.stopped ? { stoppedPayments: true } : {}) } });
      return r.invoice;
    });
    if (input.notify) invoiceReceipt(invoice);
    return answer(id);
  });

  app.post('/v1/admin/invoices/:id/void', async (req) => {
    const { id } = parse(idParams, req.params);
    const input = parse(reasonBody, req.body);
    await requireStaff(req, 'money', { fresh: true });
    await db.transaction(async (tx) => {
      const [i] = await tx.update(invoices).set({ status: 'void' }).where(and(eq(invoices.id, id), eq(invoices.status, 'open'))).returning();
      if (!i) throw conflict('Only an unpaid invoice can be cancelled. To undo a paid one, refund it.', 'INVOICE_CLOSED');
      if (i.orgId) await log(tx, i.orgId, 'billing.invoice_cancelled', { number: numberOf(i), by: 'fortis' });
      await recordStaff(tx, req, { action: 'invoice.cancelled', org: i.orgId ? { id: i.orgId, name: i.buyer.name } : null, reason: input.reason, meta: { number: numberOf(i) } });
    });
    return answer(id);
  });

  /** The invoice page. Opened from a signed link, so a finance team needs no account. */
  app.post('/v1/invoices/view', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const { token } = parse(z.object({ token: z.string().max(200) }), req.body);
    const id = readInvoiceToken(token);
    const [i] = id ? await db.select().from(invoices).where(eq(invoices.id, id)).limit(1) : [];
    if (!i) throw notFound("This link isn't complete. Ask hello@fortiswatchdog.com to send the invoice again.");
    return presentInvoice(i);
  });
}
