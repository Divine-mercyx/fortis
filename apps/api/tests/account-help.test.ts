import { createHmac } from 'node:crypto';

import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import { db, pool } from '../src/db/client';
import { auditLog, billingPayments, billingSubscriptions, organizations, planGrants, sessions, staff, users } from '../src/db/schema';
import { runDueBilling } from '../src/lib/billing';
import { runDueGrants } from '../src/lib/grants';
import { mailIdle, setMailTransport } from '../src/lib/mail';
import { deriveKeys, open, seal, setKeys, sign, signedBy } from '../src/lib/secret-box';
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

type Staff = Awaited<ReturnType<typeof staffClient>>;
const act = (s: Staff, c: Client, path: string, payload: object = {}) => s.req({ method: 'POST', url: `/v1/admin/customers/${c.orgId}/${path}`, payload: { reason: why, ...payload } });
const login = (email: string) => post('/v1/auth/login', { email, password: 'correct-horse-battery' });
async function withTwoFactor(c: Client) {
  const secret = newTotpSecret();
  await db.update(users).set({ emailVerifiedAt: new Date(), twoFactorSecret: seal(secret), twoFactorEnabledAt: new Date() }).where(eq(users.id, c.userId));
  return secret;
}

describe('suspending a workspace', () => {
  it('closes it to people and keys, says why, then opens it again', async () => {
    const s = await staffClient();
    const c = await payingCustomer();
    const { key } = await projectWithKey(c);
    const r = await act(s, c, 'suspend', { note: 'Your bank reversed the last payment.' });
    expect(r.statusCode).toBe(200);
    expect(r.json().customer).toMatchObject({ state: 'suspended', autoRenews: false });
    await mailIdle();
    expect(mail.at(-1)).toMatchObject({ subject: 'PayWave is suspended on Fortis', to: ['ada@paywave.ng'] });
    expect(mail.at(-1)!.text).toContain('Your bank reversed the last payment.');
    expect(mail.at(-1)!.text).not.toContain(why);
    for (const url of ['overview', 'findings', 'banners', 'billing']) expect((await c.req({ method: 'GET', url: `/v1/orgs/${c.orgId}/${url}` })).json().error.code, url).toBe('ORG_SUSPENDED');
    for (const [method, url] of [['GET', 'whoami'], ['GET', 'rules'], ['POST', 'scans']] as const) {
      const k = await app.inject({ method, url: `/v1/cli/${url}`, headers: { authorization: `Bearer ${key}` }, ...(method === 'POST' ? { payload: scanPayload([liveKeyFinding]) } : {}) });
      expect([k.statusCode, k.json().error.code]).toEqual([403, 'ORG_SUSPENDED']);
    }
    expect((await c.req({ method: 'GET', url: '/v1/auth/me' })).json().orgs[0].suspended.note).toBe('Your bank reversed the last payment.');
    expect((await act(s, c, 'suspend')).statusCode).toBe(409);
    expect((await act(s, c, 'reopen')).statusCode).toBe(200);
    expect((await c.req({ method: 'GET', url: `/v1/orgs/${c.orgId}/overview` })).statusCode).toBe(200);
    expect((await c.req({ method: 'GET', url: '/v1/auth/me' })).json().orgs[0].suspended).toBeUndefined();
    expect((await act(s, c, 'reopen')).statusCode).toBe(409);
  });

  it('charges nothing while suspended and gives back the time missed', async () => {
    const s = await staffClient();
    const c = await payingCustomer('ada@paywave.ng', 'core', 5);
    await act(s, c, 'suspend');
    await db.update(organizations).set({ suspendedAt: inDays(-10) }).where(eq(organizations.id, c.orgId));
    await db.update(billingSubscriptions).set({ currentPeriodEnd: inDays(-2) }).where(eq(billingSubscriptions.orgId, c.orgId));
    const before = await db.select().from(billingPayments);
    expect(await runDueBilling()).toMatchObject({ renewed: [], failed: [], ended: [], pending: [] });
    expect(await db.select().from(billingPayments)).toHaveLength(before.length);
    await act(s, c, 'reopen');
    const [sub] = await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.orgId, c.orgId));
    expect(Math.round((sub!.currentPeriodEnd.getTime() - Date.now()) / DAY)).toBe(8);
    expect(sub!.paidThrough!.getTime()).toBeLessThan(Date.now());
  });

  it('holds a trial too, and keeps the date when staff choose not to give time back', async () => {
    const s = await staffClient();
    const c = await signup(app, 'tobi@trial.ng', 'Trial Co');
    await act(s, c, 'plan', { plan: 'plus', kind: 'trial', endsAt: inDays(4) });
    await act(s, c, 'suspend', { notify: false });
    await db.update(organizations).set({ suspendedAt: inDays(-3) }).where(eq(organizations.id, c.orgId));
    await db.update(planGrants).set({ endsAt: inDays(-1) }).where(eq(planGrants.orgId, c.orgId));
    expect((await runDueGrants()).ended).toEqual([]);
    await act(s, c, 'reopen', { giveBack: false });
    expect((await runDueGrants()).ended).toEqual([c.orgId]);
  });

  it("is for owners only, and never for a staff member's workspace", async () => {
    const boss = await staffClient();
    const support = await staffClient('support');
    const c = await signup(app, 'ada@paywave.ng');
    expect((await act(support, c, 'suspend')).json().error.code).toBe('STAFF_ROLE');
    expect((await act(boss, support, 'suspend')).json().error.code).toBe('STAFF_ACCOUNT');
  });
});

