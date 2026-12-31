import { beforeAll, describe, expect, it } from 'vitest';

import { ALL_LANGUAGES, loadGrammars } from '../src/analysis/parser';
import { createProject } from '../src/analysis/project';
import { FILE_RULES } from '../src/rules/index';
import type { SourceFile } from '../src/rules/types';
import { buildContext } from '../src/scan';

/* Bugs that are only visible across files, or across two statements. */

beforeAll(() => loadGrammars(ALL_LANGUAGES));

function findings(ruleId: string, sources: Record<string, string>): string[] {
  const files: SourceFile[] = Object.entries(sources).map(([path, text]) => ({ path, text, lines: text.split('\n') }));
  const ctx = buildContext(files);
  ctx.project = createProject(files.map((f) => f.path), (p) => files.find((f) => f.path === p) ?? null);
  return files.flatMap((f) => FILE_RULES.filter((r) => r.id === ruleId && r.appliesTo.test(f.path)).flatMap((r) => r.run(f, ctx).map((d) => `${d.file}:${d.line}`)));
}

const handler = `async (req, res) => {
  const event = req.body;
  if (event.event === 'charge.success') await credit(event.data.customer.email, event.data.amount);
  res.sendStatus(200);
}`;
const routes = `const router = require('express').Router();\nrouter.post('/paystack', ${handler});\nmodule.exports = router;`;
const signed = `const crypto = require('crypto');\nmodule.exports = function guard(req, res, next) {\n  const h = crypto.createHmac('sha512', process.env.KEY).update(req.rawBody).digest('hex');\n  if (h !== req.headers['x-paystack-signature']) return res.sendStatus(401);\n  next();\n};`;

describe('FX-HOOK-001 when the routes are in their own file', () => {
  const hook = (sources: Record<string, string>) => findings('FX-HOOK-001', sources);

  it('flags a route that only says /paystack in routes/webhooks.js', () => {
    expect(hook({ 'src/routes/webhooks.js': routes, 'src/server.js': `const app = express();\napp.use('/webhooks', require('./routes/webhooks'));` })).toEqual(['src/routes/webhooks.js:2']);
    expect(hook({ 'src/routes/webhooks.js': routes })).toEqual(['src/routes/webhooks.js:2']);
  });
  it('knows a file by where it is plugged in, whatever its name', () => {
    const server = (path: string) => `import express from 'express';\nimport hooks from './routes/payments';\nconst app = express();\napp.use('${path}', hooks);`;
    const file = `import { Router } from 'express';\nconst router = Router();\nrouter.post('/paystack', ${handler});\nexport default router;`;
    expect(hook({ 'src/routes/payments.ts': file, 'src/server.ts': server('/api/webhooks') })).toEqual(['src/routes/payments.ts:3']);
    expect(hook({ 'src/routes/payments.ts': file, 'src/server.ts': server('/api/pay') })).toEqual([]);
  });
  it('reports a router plugged in further down the same file once, at the route', () => {
    expect(hook({ 'src/app.js': `const app = express();\nconst hooks = express.Router();\nhooks.post('/paystack', ${handler});\napp.use('/webhooks', hooks);` })).toEqual(['src/app.js:3']);
  });
  it('is quiet when middleware checks the signature where the router is plugged in', () => {
    const mount = (line: string) => ({
      'src/routes/webhooks.js': routes,
      'src/guard.js': signed,
      'src/server.js': `const express = require('express');\nconst guard = require('./guard');\nconst hooks = require('./routes/webhooks');\nconst paystack = 1;\nconst app = express();\n${line}`,
    });
    expect(hook(mount("app.use('/webhooks', guard, hooks);"))).toEqual([]);
    expect(hook(mount("app.use('/webhooks', guard);\napp.use('/webhooks', hooks);"))).toEqual([]);
    expect(hook(mount("app.use(guard);\napp.use('/webhooks', hooks);"))).toEqual([]);
    // A guard on another path, or added after the router, protects nothing here.
    expect(hook(mount("app.use('/admin', guard);\napp.use('/webhooks', hooks);"))).toEqual(['src/routes/webhooks.js:2']);
    expect(hook(mount("app.use('/webhooks', hooks);\napp.use('/webhooks', guard);"))).toEqual(['src/routes/webhooks.js:2']);
    // Plugged in twice, and only one of them is protected.
    expect(hook(mount("app.use('/webhooks', guard, hooks);\napp.use('/v2/webhooks', hooks);"))).toEqual(['src/routes/webhooks.js:2']);
  });
  it('is quiet when the router itself uses the check', () => {
    const file = `const router = require('express').Router();\nconst guard = require('../guard');\nrouter.use(guard);\nrouter.post('/paystack', ${handler});\nmodule.exports = router;`;
    expect(hook({ 'src/routes/webhooks.js': file, 'src/guard.js': signed })).toEqual([]);
  });
  it('ignores people managing their own webhook settings', () => {
    const file = `const router = require('express').Router();\n// Paystack, Monnify and others\nrouter.post('/', requireUser, async (req, res) => { await Hook.create({ url: req.body.url, provider: 'paystack' }); });\nrouter.post('/test', async (req, res) => { await ping(req.body.url); });\nrouter.post('/paystack/initialize', async (req, res) => { res.json(await start(req.body)); });\nmodule.exports = router;`;
    expect(hook({ 'src/routes/webhooks.js': file })).toEqual([]);
  });
});

