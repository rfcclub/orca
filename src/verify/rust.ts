import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { hashBytes, selectedFile, sourceBinding, withDiagnostics, type ExecutionReceipt, type TestSelection } from './execution.js';

type Evidence = Pick<ExecutionReceipt, 'assertions' | 'reasons' | 'outcome'>;

export const RUST_FRAMEWORK = 'cargo-test';

/** The cargo binary on PATH (or ORCA_CARGO, which must be absolute), resolved to its real file. */
export function cargoBinary(platform: NodeJS.Platform = process.platform): string {
  const given = process.env.ORCA_CARGO;
  if (given !== undefined && !isAbsolute(given)) throw new Error('ORCA_CARGO must be an absolute path');
  const name = platform === 'win32' ? 'cargo.exe' : 'cargo';
  const candidates = given ? [given] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, name));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`${name} not found on PATH (set ORCA_CARGO)`);
}

/** Plain, stable output: no colour, no progress bar, no backtraces that change the panic text. */
const cargoEnv = () => ({ ...process.env, CI: 'true', CARGO_TERM_COLOR: 'never', CARGO_TERM_PROGRESS_WHEN: 'never',
  RUST_BACKTRACE: '0', RUST_TEST_THREADS: '1' });

/**
 * The identity a Rust receipt binds: the launcher's path and sha256 plus `cargo -vV` and `rustc -vV`, both asked
 * from the project root. Under rustup the launcher is a proxy, and the toolchain it picks for this project
 * (rust-toolchain.toml included) shows in those two version texts, not in the launcher's bytes.
 */
export function rustRunnerIdentity(root: string): { entry: string; sha256: string; version: string } {
  const entry = cargoBinary();
  const run = (args: string[]) => execFileSync(entry, args, { cwd: root, encoding: 'utf8', env: cargoEnv(),
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 }).trim();
  const sibling = join(dirname(entry), process.platform === 'win32' ? 'rustc.exe' : 'rustc');
  const rustc = execFileSync(existsSync(sibling) ? sibling : 'rustc', ['-vV'], { cwd: root, encoding: 'utf8', env: cargoEnv(),
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 }).trim();
  const version = `${run(['-vV'])}\n${rustc}`;
  return { entry, sha256: hashBytes(readFileSync(realpathSync(entry))), version };
}

