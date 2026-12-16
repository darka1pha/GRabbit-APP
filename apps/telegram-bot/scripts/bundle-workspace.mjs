import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const BOT_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(BOT_DIR, '../..');
const PACKAGES_DIR = join(REPO_ROOT, 'packages');
const DIST_DIR = join(BOT_DIR, 'dist');
const WORKSPACE_OUT_DIR = join(DIST_DIR, '_workspace');
const TMP_TSCONFIG_PATH = join(BOT_DIR, '.tsconfig.workspace.tmp.json');

const WORKSPACE_PACKAGES = new Map([
  ['@grabbit/types', join(WORKSPACE_OUT_DIR, 'types', 'src', 'index.js')],
  ['@grabbit/utils', join(WORKSPACE_OUT_DIR, 'utils', 'src', 'index.js')],
  ['@grabbit/core', join(WORKSPACE_OUT_DIR, 'core', 'src', 'index.js')],
]);

function walkFiles(dir, extFilter) {
  const results = [];
  if (!existsSync(dir)) return results;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, extFilter));
    } else if (entry.isFile() && extFilter(full)) {
      results.push(full);
    }
  }
  return results;
}

function toPosixRelative(fromFile, toFile) {
  let rel = relative(dirname(fromFile), toFile).split(sep).join('/');
  if (!rel.startsWith('./') && !rel.startsWith('../')) {
    rel = `./${rel}`;
  }
  return rel;
}

function resolveWorkspaceTarget(specifier, outFile, sourceTsFile) {
  for (const [pkgName, entryJsPath] of WORKSPACE_PACKAGES.entries()) {
    if (specifier === pkgName) {
      return toPosixRelative(outFile, entryJsPath);
    }
    if (specifier.startsWith(`${pkgName}/`)) {
      const sub = specifier.slice(pkgName.length + 1).replace(/\.js$/, '');
      const pkgShort = pkgName.replace('@grabbit/', '');
      const subTarget = join(WORKSPACE_OUT_DIR, pkgShort, 'src', `${sub}.js`);
      return toPosixRelative(outFile, subTarget);
    }
  }

  if (sourceTsFile && (specifier.startsWith('./') || specifier.startsWith('../'))) {
    if (/\.(?:mjs|cjs|js|json|node)$/i.test(specifier)) {
      return specifier;
    }
    const sourceCandidate = resolve(dirname(sourceTsFile), specifier);
    if (existsSync(join(sourceCandidate, 'index.ts'))) {
      return `${specifier}/index.js`;
    }
    return `${specifier}.js`;
  }

  return specifier;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'else',
  'do',
]);

/**
 * Lightweight zero-dependency JS tokenizer that accurately skips comments, strings,
 * template literals, and regex literals so module specifier rewriting never touches
 * non-code text and needs no external parser packages in Docker builds.
 */
