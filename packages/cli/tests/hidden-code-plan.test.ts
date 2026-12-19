import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PLANS, RULE_CATALOG, RULE_PACKS } from '@fortis/shared';
import { afterEach, describe, expect, it } from 'vitest';

import { HIDDEN_CODE_RULES } from '../src/rules/hidden-code';
import { FILE_RULES } from '../src/rules';
import { scanBranches } from '../src/branches';
import { runScan } from '../src/scan';

// The malicious-code check is a paid pack. These tests keep it that way: free plans must not run it, Enterprise must.
const TAG = ['global', "o='1-jp-439'"].join('.');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A throwaway git repository whose app.config.js carries a hidden loader (markers assembled so this repo's own scan stays clean). */
function infectedRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fortis-hidden-'));
  dirs.push(dir);
  const loader = `};${' '.repeat(2000)}${TAG};var q=require;q('fs');${'z'.repeat(5000)}`;
  writeFileSync(join(dir, 'app.config.js'), `module.exports = {\n  name: 'app',\n${loader}\n`);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 't'], { cwd: dir });
  return dir;
}

const ids = async (packs: Parameters<typeof runScan>[0]['packs']) => (await runScan({ root: infectedRepo(), scope: 'full', packs, offline: true })).detections.map((d) => d.ruleId);

describe('the malicious-code check is part of Fortis Enterprise', () => {
  it('lives in its own rule pack, for every SUP-OBF rule', () => {
    expect(HIDDEN_CODE_RULES.length).toBeGreaterThanOrEqual(6);
    for (const r of HIDDEN_CODE_RULES) expect(r.pack).toBe('hidden-code');
    const obf = RULE_CATALOG.filter((r) => r.id.startsWith('SUP-OBF-'));
    expect(obf.length).toBe(6);
    for (const r of obf) expect(r.pack).toBe('hidden-code');
    expect(RULE_PACKS).toContain('hidden-code');
    expect(FILE_RULES.filter((r) => r.pack === 'hidden-code').length).toBe(HIDDEN_CODE_RULES.length);
  });

  it('is in the Enterprise plan and in no other', () => {
    expect(PLANS.enterprise.rulePacks).toContain('hidden-code');
    for (const id of ['free', 'core', 'plus'] as const) expect(PLANS[id].rulePacks).not.toContain('hidden-code');
  });

  it('does not run on the free packs: an infected app.config.js is not reported', async () => {
    const found = await ids(['secrets', 'dependencies', 'infrastructure', 'mobile']);
    expect(found.filter((i) => i.startsWith('SUP-OBF-'))).toEqual([]);
  });

  it('does not run on the Core and Plus packs either', async () => {
    const found = await ids(['secrets', 'dependencies', 'infrastructure', 'mobile', 'fintech']);
    expect(found.filter((i) => i.startsWith('SUP-OBF-'))).toEqual([]);
  });

  it('runs on the Enterprise packs: the same file is caught, with the loader as critical', async () => {
    const found = await ids([...PLANS.enterprise.rulePacks]);
    expect(found).toEqual(expect.arrayContaining(['SUP-OBF-001', 'SUP-OBF-002', 'SUP-OBF-003']));
  });
});

describe('--all-branches', () => {
  const git = (dir: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' });

  /** A clean main, and a side branch carrying the loader that nobody has checked out. */
  function cleanMainInfectedBranch(): string {
    const dir = mkdtempSync(join(tmpdir(), 'fortis-branches-'));
    dirs.push(dir);
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'app.config.js'), "module.exports = { name: 'app' };\n");
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'clean');
    git(dir, 'checkout', '-qb', 'feat/stale');
    writeFileSync(join(dir, 'app.config.js'), `module.exports = {\n  name: 'app',\n};${' '.repeat(2000)}${TAG};var q=require;q('fs');${'z'.repeat(5000)}\n`);
    git(dir, 'commit', '-qam', 'infected');
    git(dir, 'checkout', '-q', 'main');
    return dir;
  }

  it('finds a loader on a branch that is not checked out, which a normal scan cannot see', async () => {
    const dir = cleanMainInfectedBranch();
    const normal = await runScan({ root: dir, scope: 'full', packs: [...PLANS.enterprise.rulePacks], offline: true });
    expect(normal.detections.filter((d) => d.ruleId.startsWith('SUP-OBF-'))).toEqual([]);
    const r = scanBranches(dir, { packs: [...PLANS.enterprise.rulePacks] });
    expect(r.branchesScanned).toBe(2);
    expect(r.detections.map((d) => d.ruleId)).toContain('SUP-OBF-001');
    expect(r.detections[0]!.title).toContain('feat/stale');
    expect(r.detections[0]!.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('does nothing without the Enterprise pack', () => {
    const r = scanBranches(cleanMainInfectedBranch(), { packs: ['secrets', 'dependencies'] });
    expect(r.detections).toEqual([]);
  });
});
