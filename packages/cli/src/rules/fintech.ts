import { callsIn, mountedFiles, mountsOf, resolveCall, summarize, type Located, type MountedAt } from '../analysis/project';
import { factsFor, type CallFact, type FileFacts, type FnFact, type RouteFact } from '../analysis/facts';
import { isKycName, isOtpName, MONEY, MONEY_OUT, namesSecretCode, wordsOf } from '../analysis/words';
import type { Detection, FileRule, ProjectContext, SourceFile } from './types';
import { isIgnored } from './types';

/*
 * The fintech rules. Each is a check over the facts of a file (see analysis/facts.ts), so they work
 * the same in every language that has an extractor, and they can follow simple calls across functions
 * and files. Each rule first looks for its words in the text, because most files have nothing for
 * it and parsing is the slow part. Silence a reviewed line with `// fortis-ignore` or `# fortis-ignore`.
 */

const SOURCE = /\.(?:[cm]?[jt]sx?|py)$/i;

const hit = (file: SourceFile, line: number, ruleId: string, severity: Detection['severity'], title: string): Detection => ({
  ruleId,
  severity,
  title,
  file: file.path,
  line,
  snippet: (file.lines[line - 1] ?? '').trim(),
});

const here = (file: SourceFile, facts: FileFacts, fn: FnFact): Located => ({ file, facts, fn });

/** Names that say a function is a service that loads records: `loanService.get(id)`, `get_loan(id)`. */
const SERVICE_NAME = /(?:service|svc|repo|repository|dao|store|manager|gateway|model)s?$/i;
const LOADER_METHOD = /^(?:get|find|fetch|load|read|retrieve|show|delete|remove|update|cancel|approve)/i;

/** Staff can see every customer's records. */
const isStaffRoute = (route: RouteFact | undefined) =>
  Boolean(route) && (/(?:^|\/)admin(?:\/|$)/i.test(route!.path) || route!.refs.some((r) => /admin|staff|superuser|back-?office/i.test(r)));

/* ---------- FX-OWN-001: a money record loaded by an ID from the request, for anyone who asks ---------- */

