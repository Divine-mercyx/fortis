'use client';

import Link from 'next/link';
import { useState } from 'react';
import useSWR from 'swr';

import { isCancelled, useSend } from '@/components/admin/frame';
import { audienceName, EmailOff, MessagesHead, type Announcement, type AnnouncementList } from '@/components/admin/messages';
import { plural } from '@/components/admin/parts';
import { Mail, Plus } from '@/components/icons';
import { Empty, FormError, Skeleton, useToast } from '@/components/ui';
import { fetcher } from '@/lib/api';
import { dateTime } from '@/lib/format';

const PILL = { sent: { label: 'Sent', cls: 'p-ok' }, sending: { label: 'Sending', cls: 'p-medium' }, stopped: { label: 'Stopped', cls: 'p-high' } };

export default function AnnouncementsPage() {
  const send = useSend();
  const toast = useToast();
  const { data, error, mutate } = useSWR<AnnouncementList>('/v1/admin/announcements', fetcher, { refreshInterval: (d) => (d?.announcements.some((a) => a.state === 'sending') ? 2_000 : 60_000) });
  const [busy, setBusy] = useState(false);
  async function resume(a: Announcement) {
    setBusy(true);
    try {
      void mutate(await send<AnnouncementList>(`/v1/admin/announcements/${a.id}/resume`, { method: 'POST', body: {} }), { revalidate: false });
    } catch (err) {
      if (!isCancelled(err)) toast((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      <MessagesHead lead="An email you write once and send to a group of customers." action={<Link href="/admin/messages/announcements/new" className="btn btn-primary btn-sm"><Plus /> New announcement</Link>} />
      {data && !data.ready ? <EmailOff /> : null}
      <section className="card">
        {!data ? <div className="card-pad">{error ? <FormError message={(error as Error).message} /> : <Skeleton h={160} />}</div> : data.announcements.length ? (
          <ul className="adm-emails sent">
            {data.announcements.map((a) => (
              <li key={a.id}>
                <div>
                  <strong>{a.subject}</strong>
                  <small>{audienceName(a.audience)}, {a.people === 'owners' ? 'owners only' : 'whole teams'}. {a.by}, {dateTime(a.createdAt)}</small>
                  {a.error ? <small className="stop">{a.error} <button className="linkbtn" disabled={busy} onClick={() => void resume(a)}>Try again</button></small> : a.state === 'stopped' ? <small className="stop">Sending was interrupted. <button className="linkbtn" disabled={busy} onClick={() => void resume(a)}>Carry on</button></small> : null}
                </div>
                <span className="meta">{a.sent === a.total ? plural(a.total, 'person', 'people') : `${a.sent} of ${plural(a.total, 'person', 'people')}`}{a.failed ? `, ${a.failed} failed` : ''}{a.skipped ? `, ${a.skipped} unsubscribed` : ''}</span>
                <span className={`pill ${PILL[a.state].cls}`}>{PILL[a.state].label}</span>
              </li>
            ))}
          </ul>
        ) : <Empty icon={<Mail />} title="Nothing sent yet" text="Write to everyone, or only to customers on one plan." />}
      </section>
    </div>
  );
}
