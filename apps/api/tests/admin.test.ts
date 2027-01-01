import { createHmac } from 'node:crypto';

import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import { db, pool } from '../src/db/client';
import { auditLog, billingPayments, billingSubscriptions, organizations, planGrants, sessions, staff, users } from '../src/db/schema';
import { runDueGrants } from '../src/lib/grants';
import { mailIdle, setMailTransport } from '../src/lib/mail';
import { seal } from '../src/lib/secret-box';
import { newTotpSecret, stepAt, totpAt } from '../src/lib/totp';
import { setBillingTransport } from '../src/lib/billing';
import { ORIGIN, projectWithKey, resetDb, scanPayload, liveKeyFinding, setPlan, setupApp, signup, type Client } from './helpers';

let app: FastifyInstance;
type Mail = { to: string[]; subject: string; text: string };
let mail: Mail[] = [];
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
const why = 'Agreed on the phone';
const code = (secret: string, offset = 0) => totpAt(secret, stepAt(Date.now()) + offset);
const tokenIn = (m: Mail | undefined) => m!.text.match(/#token=(\w+)/)![1]!;
const post = (url: string, payload: unknown, cookie?: string) => app.inject({ method: 'POST', url, headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) }, payload: payload as object });

beforeAll(async () => {
  app = await setupApp();
  setBillingTransport(async (url, init) => {
    if (String(url) === 'https://api.resend.com/emails') mail.push(JSON.parse(String(init!.body)));
    const ref = init?.body ? JSON.parse(String(init.body)).reference : '';
    return new Response(JSON.stringify({ status: true, id: 'x', data: { authorization_url: `https://checkout.paystack.com/${ref}` } }), { status: 200 });
  });
});
afterAll(async () => {
  setBillingTransport(null);
  setMailTransport(null);
  env.RESEND_API_KEY = undefined;
  env.PAYSTACK_SECRET_KEY = undefined;
  env.staffOwners = [];
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  env.RESEND_API_KEY = 're_test_key';
  env.PAYSTACK_SECRET_KEY = 'sk_test_admin';
  env.staffOwners = ['boss@fortis.test'];
  mail = [];
});

/** A staff member who has done everything asked of them: confirmed email, 2FA on, code entered. */
async function staffClient(role: 'owner' | 'support' | 'finance' = 'owner') {
  const c = await signup(app, role === 'owner' ? 'boss@fortis.test' : `${role}@fortis.test`, 'Fortis HQ');
  const secret = newTotpSecret();
  await db.update(users).set({ emailVerifiedAt: new Date(), twoFactorSecret: seal(secret), twoFactorEnabledAt: new Date() }).where(eq(users.id, c.userId));
  if (role !== 'owner') await db.insert(staff).values({ userId: c.userId, role });
  const r = await c.req({ method: 'POST', url: '/v1/admin/step-up', payload: { code: code(secret) } });
  expect(r.statusCode).toBe(200);
  await mailIdle();
  mail = [];
  return { ...c, secret };
}

/** A customer who pays online, with one payment behind them. */
async function payingCustomer(email = 'ada@paywave.ng', plan: 'core' | 'plus' = 'core', left = 20) {
  const c = await signup(app, email, 'PayWave');
  await setPlan(c.orgId, plan);
  const start = inDays(left - 30);
  await db.insert(billingSubscriptions).values({ orgId: c.orgId, plan, status: 'active', currentPeriodStart: start, currentPeriodEnd: inDays(left), authorization: seal('AUTH_secret_card'), cardBrand: 'visa', cardLast4: '4081', billingEmail: email });
  await db.insert(billingPayments).values({ orgId: c.orgId, reference: `fts-${c.orgId}`, kind: 'checkout', plan, amountKobo: 483_750_00, vatKobo: 33_750_00, status: 'success', paidAt: start, periodStart: start, periodEnd: inDays(left) });
  return c;
}
const get = (c: Client, url: string) => c.req({ method: 'GET', url });
const orgPlan = async (id: string) => (await db.select({ plan: organizations.plan }).from(organizations).where(eq(organizations.id, id)))[0]!.plan;

