import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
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

/** Where cargo keeps downloaded crates and git checkouts; the per-run cargo home links to these so the cache is kept. */
const realCargoHome = () => process.env.CARGO_HOME || join(homedir(), '.cargo');

/**
 * Plain, stable output: no colour, no progress bar, no backtraces that change the panic text. Every `CARGO_*`
 * variable, `RUSTFLAGS`, `RUSTDOCFLAGS` and every `RUSTC_*` variable from the environment is dropped, so none can
 * name a target runner, a linker, compiler flags, a wrapper or a target directory. With a cargo home given, cargo
 * reads its settings from there: a fresh directory with no config file. With a compiler given, cargo is made to call
 * exactly that file, with empty `RUSTC_WRAPPER` and `RUSTC_WORKSPACE_WRAPPER`.
 */
const cargoEnv = (rustc?: string, home?: string) => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:CARGO_|RUSTC_)/i.test(key) || /^(?:RUSTFLAGS|RUSTDOCFLAGS|RUSTC)$/i.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, { CI: 'true', CARGO_TERM_COLOR: 'never', CARGO_TERM_PROGRESS_WHEN: 'never', RUST_BACKTRACE: '0',
    RUST_TEST_THREADS: '1' });
  if (home) env.CARGO_HOME = home;
  else if (process.env.CARGO_HOME) env.CARGO_HOME = process.env.CARGO_HOME;
  if (rustc) Object.assign(env, { RUSTC: rustc, RUSTC_WRAPPER: '', RUSTC_WORKSPACE_WRAPPER: '' });
  return env;
};

/**
 * Cargo reads `.cargo/config.toml` (or `.cargo/config`) from the directory it starts in and every directory above
 * it, then from `CARGO_HOME`, and a config can name a target runner, a linker or compiler flags that change what
 * runs or what it prints. So cargo is started in a fresh empty directory, pointed at the project with
 * `--manifest-path`, with a fresh cargo home whose `registry` and `git` link to the real cache: no project or user
 * config is read at all. The config files that would still apply from above the fresh directory are returned, and
 * the run is refused when there are any. Test binaries still start in the package root, as cargo always does.
 */
