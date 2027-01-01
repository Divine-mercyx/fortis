'use client';

import Link from 'next/link';
import { useState } from 'react';
import useSWR from 'swr';

import { BillingHead, InvoiceActions, InvoicePill } from '@/components/admin/money';
import { day, money, Pager, plural, shortPlan } from '@/components/admin/parts';
import type { StaffInvoice } from '@/components/admin/types';
import { File } from '@/components/icons';
import { useSession } from '@/components/session';
import { Empty, FormError, Skeleton } from '@/components/ui';
import { StatTile } from '@/components/widgets';
import { fetcher } from '@/lib/api';

type List = { invoices: StaffInvoice[]; total: number; page: number; pageSize: number; totals: { open: number; openCount: number; late: number; lateCount: number; paid: number }; hasCompany: boolean };

export default function InvoicesPage() {
  const { staff } = useSession();
  const [state, setState] = useState('');
  const [page, setPage] = useState(1);
  const { data, error, mutate } = useSWR<List>(`/v1/admin/invoices?page=${page}${state ? `&state=${state}` : ''}`, fetcher, { keepPreviousData: true });
  return (
    <div className="stack">
      <BillingHead lead="Invoices for companies that pay by bank transfer." />
      {data && !data.hasCompany ? (
        <div className="adm-warn adm-suspended">
          <div><strong>Add your company details before the first invoice.</strong><p>They hold your company's name and the bank account customers pay into.</p></div>
          {staff?.can.includes('company') ? <Link href="/admin/billing/company" className="btn btn-outline btn-sm">Add details</Link> : null}
        </div>
      ) : null}
      {!data ? <section className="card card-pad">{error ? <FormError message={(error as Error).message} /> : <Skeleton h={220} />}</section> : (
        <>
          <div className="tiles adm-three">
            <StatTile label="Waiting" value={money(data.totals.open)} small sub={plural(data.totals.openCount, 'invoice')} />
            <StatTile label="Overdue" value={money(data.totals.late)} small tone={data.totals.lateCount ? 'red' : undefined} accent={data.totals.lateCount ? 'var(--red)' : undefined} sub={plural(data.totals.lateCount, 'invoice')} />
            <StatTile label="Paid, 30 days" value={money(data.totals.paid)} small accent="var(--green)" sub="VAT included" />
          </div>
          <section className="card">
            <div className="card-head">
              <h3>Invoices</h3>
              <select className="select" value={state} onChange={(e) => { setState(e.target.value); setPage(1); }} aria-label="Show">
                <option value="">All</option><option value="open">Waiting</option><option value="overdue">Overdue</option><option value="paid">Paid</option><option value="void">Cancelled</option>
              </select>
            </div>
            {data.invoices.length ? (
              <div className="table-wrap">
                <table className="table adm-table">
                  <thead><tr><th>Invoice</th><th>For</th><th className="num">Total</th><th>Status</th><th>Actions</th></tr></thead>
                  <tbody>
                    {data.invoices.map((i) => (
                      <tr key={i.id}>
                        <td><a className="t-title adm-link" href={i.url} target="_blank" rel="noreferrer">{i.number}</a><small className="adm-sub">Sent {day(i.createdAt)}</small></td>
                        <td data-label="For">{i.orgId ? <Link className="t-title adm-link" href={`/admin/customers/${i.orgId}`}>{i.customer}</Link> : i.customer}<small className="adm-sub">{shortPlan(i.plan)}, {plural(i.months, 'month')}</small></td>
                        <td data-label="Total" className="num">{money(i.totalKobo)}<small className="adm-sub">VAT {money(i.vatKobo)}</small></td>
                        <td data-label="Status"><InvoicePill i={i} /><small className="adm-sub">{i.status === 'paid' ? day(i.paidAt!) : i.status === 'open' ? `Due ${day(i.dueAt)}` : ''}</small></td>
                        <td data-label="Actions" className={i.status === 'open' ? '' : 'none'}>{i.status === 'open' ? <InvoiceActions i={i} onSaved={() => void mutate()} /> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty icon={<File />} title={state ? 'None to show' : 'No invoices yet'} text="Open a customer and choose New invoice." action={<Link href="/admin/customers" className="btn btn-primary btn-sm">Choose a customer</Link>} />}
            <div className="adm-foot end"><Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} /></div>
          </section>
        </>
      )}
    </div>
  );
}
