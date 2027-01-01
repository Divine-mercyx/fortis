import { and, count, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { PLANS, PLAN_IDS, isPlanId } from '@fortis/shared';

import { env } from '../config/env';
import { db } from '../db/client';
import { billingPayments, billingSubscriptions, customerNotes, emailTokens, invoices, loginChallenges, memberships, organizations, planGrants, sessions, staff, staffActions, users } from '../db/schema';
import { sendTwoFactorOff, sendVerification } from '../lib/account-email';
import { day, loadGrant, loadSubscription, log, notifyOwners, planName, refundedKobo, settingsUrl } from '../lib/billing';
import { carriedDiscount, takeOff } from '../lib/discounts';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { staffInvoice } from '../lib/invoices';
import { sendEmail, track } from '../lib/mail';
import { refundsOf } from '../lib/refunds';
import { claimStepUp, isStaffUser, recordStaff, requireStaff, staffAccess, STAFF_ROLES } from '../lib/staff';
import { notifyOwnersWith } from '../lib/templates';
import { parse } from '../lib/validate';
import { requireUser } from '../plugins/auth';
import { checkSecondFactor, loadUser } from './two-factor.routes';

/*
 * The Fortis admin area: customers, their plans and payments. Every route goes through requireStaff, and every
 * change is written to staff_actions in the same transaction. Staff see how many findings a customer has, never
 * what they are, and never a saved card's authorization.
 */

const DAY = 86_400_000;
const PAGE = 25;
const STATES = ['paying', 'ending', 'past_due', 'trial', 'agreement', 'free', 'suspended'] as const;
type State = (typeof STATES)[number];

const orgParams = z.object({ orgId: z.string().uuid() });
const memberParams = orgParams.extend({ userId: z.string().uuid() });
const noteParams = orgParams.extend({ noteId: z.string().uuid() });
const reason = z.string().trim().min(5, 'Say why, in a few words').max(500);
const listQuery = z.object({
  q: z.string().trim().max(120).default(''),
  plan: z.enum(PLAN_IDS).optional(),
  state: z.enum(STATES).optional(),
  /** Plans that end or renew within this many days. */
  within: z.coerce.number().int().min(1).max(90).optional(),
  sort: z.enum(['newest', 'ends', 'paid', 'name', 'scan']).default('newest'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
const pageQuery = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) });
const detailsBody = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  billingEmail: z.string().trim().toLowerCase().email().max(254).optional(),
  reason,
});
const memberBody = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().toLowerCase().email().max(254).optional(),
  reason,
});
const endDate = z.coerce.date().refine((d) => d.getTime() > Date.now(), 'Choose a date in the future').refine((d) => d.getTime() < Date.now() + 731 * DAY, 'Choose a date within two years');
const planBody = z
  .object({
    plan: z.enum(PLAN_IDS),
    /** 'trial': free until a date, and the owner can pay to keep it. 'agreement': paid for some other way. */
    kind: z.enum(['trial', 'agreement']).default('agreement'),
    endsAt: endDate.nullish(),
    /** The workspace pays online now. A plan set by hand replaces that, so staff must say they mean it. */
    stopPayments: z.boolean().default(false),
    notify: z.boolean().default(true),
    reason,
  })
  .refine((b) => b.plan === 'free' || b.kind !== 'trial' || b.endsAt, { message: 'A trial needs an end date', path: ['endsAt'] });
const extendBody = z.object({ until: endDate, notify: z.boolean().default(true), reason });
const suspendBody = z.object({
  /** What the customer reads when they sign in, and in the email. */
  note: z.string().trim().max(300).default(''),
  notify: z.boolean().default(true),
  reason,
});
const reopenBody = z.object({
  /** Moves the end of their plan later by the time they couldn't use it. */
  giveBack: z.boolean().default(true),
  notify: z.boolean().default(true),
  reason,
});
const reasonBody = z.object({ reason });
const noteBody = z.object({ body: z.string().trim().min(1).max(4000) });
const staffBody = z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(STAFF_ROLES) });
const stepUpBody = z.object({ code: z.string().trim().min(6).max(20) });

