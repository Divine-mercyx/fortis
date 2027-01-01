'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { PLAN_IDS } from '@fortis/shared';

import { FormError, Modal, useToast } from '@/components/ui';

import { isCancelled, useSend } from './frame';
import { day, planName, shortPlan } from './parts';
import type { CustomerDetail, Member } from './types';

type Common = { data: CustomerDetail; onClose: () => void; onSaved: (d: CustomerDetail) => void };

const DAY = 86_400_000;
/** A date input's value, in Lagos. */
const inputDate = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
/** The end of that day in Lagos. */
const endOf = (value: string) => new Date(`${value}T23:59:59+01:00`).toISOString();

/** A date and time input's value, in Lagos, and back. */
export const lagosInput = (d: Date) => d.toLocaleString('sv-SE', { timeZone: 'Africa/Lagos' }).slice(0, 16).replace(' ', 'T');
export const lagosIso = (value: string) => { const d = new Date(`${value}:00+01:00`); return Number.isNaN(d.getTime()) ? '' : d.toISOString(); };

export function Dialog({ title, lead, save, onClose, onSubmit, children, danger = false, disabled = false, wide = false }: {
  title: string; lead?: string; save: string; onClose: () => void; onSubmit: () => Promise<void>; children: ReactNode; danger?: boolean; disabled?: boolean; wide?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit();
      onClose();
    } catch (err) {
      if (!isCancelled(err)) setError((err as Error).message);
      setBusy(false);
    }
  }
  return createPortal(
    <Modal title={title} lead={lead} onClose={onClose} wide={wide}>
      <form onSubmit={submit}>
        <FormError message={error} />
        {children}
        <div className="modal-actions">
          <button type="button" className="btn btn-outline" onClick={onClose}>Cancel</button>
          <button className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={busy || disabled}>{busy ? <span className="spinner" /> : null} {save}</button>
        </div>
      </form>
    </Modal>,
    document.body,
  );
}

const Reason = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
  <label className="field">
    <span>Reason</span>
    <input className="input" value={value} onChange={(e) => onChange(e.target.value)} minLength={5} maxLength={500} required placeholder="Paid by transfer, invoice 104" />
    <small className="hint">Kept in the staff record. The customer doesn't see it.</small>
  </label>
);

const Notify = ({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) => (
  <label className="check-line"><input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />Email the workspace's owners about this</label>
);

export function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { id: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="field" role="radiogroup" aria-label={label}>
      <span>{label}</span>
      <div className="seg adm-seg">
        {options.map((o) => <button key={o.id} type="button" role="radio" aria-checked={value === o.id} className={value === o.id ? 'on' : ''} onClick={() => onChange(o.id)}>{o.label}</button>)}
      </div>
    </div>
  );
}

function DateField({ label, value, onChange, from, required, hint, days = [7, 14, 30] }: { label: string; value: string; onChange: (v: string) => void; from: Date; required?: boolean; hint?: string; days?: number[] }) {
  const min = inputDate(new Date(Math.max(Date.now(), from.getTime() + DAY)));
  return (
    <div className="field">
      <label><span>{label}</span><input className="input" type="date" value={value} min={min} onChange={(e) => onChange(e.target.value)} required={required} /></label>
      <div className="adm-quick">
        {days.map((n) => <button key={n} type="button" onClick={() => onChange(inputDate(new Date(from.getTime() + n * DAY)))}>{n} days</button>)}
        {!required && value ? <button type="button" onClick={() => onChange('')}>No end date</button> : null}
      </div>
      {hint ? <small className="hint">{hint}</small> : null}
    </div>
  );
}

export function ChangePlan({ data, onClose, onSaved }: Common) {
  const send = useSend();
  const toast = useToast();
  const { customer: c, subscription: sub, grant } = data;
  const [plan, setPlan] = useState<string>(c.plan === 'free' ? 'core' : c.plan);
  const [kind, setKind] = useState<'trial' | 'agreement'>(grant?.kind ?? (c.plan === 'free' ? 'trial' : 'agreement'));
  const [until, setUntil] = useState(grant?.endsAt ? inputDate(new Date(grant.endsAt)) : c.plan === 'free' ? inputDate(new Date(Date.now() + 14 * DAY)) : '');
  const [stop, setStop] = useState(false);
  const [notify, setNotify] = useState(true);
  const [reason, setReason] = useState('');
  const free = plan === 'free';

  async function save() {
    const saved = await send<CustomerDetail>(`/v1/admin/customers/${c.id}/plan`, {
      method: 'POST',
      body: { plan, kind, endsAt: free || !until ? null : endOf(until), stopPayments: stop, notify, reason },
    });
    onSaved(saved);
    toast(`${c.name} is on ${planName(plan)}`);
  }

  return (
    <Dialog title="Change plan" lead={`${c.name} is on ${planName(c.plan)} now. The new plan starts straight away.`} save={free ? 'Move to Free' : kind === 'trial' ? `Start ${shortPlan(plan)} trial` : `Set ${shortPlan(plan)}`} onClose={onClose} onSubmit={save} danger={free} disabled={Boolean(sub) && !stop}>
      <Seg label="Plan" value={plan} onChange={setPlan} options={PLAN_IDS.map((p) => ({ id: p as string, label: shortPlan(p) }))} />
      {free ? (
        <p className="small adm-say">Paid features switch off now. Findings, scans and history are kept.</p>
      ) : (
        <>
          <Seg label="How it's paid" value={kind} onChange={setKind} options={[{ id: 'trial', label: 'Free trial' }, { id: 'agreement', label: 'Agreed directly' }]} />
          <DateField
            label={kind === 'trial' ? 'Trial ends' : 'Ends (optional)'}
            value={until}
            onChange={setUntil}
            from={new Date()}
            required={kind === 'trial'}
            days={kind === 'trial' ? [7, 14, 30] : [30, 90, 365]}
            hint={kind === 'trial' ? "They can pay any time to keep it. If they don't, they move to Free." : 'For a bank transfer or a contract. They move to Free after this date.'}
          />
        </>
      )}
      {sub ? (
        <div className="adm-warn">
          <strong>{c.name} pays online.</strong>
          <p>Changing the plan here ends that: no more automatic payments, and nothing is refunded. They have paid up to {day(sub.paidThrough ?? sub.currentPeriodEnd)}.</p>
          <label className="check-line"><input type="checkbox" checked={stop} onChange={(e) => setStop(e.target.checked)} />Stop their automatic payments</label>
        </div>
      ) : null}
      <Reason value={reason} onChange={setReason} />
      <Notify value={notify} onChange={setNotify} />
    </Dialog>
  );
}

