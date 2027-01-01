'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import { PLAN_IDS } from '@fortis/shared';

import type { BannerText } from '@/components/banners';
import { useSession } from '@/components/session';
import { Skeleton, useToast } from '@/components/ui';
import { SectionHead } from '@/components/widgets';
import { api } from '@/lib/api';

import { planName } from './parts';

/* Shared by the three message pages: the tabs, who it's for, and writing an email next to how it will look. */

export type Banner = BannerText & { id: string; audience: string; startsAt: string; endsAt: string | null; by: string | null };
export type EmailInfo = {
  key: string; name: string; when: string; group: 'automatic' | 'billing'; optional: boolean; tip: boolean; on: boolean; edited: boolean; updatedAt: string | null; updatedBy: string | null;
  sent30: number | null; subject: string; body: string; buttonLabel: string | null; vars: { name: string; label: string; required: boolean }[];
};
export type EmailList = { emails: EmailInfo[]; ready: boolean };
export type Announcement = {
  id: string; kind: 'news' | 'service'; audience: string; people: 'owners' | 'all'; subject: string; body: string; buttonLabel: string | null; buttonUrl: string | null;
  error: string | null; state: 'sending' | 'stopped' | 'sent'; total: number; sent: number; failed: number; skipped: number; by: string; createdAt: string;
};
export type AnnouncementList = { announcements: Announcement[]; ready: boolean };

export const AUDIENCES = [{ id: 'everyone', label: 'Everyone' }, ...PLAN_IDS.map((p) => ({ id: p as string, label: planName(p) }))];
export const audienceName = (a: string) => (a === 'everyone' ? 'Everyone' : `On ${planName(a)}`);

const TABS = [
  { href: '/admin/messages', label: 'Banner' },
  { href: '/admin/messages/announcements', label: 'Announcements', emails: true },
  { href: '/admin/messages/emails', label: 'Automatic emails', emails: true },
];
export function MessagesHead({ lead, action }: { lead: string; action?: ReactNode }) {
  const pathname = usePathname();
  const { staff } = useSession();
  const tabs = TABS.filter((t) => !t.emails || staff?.can.includes('emails'));
  return (
    <>
      <div className="page-head adm-head"><div><h1>Messages</h1><p className="lead">{lead}</p></div>{action}</div>
      {tabs.length > 1 ? (
        <nav className="adm-tabs" aria-label="Messages">
          {tabs.map((t) => <Link key={t.href} href={t.href} className={pathname === t.href ? 'on' : ''} aria-current={pathname === t.href ? 'page' : undefined}>{t.label}</Link>)}
        </nav>
      ) : null}
    </>
  );
}

export const EmailOff = () => <div className="adm-warn" style={{ margin: 0 }}><strong>Email isn't set up.</strong><p>Nothing is sent until RESEND_API_KEY is set on the API.</p></div>;

/** Buttons that put a customer detail into the message where the cursor is. */
export function Details({ vars, target, value, onChange }: { vars: { name: string; label: string; required?: boolean }[]; target: RefObject<HTMLTextAreaElement | null>; value: string; onChange: (v: string) => void }) {
  const add = (name: string) => {
    const el = target.current;
    const at = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? at;
    const hole = `{{${name}}}`;
    onChange(value.slice(0, at) + hole + value.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + hole.length, at + hole.length);
    });
  };
  return (
    <div className="adm-quick adm-details">
      <span>Add</span>
      {vars.map((v) => <button key={v.name} type="button" onClick={() => add(v.name)} title={`Adds {{${v.name}}}`}>{v.label}{v.required ? ' *' : ''}</button>)}
    </div>
  );
}

/** The email as it will arrive, redrawn shortly after typing stops. */
export function EmailPreview({ path, body, ready = true, to }: { path: string; body: object; ready?: boolean; to: string }) {
  const toast = useToast();
  const [shown, setShown] = useState<{ subject: string; html: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const draft = JSON.stringify(body);
  const latest = useRef(0);
  useEffect(() => {
    if (!ready) return;
    const mine = ++latest.current;
    const t = setTimeout(async () => {
      try {
        const r = await api<{ subject: string; html: string }>(`${path}/preview`, { method: 'POST', body: JSON.parse(draft) });
        if (mine === latest.current) { setShown(r); setProblem(null); }
      } catch (err) {
        if (mine === latest.current) setProblem((err as Error).message);
      }
    }, shown ? 450 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, path, ready]);
  async function test() {
    setBusy(true);
    try {
      const r = await api<{ sentTo: string }>(`${path}/test`, { method: 'POST', body });
      toast(`Test sent to ${r.sentTo}`);
    } catch (err) {
      toast((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card adm-preview">
      <SectionHead title="Preview"><button type="button" className="btn btn-outline btn-sm" onClick={test} disabled={busy || !ready || Boolean(problem)} title={`Sends it to ${to}`}>{busy ? <span className="spinner" /> : null} Send me a test</button></SectionHead>
      {problem ? <p className="adm-problem" role="status">{problem}</p> : null}
      {shown ? (
        <>
          <p className="adm-subject"><small>Subject</small>{shown.subject}</p>
          <iframe title="Email preview" sandbox="" srcDoc={shown.html} />
        </>
      ) : ready && !problem ? <div className="card-pad"><Skeleton h={320} /></div> : problem ? null : <p className="adm-empty">Write a subject and a message to see the email here.</p>}
    </section>
  );
}
