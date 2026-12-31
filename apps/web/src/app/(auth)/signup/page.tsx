'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';

import { PLANS } from '@fortis/shared';

import { Arrow, Check } from '@/components/icons';
import { Words } from '@/components/motion';
import { PasswordField } from '@/components/password-field';
import { FormError } from '@/components/ui';
import { api } from '@/lib/api';
import { naira, paidPlan } from '@/lib/format';

const PERKS = ['Secret and dependency scans', 'Pre-push hook for one project', 'Free forever, no card'];

function SignupForm() {
  const router = useRouter();
  // The website's plan buttons link here with ?plan=core or ?plan=plus.
  const chosen = paidPlan(useSearchParams().get('plan'));
  const plan = chosen ? PLANS[chosen] : null;
  const payPath = `/settings?plan=${chosen}`;
  const perks = plan ? [`${plan.maxProjects} projects, ${plan.maxSeats} people`, 'Fintech rule pack', chosen === 'plus' ? 'Release gates' : 'Findings dashboard'] : PERKS;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await api('/v1/auth/signup', {
        method: 'POST',
        body: { name: f.get('name'), email: f.get('email'), company: f.get('company'), password: f.get('password') },
      });
      router.replace(chosen ? `${payPath}&welcome=1` : '/overview?welcome=1');
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <form className="auth-form" onSubmit={onSubmit} noValidate>
      <span className="eyebrow reveal">{plan ? plan.name : 'Start free'}</span>
      <h1><Words>Create your <span className="it accent">workspace.</span></Words></h1>
      {plan ? (
        <p className="lead reveal" style={{ ['--d' as string]: '120ms' }}>
          {naira(plan.monthlyPriceKobo)} a month plus VAT. Create your workspace first, then pay on the next page.
        </p>
      ) : null}
      <div className="perks reveal" style={{ ['--d' as string]: '150ms' }}>
        {perks.map((p) => (
          <span key={p}><i><Check /></i>{p}</span>
        ))}
      </div>
      <div className="reveal" style={{ ['--d' as string]: '220ms' }}>
        <FormError message={error} />
        <div className="form-row">
          <label className="field">
            <span>Full name</span>
            <input className="input" name="name" autoComplete="name" placeholder="Ada Okafor" required autoFocus />
          </label>
          <label className="field">
            <span>Company</span>
            <input className="input" name="company" autoComplete="organization" placeholder="PayWave" required />
          </label>
        </div>
        <label className="field">
          <span>Work email</span>
          <input className="input" name="email" type="email" autoComplete="email" placeholder="you@company.com" required />
        </label>
        <PasswordField name="password" label="Password" placeholder="At least 10 characters" autoComplete="new-password" meter />
        <button className="btn btn-primary btn-block btn-lg" disabled={busy} type="submit">
          {busy ? <span className="spinner" /> : null}
          {busy ? 'Creating your workspace…' : plan ? 'Create workspace and continue' : 'Create workspace'}
          {!busy ? <Arrow className="arr" /> : null}
        </button>
        <p className="fine">By creating a workspace you agree to the Fortis terms and privacy policy.</p>
        <p className="auth-alt">Already have an account? <Link href={plan ? `/login?next=${encodeURIComponent(payPath)}` : '/login'}>Sign in</Link></p>
        {plan ? <p className="auth-alt">Not ready to pay? <Link href="/signup">Start free</Link></p> : null}
      </div>
    </form>
  );
}

export default function SignupPage() {
  return (
    <Suspense>
      <SignupForm />
    </Suspense>
  );
}
