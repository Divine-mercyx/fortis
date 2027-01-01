import { createHash } from 'node:crypto';

import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import { env } from '../config/env';
import { db } from '../db/client';
import { announcementRecipients, announcements, emailSends, users } from '../db/schema';
import { BATCH, MailError, sendBatch, sendEmail, track, type Email } from './mail';
import { sign, signedBy } from './secret-box';
import { compose, fill, isOn, paragraphs, savedTemplate, wordingOf, type TemplateKey } from './templates';

/* Emails that aren't a reply to something the customer did: automatic tips, and announcements staff write. */

const DAY = 86_400_000;
export const firstNameOf = (name: string) => name.trim().split(/\s+/)[0] || 'there';
export const dayOf = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' });

/* ---------- unsubscribing ---------- */

const web = () => env.WEB_URL.replace(/\/+$/, '');
export function unsubscribeLinks(userId: string): NonNullable<Email['unsubscribe']> {
  const token = `${userId}.${sign('unsubscribe', userId)}`;
  // The page is for people and asks first. The other is called by mail apps, through the dashboard's own proxy.
  return { page: `${web()}/unsubscribe#token=${token}`, oneClick: `${web()}/api/v1/email/unsubscribe?token=${token}` };
}
export function unsubscribeUser(token: string): string | null {
  const [userId, proof, extra] = token.split('.');
  return userId && proof && extra === undefined && /^[0-9a-f-]{36}$/.test(userId) && signedBy('unsubscribe', userId, proof) ? userId : null;
}

/* ---------- automatic emails ---------- */

type Person = { id: string; email: string; name: string };

/** Sends an automatic email once per person and ref. False when it's switched off or already sent. */
async function sendOnce(key: TemplateKey, person: Person, vars: Record<string, string>, opts: { ref?: string; tip?: boolean } = {}): Promise<boolean> {
  if (!env.RESEND_API_KEY) return false;
  const saved = await savedTemplate(key);
  if (!isOn(key, saved)) return false;
  const [claimed] = await db.insert(emailSends).values({ template: key, userId: person.id, ref: opts.ref ?? '' }).onConflictDoNothing().returning({ id: emailSends.id });
  if (!claimed) return false;
  try {
    await sendEmail([person.email], compose(key, wordingOf(key, saved), { first_name: firstNameOf(person.name), ...vars }, opts.tip ? { unsubscribe: unsubscribeLinks(person.id) } : {}));
    return true;
  } catch (e) {
    // An address Resend won't take stays claimed, or it would hold up everyone after it each day.
    if (e instanceof MailError && !e.stops) return false;
    await db.delete(emailSends).where(eq(emailSends.id, claimed.id));
    throw e;
  }
}

/** When someone new confirms their email. People who joined long before this existed don't get a late welcome. */
export async function sendWelcome(userId: string) {
  const { rows } = await db.execute(sql`
    select u.id, u.email, u.name, o.name as workspace from users u
    join memberships m on m.user_id = u.id join organizations o on o.id = m.org_id
    where u.id = ${userId} and u.created_at > now() - interval '7 days' order by m.created_at limit 1`);
  const row = rows[0] as (Person & { workspace: string }) | undefined;
  if (row) await sendOnce('welcome', row, { workspace: row.workspace });
}

export type NewsReport = { firstScan: number; quiet: number; announcements: number };

