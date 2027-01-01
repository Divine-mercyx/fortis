'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import useSWR from 'swr';

import { Bank, Bell, Clock, Home, Lock, Logout, Menu, Shield, Users, WallsMark } from '@/components/icons';
import { useSession } from '@/components/session';
import { ThemeMenu } from '@/components/shell';
import { MarkSpinner } from '@/components/status';
import { CodeField, TwoFactorCard } from '@/components/two-factor';
import { Empty, FormError, Modal, useToast } from '@/components/ui';
import { api, ApiError, fetcher } from '@/lib/api';
import { initials } from '@/lib/format';

import type { AdminOverview } from './types';

/*
 * The admin area's frame: the same rail and look as a workspace. It opens only once the person has a confirmed
 * email, two-factor sign-in and a recent code, and asks for a code again before a change when needed.
 */

type Send = <T>(path: string, init: { method: string; body?: unknown }) => Promise<T>;
const SendCtx = createContext<Send | null>(null);
/** Sends a change. If the API wants a fresh code, asks for one and then finishes the same change. */
export function useSend(): Send {
  const send = useContext(SendCtx);
  if (!send) throw new Error('useSend must be used inside the admin area');
  return send;
}
/** The error of someone closing the code window: nothing to report. */
export const isCancelled = (e: unknown) => e instanceof ApiError && e.code === 'CANCELLED';

export const OVERVIEW_KEY = '/v1/admin/overview';

const NAV = [
  { href: '/admin', label: 'Overview', icon: Home },
  { href: '/admin/customers', label: 'Customers', icon: Users },
  { href: '/admin/billing', label: 'Billing', icon: Bank, need: 'money' as const },
  { href: '/admin/messages', label: 'Messages', icon: Bell, need: 'banners' as const },
  { href: '/admin/activity', label: 'Activity', icon: Clock },
  { href: '/admin/staff', label: 'Staff', icon: Shield, need: 'staff' as const },
];

function CodeForm({ onDone, children }: { onDone: () => void; children: (busy: boolean) => ReactNode }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  const { refresh } = useSession();
  const sending = useRef(false);
  async function check(code: string) {
    if (sending.current || code.length < 6) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await api('/v1/admin/step-up', { method: 'POST', body: { code } });
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) void refresh();
      setError((err as Error).message);
      setBusy(false);
      setRound((r) => r + 1);
    } finally {
      sending.current = false;
    }
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void check(String(new FormData(e.currentTarget).get('code') ?? '')); }}>
      <FormError message={error} />
      <CodeField key={round} label="Six-digit code" onComplete={(c) => void check(c)} />
      {children(busy)}
    </form>
  );
}

/** What a new staff member does once, before the admin area opens for them. */
function SetUp() {
  const { user, staff, refresh } = useSession();
  const toast = useToast();
  const needs = staff!.needs;
  async function send() {
    try {
      const r = await api<{ sent: boolean }>('/v1/auth/verify-email/send', { method: 'POST', body: {} });
      toast(r.sent ? `Sent to ${user.email}` : 'Your email is already confirmed');
      if (!r.sent) void refresh();
    } catch (err) {
      toast((err as Error).message, true);
    }
  }
  return (
    <div className="adm-gate wide">
      <h1>Two things before you start</h1>
      <p className="lead">The admin area reaches every customer, so it needs a confirmed email and an authenticator code.</p>
      {needs.includes('email') ? (
        <section className="card">
          <div className="card-head"><h3>Confirm your email</h3></div>
          <div className="card-pad">
            <p style={{ margin: '0 0 14px' }}>Open the link we send to {user.email}. This page updates by itself.</p>
            <button className="btn btn-primary btn-sm" onClick={send}>Send the link</button>
          </div>
        </section>
      ) : null}
      {needs.includes('2fa') ? <TwoFactorCard onChange={() => void refresh()} /> : null}
    </div>
  );
}

function Gate({ children }: { children: ReactNode }) {
  const { staff } = useSession();
  const ready = Boolean(staff && !staff.needs.length);
  const { data, error, mutate } = useSWR<AdminOverview>(ready ? OVERVIEW_KEY : null, fetcher, { refreshInterval: 60_000, shouldRetryOnError: false });
  const code = error instanceof ApiError ? error.code : null;

  if (!staff) {
    return (
      <Empty icon={<Lock />} title="There's nothing here" text="This page doesn't exist, or your account can't open it." action={<Link href="/overview" className="btn btn-primary btn-sm">Back to your workspace</Link>} />
    );
  }
  if (staff.needs.length) return <SetUp />;
  if (code === 'STEP_UP_REQUIRED') {
    return (
      <div className="adm-gate">
        <span className="ic"><Lock /></span>
        <h1>Confirm it's you</h1>
        <p className="lead">Enter the code from your authenticator app to open the admin area.</p>
        <CodeForm onDone={() => void mutate()}>
          {(busy) => <button className="btn btn-primary btn-block" disabled={busy}>{busy ? <span className="spinner" /> : null} Open admin</button>}
        </CodeForm>
      </div>
    );
  }
  if (error && !data) {
    return <Empty icon={<Lock />} title="The admin area didn't open" text={(error as Error).message} action={<button className="btn btn-primary btn-sm" onClick={() => void mutate()}>Try again</button>} />;
  }
  if (!data) return <div className="page-spin"><MarkSpinner /></div>;
  return <>{children}</>;
}

