'use client';

import Link from 'next/link';
import { useState } from 'react';

import { Arrow } from '@/components/icons';
import { Words } from '@/components/motion';
import { FormError } from '@/components/ui';
import { api } from '@/lib/api';

export default function ForgotPage() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get('email') ?? '').trim();
    setBusy(true);
    setError(null);
    try {
      await api('/v1/auth/forgot', { method: 'POST', body: { email } });
      setSentTo(email);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (sentTo) {
    return (
      <div className="auth-form">
        <h1><Words>Check your <span className="it accent">inbox.</span></Words></h1>
        <p className="lead">If {sentTo} has a Fortis account, a link to set a new password is on its way. It works once, for one hour.</p>
        <p className="small">Nothing after a few minutes? Look in your spam folder. If your company uses single sign-on, sign in with SSO instead.</p>
        <Link href="/login" className="btn btn-primary btn-block btn-lg" style={{ marginTop: 20 }}>Back to sign in</Link>
        <button type="button" className="btn btn-block" style={{ marginTop: 8 }} onClick={() => setSentTo(null)}>Try another email</button>
      </div>
    );
  }

  return (
    <form className="auth-form" onSubmit={onSubmit}>
      <h1><Words>Forgot your <span className="it accent">password?</span></Words></h1>
      <p className="lead">Enter your work email and we'll send you a link to set a new one.</p>
      <FormError message={error} />
      <label className="field">
        <span>Work email</span>
        <input className="input" name="email" type="email" autoComplete="email" placeholder="you@company.com" required autoFocus />
      </label>
      <button className="btn btn-primary btn-block btn-lg" disabled={busy}>
        {busy ? <span className="spinner" /> : null}
        {busy ? 'Sending…' : 'Send the link'}
        {!busy ? <Arrow className="arr" /> : null}
      </button>
      <p className="auth-alt"><Link href="/login">Back to sign in</Link></p>
    </form>
  );
}