/** Called daily with the billing run. */
export async function runDueNews(now = new Date()): Promise<NewsReport> {
  const report: NewsReport = { firstScan: 0, quiet: 0, announcements: 0 };
  if (!env.RESEND_API_KEY) return report;
  const reachable = sql`u.email_verified_at is not null and u.news_opt_out_at is null`;
  const t = now.toISOString();
  try {
    // On Free, scans stay on the customer's machine, so "no scan" alone proves nothing: the key must be unused too.
    const waiting = await db.execute(sql`
      select u.id, u.email, u.name, o.name as workspace from organizations o
      join memberships m on m.org_id = o.id and m.role = 'owner' join users u on u.id = m.user_id
      where o.suspended_at is null and o.created_at between ${t}::timestamptz - interval '14 days' and ${t}::timestamptz - interval '3 days' and ${reachable}
        and not exists (select 1 from scans s where s.org_id = o.id)
        and not exists (select 1 from project_tokens k where k.org_id = o.id and k.last_used_at is not null)
        and not exists (select 1 from email_sends e where e.user_id = u.id and e.template = 'first_scan')
      order by o.created_at limit 200`);
    for (const p of waiting.rows as (Person & { workspace: string })[]) if (await sendOnce('first_scan', p, { workspace: p.workspace }, { tip: true })) report.firstScan++;

    const silent = await db.execute(sql`
      select u.id, u.email, u.name, o.id as org_id, o.name as workspace, l.at from organizations o
      join lateral (select max(created_at) as at from scans s where s.org_id = o.id) l on true
      join memberships m on m.org_id = o.id and m.role = 'owner' join users u on u.id = m.user_id
      where o.suspended_at is null and o.plan <> 'free' and l.at between ${t}::timestamptz - interval '60 days' and ${t}::timestamptz - interval '30 days' and ${reachable}
        and not exists (select 1 from project_tokens k where k.org_id = o.id and k.last_used_at > ${t}::timestamptz - interval '30 days')
      order by l.at limit 200`);
    for (const p of silent.rows as (Person & { workspace: string; org_id: string; at: string })[]) {
      const at = new Date(p.at);
      if (await sendOnce('quiet', p, { workspace: p.workspace, last_scan: dayOf(at) }, { tip: true, ref: `${p.org_id}:${at.toISOString().slice(0, 10)}` })) report.quiet++;
    }
  } catch (e) {
    // Most likely the day's sending allowance is used up. Tomorrow's run picks up who's left.
    console.error('automatic emails stopped', e instanceof Error ? e.message : e);
  }
  const unfinished = await db.select({ id: announcements.id }).from(announcements).where(and(isNull(announcements.finishedAt), sql`${announcements.createdAt} > ${new Date(now.getTime() - 7 * DAY)}`)).orderBy(announcements.createdAt);
  for (const a of unfinished) {
    await deliver(a.id).catch((e) => console.error('announcement stopped', a.id, e instanceof Error ? e.message : e));
    report.announcements++;
  }
  return report;
}

/* ---------- announcements ---------- */

export type Group = { kind: 'news' | 'service'; audience: string; people: 'owners' | 'all' };

const members = (g: Group) => sql`
  select distinct u.id, (u.email_verified_at is not null) as confirmed, (u.news_opt_out_at is not null) as opted_out
  from users u join memberships m on m.user_id = u.id join organizations o on o.id = m.org_id
  where o.suspended_at is null and ${g.people === 'owners' ? sql`m.role = 'owner'` : sql`true`} and ${g.audience === 'everyone' ? sql`true` : sql`o.plan = ${g.audience}`}`;

/** Who an announcement would reach, and who it leaves out. */
export async function countGroup(g: Group) {
  const { rows } = await db.execute(sql`select count(*)::int as n, count(*) filter (where opted_out)::int as out, count(*) filter (where not confirmed and not opted_out)::int as unconfirmed from (${members(g)}) x`);
  const r = rows[0] as { n: number; out: number; unconfirmed: number };
  return g.kind === 'news' ? { recipients: r.n - r.out - r.unconfirmed, unsubscribed: r.out, unconfirmed: r.unconfirmed } : { recipients: r.n, unsubscribed: 0, unconfirmed: 0 };
}

export const insertRecipients = (announcementId: string, g: Group) =>
  sql`insert into announcement_recipients (announcement_id, user_id) select ${announcementId}::uuid, x.id from (${members(g)}) x where ${g.kind === 'news' ? sql`x.confirmed and not x.opted_out` : sql`true`}`;

