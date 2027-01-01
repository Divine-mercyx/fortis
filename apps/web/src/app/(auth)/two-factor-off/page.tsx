'use client';

import Link from 'next/link';
import { useState } from 'react';

import { Arrow } from '@/components/icons';
import { Words } from '@/components/motion';
import { FormError } from '@/components/ui';
import { useLinkToken } from '@/components/use-link-token';
import { api, type ApiError } from '@/lib/api';

/** For a lost phone. Asks for a click, so a mail scanner that opens links can't turn 2FA off. */
export default function TwoFactorOffPage() {
  const token = useLinkToken();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<'ask' | 'done' | 'expired'>('ask');

  async function turnOff() {
    setBusy(true);
    setError(null);
    try {
      await api('/v1/auth/2fa/lost', { method: 'POST', body: { token } });
      setState('done');
    } catch (err) {
      if ((err as ApiError).code === 'LINK_EXPIRED') setState('expired');
      else setError((err as Error).message);
      setBusy(false);
    }
  }

  if (token === undefined) return <div className="auth-form" />;
  if (state === 'done') {
    return (
      <div className="auth-form">
        <h1><Words>Two-factor is <span className="it accent">off.</span></Words></h1>
        <p className="lead">Every device was signed out. Sign in with your password, then turn two-factor on again in Settings with your new phone.</p>
        <Link href="/login" className="btn btn-primary btn-block btn-lg">Sign in <Arrow className="arr" /></Link>
      </div>
    );
  }
  if (!token || state === 'expired') {
    return (
      <div className="auth-form">
        <h1><Words>This link has <span className="it accent">expired.</span></Words></h1>
        <p className="lead">It works once, for 24 hours. Email hello@fortiswatchdog.com and we'll send a new one.</p>
        <Link href="/login" className="btn btn-primary btn-block btn-lg">Sign in <Arrow className="arr" /></Link>
      </div>
    );
  }
  return (
    <div className="auth-form">
      <h1><Words>Lost your <span className="it accent">phone?</span></Words></h1>
      <p className="lead">This turns off two-factor sign-in on your account and signs out every device. You'll still need your password.</p>
      <p className="small">Didn't ask for this? Close this page and email security@fortiswatchdog.com.</p>
      <FormError message={error} />
      <button className="btn btn-primary btn-block btn-lg" onClick={turnOff} disabled={busy}>
        {busy ? <span className="spinner" /> : null}
        Turn off two-factor
      </button>
    </div>
  );
}