function tokenizeJs(code) {
  const tokens = [];
  const len = code.length;
  let i = 0;

  const canStartRegex = () => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'string' || prev.type === 'number') return false;
    return prev.value !== ')' && prev.value !== ']' && prev.value !== '++' && prev.value !== '--';
  };

  while (i < len) {
    const ch = code[i];

    // Whitespace
    if (ch <= ' ') {
      i++;
      continue;
    }

    // Single-line comment
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < len && code[i] !== '\n' && code[i] !== '\r') i++;
      continue;
    }

    // Multi-line comment
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex()) {
      i++;
      let inClass = false;
      while (i < len) {
        const c = code[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(code[i])) i++;
          break;
        } else if (c === '\n' || c === '\r') {
          break;
        }
        i++;
      }
      tokens.push({ type: 'regex', start: i, end: i, value: '' });
      continue;
    }

    // Quoted string literal
    if (ch === "'" || ch === '"') {
      const start = i;
      const quote = ch;
      i++;
      let value = '';
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\' && i + 1 < len) {
          value += code[i + 1];
          i += 2;
          continue;
        }
        value += code[i++];
      }
      if (i < len) i++; // closing quote
      tokens.push({ type: 'string', start, end: i, value });
      continue;
    }

    // Template literal (skip raw chunks, still scan nested ${...} expressions)
    if (ch === '`') {
      i++;
      while (i < len) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === '`') {
          i++;
          break;
        }
        if (code[i] === '$' && code[i + 1] === '{') {
          i += 2;
          let depth = 1;
          const exprStart = i;
          while (i < len && depth > 0) {
            if (code[i] === "'" || code[i] === '"') {
              const q = code[i++];
              while (i < len && code[i] !== q) {
                if (code[i] === '\\') i++;
                i++;
              }
              if (i < len) i++;
              continue;
            }
            if (code[i] === '{') depth++;
            else if (code[i] === '}') depth--;
            if (depth > 0) i++;
          }
          const innerTokens = tokenizeJs(code.slice(exprStart, i));
          for (const t of innerTokens) {
            tokens.push({ ...t, start: t.start + exprStart, end: t.end + exprStart });
          }
          if (i < len) i++; // closing '}'
          continue;
        }
        i++;
      }
      tokens.push({ type: 'template', start: i, end: i, value: '' });
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(code[i])) i++;
      tokens.push({ type: 'ident', start, end: i, value: code.slice(start, i) });
      continue;
    }

    // Number
    if (/[0-9]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[0-9a-zA-Z_.]/.test(code[i])) i++;
      tokens.push({ type: 'number', start, end: i, value: code.slice(start, i) });
      continue;
    }

    // Punctuator
    const two = code.slice(i, i + 2);
    if (two === '++' || two === '--') {
      tokens.push({ type: 'punct', start: i, end: i + 2, value: two });
      i += 2;
      continue;
    }
    tokens.push({ type: 'punct', start: i, end: i + 1, value: ch });
    i++;
  }

  return tokens;
}

function collectSpecifierLiterals(tokens) {
  const literals = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    if (prev && prev.type === 'punct' && prev.value === '.') continue;

    if (tok.type === 'ident' && tok.value === 'import') {
      const next = tokens[i + 1];
      if (!next) continue;

      // Side-effect import: import 'spec'
      if (next.type === 'string') {
        literals.push(next);
        continue;
      }

      // Dynamic import: import('spec')
      if (next.type === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        const after = tokens[i + 3];
        if (arg?.type === 'string' && after?.type === 'punct' && (after.value === ')' || after.value === ',')) {
          literals.push(arg);
        }
        continue;
      }

      // Static import: import ... from 'spec'
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j].type === 'punct' && tokens[j].value === ';') break;
        if (
          tokens[j].type === 'ident' &&
          tokens[j].value === 'from' &&
          tokens[j + 1]?.type === 'string'
        ) {
          literals.push(tokens[j + 1]);
          break;
        }
      }
      continue;
    }

    if (tok.type === 'ident' && tok.value === 'export') {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.type === 'punct' && (next.value === '*' || next.value === '{')) {
        let braceDepth = 0;
        for (let j = i + 1; j < tokens.length; j++) {
          const t = tokens[j];
          if (t.type === 'punct' && t.value === '{') braceDepth++;
          else if (t.type === 'punct' && t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
          else if (braceDepth === 0 && t.type === 'punct' && t.value === ';') break;
          else if (
            braceDepth === 0 &&
            t.type === 'ident' &&
            t.value === 'from' &&
            tokens[j + 1]?.type === 'string'
          ) {
            literals.push(tokens[j + 1]);
            break;
          }
        }
      }
    }
  }
  return literals;
}

/**
 * Tokenizes emitted JS and rewrites ESM import/export module specifiers accurately via offsets.
 */
