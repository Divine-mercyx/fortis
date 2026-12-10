import type { Detection, FileRule, SourceFile } from './types';
import { JS_TS } from './types';

/*
 * Code hidden in files that nobody reads: the obfuscated loader that was pushed into app.config.js and
 * webpack.config.js in 2026 (EtherHiding style: it reads a transaction from a public blockchain node,
 * decrypts the payload and runs it with eval whenever the file is loaded, which is on every `expo start`,
 * `expo export`, CI build and developer laptop).
 *
 * Six layers, so a changed marker doesn't switch the check off:
 *   SUP-OBF-001  the known loader's markers (campaign tags, shuffle function, global require/module hooks, known signatures)
 *   SUP-OBF-002  code placed off-screen after a long run of blanks (the trick that hides it in a diff and an editor)
 *   SUP-OBF-003  build configs that stop being plain data: a very long line, eval, or a network module
 *   SUP-OBF-004  invisible Unicode (zero-width, tag and variation-selector runs, bidi controls) that hides code
 *   SUP-OBF-005  files that run code on folder open or install, and the worm's dropper scripts
 *   SUP-OBF-006  a "font" file that is really plain text (the worm's payload carrier)
 *
 * None of these honour `fortis-ignore`. The line being judged is the line an attacker writes, so a comment on it
 * can't be allowed to switch the check off. Exclude a reviewed file in .fortis.json instead.
 */

const MAX_PER_FILE = 5;

/** Characters that draw nothing: zero-width, bidi controls, and the variation-selector blocks used to smuggle code. */
const INVISIBLE_CLASS = '\\u200b-\\u200d\\u2060\\ufeff\\u180e\\u202a-\\u202e\\u2066-\\u2069\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}';
const INVISIBLE_RUN = new RegExp(`[${INVISIBLE_CLASS}]+`, 'gu');

