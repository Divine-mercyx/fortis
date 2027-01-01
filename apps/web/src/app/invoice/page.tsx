'use client';

import { useEffect, useState } from 'react';

import { Logo } from '@/components/shell';
import { CopyButton, Skeleton } from '@/components/ui';
import { api } from '@/lib/api';

type Invoice = {
  number: string; status: 'open' | 'paid' | 'void'; plan: string; months: number; baseKobo: number; vatKobo: number; vatPercent: number; totalKobo: number; note: string;
  seller: { legalName: string; address: string; taxId: string; bankName: string; accountName: string; accountNumber: string };
  buyer: { name: string; address: string; taxId: string; email: string };
  issuedAt: string; dueAt: string; paidAt: string | null; periodStart: string | null; periodEnd: string | null;
};
const day = (v: string) => new Date(v).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });
const money = (n: number) => `₦${(n / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** An invoice a finance team can open, print or save without an account. The link's token stays in the address, so a refresh works. */
export default function InvoicePage() {
  const [i, setI] = useState<Invoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const read = () => {
      const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
      setError(null);
      if (!token) return setError("This link isn't complete. Ask hello@fortiswatchdog.com to send the invoice again.");
      api<Invoice>('/v1/invoices/view', { method: 'POST', body: { token } }).then((r) => { setI(r); document.title = `${r.number} · Fortis`; }, (e: Error) => setError(e.message));
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  if (error) return <main className="inv-page"><div className="inv inv-none"><Logo /><h1>We can't open this invoice</h1><p>{error}</p></div></main>;
  if (!i) return <main className="inv-page"><div className="inv"><Skeleton h={480} /></div></main>;
  return (
    <main className="inv-page">
      <div className="inv-bar"><span>{i.status === 'paid' ? `Paid on ${day(i.paidAt!)}. Thank you.` : i.status === 'void' ? "This invoice was cancelled. Please don't pay it." : `Please pay by ${day(i.dueAt)}.`}</span><button className="btn btn-outline btn-sm" onClick={() => window.print()}>Print or save as PDF</button></div>
      <article className="inv">
        <header>
          <div><Logo /><address><strong>{i.seller.legalName}</strong>{i.seller.address}{i.seller.taxId ? <span>Tax ID: {i.seller.taxId}</span> : null}</address></div>
          <div className="inv-no"><h1>Invoice</h1><p>{i.number}</p>{i.status !== 'open' ? <b className={i.status}>{i.status === 'paid' ? 'Paid' : 'Cancelled'}</b> : null}</div>
        </header>
        <div className="inv-who">
          <div><h2>Billed to</h2><address><strong>{i.buyer.name}</strong>{i.buyer.address}{i.buyer.taxId ? <span>Tax ID: {i.buyer.taxId}</span> : null}<span>{i.buyer.email}</span></address></div>
          <dl><dt>Issued</dt><dd>{day(i.issuedAt)}</dd><dt>Due</dt><dd>{day(i.dueAt)}</dd>{i.periodStart && i.periodEnd ? <><dt>Covers</dt><dd>{day(i.periodStart)} to {day(i.periodEnd)}</dd></> : null}</dl>
        </div>
        <table>
          <thead><tr><th>Description</th><th>Amount</th></tr></thead>
          <tbody><tr><td><strong>{i.plan}</strong>{i.months} {i.months === 1 ? 'month' : 'months'}</td><td>{money(i.baseKobo)}</td></tr></tbody>
          <tfoot>
            <tr><th>Subtotal</th><td>{money(i.baseKobo)}</td></tr>
            <tr><th>VAT ({i.vatPercent}%)</th><td>{money(i.vatKobo)}</td></tr>
            <tr className="total"><th>Total</th><td>{money(i.totalKobo)}</td></tr>
          </tfoot>
        </table>
        {i.status === 'open' ? (
          <section className="inv-bank">
            <h2>Pay by bank transfer</h2>
            <dl>
              <dt>Bank</dt><dd>{i.seller.bankName}</dd>
              <dt>Account name</dt><dd>{i.seller.accountName}</dd>
              <dt>Account number</dt><dd className="big">{i.seller.accountNumber} <CopyButton text={i.seller.accountNumber} label="Copy" /></dd>
              <dt>Reference</dt><dd>{i.number}</dd>
            </dl>
          </section>
        ) : null}
        {i.note ? <p className="inv-note">{i.note}</p> : null}
        <footer>Questions? Write to hello@fortiswatchdog.com. If you get a message saying our bank details changed, check with us first.</footer>
      </article>
    </main>
  );
}
