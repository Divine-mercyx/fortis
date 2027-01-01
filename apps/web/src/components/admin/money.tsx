'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import useSWR from 'swr';

import { PLANS, type PlanId } from '@fortis/shared';

import { useSession } from '@/components/session';
import { useToast } from '@/components/ui';
import { api, fetcher } from '@/lib/api';

import { DateField, Dialog, endOf, inputDate, Notify, Reason, Seg } from './dialogs';
import { isCancelled, useSend } from './frame';
import { day, money, plural, shortPlan } from './parts';
import type { AdminPayment, Company, CustomerDetail, Refund, StaffInvoice } from './types';

/* Refunds and invoices: shared by the customer page and the Billing pages. */

type Common = { data: CustomerDetail; onClose: () => void; onSaved: (d: CustomerDetail) => void };
type Answer = { invoice: StaffInvoice; customer: CustomerDetail | null };
const DAY = 86_400_000;

/** A naira amount as typed, in kobo. Null when it isn't a number. */
export const toKobo = (v: string) => { const n = Number(v.replace(/[₦,\s]/g, '')); return v.trim() && Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null; };
export const fromKobo = (n: number) => (n / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
export function Naira({ label, value, onChange, hint, required = true }: { label: string; value: string; onChange: (v: string) => void; hint?: ReactNode; required?: boolean }) {
  return (
    <label className="field">
      <span>{label}</span>
      <span className="naira"><i>₦</i><input className="input" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} onBlur={() => { const k = toKobo(value); if (k) onChange(fromKobo(k)); }} required={required} /></span>
      {hint ? <small className="hint">{hint}</small> : null}
    </label>
  );
}

const TABS = [
  { href: '/admin/billing', label: 'Invoices' },
  { href: '/admin/billing/discounts', label: 'Discount codes' },
  { href: '/admin/billing/company', label: 'Company details' },
];
export function BillingHead({ lead, action }: { lead: string; action?: ReactNode }) {
  const pathname = usePathname();
  return (
    <>
      <div className="page-head adm-head"><div><h1>Billing</h1><p className="lead">{lead}</p></div>{action}</div>
      <nav className="adm-tabs" aria-label="Billing">
        {TABS.map((t) => <Link key={t.href} href={t.href} className={pathname === t.href ? 'on' : ''} aria-current={pathname === t.href ? 'page' : undefined}>{t.label}</Link>)}
      </nav>
    </>
  );
}

export const isLate = (i: StaffInvoice) => i.status === 'open' && new Date(i.dueAt) < new Date();
export function InvoicePill({ i }: { i: StaffInvoice }) {
  const [label, cls] = i.status === 'paid' ? ['Paid', 'p-ok'] : i.status === 'void' ? ['Cancelled', 'p-mute'] : isLate(i) ? ['Overdue', 'p-critical'] : ['Waiting', 'p-medium'];
  return <span className={`pill ${cls}`}>{label}</span>;
}

/* ---------------- refunds ---------------- */

const STAGE: Record<Refund['status'], { label: string; cls: string; say: string }> = {
  sending: { label: 'Not confirmed', cls: 'p-high', say: "Paystack's answer was lost, so we don't know yet if it went through." },
  pending: { label: 'On its way', cls: 'p-medium', say: 'Paystack has it. Banks can take up to 10 working days.' },
  processing: { label: 'On its way', cls: 'p-medium', say: 'The bank has it. It can take up to 10 working days.' },
  needs_attention: { label: 'Needs you', cls: 'p-critical', say: "Paystack needs the customer's bank details. Open this refund in your Paystack dashboard to add them." },
  processed: { label: 'Done', cls: 'p-ok', say: '' },
  failed: { label: 'Failed', cls: 'p-critical', say: '' },
};

