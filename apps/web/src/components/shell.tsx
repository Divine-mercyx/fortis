'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import useSWR from 'swr';

import { api, fetcher } from '@/lib/api';
import { DOCS_URL, HELP_URL } from '@/lib/cli';
import { initials } from '@/lib/format';

import { Banners } from './banners';
import { Alert, Book, Contrast, File, Folder, Help, Terminal, Home, Lock, Logout, Menu, Search, Settings, WallsMark } from './icons';
import { CommandPalette } from './palette';
import { useSession } from './session';
import { useToast } from './ui';

const NAV = [
  { href: '/overview', label: 'Overview', icon: Home },
  { href: '/findings', label: 'Findings', icon: Alert, badge: true },
  { href: '/projects', label: 'Projects', icon: Folder },
  { href: '/rules', label: 'Rules', icon: Book },
  { href: '/evidence', label: 'Evidence', icon: File },
  { href: '/settings', label: 'Settings', icon: Settings },
];

/** The Fortis wordmark, the same as on the website: the three-walls mark is its "o". */
export function Logo({ light = false }: { light?: boolean }) {
  return (
    <span className={`logo${light ? ' light' : ''}`} role="img" aria-label="Fortis">
      f<WallsMark />rtis
    </span>
  );
}

type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'fortis.theme';
const THEMES: { id: Theme; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
];

/** System follows the device. Light and Dark are remembered and set data-theme on <html>. */
function useTheme() {
  const [theme, setThemeState] = useState<Theme>('system');

  useEffect(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'light' || saved === 'dark') setThemeState(saved);
    } catch {
      /* storage unavailable */
    }
  }, []);

  const setTheme = (next: Theme) => {
    setThemeState(next);
    if (next === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', next);
    try {
      if (next === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, next);
    } catch {
      /* storage unavailable: the choice lasts for this page only */
    }
  };

  return [theme, setTheme] as const;
}

