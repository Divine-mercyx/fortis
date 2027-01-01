'use client';

import { useState } from 'react';
import useSWR from 'swr';

import { PLANS } from '@fortis/shared';

import { DateField, Dialog, endOf, Seg } from '@/components/admin/dialogs';
import { isCancelled, useSend } from '@/components/admin/frame';
import { BillingHead, fromKobo, Naira, toKobo } from '@/components/admin/money';
import { day, money, plural, shortPlan } from '@/components/admin/parts';
import type { DiscountCode } from '@/components/admin/types';
import { Plus, Sparkle } from '@/components/icons';
import { CopyButton, Empty, FormError, Skeleton, useToast } from '@/components/ui';
import { fetcher } from '@/lib/api';

const KEY = '/v1/admin/discounts';
type List = { codes: DiscountCode[] };

const stateOf = (c: DiscountCode) => (c.endedAt ? 'stopped' : c.expiresAt && new Date(c.expiresAt) <= new Date() ? 'ended' : c.maxUses !== null && c.uses >= c.maxUses ? 'used' : 'live');
const STATE = { live: ['Live', 'p-ok'], stopped: ['Stopped', 'p-mute'], ended: ['Ended', 'p-mute'], used: ['Used up', 'p-mute'] } as const;
const off = (c: { percentOff: number | null; amountOffKobo: number | null }) => (c.percentOff ? `${c.percentOff}%` : money(c.amountOffKobo ?? 0));
const lasts = (m: number | null) => (m === null ? 'every month' : m === 1 ? 'the first month' : `the first ${m} months`);

function NewCode({ onClose, onSaved }: { onClose: () => void; onSaved: (l: List) => void }) {
  const send = useSend();
  const toast = useToast();
  const [code, setCode] = useState('');
  const [kind, setKind] = useState<'percent' | 'amount'>('percent');
  const [percent, setPercent] = useState('20');
  const [amount, setAmount] = useState(fromKobo(50_000_00));
  const [plan, setPlan] = useState('');
  const [months, setMonths] = useState('1');
  const [max, setMax] = useState('');
  const [until, setUntil] = useState('');
  const take = kind === 'percent' ? { percentOff: Number(percent) || null, amountOffKobo: null } : { percentOff: null, amountOffKobo: toKobo(amount) };
  const list = PLANS[(plan || 'core') as 'core'].monthlyPriceKobo ?? 0;
  const cut = take.percentOff ? (list * take.percentOff) / 100 : (take.amountOffKobo ?? 0);
  async function save() {
    onSaved(await send<List>(KEY, { method: 'POST', body: { code, ...take, plan: plan || null, months: months === 'all' ? null : Number(months), maxUses: max ? Number(max) : null, expiresAt: until ? endOf(until) : null } }));
    toast(`${code} is live`);
  }
  return (
    <Dialog title="New discount code" save="Make the code" onClose={onClose} onSubmit={save} disabled={!take.percentOff && !take.amountOffKobo}>
      <label className="field"><span>Code</span><input className="input mono" value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} minLength={4} maxLength={20} required placeholder="LAUNCH20" autoComplete="off" /><small className="hint">What customers type when they pay. 4 to 20 letters and numbers.</small></label>
      <Seg label="Takes off" value={kind} onChange={setKind} options={[{ id: 'percent', label: 'A percentage' }, { id: 'amount', label: 'An amount' }]} />
      {kind === 'percent' ? <label className="field"><span>Percent off</span><input className="input" type="number" min={1} max={90} value={percent} onChange={(e) => setPercent(e.target.value)} required /></label> : <Naira label="Amount off each month, before VAT" value={amount} onChange={setAmount} />}
      <Seg label="Plan" value={plan} onChange={setPlan} options={[{ id: '', label: 'Core and Plus' }, { id: 'core', label: 'Core' }, { id: 'plus', label: 'Plus' }]} />
      <Seg label="Lasts for" value={months} onChange={setMonths} options={[{ id: '1', label: 'First month' }, { id: '3', label: '3 months' }, { id: '12', label: '12 months' }, { id: 'all', label: 'Every month' }]} />
      <div className="adm-two top">
        <label className="field"><span>How many customers (optional)</span><input className="input" type="number" min={1} value={max} onChange={(e) => setMax(e.target.value)} placeholder="No limit" /></label>
        <DateField label="Last day (optional)" value={until} onChange={setUntil} from={new Date()} days={[7, 30]} />
      </div>
      {cut > 0 && cut < list ? <p className="small adm-say">{shortPlan(plan || 'core')} becomes <strong>{money(list - cut)}</strong> plus VAT for {lasts(months === 'all' ? null : Number(months))}, instead of {money(list)}.</p> : null}
    </Dialog>
  );
}

