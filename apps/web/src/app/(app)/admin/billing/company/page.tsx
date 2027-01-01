'use client';

import { useEffect, useState, type FormEvent } from 'react';
import useSWR from 'swr';

import { isCancelled, useSend } from '@/components/admin/frame';
import { BillingHead } from '@/components/admin/money';
import { day } from '@/components/admin/parts';
import type { Company } from '@/components/admin/types';
import { useSession } from '@/components/session';
import { FormError, Skeleton, useToast } from '@/components/ui';
import { SectionHead } from '@/components/widgets';
import { fetcher } from '@/lib/api';

const KEY = '/v1/admin/company';
type Form = Omit<Company, 'updatedAt'>;
const EMPTY: Form = { legalName: '', address: '', taxId: '', bankName: '', accountName: '', accountNumber: '' };

export default function CompanyPage() {
  const { staff } = useSession();
  const send = useSend();
  const toast = useToast();
  const { data, error, mutate } = useSWR<{ company: Company | null }>(KEY, fetcher, { revalidateOnFocus: false });
  const [form, setForm] = useState<Form>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!data?.company) return;
    const { updatedAt: _, ...rest } = data.company;
    setForm(rest);
  }, [data]);
  const can = staff?.can.includes('company');
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      void mutate(await send<{ company: Company }>(KEY, { method: 'PUT', body: form }), { revalidate: false });
      toast('Company details saved');
    } catch (err) {
      if (!isCancelled(err)) setProblem((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const field = (k: keyof Form, label: string, extra: object = {}) => <label className="field"><span>{label}</span><input className="input" value={form[k]} onChange={set(k)} disabled={!can} required {...extra} /></label>;
  return (
    <div className="stack">
      <BillingHead lead="What invoices say about you, and where customers send the money." />
      {!data ? <section className="card card-pad">{error ? <FormError message={(error as Error).message} /> : <Skeleton h={320} />}</section> : (
        <form className="adm-write" onSubmit={save}>
          <section className="card">
            <SectionHead title="Your company" />
            <div className="card-pad">
              {field('legalName', 'Registered name', { minLength: 2, maxLength: 160, placeholder: 'As on your CAC certificate' })}
              <label className="field"><span>Address</span><textarea className="textarea" rows={3} value={form.address} onChange={set('address')} disabled={!can} required minLength={5} maxLength={400} /></label>
              {field('taxId', 'Tax ID (TIN)', { required: false, maxLength: 60 })}
            </div>
          </section>
          <section className="card">
            <SectionHead title="Bank account" />
            <div className="card-pad">
              {field('bankName', 'Bank', { minLength: 2, maxLength: 100 })}
              {field('accountName', 'Account name', { minLength: 2, maxLength: 160 })}
              {field('accountNumber', 'Account number', { inputMode: 'numeric', pattern: '\\d{10}', title: '10 digits', maxLength: 10 })}
              <p className="small adm-say">Check the number twice. Customers will send money to it. Invoices you've already sent keep the old details.</p>
              <FormError message={problem} />
              {can ? <div className="adm-save"><button className="btn btn-primary" disabled={busy}>{busy ? <span className="spinner" /> : null} Save details</button>{data.company ? <small className="small">Last changed {day(data.company.updatedAt)}</small> : null}</div> : <p className="small adm-say">Only an Owner can change these.</p>}
            </div>
          </section>
        </form>
      )}
    </div>
  );
}
