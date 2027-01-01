'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';

import { ChangePlan, EditDetails, EditPerson, Extend, HelpPerson, Reopen, Suspend } from '@/components/admin/dialogs';
import { InvoiceActions, InvoicePill, NewInvoice, RefundPayment, RefundRow } from '@/components/admin/money';
import { isCancelled, useSend } from '@/components/admin/frame';
import { ActionList, away, day, money, planName, plural, shortPlan, StatePill } from '@/components/admin/parts';
import type { AdminPayment, CustomerDetail, Member } from '@/components/admin/types';
import { Trash, Users } from '@/components/icons';
import { useSession } from '@/components/session';
import { CopyButton, Empty, Skeleton, useToast } from '@/components/ui';
import { SectionHead, StatTile } from '@/components/widgets';
import { fetcher } from '@/lib/api';
import { dateTime, initials, timeAgo } from '@/lib/format';

const PAID: Record<AdminPayment['status'], { label: string; cls: string }> = {
  success: { label: 'Paid', cls: 'p-ok' },
  pending: { label: 'Waiting', cls: 'p-medium' },
  failed: { label: 'Failed', cls: 'p-critical' },
  abandoned: { label: 'Not finished', cls: 'p-mute' },
};
const KIND: Record<AdminPayment['kind'], string> = { checkout: 'New plan', upgrade: 'Upgrade', renewal: 'Renewal', invoice: 'Invoice' };

/** One sentence on where the plan stands. */
function planLine({ customer: c, subscription: s, grant: g, suspended }: CustomerDetail): string {
  if (suspended && c.plan !== 'free') return `Paused while suspended. Nothing is charged, and ${shortPlan(c.plan)} doesn't end until you reopen it.`;
  if (s?.status === 'past_due') return `Payment was due on ${day(s.currentPeriodEnd)}. The plan stays on until ${day(s.graceEndsAt ?? s.currentPeriodEnd)}, then they move to Free.`;
  if (s?.cancelAtPeriodEnd) return `Cancelled. ${shortPlan(s.plan)} stays on until ${day(s.currentPeriodEnd)}, then they move to Free.`;
  if (s?.nextPlan) return `Moves to ${shortPlan(s.nextPlan)} on ${day(s.currentPeriodEnd)}.`;
  if (s) return s.card ? `Renews on ${day(s.currentPeriodEnd)} from their saved card.` : `The next payment is due on ${day(s.currentPeriodEnd)}. No card is saved, so they pay it themselves.`;
  if (g?.kind === 'trial') return `Free trial until ${day(g.endsAt!)}, then they move to Free unless they pay.`;
  if (c.plan !== 'free') return g?.endsAt ? `Set by Fortis until ${day(g.endsAt)}, then they move to Free.` : 'Set by Fortis, with no end date. Nothing is charged online.';
  return 'On the free plan. Nothing is charged.';
}

