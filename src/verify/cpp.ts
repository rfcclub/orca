import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { hashBytes, selectedFile, sourceBinding, withDiagnostics, type ExecutionReceipt, type TestSelection } from './execution.js';

type Evidence = Pick<ExecutionReceipt, 'assertions' | 'reasons' | 'outcome'>;

export const CPP_FRAMEWORK = 'cmake-gtest';

function onPath(name: string, given: string | undefined, variable: string): string {
  if (given !== undefined && !isAbsolute(given)) throw new Error(`${variable} must be an absolute path`);
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = given ? [given] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, file));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`${file} not found on PATH${given === undefined ? ` (set ${variable})` : ''}`);
}

/** cmake on PATH (or ORCA_CMAKE, absolute); ctest must sit beside it so both come from one CMake install. */
export function cmakeBinaries(): { cmake: string; ctest: string } {
  const cmake = onPath('cmake', process.env.ORCA_CMAKE, 'ORCA_CMAKE');
  const ctest = join(dirname(cmake), process.platform === 'win32' ? 'ctest.exe' : 'ctest');
  if (!existsSync(ctest)) throw new Error(`ctest not found beside ${cmake}`);
  return { cmake, ctest };
}

/** The C++ compiler CMake is told to use: CXX when it is absolute, else CXX or c++ looked up on PATH. */
export function cxxCompiler(): string {
  const cxx = process.env.CXX;
  if (cxx && isAbsolute(cxx)) return onPath('c++', cxx, 'CXX');
  if (cxx && /[\\/]|\s/.test(cxx)) throw new Error('CXX must be an absolute path or a bare compiler name');
  return onPath(cxx || 'c++', undefined, 'CXX');
}

/** GoogleTest reads GTEST_* (repeat, shuffle, fail fast, filter) from the environment, so the host's are dropped. */
const gtestEnv = () => Object.fromEntries(Object.entries({ ...process.env, CI: 'true' })
  .filter(([key]) => !/^GTEST_/i.test(key)));

const firstLine = (text: string) => text.split('\n').find(l => l.trim())?.trim() ?? '';

/**
 * The identity a C++ receipt binds: cmake's path and sha256, the cmake and ctest versions, and the compiler's path,
 * sha256 and version. CMake is configured with exactly that compiler.
 */
export function cppRunnerIdentity(): { entry: string; sha256: string; version: string } {
  const { cmake, ctest } = cmakeBinaries();
  const cxx = cxxCompiler();
  const ask = (file: string) => firstLine(execFileSync(file, ['--version'], { encoding: 'utf8', env: gtestEnv(),
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 }));
  const version = [ask(cmake), ask(ctest), `${cxx} ${hashBytes(readFileSync(realpathSync(cxx)))} ${ask(cxx)}`].join('\n');
  return { entry: cmake, sha256: hashBytes(readFileSync(realpathSync(cmake))), version };
}

/** Strip comments, string and char literals (raw strings included) so declarations and macros are read from code only. */
function codeOnly(source: string): string {
  return source.replace(/R"([^()\\\s]{0,16})\([\s\S]*?\)\1"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    m => m.replace(/[^\n]/g, ' '));
}