/** The rail's Light, Dark or System choice. */
export function ThemeMenu({ open, onToggle, onClose }: { open: boolean; onToggle: () => void; onClose: () => void }) {
  const [theme, setTheme] = useTheme();
  return (
    <div style={{ position: 'relative' }}>
      <button className="nav-link" onClick={onToggle} aria-expanded={open} aria-haspopup="true">
        <Contrast />
        <span className="tip">Theme</span>
      </button>
      {open ? (
        <div className="org-menu" role="radiogroup" aria-label="Theme">
          <div className="org-plan">Theme</div>
          {THEMES.map((t) => (
            <button key={t.id} role="radio" aria-checked={theme === t.id} onClick={() => { setTheme(t.id); onClose(); }}>
              {t.label}
              {t.id === 'system' ? <span className="small">Follows your device</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Asks someone to confirm their email, until they do. It never blocks their work. */
function ConfirmEmail() {
  const { user, refresh } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  if (user.emailVerified !== false || !user.canVerifyEmail || hidden) return null;
  async function send() {
    setBusy(true);
    try {
      const r = await api<{ sent: boolean }>('/v1/auth/verify-email/send', { method: 'POST', body: {} });
      toast(r.sent ? `Sent to ${user.email}` : 'Your email is already confirmed');
      if (r.sent) setHidden(true);
      else void refresh();
    } catch (err) {
      toast((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="notice" role="status">
      <span><strong>Confirm your email.</strong> Open the link in your inbox at {user.email}, so we can help you back in if you forget your password. No link there?</span>
      <button className="linkbtn" onClick={send} disabled={busy}>Send a new link</button>
      <button className="linkbtn quiet" onClick={() => setHidden(true)}>Later</button>
    </div>
  );
}

/** In place of the page while Fortis has suspended the workspace. They can still switch workspace or sign out. */
function Suspended() {
  const { org, orgs } = useSession();
  return (
    <section className="card suspended" role="status">
      <span className="suspended-mark"><Lock /></span>
      <h1>{org.name} is suspended</h1>
      <p>Nobody in this workspace can use the dashboard, and its project keys are switched off.</p>
      {org.suspended!.note ? <blockquote>{org.suspended!.note}</blockquote> : null}
      <p>Your projects, findings and history are all kept, and you aren't charged while it's suspended.</p>
      <a className="btn btn-primary" href={`mailto:hello@fortiswatchdog.com?subject=${encodeURIComponent(`${org.name} is suspended`)}`}>Email Fortis</a>
      {orgs.length > 1 ? <p className="small">You can switch to another workspace from the menu.</p> : null}
    </section>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const { user, orgs, org, staff, setOrgId } = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [orgMenu, setOrgMenu] = useState(false);
  const [themeMenu, setThemeMenu] = useState(false);
  const { data: overview } = useSWR<{ open: Record<string, number> }>(org.suspended ? null : `/v1/orgs/${org.id}/overview`, fetcher, { refreshInterval: 30_000 });
  const critical = overview?.open.critical ?? 0;

  useEffect(() => setOpen(false), [pathname]);

  // Escape closes whichever rail menu is open.
  useEffect(() => {
    if (!orgMenu && !themeMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOrgMenu(false);
      setThemeMenu(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [orgMenu, themeMenu]);

  const logout = async () => {
    await api('/v1/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    router.replace('/login');
  };

  const current = NAV.find((n) => pathname.startsWith(n.href));

  return (
    <div className="shell">
      <aside className={`side${open ? ' open' : ''}`}>
        <Link href="/overview" aria-label="Fortis home" className="rail-logo">
          <WallsMark />
        </Link>

        <nav aria-label="Main">
          {NAV.map(({ href, label, icon: Icon, badge }) => {
            const on = pathname.startsWith(href);
            return (
              <Link key={href} href={href} className={`nav-link${on ? ' on' : ''}`} aria-current={on ? 'page' : undefined}>
                <Icon />
                <span className="tip">{label}</span>
                {badge && critical > 0 ? (
                  <span className="count" aria-label={`${critical} open critical`}>
                    {critical}
                  </span>
                ) : null}
              </Link>
            );
          })}
          <a href={DOCS_URL} className="nav-link" target="_blank" rel="noreferrer noopener">
            <Terminal />
            <span className="tip">Docs</span>
          </a>
        </nav>

        <div className="side-foot">
          {staff ? (
            <Link href="/admin" className="nav-link">
              <Lock />
              <span className="tip">Fortis admin</span>
            </Link>
          ) : null}
          <a className="nav-link" href={HELP_URL} target="_blank" rel="noreferrer noopener">
            <Help />
            <span className="tip">Help</span>
          </a>
          <ThemeMenu open={themeMenu} onToggle={() => { setThemeMenu((v) => !v); setOrgMenu(false); }} onClose={() => setThemeMenu(false)} />
          <div style={{ position: 'relative' }}>
            <button className="org-switch" onClick={() => { setOrgMenu((v) => !v); setThemeMenu(false); }} aria-expanded={orgMenu} aria-label={`Organisation: ${org.name}`}>
              <span className="av">{initials(org.name)}</span>
              <span className="who">
                <strong>{org.name}</strong>
                <small>{org.planName}</small>
              </span>
              <span className="tip">
                {org.name} · {org.planName}
              </span>
            </button>
            {orgMenu ? (
              <div className="org-menu" role="menu">
                <div className="org-plan">{org.planName} plan</div>
                {orgs.map((o) => (
                  <button
                    key={o.id}
                    role="menuitem"
                    onClick={() => {
                      setOrgId(o.id);
                      setOrgMenu(false);
                    }}
                  >
                    {o.name}
                    <span className="small">{o.role}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <div className="user-row" title={`${user.name} · ${user.email}`}>
            <span className="av">{initials(user.name)}</span>
            <span className="who">
              <strong>{user.name}</strong>
              <small>{user.email}</small>
            </span>
          </div>
          <button className="nav-link" onClick={logout}>
            <Logout />
            <span className="tip">Sign out</span>
          </button>
        </div>
      </aside>
      {open ? <div className="scrim" style={{ zIndex: 65 }} onClick={() => setOpen(false)} /> : null}

      <div className="main">
        <header className="topbar">
          <button className="burger" onClick={() => setOpen(true)} aria-label="Open menu">
            <Menu />
          </button>
          <div className="crumbs">
            <span>{org.name}</span>
            <span>/</span>
            <span className="cur">{current?.label ?? 'Fortis'}</span>
          </div>
          <div className="right">
            {org.suspended ? null : <button className="kbar" onClick={() => window.dispatchEvent(new Event('fortis:palette'))}>
              <Search />
              <span>Search</span>
              <kbd>⌘K</kbd>
            </button>}
            {org.suspended ? null : <span className="live">
              <span className="s-dot" />
              Watching every release
            </span>}
          </div>
        </header>
        {org.suspended ? <main className="content"><Suspended /></main> : (
          <>
            <Banners />
            <ConfirmEmail />
            <main className="content">{children}</main>
            <CommandPalette />
          </>
        )}
      </div>
    </div>
  );
}