function Notes({ data, onSaved }: { data: CustomerDetail; onSaved: (d: CustomerDetail) => void }) {
  const { user, staff } = useSession();
  const send = useSend();
  const toast = useToast();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const url = `/v1/admin/customers/${data.customer.id}/notes`;
  async function run(path: string, init: { method: string; body?: unknown }, done: string) {
    setBusy(true);
    try {
      onSaved(await send<CustomerDetail>(path, init));
      toast(done);
      return true;
    } catch (err) {
      if (!isCancelled(err)) toast((err as Error).message, true);
      return false;
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card">
      <SectionHead title="Private notes" tip="Only Fortis staff can read these." />
      <form className="card-pad adm-note-form" onSubmit={async (e) => { e.preventDefault(); if (await run(url, { method: 'POST', body: { body } }, 'Note added')) setBody(''); }}>
        <textarea className="textarea" rows={2} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What should the next person know?" aria-label="New note" maxLength={4000} />
        <button className="btn btn-outline btn-sm" disabled={busy || !body.trim()}>Add note</button>
      </form>
      {data.notes.length ? (
        <ul className="adm-notes">
          {data.notes.map((n) => (
            <li key={n.id}>
              <p>{n.body}</p>
              <small>{n.author}, {dateTime(n.createdAt)}</small>
              {n.authorId === user.id || staff?.role === 'owner' ? <button aria-label="Delete note" title="Delete note" disabled={busy} onClick={() => void run(`${url}/${n.id}`, { method: 'DELETE' }, 'Note deleted')}><Trash /></button> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export default function CustomerPage() {
  const { id } = useParams<{ id: string }>();
  const { staff } = useSession();
  const { mutate: mutateAll } = useSWRConfig();
  const { data, error, mutate } = useSWR<CustomerDetail>(`/v1/admin/customers/${id}`, fetcher, { shouldRetryOnError: false });
  const [dialog, setDialog] = useState<'plan' | 'extend' | 'details' | 'suspend' | 'reopen' | 'invoice' | { refund: AdminPayment } | { edit: Member } | { help: Member } | null>(null);
  const can = (p: 'plans' | 'details' | 'suspend' | 'money') => staff?.can.includes(p);

  function onSaved(d: CustomerDetail) {
    void mutate(d, { revalidate: false });
    void mutateAll((k) => typeof k === 'string' && k.startsWith('/v1/admin/') && !k.startsWith(`/v1/admin/customers/${id}`));
  }

  if (error && !data) return <Empty icon={<Users />} title="Customer not found" text={(error as Error).message} action={<Link href="/admin/customers" className="btn btn-primary btn-sm">All customers</Link>} />;
  if (!data) return <div className="stack"><Skeleton h={76} /><Skeleton h={110} /><Skeleton h={320} /></div>;
  const c = data.customer;
  const common = { data, onSaved, onClose: () => setDialog(null) };
  const scans = data.projects.reduce((t, p) => t + p.scans, 0);

  return (
    <div className="stack">
      <div className="page-head adm-head">
        <div className="adm-who">
          <span className="adm-av">{initials(c.name)}</span>
          <div>
            <h1>{c.name}</h1>
            <p className="lead">{c.owner ? <>{c.owner.name}, <a href={`mailto:${c.owner.email}`}>{c.owner.email}</a></> : 'No owner'}</p>
          </div>
        </div>
        <div className="adm-actions">
          {can('details') ? <button className="btn btn-outline" onClick={() => setDialog('details')}>Edit details</button> : null}
          {can('plans') && c.endsAt ? <button className="btn btn-outline" onClick={() => setDialog('extend')}>Add time</button> : null}
          {can('plans') ? <button className="btn btn-primary" onClick={() => setDialog('plan')}>Change plan</button> : null}
        </div>
      </div>

      {data.suspended ? (
        <div className="adm-warn adm-suspended">
          <div><strong>Suspended since {dateTime(data.suspended.at)}.</strong><p>Nobody in it can use Fortis, and nothing is charged.{data.suspended.note ? ` They see: “${data.suspended.note}”` : ''}</p></div>
          {can('suspend') ? <button className="btn btn-outline btn-sm" onClick={() => setDialog('reopen')}>Reopen</button> : null}
        </div>
      ) : null}

      <div className="tiles">
        <StatTile label="Plan" value={shortPlan(c.plan)} small accent="var(--green)" sub={data.suspended ? 'Paused while suspended' : c.endsAt ? `${c.autoRenews ? 'Renews' : c.state === 'past_due' ? 'Was due' : c.state === 'paying' ? 'Next payment' : 'Ends'} ${away(c.endsAt)}` : 'No end date'} />
        <StatTile label="Times paid" value={c.timesPaid} sub={c.lastPaidAt ? `Last on ${day(c.lastPaidAt)}` : 'No payment yet'} />
        <StatTile label="Total paid" value={money(c.totalPaidKobo)} small sub={data.refunds.some((r) => r.status !== 'failed') ? 'VAT included, less refunds' : 'VAT included'} />
        <StatTile label="Last scan" value={timeAgo(c.lastScanAt)} small sub={scans ? plural(scans, 'scan') + ' so far' : 'They may need help starting'} />
      </div>

      <div className="grid-2">
        <div className="stack">
          <section className="card">
            <div className="card-head"><h3>{planName(c.plan)}</h3><StatePill state={c.state} /></div>
            <div className="card-pad">
              <p className="adm-line">{planLine(data)}</p>
              <dl className="kv adm-kv">
                {data.subscription ? <><dt>Current month</dt><dd>{day(data.subscription.currentPeriodStart)} to {day(data.subscription.currentPeriodEnd)}</dd></> : null}
                {data.subscription?.paidThrough ? <><dt>Paid up to</dt><dd>{day(data.subscription.paidThrough)}, the rest is free</dd></> : null}
                {data.subscription ? <><dt>Card</dt><dd>{data.subscription.card ? `${(data.subscription.card.brand ?? 'Card').replace(/^./, (x) => x.toUpperCase())} ending ${data.subscription.card.last4}${data.subscription.card.exp ? `, expires ${data.subscription.card.exp}` : ''}` : 'None saved'}</dd></> : null}
                {data.discount ? <><dt>Discount</dt><dd>{data.discount.code}, {data.discount.percentOff ? `${data.discount.percentOff}%` : money(data.discount.amountOffKobo ?? 0)} off {data.discount.monthsLeft === null ? 'every month' : `the next ${plural(data.discount.monthsLeft, 'payment')}`}</dd></> : null}
                {data.billingEmail ? <><dt>Billing email</dt><dd>{data.billingEmail}</dd></> : null}
                <dt>Joined</dt><dd>{day(c.createdAt)}</dd>
                <dt>Workspace ID</dt><dd className="mono">{c.slug}</dd>
              </dl>
            </div>
          </section>

          <section className="card">
            <SectionHead title="Payments"><span className="small">{plural(c.timesPaid, 'payment')} received</span></SectionHead>
            {data.payments.length ? (
              <div className="table-wrap">
                <table className="table adm-table">
                  <thead><tr><th>Date</th><th>For</th><th className="num">Amount</th><th>Status</th><th>Reference</th></tr></thead>
                  <tbody>
                    {data.payments.map((p) => (
                      <tr key={p.reference}>
                        <td>{day(p.paidAt ?? p.createdAt)}</td>
                        <td data-label="For"><span className="t-title">{shortPlan(p.plan)}, {KIND[p.kind].toLowerCase()}</span>{p.periodStart && p.periodEnd ? <small className="adm-sub">{day(p.periodStart)} to {day(p.periodEnd)}</small> : null}</td>
                        <td data-label="Amount" className="num">{money(p.amountKobo)}{p.vatKobo ? <small className="adm-sub">VAT {money(p.vatKobo)}</small> : null}{p.discountKobo ? <small className="adm-sub">{money(p.discountKobo)} off</small> : null}</td>
                        <td data-label="Status"><span className={`pill ${p.refundedKobo ? 'p-high' : PAID[p.status].cls}`}>{p.refundedKobo >= p.amountKobo ? 'Refunded' : p.refundedKobo ? 'Part refunded' : PAID[p.status].label}</span>{p.status === 'failed' && p.failureReason ? <small className="adm-sub wrap">{p.failureReason}</small> : p.channel ? <small className="adm-sub">{p.channel.replace('_', ' ')}</small> : null}</td>
                        <td data-label="Reference"><span className="adm-sure"><CopyButton text={p.reference} label="Copy" />{can('money') && p.status === 'success' && p.refundedKobo < p.amountKobo ? <button className="linkbtn" onClick={() => setDialog({ refund: p })} aria-label={`Refund ${money(p.amountKobo)} from ${day(p.paidAt ?? p.createdAt)}`}>Refund</button> : null}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className="card-pad small" style={{ margin: 0 }}>No payments yet.</p>}
            {data.refunds.length ? <ul className="adm-refunds" aria-label="Refunds">{data.refunds.map((r) => <RefundRow key={r.id} r={r} can={Boolean(can('money'))} onSaved={onSaved} />)}</ul> : null}
          </section>

          {can('money') || data.invoices.length ? (
            <section className="card">
              <SectionHead title="Invoices" tip="For companies that pay by bank transfer.">{can('money') ? <button className="btn btn-outline btn-sm" onClick={() => setDialog('invoice')}>New invoice</button> : null}</SectionHead>
              {data.invoices.length ? (
                <ul className="list adm-invoices">
                  {data.invoices.map((i) => (
                    <li key={i.id}>
                      <span className="who"><strong><a href={i.url} target="_blank" rel="noreferrer">{i.number}</a></strong><small className="adm-sub">{shortPlan(i.plan)}, {plural(i.months, 'month')}. {i.status === 'paid' ? `Paid ${day(i.paidAt!)}` : `Due ${day(i.dueAt)}`}</small></span>
                      <span className="meta">{money(i.totalKobo)}</span>
                      <InvoicePill i={i} />
                      {can('money') && i.status === 'open' ? <InvoiceActions i={i} onSaved={(r) => r.customer && onSaved(r.customer)} /> : null}
                    </li>
                  ))}
                </ul>
              ) : <p className="card-pad small" style={{ margin: 0 }}>No invoices yet.</p>}
            </section>
          ) : null}

          <section className="card">
            <SectionHead title="Projects" tip="How many findings are open, never what they are. Those stay private to the customer." />
            {data.projects.length ? (
              <ul className="list">
                {data.projects.map((p) => (
                  <li key={p.id}><span><strong style={{ color: 'var(--ink)' }}>{p.name}</strong><small className="adm-sub">{plural(p.scans, 'scan')}, last {timeAgo(p.lastScanAt).toLowerCase()}</small></span><span className="meta">{plural(p.openFindings, 'open finding')}</span></li>
                ))}
              </ul>
            ) : <p className="card-pad small" style={{ margin: 0 }}>No projects yet.</p>}
          </section>
        </div>

        <div className="stack">
          <Notes data={data} onSaved={onSaved} />
          <section className="card">
            <SectionHead title="Team"><span className="small">{plural(data.members.length, 'person', 'people')}</span></SectionHead>
            <ul className="list adm-team">
              {data.members.map((m) => (
                <li key={m.id}>
                  <span className="who">
                    <strong>{m.name}</strong>
                    <small>{m.email}</small>
                    <small>{m.role[0]!.toUpperCase() + m.role.slice(1)}, {m.lastSeenAt ? `seen ${timeAgo(m.lastSeenAt)}` : 'signed out'}</small>
                    <small className="flags">{m.verified ? null : <em>Email not confirmed</em>}{m.twoFactor ? <em className="ok">2FA on</em> : <em>2FA off</em>}{m.staff ? <em className="ok">Fortis staff</em> : null}</small>
                  </span>
                  {can('details') && !m.staff ? <button className="linkbtn" onClick={() => setDialog({ edit: m })} aria-label={`Edit ${m.name}`}>Edit</button> : null}
                  {can('details') && !m.staff ? <button className="linkbtn" onClick={() => setDialog({ help: m })} aria-label={`Help ${m.name} sign in`}>Help</button> : null}
                </li>
              ))}
            </ul>
          </section>
          <section className="card">
            <SectionHead title="What staff did" />
            {data.activity.length ? <ActionList actions={data.activity} /> : <p className="card-pad small" style={{ margin: 0 }}>No staff changes yet.</p>}
          </section>
          {can('suspend') && !data.suspended && !data.members.some((m) => m.staff && m.role === 'owner') ? (
            <section className="card card-pad adm-danger">
              <p><strong>Suspend this workspace</strong><small>Stops everyone in it from using Fortis, until you reopen it.</small></p>
              <button className="btn btn-outline btn-sm" onClick={() => setDialog('suspend')}>Suspend</button>
            </section>
          ) : null}
        </div>
      </div>

      {dialog === 'plan' ? <ChangePlan {...common} /> : dialog === 'extend' ? <Extend {...common} /> : dialog === 'details' ? <EditDetails {...common} /> : dialog === 'suspend' ? <Suspend {...common} onSaved={(d) => { onSaved(d); window.scrollTo({ top: 0 }); }} /> : dialog === 'reopen' ? <Reopen {...common} /> : dialog === 'invoice' ? <NewInvoice {...common} /> : dialog && 'refund' in dialog ? <RefundPayment {...common} payment={dialog.refund} /> : dialog && 'edit' in dialog ? <EditPerson {...common} member={dialog.edit} /> : dialog ? <HelpPerson {...common} member={dialog.help} /> : null}
    </div>
  );
}
