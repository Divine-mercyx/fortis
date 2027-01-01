'use client';

import Link from 'next/link';

import { PLANS, type PlanId } from '@fortis/shared';

import { dateTime } from '@/lib/format';

import type { Customer, CustomerState, StaffAction } from './types';

export const day = (v: string | Date) => new Date(v).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
export const planName = (p: string) => (p in PLANS ? PLANS[p as PlanId].name : p);
export const shortPlan = (p: string) => planName(p).replace('Fortis ', '');
export const money = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: kobo % 100 ? 2 : 0 })}`;
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-NG')} ${n === 1 ? one : many}`;

export const STATE: Record<CustomerState, { label: string; cls: string }> = {
  paying: { label: 'Paying', cls: 'p-ok' },
  ending: { label: 'Cancelled', cls: 'p-high' },
  suspended: { label: 'Suspended', cls: 'p-high' },
  past_due: { label: 'Payment due', cls: 'p-critical' },
  trial: { label: 'Free trial', cls: 'p-medium' },
  agreement: { label: 'Set by Fortis', cls: 'p-mute' },
  free: { label: 'Free', cls: 'p-mute' },
};
export const StatePill = ({ state }: { state: CustomerState }) => <span className={`pill ${STATE[state].cls}`}>{STATE[state].label}</span>;
/** The plan as plain text, with a dot that deepens as the plan goes up. */
export const PlanTag = ({ plan }: { plan: string }) => <span className={`plan-tag plan-${plan}`}><i />{shortPlan(plan)}</span>;

const DAY = 86_400_000;
/** "in 5 days", "today", "3 days ago". */
export function away(at: string) {
  const n = Math.ceil((new Date(at).getTime() - Date.now()) / DAY);
  return n === 0 ? 'today' : n > 0 ? `in ${plural(n, 'day')}` : `${plural(-n, 'day')} ago`;
}
/** What happens on a plan's end date, and how soon. */
export function EndsAt({ c }: { c: Pick<Customer, 'endsAt' | 'state' | 'autoRenews'> }) {
  if (!c.endsAt) return <span className="muted">{c.state === 'agreement' ? 'No end date' : '–'}</span>;
  const soon = !c.autoRenews && new Date(c.endsAt).getTime() - Date.now() < 7 * DAY;
  const verb = c.state === 'past_due' ? 'Was due' : c.autoRenews || c.state === 'paying' ? 'Renews' : 'Ends';
  return (
    <span className="ends">
      {verb} {day(c.endsAt)}
      <small className={c.state === 'past_due' ? 'late' : soon ? 'soon' : ''}>{away(c.endsAt)}</small>
    </span>
  );
}