/** One row per workspace, with where its plan stands. Every list, count and total reads from this. */
const customers = sql`(
  select o.id, o.name, o.slug, o.plan, o.created_at,
    case
      when o.suspended_at is not null then 'suspended'
      when s.status = 'past_due' then 'past_due'
      when s.status = 'active' and s.cancel_at_period_end then 'ending'
      when s.status = 'active' then 'paying'
      when o.plan = 'free' then 'free'
      when g.kind = 'trial' then 'trial'
      else 'agreement'
    end as state,
    case when s.status in ('active', 'past_due') then s.current_period_end when o.plan <> 'free' then g.ends_at end as ends_at,
    (s.status = 'active' and s."authorization" is not null and not s.cancel_at_period_end and o.suspended_at is null) as auto_renews,
    coalesce(s.next_plan, s.plan) as billed_plan,
    coalesce(p.times, 0)::int as times_paid, (coalesce(p.total, 0) - coalesce(r.back, 0))::bigint as total_paid, p.last_paid,
    w.name as owner_name, w.email as owner_email,
    (select max(sc.created_at) from scans sc where sc.org_id = o.id) as last_scan
  from organizations o
  left join billing_subscriptions s on s.org_id = o.id
  left join plan_grants g on g.org_id = o.id
  left join (select org_id, count(*) as times, sum(amount_kobo) as total, max(paid_at) as last_paid from billing_payments where status = 'success' group by org_id) p on p.org_id = o.id
  left join (select org_id, sum(amount_kobo) as back from billing_refunds where status <> 'failed' group by org_id) r on r.org_id = o.id
  left join lateral (select u.name, u.email from memberships m join users u on u.id = m.user_id where m.org_id = o.id and m.role = 'owner' order by m.created_at, u.id limit 1) w on true
) c`;

type Raw = {
  id: string; name: string; slug: string; plan: string; created_at: string; state: State; ends_at: string | null; auto_renews: boolean | null;
  times_paid: number; total_paid: string; last_paid: string | null; owner_name: string | null; owner_email: string | null; last_scan: string | null;
};
const iso = (v: string | Date | null) => (v ? new Date(v).toISOString() : null);
const present = (r: Raw) => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  plan: r.plan,
  state: r.state,
  endsAt: iso(r.ends_at),
  autoRenews: Boolean(r.auto_renews),
  timesPaid: r.times_paid,
  totalPaidKobo: Number(r.total_paid),
  lastPaidAt: iso(r.last_paid),
  owner: r.owner_email ? { name: r.owner_name ?? r.owner_email, email: r.owner_email } : null,
  lastScanAt: iso(r.last_scan),
  createdAt: iso(r.created_at)!,
});

async function rows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  return (await db.execute(query)).rows as T[];
}

async function loadOrg(orgId: string) {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
  if (!org) throw notFound('Customer not found.');
  return org;
}

/** Someone in this workspace. Staff accounts are refused, so nobody on staff can get at a colleague's. */
async function loadPerson(orgId: string, userId: string) {
  const [person] = await db
    .select({ id: users.id, name: users.name, email: users.email, twoFactorAt: users.twoFactorEnabledAt })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)))
    .limit(1);
  if (!person) throw notFound('That person is not in this workspace.');
  if (await isStaffUser(userId)) throw forbidden("Fortis staff accounts can't be changed here.", 'STAFF_ACCOUNT');
  return person;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Everything staff see on a customer's page. */
export async function customerDetail(orgId: string) {
  const [summary] = await rows<Raw>(sql`select * from ${customers} where c.id = ${orgId}`);
  if (!summary) throw notFound('Customer not found.');
  const [sub, grant, members, projects, payments, refunds, orgInvoices, notes, activity, [org]] = await Promise.all([
    loadSubscription(orgId),
    loadGrant(orgId),
    db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: memberships.role,
        joinedAt: memberships.createdAt,
        verified: sql<boolean>`${users.emailVerifiedAt} is not null`,
        twoFactor: sql<boolean>`${users.twoFactorEnabledAt} is not null`,
        staffRole: staff.role,
        lastSeenAt: sql<string | null>`(select max(s.last_seen_at) from sessions s where s.user_id = ${users.id})`,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .leftJoin(staff, eq(staff.userId, users.id))
      .where(eq(memberships.orgId, orgId))
      .orderBy(sql`array_position(array['owner','admin','developer','viewer'], ${memberships.role})`, memberships.createdAt),
    rows<{ id: string; name: string; created_at: string; last_scan: string | null; scans: number; open: number }>(sql`
      select p.id, p.name, p.created_at,
        (select max(created_at) from scans where project_id = p.id) as last_scan,
        (select count(*)::int from scans where project_id = p.id) as scans,
        (select count(*)::int from findings where project_id = p.id and status = 'open') as open
      from projects p where p.org_id = ${orgId} order by p.created_at`),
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
        by: users.name,
      })
      .from(billingPayments)
      .leftJoin(users, eq(users.id, billingPayments.createdBy))
      .where(eq(billingPayments.orgId, orgId))
      .orderBy(desc(billingPayments.createdAt))
      .limit(200),
    refundsOf(orgId),
    db.select().from(invoices).where(eq(invoices.orgId, orgId)).orderBy(desc(invoices.seq)).limit(100),
    db.select().from(customerNotes).where(eq(customerNotes.orgId, orgId)).orderBy(desc(customerNotes.createdAt)).limit(100),
    db.select().from(staffActions).where(eq(staffActions.orgId, orgId)).orderBy(desc(staffActions.id)).limit(50),
    db.select({ at: organizations.suspendedAt, note: organizations.suspendedNote }).from(organizations).where(eq(organizations.id, orgId)),
  ]);
  const live = sub && sub.status !== 'ended' ? sub : null;
  const code = await carriedDiscount(sub);
  return {
    customer: present(summary),
    suspended: org!.at ? { at: org!.at, note: org!.note } : null,
    subscription: live
      ? {
          plan: live.plan,
          status: live.status,
          currentPeriodStart: live.currentPeriodStart,
          currentPeriodEnd: live.currentPeriodEnd,
          paidThrough: live.paidThrough,
          cancelAtPeriodEnd: live.cancelAtPeriodEnd,
          nextPlan: live.nextPlan,
          graceEndsAt: live.graceEndsAt,
          card: live.authorization ? { brand: live.cardBrand, last4: live.cardLast4, exp: live.cardExp } : null,
        }
      : null,
    billingEmail: sub?.billingEmail ?? null,
    grant: !live && summary.plan !== 'free' && grant ? { kind: grant.kind, endsAt: grant.endsAt, since: grant.createdAt } : null,
    members: members.map(({ staffRole, ...m }) => ({ ...m, lastSeenAt: iso(m.lastSeenAt), staff: Boolean(staffRole) || env.staffOwners.includes(m.email.toLowerCase()) })),
    projects: projects.map((p) => ({ id: p.id, name: p.name, createdAt: iso(p.created_at), lastScanAt: iso(p.last_scan), scans: p.scans, openFindings: p.open })),
    payments,
    refunds,
    invoices: orgInvoices.map(staffInvoice),
    discount: code ? { code: code.code, percentOff: code.percentOff, amountOffKobo: code.amountOffKobo, monthsLeft: sub!.discountMonthsLeft } : null,
    notes: notes.map((n) => ({ id: n.id, body: n.body, author: n.authorName, authorId: n.authorId, createdAt: n.createdAt })),
    activity: activity.map(presentAction),
  };
}

