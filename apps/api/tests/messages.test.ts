import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import { db, pool } from '../src/db/client';
import { announcementRecipients, announcements, memberships, projectTokens, scans, sessions, staff, staffActions, users } from '../src/db/schema';
import { runDueGrants } from '../src/lib/grants';
import { mailIdle, setMailTransport } from '../src/lib/mail';
import { runDueNews, unsubscribeLinks } from '../src/lib/news';
import { seal } from '../src/lib/secret-box';
import { newTotpSecret, stepAt, totpAt } from '../src/lib/totp';
import { TEMPLATE_KEYS, compose, sampleVars, templateOf, wordingOf } from '../src/lib/templates';
import { ORIGIN, projectWithKey, resetDb, setPlan, setupApp, signup, type Client } from './helpers';

let app: FastifyInstance;
type Mail = { to: string[]; subject: string; text: string; html: string; reply_to: string; headers?: Record<string, string> };
let mail: Mail[] = [];
let batches: { key: string; mails: Mail[] }[] = [];
/** Lets a test answer for Resend. */
let answer: ((url: string, body: unknown, n: number) => Response | null) | null = null;
let calls = 0;
const DAY = 86_400_000;
const ago = (n: number) => new Date(Date.now() - n * DAY);
const when = (n: number) => new Date(Date.now() + n * DAY).toISOString();
const error = (status: number, name: string) => new Response(JSON.stringify({ name }), { status, headers: { 'retry-after': '0.01' } });

beforeAll(async () => {
  app = await setupApp();
  setMailTransport(async (url, init) => {
    const body = JSON.parse(String(init!.body));
    const custom = answer?.(String(url), body, ++calls);
    if (custom) return custom;
    if (String(url).endsWith('/batch')) batches.push({ key: new Headers(init!.headers).get('idempotency-key')!, mails: body });
    else mail.push(body);
    return new Response('{}', { status: 200 });
  });
});
afterAll(async () => {
  setMailTransport(null);
  env.RESEND_API_KEY = undefined;
  env.staffOwners = [];
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  env.RESEND_API_KEY = 're_test_key';
  env.staffOwners = ['boss@fortis.test'];
  answer = null;
  calls = 0;
  await clear();
});
async function clear() {
  await mailIdle();
  mail = [];
  batches = [];
}

async function staffClient(role: 'owner' | 'support' | 'finance' = 'owner') {
  const c = await signup(app, role === 'owner' ? 'boss@fortis.test' : `${role}@fortis.test`, 'Fortis HQ');
  const secret = newTotpSecret();
  await db.update(users).set({ emailVerifiedAt: new Date(), twoFactorSecret: seal(secret), twoFactorEnabledAt: new Date() }).where(eq(users.id, c.userId));
  if (role !== 'owner') await db.insert(staff).values({ userId: c.userId, role });
  expect((await c.req({ method: 'POST', url: '/v1/admin/step-up', payload: { code: totpAt(secret, stepAt(Date.now())) } })).statusCode).toBe(200);
  await clear();
  return c;
}
async function customer(email: string, opts: { plan?: string; confirmed?: boolean; joined?: number } = {}) {
  const c = await signup(app, email, `Shop ${email.split('@')[0]}`);
  if (opts.plan) await setPlan(c.orgId, opts.plan);
  if (opts.confirmed !== false) await db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, c.userId));
  if (opts.joined) await pool.query('update organizations set created_at = $1 where id = $2', [ago(opts.joined), c.orgId]);
  await clear();
  return c;
}
const get = (c: Client, url: string) => c.req({ method: 'GET', url });
const post = (c: Client, url: string, payload: object = {}) => c.req({ method: 'POST', url, payload });
const put = (c: Client, url: string, payload: object) => c.req({ method: 'PUT', url, payload });
const stale = () => db.update(sessions).set({ stepUpAt: new Date(Date.now() - 3_600_000) });