function rewriteModuleSpecifiers(code, transformSpec) {
  const tokens = tokenizeJs(code);
  const literals = collectSpecifierLiterals(tokens);
  if (literals.length === 0) return code;

  // Deduplicate and apply edits back-to-front so earlier offsets remain valid
  const uniqueByStart = new Map();
  for (const lit of literals) {
    uniqueByStart.set(lit.start, lit);
  }
  const sorted = [...uniqueByStart.values()].sort((a, b) => b.start - a.start);

  let result = code;
  for (const lit of sorted) {
    const { start, end, value } = lit;
    const rewritten = transformSpec(value);
    if (rewritten !== value) {
      const quote = code[start] === '"' ? '"' : "'";
      result = `${result.slice(0, start)}${quote}${rewritten}${quote}${result.slice(end)}`;
    }
  }
  return result;
}

function runTsc(tsconfigPath) {
  if (process.platform === 'win32') {
    const tscCmd = join(BOT_DIR, 'node_modules', '.bin', 'tsc.cmd');
    execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', tscCmd, '-p', tsconfigPath], {
      cwd: BOT_DIR,
      stdio: 'inherit',
    });
    return;
  }
  const tscBin = join(BOT_DIR, 'node_modules', '.bin', 'tsc');
  execFileSync(tscBin, ['-p', tsconfigPath], {
    cwd: BOT_DIR,
    stdio: 'inherit',
  });
}

function compileWorkspacePackages() {
  rmSync(WORKSPACE_OUT_DIR, { recursive: true, force: true });

  const tsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      lib: ['ES2022', 'DOM'],
      strict: false,
      skipLibCheck: true,
      esModuleInterop: true,
      declaration: false,
      sourceMap: false,
      noEmit: false,
      rootDir: '../../packages',
      outDir: './dist/_workspace',
      paths: {
        '@grabbit/types': ['../../packages/types/src/index.ts'],
        '@grabbit/utils': ['../../packages/utils/src/index.ts'],
        '@grabbit/core': ['../../packages/core/src/index.ts'],
      },
    },
    include: [
      '../../packages/types/src/**/*.ts',
      '../../packages/utils/src/**/*.ts',
      '../../packages/core/src/**/*.ts',
    ],
    exclude: ['../../**/*.test.ts', '../../**/*.spec.ts', '../../**/*.d.ts'],
  };

  writeFileSync(TMP_TSCONFIG_PATH, JSON.stringify(tsconfig, null, 2), 'utf8');
  try {
    runTsc(TMP_TSCONFIG_PATH);
  } finally {
    rmSync(TMP_TSCONFIG_PATH, { force: true });
  }

  mkdirSync(WORKSPACE_OUT_DIR, { recursive: true });
  writeFileSync(join(WORKSPACE_OUT_DIR, 'package.json'), '{\n  "type": "module"\n}\n', 'utf8');

  for (const outJsFile of walkFiles(WORKSPACE_OUT_DIR, (p) => p.endsWith('.js'))) {
    const relFromWs = relative(WORKSPACE_OUT_DIR, outJsFile);
    const sourceTsFile = join(PACKAGES_DIR, relFromWs.replace(/\.js$/, '.ts'));
    const raw = readFileSync(outJsFile, 'utf8');
    const updated = rewriteModuleSpecifiers(raw, (spec) =>
      resolveWorkspaceTarget(spec, outJsFile, sourceTsFile)
    );
    if (updated !== raw) {
      writeFileSync(outJsFile, updated, 'utf8');
    }
  }
}

function rewriteDistWorkspaceImports() {
  for (const distJsFile of walkFiles(DIST_DIR, (p) => p.endsWith('.js'))) {
    if (distJsFile.startsWith(WORKSPACE_OUT_DIR)) continue;
    const raw = readFileSync(distJsFile, 'utf8');
    if (!raw.includes('@grabbit/')) continue;

    const updated = rewriteModuleSpecifiers(raw, (spec) =>
      resolveWorkspaceTarget(spec, distJsFile, null)
    );
    if (updated !== raw) {
      writeFileSync(distJsFile, updated, 'utf8');
    }
  }
}

compileWorkspacePackages();
rewriteDistWorkspaceImports();