export function Extend({ data, onClose, onSaved }: Common) {
  const send = useSend();
  const toast = useToast();
  const { customer: c, subscription: sub } = data;
  const end = new Date(c.endsAt!);
  const from = new Date(Math.max(end.getTime(), Date.now()));
  const [until, setUntil] = useState(inputDate(new Date(from.getTime() + 7 * DAY)));
  const [notify, setNotify] = useState(true);
  const [reason, setReason] = useState('');
  async function save() {
    onSaved(await send<CustomerDetail>(`/v1/admin/customers/${c.id}/extend`, { method: 'POST', body: { until: endOf(until), notify, reason } }));
    toast(`${shortPlan(c.plan)} now runs until ${day(endOf(until))}`);
  }
  return (
    <Dialog title="Add time for free" lead={`${planName(c.plan)} ${end < new Date() ? 'ended' : sub?.card && !sub.cancelAtPeriodEnd ? 'renews' : 'ends'} on ${day(end)}.`} save="Add time" onClose={onClose} onSubmit={save}>
      <DateField label="New date" value={until} onChange={setUntil} from={from} required hint={sub ? (sub.cancelAtPeriodEnd ? 'They already cancelled, so nothing is charged after it.' : sub.card ? "Their card won't be charged before this date." : 'Their next payment is due on this date.') : undefined} />
      <Reason value={reason} onChange={setReason} />
      <Notify value={notify} onChange={setNotify} />
    </Dialog>
  );
}

export function EditDetails({ data, onClose, onSaved }: Common) {
  const send = useSend();
  const toast = useToast();
  const { customer: c } = data;
  const [name, setName] = useState(c.name);
  const [billingEmail, setBillingEmail] = useState(data.billingEmail ?? '');
  const [reason, setReason] = useState('');
  async function save() {
    onSaved(await send<CustomerDetail>(`/v1/admin/customers/${c.id}`, { method: 'PATCH', body: { name, ...(data.billingEmail !== null ? { billingEmail } : {}), reason } }));
    toast('Details saved');
  }
  return (
    <Dialog title="Edit details" save="Save details" onClose={onClose} onSubmit={save} disabled={name.trim() === c.name && billingEmail.trim() === (data.billingEmail ?? '')}>
      <label className="field"><span>Workspace name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={120} required /></label>
      {data.billingEmail !== null ? <label className="field"><span>Billing email</span><input className="input" type="email" value={billingEmail} onChange={(e) => setBillingEmail(e.target.value)} required /><small className="hint">Receipts go here as well as to the owners.</small></label> : null}
      <Reason value={reason} onChange={setReason} />
    </Dialog>
  );
}

export function EditPerson({ data, member, onClose, onSaved }: Common & { member: Member }) {
  const send = useSend();
  const toast = useToast();
  const [name, setName] = useState(member.name);
  const [email, setEmail] = useState(member.email);
  const [reason, setReason] = useState('');
  const moved = email.trim().toLowerCase() !== member.email.toLowerCase();
  async function save() {
    onSaved(await send<CustomerDetail>(`/v1/admin/customers/${data.customer.id}/members/${member.id}`, { method: 'PATCH', body: { name, email, reason } }));
    toast('Saved');
  }
  return (
    <Dialog title={`Edit ${member.name}`} save="Save" onClose={onClose} onSubmit={save} disabled={!moved && name.trim() === member.name}>
      <label className="field"><span>Name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={120} required /></label>
      <label className="field"><span>Email</span><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
      {moved ? (
        <div className="adm-warn">
          <strong>Check this is really them first.</strong>
          <p>Whoever has the new address can set a new password. They'll be signed out everywhere, and we'll tell the old address about the change.</p>
        </div>
      ) : null}
      <Reason value={reason} onChange={setReason} />
    </Dialog>
  );
}
