'use client';

import { useState } from 'react';
import useSWR from 'swr';

import { Dialog, lagosInput, lagosIso, Seg } from '@/components/admin/dialogs';
import { isCancelled, useSend } from '@/components/admin/frame';
import { AUDIENCES, audienceName, MessagesHead, type Banner } from '@/components/admin/messages';
import { BannerStrip, type BannerKind } from '@/components/banners';
import { Bell, Plus } from '@/components/icons';
import { Empty, FormError, Skeleton, useToast } from '@/components/ui';
import { fetcher } from '@/lib/api';
import { dateTime } from '@/lib/format';

const KEY = '/v1/admin/banners';
const KINDS: { id: BannerKind; label: string }[] = [{ id: 'maintenance', label: 'Maintenance' }, { id: 'problem', label: 'Problem' }, { id: 'news', label: 'News' }];
const HINT: Record<BannerKind, string> = {
  maintenance: 'Stays up until it ends. It only tells people: Fortis itself keeps running.',
  problem: 'Shown first, above any other banner. Take it down when the problem is fixed.',
  news: 'People can hide it once they have read it.',
};
type List = { banners: Banner[] };
const stateOf = (b: Banner) => (b.endsAt && new Date(b.endsAt) <= new Date() ? 'ended' : new Date(b.startsAt) > new Date() ? 'planned' : 'live');

function BannerForm({ banner, onClose, onSaved }: { banner: Banner | null; onClose: () => void; onSaved: (l: List) => void }) {
  const send = useSend();
  const toast = useToast();
  const [kind, setKind] = useState<BannerKind>(banner?.kind ?? 'maintenance');
  const [title, setTitle] = useState(banner?.title ?? '');
  const [body, setBody] = useState(banner?.body ?? '');
  const [linkLabel, setLinkLabel] = useState(banner?.linkLabel ?? '');
  const [linkUrl, setLinkUrl] = useState(banner?.linkUrl ?? '');
  const [audience, setAudience] = useState(banner?.audience ?? 'everyone');
  const [starts, setStarts] = useState(lagosInput(banner ? new Date(banner.startsAt) : new Date()));
  const [ends, setEnds] = useState(banner?.endsAt ? lagosInput(new Date(banner.endsAt)) : '');
  async function save() {
    const saved = await send<List>(banner ? `${KEY}/${banner.id}` : KEY, { method: banner ? 'PUT' : 'POST', body: { kind, title, body, linkLabel, linkUrl, audience, startsAt: lagosIso(starts), endsAt: ends ? lagosIso(ends) : null } });
    onSaved(saved);
    toast(new Date(lagosIso(starts)) > new Date() ? 'Banner planned' : 'Banner is showing');
  }
  const later = new Date(lagosIso(starts)).getTime() > Date.now() + 60_000;
  return (
    <Dialog wide title={banner ? 'Change banner' : 'New banner'} save={banner ? 'Save' : later ? 'Plan banner' : 'Show banner'} onClose={onClose} onSubmit={save}>
      <div className="adm-strip"><BannerStrip preview b={{ kind, title: title || 'Your title', body, linkLabel: linkLabel || null, linkUrl: linkUrl || null }} /></div>
      <Seg label="Type" value={kind} onChange={setKind} options={KINDS} />
      <p className="small adm-say">{HINT[kind]}</p>
      <label className="field"><span>Title</span><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} minLength={3} maxLength={80} required placeholder="Planned work on Saturday night" /></label>
      <label className="field"><span>Message</span><textarea className="textarea" rows={2} value={body} onChange={(e) => setBody(e.target.value)} maxLength={300} placeholder="Scans may be slow from 10pm to midnight, Lagos time." /></label>
      <div className="adm-two">
        <label className="field"><span>Starts</span><input className="input" type="datetime-local" value={starts} onChange={(e) => setStarts(e.target.value)} required /></label>
        <label className="field"><span>Ends (optional)</span><input className="input" type="datetime-local" value={ends} min={starts} onChange={(e) => setEnds(e.target.value)} /></label>
      </div>
      <label className="field"><span>Who sees it</span><select className="select" value={audience} onChange={(e) => setAudience(e.target.value)}>{AUDIENCES.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</select></label>
      <div className="adm-two">
        <label className="field"><span>Link text (optional)</span><input className="input" value={linkLabel} onChange={(e) => setLinkLabel(e.target.value)} maxLength={40} required={Boolean(linkUrl)} placeholder="Read more" /></label>
        <label className="field"><span>Link address</span><input className="input" value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} maxLength={500} required={Boolean(linkLabel)} placeholder="https:// or /settings" /></label>
      </div>
      <p className="small adm-say">Times are in Lagos. People with Fortis open see it within a minute.</p>
    </Dialog>
  );
}

export default function BannerPage() {
  const send = useSend();
  const toast = useToast();
  const { data, error, mutate } = useSWR<List>(KEY, fetcher, { refreshInterval: 60_000 });
  const [editing, setEditing] = useState<Banner | 'new' | null>(null);
  const [ending, setEnding] = useState<string | null>(null);
  const saved = (l: List) => void mutate(l, { revalidate: false });
  async function end(b: Banner) {
    setEnding(b.id);
    try {
      saved(await send<List>(`${KEY}/${b.id}`, { method: 'DELETE' }));
      toast(stateOf(b) === 'planned' ? 'Banner cancelled' : 'Banner taken down');
    } catch (err) {
      if (!isCancelled(err)) toast((err as Error).message, true);
    } finally {
      setEnding(null);
    }
  }
  const current = data?.banners.filter((b) => stateOf(b) !== 'ended') ?? [];
  const past = data?.banners.filter((b) => stateOf(b) === 'ended') ?? [];
  const item = (b: Banner) => {
    const state = stateOf(b);
    return (
      <li key={b.id}>
        <BannerStrip preview b={b} />
        <div className="row">
          <span className={`pill ${state === 'live' ? 'p-ok' : state === 'planned' ? 'p-medium' : 'p-mute'}`}>{state === 'live' ? 'Showing' : state === 'planned' ? 'Planned' : 'Ended'}</span>
          <small>{audienceName(b.audience)}. {state === 'planned' ? 'Starts' : 'Started'} {dateTime(b.startsAt)}{b.endsAt ? `, ${state === 'ended' ? 'ended' : 'ends'} ${dateTime(b.endsAt)}` : ', until you take it down'}.</small>
          {state === 'ended' ? null : (
            <span className="adm-sure">
              <button className="linkbtn" onClick={() => setEditing(b)}>Change</button>
              <button className="linkbtn quiet" disabled={ending === b.id} onClick={() => void end(b)}>{state === 'planned' ? 'Cancel it' : 'Take down'}</button>
            </span>
          )}
        </div>
      </li>
    );
  };
  return (
    <div className="stack">
      <MessagesHead lead="A strip at the top of every customer's dashboard." action={<button className="btn btn-primary btn-sm" onClick={() => setEditing('new')}><Plus /> New banner</button>} />
      {!data ? <section className="card card-pad">{error ? <FormError message={(error as Error).message} /> : <Skeleton h={120} />}</section> : (
        <>
          <section className="card">{current.length ? <ul className="adm-banners">{current.map(item)}</ul> : <Empty icon={<Bell />} title="No banner is showing" text="Tell customers about planned work, a problem or something new." />}</section>
          {past.length ? <section className="card"><div className="card-head"><h3>Earlier banners</h3></div><ul className="adm-banners past">{past.map(item)}</ul></section> : null}
        </>
      )}
      {editing ? <BannerForm banner={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={saved} /> : null}
    </div>
  );
}
