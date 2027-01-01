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
export const inputDate = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
/** The end of that day in Lagos. */
export const endOf = (value: string) => new Date(`${value}T23:59:59+01:00`).toISOString();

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

export const Reason = ({ value, onChange, example = 'Paid by transfer, invoice 104' }: { value: string; onChange: (v: string) => void; example?: string }) => (
  <label className="field">
    <span>Reason</span>
    <input className="input" value={value} onChange={(e) => onChange(e.target.value)} minLength={5} maxLength={500} required placeholder={example} />
    <small className="hint">Kept in the staff record. The customer doesn't see it.</small>
  </label>
);

export const Notify = ({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) => (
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

export function DateField({ label, value, onChange, from, required, hint, days = [7, 14, 30] }: { label: string; value: string; onChange: (v: string) => void; from: Date; required?: boolean; hint?: string; days?: number[] }) {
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

/** Signing someone out everywhere, and helping them in after a lost phone. */
export function HelpPerson({ data, member, onClose, onSaved }: Common & { member: Member }) {
  const send = useSend();
  const toast = useToast();
  const [what, setWhat] = useState<'phone' | 'out'>(member.twoFactor ? 'phone' : 'out');
  const [checked, setChecked] = useState(false);
  const [reason, setReason] = useState('');
  const phone = what === 'phone';
  const first = member.name.split(' ')[0];
  async function save() {
    onSaved(await send<CustomerDetail>(`/v1/admin/customers/${data.customer.id}/members/${member.id}/${phone ? 'lost-phone' : 'sign-out'}`, { method: 'POST', body: { reason } }));
    toast(phone ? `Link sent to ${member.email}` : `${first} is signed out`);
  }
  return (
    <Dialog title={`Help ${member.name}`} save={phone ? 'Send the link' : 'Sign out everywhere'} onClose={onClose} onSubmit={save} disabled={phone && !checked}>
      {member.twoFactor ? <Seg label="What happened" value={what} onChange={setWhat} options={[{ id: 'phone', label: 'Lost their 2FA phone' }, { id: 'out', label: 'Sign out everywhere' }]} /> : null}
      {phone ? (
        <>
          <p className="small adm-say">We email {member.email} a link that turns off two-factor sign-in. It works once, for 24 hours. They still need their password, and nothing changes until they use it.</p>
          <div className="adm-warn">
            <strong>Check this is really them first.</strong>
            <p>Ask if they still have a recovery code, which gets them in without this. Then call them, or ask something only they would know.</p>
            <label className="check-line"><input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />I checked it's really them</label>
          </div>
        </>
      ) : <p className="small adm-say">Signs {first} out on every device, for example after a lost laptop. They can sign in again with their password. Project keys keep working.</p>}
      <Reason value={reason} onChange={setReason} example={phone ? 'Lost phone, called back on the number we have' : 'Laptop stolen'} />
    </Dialog>
  );
}

export function Suspend({ data, onClose, onSaved }: Common) {
  const send = useSend();
  const toast = useToast();
  const { customer: c, subscription: sub } = data;
  const [note, setNote] = useState('');
  const [notify, setNotify] = useState(true);
  const [reason, setReason] = useState('');
  async function save() {
    onSaved(await send<CustomerDetail>(`/v1/admin/customers/${c.id}/suspend`, { method: 'POST', body: { note, notify, reason } }));
    toast(`${c.name} is suspended`);
  }
  return (
    <Dialog danger title={`Suspend ${c.name}?`} save="Suspend workspace" onClose={onClose} onSubmit={save}>
      <p className="small adm-say">Nobody in it can use the dashboard, and its project keys stop working straight away. Nothing is deleted{sub ? ", and they aren't charged while it lasts" : ''}. You can reopen it any time.</p>
      <label className="field"><span>Message to the customer (optional)</span><textarea className="textarea" rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Your bank reversed the last payment. Reply to us to sort it out." /><small className="hint">They see this when they sign in, and in the email.</small></label>
      <Reason value={reason} onChange={setReason} example="Payment reversed by their bank" />
      <Notify value={notify} onChange={setNotify} />
    </Dialog>
  );
}

export function Reopen({ data, onClose, onSaved }: Common) {
  const send = useSend();
  const toast = useToast();
  // Kept from when it opened: once saved, the customer is no longer suspended while this is still closing.
  const [{ customer: c, subscription: sub, grant, suspended }] = useState(data);
  const end = sub?.currentPeriodEnd ?? grant?.endsAt ?? null;
  const missed = Boolean(end && new Date(end) > new Date(suspended!.at));
  const [giveBack, setGiveBack] = useState(true);
  const [notify, setNotify] = useState(true);
  const [reason, setReason] = useState('');
  async function save() {
    onSaved(await send<CustomerDetail>(`/v1/admin/customers/${c.id}/reopen`, { method: 'POST', body: { giveBack, notify, reason } }));
    toast(`${c.name} is open again`);
  }
  return (
    <Dialog title={`Reopen ${c.name}?`} lead={`Suspended on ${day(suspended!.at)}.`} save="Reopen workspace" onClose={onClose} onSubmit={save}>
      <p className="small adm-say">Everyone can use the dashboard again, and the project keys work again.</p>
      {missed ? (
        <div className="field">
          <label className="check-line"><input type="checkbox" checked={giveBack} onChange={(e) => setGiveBack(e.target.checked)} />Add the time they missed to their plan</label>
          {!giveBack && new Date(end!) < new Date() ? <small className="hint">Their plan reached its end while suspended, so {sub?.card && !sub.cancelAtPeriodEnd ? 'their card is charged' : 'it is handled as due'} at the next daily run.</small> : null}
        </div>
      ) : null}
      <Reason value={reason} onChange={setReason} example="Payment sorted out" />
      <Notify value={notify} onChange={setNotify} />
    </Dialog>
  );
}
