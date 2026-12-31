import { and, eq, isNotNull, isNull, lte } from 'drizzle-orm';

import { db } from '../db/client';
import { organizations, planGrants } from '../db/schema';
import { day, loadSubscription, log, notifyOwners, planName, settingsUrl } from './billing';

/* Plans given by Fortis with an end date: a reminder three days before, then the workspace moves to Free. */

const REMIND_BEFORE_MS = 3 * 86_400_000;

type Report = { reminded: string[]; ended: string[] };

/** Called daily with the billing run. */
export async function runDueGrants(now = new Date()): Promise<Report> {
  const report: Report = { reminded: [], ended: [] };
  const due = await db
    .select()
    .from(planGrants)
    .where(and(isNotNull(planGrants.endsAt), lte(planGrants.endsAt, new Date(now.getTime() + REMIND_BEFORE_MS))))
    .limit(200);
  for (const g of due) {
    try {
      if (g.endsAt! > now) {
        if (g.reminderSentAt) continue;
        const [claimed] = await db.update(planGrants).set({ reminderSentAt: now }).where(and(eq(planGrants.orgId, g.orgId), isNull(planGrants.reminderSentAt))).returning({ orgId: planGrants.orgId });
        if (!claimed) continue;
        const what = g.kind === 'trial' ? `Your ${planName(g.plan)} trial` : `Your ${planName(g.plan)} plan`;
        await notifyOwners(g.orgId, {
          subject: `${what} ends on ${day(g.endsAt!)}`,
          lines: [
            `${what} ends on ${day(g.endsAt!)}. After that the workspace moves to Fortis Free. Your findings and history are kept.`,
            g.kind === 'trial' ? `To keep it, choose a plan in Settings: ${settingsUrl()}` : 'To keep it, reply to hello@fortiswatchdog.com.',
          ],
        });
        report.reminded.push(g.orgId);
        continue;
      }
      const ended = await db.transaction(async (tx) => {
        const [org] = await tx.select({ plan: organizations.plan }).from(organizations).where(eq(organizations.id, g.orgId)).for('update').limit(1);
        // Read again under the lock: staff may have extended it, or the owner may have just paid.
        const [gone] = await tx.delete(planGrants).where(and(eq(planGrants.orgId, g.orgId), lte(planGrants.endsAt, now))).returning({ orgId: planGrants.orgId });
        if (!gone || !org) return false;
        const sub = await loadSubscription(g.orgId, tx);
        if (sub && sub.status !== 'ended') return false;
        await tx.update(organizations).set({ plan: 'free' }).where(eq(organizations.id, g.orgId));
        if (org.plan !== 'free') await log(tx, g.orgId, 'plan.changed', { from: org.plan, to: 'free', by: 'fortis', reason: `${g.kind} ended` });
        return true;
      });
      if (!ended) continue;
      await notifyOwners(g.orgId, {
        subject: 'Your workspace is now on Fortis Free',
        lines: [`Your ${planName(g.plan)} ${g.kind === 'trial' ? 'trial' : 'plan'} has ended, so the workspace is on Fortis Free. Your findings, scans and history are all kept.`, `Choose a plan any time in Settings: ${settingsUrl()}`],
      });
      report.ended.push(g.orgId);
    } catch (e) {
      console.error('plan grant run failed for', g.orgId, e instanceof Error ? e.message : e);
    }
  }
  return report;
}