describe('who gets into the admin area', () => {
  const routes: [string, string][] = [
    ['GET', '/v1/admin/overview'], ['GET', '/v1/admin/customers'], ['GET', '/v1/admin/customers/:id'], ['PATCH', '/v1/admin/customers/:id'], ['PATCH', '/v1/admin/customers/:id/members/:id'],
    ['POST', '/v1/admin/customers/:id/plan'], ['POST', '/v1/admin/customers/:id/suspend'], ['POST', '/v1/admin/customers/:id/reopen'], ['POST', '/v1/admin/customers/:id/members/:id/sign-out'], ['POST', '/v1/admin/customers/:id/members/:id/lost-phone'], ['POST', '/v1/admin/customers/:id/extend'], ['POST', '/v1/admin/customers/:id/notes'], ['DELETE', '/v1/admin/customers/:id/notes/:id'],
    ['GET', '/v1/admin/activity'], ['GET', '/v1/admin/staff'], ['PUT', '/v1/admin/staff'], ['DELETE', '/v1/admin/staff/:id'], ['POST', '/v1/admin/step-up'],
    ['GET', '/v1/admin/banners'], ['GET', '/v1/admin/emails'], ['GET', '/v1/admin/announcements'], ['DELETE', '/v1/admin/banners/:id'], ['DELETE', '/v1/admin/emails/receipt'], ['POST', '/v1/admin/announcements/:id/resume'],
  ];
  const payload = { code: '123456', reason: why, name: 'New name', plan: 'plus', body: 'x', until: inDays(9), email: 'a@b.co', role: 'support' };

  it('does not exist for customers, and needs a sign-in for everyone', async () => {
    const c = await signup(app);
    for (const [method, path] of routes) {
      const url = path.replaceAll(':id', c.orgId);
      const opts = { method: method as 'GET', url, ...(method === 'GET' || method === 'DELETE' ? {} : { payload }) };
      expect((await c.req(opts)).statusCode, `${method} ${path}`).toBe(404);
      expect((await app.inject({ ...opts, headers: { origin: ORIGIN } })).statusCode, `${method} ${path}`).toBe(401);
    }
    expect((await get(c, '/v1/auth/me')).json().staff).toBeUndefined();
  });

  it('refuses a CLI key', async () => {
    const boss = await staffClient();
    const { key } = await projectWithKey(boss);
    const r = await app.inject({ method: 'GET', url: '/v1/admin/overview', headers: { authorization: `Bearer ${key}` } });
    expect(r.statusCode).toBe(401);
  });

  it('asks staff to confirm their email, turn on 2FA and enter a code first', async () => {
    const c = await signup(app, 'boss@fortis.test');
    expect((await get(c, '/v1/auth/me')).json().staff).toMatchObject({ role: 'owner', needs: ['email', '2fa'] });
    expect((await get(c, '/v1/admin/overview')).json().error.code).toBe('STAFF_SETUP');
    const secret = newTotpSecret();
    await db.update(users).set({ emailVerifiedAt: new Date(), twoFactorSecret: seal(secret), twoFactorEnabledAt: new Date() }).where(eq(users.id, c.userId));
    expect((await get(c, '/v1/admin/overview')).json().error.code).toBe('STEP_UP_REQUIRED');
    const step = (v: string) => c.req({ method: 'POST', url: '/v1/admin/step-up', payload: { code: v } });
    expect((await step('000000')).statusCode).toBe(400);
    const good = code(secret);
    expect((await step(good)).statusCode).toBe(200);
    expect((await step(good)).json().error.code).toBe('BAD_CODE');
    expect((await get(c, '/v1/admin/overview')).statusCode).toBe(200);
  });

  it('opens straight away after signing in with a code, but never with single sign-on', async () => {
    const boss = await staffClient();
    const first = await post('/v1/auth/login', { email: 'boss@fortis.test', password: 'correct-horse-battery' });
    const second = await post('/v1/auth/login/2fa', { challenge: first.json().challenge, code: code(boss.secret, 1) });
    const cookie = String([second.headers['set-cookie']].flat()[0]).split(';')[0]!;
    expect((await app.inject({ method: 'GET', url: '/v1/admin/overview', headers: { cookie } })).statusCode).toBe(200);
    await db.update(sessions).set({ ssoOrgId: boss.orgId }).where(eq(sessions.userId, boss.userId));
    expect((await get(boss, '/v1/admin/overview')).json().error.code).toBe('STAFF_PASSWORD_SESSION');
  });

  it('ends the session after five wrong codes, even when they arrive together', async () => {
    const boss = await staffClient();
    const tries = await Promise.all(Array.from({ length: 12 }, () => boss.req({ method: 'POST', url: '/v1/admin/step-up', payload: { code: '000000' } })));
    expect(tries.filter((r) => r.json().error.code === 'BAD_CODE').length).toBeLessThanOrEqual(5);
    expect((await get(boss, '/v1/auth/me')).statusCode).toBe(401);
  });

  it('asks for a new code before a change when the last one is over ten minutes old', async () => {
    const boss = await staffClient();
    const c = await signup(app);
    await db.update(sessions).set({ stepUpAt: new Date(Date.now() - 11 * 60_000) }).where(eq(sessions.userId, boss.userId));
    expect((await get(boss, `/v1/admin/customers/${c.orgId}`)).statusCode).toBe(200);
    const r = await boss.req({ method: 'POST', url: `/v1/admin/customers/${c.orgId}/plan`, payload: { plan: 'core', reason: why } });
    expect(r.json().error.code).toBe('STEP_UP_REQUIRED');
    expect(await orgPlan(c.orgId)).toBe('free');
    await db.update(sessions).set({ stepUpAt: new Date(Date.now() - 13 * 3_600_000) }).where(eq(sessions.userId, boss.userId));
    expect((await get(boss, '/v1/admin/overview')).json().error.code).toBe('STEP_UP_REQUIRED');
  });

  it('keeps support away from plans, finance away from details, and both away from staff', async () => {
    const c = await signup(app);
    const support = await staffClient('support');
    const finance = await staffClient('finance');
    const plan = { method: 'POST' as const, url: `/v1/admin/customers/${c.orgId}/plan`, payload: { plan: 'core', reason: why } };
    const details = { method: 'PATCH' as const, url: `/v1/admin/customers/${c.orgId}`, payload: { name: 'PayWave Ltd', reason: why } };
    expect((await support.req(plan)).json().error.code).toBe('STAFF_ROLE');
    expect((await finance.req(details)).json().error.code).toBe('STAFF_ROLE');
    expect((await support.req(details)).statusCode).toBe(200);
    expect((await finance.req(plan)).statusCode).toBe(200);
    for (const s of [support, finance]) expect((await get(s, '/v1/admin/staff')).json().error.code).toBe('STAFF_ROLE');
  });

  it('lets an owner add and remove staff, but not touch fixed owners', async () => {
    const boss = await staffClient();
    const c = await signup(app, 'new@fortis.test');
    const put = (email: string, role = 'support') => boss.req({ method: 'PUT', url: '/v1/admin/staff', payload: { email, role } });
    expect((await put('nobody@fortis.test')).statusCode).toBe(404);
    expect((await put('boss@fortis.test')).json().error.code).toBe('STAFF_FIXED');
    expect((await put('new@fortis.test')).json().staff).toHaveLength(2);
    expect((await get(c, '/v1/auth/me')).json().staff.role).toBe('support');
    expect((await boss.req({ method: 'DELETE', url: `/v1/admin/staff/${c.userId}` })).json().staff).toHaveLength(1);
    expect((await get(c, '/v1/auth/me')).json().staff).toBeUndefined();
    expect((await get(boss, '/v1/admin/activity')).json().actions.map((a: { action: string }) => a.action)).toEqual(['staff.removed', 'staff.set']);
  });
});

