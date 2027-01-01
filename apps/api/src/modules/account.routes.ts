import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { env } from '../config/env';
import { db } from '../db/client';
import { loginChallenges, memberships, recoveryCodes, sessions, users } from '../db/schema';
import { redeemToken, sendPasswordReset, sendVerification } from '../lib/account-email';
import { audit } from '../lib/audit';
import { AppError, badRequest } from '../lib/errors';
import { sendEmail, track } from '../lib/mail';
import { sendWelcome } from '../lib/news';
import { hashPassword } from '../lib/password';
import { assertPasswordAllowed } from '../lib/sso';
import { isStaffUser } from '../lib/staff';
import { parse } from '../lib/validate';
import { requireUser } from '../plugins/auth';

/* Confirming an email address, and setting a new password from a link when the old one is forgotten. */

const limited = { rateLimit: { max: env.AUTH_RATE_LIMIT_PER_MIN, timeWindow: '1 minute' } };
const token = z.string().min(20).max(200);
const forgotBody = z.object({ email: z.string().trim().toLowerCase().email().max(254) });
const resetBody = z.object({ token, password: z.string().min(10, 'Use at least 10 characters').max(200) });
const verifyBody = z.object({ token });

const linkExpired = (what: string) => badRequest(`This link has expired or was already used. ${what}`, 'LINK_EXPIRED');

export async function accountRoutes(app: FastifyInstance) {
  /** Always the same answer, sent before any email is, so it can't be used to find out who has an account. */
  app.post('/v1/auth/forgot', { config: limited }, async (req) => {
    const { email } = parse(forgotBody, req.body);
    if (!env.RESEND_API_KEY) throw new AppError(503, 'EMAIL_OFF', "Password emails aren't set up yet. Email hello@fortiswatchdog.com and we'll help you back in.");
    track(
      (async () => {
        const [user] = await db.select({ id: users.id, email: users.email, name: users.name }).from(users).where(sql`lower(${users.email}) = ${email}`).limit(1);
        if (!user) return;
        // Someone whose company requires single sign-on has no password to reset.
        const allowed = await assertPasswordAllowed(user.email).then(() => true, () => false);
        if (allowed) await sendPasswordReset(user);
      })(),
    );
    return { ok: true };
  });

  /** Sets the password and signs every device out. Two-factor sign-in still applies on the next sign-in. */
  app.post('/v1/auth/reset', { config: limited }, async (req) => {
    const input = parse(resetBody, req.body);
    const passwordHash = await hashPassword(input.password);
    const redeemed = await redeemToken(input.token, 'reset');
    if (!redeemed) throw linkExpired('Ask for a new one from the sign-in page.');
    const [user] = await db.select({ id: users.id, email: users.email, name: users.name, verified: users.emailVerifiedAt }).from(users).where(eq(users.id, redeemed.userId)).limit(1);
    if (!user || user.email.toLowerCase() !== redeemed.email.toLowerCase()) throw linkExpired('Ask for a new one from the sign-in page.');
    await assertPasswordAllowed(user.email);
    await db.transaction(async (tx) => {
      // Opening the link also proves the address is theirs.
      await tx.update(users).set({ passwordHash, emailVerifiedAt: user.verified ?? new Date() }).where(eq(users.id, user.id));
      await tx.delete(sessions).where(eq(sessions.userId, user.id));
      await tx.delete(loginChallenges).where(eq(loginChallenges.userId, user.id));
      req.user = { id: user.id, email: user.email, name: user.name };
      for (const { orgId } of await tx.select({ orgId: memberships.orgId }).from(memberships).where(eq(memberships.userId, user.id))) {
        await audit(tx, req, { orgId, action: 'user.password_reset', targetType: 'user', targetId: user.id });
      }
    });
    track(sendEmail([user.email], { subject: 'Your Fortis password was changed', lines: ['Your password was just changed, and every device was signed out.', "If that wasn't you, email security@fortiswatchdog.com straight away."] }));
    return { ok: true };
  });

  /** From a link Fortis sent to someone who lost their phone. Signs every device out; the password is still needed. */
  app.post('/v1/auth/2fa/lost', { config: limited }, async (req) => {
    const input = parse(verifyBody, req.body);
    const redeemed = await redeemToken(input.token, 'two_factor');
    const [user] = redeemed ? await db.select({ id: users.id, email: users.email, name: users.name }).from(users).where(eq(users.id, redeemed.userId)).limit(1) : [];
    // Someone may have joined the staff since the link was sent. Staff always keep 2FA.
    if (!user || user.email.toLowerCase() !== redeemed!.email.toLowerCase() || (await isStaffUser(user.id))) throw linkExpired('Email hello@fortiswatchdog.com for a new one.');
    await db.transaction(async (tx) => {
      await tx.update(users).set({ twoFactorSecret: null, twoFactorPendingSecret: null, twoFactorEnabledAt: null, twoFactorLastStep: null }).where(eq(users.id, user.id));
      await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, user.id));
      await tx.delete(sessions).where(eq(sessions.userId, user.id));
      await tx.delete(loginChallenges).where(eq(loginChallenges.userId, user.id));
      req.user = { id: user.id, email: user.email, name: user.name };
      for (const { orgId } of await tx.select({ orgId: memberships.orgId }).from(memberships).where(eq(memberships.userId, user.id))) {
        await audit(tx, req, { orgId, action: 'user.two_factor_disabled', targetType: 'user', targetId: user.id, meta: { by: 'lost phone link' } });
      }
    });
    track(sendEmail([user.email], { subject: 'Two-factor sign-in is now off', lines: ['Two-factor sign-in was just turned off on your account, and every device was signed out. Sign in with your password, then turn it on again in Settings.', "If that wasn't you, email security@fortiswatchdog.com straight away."] }));
    return { ok: true };
  });

  app.post('/v1/auth/verify-email', { config: limited }, async (req) => {
    const input = parse(verifyBody, req.body);
    const redeemed = await redeemToken(input.token, 'verify');
    const done = redeemed
      ? await db
          .update(users)
          .set({ emailVerifiedAt: new Date() })
          .where(sql`${users.id} = ${redeemed.userId} and lower(${users.email}) = lower(${redeemed.email})`)
          .returning({ id: users.id })
      : [];
    if (!done.length) throw linkExpired('Sign in and ask for a new one.');
    track(sendWelcome(done[0]!.id));
    return { ok: true };
  });

  app.post('/v1/auth/verify-email/send', { config: limited }, async (req) => {
    const user = requireUser(req);
    const [row] = await db.select({ verified: users.emailVerifiedAt }).from(users).where(eq(users.id, user.id)).limit(1);
    if (row?.verified) return { sent: false, verified: true };
    if (!env.RESEND_API_KEY) throw new AppError(503, 'EMAIL_OFF', "Email isn't set up yet.");
    if (!(await sendVerification(user))) throw new AppError(429, 'TOO_MANY_EMAILS', 'We already sent a few. Check your spam folder, or try again in an hour.');
    return { sent: true, verified: false };
  });
}