export function cargoSandbox(): { cwd: string; home: string; config: string[]; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'orca-cargo-'));
  const cwd = join(base, 'cwd');
  const home = join(base, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  for (const name of ['registry', 'git']) {
    const real = join(realCargoHome(), name);
    try {
      mkdirSync(real, { recursive: true });
      symlinkSync(real, join(home, name), 'dir');
    } catch {
      // A cache that cannot be shared only costs a download into the fresh home.
    }
  }
  const config: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const name of ['config.toml', 'config']) {
      const file = join(dir, '.cargo', name);
      if (existsSync(file)) config.push(file);
    }
    if (dirname(dir) === dir) break;
  }
  return { cwd, home, config, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

/**
 * The real compiler of the toolchain this project uses: the `rustc` beside cargo (or on PATH) is asked for its
 * sysroot from the project root, so a rustup proxy resolves rust-toolchain.toml, and `<sysroot>/bin/rustc` is the
 * file cargo is then made to call.
 */
function rustcBinary(root: string, cargo: string): string {
  const name = process.platform === 'win32' ? 'rustc.exe' : 'rustc';
  const sibling = join(dirname(cargo), name);
  const probe = existsSync(sibling) ? sibling : 'rustc';
  const sysroot = execFileSync(probe, ['--print', 'sysroot'], { cwd: root, encoding: 'utf8', env: cargoEnv(),
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 }).trim();
  const real = join(sysroot, 'bin', name);
  if (!isAbsolute(real) || !existsSync(real)) throw new Error(`rustc not found in the toolchain sysroot ${sysroot}`);
  return realpathSync(real);
}

/**
 * The identity a Rust receipt binds: cargo's path and sha256, `cargo -vV`, and the compiler cargo is made to call:
 * its `rustc -vV`, path and sha256. Cargo itself is the toolchain's own `<sysroot>/bin/cargo` when there is one (set
 * ORCA_CARGO to choose another), so a rustup proxy does not pick a toolchain from the fresh directory cargo starts in.
 */
function rustToolchain(root: string): { entry: string; sha256: string; version: string; rustc: string } {
  const found = cargoBinary();
  const rustc = rustcBinary(root, found);
  const own = join(dirname(rustc), basename(found));
  const entry = process.env.ORCA_CARGO === undefined && existsSync(own) ? realpathSync(own) : found;
  const run = (file: string, args: string[]) => execFileSync(file, args, { cwd: root, encoding: 'utf8', env: cargoEnv(rustc),
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 }).trim();
  const version = `${run(entry, ['-vV'])}\n${run(rustc, ['-vV'])}\nrustc-binary: ${rustc} ${hashBytes(readFileSync(rustc))}`;
  return { entry, sha256: hashBytes(readFileSync(realpathSync(entry))), version, rustc };
}

export function rustRunnerIdentity(root: string): { entry: string; sha256: string; version: string } {
  const { entry, sha256, version } = rustToolchain(root);
  return { entry, sha256, version };
}

const LITERAL_OR_LINE_COMMENT = /r(#*)"[\s\S]*?"\1|b?"(?:\\.|[^"\\])*"|b?'(?:\\.|[^'\\\n])'|\/\/[^\n]*/y;

/**
 * Strip comments, string, raw string and char literals so declarations and macro calls are read from code only.
 * Rust block comments nest, so `/*` and `*\/` are counted; an unclosed one blanks the rest of the file.
 */
function codeOnly(source: string): string {
  const blank = (text: string) => text.replace(/[^\n]/g, ' ');
  let out = '';
  for (let at = 0; at < source.length;) {
    if (source.startsWith('/*', at)) {
      let depth = 0;
      let end = at;
      while (end < source.length) {
        if (source.startsWith('/*', end)) { depth++; end += 2; }
        else if (source.startsWith('*/', end)) { end += 2; if (--depth === 0) break; }
        else end++;
      }
      out += blank(source.slice(at, end));
      at = end;
      continue;
    }
    LITERAL_OR_LINE_COMMENT.lastIndex = at;
    const literal = LITERAL_OR_LINE_COMMENT.exec(source);
    if (literal) {
      out += blank(literal[0]);
      at += literal[0].length;
      continue;
    }
    out += source[at++];
  }
  return out;
}

const TEST_DECL = /((?:#\[[^\]]*\]\s*)*)#\[test\]\s*((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?fn\s+([A-Za-z_]\w*)\s*\(\s*\)\s*(->[^{]*)?\{/g;
const MOD_DECL = /(?:^|[^\w])mod\s+([A-Za-z_]\w*)\s*\{/g;

/** A test's body, its attributes on either side of `#[test]`, and the 1-based lines its assert macro calls span. */
interface Declared { body: string; attrs: string; returns: boolean; checkLines: number[] }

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
    const path = [...mods.filter(mod => mod.open < m.index! && m.index! < mod.close).sort((a, b) => a.open - b.open).map(mod => mod.name), m[3]].join('::');
    out.set(path, [...(out.get(path) ?? []), { body: code.slice(open + 1, close), attrs: `${m[1]}${m[2]}`, returns: Boolean(m[4]),
      checkLines: assertLines(code, open + 1, close) }]);
  }
  return out;
}

const ASSERT_NAMES = '(?:assert|assert_eq|assert_ne|debug_assert|debug_assert_eq|debug_assert_ne)';
const ASSERT_CALL = new RegExp(`(?:^|[^\\w])${ASSERT_NAMES}!\\s*[([{]`);
const ASSERT_CALLS = new RegExp(`(?<![\\w])${ASSERT_NAMES}!\\s*([([{])`, 'g');
const PAIR: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** The lines spanned by each assert macro call between `from` and `to`, from the macro's name to its closing delimiter. */
function assertLines(code: string, from: number, to: number): number[] {
  const lines = new Set<number>();
  const lineAt = (at: number) => code.slice(0, at).split('\n').length;
  ASSERT_CALLS.lastIndex = from;
  for (let m = ASSERT_CALLS.exec(code); m && m.index < to; m = ASSERT_CALLS.exec(code)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let end = -1;
    for (let at = open; at < to; at++) {
      if (code[at] === m[1]) depth++;
      else if (code[at] === PAIR[m[1]] && --depth === 0) { end = at; break; }
    }
    if (end < 0) continue;
    for (let line = lineAt(m.index); line <= lineAt(end); line++) lines.add(line);
  }
  return [...lines].sort((a, b) => a - b);
}
/** The panic texts of the standard assert macros; anything else (unwrap, panic!, a custom assert! message) is not one. */
const ASSERT_PANIC = /^(?:assertion failed: |assertion `left (?:==|!=) right` failed)/;

/** CALC-001 becomes the token calc_001, compared without case, after the start or a non-alphanumeric. */
const idToken = (id: string) => new RegExp(`(?:^|[^A-Za-z0-9])${id.replace(/[^A-Za-z0-9_]/g, '_')}(?![0-9])`, 'i');

interface Target { id: string; test: string; rel: string; target: string; name: string; declared: Declared | null; reason?: string }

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
    const target = { id: selected.id, test: selected.test, rel, target: m[1] };
    if (names.length !== 1 || declared.get(names[0])!.length !== 1) {
      return { ...target, name: '', declared: null,
        reason: `Expected exactly one #[test] function in ${selected.test} for ${selected.id}; found ${names.length}` };
    }
    return { ...target, name: names[0], declared: declared.get(names[0])![0] };
  });
}

