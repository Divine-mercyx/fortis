'use client';

import { useState } from 'react';

import { Words } from '@/components/motion';
import { FormError } from '@/components/ui';
import { useLinkToken } from '@/components/use-link-token';
import { api } from '@/lib/api';

/** Asks for a click, so a mail scanner that opens links can't unsubscribe someone. */
export default function UnsubscribePage() {
  const token = useLinkToken();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function stop() {
    setBusy(true);
    setError(null);
    try {
      await api('/v1/email/unsubscribe', { method: 'POST', body: { token } });
      setDone(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (token === undefined) return <div className="auth-form" />;
  if (done) return <div className="auth-form"><h1><Words>You're <span className="it accent">unsubscribed.</span></Words></h1><p className="lead">We won't send you news or tips. Receipts, plan reminders and security emails still arrive.</p></div>;
  return (
    <div className="auth-form">
      <h1><Words>Stop news <span className="it accent">and tips?</span></Words></h1>
      <p className="lead">You'll still get receipts, plan reminders and security emails.</p>
      <FormError message={token ? error : "This link isn't complete. Write to hello@fortiswatchdog.com and we'll unsubscribe you."} />
      {token ? <button className="btn btn-primary btn-block btn-lg" onClick={stop} disabled={busy}>{busy ? <span className="spinner" /> : null} Unsubscribe</button> : null}
    </div>
  );
}
