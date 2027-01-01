import { createHmac } from 'node:crypto';

import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import { db, pool } from '../src/db/client';
import { billingPayments, billingRefunds, billingSubscriptions, organizations, planGrants, staff, staffActions, users } from '../src/db/schema';
import { runDueBilling, setBillingTransport } from '../src/lib/billing';
import { addMonths } from '../src/lib/invoices';
import { mailIdle } from '../src/lib/mail';
import { runDueRefunds } from '../src/lib/refunds';
import { seal } from '../src/lib/secret-box';
import { newTotpSecret, stepAt, totpAt } from '../src/lib/totp';
import { ORIGIN, resetDb, setPlan, setupApp, signup, type Client } from './helpers';

/* Refunds, discount codes and invoices, against a fake Paystack that remembers the refunds it was asked for. */

let app: FastifyInstance;
type Mail = { to: string[]; subject: string; text: string };
let mail: Mail[] = [];
let theirs: { id: number; status: string; amount: number; transaction_reference: string }[] = [];
let asked: { transaction: string; amount: number }[] = [];
let charged: { reference: string; amount: string }[] = [];
/** What happens when a refund is asked for: normal, refused, lost after arriving, or lost before. */
let refundMode: 'ok' | 'refuse' | 'lost-after' | 'lost-before' = 'ok';

const SECRET = 'sk_test_money_tests';
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
const CORE = 450_000_00;
const PLUS = 750_000_00;
const vat = (n: number) => Math.round(n * 0.075);
const why = 'Agreed with the customer';
const card = { authorization_code: 'AUTH_x', reusable: true, channel: 'card', brand: 'visa', last4: '4081', exp_month: '12', exp_year: '2030' };
const txn = (reference: string, amount: number) => ({ id: Math.floor(Math.random() * 1e9), reference, status: 'success', amount, currency: 'NGN', channel: 'card', authorization: card, customer: { email: 'ada@paywave.ng' } });

beforeAll(async () => {
  app = await setupApp();
  setBillingTransport(async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const reply = (status: number, json: unknown) => new Response(JSON.stringify(json), { status });
    if (u.includes('resend')) {
      mail.push(body);
      return reply(200, { id: 'x' });
    }
    if (u.endsWith('/refund') && init?.method === 'POST') {
      asked.push(body);
      if (refundMode === 'refuse') return reply(400, { status: false, message: 'Transaction has been fully reversed' });
      if (refundMode === 'lost-before') throw new Error('socket hang up');
      const r = { id: 1000 + theirs.length, status: 'pending', amount: body.amount, transaction_reference: body.transaction };
      theirs.push(r);
      if (refundMode === 'lost-after') throw new Error('socket hang up');
      return reply(200, { status: true, data: { ...r, transaction_reference: undefined } });
    }
    if (u.includes('/refund?')) return reply(200, { status: true, data: theirs });
    if (u.includes('/refund/')) return reply(200, { status: true, data: theirs.find((r) => String(r.id) === u.split('/refund/')[1]) });
    if (u.endsWith('/transaction/initialize')) return reply(200, { status: true, data: { authorization_url: `https://checkout.paystack.com/${body.reference}` } });
    if (u.endsWith('/transaction/charge_authorization')) {
      charged.push(body);
      return reply(200, { status: true, data: txn(body.reference, Number(body.amount)) });
    }
    return reply(404, { status: false, message: 'not mocked' });
  });
});
afterAll(async () => {
  setBillingTransport(null);
  env.RESEND_API_KEY = undefined;
  env.PAYSTACK_SECRET_KEY = undefined;
  env.staffOwners = [];
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  env.RESEND_API_KEY = 're_test_key';
  env.PAYSTACK_SECRET_KEY = SECRET;
  env.staffOwners = ['boss@fortis.test'];
  mail = [];
  theirs = [];
  asked = [];
  charged = [];
  refundMode = 'ok';
});