type Draft = { kind: string; subject: string; body: string; buttonLabel: string | null; buttonUrl: string | null };
export function announcementEmail(a: Draft, person: { id: string; name: string }): Email {
  const vars = { first_name: firstNameOf(person.name) };
  return {
    subject: fill(a.subject, vars),
    lines: paragraphs(a.body).map((p) => fill(p, vars)),
    ...(a.buttonLabel && a.buttonUrl ? { button: { label: a.buttonLabel, url: a.buttonUrl } } : {}),
    ...(a.kind === 'news' ? { unsubscribe: unsubscribeLinks(person.id) } : {}),
  };
}

const LOCK_MS = 5 * 60_000;
const why = (e: unknown) =>
  e instanceof MailError && e.status === 429 ? "The day's email allowance with Resend is used up. The rest go out with tomorrow's run." : e instanceof MailError && e.stops && e.status < 500 ? 'Resend refused the API key. Check RESEND_API_KEY.' : "Couldn't reach Resend. The rest go out with tomorrow's run, or try again now.";

type Announcement = typeof announcements.$inferSelect;
/** Takes the announcement for one sender. Undefined when it's finished or another sender has it. */
async function claim(id: string): Promise<Announcement | undefined> {
  const [a] = await db
    .update(announcements)
    .set({ lockedUntil: new Date(Date.now() + LOCK_MS), error: null })
    .where(and(eq(announcements.id, id), isNull(announcements.finishedAt), or(isNull(announcements.lockedUntil), lt(announcements.lockedUntil, new Date()))))
    .returning();
  return a;
}

/** Sends to everyone still waiting. Safe to call again: it carries on where it stopped. */
export async function deliver(id: string): Promise<void> {
  const a = await claim(id);
  if (a) await run(a);
}
/** The same, in the background: returns once sending has started. */
export async function startDelivery(id: string): Promise<void> {
  const a = await claim(id);
  if (a) track(run(a));
}

async function run(a: Announcement): Promise<void> {
  const { id } = a;
  const mark = (ids: string[], status: 'sent' | 'failed' | 'skipped') =>
    ids.length ? db.update(announcementRecipients).set({ status }).where(and(eq(announcementRecipients.announcementId, id), inArray(announcementRecipients.userId, ids))) : null;
  try {
    for (;;) {
      const waiting = await db
        .select({ id: users.id, name: users.name, email: users.email, optedOut: users.newsOptOutAt })
        .from(announcementRecipients)
        .innerJoin(users, eq(users.id, announcementRecipients.userId))
        .where(and(eq(announcementRecipients.announcementId, id), eq(announcementRecipients.status, 'pending')))
        .orderBy(users.id)
        .limit(BATCH);
      if (!waiting.length) break;
      const left = a.kind === 'news' ? waiting.filter((p) => p.optedOut) : [];
      await mark(left.map((p) => p.id), 'skipped');
      const people = waiting.filter((p) => !left.includes(p));
      if (!people.length) continue;
      const ids = people.map((p) => p.id);
      try {
        await sendBatch(people.map((p) => ({ to: p.email, email: announcementEmail(a, p) })), createHash('sha256').update(`${id}:${ids.join()}`).digest('hex'));
        await mark(ids, 'sent');
      } catch (e) {
        if (!(e instanceof MailError) || e.stops) throw e;
        // One bad address spoils a whole batch: send these one by one so the rest still arrive.
        for (const p of people) {
          const sent = await sendEmail([p.email], announcementEmail(a, p)).catch((err) => {
            if (!(err instanceof MailError) || err.stops) throw err;
            return false;
          });
          await mark([p.id], sent ? 'sent' : 'failed');
        }
      }
      await db.update(announcements).set({ lockedUntil: new Date(Date.now() + LOCK_MS) }).where(eq(announcements.id, id));
    }
    await db.update(announcements).set({ finishedAt: new Date(), lockedUntil: null }).where(eq(announcements.id, id));
  } catch (e) {
    await db.update(announcements).set({ lockedUntil: null, error: why(e) }).where(eq(announcements.id, id));
    console.error('announcement stopped', id, e instanceof Error ? e.message : e);
  }
}