/** Code that takes something from a request: only files with this are worth parsing for the rule. */
const REQUEST_INPUT = /\b(?:req|request|ctx|context)\s*\.\s*(?:params|query|body|param|req|request|GET|POST|data|kwargs)\b|@(?:Param|Query|Body)\s*\(|\{\s*params\s*\}|\bdef\s+\w+\s*\(\s*(?:self\s*,\s*)?request\b|@\w+\.(?:route|get|post|put|patch|delete|api_route)\s*\(|\bkwargs\b|\bqueryset\s*=/;

export const ownershipRule: FileRule = {
  id: 'FX-OWN-001',
  pack: 'fintech',
  appliesTo: SOURCE,
  skipTests: true,
  run(file, ctx) {
    if (!MONEY.test(file.text) && !MONEY.test(file.path)) return [];
    if (!REQUEST_INPUT.test(file.text)) return [];
    const facts = factsFor(file);
    const out: Detection[] = [];
    const flag = (line: number) => {
      if (!isIgnored(file, line) && !out.some((d) => d.line === line)) out.push(hit(file, line, 'FX-OWN-001', 'critical', 'Money record read without an ownership check'));
    };
    for (const e of facts.exposures) if (MONEY.test(`${file.path}\n${e.text}`)) flag(e.line);

    for (const fn of facts.fns) {
      const route = facts.routes.find((r) => r.fn === fn.id);
      if (fn.staffOnly || isStaffRoute(route)) continue;
      const reads = facts.reads.filter((r) => r.fn === fn.id && r.origins.includes('request'));
      const calls = callsIn(facts, fn).filter((c) => c.args.some((a) => a.includes('request')));
      if (!reads.length && !calls.length) continue;
      const whole = summarize(ctx.project, here(file, facts, fn));
      if (whole.ownerCheck) continue;
      const about = `${file.path}\n${fn.name}\n${fn.owner ?? ''}\n${route?.path ?? ''}`;
      for (const read of reads) {
        if (!read.scoped && MONEY.test(`${about}\n${read.text}\n${file.lines[read.line - 1] ?? ''}`)) flag(read.line);
      }
      for (const call of calls) {
        if (loadsRecordFor(ctx, file, facts, fn, call) && MONEY.test(`${about}\n${call.text}\n${file.lines[call.line - 1] ?? ''}`)) flag(call.line);
      }
    }
    return out;
  },
};

/** Whether a call hands the request's ID to something that loads a record with it. */
function loadsRecordFor(ctx: ProjectContext, file: SourceFile, facts: FileFacts, fn: FnFact, call: CallFact): boolean {
  const target = resolveCall(ctx.project, file, facts, fn, call.chain);
  if (target) {
    const theirs = summarize(ctx.project, target);
    return !theirs.ownerCheck && call.args.some((origins, i) => origins.includes('request') && theirs.readsById.has(i));
  }
  // Nothing to read, such as a service from a package or one injected by name: go by what it's called.
  const method = call.chain[call.chain.length - 1]!;
  const object = (call.chain[call.chain.length - 2] ?? '').replace(/\(\)$/, '');
  if (object) return SERVICE_NAME.test(object) && LOADER_METHOD.test(method);
  return LOADER_METHOD.test(method) && MONEY.test(method);
}

/* ---------- FX-HOOK-001: a payment webhook that never verifies the provider's signature ---------- */

const PROVIDER = /paystack|flutterwave|monnify|interswitch|remita|opay|kora/i;
const SIGNATURE_CHECKED =
  /x-paystack-signature|HTTP_X_PAYSTACK_SIGNATURE|verif-hash|HTTP_VERIF_HASH|monnify-signature|HTTP_MONNIFY_SIGNATURE|createHmac|timingSafeEqual|compare_digest|hmac\.|verify_?\w*signature|validate_?\w*signature|is_valid_\w*signature|verify_webhook|verifyWebhook|webhook.*secret/i;

/** Follows a route's handler and middleware, for a check that's in another file. */
export function reachable(ctx: ProjectContext, file: SourceFile, facts: FileFacts, route: RouteFact): { sources: string[]; names: Set<string> } {
  const sources: string[] = [];
  const names = new Set<string>(route.refs);
  const follow = (located: Located | null) => {
    if (!located) return;
    const s = summarize(ctx.project, located);
    sources.push(...s.sources);
    for (const n of s.names) names.add(n);
  };
  if (route.fn !== null) follow(here(file, facts, facts.fns[route.fn]!));
  for (const ref of route.refs) follow(resolveCall(ctx.project, file, facts, facts.fns[0]!, [ref]));
  return { sources, names };
}

/** Everywhere this route's router is plugged in: other files, and this one for a router made here. */
function mountsFor(ctx: ProjectContext, file: SourceFile, facts: FileFacts, route: RouteFact): MountedAt[] {
  const inThisFile = facts.mounts.filter((m) => route.router !== undefined && m.refs.includes(route.router)).map((mount) => ({ file, facts, mount }));
  return [...inThisFile, ...mountsOf(ctx.project, file.path)];
}

/** Whether middleware checks the signature before a mounted router sees the request. */
function checkedAtMount(ctx: ProjectContext, at: MountedAt): boolean {
  const covers = at.facts.mounts.filter((m) => m === at.mount || (m.line <= at.mount.line && (m.path === '' || at.mount.path === m.path || at.mount.path.startsWith(`${m.path.replace(/\/$/, '')}/`))));
  return covers.some((m) => checksSignature(ctx, at.file, at.facts, m));
}

function checksSignature(ctx: ProjectContext, file: SourceFile, facts: FileFacts, mount: { refs: string[]; text: string }): boolean {
  if (SIGNATURE_CHECKED.test(mount.text)) return true;
  return mount.refs.some((ref) => {
    const target = resolveCall(ctx.project, file, facts, facts.fns[0]!, [ref]);
    return target !== null && summarize(ctx.project, target).sources.some((s) => SIGNATURE_CHECKED.test(s));
  });
}

/** What a handler for a provider's events reads, for a route that doesn't have "webhook" in its own path. */
const PROVIDER_EVENT = /\b(?:charge|transfer|payment|transaction|refund)\.(?:success|successful|completed|failed|reversed)\b|\bevent(?:Type|Data|_type)\b|\bevent\.(?:event|type|data)\b|\bbody\.(?:event|data)\b/;
/** `handlePaystackEvent`, `monnifyCallback`. */
const PROVIDER_HANDLER = /(?:paystack|flutterwave|monnify|interswitch|remita|opay|kora)\w*(?:event|callback|notif)|(?:event|callback|notif)\w*(?:paystack|flutterwave|monnify|interswitch|remita|opay|kora)/i;
/** People manage their own webhook settings signed in. A payment provider never signs in. */
const SIGNED_IN_ROUTE = /auth|login|session|admin|(?:require|current|with|is)_?user/i;

export const webhookSignatureRule: FileRule = {
  id: 'FX-HOOK-001',
  pack: 'fintech',
  appliesTo: SOURCE,
  skipTests: true,
  run(file, ctx) {
    if (!PROVIDER.test(file.text) || SIGNATURE_CHECKED.test(file.text)) return [];
    // routes/webhooks.js often only says '/paystack': the word is in its name, or where it's plugged in.
    const named = /webhooks?\b|webhooks?[._-]/i.test(file.path.slice(file.path.lastIndexOf('/') + 1));
    if (!named && !/webhook/i.test(file.text) && !mountsOf(ctx.project, file.path).some((at) => /webhook/i.test(at.mount.path))) return [];
    const facts = factsFor(file);
    const out: Detection[] = [];
    for (const route of facts.routes) {
      const fn = route.fn === null ? undefined : facts.fns[route.fn];
      const mounts = mountsFor(ctx, file, facts, route);
      if (!/webhook/i.test(`${route.path} ${fn?.name ?? ''} ${fn?.owner ?? ''}`)) {
        if (!named && !mounts.some((at) => /webhook/i.test(at.mount.path))) continue;
        if (!route.writes || fn?.ownerCheck || SIGNED_IN_ROUTE.test(route.refs.join(' '))) continue;
        // '/paystack' takes its events. '/paystack/initialize' starts a payment.
        const receives = PROVIDER.test(route.path.split('/').filter(Boolean).pop() ?? '') || PROVIDER_HANDLER.test(`${fn?.name ?? ''} ${route.refs.join(' ')}`);
        if (!receives && !reachable(ctx, file, facts, route).sources.some((s) => PROVIDER_EVENT.test(s))) continue;
      }
      // A method on a class view has to accept writes; a function view can take anything.
      if (fn?.owner && !route.writes) continue;
      if (!fn?.owner && route.fn === null && !route.writes) continue;
      if (!route.writes && route.path) continue;
      // app.use('/webhooks', hooks) only plugs a router in. Its own routes are judged where they're written.
      const mount = facts.mounts.find((m) => m.line === route.line && m.path === route.path);
      if (mount && (mountedFiles(ctx.project, file, facts, mount).length || facts.routes.some((r) => r !== route && r.router !== undefined && mount.refs.includes(r.router)))) continue;
      if (reachable(ctx, file, facts, route).sources.some((s) => SIGNATURE_CHECKED.test(s)) || isIgnored(file, route.line)) continue;
      // Middleware for the whole router, here or where it's plugged in.
      const before = facts.mounts.filter((m) => m.line < route.line && (m.path === '' || route.path.startsWith(m.path)));
      if (before.some((m) => checksSignature(ctx, file, facts, m)) || (mounts.length > 0 && mounts.every((at) => checkedAtMount(ctx, at)))) continue;
      out.push(hit(file, route.line, 'FX-HOOK-001', 'critical', 'Payment webhook without a signature check'));
    }
    return out;
  },
};

/* ---------- FX-TXN-001: read a balance, change it, write it back, with no transaction or lock ---------- */

/** What called this function, in this file. A helper's safety can come from its caller. */
const callersOf = (facts: FileFacts, fn: FnFact) => (fn.name ? facts.calls.filter((c) => c.chain[c.chain.length - 1] === fn.name && c.fn !== fn.id && (c.chain.length === 1 || /^(?:this|self)$/.test(c.chain[c.chain.length - 2]!))) : []);

function anyCaller(facts: FileFacts, fn: FnFact, test: (caller: FnFact) => boolean, depth = 3, seen = new Set<number>()): boolean {
  if (depth === 0 || seen.has(fn.id)) return false;
  seen.add(fn.id);
  return callersOf(facts, fn).some((c) => {
    const caller = facts.fns[c.fn]!;
    return test(caller) || anyCaller(facts, caller, test, depth - 1, seen);
  });
}

/** A balance assigned to, and a word for storage: without both, nothing here can race. */
const BALANCE_WRITE = /balance\w*\s*(?:[-+]=|=(?!=))|balance\w*['"]?\s*:\s*[\w.]+balance\w*\s*[-+]/i;
const STORAGE_WORD = /save|update|insert|query|execute|commit|flush|prisma|knex|repository|upsert/i;

/*
 * Money moved in two statements: `set balance = balance - 1` is safe on its own, but when the second one
 * fails, the money has left one wallet and never reached the other.
 */
const SQL_MOVE = String.raw`\bupdate\b[^;]*?\bset\b[^;]*?balance\w*["\x60\]]?\s*=\s*(?:coalesce\s*\(\s*)?[\w."\x60\[]*balance\w*["\x60\]]?(?:\s*,\s*0\s*\))?\s*`;
const DEBIT = new RegExp(String.raw`${SQL_MOVE}-|balance\w*\s*:\s*\{\s*decrement\b`, 'i');
const CREDIT = new RegExp(String.raw`${SQL_MOVE}\+|balance\w*\s*:\s*\{\s*increment\b`, 'i');
const IN_TRANSACTION = /(?:[$.]|with_?|in_?|start_?|begin_?)transaction\w*\s*\(|\bSTART TRANSACTION\b|\bBEGIN\b|with_?tx|in_?tx|\.tx\s*\(|\.begin\s*\(/i;
/** Given a connection, a function may be running in its caller's transaction. */
const GIVEN_CONNECTION = /^(?:tx|trx|txn|t|q|sql|em|client|conn|connection|session|executor|manager|(?:query)?runner|\w*(?:Client|Conn|Connection|Tx|Trx))$/i;

function splitMoves(facts: FileFacts): number[] {
  const lines: number[] = [];
  for (const fn of facts.fns) {
    const around = facts.fns.filter((f) => f.id > 0 && f.line <= fn.line && f.endLine >= fn.endLine);
    if ([fn, ...around].some((f) => f.params.some((p) => GIVEN_CONNECTION.test(p)) || IN_TRANSACTION.test(f.source)) || anyCaller(facts, fn, (c) => IN_TRANSACTION.test(c.source))) continue;
    const statements = [...facts.calls, ...facts.reads].filter((c) => c.fn === fn.id);
    const debit = statements.find((c) => DEBIT.test(c.text) && !CREDIT.test(c.text));
    if (debit && statements.some((c) => CREDIT.test(c.text) && !DEBIT.test(c.text))) lines.push(debit.line);
  }
  return lines;
}

export const balanceRaceRule: FileRule = {
  id: 'FX-TXN-001',
  pack: 'fintech',
  appliesTo: SOURCE,
  skipTests: true,
  run(file) {
    const split = !/\.py$/i.test(file.path) && DEBIT.test(file.text) && CREDIT.test(file.text);
    if (!split && (!BALANCE_WRITE.test(file.text) || !STORAGE_WORD.test(file.text))) return [];
    const facts = factsFor(file);
    const out: Detection[] = [];
    if (split) for (const line of splitMoves(facts)) if (!isIgnored(file, line)) out.push(hit(file, line, 'FX-TXN-001', 'high', 'Money moved in two steps outside a transaction'));
    for (const update of facts.balances) {
      const fn = facts.fns[update.fn]!;
      if (fn.atomic || anyCaller(facts, fn, (c) => c.atomic)) continue;
      // Only a balance that's written back to storage can race. A local has to be what's written.
      if (update.local) {
        if (!fn.persists || !new RegExp(`\\.\\w+\\s*\\([^;]*\\b${update.local}\\b`).test(fn.source.split('\n').slice(update.line - fn.line + 1).join('\n'))) continue;
      } else if (!fn.persists && !anyCaller(facts, fn, (c) => c.persists)) continue;
      if (!isIgnored(file, update.line)) out.push(hit(file, update.line, 'FX-TXN-001', 'high', 'Balance update outside a transaction'));
    }
    return out;
  },
};

/* ---------- FX-PII-002: a BVN or NIN value written to logs, not just the word "BVN" ---------- */

export const kycLoggingRule: FileRule = {
  id: 'FX-PII-002',
  pack: 'fintech',
  appliesTo: SOURCE,
  skipTests: true,
  run(file) {
    if (!/\b(?:bvn|nin|national|bank_?verification)|bvn|nin_?number/i.test(file.text)) return [];
    const out: Detection[] = [];
    for (const log of factsFor(file).logs) {
      if (log.values.some(isKycName) && !isIgnored(file, log.line)) out.push(hit(file, log.line, 'FX-PII-002', 'high', 'BVN or NIN written to logs'));
    }
    return out;
  },
};

/* ---------- FX-OTP-001: OTPs from a weak generator, written to logs, returned, or hard-coded ---------- */

const OTP_WORDS = /otp|passcode|verification|one_?time|Math\.random|\brandom\./i;
const OTP_IN_TEXT = /\botp\b[^\n]{0,20}?\b\d{4,8}\b/i;

export const otpRule: FileRule = {
  id: 'FX-OTP-001',
  pack: 'fintech',
  appliesTo: SOURCE,
  skipTests: true,
  run(file) {
    if (!OTP_WORDS.test(file.text)) return [];
    const facts = factsFor(file);
    const out: Detection[] = [];
    const add = (line: number, severity: Detection['severity'], title: string) => {
      if (!isIgnored(file, line) && !out.some((d) => d.line === line)) out.push(hit(file, line, 'FX-OTP-001', severity, title));
    };
    for (const r of facts.randoms) if (namesSecretCode(r.context)) add(r.line, 'high', `OTP generated with ${r.api}`);
    for (const log of facts.logs) {
      if (log.values.some(isOtpName)) add(log.line, 'high', 'OTP written to logs');
      else if (log.literals.some((l) => OTP_IN_TEXT.test(l))) add(log.line, 'medium', 'Hard-coded OTP in source');
    }
    for (const line of facts.fixedOtps) add(line, 'medium', 'Hard-coded OTP in source');
    for (const r of facts.responses) if (r.fields.some((f) => /^otp$/i.test(f))) add(r.line, 'high', 'OTP returned in an API response');
    return out;
  },
};

/* ---------- FX-IDEM-001: a money-out route that a retry can replay ---------- */

const READ_ONLY = new Set(['quote', 'quotes', 'fee', 'fees', 'preview', 'estimate', 'validate', 'verify', 'lookup', 'enquiry', 'resolve']);
const IDEMPOTENT = /idempot|dedup|replay|paymentguard|withguard|payment_guard|with_guard/i;

/** Something that defines a route that takes writes, in any of the frameworks the extractors know. */
const WRITE_ROUTE = /\.(?:post|put|patch|all|use|route)\s*\(|@(?:Post|Put|Patch|All)\s*\(|@\w+\.(?:post|put|patch|route|api_route)\s*\(|def\s+(?:post|put|patch|create|update|partial_update)|@api_view|@action|request\.method|function\s+(?:POST|PUT|PATCH)|methods\s*=/;

export const idempotencyRule: FileRule = {
  id: 'FX-IDEM-001',
  pack: 'fintech',
  appliesTo: SOURCE,
  skipTests: true,
  run(file, ctx) {
    if (!MONEY_OUT.test(file.text) || !WRITE_ROUTE.test(file.text) || /idempoten/i.test(file.text)) return [];
    const facts = factsFor(file);
    const out: Detection[] = [];
    for (const route of facts.routes) {
      if (!route.writes) continue;
      const fn = route.fn === null ? undefined : facts.fns[route.fn];
      const names = `${route.path} ${fn?.name ?? ''} ${fn?.owner ?? ''} ${route.refs.join(' ')}`;
      if (!MONEY_OUT.test(names) || wordsOf(names).some((w) => READ_ONLY.has(w))) continue;
      const reached = reachable(ctx, file, facts, route);
      const guarded = [...reached.names].some((n) => n !== fn?.name && (IDEMPOTENT.test(n) || ctx.idempotencyHelpers.has(n)));
      if (guarded || reached.sources.some((s) => /idempoten/i.test(s)) || isIgnored(file, route.line)) continue;
      out.push(hit(file, route.line, 'FX-IDEM-001', 'high', 'Transfer without an idempotency key'));
    }
    return out;
  },
};

export const FINTECH_RULES: FileRule[] = [ownershipRule, webhookSignatureRule, balanceRaceRule, kycLoggingRule, otpRule, idempotencyRule];
