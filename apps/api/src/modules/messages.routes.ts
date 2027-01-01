import { and, count, desc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { PLAN_IDS } from '@fortis/shared';

import { env } from '../config/env';
import { db } from '../db/client';
import { announcements, banners, emailSends, emailTemplates, users } from '../db/schema';
import { AppError, badRequest, conflict, notFound } from '../lib/errors';
import { emailHtml, MailError, sendEmail, type Email } from '../lib/mail';
import { announcementEmail, countGroup, insertRecipients, startDelivery, unsubscribeUser } from '../lib/news';
import { recordStaff, requireStaff } from '../lib/staff';
import { checkWording, compose, isOn, sampleVars, savedTemplate, TEMPLATE_KEYS, templateOf, wordingOf, type TemplateKey } from '../lib/templates';
import { parse } from '../lib/validate';
import { requireOrgRole } from '../plugins/auth';

/* What Fortis tells its customers: the dashboard banner, the wording of its emails, and announcements. */

const DAY = 86_400_000;
const AUDIENCES = ['everyone', ...PLAN_IDS] as const;
const idParams = z.object({ id: z.string().uuid() });

/** A full web address, or a page in the dashboard. Nothing that could run code or leave the site by surprise. */
const bannerLink = z.string().trim().max(500).regex(/^(https:\/\/[^\s]+|\/(?![/\\])[^\s]*)$/, 'Use a full https:// address, or a dashboard page such as /settings');
const bannerBody = z
  .object({
    kind: z.enum(['maintenance', 'problem', 'news']),
    title: z.string().trim().min(3, 'Write a title').max(80),
    body: z.string().trim().max(300).default(''),
    linkLabel: z.string().trim().max(40).nullish().transform((v) => v || null),
    linkUrl: bannerLink.nullish().or(z.literal('')).transform((v) => v || null),
    audience: z.enum(AUDIENCES),
    startsAt: z.coerce.date(),
    endsAt: z.coerce.date().nullish().transform((v) => v ?? null),
  })
  .refine((b) => Boolean(b.linkLabel) === Boolean(b.linkUrl), { message: 'A link needs both its text and its address', path: ['linkUrl'] })
  .refine((b) => !b.endsAt || (b.endsAt > b.startsAt && b.endsAt.getTime() > Date.now()), { message: 'The end must be in the future, and after the start', path: ['endsAt'] });

const line = (max: number) => z.string().trim().min(1, 'This can\'t be empty').max(max).refine((v) => !/[\r\n]/.test(v), 'Keep this on one line');
const wording = z.object({ subject: line(150), body: z.string().trim().min(10, 'Write a message').max(8000), buttonLabel: line(40).nullish().transform((v) => v ?? null) });
const switchBody = z.object({ enabled: z.boolean() });
const keyParams = z.object({ key: z.string().refine((k): k is TemplateKey => (TEMPLATE_KEYS as string[]).includes(k), 'Unknown email') });

const group = z.object({ kind: z.enum(['news', 'service']), audience: z.enum(AUDIENCES), people: z.enum(['owners', 'all']) });
const draftFields = z.object({
  kind: z.enum(['news', 'service']).default('news'),
  subject: line(150),
  body: z.string().trim().min(10, 'Write a message').max(8000),
  buttonLabel: z.string().trim().max(40).nullish().transform((v) => v || null),
  buttonUrl: z.string().trim().max(500).regex(/^https:\/\/[^\s]+$/, 'Use a full https:// address').nullish().or(z.literal('')).transform((v) => v || null),
});
const both = (d: { buttonLabel: string | null; buttonUrl: string | null }) => Boolean(d.buttonLabel) === Boolean(d.buttonUrl);
const needsBoth = { message: 'A button needs both its text and its address', path: ['buttonUrl'] };
const draft = draftFields.refine(both, needsBoth);
const announcementBody = draftFields.extend(group.shape).extend({ /** How many people the sender was shown, so a changed group is noticed. */ expected: z.number().int().min(1) }).refine(both, needsBoth);

const rendered = (email: Email) => ({ subject: email.subject, html: emailHtml(email) });
/** A test send waits for the result, so the sender knows whether it went out. */
async function sendTest(to: string, email: Email) {
  if (!env.RESEND_API_KEY) throw new AppError(503, 'EMAIL_OFF', "Email isn't set up yet. Add RESEND_API_KEY to the API.");
  try {
    await sendEmail([to], { ...email, subject: `[Test] ${email.subject}` });
  } catch (e) {
    throw new AppError(502, 'EMAIL_FAILED', e instanceof MailError && e.status === 429 ? "The day's email allowance with Resend is used up. Try again tomorrow." : "The test email didn't go out. Try again in a minute.");
  }
  return { sentTo: to };
}

export async function messageRoutes(app: FastifyInstance) {
  app.addHook('onSend', async (req, reply) => {
    if (req.url.startsWith('/v1/admin/')) reply.header('cache-control', 'no-store');
  });

  /* ---------- banner ---------- */

  /** What a workspace sees now: problems first, then maintenance, then news. */
  app.get('/v1/orgs/:orgId/banners', async (req) => {
    const { orgId } = parse(z.object({ orgId: z.string().uuid() }), req.params);
    const { org } = await requireOrgRole(req, orgId, 'viewer');
    const now = new Date();
    return {
      banners: await db
        .select({ id: banners.id, kind: banners.kind, title: banners.title, body: banners.body, linkLabel: banners.linkLabel, linkUrl: banners.linkUrl })
        .from(banners)
        .where(and(lte(banners.startsAt, now), or(isNull(banners.endsAt), gt(banners.endsAt, now)), or(eq(banners.audience, 'everyone'), eq(banners.audience, org.plan))))
        .orderBy(sql`array_position(array['problem','maintenance','news'], ${banners.kind})`, desc(banners.startsAt))
        .limit(3),
    };
  });

  const listBanners = async () => ({
    banners: await db
      .select({ id: banners.id, kind: banners.kind, title: banners.title, body: banners.body, linkLabel: banners.linkLabel, linkUrl: banners.linkUrl, audience: banners.audience, startsAt: banners.startsAt, endsAt: banners.endsAt, by: users.name })
      .from(banners)
      .leftJoin(users, eq(users.id, banners.createdBy))
      .orderBy(desc(banners.startsAt))
      .limit(50),
  });
  const loadBanner = async (id: string) => {
    const [b] = await db.select().from(banners).where(eq(banners.id, id)).limit(1);
    if (!b) throw notFound('Banner not found.');
    return b;
  };

  app.get('/v1/admin/banners', async (req) => {
    await requireStaff(req, 'banners');
    return listBanners();
  });

  app.post('/v1/admin/banners', async (req) => {
    const input = parse(bannerBody, req.body);
    const { user } = await requireStaff(req, 'banners', { fresh: true });
    await db.transaction(async (tx) => {
      await tx.insert(banners).values({ ...input, createdBy: user.id });
      await recordStaff(tx, req, { action: 'banner.added', meta: { title: input.title, audience: input.audience, startsAt: input.startsAt.toISOString(), endsAt: input.endsAt?.toISOString() ?? null } });
    });
    return listBanners();
  });

  app.put('/v1/admin/banners/:id', async (req) => {
    const { id } = parse(idParams, req.params);
    const input = parse(bannerBody, req.body);
    await requireStaff(req, 'banners', { fresh: true });
    const was = await loadBanner(id);
    if (was.endsAt && was.endsAt <= new Date()) throw conflict('This banner has ended. Add a new one.', 'BANNER_ENDED');
    await db.transaction(async (tx) => {
      await tx.update(banners).set(input).where(eq(banners.id, id));
      await recordStaff(tx, req, { action: 'banner.changed', meta: { title: input.title, audience: input.audience } });
    });
    return listBanners();
  });

  /** Takes a banner down. One that never showed is removed; one that did stays in the list as ended. */
  app.delete('/v1/admin/banners/:id', async (req) => {
    const { id } = parse(idParams, req.params);
    await requireStaff(req, 'banners', { fresh: true });
    const b = await loadBanner(id);
    const now = new Date();
    if (b.endsAt && b.endsAt <= now) throw conflict('This banner has already ended.', 'BANNER_ENDED');
    await db.transaction(async (tx) => {
      if (b.startsAt > now) await tx.delete(banners).where(eq(banners.id, id));
      else await tx.update(banners).set({ endsAt: now }).where(eq(banners.id, id));
      await recordStaff(tx, req, { action: 'banner.ended', meta: { title: b.title } });
    });
    return listBanners();
  });

  /* ---------- the emails Fortis sends by itself ---------- */

  const listEmails = async () => {
    const [saved, sends] = await Promise.all([
      db.select({ t: emailTemplates, by: users.name }).from(emailTemplates).leftJoin(users, eq(users.id, emailTemplates.updatedBy)),
      db.select({ template: emailSends.template, n: count() }).from(emailSends).where(gt(emailSends.sentAt, new Date(Date.now() - 30 * DAY))).groupBy(emailSends.template),
    ]);
    return {
      emails: TEMPLATE_KEYS.map((key) => {
        const t = templateOf(key);
        const row = saved.find((s) => s.t.key === key);
        const edited = Boolean(row && row.t.subject !== null);
        return {
          key,
          name: t.name,
          when: t.when,
          group: t.group,
          optional: Boolean(t.optional),
          tip: Boolean(t.tip),
          on: isOn(key, row?.t),
          edited,
          updatedAt: row?.t.updatedAt ?? null,
          updatedBy: row?.by ?? null,
          sent30: t.optional ? (sends.find((s) => s.template === key)?.n ?? 0) : null,
          ...wordingOf(key, row?.t),
          vars: Object.entries(t.vars).map(([name, v]) => ({ name, label: v.label, required: Boolean(t.required?.includes(name)) })),
        };
      }),
      ready: Boolean(env.RESEND_API_KEY),
    };
  };
  const draftEmail = (key: TemplateKey, body: unknown) => {
    const w = parse(wording, body);
    checkWording(Object.keys(templateOf(key).vars), templateOf(key).required ?? [], w);
    return w;
  };
  const sample = (key: TemplateKey, w: z.infer<typeof wording>) =>
    compose(key, w, sampleVars(key), templateOf(key).tip ? { unsubscribe: { page: `${env.WEB_URL.replace(/\/+$/, '')}/unsubscribe`, oneClick: `${env.WEB_URL.replace(/\/+$/, '')}/unsubscribe` } } : {});

  app.get('/v1/admin/emails', async (req) => {
    await requireStaff(req, 'emails');
    return listEmails();
  });

  app.put('/v1/admin/emails/:key', async (req) => {
    const { key } = parse(keyParams, req.params);
    const w = draftEmail(key, req.body);
    const { user } = await requireStaff(req, 'emails', { fresh: true });
    const before = wordingOf(key, await savedTemplate(key));
    const t = templateOf(key);
    const values = { subject: w.subject, body: w.body, buttonLabel: t.button ? w.buttonLabel : null, updatedBy: user.id, updatedAt: new Date() };
    await db.transaction(async (tx) => {
      await tx.insert(emailTemplates).values({ key, ...values }).onConflictDoUpdate({ target: emailTemplates.key, set: values });
      // The old wording is kept in the record, so a mistake can be put back.
      await recordStaff(tx, req, { action: 'email.changed', meta: { email: t.name, before } });
    });
    return listEmails();
  });

  /** Back to the wording Fortis came with. The on/off switch stays as it is. */
  app.delete('/v1/admin/emails/:key', async (req) => {
    const { key } = parse(keyParams, req.params);
    const { user } = await requireStaff(req, 'emails', { fresh: true });
    const before = wordingOf(key, await savedTemplate(key));
    await db.transaction(async (tx) => {
      await tx.update(emailTemplates).set({ subject: null, body: null, buttonLabel: null, updatedBy: user.id, updatedAt: new Date() }).where(eq(emailTemplates.key, key));
      await recordStaff(tx, req, { action: 'email.reset', meta: { email: templateOf(key).name, before } });
    });
    return listEmails();
  });

  app.put('/v1/admin/emails/:key/switch', async (req) => {
    const { key } = parse(keyParams, req.params);
    const { enabled } = parse(switchBody, req.body);
    const { user } = await requireStaff(req, 'emails', { fresh: true });
    if (!templateOf(key).optional) throw conflict("Customers rely on this email, so it can't be switched off.", 'ALWAYS_ON');
    await db.transaction(async (tx) => {
      await tx.insert(emailTemplates).values({ key, enabled, updatedBy: user.id }).onConflictDoUpdate({ target: emailTemplates.key, set: { enabled } });
      await recordStaff(tx, req, { action: enabled ? 'email.on' : 'email.off', meta: { email: templateOf(key).name } });
    });
    return listEmails();
  });

  app.post('/v1/admin/emails/:key/preview', async (req) => {
    await requireStaff(req, 'emails');
    const { key } = parse(keyParams, req.params);
    return rendered(sample(key, draftEmail(key, req.body)));
  });

  app.post('/v1/admin/emails/:key/test', async (req) => {
    const { user } = await requireStaff(req, 'emails');
    const { key } = parse(keyParams, req.params);
    return sendTest(user.email, sample(key, draftEmail(key, req.body)));
  });

  /* ---------- announcements ---------- */

  const listAnnouncements = async () => {
    const { rows } = await db.execute(sql`
      select a.id, a.kind, a.audience, a.people, a.subject, a.body, a.button_label, a.button_url, a.error, a.finished_at, a.created_by_email, a.created_at, (a.locked_until > now()) as sending,
        count(r.*)::int as total, count(*) filter (where r.status = 'sent')::int as sent, count(*) filter (where r.status = 'failed')::int as failed, count(*) filter (where r.status = 'skipped')::int as skipped
      from announcements a left join announcement_recipients r on r.announcement_id = a.id
      group by a.id order by a.created_at desc limit 50`);
    return {
      announcements: (rows as Record<string, unknown>[]).map((a) => ({
        id: a.id, kind: a.kind, audience: a.audience, people: a.people, subject: a.subject, body: a.body, buttonLabel: a.button_label, buttonUrl: a.button_url,
        error: a.error, state: a.finished_at ? 'sent' : a.sending ? 'sending' : 'stopped', total: a.total, sent: a.sent, failed: a.failed, skipped: a.skipped,
        by: a.created_by_email, createdAt: new Date(a.created_at as string).toISOString(),
      })),
      ready: Boolean(env.RESEND_API_KEY),
    };
  };
  const checkDraft = (d: { subject: string; body: string }) => checkWording(['first_name'], [], d);

  app.get('/v1/admin/announcements', async (req) => {
    await requireStaff(req, 'emails');
    return listAnnouncements();
  });

  app.get('/v1/admin/announcements/audience', async (req) => {
    await requireStaff(req, 'emails');
    return countGroup(parse(group, req.query));
  });

  app.post('/v1/admin/announcements/preview', async (req) => {
    const { user } = await requireStaff(req, 'emails');
    const d = parse(draft, req.body);
    checkDraft(d);
    return rendered(announcementEmail(d, user));
  });

  app.post('/v1/admin/announcements/test', async (req) => {
    const { user } = await requireStaff(req, 'emails');
    const d = parse(draft, req.body);
    checkDraft(d);
    return sendTest(user.email, announcementEmail(d, user));
  });

  /** Saves who it's for, then sends in the background. It can't be taken back, so it always needs a fresh code. */
  app.post('/v1/admin/announcements', async (req) => {
    const { expected, ...d } = parse(announcementBody, req.body);
    const { user } = await requireStaff(req, 'emails', { fresh: true });
    checkDraft(d);
    if (!env.RESEND_API_KEY) throw new AppError(503, 'EMAIL_OFF', "Email isn't set up yet. Add RESEND_API_KEY to the API.");
    const id = await db.transaction(async (tx) => {
      // One at a time, so a double click can't send the same message twice.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('fortis-announcement'))`);
      const [same] = await tx.select({ id: announcements.id }).from(announcements).where(and(eq(announcements.subject, d.subject), eq(announcements.body, d.body), eq(announcements.audience, d.audience), gt(announcements.createdAt, new Date(Date.now() - 10 * 60_000)))).limit(1);
      if (same) throw conflict('You sent this message a few minutes ago.', 'SENT_ALREADY');
      const [row] = await tx.insert(announcements).values({ ...d, createdBy: user.id, createdByEmail: user.email }).returning({ id: announcements.id });
      const added = (await tx.execute(insertRecipients(row!.id, d))).rowCount ?? 0;
      if (!added) throw badRequest('Nobody is in this group.', 'NO_RECIPIENTS');
      if (added !== expected) throw conflict(`This group changed: it now has ${added} ${added === 1 ? 'person' : 'people'}. Check the number and send again.`, 'GROUP_CHANGED');
      await recordStaff(tx, req, { action: 'announcement.sent', meta: { subject: d.subject, audience: d.audience, people: added } });
      return row!.id;
    });
    await startDelivery(id);
    return listAnnouncements();
  });

  /** Carries on with one that stopped, for example when the day's email allowance ran out. */
  app.post('/v1/admin/announcements/:id/resume', async (req) => {
    const { id } = parse(idParams, req.params);
    await requireStaff(req, 'emails', { fresh: true });
    const [a] = await db.select({ finishedAt: announcements.finishedAt }).from(announcements).where(eq(announcements.id, id)).limit(1);
    if (!a) throw notFound('Announcement not found.');
    if (a.finishedAt) throw conflict('This one has finished sending.', 'FINISHED');
    await startDelivery(id);
    return listAnnouncements();
  });

  /* ---------- unsubscribing ---------- */

  await app.register(async (open) => {
    // Mail apps send the one-click request as a form (RFC 8058). The signed token in the address is the proof.
    open.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, _body, done) => done(null, {}));
    open.post('/v1/email/unsubscribe', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
      const { token } = parse(z.object({ token: z.string().max(200) }), { ...(req.query as object), ...((req.body as object | null) ?? {}) });
      const userId = unsubscribeUser(token);
      const done = userId ? await db.update(users).set({ newsOptOutAt: sql`coalesce(${users.newsOptOutAt}, now())` }).where(eq(users.id, userId)).returning({ id: users.id }) : [];
      if (!done.length) throw badRequest("This link isn't complete. Write to hello@fortiswatchdog.com and we'll unsubscribe you.", 'BAD_LINK');
      return { ok: true };
    });
  });
}