const banner = (extra: object = {}) => ({ kind: 'maintenance', title: 'Planned work tonight', body: 'Fortis may be slow from 10pm.', audience: 'everyone', startsAt: when(-0.01), endsAt: when(1), ...extra });
const news = (extra: object = {}) => ({ kind: 'news', audience: 'everyone', people: 'owners', subject: 'Hello {{first_name}}', body: 'Something new is here.\n\nTake a look.', ...extra });

describe('banners', () => {
  it('shows only what is running now, to the plan it is for, most urgent first', async () => {
    const boss = await staffClient();
    const free = await customer('free@shop.test');
    const plus = await customer('plus@shop.test', { plan: 'plus' });
    for (const b of [banner({ kind: 'news', title: 'New rules' }), banner(), banner({ kind: 'problem', title: 'Scans are slow', audience: 'plus' }), banner({ title: 'Later', startsAt: when(1), endsAt: when(2) })]) {
      expect((await post(boss, '/v1/admin/banners', b)).statusCode).toBe(200);
    }
    const titles = async (c: Client) => (await get(c, `/v1/orgs/${c.orgId}/banners`)).json().banners.map((b: { title: string }) => b.title);
    expect(await titles(free)).toEqual(['Planned work tonight', 'New rules']);
    expect(await titles(plus)).toEqual(['Scans are slow', 'Planned work tonight', 'New rules']);
    // Another workspace's banners can't be asked for.
    expect((await get(free, `/v1/orgs/${plus.orgId}/banners`)).statusCode).toBe(404);
  });

  it('can be changed and taken down, and keeps those that were shown', async () => {
    const boss = await staffClient();
    await post(boss, '/v1/admin/banners', banner());
    const r = await post(boss, '/v1/admin/banners', banner({ title: 'Next week', startsAt: when(7), endsAt: null }));
    const [next, now] = r.json().banners;
    expect((await put(boss, `/v1/admin/banners/${now.id}`, banner({ title: 'Now shorter' }))).json().banners[1].title).toBe('Now shorter');
    await boss.req({ method: 'DELETE', url: `/v1/admin/banners/${next.id}` });
    const after = (await boss.req({ method: 'DELETE', url: `/v1/admin/banners/${now.id}` })).json().banners;
    expect(after.map((b: { title: string }) => b.title)).toEqual(['Now shorter']);
    expect((await get(boss, `/v1/orgs/${boss.orgId}/banners`)).json().banners).toEqual([]);
    expect((await put(boss, `/v1/admin/banners/${now.id}`, banner())).statusCode).toBe(409);
  });

  it('refuses links that could run code or lead somewhere hidden, and ends before starts', async () => {
    const boss = await staffClient();
    for (const linkUrl of ['javascript:alert(1)', 'http://shop.test', '//shop.test', '/\\shop.test', 'settings']) {
      expect((await post(boss, '/v1/admin/banners', banner({ linkLabel: 'More', linkUrl }))).statusCode, linkUrl).toBe(400);
    }
    expect((await post(boss, '/v1/admin/banners', banner({ linkLabel: 'More' }))).statusCode).toBe(400);
    expect((await post(boss, '/v1/admin/banners', banner({ startsAt: when(2), endsAt: when(1) }))).statusCode).toBe(400);
    expect((await post(boss, '/v1/admin/banners', banner({ linkLabel: 'Settings', linkUrl: '/settings' }))).statusCode).toBe(200);
  });
});

