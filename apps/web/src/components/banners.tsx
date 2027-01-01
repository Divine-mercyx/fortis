'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import useSWR from 'swr';

import { fetcher } from '@/lib/api';

import { Alert, Clock, Sparkle, X } from './icons';
import { useSession } from './session';

export type BannerKind = 'maintenance' | 'problem' | 'news';
export type BannerText = { kind: BannerKind; title: string; body: string; linkLabel: string | null; linkUrl: string | null };

const ICON = { maintenance: Clock, problem: Alert, news: Sparkle };
const HIDDEN_KEY = 'fortis.hidden-banners';

export function BannerStrip({ b, onHide, preview = false }: { b: BannerText; onHide?: () => void; preview?: boolean }) {
  const Icon = ICON[b.kind];
  const link = b.linkLabel && b.linkUrl ? b : null;
  return (
    <div className={`notice banner-${b.kind}`} role={preview ? undefined : 'status'}>
      <Icon />
      <span><strong>{b.title}</strong>{b.body ? ` ${b.body}` : ''}</span>
      {link ? preview ? <span className="linkbtn as-text">{link.linkLabel}</span> : link.linkUrl!.startsWith('/') ? <Link className="linkbtn" href={link.linkUrl!}>{link.linkLabel}</Link> : <a className="linkbtn" href={link.linkUrl!} target="_blank" rel="noreferrer noopener">{link.linkLabel}</a> : null}
      {onHide ? <button className="hide" onClick={onHide} aria-label={`Hide: ${b.title}`}><X /></button> : null}
    </div>
  );
}

/** What Fortis is telling this workspace now. News can be hidden; maintenance and problems stay until they're over. */
export function Banners() {
  const { org } = useSession();
  const { data } = useSWR<{ banners: (BannerText & { id: string })[] }>(`/v1/orgs/${org.id}/banners`, fetcher, { refreshInterval: 60_000, shouldRetryOnError: false });
  const [hidden, setHidden] = useState<string[] | null>(null);
  useEffect(() => {
    try {
      setHidden(JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? '[]') as string[]);
    } catch {
      setHidden([]);
    }
  }, []);
  if (!data || !hidden) return null;
  const hide = (id: string) => {
    const next = [...hidden, id].slice(-30);
    setHidden(next);
    try {
      localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable: hidden until the next visit */
    }
  };
  return <>{data.banners.filter((b) => b.kind !== 'news' || !hidden.includes(b.id)).map((b) => <BannerStrip key={b.id} b={b} onHide={b.kind === 'news' ? () => hide(b.id) : undefined} />)}</>;
}
