'use client';

import { useState } from 'react';
import useSWR from 'swr';

import { isCancelled, useSend } from '@/components/admin/frame';
import type { StaffMember } from '@/components/admin/types';
import { useSession } from '@/components/session';
import { FormError, Skeleton, useToast } from '@/components/ui';
import { SectionHead } from '@/components/widgets';
import { fetcher } from '@/lib/api';

const ROLES = [
  { id: 'support', label: 'Support', can: 'See customers, edit details, help with sign-in, write notes, run the banner' },
  { id: 'finance', label: 'Finance', can: 'See customers, change plans, add time, refund, send invoices, make discount codes, write notes' },
  { id: 'owner', label: 'Owner', can: 'Everything, including suspending customers, emails and staff' },
];

export default function StaffPage() {
  const { user, staff } = useSession();
  const send = useSend();
  const toast = useToast();
  const owner = staff?.role === 'owner';
  const { data, error: failed, mutate } = useSWR<{ staff: StaffMember[] }>(owner ? '/v1/admin/staff' : null, fetcher);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('support');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  async function run(path: string, init: { method: string; body?: unknown }, done: string) {
    setBusy(true);
    setError(null);
    try {
      void mutate(await send<{ staff: StaffMember[] }>(path, init), { revalidate: false });
      toast(done);
      return true;
    } catch (err) {
      if (!isCancelled(err)) setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (!owner) return <p className="lead">Only owners can manage staff.</p>;
  return (
    <div className="stack">
      <div className="page-head adm-head"><div><h1>Staff</h1><p className="lead">Who can open the admin area, and what they can do there.</p></div></div>
      <div className="grid-2">
        <section className="card">
          <SectionHead title="People" />
          {!data ? <div className="card-pad">{failed ? <FormError message={(failed as Error).message} /> : <Skeleton h={120} />}</div> : (
            <ul className="list adm-team">
              {data.staff.map((p) => (
                <li key={p.id}>
                  <span className="who">
                    <strong>{p.name}{p.id === user.id ? ' (you)' : ''}</strong>
                    <small>{p.email}</small>
                    {!p.verified || !p.twoFactor ? <small className="flags">{p.verified ? null : <em>Email not confirmed</em>}{p.twoFactor ? null : <em>2FA off</em>}<em>Can't open admin yet</em></small> : null}
                  </span>
                  <span className="meta">{p.role[0]!.toUpperCase() + p.role.slice(1)}</span>
                  {p.fixed || p.id === user.id ? null : removing === p.id ? (
                    <span className="adm-sure"><button className="btn btn-danger btn-sm" disabled={busy} onClick={async () => { await run(`/v1/admin/staff/${p.id}`, { method: 'DELETE' }, `${p.name} removed`); setRemoving(null); }}>Remove</button><button className="linkbtn quiet" onClick={() => setRemoving(null)}>Keep</button></span>
                  ) : <button className="linkbtn quiet" onClick={() => setRemoving(p.id)} aria-label={`Remove ${p.name}`}>Remove</button>}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="card">
          <SectionHead title="Add someone" />
          <form className="card-pad" onSubmit={async (e) => { e.preventDefault(); if (await run('/v1/admin/staff', { method: 'PUT', body: { email, role } }, 'Added to staff')) setEmail(''); }}>
            <FormError message={error} />
            <label className="field"><span>Their Fortis email</span><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required placeholder="name@company.com" /><small className="hint">They need a Fortis account first.</small></label>
            <fieldset className="adm-roles">
              <legend>Role</legend>
              {ROLES.map((r) => <label key={r.id} className={role === r.id ? 'on' : ''}><input type="radio" name="role" checked={role === r.id} onChange={() => setRole(r.id)} /><span><strong>{r.label}</strong><small>{r.can}</small></span></label>)}
            </fieldset>
            <button className="btn btn-primary btn-sm" disabled={busy}>{busy ? <span className="spinner" /> : null} Add to staff</button>
          </form>
        </section>
      </div>
    </div>
  );
}