describe('who may send messages', () => {
  it('support runs banners, only owners touch email, finance neither', async () => {
    const support = await staffClient('support');
    const finance = await staffClient('finance');
    expect((await get(support, '/v1/admin/banners')).statusCode).toBe(200);
    for (const [c, url] of [[support, '/v1/admin/emails'], [support, '/v1/admin/announcements'], [finance, '/v1/admin/banners'], [finance, '/v1/admin/emails']] as const) expect((await get(c, url)).statusCode, url).toBe(403);
    expect((await post(support, '/v1/admin/announcements', news({ expected: 1 }))).statusCode).toBe(403);
    expect((await post(support, '/v1/admin/announcements/test', news())).statusCode).toBe(403);
  });

  it('every change needs a recent code and is recorded', async () => {
    const boss = await staffClient();
    await put(boss, '/v1/admin/emails/welcome/switch', { enabled: true });
    await stale();
    const w = { subject: 'Hi', body: 'Hello {{first_name}}, welcome.', buttonLabel: 'Go' };
    const tries = [post(boss, '/v1/admin/banners', banner()), put(boss, '/v1/admin/emails/welcome', w), put(boss, '/v1/admin/emails/welcome/switch', { enabled: false }), boss.req({ method: 'DELETE', url: '/v1/admin/emails/welcome' }), post(boss, '/v1/admin/announcements', news({ expected: 1 }))];
    for (const r of await Promise.all(tries)) expect(r.json().error.code).toBe('STEP_UP_REQUIRED');
    expect((await db.select().from(staffActions)).map((a) => a.action)).toEqual(['email.on']);
  });
});

describe('email wording', () => {
  it('every built-in email fills in completely and passes its own rules', async () => {
    const boss = await staffClient();
    for (const key of TEMPLATE_KEYS) {
      const email = compose(key, wordingOf(key), sampleVars(key));
      expect(`${email.subject} ${email.lines.join(' ')}`, key).not.toMatch(/[{}]|undefined/);
      const { subject, body, buttonLabel } = wordingOf(key);
      const r = await post(boss, `/v1/admin/emails/${key}/preview`, { subject, body, buttonLabel });
      expect(r.statusCode, key).toBe(200);
      expect(r.json().html.includes('Unsubscribe'), key).toBe(Boolean(templateOf(key).tip));
    }
  });

  it('uses the new wording, escapes what customers typed, and can go back', async () => {
    const boss = await staffClient();
    const c = await customer('ada@shop.test');
    await pool.query(`update organizations set name = '<b>{{plan}}</b>' where id = $1`, [c.orgId]);
    const saved = await put(boss, '/v1/admin/emails/trial_started', { subject: 'Enjoy {{plan}}', body: '{{workspace}} has it until {{date}}.', buttonLabel: 'Look' });
    expect(saved.json().emails.find((e: { key: string }) => e.key === 'trial_started')).toMatchObject({ edited: true, subject: 'Enjoy {{plan}}' });
    const trial = { plan: 'plus', kind: 'trial', endsAt: when(5), reason: 'Demo at the summit' };
    await post(boss, `/v1/admin/customers/${c.orgId}/plan`, trial);
    await mailIdle();
    expect(mail[0]).toMatchObject({ to: ['ada@shop.test'], subject: 'Enjoy Fortis Plus', reply_to: 'hello@fortiswatchdog.com' });
    expect(mail[0]!.html).toContain('&lt;b&gt;{{plan}}&lt;/b&gt; has it until');
    expect(mail[0]!.html).not.toContain('<b>');
    await boss.req({ method: 'DELETE', url: '/v1/admin/emails/trial_started' });
    await clear();
    await post(boss, `/v1/admin/customers/${c.orgId}/plan`, trial);
    await mailIdle();
    expect(mail[0]!.subject).toBe('Your Fortis Plus trial has started');
  });

  it('refuses unknown details, missing important ones and broken subjects', async () => {
    const boss = await staffClient();
    const good = { subject: 'Receipt', body: '{{plan_dates}} {{amount}} {{reference}}', buttonLabel: 'See' };
    const code = async (w: object) => { const r = await put(boss, '/v1/admin/emails/receipt', { ...good, ...w }); return r.statusCode === 200 ? 'ok' : r.json().error.code; };
    expect(await code({ body: `${good.body} {{password}}` })).toBe('UNKNOWN_DETAIL');
    expect(await code({ subject: '{{amount}} {{reference}}', body: '{{plan_dates}} {{amount}} only' })).toBe('MISSING_DETAIL');
    expect(await code({ subject: 'Two\nlines' })).not.toBe('ok');
    expect(await code({})).toBe('ok');
    expect((await put(boss, '/v1/admin/emails/nope', good)).statusCode).toBe(400);
    expect((await put(boss, '/v1/admin/emails/receipt/switch', { enabled: false })).json().error.code).toBe('ALWAYS_ON');
  });

  it('sends a test only to the person asking', async () => {
    const boss = await staffClient();
    await customer('ada@shop.test');
    const { subject, body, buttonLabel } = wordingOf('quiet');
    expect((await post(boss, '/v1/admin/emails/quiet/test', { subject, body, buttonLabel, to: 'ada@shop.test' })).json()).toEqual({ sentTo: 'boss@fortis.test' });
    expect(mail.map((m) => [m.to, m.subject])).toEqual([[['boss@fortis.test'], '[Test] PayWave has no scans since 18 Jan 2027']]);
  });
});

