import { and, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';

import { db } from '../db/client';
import { organizations, planGrants } from '../db/schema';
import { day, loadSubscription, log, planName } from './billing';
import { notifyOwnersWith } from './templates';

/* Plans given by Fortis with an end date: a reminder three days before, then the workspace moves to Free. */

const REMIND_BEFORE_MS = 3 * 86_400_000;

type Report = { reminded: string[]; ended: string[] };

/** Called daily with the billing run. */
export async function runDueGrants(now = new Date()): Promise<Report> {
  const report: Report = { reminded: [], ended: [] };
  const due = await db
    .select()
    .from(planGrants)
    .where(and(sql`not exists (select 1 from ${organizations} where ${organizations.id} = ${planGrants.orgId} and ${organizations.suspendedAt} is not null)`, isNotNull(planGrants.endsAt), lte(planGrants.endsAt, new Date(now.getTime() + REMIND_BEFORE_MS))))
    .limit(200);
  for (const g of due) {
    try {
      if (g.endsAt! > now) {
        if (g.reminderSentAt) continue;
        const [claimed] = await db.update(planGrants).set({ reminderSentAt: now }).where(and(eq(planGrants.orgId, g.orgId), isNull(planGrants.reminderSentAt))).returning({ orgId: planGrants.orgId });
        if (!claimed) continue;
        notifyOwnersWith(g.orgId, g.kind === 'trial' ? 'trial_ending' : 'plan_ending', { plan: planName(g.plan), date: day(g.endsAt!) });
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
      if (g.kind === 'trial') notifyOwnersWith(g.orgId, 'trial_ended', { plan: planName(g.plan) });
      else notifyOwnersWith(g.orgId, 'plan_ended', { plan: planName(g.plan), reason: `Your ${planName(g.plan)} plan has ended, so the workspace is on Fortis Free.` });
      report.ended.push(g.orgId);
    } catch (e) {
      console.error('plan grant run failed for', g.orgId, e instanceof Error ? e.message : e);
    }
  }
  return report;
}