describe('customers', () => {
  it('adds up plans, monthly income and what needs attention', async () => {
    const boss = await staffClient();
    await payingCustomer('a@one.ng', 'core');
    const late = await payingCustomer('b@two.ng', 'plus', -1);
    await db.update(billingSubscriptions).set({ status: 'past_due', graceEndsAt: inDays(6) }).where(eq(billingSubscriptions.orgId, late.orgId));
    const trial = await signup(app, 'c@three.ng', 'Trial Co');
    await boss.req({ method: 'POST', url: `/v1/admin/customers/${trial.orgId}/plan`, payload: { plan: 'plus', kind: 'trial', endsAt: inDays(5), reason: why } });
    const o = (await get(boss, '/v1/admin/overview')).json();
    expect(o).toMatchObject({ customers: 4, byPlan: { free: 1, core: 1, plus: 2, enterprise: 0 }, byState: { paying: 1, past_due: 1, trial: 1, free: 1 }, monthlyKobo: 450_000_00, signups: { now: 4, before: 0 }, received: { totalKobo: 483_750_00, payments: 1 } });
    expect(o.weeks).toHaveLength(12);
    expect(o.weeks.at(-1).n).toBe(4);
    expect(o.attention.map((c: { state: string }) => c.state)).toEqual(['past_due', 'trial']);
  });

  it('finds customers by name, person, plan, state and end date', async () => {
    const boss = await staffClient();
    const ada = await payingCustomer('ada@paywave.ng', 'core', 6);
    await signup(app, 'tunde@kuda.test', '100% Co');
    const find = async (qs: string) => (await get(boss, `/v1/admin/customers?${qs}`)).json();
    expect((await find('')).total).toBe(3);
    expect((await find('q=ADA@pay')).customers.map((c: { id: string }) => c.id)).toEqual([ada.orgId]);
    expect((await find('q=%25')).total).toBe(1);
    expect((await find('plan=core')).total).toBe(1);
    expect((await find('state=free')).total).toBe(2);
    expect((await find('within=7')).total).toBe(1);
    expect((await find('within=5')).total).toBe(0);
    expect((await find("q=' or 1=1 --")).total).toBe(0);
    expect((await get(boss, '/v1/admin/customers?sort=password')).statusCode).toBe(400);
    expect((await find('sort=paid')).customers[0]).toMatchObject({ id: ada.orgId, timesPaid: 1, totalPaidKobo: 483_750_00, state: 'paying', autoRenews: true, owner: { email: 'ada@paywave.ng' } });
  });

  it('shows a customer without their findings, card authorization or secrets', async () => {
    const boss = await staffClient();
    const c = await payingCustomer();
    const { key } = await projectWithKey(c);
    await app.inject({ method: 'POST', url: '/v1/cli/scans', headers: { authorization: `Bearer ${key}` }, payload: scanPayload([liveKeyFinding]) });
    const r = await get(boss, `/v1/admin/customers/${c.orgId}`);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json()).toMatchObject({ projects: [{ name: 'paywave-api', scans: 1, openFindings: 1 }], subscription: { card: { last4: '4081' } }, payments: [{ status: 'success' }], members: [{ email: 'ada@paywave.ng', role: 'owner', staff: false }] });
    for (const secret of ['FX-SEC-001', 'Paystack key', 'src/config.ts', 'AUTH_secret', 'authorization', 'passwordHash', 'fts_']) expect(r.body).not.toContain(secret);
  });

  it('keeps notes private and lets only their author or an owner delete them', async () => {
    const boss = await staffClient();
    const support = await staffClient('support');
    const finance = await staffClient('finance');
    const c = await signup(app);
    const note = await support.req({ method: 'POST', url: `/v1/admin/customers/${c.orgId}/notes`, payload: { body: 'Prefers calls after 4pm' } });
    const id = note.json().notes[0].id;
    const del = (who: Client) => who.req({ method: 'DELETE', url: `/v1/admin/customers/${c.orgId}/notes/${id}` });
    expect((await del(finance)).statusCode).toBe(403);
    expect((await del(boss)).json().notes).toEqual([]);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, 'note.added'))).toEqual([]);
  });
});