/** Strip comments, string, raw string and char literals so declarations and macro calls are read from code only. */
function codeOnly(source: string): string {
  return source.replace(/r(#*)"[\s\S]*?"\1|b?"(?:\\.|[^"\\])*"|b?'(?:\\.|[^'\\\n])'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    m => m.replace(/[^\n]/g, ' '));
}

const TEST_DECL = /#\[test\]\s*((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?fn\s+([A-Za-z_]\w*)\s*\(\s*\)\s*(->[^{]*)?\{/g;
const MOD_DECL = /(?:^|[^\w])mod\s+([A-Za-z_]\w*)\s*\{/g;

interface Declared { body: string; attrs: string; returns: boolean }

function closing(code: string, open: number): number {
  let depth = 0;
  for (let at = open; at < code.length; at++) {
    if (code[at] === '{') depth++;
    else if (code[at] === '}' && --depth === 0) return at;
  }
  return -1;
}

/** `#[test]` functions in one integration-test file, keyed by their path inside the test binary (`inner::deep`). */
export function declaredTests(source: string): Map<string, Declared[]> {
  const code = codeOnly(source);
  const mods: { name: string; open: number; close: number }[] = [];
  for (const m of code.matchAll(MOD_DECL)) {
    const open = m.index! + m[0].length - 1;
    mods.push({ name: m[1], open, close: closing(code, open) });
  }
  const out = new Map<string, Declared[]>();
  for (const m of code.matchAll(TEST_DECL)) {
    const open = m.index! + m[0].length - 1;
    const close = closing(code, open);
    if (close < 0) continue;
    const path = [...mods.filter(mod => mod.open < m.index! && m.index! < mod.close).sort((a, b) => a.open - b.open).map(mod => mod.name), m[2]].join('::');
    out.set(path, [...(out.get(path) ?? []), { body: code.slice(open + 1, close), attrs: m[1], returns: Boolean(m[3]) }]);
  }
  return out;
}

const ASSERT_CALL = /(?:^|[^\w])(?:assert|assert_eq|assert_ne|debug_assert|debug_assert_eq|debug_assert_ne)!\s*[([{]/;
/** The panic texts of the standard assert macros; anything else (unwrap, panic!, a custom assert! message) is not one. */
const ASSERT_PANIC = /^(?:assertion failed: |assertion `left (?:==|!=) right` failed)/;

/** CALC-001 becomes the token calc_001, compared without case, after the start or a non-alphanumeric. */
const idToken = (id: string) => new RegExp(`(?:^|[^A-Za-z0-9])${id.replace(/[^A-Za-z0-9_]/g, '_')}(?![0-9])`, 'i');

interface Target { id: string; test: string; target: string; name: string; declared: Declared | null; reason?: string }

/** Which integration-test binary and test path each selection names, read from the selected file before anything runs. */
function targetsOf(root: string, selection: TestSelection[]): Target[] {
  if (!existsSync(join(root, 'Cargo.toml'))) throw new Error('tdd.framework cargo-test needs a Cargo.toml at the project root');
  const base = realpathSync(root);
  return selection.map(selected => {
    const file = selectedFile(root, selected.test);
    const rel = relative(base, file).split('\\').join('/');
    const m = /^tests\/([A-Za-z_][\w-]*)\.rs$/.exec(rel);
    if (!m) throw new Error(`cargo-test test must be an integration test file directly under tests/: ${selected.test}`);
    const declared = declaredTests(readFileSync(file, 'utf8'));
    const names = selected.assertion ? [selected.assertion].filter(n => declared.has(n))
      : [...declared.keys()].filter(n => idToken(selected.id).test(n));
    const target = { id: selected.id, test: selected.test, target: m[1] };
    if (names.length !== 1 || declared.get(names[0])!.length !== 1) {
      return { ...target, name: '', declared: null,
        reason: `Expected exactly one #[test] function in ${selected.test} for ${selected.id}; found ${names.length}` };
    }
    return { ...target, name: names[0], declared: declared.get(names[0])![0] };
  });
}

const MESSAGE_LIMIT = 2000;
const bounded = (text: string) => text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}… [truncated]` : text;

interface RustCase { target: string; name: string; status: 'passed' | 'failed' | 'ignored' | 'error'; failures: string[] }
interface TargetResult { passed: number; failed: number; ignored: number }

/**
 * Reads one interleaved cargo stream: cargo's `Running tests/x.rs (...)` line on stderr comes before the test
 * binary starts, and both write to the same file, so each libtest block belongs to the target named above it.
 */
function casesOf(output: string): { cases: RustCase[]; targets: Record<string, TargetResult> } {
  const cases: RustCase[] = [];
  const targets: Record<string, TargetResult> = {};
  const panics = new Map<string, { at: string; message: string }>();
  let current: string | null = null;
  let inBlock = false;
  const lines = output.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    const running = /^\s+Running (\S+) \(/.exec(line);
    if (running) {
      const m = /^tests[\\/]([A-Za-z_][\w-]*)\.rs$/.exec(running[1]);
      if (!m) throw new Error(`cargo ran an unexpected test target ${running[1]}`);
      if (targets[m[1]]) throw new Error(`cargo ran test target ${m[1]} twice`);
      current = m[1];
      inBlock = false;
      continue;
    }
    if (/^running \d+ tests?$/.test(line)) {
      if (!current) throw new Error('libtest output came before any test target');
      inBlock = true;
      continue;
    }
    if (!inBlock || !current) continue;
    const status = /^test (\S+) \.\.\. (ok|FAILED|ignored(?:, .*)?)$/.exec(line);
    if (status) {
      if (cases.some(c => c.target === current && c.name === status[1])) throw new Error(`test ${status[1]} reported twice`);
      cases.push({ target: current, name: status[1], status: status[2] === 'ok' ? 'passed' : status[2] === 'FAILED' ? 'failed' : 'ignored', failures: [] });
      continue;
    }
    const panic = /^thread '([^']+)'(?: \(\d+\))? panicked at (\S+):$/.exec(line);
    if (panic) {
      if (panics.has(`${current}\0${panic[1]}`)) throw new Error(`test ${panic[1]} panicked twice`);
      panics.set(`${current}\0${panic[1]}`, { at: panic[2], message: (lines[i + 1] ?? '').trimEnd() });
      continue;
    }
    const result = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; \d+ filtered out/.exec(line);
    if (result) {
      targets[current] = { passed: Number(result[2]), failed: Number(result[3]), ignored: Number(result[4]) };
      inBlock = false;
    }
  }
  for (const c of cases) {
    if (c.status !== 'failed') continue;
    const panic = panics.get(`${c.target}\0${c.name}`);
    // A failure without a standard assert panic (unwrap, panic!, a Result error) is not an assertion failure.
    // Only the macro's own words: a custom message or the asserted expression can quote any value the test touched.
    const macro = panic ? ASSERT_PANIC.exec(panic.message) : null;
    if (panic && macro) c.failures = [bounded(`AssertionError: ${panic.at}: ${macro[0].replace(/: $/, '')}`)];
    else c.status = 'error';
  }
  return { cases, targets };
}

const reportSchema = z.object({
  targets: z.array(z.string()), filter: z.array(z.string()),
  error: z.string().max(MESSAGE_LIMIT + 20).optional(),
  results: z.record(z.string(), z.object({ passed: z.number().int(), failed: z.number().int(), ignored: z.number().int() }).strict()),
  cases: z.array(z.object({ target: z.string(), name: z.string(), status: z.enum(['passed', 'failed', 'ignored', 'error']),
    failures: z.array(z.string().max(MESSAGE_LIMIT + 40)) }).strict()),
}).strict();

/** The selected binaries and exact test paths, sorted; a report must have been made for exactly these. */
function plan(targets: Target[]): { targets: string[]; filter: string[] } {
  const ok = targets.filter(t => !t.reason);
  return { targets: [...new Set(ok.map(t => t.target))].sort(), filter: [...new Set(ok.map(t => t.name))].sort() };
}

/**
 * The receipt keeps only what the evidence rules read: per test its binary, path, status and a bounded panic
 * line, and each binary's totals. Captured test output is not saved.
 */
export function summarizeCargoTest(output: string, targets: string[], filter: string[]): string {
  try {
    const { cases, targets: results } = casesOf(output);
    return JSON.stringify({ targets, filter, results, cases });
  } catch (error) {
    return JSON.stringify({ targets, filter, error: bounded((error as Error).message), results: {}, cases: [] });
  }
}

/** Evidence from a Rust receipt's summary, with RED only from a standard assert macro's panic. */
export function rustEvidence(root: string, selection: TestSelection[], report: string, exitCode: number | null): Evidence {
  const reasons: string[] = [];
  const assertions: ExecutionReceipt['assertions'] = [];
  let green = false;
  let red = false;
  try {
    const data = reportSchema.parse(JSON.parse(report));
    const targets = targetsOf(root, selection);
    const expected = plan(targets);
    if (JSON.stringify([data.targets, data.filter]) !== JSON.stringify([expected.targets, expected.filter])) {
      throw new Error('the report was not made for this selection');
    }
    if (data.error) throw new Error(data.error);
    for (const name of data.targets) {
      const result = data.results[name];
      const mine = data.cases.filter(c => c.target === name);
      if (!result) { reasons.push(`cargo did not finish test target ${name} (compile failure or crash)`); continue; }
      if (result.passed !== mine.filter(c => c.status === 'passed').length ||
          result.failed !== mine.filter(c => c.status === 'failed' || c.status === 'error').length ||
          result.ignored !== mine.filter(c => c.status === 'ignored').length) reasons.push(`test target ${name} totals are inconsistent`);
    }
    if (Object.keys(data.results).some(name => !data.targets.includes(name))) reasons.push('cargo ran a test target that was not selected');
    const keys: string[] = [];
    for (const t of targets) {
      if (t.reason) { reasons.push(t.reason); continue; }
      if (/should_panic/.test(t.declared!.attrs)) reasons.push(`${t.id}: #[should_panic] tests are not supported`);
      const matches = data.cases.filter(c => c.target === t.target && c.name === t.name);
      if (matches.length !== 1) { reasons.push(`Expected exactly one executed assertion for ${t.id}; found ${matches.length}`); continue; }
      const [match] = matches;
      if (match.status === 'passed' && !ASSERT_CALL.test(t.declared!.body)) {
        reasons.push(`${t.id} passed but ${t.name} calls no assert!, assert_eq! or assert_ne! macro Orca can see`);
      }
      // libtest reports that the function returned without a panic, not that an assertion ran: method-pass evidence.
      assertions.push({ id: t.id, test: t.test, name: match.name, status: match.status, failures: match.failures,
        ...(match.status === 'passed' ? { evidence: 'method-pass' as const } : {}) });
      keys.push(`${t.target}\0${match.name}`);
    }
    if (new Set(keys).size !== keys.length) reasons.push('An executed assertion was reused for multiple required IDs');
    const failing = data.cases.filter(c => c.status === 'failed' || c.status === 'error');
    green = exitCode === 0 && failing.length === 0 && assertions.length === selection.length && assertions.every(a => a.status === 'passed');
    const failed = assertions.filter(a => a.status === 'failed');
    red = exitCode === 101 && assertions.length === selection.length && failed.length > 0 &&
      assertions.every(a => a.status === 'passed' || a.status === 'failed') &&
      failing.every(c => c.status === 'failed' && keys.includes(`${c.target}\0${c.name}`)) &&
      failed.every(a => a.failures.length > 0 && a.failures.every(f => /^AssertionError\b/.test(f)));
    if (!green && !red) reasons.push('Required assertions did not establish GREEN or assertion-failure RED');
  } catch (error) {
    reasons.push(`Missing or invalid cargo test report: ${(error as Error).message}`);
  }
  return { assertions, reasons, outcome: reasons.length === 0 ? green ? 'green' : red ? 'red' : 'inconclusive' : 'inconclusive' };
}

/** Runs the selected integration tests through `cargo test --locked` (no shell) and builds a receipt like the others. */
export function executeCargoTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.some(s => s.property)) throw new Error('property receipts are not supported for tdd.framework cargo-test');
  const targets = targetsOf(root, selection);
  if (!existsSync(join(root, 'Cargo.lock'))) throw new Error('tdd.framework cargo-test needs a committed Cargo.lock (cargo runs with --locked)');
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const runner = { ...rustRunnerIdentity(root), node_version: process.version, framework: 'cargo-test' as const };
  const entry = runner.entry;
  const source = sourceBinding(root);
  const { targets: binaries, filter } = plan(targets);
  const args = ['test', '--locked', '--no-fail-fast', ...binaries.flatMap(t => ['--test', t]), '--',
    '--exact', ...filter, '--test-threads=1', '--format', 'pretty', '--color', 'never'];
  const started_at = new Date().toISOString();
  const temp = mkdtempSync(join(tmpdir(), 'orca-cargo-'));
  const file = join(temp, 'output.txt');
  try {
    let status: number | null = null;
    let failure: string | undefined;
    if (filter.length) {
      const fd = openSync(file, 'w');
      try {
        const result = spawnSync(entry, args, { cwd: root, stdio: ['ignore', fd, fd], timeout: 900000, env: cargoEnv() });
        status = result.status;
        failure = result.error?.message;
      } finally { closeSync(fd); }
    }
    const output = filter.length ? readFileSync(file, 'utf8') : 'no test function matched the selection; cargo test was not started';
    const report = summarizeCargoTest(output, binaries, filter);
    const reasons: string[] = [];
    if (failure) reasons.push(`Runner failed: ${failure}`);
    const evidence = rustEvidence(root, selection, report, status);
    reasons.push(...evidence.reasons);
    if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(source) ||
        selection.some(s => hashBytes(readFileSync(selectedFile(root, s.test))) !== tests[s.test]) ||
        hashBytes(readFileSync(realpathSync(entry))) !== runner.sha256) {
      reasons.push('Execution inputs changed while the runner was running (is target/ ignored by git?)');
    }
    const tail = (text: string) => text.length > 64000 ? text.slice(-64000) : text;
    // cargo's output carries panic messages and captured test output, so it stays out of the saved receipt.
    return withDiagnostics({ version: 1, outcome: reasons.length === 0 ? evidence.outcome : 'inconclusive',
      source, tests, runner, selection, command: { executable: entry, args: filter.length ? args : [], exit_code: status,
        stdout: '', stderr: '' }, report, report_sha256: hashBytes(report),
      assertions: evidence.assertions, reasons, started_at, finished_at: new Date().toISOString() },
    { stdout: tail(output), stderr: '' });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

