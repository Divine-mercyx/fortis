import type { Detection, FileRule, SourceFile } from './types';
import { JS_TS } from './types';

/*
 * Code hidden in files that nobody reads: the obfuscated loader that was pushed into app.config.js and
 * webpack.config.js in 2026 (EtherHiding style: it reads a transaction from a public blockchain node,
 * decrypts the payload and runs it with eval whenever the file is loaded, which is on every `expo start`,
 * `expo export`, CI build and developer laptop).
 *
 * Three layers, so a changed marker doesn't switch the check off:
 *   SUP-OBF-001  the known loader's own markers
 *   SUP-OBF-002  code placed off-screen after a long run of blanks (the trick that hides it in a diff and an editor)
 *   SUP-OBF-003  build configs that stop being plain data: a very long line, eval, or a network module
 *
 * None of these honour `fortis-ignore`. The line being judged is the line an attacker writes, so a comment on it
 * can't be allowed to switch the check off. Exclude a reviewed file in .fortis.json instead.
 */

const MAX_PER_FILE = 5;

/** The line, readable: runs of blanks become "⟨N blanks⟩" and anything long is cut, so a 10,000-character line never reaches a report. */
export function readable(line: string): string {
  const text = line.trim().replace(/[ \t  - 　]{3,}/g, (m) => ` ⟨${m.length} blanks⟩ `);
  return text.length > 200 ? `${text.slice(0, 160)} … (${line.length} characters in all)` : text;
}

const hit = (file: SourceFile, line: number, ruleId: string, severity: Detection['severity'], title: string, fix?: string): Detection => ({
  ruleId,
  severity,
  title,
  file: file.path,
  line,
  snippet: readable(file.lines[line - 1] ?? ''),
  ...(fix ? { fix } : {}),
});

const REMOVE =
  'Do not run this file. Restore it from a commit before the change (git show <good-commit>:<file>), find how it got in (which account pushed it, ' +
  'which machine), and rotate every secret that was reachable where the file was loaded: developer laptops, CI and build servers.';

/* ----------------------------------------------------------- SUP-OBF-001: the loader's markers */

/** A campaign tag stored on `global`: digits, letters, digits, such as 7-xx-123. */
const LOADER_TAG = /\bglobal(?:\.\w+|\[\s*['"]\w+['"]\s*\])\s*=\s*(['"])\d{1,4}-[a-z]{2,4}-\d{1,4}\1/;
/** The name of the string-shuffling function the obfuscator emits: an underscore, a dollar sign, an underscore and four hex digits. */
const SHUFFLE_FN = /\b_\$_[0-9a-f]{4}\b/;
/** Public blockchain endpoints the loader reads its instructions from. Only meaningful next to an eval. */
const CHAIN_HOST = /(?:bsc-dataseed|publicnode\.com|blastapi\.io|drpc\.org|mevblocker\.io|trongrid\.io|fullnode\.mainnet\.aptoslabs\.com|api\.mainnet-beta\.solana\.com)/i;
const EVAL = /\beval\s*\(|\bnew\s+Function\s*\(/;

/** SUP-OBF-001: the obfuscated loader that downloads code from a blockchain and runs it. */
export const loaderMarkerRule: FileRule = {
  id: 'SUP-OBF-001',
  pack: 'dependencies',
  appliesTo: JS_TS,
  run(file) {
    const out: Detection[] = [];
    for (let i = 0; i < file.lines.length && out.length < MAX_PER_FILE; i++) {
      const text = file.lines[i]!;
      if (text.length < 20) continue;
      if (LOADER_TAG.test(text) || SHUFFLE_FN.test(text) || (CHAIN_HOST.test(text) && EVAL.test(text))) {
        out.push(hit(file, i + 1, 'SUP-OBF-001', 'critical', 'Obfuscated loader that downloads code from a blockchain and runs it', REMOVE));
      }
    }
    return out;
  },
};

/* ------------------------------------------------- SUP-OBF-002: code hidden after a wall of blanks */

/** Something, 100 or more blanks, then more code on the same line. Plain indentation doesn't match: it has nothing before it. */
const BLANK_RUN = /\S([ \t  - 　]{100,})(?=\S)/;
const MIN_HIDDEN = 40;
/** Blank lines in a row before code. Generated files don't do this; a hand-hidden payload does. */
const BLANK_LINES = 200;

/** SUP-OBF-002: code pushed off-screen by a long run of blanks on the line, or by hundreds of empty lines. */
export const hiddenAfterBlanksRule: FileRule = {
  id: 'SUP-OBF-002',
  pack: 'dependencies',
  appliesTo: JS_TS,
  run(file) {
    const out: Detection[] = [];
    let blanks = 0;
    for (let i = 0; i < file.lines.length && out.length < MAX_PER_FILE; i++) {
      const text = file.lines[i]!;
      if (text.trim() === '') {
        blanks++;
        continue;
      }
      const afterWall = blanks >= BLANK_LINES;
      blanks = 0;
      const m = BLANK_RUN.exec(text);
      const hiddenOnLine = m !== null && text.slice(m.index + m[0].length).trim().length >= MIN_HIDDEN;
      if (afterWall || hiddenOnLine) {
        out.push(
          hit(file, i + 1, 'SUP-OBF-002', 'high', afterWall ? 'Code placed below hundreds of empty lines, out of sight' : 'Code hidden after a long run of blanks on one line', REMOVE),
        );
      }
    }
    return out;
  },
};

/* --------------------------------------------- SUP-OBF-003: build configs must stay plain data */

/** Files the build tools load and run: app.config.js, metro.config.js, babel.config.js, webpack.config.js, .eslintrc.js, gulpfile.js and the like. */
export const BUILD_CONFIG = /(?:^|\/)(?:[\w.-]+\.config|\.eslintrc|\.babelrc|gulpfile|Gruntfile)\.[cm]?[jt]s$/;
const MAX_CONFIG_LINE = 1000;
const NET_MODULE = /\b(?:require\s*\(|import\s*\(|from\s+)\s*['"](?:node:)?(?:https?|net|tls|dgram|dns|http2)['"]/;

/** SUP-OBF-003: a build config with a very long line, eval, or a network module. These files run on every build, so they should be short and plain. */
export const buildConfigRule: FileRule = {
  id: 'SUP-OBF-003',
  pack: 'dependencies',
  appliesTo: BUILD_CONFIG,
  run(file) {
    const out: Detection[] = [];
    for (let i = 0; i < file.lines.length && out.length < MAX_PER_FILE; i++) {
      const text = file.lines[i]!;
      if (text.length > MAX_CONFIG_LINE) {
        out.push(hit(file, i + 1, 'SUP-OBF-003', 'high', `Build config has a line of ${text.length} characters`, REMOVE));
      } else if (EVAL.test(text)) {
        out.push(hit(file, i + 1, 'SUP-OBF-003', 'high', 'Build config runs eval or new Function', 'Build configs should be plain data. Remove the dynamic code, or move what it does into a reviewed script.'));
      } else if (NET_MODULE.test(text)) {
        out.push(hit(file, i + 1, 'SUP-OBF-003', 'medium', 'Build config loads a network module', 'A build config has no reason to open connections. If it must read remote settings, do it in a reviewed script and keep the config plain.'));
      }
    }
    return out;
  },
};

export const HIDDEN_CODE_RULES: FileRule[] = [loaderMarkerRule, hiddenAfterBlanksRule, buildConfigRule];