describe('helping someone back in', () => {
  it('signs a person out everywhere and leaves others alone', async () => {
    const s = await staffClient('support');
    const c = await signup(app, 'ada@paywave.ng');
    const other = await signup(app, 'other@else.ng');
    expect((await act(s, c, `members/${c.userId}/sign-out`)).statusCode).toBe(200);
    expect((await c.req({ method: 'GET', url: '/v1/auth/me' })).statusCode).toBe(401);
    expect((await other.req({ method: 'GET', url: '/v1/auth/me' })).statusCode).toBe(200);
    expect((await act(s, c, `members/${other.userId}/sign-out`)).statusCode).toBe(404);
    expect((await act(s, s, `members/${s.userId}/sign-out`)).json().error.code).toBe('STAFF_ACCOUNT');
  });

  it('turns 2FA off only when the person opens the link, once, and still needs the password', async () => {
    const s = await staffClient('support');
    const c = await signup(app, 'ada@paywave.ng');
    expect((await act(s, c, `members/${c.userId}/lost-phone`)).json().error.code).toBe('TWO_FACTOR_OFF');
    await withTwoFactor(c);
    await mailIdle();
    mail = [];
    const r = await act(s, c, `members/${c.userId}/lost-phone`);
    expect(r.statusCode).toBe(200);
    await mailIdle();
    const token = tokenIn(mail[0]);
    expect(r.body).not.toContain(token);
    expect(mail[0]!.to).toEqual(['ada@paywave.ng']);
    expect((await login('ada@paywave.ng')).json().twoFactorRequired).toBe(true);
    expect((await post('/v1/auth/verify-email', { token })).statusCode).toBe(400);
    expect((await post('/v1/auth/2fa/lost', { token })).statusCode).toBe(200);
    expect((await post('/v1/auth/2fa/lost', { token })).json().error.code).toBe('LINK_EXPIRED');
    expect((await c.req({ method: 'GET', url: '/v1/auth/me' })).statusCode).toBe(401);
    expect((await login('ada@paywave.ng')).json().user.twoFactorEnabled).toBe(false);
    await mailIdle();
    expect(mail.at(-1)!.subject).toBe('Two-factor sign-in is now off');
    const log = await db.select().from(auditLog).where(eq(auditLog.orgId, c.orgId));
    expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['member.two_factor_link', 'user.two_factor_disabled']));
  });

  it('waits a day after staff changed the email, and never works on staff', async () => {
    const s = await staffClient('support');
    const c = await signup(app, 'ada@paywave.ng');
    await withTwoFactor(c);
    await s.req({ method: 'PATCH', url: `/v1/admin/customers/${c.orgId}/members/${c.userId}`, payload: { email: 'new@paywave.ng', reason: why } });
    expect((await act(s, c, `members/${c.userId}/lost-phone`)).json().error.code).toBe('EMAIL_JUST_CHANGED');
    const d = await signup(app, 'dayo@paywave.ng');
    await withTwoFactor(d);
    await mailIdle();
    mail = [];
    await act(s, d, `members/${d.userId}/lost-phone`);
    await mailIdle();
    await db.insert(staff).values({ userId: d.userId, role: 'support' });
    expect((await post('/v1/auth/2fa/lost', { token: tokenIn(mail[0]) })).statusCode).toBe(400);
    expect((await login('dayo@paywave.ng')).json().twoFactorRequired).toBe(true);
  });
});

describe('adding TWO_FACTOR_KEY later', () => {
  it('still reads what was written before, and writes with the new key', () => {
    try {
      setKeys(deriveKeys(undefined, 'rule-signing-key'));
      const old = seal('secret');
      const link = sign('unsubscribe', 'u1');
      setKeys(deriveKeys('a-new-key-of-at-least-32-characters', 'rule-signing-key'));
      expect(open(old)).toBe('secret');
      expect(signedBy('unsubscribe', 'u1', link)).toBe(true);
      expect(signedBy('unsubscribe', 'u2', link)).toBe(false);
      const fresh = seal('secret');
      setKeys(deriveKeys(undefined, 'rule-signing-key'));
      expect(() => open(fresh)).toThrow();
    } finally {
      setKeys(null);
    }
  });
});
