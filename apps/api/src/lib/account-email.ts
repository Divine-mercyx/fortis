import { and, count, eq, gt, isNull } from 'drizzle-orm';

import { env } from '../config/env';
import { db } from '../db/client';
import { emailTokens } from '../db/schema';
import { randomBase62, sha256 } from './crypto';
import { sendEmail } from './mail';

/*
 * Single-use links sent by email. The token travels in the address's #fragment, which browsers never send
 * to a server, so it stays out of logs and Referer headers.
 */

export type TokenKind = 'verify' | 'reset' | 'two_factor';
const LIFETIME_MS: Record<TokenKind, number> = { verify: 3 * 86_400_000, reset: 3_600_000, two_factor: 86_400_000 };
/** Links per account per hour, so nobody's inbox can be flooded from the sign-in page. */
const MAX_PER_HOUR = 3;

type Account = { id: string; email: string; name: string };
const link = (path: string, token: string) => `${env.WEB_URL.replace(/\/+$/, '')}${path}#token=${token}`;
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? '';

/** A new link, replacing any unused one of the same kind. Null when too many were sent in the last hour. */
async function newToken(user: Account, kind: TokenKind): Promise<string | null> {
  const [recent] = await db
    .select({ n: count() })
    .from(emailTokens)
    .where(and(eq(emailTokens.userId, user.id), eq(emailTokens.kind, kind), gt(emailTokens.createdAt, new Date(Date.now() - 3_600_000))));
  if ((recent?.n ?? 0) >= MAX_PER_HOUR) return null;
  const token = randomBase62(43);
  await db.transaction(async (tx) => {
    await tx.update(emailTokens).set({ usedAt: new Date() }).where(and(eq(emailTokens.userId, user.id), eq(emailTokens.kind, kind), isNull(emailTokens.usedAt)));
    await tx.insert(emailTokens).values({ userId: user.id, kind, email: user.email, tokenHash: sha256(token), expiresAt: new Date(Date.now() + LIFETIME_MS[kind]) });
  });
  return token;
}

/** Returns whether an email went out. */
export async function sendVerification(user: Account): Promise<boolean> {
  if (!env.RESEND_API_KEY) return false;
  const token = await newToken(user, 'verify');
  if (!token) return false;
  return sendEmail([user.email], {
    subject: 'Confirm your email for Fortis',
    lines: [`Hello ${firstName(user.name)},`, 'Confirm this is your email address, so we can reach you about your workspace and help you back in if you forget your password.'],
    button: { label: 'Confirm my email', url: link('/verify', token) },
  });
}

export async function sendPasswordReset(user: Account): Promise<boolean> {
  if (!env.RESEND_API_KEY) return false;
  const token = await newToken(user, 'reset');
  if (!token) return false;
  return sendEmail([user.email], {
    subject: 'Set a new Fortis password',
    lines: [`Hello ${firstName(user.name)},`, 'Use the button below to set a new password. It works once, for one hour.', "If you didn't ask for this, ignore this email. Your password hasn't changed."],
    button: { label: 'Set a new password', url: link('/reset', token) },
  });
}

/**
 * For someone who lost their phone and recovery codes. Staff only send this; the person turns it off from
 * their own inbox and still needs their password, so staff can't get into an account with it.
 */
export async function sendTwoFactorOff(user: Account): Promise<boolean> {
  if (!env.RESEND_API_KEY) return false;
  const token = await newToken(user, 'two_factor');
  if (!token) return false;
  return sendEmail([user.email], {
    subject: 'Turn off two-factor sign-in on your Fortis account',
    lines: [
      `Hello ${firstName(user.name)},`,
      "You told us you lost the phone with your authenticator app. Use the button below to turn off two-factor sign-in, then sign in with your password and set it up on your new phone. It works once, for 24 hours.",
      "If you didn't ask for this, don't use the button. Email security@fortiswatchdog.com straight away.",
    ],
    button: { label: 'Turn off two-factor', url: link('/two-factor-off', token) },
  });
}

/** Uses up a link and returns whose it is, or null when it's unknown, used or expired. */
export async function redeemToken(token: string, kind: TokenKind): Promise<{ userId: string; email: string } | null> {
  const [row] = await db
    .update(emailTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(emailTokens.tokenHash, sha256(token)), eq(emailTokens.kind, kind), isNull(emailTokens.usedAt), gt(emailTokens.expiresAt, new Date())))
    .returning({ userId: emailTokens.userId, email: emailTokens.email });
  return row ?? null;
}