describe('changing a customer', () => {
  it('renames a workspace, says why, and shows the change to the customer without the reason', async () => {
    const boss = await staffClient();
    const c = await signup(app);
    const url = `/v1/admin/customers/${c.orgId}`;
    expect((await boss.req({ method: 'PATCH', url, payload: { name: 'PayWave Ltd' } })).statusCode).toBe(400);
    expect((await boss.req({ method: 'PATCH', url, payload: { billingEmail: 'x@y.ng', reason: why } })).json().error.code).toBe('NO_SUBSCRIPTION');
    const r = (await boss.req({ method: 'PATCH', url, payload: { name: 'PayWave Ltd', reason: why } })).json();
    expect(r.customer.name).toBe('PayWave Ltd');
    expect(r.activity[0]).toMatchObject({ action: 'customer.details', by: 'boss@fortis.test', reason: why });
    const [entry] = await db.select().from(auditLog).where(eq(auditLog.action, 'org.renamed'));
    expect(entry).toMatchObject({ orgId: c.orgId, actorUserId: null, meta: { by: 'fortis' } });
    expect(JSON.stringify(entry)).not.toContain(why);
  });

  it("changes someone's email safely: signed out, old address told, new one to confirm", async () => {
    const boss = await staffClient();
    const c = await signup(app, 'old@paywave.ng');
    await signup(app, 'taken@paywave.ng');
    await mailIdle();
    const oldLink = tokenIn(mail.find((m) => m.to[0] === 'old@paywave.ng'));
    mail = [];
    const patch = (payload: object, id = c.userId, org = c.orgId) => boss.req({ method: 'PATCH', url: `/v1/admin/customers/${org}/members/${id}`, payload: { ...payload, reason: why } });
    expect((await patch({ email: 'taken@paywave.ng' })).json().error.code).toBe('EMAIL_TAKEN');
    expect((await patch({ email: 'boss@fortis.test' })).json().error.code).toBe('STAFF_ACCOUNT');
    expect((await patch({ email: 'x@y.ng' }, boss.userId, boss.orgId)).json().error.code).toBe('STAFF_ACCOUNT');
    expect((await patch({ email: 'x@y.ng' }, boss.userId)).statusCode).toBe(404);
    expect((await patch({ email: 'new@paywave.ng' })).statusCode).toBe(200);
    await mailIdle();
    expect(mail.map((m) => m.to[0]).sort()).toEqual(['new@paywave.ng', 'old@paywave.ng']);
    expect((await get(c, '/v1/auth/me')).statusCode).toBe(401);
    expect((await post('/v1/auth/verify-email', { token: oldLink })).json().error.code).toBe('LINK_EXPIRED');
  });

  it('gives a trial the owner can pay to keep, reminds them, then moves them to Free', async () => {
    const boss = await staffClient();
    const c = await signup(app, 'ada@paywave.ng');
    await mailIdle();
    mail = [];
    const url = `/v1/admin/customers/${c.orgId}/plan`;
    expect((await boss.req({ method: 'POST', url, payload: { plan: 'plus', kind: 'trial', reason: why } })).statusCode).toBe(400);
    expect((await boss.req({ method: 'POST', url, payload: { plan: 'plus', kind: 'trial', endsAt: inDays(-1), reason: why } })).statusCode).toBe(400);
    const r = (await boss.req({ method: 'POST', url, payload: { plan: 'plus', kind: 'trial', endsAt: inDays(14), reason: why } })).json();
    expect(r.customer).toMatchObject({ plan: 'plus', state: 'trial' });
    await mailIdle();
    expect(mail[0]).toMatchObject({ to: ['ada@paywave.ng'], subject: 'Your Fortis Plus trial has started' });

    const billing = (await get(c, `/v1/orgs/${c.orgId}/billing`)).json();
    expect(billing).toMatchObject({ managed: false, trial: { plan: 'plus' } });
    const pay = await c.req({ method: 'POST', url: `/v1/orgs/${c.orgId}/billing/change`, payload: { plan: 'plus' } });
    expect(pay.json()).toMatchObject({ action: 'pay', amountKobo: 806_250_00 });

    expect((await runDueGrants(inDays(5))).reminded).toEqual([]);
    expect((await runDueGrants(inDays(12))).reminded).toEqual([c.orgId]);
    expect((await runDueGrants(inDays(12))).reminded).toEqual([]);
    expect((await runDueGrants(inDays(15))).ended).toEqual([c.orgId]);
    expect(await orgPlan(c.orgId)).toBe('free');
    expect(await db.select().from(planGrants)).toEqual([]);
  });

  it('keeps the plan when the owner pays during a trial', async () => {
    const boss = await staffClient();
    const c = await signup(app);
    await boss.req({ method: 'POST', url: `/v1/admin/customers/${c.orgId}/plan`, payload: { plan: 'core', kind: 'trial', endsAt: inDays(2), reason: why } });
    const pay = (await c.req({ method: 'POST', url: `/v1/orgs/${c.orgId}/billing/change`, payload: { plan: 'plus' } })).json();
    const raw = JSON.stringify({ event: 'charge.success', data: { id: 7, reference: pay.reference, status: 'success', amount: pay.amountKobo, currency: 'NGN', channel: 'card', customer: { email: 'a@b.ng' } } });
    const hook = await app.inject({ method: 'POST', url: '/v1/billing/paystack/webhook', headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', env.PAYSTACK_SECRET_KEY!).update(raw).digest('hex') }, payload: raw });
    expect(hook.json().result).toBe('applied');
    expect((await runDueGrants(inDays(3))).ended).toEqual([]);
    expect(await orgPlan(c.orgId)).toBe('plus');
  });

  it('only stops automatic payments when staff say so', async () => {
    const boss = await staffClient();
    const c = await payingCustomer();
    const url = `/v1/admin/customers/${c.orgId}/plan`;
    expect((await boss.req({ method: 'POST', url, payload: { plan: 'enterprise', reason: why } })).json().error.code).toBe('PAYS_ONLINE');
    expect(await orgPlan(c.orgId)).toBe('core');
    const r = (await boss.req({ method: 'POST', url, payload: { plan: 'enterprise', stopPayments: true, notify: false, reason: why } })).json();
    expect(r).toMatchObject({ customer: { plan: 'enterprise', state: 'agreement', endsAt: null, timesPaid: 1 }, subscription: null });
    expect((await db.select().from(billingSubscriptions))[0]!.status).toBe('ended');
    await mailIdle();
    expect(mail.filter((m) => m.subject.includes('Enterprise'))).toEqual([]);
  });

  it('adds free days, moves the next charge, and never credits those days on an upgrade', async () => {
    const boss = await staffClient();
    const c = await payingCustomer('ada@paywave.ng', 'core', 15);
    const quote = async () => (await get(c, `/v1/orgs/${c.orgId}/billing`)).json().subscription.upgradeQuotes.plus.total as number;
    const before = await quote();
    const url = `/v1/admin/customers/${c.orgId}/extend`;
    expect((await boss.req({ method: 'POST', url, payload: { until: inDays(10), reason: why } })).json().error.code).toBe('NOT_LATER');
    const r = (await boss.req({ method: 'POST', url, payload: { until: inDays(45), reason: why } })).json();
    expect(new Date(r.customer.endsAt).getTime()).toBeCloseTo(inDays(45).getTime(), -4);
    expect(Math.abs((await quote()) - before)).toBeLessThan(1000_00);
    const free = await signup(app);
    expect((await boss.req({ method: 'POST', url: `/v1/admin/customers/${free.orgId}/extend`, payload: { until: inDays(45), reason: why } })).json().error.code).toBe('NO_END_DATE');
  });
});

describe('forgotten passwords and confirming an email', () => {
  const NEW = 'a-brand-new-password';

  it('confirms a new account from the link in the email, once', async () => {
    const c = await signup(app, 'ada@paywave.ng');
    await mailIdle();
    expect((await get(c, '/v1/auth/me')).json().user.emailVerified).toBe(false);
    const token = tokenIn(mail[0]);
    expect((await post('/v1/auth/verify-email', { token })).statusCode).toBe(200);
    expect((await post('/v1/auth/verify-email', { token })).json().error.code).toBe('LINK_EXPIRED');
    expect((await get(c, '/v1/auth/me')).json().user.emailVerified).toBe(true);
    expect((await c.req({ method: 'POST', url: '/v1/auth/verify-email/send' })).json()).toEqual({ sent: false, verified: true });
  });

  it('sets a new password from the link, signs every device out, and still asks for 2FA', async () => {
    const c = await signup(app, 'ada@paywave.ng');
    await mailIdle();
    const verifyLink = tokenIn(mail[0]);
    mail = [];
    expect((await post('/v1/auth/forgot', { email: 'ADA@paywave.ng' })).json()).toEqual({ ok: true });
    await mailIdle();
    const token = tokenIn(mail[0]);
    expect((await post('/v1/auth/reset', { token: verifyLink, password: NEW })).json().error.code).toBe('LINK_EXPIRED');
    expect((await post('/v1/auth/reset', { token, password: 'short' })).statusCode).toBe(400);
    expect((await post('/v1/auth/reset', { token, password: NEW })).statusCode).toBe(200);
    expect((await post('/v1/auth/reset', { token, password: 'another-password-1' })).json().error.code).toBe('LINK_EXPIRED');
    expect((await get(c, '/v1/auth/me')).statusCode).toBe(401);
    expect((await post('/v1/auth/login', { email: 'ada@paywave.ng', password: 'correct-horse-battery' })).statusCode).toBe(401);
    expect((await post('/v1/auth/login', { email: 'ada@paywave.ng', password: NEW })).json().user.email).toBe('ada@paywave.ng');
    await db.update(users).set({ twoFactorEnabledAt: new Date(), twoFactorSecret: seal(newTotpSecret()) }).where(eq(users.id, c.userId));
    expect((await post('/v1/auth/login', { email: 'ada@paywave.ng', password: NEW })).json().twoFactorRequired).toBe(true);
  });

  it('says the same whether or not the account exists, and sends at most three an hour', async () => {
    await signup(app, 'ada@paywave.ng');
    await mailIdle();
    mail = [];
    const known = await post('/v1/auth/forgot', { email: 'ada@paywave.ng' });
    const unknown = await post('/v1/auth/forgot', { email: 'nobody@paywave.ng' });
    expect([unknown.statusCode, unknown.body]).toEqual([known.statusCode, known.body]);
    for (let i = 0; i < 4; i++) {
      await post('/v1/auth/forgot', { email: 'ada@paywave.ng' });
      await mailIdle();
    }
    expect(mail).toHaveLength(3);
    // Only the newest link works.
    expect((await post('/v1/auth/reset', { token: tokenIn(mail[0]), password: NEW })).json().error.code).toBe('LINK_EXPIRED');
    expect((await post('/v1/auth/reset', { token: tokenIn(mail[2]), password: NEW })).statusCode).toBe(200);
  });

  it('refuses an expired link', async () => {
    await signup(app, 'ada@paywave.ng');
    await mailIdle();
    mail = [];
    await post('/v1/auth/forgot', { email: 'ada@paywave.ng' });
    await mailIdle();
    await pool.query(`update email_tokens set expires_at = now() - interval '1 minute'`);
    expect((await post('/v1/auth/reset', { token: tokenIn(mail[0]), password: NEW })).json().error.code).toBe('LINK_EXPIRED');
  });
});
