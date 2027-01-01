'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import useSWR from 'swr';

import { isCancelled, useSend } from '@/components/admin/frame';
import { Details, EmailPreview, type EmailInfo, type EmailList } from '@/components/admin/messages';
import { useSession } from '@/components/session';
import { FormError, Skeleton, useToast } from '@/components/ui';
import { SectionHead } from '@/components/widgets';
import { fetcher } from '@/lib/api';
import { dateTime } from '@/lib/format';

function Editor({ email, onSaved }: { email: EmailInfo; onSaved: (l: EmailList) => void }) {
  const send = useSend();
  const toast = useToast();
  const { user } = useSession();
  const area = useRef<HTMLTextAreaElement>(null);
  const [subject, setSubject] = useState(email.subject);
  const [body, setBody] = useState(email.body);
  const [buttonLabel, setButtonLabel] = useState(email.buttonLabel);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = subject !== email.subject || body !== email.body || buttonLabel !== email.buttonLabel;
  useEffect(() => {
    if (!changed) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed]);
  async function run(method: 'PUT' | 'DELETE', done: string) {
    setBusy(true);
    setError(null);
    try {
      const list = await send<EmailList>(`/v1/admin/emails/${email.key}`, { method, ...(method === 'PUT' ? { body: { subject, body, buttonLabel } } : {}) });
      const now = list.emails.find((e) => e.key === email.key)!;
      setSubject(now.subject);
      setBody(now.body);
      setButtonLabel(now.buttonLabel);
      onSaved(list);
      toast(done);
    } catch (err) {
      if (!isCancelled(err)) setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="adm-write">
      <section className="card">
        <SectionHead title="Wording" />
        <form className="card-pad" onSubmit={(e: FormEvent) => { e.preventDefault(); void run('PUT', 'Email saved'); }}>
          <FormError message={error} />
          <label className="field"><span>Subject</span><input className="input" value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={150} required /></label>
          <label className="field"><span>Message</span><textarea ref={area} className="textarea" rows={11} value={body} onChange={(e) => setBody(e.target.value)} maxLength={8000} required /></label>
          <Details vars={email.vars} target={area} value={body} onChange={setBody} />
          <p className="small adm-say">Leave an empty line between paragraphs.{email.vars.some((v) => v.required) ? ' Details marked * must stay in the message.' : ''}</p>
          {buttonLabel !== null ? <label className="field"><span>Button text</span><input className="input" value={buttonLabel} onChange={(e) => setButtonLabel(e.target.value)} maxLength={40} required /></label> : null}
          <div className="adm-save">
            <button className="btn btn-primary btn-sm" disabled={busy || !changed}>{busy ? <span className="spinner" /> : null} Save email</button>
            {email.edited ? <button type="button" className="linkbtn quiet" disabled={busy} onClick={() => void run('DELETE', 'Original wording is back')}>Use the original wording</button> : null}
          </div>
          {email.edited && email.updatedAt ? <p className="small adm-say last">Last changed {dateTime(email.updatedAt)}{email.updatedBy ? ` by ${email.updatedBy}` : ''}.</p> : null}
        </form>
      </section>
      <EmailPreview path={`/v1/admin/emails/${email.key}`} body={{ subject, body, buttonLabel }} to={user.email} />
    </div>
  );
}

export default function EmailPage() {
  const { key } = useParams<{ key: string }>();
  const { data, error, mutate } = useSWR<EmailList>('/v1/admin/emails', fetcher, { revalidateOnFocus: false });
  const email = data?.emails.find((e) => e.key === key);
  return (
    <div className="stack">
      <div className="page-head adm-head"><div><p className="adm-back"><Link href="/admin/messages/emails">Automatic emails</Link></p><h1>{email?.name ?? 'Email'}</h1>{email ? <p className="lead">{email.when}.{email.optional && !email.on ? ' It is switched off.' : ''}</p> : null}</div></div>
      {email ? <Editor key={email.key} email={email} onSaved={(l) => void mutate(l, { revalidate: false })} /> : <section className="card card-pad">{error || data ? <FormError message={error ? (error as Error).message : "This email doesn't exist."} /> : <Skeleton h={360} />}</section>}
    </div>
  );
}
