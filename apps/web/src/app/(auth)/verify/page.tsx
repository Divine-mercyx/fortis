'use client';

import Link from 'next/link';
import { useState } from 'react';

import { Arrow } from '@/components/icons';
import { Words } from '@/components/motion';
import { FormError } from '@/components/ui';
import { useLinkToken } from '@/components/use-link-token';
import { api, type ApiError } from '@/lib/api';

/** Asks for a click, so a mail scanner that opens links can't confirm an address for someone. */
export default function VerifyPage() {
  const token = useLinkToken();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<'ask' | 'done' | 'expired'>('ask');

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await api('/v1/auth/verify-email', { method: 'POST', body: { token } });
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
        <h1><Words>Email <span className="it accent">confirmed.</span></Words></h1>
        <p className="lead">Thank you. That's all we needed.</p>
        <Link href="/overview" className="btn btn-primary btn-block btn-lg">Open Fortis <Arrow className="arr" /></Link>
      </div>
    );
  }
  if (!token || state === 'expired') {
    return (
      <div className="auth-form">
        <h1><Words>This link has <span className="it accent">expired.</span></Words></h1>
        <p className="lead">It may already have been used. Sign in, and if your email still needs confirming you can send a new link from the top of the page.</p>
        <Link href="/overview" className="btn btn-primary btn-block btn-lg">Open Fortis <Arrow className="arr" /></Link>
      </div>
    );
  }
  return (
    <div className="auth-form">
      <h1><Words>Confirm your <span className="it accent">email.</span></Words></h1>
      <p className="lead">One click, and this address is confirmed for your Fortis account.</p>
      <FormError message={error} />
      <button className="btn btn-primary btn-block btn-lg" onClick={confirm} disabled={busy}>
        {busy ? <span className="spinner" /> : null}
        Confirm my email
      </button>
    </div>
  );
}
