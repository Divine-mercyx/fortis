'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import useSWR from 'swr';

import { PLAN_IDS } from '@fortis/shared';

import { EndsAt, money, Pager, planName, PlanTag, plural, STATE, StatePill } from '@/components/admin/parts';
import type { Customer } from '@/components/admin/types';
import { Search, Users } from '@/components/icons';
import { Empty, Skeleton } from '@/components/ui';
import { fetcher } from '@/lib/api';
import { timeAgo } from '@/lib/format';

const FILTERS = ['q', 'plan', 'state', 'within', 'sort', 'page'] as const;
type Filter = (typeof FILTERS)[number];

function Customers() {
  const router = useRouter();
  const params = useSearchParams();
  const get = (k: Filter) => params.get(k) ?? '';
  const [q, setQ] = useState(get('q'));

  // Filters live in the address, so Back from a customer returns to the same list.
  function set(next: Partial<Record<Filter, string>>) {
    const p = new URLSearchParams(window.location.search);
    if (!('page' in next)) p.delete('page');
    for (const [k, v] of Object.entries(next)) v ? p.set(k, v) : p.delete(k);
    router.replace(`/admin/customers${p.size ? `?${p}` : ''}`, { scroll: false });
  }
  const latest = useRef(set);
  latest.current = set;
  useEffect(() => {
    if (q.trim() === (new URLSearchParams(window.location.search).get('q') ?? '')) return;
    const t = setTimeout(() => latest.current({ q: q.trim() }), 250);
    return () => clearTimeout(t);
  }, [q]);

  const query = new URLSearchParams(FILTERS.flatMap((k) => (get(k) ? [[k, get(k)]] : [])));
  const { data, error, isLoading } = useSWR<{ customers: Customer[]; total: number; page: number; pageSize: number }>(`/v1/admin/customers?${query}`, fetcher, { keepPreviousData: true });
  const filtered = ['q', 'plan', 'state', 'within'].some((k) => get(k as Filter));

  return (
    <div className="stack">
      <div className="page-head adm-head">
        <div>
          <h1>Customers</h1>
          <p className="lead">Every workspace, its plan and what it has paid.</p>
        </div>
      </div>
      <section className="card">
        <div className="toolbar adm-tools">
          <div className="search">
            <Search />
            <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Company, person or email" aria-label="Search customers" />
          </div>
          <select className="select" aria-label="Plan" value={get('plan')} onChange={(e) => set({ plan: e.target.value })}>
            <option value="">All plans</option>
            {PLAN_IDS.map((p) => <option key={p} value={p}>{planName(p)}</option>)}
          </select>
          <select className="select" aria-label="Status" value={get('state')} onChange={(e) => set({ state: e.target.value })}>
            <option value="">Any status</option>
            {Object.entries(STATE).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
          </select>
          <select className="select" aria-label="Plan ends or renews" value={get('within')} onChange={(e) => set({ within: e.target.value, sort: e.target.value ? 'ends' : '' })}>
            <option value="">Any end date</option>
            <option value="7">Ends or renews in 7 days</option>
            <option value="14">Ends or renews in 14 days</option>
            <option value="30">Ends or renews in 30 days</option>
          </select>
          <select className="select" aria-label="Sort by" value={get('sort') || 'newest'} onChange={(e) => set({ sort: e.target.value === 'newest' ? '' : e.target.value })}>
            <option value="newest">Newest first</option>
            <option value="ends">Ending soonest</option>
            <option value="paid">Paid the most</option>
            <option value="scan">Scanned most recently</option>
            <option value="name">Name, A to Z</option>
          </select>
        </div>
        {error && !data ? (
          <Empty icon={<Users />} title="The list didn't load" text={(error as Error).message} />
        ) : !data ? (
          <div className="card-pad stack" style={{ gap: 14 }}>{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} h={42} />)}</div>
        ) : !data.customers.length ? (
          <Empty
            icon={<Users />}
            title={filtered ? 'No customer matches' : 'No customers yet'}
            text={filtered ? 'Try a different search, or clear the filters.' : 'New workspaces appear here as soon as someone signs up.'}
            action={filtered ? <button className="btn btn-outline btn-sm" onClick={() => { setQ(''); router.replace('/admin/customers', { scroll: false }); }}>Clear filters</button> : undefined}
          />
        ) : (
          <>
            <div className={`table-wrap${isLoading ? ' adm-dim' : ''}`}>
              <table className="table adm-table">
                <thead>
                  <tr><th>Customer</th><th>Plan</th><th>Status</th><th>Ends or renews</th><th className="num">Times paid</th><th className="num">Total paid</th><th>Last scan</th><th>Joined</th></tr>
                </thead>
                <tbody>
                  {data.customers.map((c) => (
                    <tr key={c.id} className="click" onClick={(e) => { if (!(e.target as HTMLElement).closest('a')) router.push(`/admin/customers/${c.id}`); }}>
                      <td><Link href={`/admin/customers/${c.id}`} className="t-title">{c.name}</Link><small className="adm-sub">{c.owner?.email ?? 'No owner'}</small></td>
                      <td data-label="Plan"><PlanTag plan={c.plan} /></td>
                      <td data-label="Status" className={c.state === 'free' ? 'none' : ''}>{c.state === 'free' ? <span className="muted">–</span> : <StatePill state={c.state} />}</td>
                      <td data-label="Ends or renews" className={c.endsAt ? '' : 'none'}><EndsAt c={c} /></td>
                      <td data-label="Times paid" className="num">{c.timesPaid}</td>
                      <td data-label="Total paid" className={c.totalPaidKobo ? 'num' : 'num none'}>{c.totalPaidKobo ? money(c.totalPaidKobo) : <span className="muted">–</span>}</td>
                      <td data-label="Last scan">{timeAgo(c.lastScanAt)}</td>
                      <td data-label="Joined">{timeAgo(c.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="adm-foot">
              <span className="small">{plural(data.total, 'customer')}</span>
              <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => { set({ page: p > 1 ? String(p) : '' }); window.scrollTo({ top: 0 }); }} />
            </div>
          </>
        )}
      </section>
    </div>
  );
}

export default function CustomersPage() {
  return <Suspense><Customers /></Suspense>;
}
