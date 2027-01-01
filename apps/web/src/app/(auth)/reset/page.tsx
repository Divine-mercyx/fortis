'use client';

import Link from 'next/link';
import { useState } from 'react';

import { Arrow } from '@/components/icons';
import { Words } from '@/components/motion';
import { PasswordField } from '@/components/password-field';
import { FormError } from '@/components/ui';
import { useLinkToken } from '@/components/use-link-token';
import { api, type ApiError } from '@/lib/api';

export default function ResetPage() {
  const token = useLinkToken();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<'form' | 'done' | 'expired'>('form');

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/v1/auth/reset', { method: 'POST', body: { token, password: new FormData(e.currentTarget).get('password') } });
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
        <h1><Words>Password <span className="it accent">changed.</span></Words></h1>
        <p className="lead">Every device was signed out. Sign in with your new password to carry on.</p>
        <Link href="/login" className="btn btn-primary btn-block btn-lg">Sign in <Arrow className="arr" /></Link>
      </div>
    );
  }
  if (!token || state === 'expired') {
    return (
      <div className="auth-form">
        <h1><Words>This link has <span className="it accent">expired.</span></Words></h1>
        <p className="lead">Each link works once, for one hour. Ask for a new one and use the newest email.</p>
        <Link href="/forgot" className="btn btn-primary btn-block btn-lg">Send a new link <Arrow className="arr" /></Link>
        <p className="auth-alt"><Link href="/login">Back to sign in</Link></p>
      </div>
    );
  }
  return (
    <form className="auth-form" onSubmit={onSubmit}>
      <h1><Words>Set a new <span className="it accent">password.</span></Words></h1>
      <p className="lead">Saving it signs you out on every device.</p>
      <FormError message={error} />
      <PasswordField name="password" label="New password" placeholder="At least 10 characters" autoComplete="new-password" meter />
      <button className="btn btn-primary btn-block btn-lg" disabled={busy}>
        {busy ? <span className="spinner" /> : null}
        {busy ? 'Saving…' : 'Save password'}
      </button>
    </form>
  );
}
