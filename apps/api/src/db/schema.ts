import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/* ---------- People and teams ---------- */

export const users = pgTable(
  'users',
  {
    id: id(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    /** Authenticator secret, sealed (lib/secret-box). Set once 2FA is turned on. */
    twoFactorSecret: text('two_factor_secret'),
    /** A secret being set up: replaced by twoFactorSecret once the first code is confirmed. */
    twoFactorPendingSecret: text('two_factor_pending_secret'),
    twoFactorEnabledAt: timestamp('two_factor_enabled_at', { withTimezone: true }),
    /** The time step of the last code accepted, so a code can't be used twice. */
    twoFactorLastStep: bigint('two_factor_last_step', { mode: 'number' }),
    /** Set when they unsubscribe from news and tips. Receipts and security emails still go out. */
    newsOptOutAt: timestamp('news_opt_out_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('users_email_key').on(sql`lower(${t.email})`)],
);

/** One-time recovery codes for when the phone with the authenticator is lost. Only hashes are kept. */
export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('recovery_codes_user_idx').on(t.userId)],
);

/** A password that was right, waiting for its authenticator code. Five minutes and five tries. */
export const loginChallenges = pgTable(
  'login_challenges',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('login_challenges_token_hash_key').on(t.tokenHash)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Set when the session came from single sign-on, for that workspace. Such sessions are short. */
    ssoOrgId: uuid('sso_org_id'),
    /** When this session last proved the second factor. The Fortis admin area needs a recent one. */
    stepUpAt: timestamp('step_up_at', { withTimezone: true }),
    stepUpFailures: integer('step_up_failures').notNull().default(0),
  },
  (t) => [uniqueIndex('sessions_token_hash_key').on(t.tokenHash), index('sessions_user_idx').on(t.userId)],
);

export const organizations = pgTable(
  'organizations',
  {
    id: id(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    plan: text('plan').notNull().default('free'),
    /** Set while Fortis has suspended the workspace: nobody can use it, its keys are refused and nothing is charged. */
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    /** What its people are told about why. */
    suspendedNote: text('suspended_note'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('organizations_slug_key').on(t.slug)],
);

export const memberships = pgTable(
  'memberships',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] }), index('memberships_user_idx').on(t.userId)],
);

/* ---------- Projects and CLI keys ---------- */

export const projects = pgTable(
  'projects',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    repoUrl: text('repo_url'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('projects_org_slug_key').on(t.orgId, t.slug)],
);

export const projectTokens = pgTable(
  'project_tokens',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** First characters of the key, safe to display. */
    tokenPrefix: text('token_prefix').notNull(),
    /** SHA-256 of the full key. The key itself is shown once and never stored. */
    tokenHash: text('token_hash').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('project_tokens_hash_key').on(t.tokenHash), index('project_tokens_project_idx').on(t.projectId)],
);

/* ---------- Staging targets for running-app (DAST) tests ---------- */

export const targets = pgTable(
  'targets',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Origin only, e.g. https://staging.paywave.ng */
    url: text('url').notNull(),
    hostname: text('hostname').notNull(),
    environment: text('environment').notNull(),
    label: text('label'),
    /** Value expected in the TXT record at _fortis-verify.<hostname>. */
    verificationToken: text('verification_token').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    lastVerificationError: text('last_verification_error'),
    authorizedBy: uuid('authorized_by').references(() => users.id, { onDelete: 'set null' }),
    authorizedSigner: text('authorized_signer'),
    authorizationVersion: text('authorization_version'),
    authorizedAt: timestamp('authorized_at', { withTimezone: true }),
    /** Kill switch: while set, no tests may run or upload. */
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    /** Exposure checks on a schedule: off, daily or weekly. Runs only while the target is ready. */
    exposureSchedule: text('exposure_schedule').notNull().default('off'),
    /** When the last exposure check ran, scheduled or by hand. */
    exposureCheckedAt: timestamp('exposure_checked_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('targets_project_url_key').on(t.projectId, t.url), index('targets_org_idx').on(t.orgId)],
);

/**
 * More host names for a target's exposure checks (admin., api., backoffice.…). Each is proven with its own TXT record
 * at _fortis-verify.<hostname> before Fortis connects to it, and runs under the target's authorisation and pause.
 */
export const targetHosts = pgTable(
  'target_hosts',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    targetId: uuid('target_id')
      .notNull()
      .references(() => targets.id, { onDelete: 'cascade' }),
    hostname: text('hostname').notNull(),
    /** Value expected in the TXT record at _fortis-verify.<hostname>. */
    verificationToken: text('verification_token').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    lastVerificationError: text('last_verification_error'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('target_hosts_target_hostname_key').on(t.targetId, t.hostname), index('target_hosts_org_idx').on(t.orgId)],
);

/* ---------- Scans and findings ---------- */

export const scans = pgTable(
  'scans',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    tokenId: uuid('token_id').references(() => projectTokens.id, { onDelete: 'set null' }),
    clientScanId: uuid('client_scan_id').notNull(),
    trigger: text('trigger').notNull(),
    kind: text('kind').notNull().default('code'),
    targetId: uuid('target_id').references(() => targets.id, { onDelete: 'set null' }),
    dastMode: text('dast_mode'),
    scope: text('scope').notNull(),
    commit: text('commit'),
    branch: text('branch'),
    cliVersion: text('cli_version').notNull(),
    rulesVersion: text('rules_version'),
    durationMs: integer('duration_ms'),
    filesScanned: integer('files_scanned'),
    /** Release gate verdict for this scan: passed, failed or excepted. Null when no gate applied. */
    gateStatus: text('gate_status'),
    /** What the gate decided on: the blocking findings and any approved exception. */
    gateDetail: jsonb('gate_detail'),
    findingsCount: integer('findings_count').notNull().default(0),
    newCount: integer('new_count').notNull().default(0),
    reopenedCount: integer('reopened_count').notNull().default(0),
    fixedCount: integer('fixed_count').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('scans_project_client_key').on(t.projectId, t.clientScanId),
    index('scans_org_created_idx').on(t.orgId, t.createdAt),
  ],
);

