import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

import { loginSchema, PLANS, isPlanId, signupSchema } from '@fortis/shared';

import { env } from '../config/env';
import { db } from '../db/client';
import { memberships, organizations, sessions, users } from '../db/schema';
import { audit } from '../lib/audit';
import { sendVerification } from '../lib/account-email';
import { conflict, unauthorized } from '../lib/errors';
import { track } from '../lib/mail';
import { staffAccess } from '../lib/staff';
import { dummyHash, hashPassword, verifyPassword } from '../lib/password';
import { slugWithSuffix } from '../lib/slug';
import { parse } from '../lib/validate';
import { requireUser, SESSION_COOKIE, startSession } from '../plugins/auth';
import { startLoginChallenge } from './two-factor.routes';
import { assertPasswordAllowed } from '../lib/sso';

const authRateLimit = { rateLimit: { max: env.AUTH_RATE_LIMIT_PER_MIN, timeWindow: '1 minute' } };

export async function listUserOrgs(userId: string) {
  const rows = await db
    .select({ id: organizations.id, name: organizations.name, slug: organizations.slug, plan: organizations.plan, suspendedAt: organizations.suspendedAt, suspendedNote: organizations.suspendedNote, role: memberships.role })
    .from(memberships)
    .innerJoin(organizations, eq(organizations.id, memberships.orgId))
    .where(eq(memberships.userId, userId))
    .orderBy(organizations.createdAt);
  return rows.map(({ suspendedAt, suspendedNote, ...o }) => ({ ...o, ...(suspendedAt ? { suspended: { at: suspendedAt, note: suspendedNote } } : {}), planName: isPlanId(o.plan) ? PLANS[o.plan].name : o.plan }));
}

export async function authRoutes(app: FastifyInstance) {
  app.post('/v1/auth/signup', { config: authRateLimit }, async (req, reply) => {
    const input = parse(signupSchema, req.body);
    await assertPasswordAllowed(input.email);
    const passwordHash = await hashPassword(input.password);

    const result = await db.transaction(async (tx) => {
      const existing = await tx.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${input.email}`).limit(1);
      if (existing.length) throw conflict('An account with this email already exists. Try signing in.', 'EMAIL_TAKEN');
      const [user] = await tx.insert(users).values({ email: input.email, name: input.name, passwordHash }).returning();
      const [org] = await tx.insert(organizations).values({ name: input.company, slug: slugWithSuffix(input.company), plan: env.DEFAULT_PLAN }).returning();
      await tx.insert(memberships).values({ orgId: org!.id, userId: user!.id, role: 'owner' });
      req.user = { id: user!.id, email: user!.email, name: user!.name };
      await audit(tx, req, { orgId: org!.id, action: 'org.created', targetType: 'organization', targetId: org!.id });
      return { user: user!, org: org! };
    });

    track(sendVerification(result.user));
    await startSession(req, reply, result.user.id);
    return reply.code(201).send({
      user: { id: result.user.id, email: result.user.email, name: result.user.name, twoFactorEnabled: false },
      orgs: await listUserOrgs(result.user.id),
    });
  });

  app.post('/v1/auth/login', { config: authRateLimit }, async (req, reply) => {
    const input = parse(loginSchema, req.body);
    const [user] = await db.select().from(users).where(sql`lower(${users.email}) = ${input.email}`).limit(1);
    const ok = await verifyPassword(user?.passwordHash ?? (await dummyHash()), input.password);
    if (!user || !ok) throw unauthorized('Email or password is incorrect.', 'INVALID_CREDENTIALS');
    await assertPasswordAllowed(user.email);
    // With 2FA on, the password only earns a challenge; the session comes from POST /v1/auth/login/2fa.
    if (user.twoFactorEnabledAt) return { twoFactorRequired: true, challenge: await startLoginChallenge(user.id) };
    await startSession(req, reply, user.id);
    return { user: { id: user.id, email: user.email, name: user.name, twoFactorEnabled: false }, orgs: await listUserOrgs(user.id) };
  });

  app.post('/v1/auth/logout', async (req, reply) => {
    if (req.sessionId) await db.delete(sessions).where(eq(sessions.id, req.sessionId));
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/v1/auth/me', async (req) => {
    const user = requireUser(req);
    const [row] = await db.select({ on: users.twoFactorEnabledAt, verified: users.emailVerifiedAt }).from(users).where(eq(users.id, user.id)).limit(1);
    const staff = await staffAccess(user);
    return {
      user: { ...user, twoFactorEnabled: Boolean(row?.on), emailVerified: Boolean(row?.verified), canVerifyEmail: Boolean(env.RESEND_API_KEY) },
      orgs: await listUserOrgs(user.id),
      ...(staff ? { staff } : {}),
    };
  });
}