export async function adminRoutes(app: FastifyInstance) {
  // Customer details never stay in a browser or proxy cache.
  app.addHook('onSend', async (req, reply) => {
    if (req.url.startsWith('/v1/admin/')) reply.header('cache-control', 'no-store');
  });

  /** Proves the second factor again: opens the admin area for the day, and important changes for ten minutes. */
  app.post('/v1/admin/step-up', { config: { rateLimit: { max: env.AUTH_RATE_LIMIT_PER_MIN, timeWindow: '1 minute' } } }, async (req) => {
    const user = requireUser(req);
    const access = await staffAccess(user);
    if (!access) throw notFound('Route not found.');
    if (access.needs.length) throw forbidden('Confirm your email and turn on two-factor authentication to use the admin area.', 'STAFF_SETUP');
    const { code } = parse(stepUpBody, req.body);
    await claimStepUp(req.sessionId!);
    const full = await loadUser(user.id);
    if (!(await checkSecondFactor(db, full, code))) throw badRequest("That code didn't work. Each code works once, so wait for the next one if you just used it.", 'BAD_CODE');
    await db.update(sessions).set({ stepUpAt: new Date(), stepUpFailures: 0 }).where(eq(sessions.id, req.sessionId!));
    return { ok: true };
  });

  app.get('/v1/admin/overview', async (req) => {
    await requireStaff(req, 'view');
    const now = Date.now();
    const [plans, states, billed, signups, money, back, failed, weeks, attention] = await Promise.all([
      rows<{ plan: string; n: number }>(sql`select plan, count(*)::int as n from organizations group by plan`),
      rows<{ state: State; n: number }>(sql`select state, count(*)::int as n from ${customers} group by state`),
      rows<{ plan: string; discount_id: string | null; percent_off: number | null; amount_off_kobo: string | null; only: string | null }>(sql`
        select c.billed_plan as plan, d.id as discount_id, d.percent_off, d.amount_off_kobo, d.plan as only
        from ${customers} join billing_subscriptions s on s.org_id = c.id
        left join discount_codes d on d.id = s.discount_id and coalesce(s.discount_months_left, 1) > 0
        where c.state = 'paying'`),
      rows<{ now: number; before: number }>(sql`select count(*) filter (where created_at > now() - interval '30 days')::int as now, count(*) filter (where created_at between now() - interval '60 days' and now() - interval '30 days')::int as before from organizations`),
      rows<{ total: string; vat: string; n: number; before: string }>(sql`select coalesce(sum(amount_kobo) filter (where paid_at > now() - interval '30 days'), 0) as total, coalesce(sum(vat_kobo) filter (where paid_at > now() - interval '30 days'), 0) as vat, count(*) filter (where paid_at > now() - interval '30 days')::int as n, coalesce(sum(amount_kobo) filter (where paid_at between now() - interval '60 days' and now() - interval '30 days'), 0) as before from billing_payments where status = 'success'`),
      rows<{ now: string; before: string }>(sql`select coalesce(sum(amount_kobo) filter (where created_at > now() - interval '30 days'), 0) as now, coalesce(sum(amount_kobo) filter (where created_at between now() - interval '60 days' and now() - interval '30 days'), 0) as before from billing_refunds where status <> 'failed'`),
      rows<{ n: number }>(sql`select count(*)::int as n from billing_payments where status = 'failed' and created_at > now() - interval '30 days'`),
      rows<{ week: string; n: number }>(sql`
        select to_char(w, 'YYYY-MM-DD') as week, count(o.id)::int as n
        from generate_series(date_trunc('week', now()) - interval '11 weeks', date_trunc('week', now()), interval '1 week') w
        left join organizations o on o.created_at >= w and o.created_at < w + interval '1 week'
        group by w order by w`),
      // Late payments first, then what ends soonest and won't renew by itself.
      rows<Raw>(sql`select * from ${customers} where state = 'past_due' or (state not in ('free', 'suspended') and not coalesce(auto_renews, false) and ends_at <= now() + interval '14 days') order by (state <> 'past_due'), ends_at limit 8`),
    ]);
    const byState = Object.fromEntries(STATES.map((s) => [s, states.find((r) => r.state === s)?.n ?? 0])) as Record<State, number>;
    return {
      customers: plans.reduce((t, r) => t + r.n, 0),
      byPlan: Object.fromEntries(PLAN_IDS.map((p) => [p, plans.find((r) => r.plan === p)?.n ?? 0])),
      byState,
      /** What active subscriptions bring in each month, before VAT. */
      monthlyKobo: billed.reduce((t, r) => {
        if (!isPlanId(r.plan)) return t;
        const list = PLANS[r.plan].monthlyPriceKobo ?? 0;
        return t + list - takeOff(list, r.plan, r.discount_id ? { id: r.discount_id, code: '', percentOff: r.percent_off, amountOffKobo: r.amount_off_kobo === null ? null : Number(r.amount_off_kobo), plan: r.only, months: null } : null);
      }, 0),
      signups: signups[0]!,
      received: { totalKobo: Number(money[0]!.total) - Number(back[0]!.now), refundedKobo: Number(back[0]!.now), vatKobo: Number(money[0]!.vat), payments: money[0]!.n, beforeKobo: Number(money[0]!.before) - Number(back[0]!.before) },
      failedPayments: failed[0]!.n,
      weeks,
      attention: attention.map(present),
      asOf: new Date(now).toISOString(),
    };
  });

  app.get('/v1/admin/customers', async (req) => {
    await requireStaff(req, 'view');
    const f = parse(listQuery, req.query);
    const like = `%${escapeLike(f.q)}%`;
    const where = and(
      f.q ? sql`(c.name ilike ${like} or c.slug ilike ${like} or exists (select 1 from memberships m join users u on u.id = m.user_id where m.org_id = c.id and (u.email ilike ${like} or u.name ilike ${like})))` : undefined,
      f.plan ? sql`c.plan = ${f.plan}` : undefined,
      f.state ? sql`c.state = ${f.state}` : undefined,
      f.within ? sql`c.ends_at <= now() + make_interval(days => ${f.within})` : undefined,
    ) ?? sql`true`;
    const order = { newest: sql`c.created_at desc`, ends: sql`c.ends_at asc nulls last`, paid: sql`c.total_paid desc`, name: sql`lower(c.name)`, scan: sql`c.last_scan desc nulls last` }[f.sort];
    const [list, total] = await Promise.all([
      rows<Raw>(sql`select * from ${customers} where ${where} order by ${order}, c.id limit ${PAGE} offset ${(f.page - 1) * PAGE}`),
      rows<{ n: number }>(sql`select count(*)::int as n from ${customers} where ${where}`),
    ]);
    return { customers: list.map(present), total: total[0]!.n, page: f.page, pageSize: PAGE };
  });

  app.get('/v1/admin/customers/:orgId', async (req) => {
    await requireStaff(req, 'view');
    return customerDetail(parse(orgParams, req.params).orgId);
  });

  app.patch('/v1/admin/customers/:orgId', async (req) => {
    const { orgId } = parse(orgParams, req.params);
    const input = parse(detailsBody, req.body);
    await requireStaff(req, 'details', { fresh: true });
    const org = await loadOrg(orgId);
    const sub = await loadSubscription(orgId);
    const meta: Record<string, unknown> = {};
    if (input.name && input.name !== org.name) meta.name = { from: org.name, to: input.name };
    if (input.billingEmail && input.billingEmail !== sub?.billingEmail) {
      if (!sub) throw conflict("This customer hasn't paid online yet, so there's no billing email to change.", 'NO_SUBSCRIPTION');
      meta.billingEmail = { from: sub.billingEmail, to: input.billingEmail };
    }
    if (!Object.keys(meta).length) throw badRequest('Nothing changed.', 'NO_CHANGE');
    await db.transaction(async (tx) => {
      if (meta.name) {
        await tx.update(organizations).set({ name: input.name! }).where(eq(organizations.id, orgId));
        await log(tx, orgId, 'org.renamed', { name: input.name, by: 'fortis' });
      }
      if (meta.billingEmail) await tx.update(billingSubscriptions).set({ billingEmail: input.billingEmail!, updatedAt: new Date() }).where(eq(billingSubscriptions.orgId, orgId));
      await recordStaff(tx, req, { action: 'customer.details', org: { id: orgId, name: input.name ?? org.name }, reason: input.reason, meta });
    });
    return customerDetail(orgId);
  });

  /**
   * Corrects someone's name or email. A new address could be used to reset the password, so it signs them out
   * everywhere, tells the old address, and needs confirming again. Staff accounts can't be edited here.
   */
  app.patch('/v1/admin/customers/:orgId/members/:userId', async (req) => {
    const { orgId, userId } = parse(memberParams, req.params);
    const input = parse(memberBody, req.body);
    await requireStaff(req, 'details', { fresh: true });
    const org = await loadOrg(orgId);
    const person = await loadPerson(orgId, userId);
    if (input.email && env.staffOwners.includes(input.email)) throw forbidden("That address belongs to Fortis staff.", 'STAFF_ACCOUNT');
    const meta: Record<string, unknown> = {};
    if (input.name && input.name !== person.name) meta.name = { from: person.name, to: input.name };
    const newEmail = input.email && input.email !== person.email.toLowerCase() ? input.email : null;
    if (newEmail) {
      const [taken] = await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${newEmail}`).limit(1);
      if (taken) throw conflict('Another account already uses that email.', 'EMAIL_TAKEN');
      meta.email = { from: person.email, to: newEmail };
    }
    if (!Object.keys(meta).length) throw badRequest('Nothing changed.', 'NO_CHANGE');
    await db.transaction(async (tx) => {
      await tx.update(users).set({ ...(input.name ? { name: input.name } : {}), ...(newEmail ? { email: newEmail, emailVerifiedAt: null } : {}) }).where(eq(users.id, userId));
      if (newEmail) {
        await tx.delete(sessions).where(eq(sessions.userId, userId));
        await tx.update(emailTokens).set({ usedAt: new Date() }).where(and(eq(emailTokens.userId, userId), isNull(emailTokens.usedAt)));
      }
      await log(tx, orgId, 'member.updated', { ...meta, by: 'fortis' });
      await recordStaff(tx, req, { action: 'person.details', org, reason: input.reason, meta: { person: person.email, ...meta } });
    });
    if (newEmail) {
      track(
        sendEmail([person.email], {
          subject: 'The email on your Fortis account was changed',
          lines: [`Fortis support changed the email on your account to ${newEmail}, and signed you out on every device.`, "If you didn't ask for this, email security@fortiswatchdog.com straight away."],
        }),
      );
      track(sendVerification({ id: userId, email: newEmail, name: input.name ?? person.name }));
    }
    return customerDetail(orgId);
  });

  /** Signs someone out on every device, such as after a lost laptop. Project keys keep working. */
  app.post('/v1/admin/customers/:orgId/members/:userId/sign-out', async (req) => {
    const { orgId, userId } = parse(memberParams, req.params);
    const input = parse(reasonBody, req.body);
    await requireStaff(req, 'details', { fresh: true });
    const org = await loadOrg(orgId);
    const person = await loadPerson(orgId, userId);
    await db.transaction(async (tx) => {
      const gone = await tx.delete(sessions).where(eq(sessions.userId, userId)).returning({ id: sessions.id });
      await tx.delete(loginChallenges).where(eq(loginChallenges.userId, userId));
      await log(tx, orgId, 'member.signed_out', { person: person.email, by: 'fortis' });
      await recordStaff(tx, req, { action: 'person.signed_out', org, reason: input.reason, meta: { person: person.email, devices: gone.length } });
    });
    return customerDetail(orgId);
  });

  /**
   * For a lost phone: emails the person a link that turns off their two-factor sign-in. Nothing changes until they
   * use it. Refused for a day after staff changed their email, so the two together can't hand over an account.
   */
  app.post('/v1/admin/customers/:orgId/members/:userId/lost-phone', async (req) => {
    const { orgId, userId } = parse(memberParams, req.params);
    const input = parse(reasonBody, req.body);
    await requireStaff(req, 'details', { fresh: true });
    const org = await loadOrg(orgId);
    const person = await loadPerson(orgId, userId);
    if (!person.twoFactorAt) throw conflict("This person doesn't have two-factor sign-in on.", 'TWO_FACTOR_OFF');
    if (!env.RESEND_API_KEY) throw new AppError(503, 'EMAIL_OFF', "Email isn't set up yet.");
    const [moved] = await db
      .select({ id: staffActions.id })
      .from(staffActions)
      .where(and(eq(staffActions.action, 'person.details'), sql`lower(${staffActions.meta}->'email'->>'to') = ${person.email.toLowerCase()}`, gt(staffActions.createdAt, new Date(Date.now() - DAY))))
      .limit(1);
    if (moved) throw conflict('Their email was changed by staff in the last 24 hours. Wait a day before sending this, so the old address has time to object.', 'EMAIL_JUST_CHANGED');
    if (!(await sendTwoFactorOff(person))) throw new AppError(429, 'TOO_MANY_EMAILS', "The email wasn't sent. If you already sent a few, try again in an hour.");
    await db.transaction(async (tx) => {
      await log(tx, orgId, 'member.two_factor_link', { person: person.email, by: 'fortis' });
      await recordStaff(tx, req, { action: 'person.lost_phone', org, reason: input.reason, meta: { person: person.email } });
    });
    return customerDetail(orgId);
  });

  /** Closes a workspace to its people and its keys. Nothing is deleted, and nothing is charged while it lasts. */
  app.post('/v1/admin/customers/:orgId/suspend', async (req) => {
    const { orgId } = parse(orgParams, req.params);
    const input = parse(suspendBody, req.body);
    await requireStaff(req, 'suspend', { fresh: true });
    const owners = await db.select({ id: memberships.userId }).from(memberships).where(and(eq(memberships.orgId, orgId), eq(memberships.role, 'owner')));
    for (const o of owners) if (await isStaffUser(o.id)) throw forbidden("A Fortis staff member owns this workspace, so it can't be suspended.", 'STAFF_ACCOUNT');
    const org = await db.transaction(async (tx) => {
      const [o] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!o) throw notFound('Customer not found.');
      if (o.suspendedAt) throw conflict('This workspace is already suspended.', 'SUSPENDED');
      await tx.update(organizations).set({ suspendedAt: new Date(), suspendedNote: input.note || null }).where(eq(organizations.id, orgId));
      await log(tx, orgId, 'org.suspended', { by: 'fortis' });
      await recordStaff(tx, req, { action: 'customer.suspended', org: o, reason: input.reason, meta: input.note ? { note: input.note } : {} });
      return o;
    });
    if (input.notify) {
      await notifyOwners(orgId, {
        subject: `${org.name} is suspended on Fortis`,
        lines: [`We've suspended the ${org.name} workspace, so nobody in it can use the dashboard or its project keys for now.`, ...(input.note ? [input.note] : []), "Nothing has been deleted, and you won't be charged while it's suspended. Reply to this email to sort it out."],
      });
    }
    return customerDetail(orgId);
  });

  app.post('/v1/admin/customers/:orgId/reopen', async (req) => {
    const { orgId } = parse(orgParams, req.params);
    const input = parse(reopenBody, req.body);
    await requireStaff(req, 'suspend', { fresh: true });
    const org = await db.transaction(async (tx) => {
      const [o] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!o) throw notFound('Customer not found.');
      if (!o.suspendedAt) throw conflict("This workspace isn't suspended.", 'NOT_SUSPENDED');
      const since = o.suspendedAt;
      const later = (d: Date | null) => (d && d > since ? new Date(d.getTime() + (Date.now() - since.getTime())) : d);
      let until: Date | null = null;
      if (input.giveBack) {
        const sub = await loadSubscription(orgId, tx);
        const live = sub && sub.status !== 'ended' ? sub : null;
        const grant = live || o.plan === 'free' ? null : await loadGrant(orgId, tx);
        if (live) {
          const end = later(live.currentPeriodEnd)!;
          if (end > live.currentPeriodEnd) until = end;
          await tx
            .update(billingSubscriptions)
            .set({ currentPeriodEnd: end, graceEndsAt: later(live.graceEndsAt), ...(until ? { paidThrough: live.paidThrough ?? live.currentPeriodEnd, reminderSentAt: null } : {}), updatedAt: new Date() })
            .where(eq(billingSubscriptions.orgId, orgId));
        } else if (grant?.endsAt && grant.endsAt > since) {
          until = later(grant.endsAt);
          await tx.update(planGrants).set({ endsAt: until, reminderSentAt: null }).where(eq(planGrants.orgId, orgId));
        }
      }
      await tx.update(organizations).set({ suspendedAt: null, suspendedNote: null }).where(eq(organizations.id, orgId));
      await log(tx, orgId, 'org.reopened', { by: 'fortis', ...(until ? { until: until.toISOString() } : {}) });
      await recordStaff(tx, req, { action: 'customer.reopened', org: o, reason: input.reason, meta: { since: since.toISOString(), ...(until ? { to: until.toISOString() } : {}) } });
      return { ...o, until };
    });
    if (input.notify) {
      await notifyOwners(orgId, {
        subject: `${org.name} is open again on Fortis`,
        lines: [`The ${org.name} workspace is open again. Everyone in it can sign in, and its project keys work.`, ...(org.until ? [`We've added the time you missed: your ${planName(org.plan)} plan now runs until ${day(org.until)}.`] : [])],
      });
    }
    return customerDetail(orgId);
  });

  /** Sets a plan by hand: a trial, a plan agreed directly, or back to Free. */
  app.post('/v1/admin/customers/:orgId/plan', async (req) => {
    const { orgId } = parse(orgParams, req.params);
    const input = parse(planBody, req.body);
    const { user } = await requireStaff(req, 'plans', { fresh: true });
    const endsAt = input.plan === 'free' ? null : (input.endsAt ?? null);
    const org = await db.transaction(async (tx) => {
      const [o] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!o) throw notFound('Customer not found.');
      const sub = await loadSubscription(orgId, tx);
      const live = sub && sub.status !== 'ended' ? sub : null;
      if (live && !input.stopPayments) throw conflict('This customer pays online. Setting a plan by hand stops their automatic payments.', 'PAYS_ONLINE');
      if (o.plan === 'free' && input.plan === 'free' && !live) throw conflict('This customer is already on Fortis Free.', 'SAME_PLAN');
      if (live) await tx.update(billingSubscriptions).set({ status: 'ended', cancelAtPeriodEnd: false, nextPlan: null, graceEndsAt: null, updatedAt: new Date() }).where(eq(billingSubscriptions.orgId, orgId));
      await tx.delete(planGrants).where(eq(planGrants.orgId, orgId));
      if (input.plan !== 'free') await tx.insert(planGrants).values({ orgId, plan: input.plan, kind: input.kind, endsAt, createdBy: user.id });
      await tx.update(organizations).set({ plan: input.plan }).where(eq(organizations.id, orgId));
      if (o.plan !== input.plan) await log(tx, orgId, 'plan.changed', { from: o.plan, to: input.plan, by: 'fortis' });
      await recordStaff(tx, req, {
        action: input.plan !== 'free' && input.kind === 'trial' ? 'plan.trial' : 'plan.set',
        org: o,
        reason: input.reason,
        meta: { from: o.plan, to: input.plan, endsAt: endsAt?.toISOString() ?? null, ...(live ? { stoppedPayments: true, paidUntil: (live.paidThrough ?? live.currentPeriodEnd).toISOString() } : {}) },
      });
      return o;
    });
    if (input.notify) {
      const name = planName(input.plan);
      if (input.plan !== 'free' && input.kind === 'trial') notifyOwnersWith(orgId, 'trial_started', { plan: name, date: day(endsAt!) });
      else {
        await notifyOwners(orgId, {
          subject: `Your workspace is now on ${name}`,
          lines: [
            `${org.name} is now on ${name}${endsAt ? ` until ${day(endsAt)}` : ''}.`,
            input.plan === 'free' ? `Your findings, scans and history are all kept. Choose a plan any time in Settings: ${settingsUrl()}` : 'Questions about your plan? Reply to this email.',
          ],
        });
      }
    }
    return customerDetail(orgId);
  });

  /** Moves the end of a plan later, for free. A customer who pays online is charged on the new date instead. */
  app.post('/v1/admin/customers/:orgId/extend', async (req) => {
    const { orgId } = parse(orgParams, req.params);
    const input = parse(extendBody, req.body);
    await requireStaff(req, 'plans', { fresh: true });
    const org = await db.transaction(async (tx) => {
      const [o] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update').limit(1);
      if (!o) throw notFound('Customer not found.');
      const sub = await loadSubscription(orgId, tx);
      const live = sub && sub.status !== 'ended' ? sub : null;
      const grant = live || o.plan === 'free' ? null : await loadGrant(orgId, tx);
      const from = live?.currentPeriodEnd ?? grant?.endsAt;
      if (!from) throw conflict('This plan has no end date to move.', 'NO_END_DATE');
      if (input.until <= from) throw badRequest(`Choose a date after ${day(from)}.`, 'NOT_LATER');
      if (live) {
        await tx
          .update(billingSubscriptions)
          .set({ currentPeriodEnd: input.until, paidThrough: live.paidThrough ?? live.currentPeriodEnd, status: 'active', graceEndsAt: null, failedAttempts: 0, lastAttemptAt: null, reminderSentAt: null, updatedAt: new Date() })
          .where(eq(billingSubscriptions.orgId, orgId));
      } else {
        await tx.update(planGrants).set({ endsAt: input.until, reminderSentAt: null }).where(eq(planGrants.orgId, orgId));
      }
      await log(tx, orgId, 'plan.extended', { plan: o.plan, until: input.until.toISOString(), by: 'fortis' });
      await recordStaff(tx, req, { action: 'plan.extended', org: o, reason: input.reason, meta: { plan: o.plan, from: from.toISOString(), to: input.until.toISOString() } });
      return o;
    });
    if (input.notify) {
      await notifyOwners(orgId, {
        subject: `Your ${planName(org.plan)} plan now runs until ${day(input.until)}`,
        lines: [`We've added time to your ${planName(org.plan)} plan at no cost. It now runs until ${day(input.until)}.`, `See your plan in Settings: ${settingsUrl()}`],
      });
    }
    return customerDetail(orgId);
  });

  app.post('/v1/admin/customers/:orgId/notes', async (req) => {
    const { orgId } = parse(orgParams, req.params);
    const { body } = parse(noteBody, req.body);
    const { user } = await requireStaff(req, 'notes');
    const org = await loadOrg(orgId);
    await db.transaction(async (tx) => {
      await tx.insert(customerNotes).values({ orgId, authorId: user.id, authorName: user.name, body });
      await recordStaff(tx, req, { action: 'note.added', org });
    });
    return customerDetail(orgId);
  });

  app.delete('/v1/admin/customers/:orgId/notes/:noteId', async (req) => {
    const { orgId, noteId } = parse(noteParams, req.params);
    const { user, role } = await requireStaff(req, 'notes');
    const org = await loadOrg(orgId);
    const [note] = await db.select().from(customerNotes).where(and(eq(customerNotes.id, noteId), eq(customerNotes.orgId, orgId))).limit(1);
    if (!note) throw notFound('Note not found.');
    if (note.authorId !== user.id && role !== 'owner') throw forbidden('Only the person who wrote a note, or an owner, can delete it.', 'STAFF_ROLE');
    await db.transaction(async (tx) => {
      await tx.delete(customerNotes).where(eq(customerNotes.id, noteId));
      await recordStaff(tx, req, { action: 'note.deleted', org, meta: { author: note.authorName } });
    });
    return customerDetail(orgId);
  });

  app.get('/v1/admin/activity', async (req) => {
    await requireStaff(req, 'view');
    const { page } = parse(pageQuery, req.query);
    const [list, [total]] = await Promise.all([
      db.select().from(staffActions).orderBy(desc(staffActions.id)).limit(PAGE).offset((page - 1) * PAGE),
      db.select({ n: count() }).from(staffActions),
    ]);
    return { actions: list.map(presentAction), total: total!.n, page, pageSize: PAGE };
  });

  /* ---------- who is on staff ---------- */

  async function listStaff() {
    const fields = { id: users.id, name: users.name, email: users.email, verified: sql<boolean>`${users.emailVerifiedAt} is not null`, twoFactor: sql<boolean>`${users.twoFactorEnabledAt} is not null`, role: staff.role, since: staff.createdAt };
    const listed = await db.select(fields).from(staff).innerJoin(users, eq(users.id, staff.userId)).orderBy(staff.createdAt);
    const fixed = env.staffOwners.length ? await db.select(fields).from(users).leftJoin(staff, eq(staff.userId, users.id)).where(inArray(sql`lower(${users.email})`, env.staffOwners)) : [];
    const ids = new Set(fixed.map((p) => p.id));
    // Owners named in STAFF_OWNERS can only be removed there.
    return { staff: [...fixed.map((p) => ({ ...p, role: 'owner', fixed: true })), ...listed.filter((p) => !ids.has(p.id)).map((p) => ({ ...p, fixed: false }))] };
  }

  app.get('/v1/admin/staff', async (req) => {
    await requireStaff(req, 'staff');
    return listStaff();
  });

  app.put('/v1/admin/staff', async (req) => {
    const input = parse(staffBody, req.body);
    const { user } = await requireStaff(req, 'staff', { fresh: true });
    const [person] = await db.select({ id: users.id, email: users.email }).from(users).where(sql`lower(${users.email}) = ${input.email}`).limit(1);
    if (!person) throw notFound('No Fortis account uses that email. Ask them to sign up first.');
    if (person.id === user.id || env.staffOwners.includes(person.email.toLowerCase())) throw conflict("That person's role is fixed.", 'STAFF_FIXED');
    await db.transaction(async (tx) => {
      await tx.insert(staff).values({ userId: person.id, role: input.role, addedBy: user.id }).onConflictDoUpdate({ target: staff.userId, set: { role: input.role } });
      await recordStaff(tx, req, { action: 'staff.set', meta: { person: person.email, role: input.role } });
    });
    return listStaff();
  });

  app.delete('/v1/admin/staff/:userId', async (req) => {
    const { userId } = parse(z.object({ userId: z.string().uuid() }), req.params);
    const { user } = await requireStaff(req, 'staff', { fresh: true });
    if (userId === user.id) throw conflict("You can't remove yourself.", 'STAFF_FIXED');
    const [person] = await db.select({ email: users.email }).from(staff).innerJoin(users, eq(users.id, staff.userId)).where(eq(staff.userId, userId)).limit(1);
    if (!person) throw notFound('That person is not on staff.');
    await db.transaction(async (tx) => {
      await tx.delete(staff).where(eq(staff.userId, userId));
      await recordStaff(tx, req, { action: 'staff.removed', meta: { person: person.email } });
    });
    return listStaff();
  });
}

const presentAction = (a: typeof staffActions.$inferSelect) => ({ id: a.id, by: a.staffEmail, action: a.action, orgId: a.orgId, orgName: a.orgName, reason: a.reason, meta: a.meta, createdAt: a.createdAt });