const say = (v: unknown) => (typeof v === 'string' ? v : '');
/** One line of the staff record, in words. */
export function describe(a: StaffAction): string {
  const m = a.meta ?? {};
  const change = (k: string, label: string) => {
    const c = m[k] as { from?: string; to?: string } | undefined;
    return c ? `${label} from ${c.from} to ${c.to}` : null;
  };
  const until = m.endsAt ? ` until ${day(say(m.endsAt))}` : '';
  switch (a.action) {
    case 'plan.set': return m.to === m.from ? `Set ${planName(say(m.to))} again${until}` : `Changed the plan from ${shortPlan(say(m.from))} to ${shortPlan(say(m.to))}${until}${m.stoppedPayments ? ', and stopped automatic payments' : ''}`;
    case 'plan.trial': return `Gave a free trial of ${shortPlan(say(m.to))}${until}`;
    case 'plan.extended': return `Added time to ${shortPlan(say(m.plan))}: ${day(say(m.from))} is now ${day(say(m.to))}`;
    case 'customer.details': return `Changed ${[change('name', 'the name'), change('billingEmail', 'the billing email')].filter(Boolean).join(', and ')}`;
    case 'person.details': return `Changed ${say(m.person)}: ${[change('name', 'name'), change('email', 'email')].filter(Boolean).join(', ')}`;
    case 'person.signed_out': return `Signed ${say(m.person)} out everywhere`;
    case 'person.lost_phone': return `Sent ${say(m.person)} a link to turn off 2FA`;
    case 'customer.suspended': return 'Suspended the workspace';
    case 'customer.reopened': return `Reopened the workspace${m.to ? `, and moved the plan's end to ${day(say(m.to))}` : ''}`;
    case 'payment.refunded': return `${m.method === 'bank' ? 'Recorded a refund of' : 'Refunded'} ${money(Number(m.amountKobo))} from ${say(m.reference)}${m.plan === 'end' ? ', and ended the plan' : m.plan === 'stop' ? ', and stopped it renewing' : ''}${m.unclear ? '. Paystack had not confirmed it yet' : ''}`;
    case 'invoice.sent': return `Sent invoice ${say(m.number)} for ${money(Number(m.amountKobo))} to ${say(m.to)}`;
    case 'invoice.resent': return `Sent invoice ${say(m.number)} again to ${say(m.to)}`;
    case 'invoice.paid': return `Marked invoice ${say(m.number)} as paid. ${shortPlan(say(m.plan))} runs until ${day(say(m.until))}${m.stoppedPayments ? ', and automatic payments stopped' : ''}`;
    case 'invoice.cancelled': return `Cancelled invoice ${say(m.number)}`;
    case 'discount.added': return `Made the code ${say(m.code)}: ${m.percentOff ? `${m.percentOff}%` : money(Number(m.amountOffKobo))} off`;
    case 'discount.stopped': return `Stopped the code ${say(m.code)}`;
    case 'company.changed': { const a = m.account as { from?: string; to?: string } | undefined; return a ? `Changed the invoice bank account from ${a.from} to ${a.to}` : 'Changed the company details on invoices'; }
    case 'note.added': return 'Added a note';
    case 'note.deleted': return `Deleted a note by ${say(m.author)}`;
    case 'staff.set': return `Gave ${say(m.person)} the ${say(m.role)} role`;
    case 'staff.removed': return `Removed ${say(m.person)} from staff`;
    case 'banner.added': return `Added the banner “${say(m.title)}”`;
    case 'banner.changed': return `Changed the banner “${say(m.title)}”`;
    case 'banner.ended': return `Took down the banner “${say(m.title)}”`;
    case 'email.changed': return `Changed the wording of the ${say(m.email)} email`;
    case 'email.reset': return `Put back the original ${say(m.email)} email`;
    case 'email.on': return `Switched on the ${say(m.email)} email`;
    case 'email.off': return `Switched off the ${say(m.email)} email`;
    case 'announcement.sent': return `Sent “${say(m.subject)}” to ${plural(Number(m.people), 'person', 'people')}`;
    default: return a.action;
  }
}

export function ActionList({ actions, showCustomer = false }: { actions: StaffAction[]; showCustomer?: boolean }) {
  return (
    <ol className="adm-log">
      {actions.map((a) => (
        <li key={a.id}>
          <strong>
            {showCustomer && a.orgName ? <>{a.orgId ? <Link href={`/admin/customers/${a.orgId}`}>{a.orgName}</Link> : a.orgName}: </> : null}
            {showCustomer && a.orgName ? describe(a).replace(/^./, (c) => c.toLowerCase()) : describe(a)}
          </strong>
          {a.reason ? <q>{a.reason}</q> : null}
          <small>{a.by}, {dateTime(a.createdAt)}</small>
        </li>
      ))}
    </ol>
  );
}

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const last = Math.max(1, Math.ceil(total / pageSize));
  if (last === 1) return null;
  return (
    <nav className="adm-pager" aria-label="Pages">
      <button className="btn btn-outline btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</button>
      <span className="small">Page {page} of {last}</span>
      <button className="btn btn-outline btn-sm" disabled={page >= last} onClick={() => onPage(page + 1)}>Next</button>
    </nav>
  );
}
