import { and, eq, lt, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';

import { env } from '../config/env';
import { db, type DbOrTx } from '../db/client';
import { sessions, staff, staffActions, users } from '../db/schema';
import { requireUser, type AuthUser } from '../plugins/auth';
import { AppError, forbidden, notFound, unauthorized } from './errors';

/*
 * Who may use the Fortis admin area. It reaches every customer, so being on the list isn't enough: the email
 * must be confirmed, two-factor sign-in must be on, and this session must have proven the second factor today.
 * Changing anything important asks for a code again if the last one is more than ten minutes old.
 * To everyone else the admin routes don't exist.
 */

export const STAFF_ROLES = ['owner', 'support', 'finance'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
export type StaffNeed = 'email' | '2fa';
export type StaffPermission = 'view' | 'notes' | 'details' | 'plans' | 'suspend' | 'money' | 'company' | 'banners' | 'emails' | 'staff';

const CAN: Record<StaffRole, readonly StaffPermission[]> = {
  owner: ['view', 'notes', 'details', 'plans', 'suspend', 'money', 'company', 'banners', 'emails', 'staff'],
  support: ['view', 'notes', 'details', 'banners'],
  finance: ['view', 'notes', 'plans', 'money'],
};

const SESSION_MS = 12 * 3_600_000;
const FRESH_MS = 10 * 60_000;

/** The person's staff role, and what they still have to set up before the admin area opens. Null for customers. */
export async function staffAccess(user: AuthUser): Promise<{ role: StaffRole; needs: StaffNeed[]; can: readonly StaffPermission[] } | null> {
  const [row] = await db
    .select({ email: users.email, verified: users.emailVerifiedAt, twoFactor: users.twoFactorEnabledAt, role: staff.role })
    .from(users)
    .leftJoin(staff, eq(staff.userId, users.id))
    .where(eq(users.id, user.id))
    .limit(1);
  if (!row) return null;
  const role = env.staffOwners.includes(row.email.toLowerCase()) ? 'owner' : (row.role as StaffRole | null);
  if (!role || !(role in CAN)) return null;
  const needs: StaffNeed[] = [];
  if (!row.verified) needs.push('email');
  if (!row.twoFactor) needs.push('2fa');
  return { role, needs, can: CAN[role] };
}

/** True for anyone on staff, set up or not. Their accounts can't be edited from a customer page. */
export async function isStaffUser(userId: string): Promise<boolean> {
  const [row] = await db.select({ email: users.email, role: staff.role }).from(users).leftJoin(staff, eq(staff.userId, users.id)).where(eq(users.id, userId)).limit(1);
  return Boolean(row && (row.role || env.staffOwners.includes(row.email.toLowerCase())));
}

export async function requireStaff(req: FastifyRequest, permission: StaffPermission, opts: { fresh?: boolean } = {}) {
  const user = requireUser(req);
  const access = await staffAccess(user);
  if (!access) throw notFound('Route not found.');
  if (access.needs.length) throw forbidden('Confirm your email and turn on two-factor authentication to use the admin area.', 'STAFF_SETUP');
  const [session] = await db.select({ sso: sessions.ssoOrgId, stepUpAt: sessions.stepUpAt }).from(sessions).where(eq(sessions.id, req.sessionId!)).limit(1);
  if (!session || session.sso) throw forbidden('Sign in with your password and authenticator code to use the admin area.', 'STAFF_PASSWORD_SESSION');
  const age = session.stepUpAt ? Date.now() - session.stepUpAt.getTime() : Infinity;
  if (age > (opts.fresh ? FRESH_MS : SESSION_MS)) throw forbidden("Enter a code from your authenticator app to confirm it's you.", 'STEP_UP_REQUIRED');
  if (!access.can.includes(permission)) throw forbidden(`Your staff role (${access.role}) can't do this.`, 'STAFF_ROLE');
  return { user, role: access.role };
}

/** Wrong codes allowed on one session before it's signed out. */
const MAX_TRIES = 5;

/**
 * Counts a try before the code is checked, so several sent at once can't get past the limit. When the tries
 * run out the session ends, so a borrowed one can't keep guessing. A right code sets the count back to zero.
 */
export async function claimStepUp(sessionId: string): Promise<void> {
  const [row] = await db
    .update(sessions)
    .set({ stepUpFailures: sql`${sessions.stepUpFailures} + 1` })
    .where(and(eq(sessions.id, sessionId), lt(sessions.stepUpFailures, MAX_TRIES)))
    .returning({ n: sessions.stepUpFailures });
  if (row) return;
  await db.delete(sessions).where(eq(sessions.id, sessionId));
  throw unauthorized('Too many wrong codes. Sign in again.');
}

export async function recordStaff(
  tx: DbOrTx,
  req: FastifyRequest,
  entry: { action: string; org?: { id: string; name: string } | null; reason?: string | null; meta?: Record<string, unknown> },
) {
  if (!req.user) throw new AppError(500, 'INTERNAL', 'No staff member on the request.');
  await tx.insert(staffActions).values({
    staffUserId: req.user.id,
    staffEmail: req.user.email,
    orgId: entry.org?.id ?? null,
    orgName: entry.org?.name ?? null,
    action: entry.action,
    reason: entry.reason ?? null,
    meta: entry.meta ?? null,
    ip: req.ip,
  });
}