export const findings = pgTable(
  'findings',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    kind: text('kind').notNull().default('code'),
    targetId: uuid('target_id').references(() => targets.id, { onDelete: 'cascade' }),
    ruleId: text('rule_id').notNull(),
    severity: text('severity').notNull(),
    title: text('title').notNull(),
    file: text('file').notNull(),
    line: integer('line'),
    snippet: text('snippet'),
    detail: text('detail'),
    /** Secret findings: live, revoked or unknown, from the last `fortis scan --verify`. Null when never checked. */
    secretStatus: text('secret_status'),
    secretCheckedAt: timestamp('secret_checked_at', { withTimezone: true }),
    status: text('status').notNull().default('open'),
    statusReason: text('status_reason'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    fixedAt: timestamp('fixed_at', { withTimezone: true }),
    /** When an alert went out for this finding. Cleared when it reopens, so a reopened finding alerts again. */
    alertedAt: timestamp('alerted_at', { withTimezone: true }),
    firstScanId: uuid('first_scan_id').references(() => scans.id, { onDelete: 'set null' }),
    lastScanId: uuid('last_scan_id').references(() => scans.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('findings_project_fingerprint_key').on(t.projectId, t.fingerprint),
    index('findings_org_status_idx').on(t.orgId, t.status),
  ],
);

/** The trail that becomes the evidence pack: detected, fixed, reopened, status changes. */
export const findingEvents = pgTable(
  'finding_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    findingId: uuid('finding_id')
      .notNull()
      .references(() => findings.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    scanId: uuid('scan_id').references(() => scans.id, { onDelete: 'set null' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (t) => [index('finding_events_finding_idx').on(t.findingId, t.createdAt)],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    meta: jsonb('meta'),
    ip: text('ip'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_org_created_idx').on(t.orgId, t.createdAt)],
);

/** Where a workspace's alerts go when a scan finds something serious. No row means the defaults. */
export const alertSettings = pgTable('alert_settings', {
  orgId: uuid('org_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  emailEnabled: boolean('email_enabled').notNull().default(true),
  /** 'admins' (owners and admins) or 'everyone' in the workspace. */
  emailTo: text('email_to').notNull().default('admins'),
  /** 'critical', or 'high' for critical and high. */
  minSeverity: text('min_severity').notNull().default('high'),
  /** Slack incoming-webhook URL, sealed (lib/secret-box): it lets anyone post to the channel. */
  slackWebhook: text('slack_webhook'),
  lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
  /** The last delivery problem, shown in Settings until a delivery succeeds. */
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A project's release gate: what stops a CI run on Plus and Enterprise. No row means no gate. */
export const releaseGates = pgTable('release_gates', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(false),
  /** 'critical', 'high' (and above) or 'medium' (and above). */
  minSeverity: text('min_severity').notNull().default('critical'),
  /** A leaked key that `fortis scan --verify` found still working blocks whatever its severity. */
  blockLiveSecrets: boolean('block_live_secrets').notNull().default(true),
  /** Comma-separated branch patterns (`main, release/*`). Empty: every branch. */
  branches: text('branches').notNull().default(''),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** An admin's approval to release through a failing gate: a reason, an expiry and optionally one commit. */
export const gateExceptions = pgTable(
  'gate_exceptions',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    commit: text('commit'),
    reason: text('reason').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [index('gate_exceptions_project_idx').on(t.projectId, t.expiresAt)],
);

/* ---------- Billing (Paystack, naira) ---------- */

/**
 * A workspace's paid plan. One row per workspace, created by its first payment. `organizations.plan`
 * stays the source of truth for what's unlocked; this row says how long it's paid for and how it renews.
 */
/** A code an owner types when they pay. Takes a percentage or a fixed amount off each month it covers, before VAT. */
export const discountCodes = pgTable('discount_codes', {
  id: id(),
  /** Capital letters and numbers, as customers type it. */
  code: text('code').notNull().unique(),
  percentOff: integer('percent_off'),
  amountOffKobo: bigint('amount_off_kobo', { mode: 'number' }),
  /** Null: works on Core and Plus. */
  plan: text('plan'),
  /** How many monthly payments it lowers. Null: every one. */
  months: integer('months'),
  /** How many workspaces may use it. Null: no limit. */
  maxUses: integer('max_uses'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  /** Stopped by staff. Workspaces already using it keep it. */
  endedAt: timestamp('ended_at', { withTimezone: true }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

export const billingSubscriptions = pgTable(
  'billing_subscriptions',
  {
    orgId: uuid('org_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    plan: text('plan').notNull(),
    /** 'active', 'past_due' (in the grace period) or 'ended' (stepped down to Free). */
    status: text('status').notNull(),
    currentPeriodStart: timestamp('current_period_start', { withTimezone: true }).notNull(),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }).notNull(),
    /** Set when Fortis adds free days: the date payments really cover, so an upgrade never credits days nobody paid for. */
    paidThrough: timestamp('paid_through', { withTimezone: true }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    /** A cheaper plan that starts at the next renewal. */
    nextPlan: text('next_plan'),
    /** Paystack's reusable card authorization, sealed (lib/secret-box). Null: renew by paying again. */
    authorization: text('authorization'),
    cardBrand: text('card_brand'),
    cardLast4: text('card_last4'),
    cardExp: text('card_exp'),
    billingEmail: text('billing_email').notNull(),
    graceEndsAt: timestamp('grace_ends_at', { withTimezone: true }),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true }),
    /** A discount code that also lowers the coming renewals. Months left is null when it never runs out. */
    discountId: uuid('discount_id').references(() => discountCodes.id, { onDelete: 'set null' }),
    discountMonthsLeft: integer('discount_months_left'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('billing_subscriptions_due_idx').on(t.status, t.currentPeriodEnd)],
);

/** Every payment Fortis asked for: a checkout, an upgrade or a renewal. The reference is ours and unique. */
export const billingPayments = pgTable(
  'billing_payments',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    reference: text('reference').notNull(),
    /** 'checkout' (new plan, a new month starts), 'upgrade' (credit for unused days), 'renewal' or 'invoice' (paid by bank transfer, recorded by staff). */
    kind: text('kind').notNull(),
    plan: text('plan').notNull(),
    amountKobo: bigint('amount_kobo', { mode: 'number' }).notNull(),
    vatKobo: bigint('vat_kobo', { mode: 'number' }).notNull().default(0),
    discountId: uuid('discount_id').references(() => discountCodes.id, { onDelete: 'set null' }),
    /** What the code took off, before VAT. */
    discountKobo: bigint('discount_kobo', { mode: 'number' }).notNull().default(0),
    /** 'pending', 'success', 'failed' or 'abandoned'. */
    status: text('status').notNull().default('pending'),
    channel: text('channel'),
    failureReason: text('failure_reason'),
    periodStart: timestamp('period_start', { withTimezone: true }),
    periodEnd: timestamp('period_end', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    receiptSentAt: timestamp('receipt_sent_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('billing_payments_reference_key').on(t.reference), index('billing_payments_org_idx').on(t.orgId, t.createdAt)],
);

/**
 * Money sent back. Written before Paystack is asked, so a lost answer never leads to a second refund: while one
 * is 'sending' (we don't know if Paystack got it), no other can start for that payment.
 */
export const billingRefunds = pgTable(
  'billing_refunds',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => billingPayments.id, { onDelete: 'cascade' }),
    amountKobo: bigint('amount_kobo', { mode: 'number' }).notNull(),
    vatKobo: bigint('vat_kobo', { mode: 'number' }).notNull(),
    /** 'sending', 'pending', 'processing', 'needs_attention', 'processed' or 'failed'. */
    status: text('status').notNull(),
    /** 'paystack', or 'bank' for one staff sent themselves. */
    method: text('method').notNull(),
    paystackId: text('paystack_id').unique(),
    failureReason: text('failure_reason'),
    notify: boolean('notify').notNull().default(true),
    emailedAt: timestamp('emailed_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('billing_refunds_payment_idx').on(t.paymentId), index('billing_refunds_status_idx').on(t.status)],
);

/** Who invoices come from and where customers send the money. One row. */
export const companyDetails = pgTable('company_details', {
  id: integer('id').primaryKey().default(1),
  legalName: text('legal_name').notNull(),
  address: text('address').notNull(),
  taxId: text('tax_id').notNull().default(''),
  bankName: text('bank_name').notNull(),
  accountName: text('account_name').notNull(),
  accountNumber: text('account_number').notNull(),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** An invoice for a company that pays by bank transfer. Never deleted or renumbered: a wrong one is cancelled. */
export const invoices = pgTable(
  'invoices',
  {
    id: id(),
    /** 1, 2, 3…, shown as INV-0001. */
    seq: integer('seq').notNull().unique(),
    /** Kept when the workspace goes, because invoices are tax records. */
    orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'set null' }),
    plan: text('plan').notNull(),
    months: integer('months').notNull(),
    baseKobo: bigint('base_kobo', { mode: 'number' }).notNull(),
    vatKobo: bigint('vat_kobo', { mode: 'number' }).notNull(),
    vatPercent: doublePrecision('vat_percent').notNull(),
    /** As they were on the day it was issued. */
    seller: jsonb('seller').$type<InvoiceSeller>().notNull(),
    buyer: jsonb('buyer').$type<InvoiceBuyer>().notNull(),
    note: text('note').notNull().default(''),
    /** 'open', 'paid' or 'void'. */
    status: text('status').notNull().default('open'),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    periodStart: timestamp('period_start', { withTimezone: true }),
    periodEnd: timestamp('period_end', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('invoices_org_idx').on(t.orgId, t.createdAt), index('invoices_status_idx').on(t.status, t.dueAt)],
);
export type InvoiceSeller = { legalName: string; address: string; taxId: string; bankName: string; accountName: string; accountNumber: string };
export type InvoiceBuyer = { name: string; address: string; taxId: string; email: string };

/** Paystack webhook events already handled, so a redelivered event changes nothing. */
export const billingEvents = pgTable(
  'billing_events',
  {
    id: id(),
    eventKey: text('event_key').notNull(),
    type: text('type').notNull(),
    reference: text('reference'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('billing_events_key').on(t.eventKey)],
);

/* ---------- Single sign-on (OIDC) ---------- */

/** A workspace's identity provider. Plus and Enterprise. One per workspace, for one email domain. */
export const ssoConnections = pgTable(
  'sso_connections',
  {
    orgId: uuid('org_id')
      .primaryKey()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull(),
    verificationToken: text('verification_token').notNull(),
    /** Proven with a DNS TXT record. Only one workspace can hold a verified domain. */
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    /** 'google', 'entra', 'okta' or 'oidc'. */
    provider: text('provider').notNull().default('oidc'),
    issuer: text('issuer'),
    clientId: text('client_id'),
    /** Sealed (lib/secret-box). */
    clientSecret: text('client_secret'),
    /** The role people get when they first sign in: 'viewer' or 'developer'. */
    defaultRole: text('default_role').notNull().default('developer'),
    enabled: boolean('enabled').notNull().default(false),
    /** Password sign-in is refused for the domain. Needs a verified domain and a test sign-in. */
    enforced: boolean('enforced').notNull().default(false),
    /** The last test sign-in that worked with the current settings. */
    testedAt: timestamp('tested_at', { withTimezone: true }),
    testedEmail: text('tested_email'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('sso_connections_domain_idx').on(t.domain)],
);

/** Who signed in through which workspace's provider, by the provider's stable subject. */
export const ssoIdentities = pgTable(
  'sso_identities',
  {
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    subject: text('subject').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    createdAt: createdAt(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.subject] }), index('sso_identities_user_idx').on(t.userId)],
);

/** A sign-in in flight: the state, nonce and PKCE verifier, for ten minutes. */
export const ssoLogins = pgTable(
  'sso_logins',
  {
    id: id(),
    stateHash: text('state_hash').notNull(),
    /** Ties the flow to the browser that started it (an httpOnly cookie holds the other half). */
    binderHash: text('binder_hash').notNull(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    nonce: text('nonce').notNull(),
    codeVerifier: text('code_verifier').notNull(),
    next: text('next'),
    /** A test from Settings: records that it works, signs nobody in. */
    testBy: uuid('test_by').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex('sso_logins_state_key').on(t.stateHash)],
);

/* ---------- Confirming an email address, and forgotten passwords ---------- */

/** A single-use link sent by email. Only its hash is kept. */
export const emailTokens = pgTable(
  'email_tokens',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 'verify', 'reset' or 'two_factor'. */
    kind: text('kind').notNull(),
    /** The address it was sent to: a link stops working if the account's email changes. */
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('email_tokens_hash_key').on(t.tokenHash), index('email_tokens_user_idx').on(t.userId, t.kind, t.createdAt)],
);

/* ---------- Fortis staff (the admin area) ---------- */

/** People who work for Fortis. Owners can also come from STAFF_OWNERS, which is how the first one gets in. */
export const staff = pgTable('staff', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** 'owner', 'support' or 'finance'. */
  role: text('role').notNull(),
  addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

/** Everything staff do, for Fortis only. Customers see plan and detail changes in their own audit log. */
export const staffActions = pgTable(
  'staff_actions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    staffUserId: uuid('staff_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** Kept as text, so the record still says who after an account is gone. */
    staffEmail: text('staff_email').notNull(),
    orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'set null' }),
    orgName: text('org_name'),
    action: text('action').notNull(),
    reason: text('reason'),
    meta: jsonb('meta'),
    ip: text('ip'),
    createdAt: createdAt(),
  },
  (t) => [index('staff_actions_created_idx').on(t.createdAt), index('staff_actions_org_idx').on(t.orgId, t.createdAt)],
);

/** Private notes about a customer. Never shown to them. */
export const customerNotes = pgTable(
  'customer_notes',
  {
    id: id(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    authorName: text('author_name').notNull(),
    body: text('body').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('customer_notes_org_idx').on(t.orgId, t.createdAt)],
);

/** A plan Fortis gave a workspace without an online payment: a trial, or one agreed directly. */
export const planGrants = pgTable('plan_grants', {
  orgId: uuid('org_id')
    .primaryKey()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  plan: text('plan').notNull(),
  /** 'trial' (the owner can pay to continue) or 'agreement' (paid some other way). */
  kind: text('kind').notNull(),
  /** Null: no end date. */
  endsAt: timestamp('ends_at', { withTimezone: true }),
  reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

/* ---------- Messages to customers ---------- */

/** A strip at the top of the dashboard: planned maintenance, a problem or news. */
export const banners = pgTable('banners', {
  id: id(),
  /** 'maintenance', 'problem' or 'news'. */
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull().default(''),
  linkLabel: text('link_label'),
  linkUrl: text('link_url'),
  /** 'everyone' or a plan. */
  audience: text('audience').notNull().default('everyone'),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

/** Staff changes to an email. What isn't here uses the wording in lib/templates. */
export const emailTemplates = pgTable('email_templates', {
  key: text('key').primaryKey(),
  /** Null when only the switch was changed. */
  subject: text('subject'),
  body: text('body'),
  buttonLabel: text('button_label'),
  enabled: boolean('enabled'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Automatic emails already sent, so nobody gets the same one twice. */
export const emailSends = pgTable(
  'email_sends',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    template: text('template').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** What it was about, when the same email can be right again later. */
    ref: text('ref').notNull().default(''),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('email_sends_once_key').on(t.template, t.userId, t.ref), index('email_sends_template_idx').on(t.template, t.sentAt)],
);

/** An email written by staff and sent once to a group of customers. */
export const announcements = pgTable('announcements', {
  id: id(),
  /** 'news' goes only to confirmed addresses that haven't unsubscribed. 'service' goes to everyone in the group. */
  kind: text('kind').notNull(),
  audience: text('audience').notNull(),
  /** 'owners' or 'all' people in each workspace. */
  people: text('people').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  buttonLabel: text('button_label'),
  buttonUrl: text('button_url'),
  /** Why sending stopped before the end, in words for staff. */
  error: text('error'),
  /** One sender at a time: a later try waits until this passes. */
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
});

export const announcementRecipients = pgTable(
  'announcement_recipients',
  {
    announcementId: uuid('announcement_id')
      .notNull()
      .references(() => announcements.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 'pending', 'sent', 'failed' or 'skipped' (unsubscribed after it was written). */
    status: text('status').notNull().default('pending'),
  },
  (t) => [primaryKey({ columns: [t.announcementId, t.userId] }), index('announcement_recipients_status_idx').on(t.announcementId, t.status)],
);