const MESSAGE_LIMIT = 2000;
/** The most output one cargo run may produce before it is stopped and reported inconclusive. */
const OUTPUT_LIMIT = 16 * 1024 * 1024;
const bounded = (text: string) => text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}… [truncated]` : text;

interface RustCase { target: string; name: string; status: 'passed' | 'failed' | 'ignored' | 'error'; failures: string[] }
interface TargetResult { passed: number; failed: number; ignored: number }

/**
 * Reads the libtest stdout of one `cargo test --test <target>` run. Cargo's own progress lines go to stderr, so
 * every libtest block here belongs to that target, and a second block means something else ran.
 */
function casesOf(output: string, target: string): { cases: RustCase[]; result: TargetResult | null } {
  const cases: RustCase[] = [];
  let result: TargetResult | null = null;
  const panics = new Map<string, { at: string; message: string }>();
  // libtest prints each failed test's captured output under `---- name stdout ----`; a test that returns Err
  // has `Error: …` there, from std's Termination report, and no panic of its own.
  const returnedErr = new Set<string>();
  let section: string | null = null;
  const sections = new Set<string>();
  let inBlock = false;
  let blocks = 0;
  const lines = output.split('\n');
  let done = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (/^running \d+ tests?$/.test(line)) {
      if (++blocks > 1) throw new Error(`cargo ran more than one test binary for target ${target}`);
      inBlock = true;
      continue;
    }
    // libtest ends its block with the summary line; what follows it can only be printed by test code.
    if (done) {
      if (line.trim() !== '') throw new Error(`output after libtest's summary for target ${target}`);
      continue;
    }
    if (!inBlock) continue;
    const status = /^test (\S+) \.\.\. (ok|FAILED|ignored(?:, .*)?)$/.exec(line);
    if (status) {
      if (cases.some(c => c.name === status[1])) throw new Error(`test ${status[1]} reported twice`);
      cases.push({ target, name: status[1], status: status[2] === 'ok' ? 'passed' : status[2] === 'FAILED' ? 'failed' : 'ignored', failures: [] });
      continue;
    }
    // Each failed test's output is printed once, after every status line. A header that names a test that did not
    // fail, or one already printed, comes from test code, which could use it to move std's Err report elsewhere.
    const header = /^---- (\S+) stdout ----$/.exec(line);
    if (header) {
      if (!cases.some(c => c.name === header[1] && c.status === 'failed') || sections.has(header[1])) {
        throw new Error(`libtest's output section for ${header[1]} is not the one it prints for a failed test`);
      }
      sections.add(header[1]);
      section = header[1];
      continue;
    }
    if (section !== null && line.startsWith('Error: ')) returnedErr.add(section);
    const panic = /^thread '([^']+)'(?: \(\d+\))? panicked at (\S+):$/.exec(line);
    if (panic) {
      if (section !== null && panic[1] !== section) throw new Error(`a panic of ${panic[1]} is printed in the output of ${section}`);
      if (panics.has(panic[1])) throw new Error(`test ${panic[1]} panicked twice`);
      panics.set(panic[1], { at: panic[2].split('\\').join('/'), message: (lines[i + 1] ?? '').trimEnd() });
      continue;
    }
    const totals = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; \d+ filtered out/.exec(line);
    if (totals) {
      result = { passed: Number(totals[2]), failed: Number(totals[3]), ignored: Number(totals[4]) };
      inBlock = false;
      done = true;
    }
  }
  for (const c of cases) {
    if (c.status !== 'failed') continue;
    const panic = panics.get(c.name);
    // A failure without a standard assert panic (unwrap, panic!, a Result error) is not an assertion failure.
    // Only the macro's own words: a custom message or the asserted expression can quote any value the test touched.
    const macro = panic ? ASSERT_PANIC.exec(panic.message) : null;
    // A test that returned Err did not fail at an assert, whatever its output prints that looks like one.
    if (panic && macro && !returnedErr.has(c.name)) c.failures = [bounded(`AssertionError: ${panic.at}: ${macro[0].replace(/: $/, '')}`)];
    else c.status = 'error';
  }
  return { cases, result };
}