describe('FX-TXN-001 money moved in two statements', () => {
  const txn = (code: string, path = 'src/transfers.js') => findings('FX-TXN-001', { [path]: code });
  const debit = "await db.query('update wallets set balance = balance - $1 where user_id = $2', [amount, from]);";
  const credit = "await db.query('UPDATE wallets SET balance = balance + $1 WHERE user_id = $2', [amount, to]);";

  it('flags a debit and a credit that can come apart', () => {
    expect(txn(`async function move(from, to, amount) {\n  ${debit}\n  ${credit}\n}`)).toEqual(['src/transfers.js:2']);
    expect(txn(`router.post('/', auth, async (req, res) => {\n  ${debit}\n  ${credit}\n  await db.query('insert into transactions (amount) values ($1)', [amount]);\n});`)).toEqual(['src/transfers.js:2']);
    expect(txn(`async function move(from, to, amount) {\n  await prisma.wallet.update({ where: { id: from }, data: { balance: { decrement: amount } } });\n  await prisma.wallet.update({ where: { id: to }, data: { balance: { increment: amount } } });\n}`)).toEqual(['src/transfers.js:2']);
  });
  it('is quiet about one statement, or both in one transaction', () => {
    expect(txn(`async function take(from, amount) {\n  ${debit}\n}`)).toEqual([]);
    expect(txn(`async function take(from, amount) {\n  ${debit}\n}\nasync function give(to, amount) {\n  ${credit}\n}`)).toEqual([]);
    expect(txn(`async function move(from, to, amount) {\n  await db.query('BEGIN');\n  ${debit}\n  ${credit}\n  await db.query('COMMIT');\n}`)).toEqual([]);
    expect(txn(`async function move(from, to, amount) {\n  await db.transaction(async () => {\n  ${debit}\n  ${credit}\n  });\n}`)).toEqual([]);
    expect(txn(`async function move(client, from, to, amount) {\n  ${debit.replace('db', 'client')}\n  ${credit.replace('db', 'client')}\n}`)).toEqual([]);
    expect(txn(`async function move(from, to, amount) {\n  ${debit}\n  ${credit}\n}\nasync function transfer(a, b, n) {\n  await withTransaction(async () => { await move(a, b, n); });\n}`)).toEqual([]);
    expect(txn(`async function move(from, to, amount) {\n  await prisma.$transaction([prisma.wallet.update({ where: { id: from }, data: { balance: { decrement: amount } } }), prisma.wallet.update({ where: { id: to }, data: { balance: { increment: amount } } })]);\n}`)).toEqual([]);
  });
});