describe('automatic emails', () => {
  const on = async (boss: Client, ...keys: string[]) => { for (const k of keys) await put(boss, `/v1/admin/emails/${k}/switch`, { enabled: true }); };

  it('send nothing until they are switched on', async () => {
    await staffClient();
    await customer('new@shop.test', { joined: 5 });
    expect(await runDueNews()).toEqual({ firstScan: 0, quiet: 0, announcements: 0 });
    expect(mail).toEqual([]);
  });

  it('welcomes someone once, when they confirm their email', async () => {
    await on(await staffClient(), 'welcome');
    const c = await signup(app, 'ada@shop.test', 'PayWave');
    await mailIdle();
    const token = mail[0]!.text.match(/#token=(\w+)/)![1]!;
    await clear();
    const verify = (t: string) => app.inject({ method: 'POST', url: '/v1/auth/verify-email', headers: { origin: ORIGIN }, payload: { token: t } });
    expect((await verify(token)).statusCode).toBe(200);
    await verify(token);
    await mailIdle();
    expect(mail.map((m) => m.subject)).toEqual(['Welcome to Fortis']);
    expect(mail[0]!.text).toContain('Hello Ada,');
    expect(c.userId).toBeTruthy();
  });

  it('remind about a first scan only when nothing has been run, once', async () => {
    await on(await staffClient(), 'first_scan');
    await customer('waiting@shop.test', { joined: 5 });
    await customer('fresh@shop.test', { joined: 1 });
    await customer('old@shop.test', { joined: 40 });
    await customer('unconfirmed@shop.test', { joined: 5, confirmed: false });
    const out = await customer('out@shop.test', { joined: 5 });
    await db.update(users).set({ newsOptOutAt: new Date() }).where(eq(users.id, out.userId));
    const busy = await customer('busy@shop.test', { joined: 5 });
    await projectWithKey(busy);
    await db.update(projectTokens).set({ lastUsedAt: new Date() });
    expect((await runDueNews()).firstScan).toBe(1);
    expect((await runDueNews()).firstScan).toBe(0);
    expect(mail.map((m) => m.to)).toEqual([['waiting@shop.test']]);
    expect(mail[0]!.headers!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('notice a paying workspace that went quiet, once per quiet spell', async () => {
    await on(await staffClient(), 'quiet');
    const scanned = async (email: string, days: number, plan = 'core') => {
      const c = await customer(email, { plan, joined: 90 });
      const { projectId } = await projectWithKey(c);
      await db.insert(scans).values({ orgId: c.orgId, projectId, clientScanId: crypto.randomUUID(), trigger: 'ci', scope: 'full', cliVersion: '0.1.0', createdAt: ago(days) });
    };
    await scanned('quiet@shop.test', 35);
    await scanned('active@shop.test', 3);
    await scanned('gone@shop.test', 80);
    // On Free, later scans stay on their machine, so we can't say they stopped.
    await scanned('free@shop.test', 35, 'free');
    expect((await runDueNews()).quiet).toBe(1);
    expect((await runDueNews()).quiet).toBe(0);
    expect(mail.map((m) => m.to)).toEqual([['quiet@shop.test']]);
  });

  it('try again tomorrow when the allowance is used up, and step over a bad address', async () => {
    await on(await staffClient(), 'first_scan');
    await customer('a@shop.test', { joined: 6 });
    await customer('b@shop.test', { joined: 5 });
    answer = () => error(429, 'daily_quota_exceeded');
    expect((await runDueNews()).firstScan).toBe(0);
    expect(calls).toBe(1);
    answer = (_u, b) => ((b as Mail).to[0] === 'a@shop.test' ? error(422, 'validation_error') : null);
    expect((await runDueNews()).firstScan).toBe(1);
    expect(mail.map((m) => m.to)).toEqual([['b@shop.test']]);
  });
});

describe('announcements', () => {
  const people = async () => {
    const boss = await staffClient();
    const a = await customer('a@shop.test', { plan: 'plus' });
    const b = await customer('b@shop.test');
    await customer('c@shop.test', { confirmed: false });
    const dev = await customer('dev@shop.test', { plan: 'core' });
    await db.insert(memberships).values({ orgId: a.orgId, userId: dev.userId, role: 'developer' });
    return { boss, a, b, dev };
  };
  const counted = async (c: Client, q: string) => (await get(c, `/v1/admin/announcements/audience?${q}`)).json();

  it('counts a group before sending: news skips unconfirmed and unsubscribed people', async () => {
    const { boss, b } = await people();
    await db.update(users).set({ newsOptOutAt: new Date() }).where(eq(users.id, b.userId));
    expect(await counted(boss, 'kind=news&audience=everyone&people=owners')).toEqual({ recipients: 3, unsubscribed: 1, unconfirmed: 1 });
    expect(await counted(boss, 'kind=service&audience=everyone&people=owners')).toEqual({ recipients: 5, unsubscribed: 0, unconfirmed: 0 });
    expect((await counted(boss, 'kind=news&audience=plus&people=owners')).recipients).toBe(1);
    expect((await counted(boss, 'kind=news&audience=plus&people=all')).recipients).toBe(2);
  });

  it('sends once to each person, one address per email, with a way out', async () => {
    const { boss } = await people();
    const r = await post(boss, '/v1/admin/announcements', news({ expected: 4, buttonLabel: 'Read more', buttonUrl: 'https://www.fortiswatchdog.com' }));
    expect(r.statusCode).toBe(200);
    expect(r.json().announcements[0]).toMatchObject({ state: 'sending', total: 4 });
    await mailIdle();
    expect(batches).toHaveLength(1);
    expect(batches[0]!.mails.map((m) => m.to[0]).sort()).toEqual(['a@shop.test', 'b@shop.test', 'boss@fortis.test', 'dev@shop.test']);
    expect(batches[0]!.mails.every((m) => m.to.length === 1 && m.subject === 'Hello Ada' && m.text.includes('/unsubscribe#token='))).toBe(true);
    expect((await get(boss, '/v1/admin/announcements')).json().announcements[0]).toMatchObject({ state: 'sent', sent: 4, failed: 0 });
    // The same message again straight away is a double click.
    expect((await post(boss, '/v1/admin/announcements', news({ expected: 4 }))).json().error.code).toBe('SENT_ALREADY');
  });

  it('stops when the number of people is not the one shown', async () => {
    const { boss } = await people();
    expect((await post(boss, '/v1/admin/announcements', news({ expected: 9 }))).json().error.code).toBe('GROUP_CHANGED');
    expect((await post(boss, '/v1/admin/announcements', news({ expected: 1, audience: 'enterprise' }))).json().error.code).toBe('NO_RECIPIENTS');
    expect(await db.select().from(announcements)).toEqual([]);
    await mailIdle();
    expect(batches).toEqual([]);
  });

  it('carries on after the allowance runs out, leaving out anyone who unsubscribed meanwhile', async () => {
    const { boss, b } = await people();
    answer = () => error(429, 'daily_quota_exceeded');
    await post(boss, '/v1/admin/announcements', news({ expected: 4 }));
    await mailIdle();
    const [stopped] = (await get(boss, '/v1/admin/announcements')).json().announcements;
    expect(stopped).toMatchObject({ state: 'stopped', sent: 0 });
    expect(stopped.error).toContain('allowance');
    answer = null;
    await db.update(users).set({ newsOptOutAt: new Date() }).where(eq(users.id, b.userId));
    expect((await runDueNews()).announcements).toBe(1);
    expect(batches[0]!.mails.map((m) => m.to[0])).not.toContain('b@shop.test');
    expect((await get(boss, '/v1/admin/announcements')).json().announcements[0]).toMatchObject({ state: 'sent', sent: 3, skipped: 1 });
    expect((await post(boss, `/v1/admin/announcements/${stopped.id}/resume`)).statusCode).toBe(409);
  });

  it('one bad address does not stop the others, and two senders never overlap', async () => {
    const { boss } = await people();
    answer = (url, b) => (url.endsWith('/batch') || (b as Mail).to?.[0] === 'a@shop.test' ? error(422, 'validation_error') : null);
    await post(boss, '/v1/admin/announcements', news({ expected: 4 }));
    await Promise.all([runDueNews(), runDueNews(), mailIdle()]);
    await mailIdle();
    expect(mail.map((m) => m.to[0]).sort()).toEqual(['b@shop.test', 'boss@fortis.test', 'dev@shop.test']);
    expect((await get(boss, '/v1/admin/announcements')).json().announcements[0]).toMatchObject({ state: 'sent', sent: 3, failed: 1 });
  });

  it('sends more than one batch, each with its own key, and waits out a short limit', async () => {
    const boss = await staffClient();
    await db.execute(sql`with o as (select id from organizations limit 1), u as (insert into users (email, name, password_hash, email_verified_at) select 'p' || n || '@shop.test', 'Person ' || n, 'x', now() from generate_series(1, 150) n returning id) insert into memberships (org_id, user_id, role) select o.id, u.id, 'owner' from o, u`);
    answer = (_u, _b, n) => (n === 1 ? error(429, 'rate_limit_exceeded') : null);
    await post(boss, '/v1/admin/announcements', news({ expected: 151 }));
    await mailIdle();
    expect(batches.map((b) => b.mails.length)).toEqual([100, 51]);
    expect(new Set(batches.map((b) => b.key)).size).toBe(2);
    expect((await db.select().from(announcementRecipients)).every((r) => r.status === 'sent')).toBe(true);
  });
});

describe('unsubscribing', () => {
  it('works from the page and from a mail app, without signing in, and keeps service emails', async () => {
    const boss = await staffClient();
    const c = await customer('ada@shop.test');
    const { page, oneClick } = unsubscribeLinks(c.userId);
    const token = page.split('#token=')[1]!;
    const bad = await app.inject({ method: 'POST', url: '/v1/email/unsubscribe', payload: { token: `${boss.userId}.${token.split('.')[1]}` } });
    expect(bad.statusCode).toBe(400);
    const path = oneClick.slice(oneClick.indexOf('/v1/'));
    const r = await app.inject({ method: 'POST', url: path, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'List-Unsubscribe=One-Click' });
    expect(r.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/email/unsubscribe', payload: { token } })).statusCode).toBe(200);
    const [row] = await db.select({ at: users.newsOptOutAt }).from(users).where(eq(users.id, c.userId));
    expect(row!.at).not.toBeNull();
    // A trial reminder isn't news: it still arrives.
    await post(boss, `/v1/admin/customers/${c.orgId}/plan`, { plan: 'plus', kind: 'trial', endsAt: when(2), notify: false, reason: 'Demo at the summit' });
    await runDueGrants();
    await mailIdle();
    expect(mail.map((m) => m.subject)[0]).toMatch(/trial ends on/);
  });
});