const reportSchema = z.object({
  targets: z.array(z.string()), filter: z.array(z.string()),
  runs: z.array(z.object({ target: z.string(), args: z.array(z.string()), exit_code: z.number().int().nullable() }).strict()),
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

/** One `cargo test --test <target>` run, with its stdout, or the reason it has none (overflow, timeout, spawn error). */
export interface CargoRun { target: string; args: string[]; exit_code: number | null; stdout: string | null; error?: string }

/** The arguments of the one cargo run for a target and its exact test paths, in the project at `manifest`. */
export function cargoArgs(target: string, names: string[], manifest: string): string[] {
  return ['test', '--locked', '--manifest-path', manifest, '--no-fail-fast', '--test', target, '--', '--exact', ...names,
    '--test-threads=1', '--format', 'pretty', '--color', 'never'];
}

/** 0 when every run passed, the first code that is neither 0 nor 101 when there is one, else 101 (a test failed). */
export function combinedExitCode(codes: (number | null)[]): number | null {
  if (codes.length === 0) return null;
  const other = codes.find(c => c !== 0 && c !== 101);
  if (other !== undefined) return other;
  return codes.includes(101) ? 101 : 0;
}

/**
 * The receipt keeps only what the evidence rules read: each run's target, arguments and exit code; per test its
 * binary, path, status and a bounded panic line; and each binary's totals. Captured test output is not saved.
 */
export function summarizeCargoTest(runs: CargoRun[], filter: string[]): string {
  const targets = runs.map(r => r.target);
  const saved = runs.map(({ target, args, exit_code }) => ({ target, args, exit_code }));
  try {
    const cases: RustCase[] = [];
    const results: Record<string, TargetResult> = {};
    for (const run of runs) {
      if (run.error !== undefined || run.stdout === null) throw new Error(`cargo test for target ${run.target}: ${run.error ?? 'no output'}`);
      const one = casesOf(run.stdout, run.target);
      cases.push(...one.cases);
      if (one.result) results[run.target] = one.result;
    }
    return JSON.stringify({ targets, filter, runs: saved, results, cases });
  } catch (error) {
    return JSON.stringify({ targets, filter, runs: saved, error: bounded((error as Error).message), results: {}, cases: [] });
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
    const byTarget = (name: string) => targets.filter(t => !t.reason && t.target === name).map(t => t.name);
    // The manifest path is where the project was when it ran; it must name a Cargo.toml by an absolute path.
    const manifest = (args: string[]) => (args[2] === '--manifest-path' && isAbsolute(args[3] ?? '') &&
      basename(args[3]) === 'Cargo.toml' ? args[3] : '');
    if (JSON.stringify(data.runs.map(r => [r.target, r.args])) !== JSON.stringify(expected.targets.map((name, at) =>
        [name, cargoArgs(name, [...new Set(byTarget(name))].sort(), manifest(data.runs[at]?.args ?? []))]))) {
      throw new Error('the cargo runs do not match this selection');
    }
    if (combinedExitCode(data.runs.map(r => r.exit_code)) !== exitCode) throw new Error('the exit code does not match the runs');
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
      // RED counts only when the assert panic was raised on a line of an assert macro call in this test's own body.
      for (const failure of match.failures) {
        const at = /^AssertionError: (.+):(\d+):\d+: /.exec(failure);
        if (!at || at[1] !== t.rel || !t.declared!.checkLines.includes(Number(at[2]))) {
          reasons.push(`${t.id}: the assert panic is not on an assert macro line of ${t.name} in ${t.test}`);
        }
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

/**
 * What `cargo metadata` says about the project, checked before any test runs: one package, which is the whole
 * workspace and lives at the root, and for each selected binary a test target of that name built from
 * `tests/<name>.rs` itself. Without this a virtual workspace could run another member's test, or a `[[test]]` entry
 * could build the selected binary from some other file.
 */
export function checkCargoMetadata(metadata: string, root: string, targets: string[]): void {
  const data = JSON.parse(metadata) as { packages?: { manifest_path?: string; targets?: { name?: string; kind?: string[];
    src_path?: string }[] }[]; workspace_members?: unknown[]; workspace_root?: string };
  const real = (path: string | undefined) => { try { return path ? realpathSync(path) : ''; } catch { return ''; } };
  const packages = data.packages ?? [];
  if (packages.length !== 1 || (data.workspace_members ?? []).length !== 1 || real(data.workspace_root) !== real(root) ||
      real(packages[0].manifest_path) !== real(join(root, 'Cargo.toml'))) {
    throw new Error('tdd.framework cargo-test needs a single package at the project root, not a workspace');
  }
  for (const name of targets) {
    const found = (packages[0].targets ?? []).filter(t => t.name === name && (t.kind ?? []).includes('test'));
    if (found.length !== 1 || real(found[0].src_path) !== real(join(root, 'tests', `${name}.rs`))) {
      throw new Error(`cargo-test target ${name} is not built from tests/${name}.rs (a [[test]] entry in Cargo.toml changes it)`);
    }
  }
}

/** Runs the selected integration tests through `cargo test --locked` (no shell) and builds a receipt like the others. */
export function executeCargoTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.some(s => s.property)) throw new Error('property receipts are not supported for tdd.framework cargo-test');
  const targets = targetsOf(root, selection);
  if (!existsSync(join(root, 'Cargo.lock'))) throw new Error('tdd.framework cargo-test needs a committed Cargo.lock (cargo runs with --locked)');
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const { rustc, ...identity } = rustToolchain(root);
  const runner = { ...identity, node_version: process.version, framework: 'cargo-test' as const };
  const entry = runner.entry;
  const source = sourceBinding(root);
  const { targets: binaries, filter } = plan(targets);
  const byTarget = (name: string) => [...new Set(targets.filter(t => !t.reason && t.target === name).map(t => t.name))].sort();
  const manifest = join(realpathSync(root), 'Cargo.toml');
  const sandbox = cargoSandbox();
  const runs: CargoRun[] = [];
  let log = '';
  const started_at = new Date().toISOString();
  try {
    if (sandbox.config.length) {
      throw new Error(`tdd.framework cargo-test cannot start cargo clear of these config files: ${sandbox.config.join(', ')}`);
    }
    const env = cargoEnv(rustc, sandbox.home);
    checkCargoMetadata(execFileSync(entry, ['metadata', '--format-version', '1', '--no-deps', '--locked', '--manifest-path', manifest],
      { cwd: sandbox.cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000, maxBuffer: OUTPUT_LIMIT }),
    root, binaries);
    // One cargo run per test binary, each with its output bounded while it is read, so a test that prints without
    // end cannot exhaust memory; a run that passes the bound is reported inconclusive and is not parsed.
    for (const name of filter.length ? binaries : []) {
      const args = cargoArgs(name, byTarget(name), manifest);
      const result = spawnSync(entry, args, { cwd: sandbox.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 900000,
        maxBuffer: OUTPUT_LIMIT, env });
      const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
      const error = code === 'ENOBUFS' ? `its output passed the ${OUTPUT_LIMIT / 1024 / 1024} MB limit`
        : code === 'ETIMEDOUT' ? 'it ran past the time limit' : result.error?.message;
      runs.push({ target: name, args, exit_code: error ? null : result.status, stdout: error ? null : result.stdout, ...(error ? { error } : {}) });
      log += `${result.stderr ?? ''}${result.stdout ?? ''}`;
    }
  } finally {
    sandbox.cleanup();
  }
  const report = filter.length ? summarizeCargoTest(runs, filter)
    : JSON.stringify({ targets: [], filter: [], runs: [], results: {}, cases: [] });
  const status = combinedExitCode(runs.map(r => r.exit_code));
  const reasons: string[] = [];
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
    source, tests, runner, selection, command: { executable: entry,
      args: runs.length === 1 ? runs[0].args : runs.length ? ['test', '--locked', '--manifest-path', manifest, '--no-fail-fast'] : [],
      exit_code: status,
      stdout: '', stderr: '' }, report, report_sha256: hashBytes(report),
    assertions: evidence.assertions, reasons, started_at, finished_at: new Date().toISOString() },
  { stdout: tail(log), stderr: '' });
}