async function staffClient(role: 'owner' | 'support' | 'finance' = 'finance') {
  const c = await signup(app, role === 'owner' ? 'boss@fortis.test' : `${role}@fortis.test`, 'Fortis HQ');
  const secret = newTotpSecret();
  await db.update(users).set({ emailVerifiedAt: new Date(), twoFactorSecret: seal(secret), twoFactorEnabledAt: new Date() }).where(eq(users.id, c.userId));
  if (role !== 'owner') await db.insert(staff).values({ userId: c.userId, role });
  expect((await c.req({ method: 'POST', url: '/v1/admin/step-up', payload: { code: totpAt(secret, stepAt(Date.now())) } })).statusCode).toBe(200);
  await mailIdle();
  mail = [];
  return c;
}
async function payingCustomer(plan: 'core' | 'plus' = 'core', left = 15) {
  const c = await signup(app, 'ada@paywave.ng', 'PayWave');
  await setPlan(c.orgId, plan);
  const base = plan === 'core' ? CORE : PLUS;
  const start = inDays(left - 30);
  const end = inDays(left);
  await db.insert(billingSubscriptions).values({ orgId: c.orgId, plan, status: 'active', currentPeriodStart: start, currentPeriodEnd: end, authorization: seal('AUTH_card'), billingEmail: 'ada@paywave.ng' });
  await db.insert(billingPayments).values({ orgId: c.orgId, reference: 'fts-paid-1', kind: 'checkout', plan, amountKobo: base + vat(base), vatKobo: vat(base), status: 'success', paidAt: start, periodStart: start, periodEnd: end });
  await mailIdle();
  mail = [];
  return c;
}
const post = (c: Client, url: string, payload: object = {}) => c.req({ method: 'POST', url, payload });
const refund = (s: Client, c: Client, body: object = {}) => post(s, `/v1/admin/customers/${c.orgId}/payments/fts-paid-1/refund`, { reason: why, ...body });
const planOf = async (id: string) => (await db.select({ plan: organizations.plan }).from(organizations).where(eq(organizations.id, id)))[0]!.plan;
const subOf = async (id: string) => (await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.orgId, id)))[0]!;
const refunds = () => db.select().from(billingRefunds);
const hook = (body: object) => {
  const raw = JSON.stringify(body);
  return app.inject({ method: 'POST', url: '/v1/billing/paystack/webhook', headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', SECRET).update(raw).digest('hex') }, payload: raw });
};
async function pay(c: Client, plan: string, code?: string) {
  const r = await post(c, `/v1/orgs/${c.orgId}/billing/change`, { plan, ...(code ? { code } : {}) });
  expect(r.statusCode, r.body).toBe(200);
  const { reference, amountKobo } = r.json();
  expect((await hook({ event: 'charge.success', data: txn(reference, amountKobo) })).json().result).toBe('applied');
  return amountKobo as number;
}

describe('who can handle money', () => {
  it('is owners and Finance, never Support or customers, and bank details only owners', async () => {
    const c = await payingCustomer();
    const id = '00000000-0000-0000-0000-000000000000';
    const routes: [string, string, object?][] = [
      ['POST', `/v1/admin/customers/${c.orgId}/payments/fts-paid-1/refund`, { reason: why }],
      ['POST', `/v1/admin/refunds/${id}/check`],
      ['GET', '/v1/admin/discounts'],
      ['POST', '/v1/admin/discounts', { code: 'LAUNCH', percentOff: 10 }],
      ['POST', `/v1/admin/discounts/${id}/stop`],
      ['GET', '/v1/admin/company'],
      ['GET', '/v1/admin/invoices'],
      ['POST', `/v1/admin/customers/${c.orgId}/invoices`, { plan: 'core', months: 1, baseKobo: CORE, buyer: { name: 'PayWave', email: 'a@b.ng' }, dueAt: inDays(7) }],
      ['POST', `/v1/admin/invoices/${id}/send`],
      ['POST', `/v1/admin/invoices/${id}/paid`, { paidAt: new Date(), reason: why }],
      ['POST', `/v1/admin/invoices/${id}/void`, { reason: why }],
    ];
    const support = await staffClient('support');
    for (const [method, url, payload] of routes) {
      const opts = { method: method as 'GET', url, ...(payload ? { payload } : {}) };
      expect((await app.inject({ ...opts, headers: { origin: ORIGIN } })).statusCode, url).toBe(401);
      expect((await c.req(opts)).statusCode, url).toBe(404);
      expect((await support.req(opts)).json().error.code, url).toBe('STAFF_ROLE');
    }
    const finance = await staffClient('finance');
    const company = { legalName: 'Fortis Ltd', address: '1 Broad Street, Lagos', bankName: 'First Bank', accountName: 'Fortis Ltd', accountNumber: '0123456789' };
    expect((await finance.req({ method: 'PUT', url: '/v1/admin/company', payload: company })).json().error.code).toBe('STAFF_ROLE');
    expect(asked).toHaveLength(0);
  });
});

describe('refunds', () => {
  it('sends the money back once, tells the customer once, and follows it to the end', async () => {
    const c = await payingCustomer();
    const s = await staffClient();
    const r = await refund(s, c);
    expect(r.statusCode, r.body).toBe(200);
    const total = CORE + vat(CORE);
    expect(asked).toEqual([expect.objectContaining({ transaction: 'fts-paid-1', amount: total })]);
    expect(r.json()).toMatchObject({ unclear: false, customer: { totalPaidKobo: 0, timesPaid: 1 }, payments: [{ refundedKobo: total }], refunds: [{ status: 'pending', amountKobo: total }] });
    expect(await planOf(c.orgId)).toBe('core');
    expect((await refund(s, c)).json().error.code).toBe('REFUNDED');
    theirs[0]!.status = 'processed';
    expect((await hook({ event: 'refund.processed', data: { transaction_reference: 'fts-paid-1', status: 'processed' } })).statusCode).toBe(200);
    await hook({ event: 'refund.processed', data: { transaction_reference: 'fts-paid-1' } });
    await mailIdle();
    expect((await refunds())[0]).toMatchObject({ status: 'processed', vatKobo: vat(CORE) });
    expect(mail.filter((m) => m.subject.includes('refunded ₦483,750'))).toHaveLength(1);
    const own = (await c.req({ method: 'GET', url: `/v1/orgs/${c.orgId}/billing` })).json();
    expect(own.payments[0].refundedKobo).toBe(total);
    expect((await s.req({ method: 'GET', url: '/v1/admin/overview' })).json().received).toMatchObject({ refundedKobo: total });
  });

  it('refunds in parts, never more than was paid, even when two staff press at once', async () => {
    const c = await payingCustomer();
    const s = await staffClient();
    expect((await refund(s, c, { amountKobo: 300_000_00 })).statusCode).toBe(200);
    expect((await refund(s, c, { amountKobo: 200_000_00 })).json().error.message).toContain('₦183,750');
    const both = await Promise.all([refund(s, c, { amountKobo: 150_000_00 }), refund(s, c, { amountKobo: 150_000_00 })]);
    expect(both.map((r) => r.statusCode).sort()).not.toEqual([200, 200]);
    expect(asked.reduce((t, a) => t + a.amount, 0)).toBe(450_000_00);
  });

  it("doesn't count a refused refund, and can try again", async () => {
    const c = await payingCustomer();
    const s = await staffClient();
    refundMode = 'refuse';
    const r = await refund(s, c, { plan: 'end' });
    expect(r.json().error).toMatchObject({ code: 'REFUND_REFUSED', message: expect.stringContaining('fully reversed') });
    expect(await planOf(c.orgId)).toBe('core');
    refundMode = 'ok';
    expect((await refund(s, c)).statusCode).toBe(200);
  });

  it('never asks twice when the answer is lost: it checks first', async () => {
    const c = await payingCustomer();
    const s = await staffClient();
    refundMode = 'lost-after';
    const r = (await refund(s, c, { plan: 'end' })).json();
    expect(r.unclear).toBe(true);
    expect(await planOf(c.orgId)).toBe('core');
    await mailIdle();
    expect(mail).toHaveLength(0);
    refundMode = 'ok';
    expect((await refund(s, c)).json().error.code).toBe('REFUND_UNCLEAR');
    const checked = await post(s, `/v1/admin/refunds/${r.refunds[0].id}/check`);
    expect(checked.json().refunds).toMatchObject([{ status: 'pending' }]);
    await mailIdle();
    expect(mail).toHaveLength(1);
    expect(asked).toHaveLength(1);
  });

  it('frees a payment when Paystack never got the request', async () => {
    const c = await payingCustomer();
    const s = await staffClient();
    refundMode = 'lost-before';
    await refund(s, c);
    await runDueRefunds();
    expect((await refunds())[0]!.status).toBe('sending');
    await runDueRefunds(new Date(Date.now() + 20 * 60_000));
    expect((await refunds())[0]!.status).toBe('failed');
    refundMode = 'ok';
    expect((await refund(s, c)).statusCode).toBe(200);
  });

  it('can end the plan now or stop it renewing', async () => {
    const c = await payingCustomer();
    const s = await staffClient();
    const half = await refund(s, c, { amountKobo: 100_000_00, plan: 'stop' });
    expect(half.json().customer.state).toBe('ending');
    expect(await planOf(c.orgId)).toBe('core');
    await refund(s, c, { plan: 'end' });
    expect(await planOf(c.orgId)).toBe('free');
    expect((await subOf(c.orgId)).status).toBe('ended');
    await runDueBilling(inDays(60));
    expect(charged).toHaveLength(0);
    const acts = await db.select().from(staffActions).where(eq(staffActions.action, 'payment.refunded'));
    expect(acts.map((a) => (a.meta as any).plan)).toEqual(['stop', 'end']);
  });

  it("gives no upgrade credit for a month that was refunded", async () => {
    const c = await payingCustomer();
    const s = await staffClient();
    const quote = async () => (await c.req({ method: 'GET', url: `/v1/orgs/${c.orgId}/billing` })).json().subscription.upgradeQuotes.plus;
    expect((await quote()).credit).toBeGreaterThan(CORE * 0.49);
    await refund(s, c);
    expect(await quote()).toMatchObject({ credit: 0, base: PLUS });
  });
});

describe('discount codes', () => {
  const make = async (s: Client, body: object) => post(s, '/v1/admin/discounts', { code: 'launch20', percentOff: 20, ...body });

  it('lowers the months it covers, then the full price returns', async () => {
    const s = await staffClient();
    expect((await make(s, { months: 2 })).json().codes[0]).toMatchObject({ code: 'LAUNCH20', uses: 0 });
    const c = await signup(app, 'ada@paywave.ng');
    const q = (await post(c, `/v1/orgs/${c.orgId}/billing/quote`, { plan: 'core', code: ' Launch20 ' })).json();
    const off = CORE * 0.8;
    expect(q).toMatchObject({ code: 'LAUNCH20', months: 2, price: { base: off, discount: CORE * 0.2, vat: vat(off), total: off + vat(off) } });
    expect(await pay(c, 'core', 'launch20')).toBe(off + vat(off));
    await mailIdle();
    expect(mail.find((m) => m.subject.includes('receipt'))!.text).toContain('after ₦90,000 discount');
    expect(await subOf(c.orgId)).toMatchObject({ discountMonthsLeft: 1 });
    expect((await s.req({ method: 'GET', url: '/v1/admin/overview' })).json().monthlyKobo).toBe(off);
    await runDueBilling(new Date((await subOf(c.orgId)).currentPeriodEnd.getTime() + 1000));
    await runDueBilling(new Date((await subOf(c.orgId)).currentPeriodEnd.getTime() + 1000));
    expect(charged.map((x) => Number(x.amount))).toEqual([off + vat(off), CORE + vat(CORE)]);
    expect((await s.req({ method: 'GET', url: '/v1/admin/overview' })).json().monthlyKobo).toBe(CORE);
    expect((await s.req({ method: 'GET', url: '/v1/admin/discounts' })).json().codes[0]).toMatchObject({ uses: 1, givenKobo: CORE * 0.4 });
  });

  it("can't be used twice, past its limit, on another plan, or after it ends", async () => {
    const s = await staffClient();
    await make(s, { plan: 'core', maxUses: 1 });
    const c = await signup(app, 'ada@paywave.ng');
    const other = await signup(app, 'obi@zuma.ng', 'Zuma');
    const quote = (x: Client, plan = 'core', code = 'LAUNCH20') => post(x, `/v1/orgs/${x.orgId}/billing/quote`, { plan, code }).then((r) => r.json().error?.message ?? 'ok');
    expect(await quote(c, 'plus')).toContain('different plan');
    expect(await quote(c, 'core', 'NOPE99')).toContain("isn't valid");
    await pay(c, 'core', 'LAUNCH20');
    expect(await quote(c)).toContain('already used');
    expect(await quote(other)).toContain('used up');
    await make(s, { code: 'SECOND', percentOff: 10 });
    expect(await quote(other, 'plus', 'SECOND')).toBe('ok');
    const list = (await s.req({ method: 'GET', url: '/v1/admin/discounts' })).json().codes;
    await post(s, `/v1/admin/discounts/${list.find((x: any) => x.code === 'SECOND').id}/stop`);
    expect(await quote(other, 'plus', 'SECOND')).toContain('has ended');
    expect((await post(other, `/v1/orgs/${other.orgId}/billing/change`, { plan: 'plus', code: 'SECOND' })).statusCode).toBe(400);
  });

  it('only credits what was really paid when they upgrade', async () => {
    const s = await staffClient();
    await make(s, { percentOff: 90, months: 1 });
    const c = await signup(app, 'ada@paywave.ng');
    await pay(c, 'core', 'LAUNCH20');
    const q = (await c.req({ method: 'GET', url: `/v1/orgs/${c.orgId}/billing` })).json().subscription.upgradeQuotes.plus;
    expect(q.credit).toBeLessThanOrEqual(CORE * 0.1);
    expect(q.base).toBeGreaterThanOrEqual(PLUS - CORE * 0.1);
  });

  it('refuses codes that would make a plan free, and repeats', async () => {
    const s = await staffClient();
    expect((await make(s, { percentOff: 100 })).statusCode).toBe(400);
    expect((await make(s, { percentOff: undefined, amountOffKobo: CORE })).json().error.code).toBe('TOO_MUCH');
    expect((await make(s, { amountOffKobo: 100_00 })).statusCode).toBe(400);
    expect((await make(s, {})).statusCode).toBe(200);
    expect((await make(s, {})).json().error.code).toBe('CODE_TAKEN');
  });
});

describe('invoices', () => {
  const company = { legalName: 'Fortis Security Ltd', address: '1 Broad Street, Lagos', taxId: '12345678-0001', bankName: 'First Bank', accountName: 'Fortis Security Ltd', accountNumber: '0123456789' };
  const body = (extra: object = {}) => ({ plan: 'plus', months: 12, baseKobo: PLUS * 12, buyer: { name: 'PayWave Ltd', address: '2 Marina', taxId: '', email: 'accounts@paywave.ng' }, note: 'PO 77', dueAt: inDays(14), ...extra });
  const setUp = async () => {
    const s = await staffClient('owner');
    expect((await s.req({ method: 'PUT', url: '/v1/admin/company', payload: company })).statusCode).toBe(200);
    return s;
  };
  const issue = async (s: Client, c: Client, extra: object = {}) => {
    const r = await post(s, `/v1/admin/customers/${c.orgId}/invoices`, body(extra));
    expect(r.statusCode, r.body).toBe(200);
    await mailIdle();
    return r.json().invoices[0];
  };
  const view = (token: string) => app.inject({ method: 'POST', url: '/v1/invoices/view', headers: { origin: ORIGIN }, payload: { token } });

  it('needs company details, then numbers, emails and opens from its link only', async () => {
    const c = await signup(app, 'ada@paywave.ng');
    const s = await setUp();
    await pool.query('delete from company_details');
    expect((await post(s, `/v1/admin/customers/${c.orgId}/invoices`, body())).json().error.code).toBe('NO_COMPANY');
    await s.req({ method: 'PUT', url: '/v1/admin/company', payload: company });
    await mailIdle();
    mail = [];
    const i = await issue(s, c);
    expect(i).toMatchObject({ number: 'INV-0001', status: 'open', totalKobo: PLUS * 12 + vat(PLUS * 12) });
    expect(mail[0]!.to).toEqual(['accounts@paywave.ng', 'ada@paywave.ng']);
    expect(mail[0]!.text).toContain(i.url);
    const token = i.url.split('#token=')[1]!;
    await s.req({ method: 'PUT', url: '/v1/admin/company', payload: { ...company, accountNumber: '9999999999' } });
    expect((await view(token)).json()).toMatchObject({ number: 'INV-0001', seller: { accountNumber: '0123456789' }, buyer: { name: 'PayWave Ltd' }, note: 'PO 77' });
    expect((await view(token.slice(0, -2) + 'xx')).statusCode).toBe(404);
    expect((await view(i.id)).statusCode).toBe(404);
    const many = await Promise.all([1, 2, 3].map(() => post(s, `/v1/admin/customers/${c.orgId}/invoices`, body())));
    expect(many.map((r) => r.json().number).sort()).toEqual(['INV-0002', 'INV-0003', 'INV-0004']);
    expect((await c.req({ method: 'GET', url: `/v1/orgs/${c.orgId}/billing` })).json().invoices).toHaveLength(4);
  });

  it('switches the plan on when it is paid, once, and counts as income', async () => {
    const c = await signup(app, 'ada@paywave.ng');
    const s = await setUp();
    const i = await issue(s, c);
    mail = [];
    const paid = await post(s, `/v1/admin/invoices/${i.id}/paid`, { paidAt: new Date(), reason: 'FBN ref 99812' });
    expect(paid.statusCode, paid.body).toBe(200);
    expect(await planOf(c.orgId)).toBe('plus');
    const [g] = await db.select().from(planGrants).where(eq(planGrants.orgId, c.orgId));
    expect(Math.abs(g!.endsAt!.getTime() - addMonths(new Date(), 12).getTime())).toBeLessThan(60_000);
    expect(paid.json().customer).toMatchObject({ customer: { state: 'agreement', timesPaid: 1, totalPaidKobo: i.totalKobo }, payments: [{ kind: 'invoice', reference: 'INV-0001', channel: 'bank_transfer' }] });
    await mailIdle();
    expect(mail.map((m) => m.subject)).toEqual([expect.stringContaining('receipt')]);
    expect((await post(s, `/v1/admin/invoices/${i.id}/paid`, { paidAt: new Date(), reason: why })).json().error.code).toBe('INVOICE_CLOSED');
    expect((await post(s, `/v1/admin/invoices/${i.id}/void`, { reason: why })).json().error.code).toBe('INVOICE_CLOSED');
    const back = await post(s, `/v1/admin/customers/${c.orgId}/payments/INV-0001/refund`, { reason: why, plan: 'end' });
    expect(back.json().refunds[0]).toMatchObject({ method: 'bank', status: 'processed' });
    expect(asked).toHaveLength(0);
    expect(await planOf(c.orgId)).toBe('free');
  });

  it('adds to time already paid for, and stops the card', async () => {
    const c = await payingCustomer('plus', 15);
    const s = await setUp();
    const i = await issue(s, c, { months: 1, baseKobo: PLUS });
    const end = (await subOf(c.orgId)).currentPeriodEnd;
    await post(s, `/v1/admin/invoices/${i.id}/paid`, { paidAt: new Date(), reason: why });
    const [g] = await db.select().from(planGrants).where(eq(planGrants.orgId, c.orgId));
    expect(g!.endsAt!.getTime()).toBe(addMonths(end, 1).getTime());
    await runDueBilling(inDays(40));
    expect(charged).toHaveLength(0);
    const next = await issue(s, c, { months: 1, baseKobo: PLUS });
    await post(s, `/v1/admin/invoices/${next.id}/paid`, { paidAt: new Date(), reason: why });
    const [g2] = await db.select().from(planGrants).where(eq(planGrants.orgId, c.orgId));
    expect(g2!.endsAt!.getTime()).toBe(addMonths(addMonths(end, 1), 1).getTime());
  });

  it('can be cancelled before it is paid, but never reused', async () => {
    const c = await signup(app, 'ada@paywave.ng');
    const s = await setUp();
    const i = await issue(s, c);
    expect((await post(s, `/v1/admin/invoices/${i.id}/void`, { reason: 'Wrong company name' })).json().invoice.status).toBe('void');
    expect((await post(s, `/v1/admin/invoices/${i.id}/paid`, { paidAt: new Date(), reason: why })).json().error.code).toBe('INVOICE_CLOSED');
    expect((await c.req({ method: 'GET', url: `/v1/orgs/${c.orgId}/billing` })).json().invoices).toEqual([]);
    expect((await issue(s, c)).number).toBe('INV-0002');
  });

  it('counts months from the same day, even from the 31st', () => {
    expect(addMonths(new Date('2027-01-31T10:00:00Z'), 1).toISOString().slice(0, 10)).toBe('2027-02-28');
    expect(addMonths(new Date('2027-01-31T10:00:00Z'), 2).toISOString().slice(0, 10)).toBe('2027-03-31');
    expect(addMonths(new Date('2027-01-31T10:00:00Z'), 12).toISOString().slice(0, 10)).toBe('2028-01-31');
  });
});