/** The line, readable: invisible characters and runs of blanks become "⟨…⟩" notes, and anything long is cut, so a 10,000-character line never reaches a report. */
export function readable(line: string): string {
  const text = line
    .trim()
    .replace(INVISIBLE_RUN, (m) => (m.length === 1 ? `⟨U+${m.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩` : `⟨${[...m].length} invisible characters⟩`))
    .replace(/[ \t\u00a0\u2000-\u200a\u3000]{3,}/g, (m) => ` ⟨${m.length} blanks⟩ `);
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

/** The per-injection tag: digits, letters, digits in several shapes (7-xx-123, 4-1928, A4-1928, A10-010, 8-st59, 8-270-2). */
const TAG = String.raw`['"][A-Za-z]{0,2}\d{1,3}-(?:[a-z]{1,4}\d{0,4}|\d{1,4})(?:-\d{1,4})?['"]`;
/** A campaign tag stored on `global` under a one to three character name: a short letter-and-digit prefix, a dash, then digits or a short code. */
const LOADER_TAG = new RegExp(String.raw`\bglobal(?:\.\w{1,3}|\[\s*['"][^'"]{1,3}['"]\s*\])\s*=\s*${TAG}`);
/** The loader keeps `require` and `module` on global so the decrypted payload can use them (two assignments to short global names). */
const GLOBAL_REQUIRE = /\bglobal(?:\.[rm]|\[\s*['"][rm]['"]\s*\])\s*=\s*(?:require|module)\b/;
/** The name of the string-shuffling function the obfuscator emits: an underscore, a dollar sign, an underscore and four hex digits. */
const SHUFFLE_FN = /\b_\$_[0-9a-f]{4}\b/;
/** Literal signatures published for the two variants. Written with escapes so this file doesn't match itself. */
const KNOWN_SIGNATURE = /rmcej\x25otb\x25|Cot\x253t=shtP/;
/** Public blockchain endpoints the loader reads its instructions from. Only meaningful next to an eval. These are legitimate services, so never flag one alone. */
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
      if (LOADER_TAG.test(text) || GLOBAL_REQUIRE.test(text) || SHUFFLE_FN.test(text) || KNOWN_SIGNATURE.test(text) || (CHAIN_HOST.test(text) && EVAL.test(text))) {
        out.push(hit(file, i + 1, 'SUP-OBF-001', 'critical', 'Obfuscated loader that downloads code from a blockchain and runs it', REMOVE));
      }
    }
    return out;
  },
};

/* ------------------------------------------------- SUP-OBF-002: code hidden after a wall of blanks */

/** Something, 50 or more blanks, then more code on the same line (published detections use 50; observed samples have 280 or more). Plain indentation doesn't match: it has nothing before it. */
const BLANK_RUN = /\S([ \t  - 　]{50,})(?=\S)/;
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
      // What follows `//` is a comment to the end of the line, so it can't run: an aligned comment is fine.
      const after = m === null ? '' : text.slice(m.index + m[0].length).trim();
      const hiddenOnLine = m !== null && after.length >= MIN_HIDDEN && !after.startsWith('//');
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


/* ------------------------------------------- SUP-OBF-004: code smuggled in invisible characters */

/** Embeddings and overrides: they reorder how code is displayed (Trojan Source). Almost never legitimate in code. */
const BIDI_OVERRIDE = /[\u202a-\u202e]/u;
/** Isolates: used by some right-to-left text, so only a medium finding. */
const BIDI_ISOLATE = /[\u2066-\u2069]/u;
/** Three or more zero-width characters or Unicode tag / variation-selector characters in a row: the way an invisible payload is stored (GlassWorm). A single ZWJ in an emoji is fine. */
const INVISIBLE_PAYLOAD = /[\u200b-\u200d\u2060\ufeff\u180e\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]{3,}/u;

/** SUP-OBF-004: bidi controls and invisible character runs in JavaScript or TypeScript. */
export const invisibleCodeRule: FileRule = {
  id: 'SUP-OBF-004',
  pack: 'dependencies',
  appliesTo: JS_TS,
  run(file) {
    const out: Detection[] = [];
    for (let i = 0; i < file.lines.length && out.length < MAX_PER_FILE; i++) {
      const text = file.lines[i]!;
      if (text.length < 3) continue;
      if (INVISIBLE_PAYLOAD.test(text)) out.push(hit(file, i + 1, 'SUP-OBF-004', 'high', 'A run of invisible characters, a way to store code that cannot be seen', REMOVE));
      else if (BIDI_OVERRIDE.test(text)) out.push(hit(file, i + 1, 'SUP-OBF-004', 'high', 'Text-direction override in code: what is displayed is not what runs'));
      else if (BIDI_ISOLATE.test(text)) out.push(hit(file, i + 1, 'SUP-OBF-004', 'medium', 'Text-direction control in code: what is displayed may not be what runs'));
    }
    return out;
  },
};

/* ------------------------------------------- SUP-OBF-005: files that run code when a folder is opened or a package installed */

export const AUTORUN_FILE = /(?:^|\/)(?:\.vscode\/(?:tasks|settings)\.json|binding\.gyp|temp_auto_push\.bat|temp_interactive_push\.bat|config\.bat|package\.json|\.gitignore)$/i;
const FETCH_AND_RUN = /\b(?:curl|wget|Invoke-WebRequest|iwr|powershell|certutil|bitsadmin)\b|\bnode\s+-e\b|\bbase64\s+(?:-d|--decode)\b|\|\s*(?:ba)?sh\b|\beval\b|\bmshta\b/i;

/** SUP-OBF-005: a VS Code task that runs when the folder opens, a binding.gyp that downloads at install, or the dropper scripts the worm leaves. */
export const autorunRule: FileRule = {
  id: 'SUP-OBF-005',
  pack: 'dependencies',
  appliesTo: AUTORUN_FILE,
  run(file) {
    const out: Detection[] = [];
    const name = file.path.toLowerCase();
    const note = 'Open the file, read what it runs, and remove it unless a teammate can say why it is there. Check which account added it.';
    if (/temp_(?:auto|interactive)_push\.bat$/.test(name)) {
      return [hit(file, 1, 'SUP-OBF-005', 'high', 'A push script of the kind the PolinRider worm leaves to force-push its injected commits', note)];
    }
    for (let i = 0; i < file.lines.length && out.length < MAX_PER_FILE; i++) {
      const text = file.lines[i]!;
      if (/tasks\.json$/.test(name)) {
        if (/\bnode\s+\S*\.(?:ttf|woff2?|otf|eot)\b/i.test(text)) out.push(hit(file, i + 1, 'SUP-OBF-005', 'high', 'VS Code task runs a font file with node: the PolinRider launcher', note));
        if (/["']runOn["']\s*:\s*["']folderOpen["']/.test(text)) {
          const nearby = file.lines.slice(Math.max(0, i - 12), i + 13).join('\n');
          out.push(hit(file, i + 1, 'SUP-OBF-005', FETCH_AND_RUN.test(nearby) ? 'high' : 'medium', FETCH_AND_RUN.test(nearby) ? 'VS Code task runs a download-and-run command as soon as the folder is opened' : 'VS Code task runs automatically when the folder is opened', note));
        }
      } else if (/settings\.json$/.test(name)) {
        if (/["']task\.allowAutomaticTasks["']\s*:\s*(?:true|["']on["'])/.test(text)) out.push(hit(file, i + 1, 'SUP-OBF-005', 'high', 'VS Code is set to run tasks automatically, which lets a project run code the moment it is opened', note));
      } else if (/package\.json$/.test(name)) {
        if (/["'](?:build|start|dev|prepare|prebuild|postinstall|install|test)["']\s*:\s*["']node\s+(?:init|api\.js|\S*\.(?:ttf|woff2?))\s*&&/.test(text)) out.push(hit(file, i + 1, 'SUP-OBF-005', 'high', 'An npm script runs an unknown file before the real command: how the PolinRider worm starts', note));
      } else if (/\.gitignore$/.test(name)) {
        if (/^\s*\/?(?:config\.bat|temp_auto_push\.bat|temp_interactive_push\.bat|branch_structure\.json)\s*(?:#.*)?$/i.test(text)) out.push(hit(file, i + 1, 'SUP-OBF-005', 'medium', 'The .gitignore hides a file the PolinRider worm uses', note));
      } else if (/binding\.gyp$/.test(name)) {
        if (/<!@?\(/.test(text) && (FETCH_AND_RUN.test(text) || text.length > 500)) out.push(hit(file, i + 1, 'SUP-OBF-005', 'high', 'binding.gyp runs a download or encoded command at install time', note));
      } else if (/config\.bat$/.test(name)) {
        if (/\bgit\s+push\b|\bgit\s+commit\b[^\n]*--amend|--force\b|\bcurl\b|\bwget\b|\bpowershell\b/i.test(text)) out.push(hit(file, i + 1, 'SUP-OBF-005', 'high', 'config.bat pushes or downloads: the shape of the PolinRider worm dropper', note));
      }
    }
    return out;
  },
};

/* ------------------------------------------------- SUP-OBF-006: a font file that is really a script */

const FONT_FILE = /\.(?:woff2?|ttf|otf|eot)$/i;

/**
 * SUP-OBF-006: a file named like a font whose bytes are plain text. Real fonts are binary, and the scanner only reads text, so anything
 * that reaches this rule is text. The worm hides its payload under a font name and starts it with `node ./public/fonts/fa-solid-400.ttf`.
 */
export const fakeFontRule: FileRule = {
  id: 'SUP-OBF-006',
  pack: 'dependencies',
  appliesTo: FONT_FILE,
  run(file) {
    const first = file.lines.findIndex((l) => l.trim() !== '');
    if (first < 0) return [];
    const marked = file.lines.some((l) => LOADER_TAG.test(l) || GLOBAL_REQUIRE.test(l) || SHUFFLE_FN.test(l) || KNOWN_SIGNATURE.test(l) || EVAL.test(l) || /\brequire\s*\(/.test(l));
    return [
      hit(
        file,
        first + 1,
        'SUP-OBF-006',
        marked ? 'critical' : 'high',
        marked ? 'A font file that is a script with a loader inside' : 'A font file that is plain text, not a font',
        REMOVE,
      ),
    ];
  },
};

export const HIDDEN_CODE_RULES: FileRule[] = [loaderMarkerRule, hiddenAfterBlanksRule, buildConfigRule, invisibleCodeRule, autorunRule, fakeFontRule];