function SendProvider({ children }: { children: ReactNode }) {
  const [asking, setAsking] = useState<{ ok: () => void; cancel: () => void } | null>(null);
  const send = useCallback<Send>(async (path, init) => {
    try {
      return await api(path, init);
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'STEP_UP_REQUIRED') throw err;
      await new Promise<void>((resolve, reject) => setAsking({ ok: resolve, cancel: () => reject(new ApiError(0, 'CANCELLED', 'Not saved.')) }));
      return api(path, init);
    }
  }, []);
  const close = (done: boolean) => {
    if (done) asking?.ok();
    else asking?.cancel();
    setAsking(null);
  };
  return (
    <SendCtx.Provider value={send}>
      {children}
      {asking
        ? createPortal(
            <div className="adm-confirm">
              <Modal title="Confirm it's you" lead="Enter the code from your authenticator app to save this change." onClose={() => close(false)}>
                <CodeForm onDone={() => close(true)}>
                  {(busy) => (
                    <div className="modal-actions">
                      <button type="button" className="btn btn-outline" onClick={() => close(false)}>Cancel</button>
                      <button className="btn btn-primary" disabled={busy}>{busy ? <span className="spinner" /> : null} Confirm</button>
                    </div>
                  )}
                </CodeForm>
              </Modal>
            </div>,
            document.body,
          )
        : null}
    </SendCtx.Provider>
  );
}

export function AdminFrame({ children }: { children: ReactNode }) {
  const { user, org, staff } = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [themeMenu, setThemeMenu] = useState(false);
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!themeMenu) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setThemeMenu(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [themeMenu]);

  const logout = async () => {
    await api('/v1/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    router.replace('/login');
  };
  const isOn = (href: string) => (href === '/admin' ? pathname === href : pathname.startsWith(href));
  const nav = NAV.filter((n) => staff && (!n.need || staff.can.includes(n.need)));
  const current = nav.find((n) => isOn(n.href));

  return (
    <div className="shell">
      <aside className={`side${open ? ' open' : ''}`}>
        <Link href={staff ? '/admin' : '/overview'} aria-label="Fortis home" className="rail-logo"><WallsMark /></Link>
        <nav aria-label="Admin">
          {nav.map(({ href, label, icon: Icon }) => (
            <Link key={href} href={href} className={`nav-link${isOn(href) ? ' on' : ''}`} aria-current={isOn(href) ? 'page' : undefined}>
              <Icon />
              <span className="tip">{label}</span>
            </Link>
          ))}
        </nav>
        <div className="side-foot">
          <ThemeMenu open={themeMenu} onToggle={() => setThemeMenu((v) => !v)} onClose={() => setThemeMenu(false)} />
          <Link className="org-switch" href="/overview" aria-label={`Go to your workspace, ${org.name}`}>
            <span className="av">{initials(org.name)}</span>
            <span className="who"><strong>{org.name}</strong><small>Your workspace</small></span>
            <span className="tip">Your workspace: {org.name}</span>
          </Link>
          <div className="user-row" title={`${user.name} · ${user.email}`}>
            <span className="av">{initials(user.name)}</span>
            <span className="who"><strong>{user.name}</strong><small>{user.email}</small></span>
          </div>
          <button className="nav-link" onClick={logout}><Logout /><span className="tip">Sign out</span></button>
        </div>
      </aside>
      {open ? <div className="scrim" style={{ zIndex: 65 }} onClick={() => setOpen(false)} /> : null}
      <div className="main">
        <header className="topbar">
          <button className="burger" onClick={() => setOpen(true)} aria-label="Open menu"><Menu /></button>
          <div className="crumbs">
            <span className="home">Fortis admin</span>
            <span className="home">/</span>
            <span className="cur">{current?.label ?? 'Fortis'}</span>
          </div>
          {staff ? <div className="right"><span className="adm-role"><Lock />{staff.role[0]!.toUpperCase() + staff.role.slice(1)} access</span></div> : null}
        </header>
        <main className="content">
          <SendProvider><Gate>{children}</Gate></SendProvider>
        </main>
      </div>
    </div>
  );
}
