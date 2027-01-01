'use client';

import Link from 'next/link';
import { useState } from 'react';
import useSWR from 'swr';

import { isCancelled, useSend } from '@/components/admin/frame';
import { EmailOff, MessagesHead, type EmailInfo, type EmailList } from '@/components/admin/messages';
import { FormError, Skeleton, useToast } from '@/components/ui';
import { SectionHead } from '@/components/widgets';
import { fetcher } from '@/lib/api';

const GROUPS = [
  { id: 'automatic', title: 'Welcome and tips', tip: 'Off until you switch them on. Tips go only to confirmed addresses, with an unsubscribe link.' },
  { id: 'billing', title: 'Plans and payments', tip: 'These always go out, because customers rely on them. You can change the wording.' },
] as const;

export default function EmailsPage() {
  const send = useSend();
  const toast = useToast();
  const { data, error, mutate } = useSWR<EmailList>('/v1/admin/emails', fetcher);
  const [busy, setBusy] = useState<string | null>(null);
  async function flip(e: EmailInfo) {
    setBusy(e.key);
    try {
      void mutate(await send<EmailList>(`/v1/admin/emails/${e.key}/switch`, { method: 'PUT', body: { enabled: !e.on } }), { revalidate: false });
      toast(`${e.name} is ${e.on ? 'off' : 'on'}`);
    } catch (err) {
      if (!isCancelled(err)) toast((err as Error).message, true);
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className="stack">
      <MessagesHead lead="What Fortis sends by itself, and the words it uses." />
      {data && !data.ready ? <EmailOff /> : null}
      {!data ? <section className="card card-pad">{error ? <FormError message={(error as Error).message} /> : <Skeleton h={280} />}</section> : GROUPS.map((g) => (
        <section className="card" key={g.id}>
          <SectionHead title={g.title} tip={g.tip} />
          <ul className="adm-emails">
            {data.emails.filter((e) => e.group === g.id).map((e) => (
              <li key={e.key}>
                <Link href={`/admin/messages/emails/${e.key}`}>
                  <strong>{e.name}</strong>
                  <small>{e.when}</small>
                </Link>
                <span className="meta">{[e.edited ? 'Your wording' : null, e.sent30 ? `${e.sent30} sent in 30 days` : null].filter(Boolean).join(', ')}</span>
                {e.optional ? (
                  <label className="adm-toggle">
                    <input type="checkbox" role="switch" checked={e.on} disabled={busy === e.key} onChange={() => void flip(e)} aria-label={e.name} />
                    <span>{e.on ? 'On' : 'Off'}</span>
                  </label>
                ) : <span className="muted small always">Always on</span>}
                <Link className="linkbtn" href={`/admin/messages/emails/${e.key}`} aria-label={`Edit or test ${e.name}`}>Edit or test</Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <p className="small adm-say">Emails to confirm an address, set a password or warn about a changed account keep fixed wording, for safety.</p>
    </div>
  );
}
