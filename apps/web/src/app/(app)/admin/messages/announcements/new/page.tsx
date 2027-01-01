'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';

import { Dialog, Seg } from '@/components/admin/dialogs';
import { useSend } from '@/components/admin/frame';
import { AUDIENCES, audienceName, Details, EmailPreview, type AnnouncementList } from '@/components/admin/messages';
import { plural } from '@/components/admin/parts';
import { useSession } from '@/components/session';
import { useToast } from '@/components/ui';
import { SectionHead } from '@/components/widgets';
import { fetcher } from '@/lib/api';

type Count = { recipients: number; unsubscribed: number; unconfirmed: number };

export default function NewAnnouncementPage() {
  const send = useSend();
  const toast = useToast();
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const { user } = useSession();
  const area = useRef<HTMLTextAreaElement>(null);
  const [kind, setKind] = useState<'news' | 'service'>('news');
  const [audience, setAudience] = useState('everyone');
  const [people, setPeople] = useState<'owners' | 'all'>('owners');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('Hello {{first_name}},\n\n');
  const [buttonLabel, setButtonLabel] = useState('');
  const [buttonUrl, setButtonUrl] = useState('');
  const [asking, setAsking] = useState(false);
  const { data: count, mutate: recount } = useSWR<Count>(`/v1/admin/announcements/audience?kind=${kind}&audience=${audience}&people=${people}`, fetcher, { keepPreviousData: true });
  const written = subject.trim().length > 0 && body.replace(/\{\{.*?\}\}/g, '').trim().length > 10;
  const message = { kind, subject, body, buttonLabel, buttonUrl };

  async function sendAll() {
    try {
      const list = await send<AnnouncementList>('/v1/admin/announcements', { method: 'POST', body: { ...message, audience, people, expected: count!.recipients } });
      await mutate('/v1/admin/announcements', list, { revalidate: false });
      toast('Sending');
      router.push('/admin/messages/announcements');
    } catch (err) {
      void recount();
      throw err;
    }
  }
  const left = count ? [count.unconfirmed ? `${count.unconfirmed} with an unconfirmed email` : null, count.unsubscribed ? `${count.unsubscribed} who unsubscribed` : null].filter(Boolean).join(' and ') : '';
  return (
    <div className="stack">
      <div className="page-head adm-head"><div><p className="adm-back"><Link href="/admin/messages/announcements">Announcements</Link></p><h1>New announcement</h1></div></div>
      <div className="adm-write">
        <section className="card">
          <SectionHead title="Write it" />
          <form className="card-pad" onSubmit={(e) => { e.preventDefault(); setAsking(true); }}>
            <Seg label="Type" value={kind} onChange={setKind} options={[{ id: 'news', label: 'News' }, { id: 'service', label: 'Important notice' }]} />
            <p className="small adm-say">{kind === 'news' ? 'Product news and offers. Each email has an unsubscribe link.' : 'Only for things customers must know, such as a change to their service or price. It also reaches people who unsubscribed from news.'}</p>
            <div className="adm-two">
              <label className="field"><span>Customers</span><select className="select" value={audience} onChange={(e) => setAudience(e.target.value)}>{AUDIENCES.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</select></label>
              <label className="field"><span>In each workspace</span><select className="select" value={people} onChange={(e) => setPeople(e.target.value as 'owners')}><option value="owners">Owners only</option><option value="all">The whole team</option></select></label>
            </div>
            <label className="field"><span>Subject</span><input className="input" value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={150} required /></label>
            <label className="field"><span>Message</span><textarea ref={area} className="textarea" rows={9} value={body} onChange={(e) => setBody(e.target.value)} maxLength={8000} required /></label>
            <Details vars={[{ name: 'first_name', label: 'First name' }]} target={area} value={body} onChange={setBody} />
            <p className="small adm-say">Leave an empty line between paragraphs.</p>
            <div className="adm-two">
              <label className="field"><span>Button text (optional)</span><input className="input" value={buttonLabel} onChange={(e) => setButtonLabel(e.target.value)} maxLength={40} required={Boolean(buttonUrl)} /></label>
              <label className="field"><span>Button address</span><input className="input" type="url" value={buttonUrl} onChange={(e) => setButtonUrl(e.target.value)} maxLength={500} pattern="https://.*" required={Boolean(buttonLabel)} placeholder="https://" /></label>
            </div>
            <div className="adm-save">
              <button className="btn btn-primary btn-sm" disabled={!written || !count?.recipients}>{count ? `Send to ${plural(count.recipients, 'person', 'people')}` : 'Send'}</button>
              {left ? <span className="small">Leaves out {left}.</span> : null}
            </div>
          </form>
        </section>
        <EmailPreview path="/v1/admin/announcements" body={message} ready={written} to={user.email} />
      </div>
      {asking && count ? (
        <Dialog title={`Send to ${plural(count.recipients, 'person', 'people')}?`} lead="Sending starts straight away and can't be undone." save="Send now" onClose={() => setAsking(false)} onSubmit={sendAll}>
          <dl className="kv adm-kv"><dt>Subject</dt><dd>{subject}</dd><dt>Customers</dt><dd>{audienceName(audience)}, {people === 'owners' ? 'owners only' : 'whole teams'}</dd><dt>Type</dt><dd>{kind === 'news' ? 'News' : 'Important notice'}</dd></dl>
        </Dialog>
      ) : null}
    </div>
  );
}
