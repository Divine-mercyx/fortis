import { execFileSync, spawnSync } from 'node:child_process';

import type { RulePack } from '@fortis/shared';

import { makeFilter } from './files';
import { rulesFor } from './rules/index';
import type { Detection, SourceFile } from './rules/types';

export type BranchesResult = { detections: Detection[]; branchesScanned: number; filesChecked: number };

const MAX_BYTES = 1_000_000;

function git(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return '';
  }
}

/**
 * The malicious-code check on the tip of every branch, local and remote, not just the one that is
 * checked out. A loader pushed to a branch nobody has opened still runs the day someone builds it,
 * so each branch is read straight from git (nothing is checked out). Identical files on many
 * branches are checked once and reported once, listing the branches that carry them.
 */
export function scanBranches(root: string, opts: { packs: readonly RulePack[]; ignore?: string[] }): BranchesResult {
  const rules = rulesFor(opts.packs).filter((r) => r.pack === 'hidden-code');
  const keep = makeFilter(opts.ignore);
  const refs = git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes'])
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter(([name, sha]) => name && sha && !name.endsWith('/HEAD'))
    .map(([name, sha]) => ({ name: name!.replace(/^refs\/(?:heads|remotes)\//, ''), sha: sha! }));

  // blob sha -> where it lives. A blob on several branches is read once.
  const blobs = new Map<string, { path: string; branches: string[]; commit: string }>();
  for (const ref of refs) {
    for (const line of git(root, ['ls-tree', '-r', '--long', ref.sha]).split('\n')) {
      // <mode> <type> <sha> <size>\t<path>
      const m = /^\d+ blob ([0-9a-f]+)\s+(\d+)\t(.+)$/.exec(line);
      if (!m) continue;
      const [, blob, size, path] = m;
      if (Number(size) > MAX_BYTES || !keep(path!) || !rules.some((r) => r.appliesTo.test(path!))) continue;
      const key = `${blob}|${path}`;
      const seen = blobs.get(key);
      if (seen) seen.branches.push(ref.name);
      else blobs.set(key, { path: path!, branches: [ref.name], commit: ref.sha });
    }
  }

  const detections: Detection[] = [];
  const entries = [...blobs.entries()];
  if (entries.length) {
    // One `git cat-file --batch` for every file keeps this to a single process.
    const input = entries.map(([key]) => key.split('|')[0]).join('\n') + '\n';
    const out = spawnSync('git', ['cat-file', '--batch'], { cwd: root, input, maxBuffer: 1024 * 1024 * 1024 });
    const buf = out.stdout ?? Buffer.alloc(0);
    let pos = 0;
    for (const [, info] of entries) {
      const eol = buf.indexOf(0x0a, pos);
      if (eol < 0) break;
      const size = Number(buf.subarray(pos, eol).toString().split(' ')[2]);
      const body = buf.subarray(eol + 1, eol + 1 + size);
      pos = eol + 1 + size + 1;
      if (!Number.isFinite(size) || body.includes(0)) continue;
      const text = body.toString('utf8');
      const file: SourceFile = { path: info.path, text, lines: text.split(/\r?\n/) };
      const where = info.branches.length > 3 ? `${info.branches.slice(0, 3).join(', ')} and ${info.branches.length - 3} more` : info.branches.join(', ');
      for (const rule of rules) {
        if (!rule.appliesTo.test(info.path)) continue;
        for (const d of rule.run(file, { idempotencyHelpers: new Set() })) {
          detections.push({ ...d, commit: info.commit, title: `${d.title} (on branch ${where})` });
        }
      }
    }
  }
  return { detections, branchesScanned: refs.length, filesChecked: entries.length };
}