export default function DiscountsPage() {
  const send = useSend();
  const toast = useToast();
  const { data, error, mutate } = useSWR<List>(KEY, fetcher);
  const [making, setMaking] = useState(false);
  const [stopping, setStopping] = useState<DiscountCode | null>(null);
  const [busy, setBusy] = useState(false);
  const saved = (l: List) => void mutate(l, { revalidate: false });
  async function stop(c: DiscountCode) {
    setBusy(true);
    try {
      saved(await send<List>(`${KEY}/${c.id}/stop`, { method: 'POST', body: {} }));
      toast(`${c.code} is stopped`);
    } catch (err) {
      if (!isCancelled(err)) toast((err as Error).message, true);
    } finally {
      setBusy(false);
      setStopping(null);
    }
  }
  return (
    <div className="stack">
      <BillingHead lead="Codes customers type when they pay for a plan." action={<button className="btn btn-primary btn-sm" onClick={() => setMaking(true)}><Plus /> New code</button>} />
      <section className="card">
        {!data ? <div className="card-pad">{error ? <FormError message={(error as Error).message} /> : <Skeleton h={160} />}</div> : data.codes.length ? (
          <div className="table-wrap">
            <table className="table adm-table">
              <thead><tr><th>Code</th><th>Takes off</th><th>Used by</th><th className="num">Given so far</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                {data.codes.map((c) => {
                  const s = stateOf(c);
                  return (
                    <tr key={c.id}>
                      <td><span className="adm-sure"><strong className="mono">{c.code}</strong><CopyButton text={c.code} label="Copy" /></span></td>
                      <td data-label="Takes off"><span className="t-title">{off(c)}</span><small className="adm-sub">{c.plan ? shortPlan(c.plan) : 'Core and Plus'}, {lasts(c.months)}</small></td>
                      <td data-label="Used by">{plural(c.uses, 'customer')}<small className="adm-sub">{c.maxUses ? `of ${c.maxUses}` : 'No limit'}</small></td>
                      <td data-label="Given so far" className="num">{money(c.givenKobo)}</td>
                      <td data-label="Status"><span className={`pill ${STATE[s][1]}`}>{STATE[s][0]}</span><small className="adm-sub">{s === 'live' && c.expiresAt ? `Until ${day(c.expiresAt)}` : ''}</small></td>
                      <td data-label="Actions" className={s === 'live' ? '' : 'none'}>{s !== 'live' ? null : stopping?.id === c.id ? <span className="adm-sure"><button className="linkbtn danger" disabled={busy} onClick={() => void stop(c)}>Stop {c.code}</button><button className="linkbtn quiet" onClick={() => setStopping(null)}>Keep it</button></span> : <button className="linkbtn quiet" onClick={() => setStopping(c)}>Stop</button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <Empty icon={<Sparkle />} title="No codes yet" text="Make one for a launch offer or a partner." />}
      </section>
      <p className="small adm-note">Each workspace can use a code once. If you stop one, customers already on it keep the months they were promised.</p>
      {making ? <NewCode onClose={() => setMaking(false)} onSaved={saved} /> : null}
    </div>
  );
}