export function RefundRow({ r, can, onSaved }: { r: Refund; can: boolean; onSaved: (d: CustomerDetail) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const s = STAGE[r.status];
  const open = r.method === 'paystack' && r.status !== 'processed' && r.status !== 'failed';
  async function check() {
    setBusy(true);
    try {
      const d = await api<CustomerDetail>(`/v1/admin/refunds/${r.id}/check`, { method: 'POST', body: {} });
      onSaved(d);
      const now = d.refunds.find((x) => x.id === r.id)!;
      toast(now.status === r.status ? 'Nothing new from Paystack yet' : `Refund: ${STAGE[now.status].label.toLowerCase()}`);
    } catch (err) {
      toast((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <li>
      <span className={`pill ${s.cls}`}>{s.label}</span>
      <span className="who">
        <strong>{money(r.amountKobo)} refund</strong>
        <small>{day(r.processedAt ?? r.createdAt)}{r.by ? `, by ${r.by}` : ''}{r.method === 'bank' ? ', sent by bank transfer' : ''}. {r.failureReason ?? s.say}</small>
      </span>
      {open && can ? <button className="linkbtn" disabled={busy} onClick={check}>{busy ? 'Checking' : 'Check again'}</button> : null}
    </li>
  );
}

export function RefundPayment({ data, payment: p, onClose, onSaved }: Common & { payment: AdminPayment }) {
  const send = useSend();
  const toast = useToast();
  // Kept from when it opened, so the amounts don't jump while it closes.
  const [{ customer: c, subscription: sub }] = useState(data);
  const left = p.amountKobo - p.refundedKobo;
  const [all, setAll] = useState<'all' | 'part'>('all');
  const [amount, setAmount] = useState('');
  const canStop = Boolean(sub && !sub.cancelAtPeriodEnd);
  const hasPlan = c.plan !== 'free';
  const [plan, setPlan] = useState<'keep' | 'stop' | 'end'>('keep');
  const [notify, setNotify] = useState(true);
  const [sent, setSent] = useState(false);
  const [reason, setReason] = useState('');
  const bank = p.kind === 'invoice';
  const sum = all === 'all' ? left : toKobo(amount);
  async function save() {
    const d = await send<CustomerDetail & { unclear: boolean }>(`/v1/admin/customers/${c.id}/payments/${encodeURIComponent(p.reference)}/refund`, { method: 'POST', body: { amountKobo: sum, plan, notify, reason } });
    onSaved(d);
    if (d.unclear) toast("Paystack didn't confirm it. Check it again in a few minutes before doing anything else.", true);
    else toast(bank ? 'Refund recorded' : `${money(sum!)} is on its way back`);
  }
  return (
    <Dialog danger title="Refund this payment" lead={`${money(p.amountKobo)}, paid on ${day(p.paidAt ?? p.createdAt)}${p.refundedKobo ? `. ${money(p.refundedKobo)} was already refunded` : ''}.`} save={sum ? `${bank ? 'Record refund of' : 'Refund'} ${money(sum)}` : 'Refund'} onClose={onClose} onSubmit={save} disabled={!sum || sum > left || (bank && !sent)}>
      <Seg label="How much" value={all} onChange={setAll} options={[{ id: 'all', label: p.refundedKobo ? `The rest, ${money(left)}` : `All, ${money(left)}` }, { id: 'part', label: 'Part of it' }]} />
      {all === 'part' ? <Naira label="Amount, VAT included" value={amount} onChange={setAmount} hint={sum && sum > left ? `You can refund up to ${money(left)}.` : undefined} /> : null}
      {hasPlan ? (
        <Seg label={`Their ${shortPlan(c.plan)} plan`} value={plan} onChange={setPlan} options={[{ id: 'keep' as const, label: 'Keep it' }, ...(canStop ? [{ id: 'stop' as const, label: "Don't renew" }] : []), { id: 'end' as const, label: 'End it now' }]} />
      ) : null}
      {hasPlan ? <p className="small adm-say">{plan === 'keep' ? (sub && canStop && sub.card ? `It carries on, and their card is charged again on ${day(sub.currentPeriodEnd)}.` : 'It carries on as it is.') : plan === 'stop' ? `It stays on until ${day(sub!.currentPeriodEnd)}, then they move to Free.` : 'They move to Free now. Findings and history are kept.'}</p> : null}
      {bank ? (
        <div className="adm-warn">
          <strong>This was paid by bank transfer.</strong>
          <p>Paystack can't send it back. Transfer the money from your bank first, then record it here.</p>
          <label className="check-line"><input type="checkbox" checked={sent} onChange={(e) => setSent(e.target.checked)} />I've sent the money</label>
        </div>
      ) : <p className="small adm-say">It goes back to the card or account that paid, and can take up to 10 working days. It can't be undone.</p>}
      <Reason value={reason} onChange={setReason} example="Paid twice by mistake" />
      <Notify value={notify} onChange={setNotify} />
    </Dialog>
  );
}

/* ---------------- invoices ---------------- */

const LENGTHS = [1, 3, 6, 12];
export function NewInvoice({ data, onClose, onSaved }: Common) {
  const send = useSend();
  const toast = useToast();
  const { staff } = useSession();
  const { data: seller } = useSWR<{ company: Company | null; vatPercent: number }>('/v1/admin/company', fetcher);
  const [{ customer: c, billingEmail, subscription: sub }] = useState(data);
  const [plan, setPlan] = useState<string>(c.plan === 'free' ? 'plus' : c.plan);
  const [months, setMonths] = useState('12');
  const list = (pl: string, m: string) => fromKobo((PLANS[pl as PlanId].monthlyPriceKobo ?? 0) * Number(m));
  const [amount, setAmount] = useState(list(plan, '12'));
  const [name, setName] = useState(c.name);
  const [email, setEmail] = useState(billingEmail ?? c.owner?.email ?? '');
  const [address, setAddress] = useState('');
  const [taxId, setTaxId] = useState('');
  const [note, setNote] = useState('');
  const [due, setDue] = useState(inputDate(new Date(Date.now() + 14 * DAY)));
  const base = toKobo(amount);
  const percent = seller?.vatPercent ?? 0;
  const vat = base ? Math.round((base * percent) / 100) : 0;
  async function save() {
    const d = await send<CustomerDetail & { number: string }>(`/v1/admin/customers/${c.id}/invoices`, { method: 'POST', body: { plan, months: Number(months), baseKobo: base, buyer: { name, address, taxId, email }, note, dueAt: endOf(due) } });
    onSaved(d);
    toast(`${d.number} sent to ${email}`);
  }
  if (seller && !seller.company) {
    return (
      <Dialog title="Add your company details first" lead="Every invoice shows your company's name and the bank account to pay into." save="OK" onClose={onClose} onSubmit={async () => {}}>
        <p className="small adm-say">{staff?.can.includes('company') ? <Link href="/admin/billing/company" className="linkbtn">Add company details</Link> : 'An Owner can add them under Billing.'}</p>
      </Dialog>
    );
  }
  return (
    <Dialog wide title="New invoice" lead="For a company that pays by bank transfer. The plan starts when you mark it paid." save="Send invoice" onClose={onClose} onSubmit={save} disabled={!base || !seller}>
      <Seg label="Plan" value={plan} onChange={(v) => { setPlan(v); setAmount(list(v, months)); }} options={['core', 'plus', 'enterprise'].map((p) => ({ id: p, label: shortPlan(p) }))} />
      <Seg label="For how long" value={months} onChange={(v) => { setMonths(v); setAmount(list(plan, v)); }} options={LENGTHS.map((n) => ({ id: String(n), label: plural(n, 'month') }))} />
      <div className="adm-two top">
        <Naira label="Price before VAT" value={amount} onChange={setAmount} hint={base && seller ? <>With {percent}% VAT: <strong>{money(base + vat)}</strong></> : undefined} />
        <DateField label="Pay by" value={due} onChange={setDue} from={new Date()} required days={[7, 14, 30]} />
      </div>
      <div className="adm-two">
        <label className="field"><span>Company name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={160} required /></label>
        <label className="field"><span>Send it to</span><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
      </div>
      <div className="adm-two">
        <label className="field"><span>Address (optional)</span><input className="input" value={address} onChange={(e) => setAddress(e.target.value)} maxLength={400} /></label>
        <label className="field"><span>Their tax ID (optional)</span><input className="input" value={taxId} onChange={(e) => setTaxId(e.target.value)} maxLength={60} /></label>
      </div>
      <label className="field"><span>Note on the invoice (optional)</span><input className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Purchase order 4471" /></label>
      {sub ? <p className="small adm-say">They pay online now. Once this is marked paid, automatic payments stop{plan === c.plan ? ' and this time is added to what they already paid for' : ''}.</p> : null}
      <p className="small adm-say">The workspace's owners get a copy.</p>
    </Dialog>
  );
}

function MarkPaid({ i, onClose, onSaved }: { i: StaffInvoice; onClose: () => void; onSaved: (r: Answer) => void }) {
  const send = useSend();
  const toast = useToast();
  const [on, setOn] = useState(inputDate(new Date()));
  const [notify, setNotify] = useState(true);
  const [reason, setReason] = useState('');
  async function save() {
    onSaved(await send<Answer>(`/v1/admin/invoices/${i.id}/paid`, { method: 'POST', body: { paidAt: new Date(`${on}T12:00:00+01:00`).toISOString(), notify, reason } }));
    toast(`${i.number} is paid. ${shortPlan(i.plan)} is on`);
  }
  return (
    <Dialog title={`Mark ${i.number} as paid`} lead={`${money(i.totalKobo)} from ${i.customer}.`} save="Mark as paid" onClose={onClose} onSubmit={save}>
      <p className="small adm-say">Check the money is in your bank account first. This turns on {shortPlan(i.plan)} for {plural(i.months, 'month')}.</p>
      <label className="field"><span>Date it arrived</span><input className="input" type="date" value={on} max={inputDate(new Date())} onChange={(e) => setOn(e.target.value)} required /></label>
      <Reason value={reason} onChange={setReason} example="Bank reference FBN 99812" />
      <label className="check-line"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />Email the workspace's owners a receipt</label>
    </Dialog>
  );
}

function CancelInvoice({ i, onClose, onSaved }: { i: StaffInvoice; onClose: () => void; onSaved: (r: Answer) => void }) {
  const send = useSend();
  const toast = useToast();
  const [reason, setReason] = useState('');
  async function save() {
    onSaved(await send<Answer>(`/v1/admin/invoices/${i.id}/void`, { method: 'POST', body: { reason } }));
    toast(`${i.number} is cancelled`);
  }
  return (
    <Dialog danger title={`Cancel ${i.number}?`} lead={`${money(i.totalKobo)} to ${i.customer}.`} save="Cancel invoice" onClose={onClose} onSubmit={save}>
      <p className="small adm-say">Its page will say it was cancelled. The number is never used again. We don't email them, so tell them if they already have it.</p>
      <Reason value={reason} onChange={setReason} example="Wrong company name" />
    </Dialog>
  );
}

export function InvoiceActions({ i, onSaved }: { i: StaffInvoice; onSaved: (r: Answer) => void }) {
  const send = useSend();
  const toast = useToast();
  const [dialog, setDialog] = useState<'paid' | 'cancel' | null>(null);
  const [busy, setBusy] = useState(false);
  async function again() {
    setBusy(true);
    try {
      onSaved(await send<Answer>(`/v1/admin/invoices/${i.id}/send`, { method: 'POST', body: {} }));
      toast(`${i.number} sent again to ${i.email}`);
    } catch (err) {
      if (!isCancelled(err)) toast((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  const common = { i, onSaved, onClose: () => setDialog(null) };
  return (
    <span className="adm-sure">
      <button className="linkbtn" onClick={() => setDialog('paid')}>Mark paid</button>
      <button className="linkbtn quiet" disabled={busy} onClick={again}>Send again</button>
      <button className="linkbtn quiet" onClick={() => setDialog('cancel')}>Cancel</button>
      {dialog === 'paid' ? <MarkPaid {...common} /> : dialog === 'cancel' ? <CancelInvoice {...common} /> : null}
    </span>
  );
}
