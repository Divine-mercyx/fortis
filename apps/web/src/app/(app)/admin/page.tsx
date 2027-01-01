'use client';

import Link from 'next/link';
import useSWR from 'swr';

import { PLAN_IDS } from '@fortis/shared';

import { OVERVIEW_KEY } from '@/components/admin/frame';
import { away, money, planName, plural, StatePill } from '@/components/admin/parts';
import type { AdminOverview } from '@/components/admin/types';
import { Arrow, Check } from '@/components/icons';
import { CountUp } from '@/components/motion';
import { useSession } from '@/components/session';
import { Empty } from '@/components/ui';
import { SectionHead, StatTile } from '@/components/widgets';
import { fetcher } from '@/lib/api';

const weekOf = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

function compare(now: number, before: number, show: (n: number) => string = String) {
  if (!before) return now ? 'None in the 30 days before' : 'Last 30 days';
  return `${show(before)} in the 30 days before`;
}

export default function AdminOverviewPage() {
  const { user } = useSession();
  // The frame has already loaded this, so it's here on the first paint.
  const { data } = useSWR<AdminOverview>(OVERVIEW_KEY, fetcher);
  if (!data) return null;
  const top = Math.max(1, ...data.weeks.map((w) => w.n));
  const topPlan = Math.max(1, ...PLAN_IDS.map((p) => data.byPlan[p] ?? 0));
  const paying = data.byState.paying + data.byState.ending + data.byState.past_due;

  return (
    <div className="stack">
      <div className="page-head adm-head">
        <div>
          <h1>Hello, {user.name.split(' ')[0]}</h1>
          <p className="lead">{plural(data.customers, 'customer')}, {paying ? `${paying} paying online` : 'none paying online yet'}.</p>
        </div>
        <Link href="/admin/customers" className="btn btn-primary">See all customers <Arrow className="arr" /></Link>
      </div>

      <div className="tiles stagger">
        <StatTile label="Monthly income" tip="What active online plans bring in each month, before VAT. Cancelled plans, late payments, trials and plans set by Fortis aren't counted." value={money(data.monthlyKobo)} small accent="var(--green)" sub={`From ${plural(data.byState.paying, 'active plan')}`} />
        <StatTile label="Received, 30 days" tip="Every payment in the last 30 days, online or by invoice, VAT included and less refunds." value={money(data.received.totalKobo)} small accent="var(--green)" sub={data.received.refundedKobo ? `After ${money(data.received.refundedKobo)} refunded` : compare(data.received.totalKobo, data.received.beforeKobo, money)} />
        <StatTile label="Sign-ups, 30 days" value={<CountUp value={data.signups.now} />} accent="var(--blue)" sub={compare(data.signups.now, data.signups.before)} />
        <StatTile label="Failed, 30 days" tip="Card charges and checkouts Paystack refused in the last 30 days." value={<CountUp value={data.failedPayments} />} tone={data.failedPayments ? 'red' : undefined} accent={data.failedPayments ? 'var(--red)' : undefined} sub={data.byState.past_due ? `${plural(data.byState.past_due, 'customer')} with a payment due` : 'Nobody has a payment due'} />
      </div>

      <div className="grid-2">
        <section className="card">
          <SectionHead title="Needs attention" tip="Late payments, and plans ending in the next 14 days that won't renew by themselves." />
          {data.attention.length ? (
            <ul className="list adm-attention">
              {data.attention.map((c) => (
                <li key={c.id}>
                  <Link href={`/admin/customers/${c.id}`}>
                    <span className="who"><strong>{c.name}</strong><small>{planName(c.plan)}{c.owner ? `, ${c.owner.email}` : ''}</small></span>
                    <StatePill state={c.state} />
                    <span className={`when${c.state === 'past_due' ? ' late' : ''}`}>{c.state === 'past_due' ? 'Due' : c.state === 'paying' ? 'To pay' : 'Ends'} {away(c.endsAt!)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <Empty icon={<Check />} title="All clear" text="No late payments, and no plan is about to end." />
          )}
        </section>

        <section className="card">
          <SectionHead title="Customers by plan" />
          <ul className="card-pad adm-plans">
            {PLAN_IDS.map((p) => (
              <li key={p}>
                <Link href={`/admin/customers?plan=${p}`}>
                  <span>{planName(p)}</span>
                  <b>{data.byPlan[p] ?? 0}</b>
                  <i><em style={{ width: `${((data.byPlan[p] ?? 0) / topPlan) * 100}%` }} /></i>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section className="card">
        <SectionHead title="Sign-ups each week"><span className="small">Last 12 weeks</span></SectionHead>
        <div className="card-pad">
          <ol className="adm-weeks">
            {data.weeks.map((w, i) => (
              <li key={w.week} tabIndex={0} aria-label={`Week of ${weekOf(w.week)}: ${plural(w.n, 'sign-up')}`} data-tip={`Week of ${weekOf(w.week)}: ${plural(w.n, 'sign-up')}`}>
                <span className="col"><i style={{ height: `${(w.n / top) * 100}%` }}>{w.n === top && w.n ? <b>{w.n}</b> : null}</i></span>
                <small className={i % 2 ? 'alt' : ''}>{weekOf(w.week)}</small>
              </li>
            ))}
          </ol>
        </div>
      </section>
    </div>
  );
}