const TEST_DECL = /(?:^|[^\w])(TEST|TEST_F)\s*\(\s*([A-Za-z_]\w*)\s*,\s*([A-Za-z_]\w*)\s*\)\s*\{/g;
/** GoogleTest's check macros. EXPECT_CALL and ON_CALL set up mocks; their failures land elsewhere, so they are not checks. */
const CHECK_MACRO = /(?:^|[^\w])(?:(?:EXPECT|ASSERT)_(?!CALL\b)[A-Z0-9_]+|FAIL|ADD_FAILURE(?:_AT)?)\s*\(/g;

export interface Declared { body: string; line: number; checkLines: Set<number> }

function closing(code: string, open: number, pair: [string, string]): number {
  let depth = 0;
  for (let at = open; at < code.length; at++) {
    if (code[at] === pair[0]) depth++;
    else if (code[at] === pair[1] && --depth === 0) return at;
  }
  return -1;
}

const lineAt = (code: string, index: number) => code.slice(0, index).split('\n').length;

/** TEST and TEST_F bodies in one file, keyed by GoogleTest's full name (`Suite.Name`). */
export function declaredTests(source: string): Map<string, Declared[]> {
  const code = codeOnly(source);
  const out = new Map<string, Declared[]>();
  for (const m of code.matchAll(TEST_DECL)) {
    const open = m.index! + m[0].length - 1;
    const close = closing(code, open, ['{', '}']);
    if (close < 0) continue;
    const body = code.slice(open + 1, close);
    const checkLines = new Set<number>();
    for (const call of body.matchAll(CHECK_MACRO)) {
      const start = open + 1 + call.index! + call[0].length - 1;
      const paren = closing(code, start, ['(', ')']);
      if (paren < 0 || paren > close) continue;
      // A streamed message (`<< "why"`) belongs to the check up to the end of its statement.
      const semicolon = code.indexOf(';', paren);
      const end = semicolon < 0 || semicolon > close ? paren : semicolon;
      for (let line = lineAt(code, open + 1 + call.index!); line <= lineAt(code, end); line++) checkLines.add(line);
    }
    const name = `${m[2]}.${m[3]}`;
    out.set(name, [...(out.get(name) ?? []), { body, line: lineAt(code, m.index! + m[0].indexOf(m[1])), checkLines }]);
  }
  return out;
}

/** CALC-001 becomes the token CALC_001, compared without case, after the start or a non-alphanumeric. */
const idToken = (id: string) => new RegExp(`(?:^|[^A-Za-z0-9])${id.replace(/[^A-Za-z0-9_]/g, '_')}(?![0-9])`, 'i');

interface Target { id: string; test: string; name: string; declared: Declared | null; reason?: string }

/** Which GoogleTest test each selection names, read from the selected file before anything runs. */
function targetsOf(root: string, selection: TestSelection[]): Target[] {
  if (!existsSync(join(root, 'CMakeLists.txt'))) throw new Error('tdd.framework cmake-gtest needs a CMakeLists.txt at the project root');
  return selection.map(selected => {
    if (!/\.(?:cpp|cc|cxx)$/.test(selected.test)) throw new Error(`cmake-gtest test must be a .cpp, .cc or .cxx file: ${selected.test}`);
    const declared = declaredTests(readFileSync(selectedFile(root, selected.test), 'utf8'));
    const names = selected.assertion ? [selected.assertion].filter(n => declared.has(n))
      : [...declared.keys()].filter(n => idToken(selected.id).test(n.split('.')[1]));
    const target = { id: selected.id, test: selected.test };
    if (names.length !== 1 || declared.get(names[0])!.length !== 1) {
      return { ...target, name: '', declared: null,
        reason: `Expected exactly one TEST or TEST_F in ${selected.test} for ${selected.id}; found ${names.length}` };
    }
    if (/\.DISABLED_/.test(names[0]) || names[0].startsWith('DISABLED_')) {
      return { ...target, name: names[0], declared: null, reason: `${selected.id}: ${names[0]} is disabled` };
    }
    return { ...target, name: names[0], declared: declared.get(names[0])![0] };
  });
}

const MESSAGE_LIMIT = 2000;
const bounded = (text: string) => text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}… [truncated]` : text;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text: string) => text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, name: string) =>
  name.startsWith('#x') ? String.fromCodePoint(parseInt(name.slice(2), 16))
    : name.startsWith('#') ? String.fromCodePoint(Number(name.slice(1))) : ENTITIES[name] ?? whole);
const attrsOf = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(m => [m[1], decode(m[2])]));

interface CppCase { run: number; binary: string; name: string; file: string; status: 'passed' | 'failed' | 'skipped' | 'error'; failures: string[] }

/**
 * Cases from one GoogleTest XML report. A failure whose first line is `file:line` comes from a check; anything
 * else (a thrown exception, a fatal failure in a fixture outside the test) is an error. Only the location is kept:
 * a check's message can quote any value the test touched.
 */
function casesOf(root: string, run: number, binary: string, xml: string): { cases: CppCase[]; tests: number } {
  const suites = /<testsuites\b([^>]*)>/.exec(xml);
  if (!suites || !/<\/testsuites>\s*$/.test(xml)) throw new Error(`${binary} wrote an incomplete GoogleTest report`);
  const base = realpathSync(root);
  const cases: CppCase[] = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attrs = attrsOf(m[1]);
    const inner = m[3] ?? '';
    const file = attrs.file ? (() => {
      const absolute = existsSync(attrs.file) ? realpathSync(attrs.file) : attrs.file;
      const rel = relative(base, absolute);
      return rel.startsWith('..') || isAbsolute(rel) ? `(outside the project) ${basename(absolute)}` : rel.split(sep).join('/');
    })() : '';
    const failures = [...inner.matchAll(/<failure\b([^>]*?)(?:\/>|>)/g)].map(f => {
      const at = /^(.+):(\d+)$/.exec(firstLine(attrsOf(f[1]).message ?? ''));
      if (!at) return 'Error: a failure outside a check (an exception or a setup failure)';
      const absolute = existsSync(at[1]) ? realpathSync(at[1]) : at[1];
      const rel = relative(base, absolute);
      return bounded(`AssertionError: ${rel.startsWith('..') || isAbsolute(rel) ? basename(absolute) : rel.split(sep).join('/')}:${at[2]}`);
    });
    const status: CppCase['status'] = attrs.status === 'notrun' || attrs.result === 'skipped' || /<skipped\b/.test(inner) ? 'skipped'
      : failures.some(f => !f.startsWith('AssertionError')) ? 'error' : failures.length ? 'failed'
        : attrs.result === 'completed' || attrs.result === undefined ? 'passed' : 'error';
    cases.push({ run, binary, name: `${attrs.classname ?? ''}.${attrs.name ?? ''}`, file, status, failures: status === 'skipped' ? [] : failures });
  }
  return { cases, tests: cases.length };
}

const reportSchema = z.object({
  filter: z.array(z.string()),
  error: z.string().max(MESSAGE_LIMIT + 20).optional(),
  runs: z.array(z.object({ binary: z.string(), directory: z.string(), filter: z.array(z.string()),
    exit_code: z.number().int().nullable(), report: z.boolean() }).strict()),
  cases: z.array(z.object({ run: z.number().int(), binary: z.string(), name: z.string(), file: z.string(),
    status: z.enum(['passed', 'failed', 'skipped', 'error']), failures: z.array(z.string().max(MESSAGE_LIMIT + 40)) }).strict()),
}).strict();

/** The selected GoogleTest names, sorted; a report must have been made for exactly these. */
const planOf = (targets: Target[]) => [...new Set(targets.filter(t => !t.reason).map(t => t.name))].sort();

/**
 * One run per test binary and working directory: the binary's path inside the build tree, the directory ctest
 * registered for its tests, the names it ran, its exit code and its XML (if any).
 */
export interface CppRun { binary: string; directory: string; filter: string[]; exit_code: number | null; xml: string | null }

/** The receipt keeps per run its binary, names and exit code, and per case its name, file, status and check locations. */
export function summarizeGoogleTest(root: string, filter: string[], runs: CppRun[], error?: string): string {
  const head = { filter, runs: runs.map(r => ({ binary: r.binary, directory: r.directory, filter: r.filter, exit_code: r.exit_code,
    report: r.xml !== null })) };
  try {
    if (error) throw new Error(error);
    const cases = runs.flatMap((r, i) => r.xml === null ? [] : casesOf(root, i, r.binary, r.xml).cases);
    return JSON.stringify({ ...head, cases });
  } catch (err) {
    return JSON.stringify({ ...head, error: bounded((err as Error).message), cases: [] });
  }
}

/** 0 when every run passed, 1 when every run ended 0 or 1 with at least one 1, else the first other code. */
export function combinedExitCode(codes: (number | null)[]): number | null {
  if (codes.length === 0) return null;
  const other = codes.find(c => c !== 0 && c !== 1);
  if (other !== undefined) return other;
  return codes.includes(1) ? 1 : 0;
}

/** Evidence from a C++ receipt's summary, with RED only from a failure reported on a check line of the selected test. */
export function cppEvidence(root: string, selection: TestSelection[], report: string, exitCode: number | null): Evidence {
  const reasons: string[] = [];
  const assertions: ExecutionReceipt['assertions'] = [];
  let green = false;
  let red = false;
  try {
    const data = reportSchema.parse(JSON.parse(report));
    const targets = targetsOf(root, selection);
    if (JSON.stringify(data.filter) !== JSON.stringify(planOf(targets))) throw new Error('the report was not made for this selection');
    if (data.error) throw new Error(data.error);
    if (JSON.stringify([...new Set(data.runs.flatMap(r => r.filter))].sort()) !== JSON.stringify(data.filter)) {
      throw new Error('the runs do not cover the selection');
    }
    if (combinedExitCode(data.runs.map(r => r.exit_code)) !== exitCode) throw new Error('the exit code does not match the runs');
    if (data.cases.some(c => c.run >= data.runs.length || data.runs[c.run].binary !== c.binary)) throw new Error('a case names no run');
    data.runs.forEach((run, i) => {
      if (!run.report) { reasons.push(`${run.binary} wrote no GoogleTest report (crash, timeout or setup failure)`); return; }
      const mine = data.cases.filter(c => c.run === i);
      const ran = mine.filter(c => c.status !== 'skipped').map(c => c.name);
      if (ran.some(n => !run.filter.includes(n))) reasons.push(`${run.binary} ran a test that was not selected`);
      // Each binary's exit must agree with its own report, so one binary's failure cannot cover another's odd exit.
      const failing = mine.filter(c => c.status === 'failed' || c.status === 'error').length;
      if (!(run.exit_code === 0 && failing === 0) && !(run.exit_code === 1 && failing > 0)) {
        reasons.push(`${run.binary} exited ${run.exit_code} but its report shows ${failing} failing test(s)`);
      }
    });
    const keys: string[] = [];
    for (const t of targets) {
      if (t.reason) { reasons.push(t.reason); continue; }
      const matches = data.cases.filter(c => c.name === t.name);
      if (matches.length !== 1) { reasons.push(`Expected exactly one executed assertion for ${t.id}; found ${matches.length}`); continue; }
      const [match] = matches;
      const file = relative(realpathSync(root), selectedFile(root, t.test)).split(sep).join('/');
      if (match.file !== file) { reasons.push(`${t.id}: ${t.name} ran from ${match.file || 'an unknown file'}, not ${t.test}`); continue; }
      if (match.status === 'passed' && !t.declared!.checkLines.size) {
        reasons.push(`${t.id} passed but ${t.name} calls no EXPECT_, ASSERT_, FAIL or ADD_FAILURE check Orca can see`);
      }
      let status = match.status;
      if (status === 'failed' && !match.failures.every(f => {
        const at = /^AssertionError: (.+):(\d+)$/.exec(f);
        return at !== null && at[1] === file && t.declared!.checkLines.has(Number(at[2]));
      })) {
        status = 'error';
        reasons.push(`${t.id} failed outside a check line of ${t.name}`);
      }
      // GoogleTest reports that the test body returned without a failure, not that a check ran: method-pass evidence.
      assertions.push({ id: t.id, test: t.test, name: match.name, status, failures: match.failures,
        ...(status === 'passed' ? { evidence: 'method-pass' as const } : {}) });
      keys.push(`${match.run}\0${match.name}`);
    }
    if (new Set(keys).size !== keys.length) reasons.push('An executed assertion was reused for multiple required IDs');
    const failing = data.cases.filter(c => c.status === 'failed' || c.status === 'error');
    green = exitCode === 0 && failing.length === 0 && assertions.length === selection.length && assertions.every(a => a.status === 'passed');
    const failed = assertions.filter(a => a.status === 'failed');
    red = exitCode === 1 && assertions.length === selection.length && failed.length > 0 &&
      assertions.every(a => a.status === 'passed' || a.status === 'failed') &&
      failing.every(c => c.status === 'failed' && keys.includes(`${c.run}\0${c.name}`)) &&
      failed.every(a => a.failures.length > 0 && a.failures.every(f => /^AssertionError\b/.test(f)));
    if (!green && !red) reasons.push('Required assertions did not establish GREEN or assertion-failure RED');
  } catch (error) {
    reasons.push(`Missing or invalid GoogleTest report: ${(error as Error).message}`);
  }
  return { assertions, reasons, outcome: reasons.length === 0 ? green ? 'green' : red ? 'red' : 'inconclusive' : 'inconclusive' };
}

const ctestSchema = z.object({ tests: z.array(z.object({ name: z.string(), command: z.array(z.string()).optional(),
  properties: z.array(z.object({ name: z.string(), value: z.unknown() })).optional() }).passthrough()) }).passthrough();

/**
 * The ctest test properties Orca can honour: the working directory it runs the binary from, labels, and CMake's own
 * bookkeeping (DEF_SOURCE_LINE is where the test is defined). SKIP_REGULAR_EXPRESSION is honoured only with the
 * pattern gtest_discover_tests adds, which Orca applies to each test's own output (see skipTextIn).
 */
const SUPPORTED_PROPERTIES = new Set(['WORKING_DIRECTORY', 'SKIP_REGULAR_EXPRESSION', 'LABELS', '_BACKTRACE_TRIPLES', 'DEF_SOURCE_LINE']);
/** The SKIP_REGULAR_EXPRESSION gtest_discover_tests sets: ctest counts a test skipped when its output shows this. */
const GTEST_SKIP_PATTERN = '\\[  SKIPPED \\]';
const GTEST_SKIP_TEXT = '[  SKIPPED ]';

interface Registered { binary: string; cwd: string; reason?: string; skipText?: boolean }

/**
 * Whether ctest would count `name` as skipped while the XML report may not: the default skip pattern in what the
 * test printed itself (between its `[ RUN      ]` line and its result line), or anywhere on stderr, whose lines
 * cannot be told apart by test. A GTEST_SKIP result line is left out, because the XML report shows that skip.
 */
export function skipTextIn(stdout: string, stderr: string, name: string): boolean {
  if (stderr.includes(GTEST_SKIP_TEXT)) return true;
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex(l => l === `[ RUN      ] ${name}`);
  if (start < 0) return false;
  for (let i = start + 1; i < lines.length; i++) {
    // The result line ends the test. A GTEST_SKIP result is in the XML report as a skip already.
    if (new RegExp(`^\\[\\s*(?:OK|FAILED|SKIPPED)\\s*\\] ${name.replace('.', '\\.')}(?: \\(|$)`).test(lines[i])) return false;
    if (lines[i].startsWith('[ RUN      ] ')) return false;
    if (lines[i].includes(GTEST_SKIP_TEXT)) return true;
  }
  return false;
}

/**
 * Each GoogleTest name that ctest registered (gtest_discover_tests or gtest_add_tests), with its binary and
 * directory. A test whose command has arguments besides its one `--gtest_filter`, or that sets a property Orca does
 * not apply (an environment, fixtures, DISABLED, WILL_FAIL, a timeout, ...), carries a reason and is not run.
 */
function discovered(build: string, ctestJson: string): Map<string, Registered[]> {
  const out = new Map<string, Registered[]>();
  for (const test of ctestSchema.parse(JSON.parse(ctestJson)).tests) {
    const [binary, ...args] = test.command ?? [];
    const filters = args.filter(a => a.startsWith('--gtest_filter='));
    if (!binary || filters.length !== 1) continue;
    const name = filters[0].slice('--gtest_filter='.length);
    if (!/^[A-Za-z_]\w*\.[A-Za-z_]\w*$/.test(name)) continue;
    const real = existsSync(binary) ? realpathSync(binary) : binary;
    if (relative(build, real).startsWith('..')) continue;
    const dir = test.properties?.find(p => p.name === 'WORKING_DIRECTORY')?.value;
    // gtest_discover_tests adds --gtest_also_run_disabled_tests to every test; DISABLED_ tests are refused before
    // anything runs, so leaving it out changes nothing for a selected test.
    const extra = args.filter(a => a !== filters[0] && a !== '--gtest_also_run_disabled_tests');
    const skip = test.properties?.find(p => p.name === 'SKIP_REGULAR_EXPRESSION')?.value;
    const skipText = skip !== undefined;
    const otherSkip = skipText && !(Array.isArray(skip) && skip.length === 1 && skip[0] === GTEST_SKIP_PATTERN);
    const unsupported = [...(test.properties ?? []).map(p => p.name).filter(n => !SUPPORTED_PROPERTIES.has(n)),
      ...(otherSkip ? ['a SKIP_REGULAR_EXPRESSION other than gtest_discover_tests\' own'] : [])];
    const reason = extra.length ? `ctest runs ${name} with arguments Orca does not pass (${extra.join(' ')})`
      : unsupported.length ? `ctest sets ${unsupported.join(', ')} on ${name}, which Orca does not apply` : undefined;
    out.set(name, [...(out.get(name) ?? []), { binary: real, cwd: typeof dir === 'string' ? dir : build,
      ...(skipText ? { skipText } : {}), ...(reason ? { reason } : {}) }]);
  }
  return out;
}

/** A run's directory as `source:<path>`, `build:<path>` or `outside`, with no temporary or home path in it. */
function directoryOf(root: string, build: string, cwd: string): string {
  const real = existsSync(cwd) ? realpathSync(cwd) : cwd;
  const inside = (base: string) => { const rel = relative(base, real); return rel.startsWith('..') || isAbsolute(rel) ? null : rel.split(sep).join('/') || '.'; };
  const fromSource = inside(realpathSync(root));
  const fromBuild = inside(build);
  return fromBuild !== null ? `build:${fromBuild}` : fromSource !== null ? `source:${fromSource}` : 'outside';
}

/**
 * Configures and builds the project with CMake in a private build tree outside the repository, asks ctest which
 * binary holds each selected GoogleTest test, and runs those binaries directly (no shell) with an XML report.
 */
export function executeGoogleTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.some(s => s.property)) throw new Error('property receipts are not supported for tdd.framework cmake-gtest');
  const targets = targetsOf(root, selection);
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const runner = { ...cppRunnerIdentity(), node_version: process.version, framework: 'cmake-gtest' as const };
  const { cmake, ctest } = cmakeBinaries();
  const cxx = cxxCompiler();
  const source = sourceBinding(root);
  const filter = planOf(targets);
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'orca-cmake-')));
  const build = join(temp, 'build');
  const started_at = new Date().toISOString();
  const log: string[] = [];
  const step = (file: string, args: string[], cwd: string, timeout: number) => {
    const result = spawnSync(file, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, env: gtestEnv() });
    log.push(`$ ${[file, ...args].join(' ')}`, result.stdout ?? '', result.stderr ?? '');
    return result;
  };
  const configure = ['-S', realpathSync(root), '-B', build, '-DCMAKE_BUILD_TYPE=Debug', `-DCMAKE_CXX_COMPILER=${cxx}`];
  const runs: CppRun[] = [];
  let error: string | undefined;
  try {
    if (filter.length) {
      const configured = step(cmake, configure, root, 600000);
      const built = configured.status === 0 ? step(cmake, ['--build', build], root, 1800000) : configured;
      if (configured.status !== 0) error = 'cmake configure failed';
      else if (built.status !== 0) error = 'cmake build failed';
      else {
        const listed = step(ctest, ['--test-dir', build, '--show-only=json-v1'], root, 120000);
        if (listed.status !== 0) error = 'ctest could not list the tests';
        else {
          const found = discovered(build, listed.stdout);
          // One run per binary and working directory, so each test runs from the directory ctest registered for it.
          const groups = new Map<string, { binary: string; cwd: string; names: string[] }>();
          const skipChecked = new Set<string>();
          for (const name of filter) {
            const where = found.get(name) ?? [];
            if (where.length !== 1) { error = `ctest lists ${where.length} tests named ${name}; exactly one is required`; break; }
            if (where[0].reason) { error = where[0].reason; break; }
            if (where[0].skipText) skipChecked.add(name);
            const key = `${where[0].binary}\0${where[0].cwd}`;
            const entry = groups.get(key) ?? { binary: where[0].binary, cwd: where[0].cwd, names: [] };
            entry.names.push(name);
            groups.set(key, entry);
          }
          if (!error) {
            let index = 0;
            for (const [, { binary, cwd, names }] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
              const xml = join(temp, `report-${index++}.xml`);
              const result = step(binary, [`--gtest_filter=${names.join(':')}`, `--gtest_output=xml:${xml}`, '--gtest_color=no'], cwd, 600000);
              runs.push({ binary: relative(build, binary).split(sep).join('/'), directory: directoryOf(root, build, cwd), filter: names,
                exit_code: result.status, xml: existsSync(xml) ? readFileSync(xml, 'utf8') : null });
              // ctest would count such a test skipped, whatever the XML report says, so it is no evidence.
              const skipped = names.find(n => skipChecked.has(n) && skipTextIn(result.stdout ?? '', result.stderr ?? '', n));
              if (skipped && !error) error = `ctest would count ${skipped} as skipped: its output shows "${GTEST_SKIP_TEXT}"`;
            }
          }
        }
      }
    } else error = 'no TEST matched the selection; cmake was not started';
    const report = summarizeGoogleTest(root, filter, runs, error);
    const exitCode = combinedExitCode(runs.map(r => r.exit_code));
    const reasons: string[] = [];
    const evidence = cppEvidence(root, selection, report, exitCode);
    reasons.push(...evidence.reasons);
    if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(source) ||
        selection.some(s => hashBytes(readFileSync(selectedFile(root, s.test))) !== tests[s.test]) ||
        hashBytes(readFileSync(realpathSync(cmake))) !== runner.sha256) {
      reasons.push('Execution inputs changed while the runner was running');
    }
    const output = log.join('\n');
    // Build logs and test output can quote any value, so the console stays out of the saved receipt.
    return withDiagnostics({ version: 1, outcome: reasons.length === 0 ? evidence.outcome : 'inconclusive',
      source, tests, runner, selection, command: { executable: cmake, args: filter.length ? configure.map(a => a.replace(temp, '<build>')) : [],
        exit_code: exitCode, stdout: '', stderr: '' }, report, report_sha256: hashBytes(report),
      assertions: evidence.assertions, reasons, started_at, finished_at: new Date().toISOString() },
    { stdout: output.length > 64000 ? output.slice(-64000) : output, stderr: '' });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
