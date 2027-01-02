import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { hashBytes, selectedFile, sourceBinding, withDiagnostics, type ExecutionReceipt, type TestSelection } from './execution.js';

type Evidence = Pick<ExecutionReceipt, 'assertions' | 'reasons' | 'outcome'>;

export const GO_FRAMEWORK = 'go-test';

/** The go binary on PATH (or ORCA_GO, which must be absolute), resolved to its real file. */
export function goBinary(platform: NodeJS.Platform = process.platform): string {
  const given = process.env.ORCA_GO;
  if (given !== undefined && !isAbsolute(given)) throw new Error('ORCA_GO must be an absolute path');
  const name = platform === 'win32' ? 'go.exe' : 'go';
  const candidates = given ? [given] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, name));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return realpathSync(candidate);
  }
  throw new Error(`${name} not found on PATH (set ORCA_GO)`);
}

/** GOTOOLCHAIN=local keeps go.mod from switching to a toolchain other than the one bound; GOFLAGS from the host is dropped. */
const goEnv = () => ({ ...process.env, CI: 'true', GOTOOLCHAIN: 'local', GOFLAGS: '' });

/** The identity a Go receipt binds: the binary's real path and sha256, `go version` and GOROOT. */
export function goRunnerIdentity(): { entry: string; sha256: string; version: string } {
  const entry = goBinary();
  const run = (args: string[]) => execFileSync(entry, args, { encoding: 'utf8', env: goEnv(), stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return { entry, sha256: hashBytes(readFileSync(entry)), version: `${run(['version'])}\nGOROOT=${run(['env', 'GOROOT'])}` };
}

/** Strip comments and string literals, so declarations and calls are read from code only. */
function codeOnly(source: string): string {
  return source.replace(/`[^`]*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '));
}

const TEST_DECL = /^func\s+(Test[\p{L}\p{N}_]*)\s*\(\s*[\p{L}_][\p{L}\p{N}_]*\s+\*testing\.T\s*\)\s*\{/gmu;

interface Declared { body: string; checkLines: Set<number> }

/** Top-level test functions in one _test.go file: each body, and the source lines a check call spans. */
function declaredRanges(source: string): Map<string, Declared[]> {
  const code = codeOnly(source);
  const lineAt = (offset: number) => code.slice(0, offset).split('\n').length;
  const out = new Map<string, Declared[]>();
  for (const m of code.matchAll(TEST_DECL)) {
    let at = m.index! + m[0].length - 1;
    const start = at;
    let depth = 0;
    let end = -1;
    for (; at < code.length; at++) {
      if (code[at] === '{') depth++;
      else if (code[at] === '}' && --depth === 0) { end = at; break; }
    }
    if (end < 0) continue;
    const body = code.slice(start + 1, end);
    const checkLines = new Set<number>();
    for (const call of body.matchAll(new RegExp(CHECK_CALL.source, 'g'))) {
      const open = start + 1 + call.index! + call[0].length - 1;
      let close = open;
      for (let level = 0; close < end; close++) {
        if (code[close] === '(') level++;
        else if (code[close] === ')' && --level === 0) break;
      }
      for (let line = lineAt(open); line <= lineAt(close); line++) checkLines.add(line);
    }
    out.set(m[1], [...(out.get(m[1]) ?? []), { body, checkLines }]);
  }
  return out;
}

/** Per top-level test function in one _test.go file, the source lines its check calls (t.Error…, assert.…) span. */
export function checkLinesByTest(source: string): Map<string, Set<number>> {
  return new Map([...declaredRanges(source)].map(([name, all]) => [name, new Set(all.flatMap(d => [...d.checkLines]))]))
}

/** Top-level test functions declared in one _test.go file, with their bodies. */
export function declaredTests(source: string): Map<string, string[]> {
  return new Map([...declaredRanges(source)].map(([name, all]) => [name, all.map(d => d.body)]));
}

const CHECK_CALL = /\b(?:t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|assert\.\w+|require\.\w+)\s*\(/;

/** CALC-001 becomes the token CALC_001, which a Go name can carry, right after Test or after a non-alphanumeric. */
const idToken = (id: string) => new RegExp(`(?:^(?:Test)?|[^A-Za-z0-9])${id.replace(/[^\p{L}\p{N}_]/gu, '_')}(?![0-9])`, 'u');

interface Target { id: string; test: string; file: string; pkgDir: string; importPath: string; top: string; name: string; declared: Declared | null; reason?: string }

function modulePath(root: string): string {
  const mod = join(root, 'go.mod');
  if (!existsSync(mod)) throw new Error('tdd.framework go-test needs a go.mod at the project root');
  const m = /^module\s+(\S+)\s*$/m.exec(readFileSync(mod, 'utf8'));
  if (!m) throw new Error('go.mod has no module line');
  return m[1].replace(/^"|"$/g, '');
}

/** Which package and top-level test each selection names, read from the selected file before anything runs. */
function targetsOf(root: string, selection: TestSelection[]): Target[] {
  const module = modulePath(root);
  const base = realpathSync(root);
  const targets: Target[] = selection.map(selected => {
    const file = selectedFile(root, selected.test);
    const rel = relative(base, file).split('\\').join('/');
    if (!rel.endsWith('_test.go')) throw new Error(`go-test test must be a _test.go file: ${selected.test}`);
    const pkgDir = dirname(rel) === '.' ? '.' : `./${dirname(rel)}`;
    const importPath = pkgDir === '.' ? module : `${module}/${dirname(rel)}`;
    const declared = declaredRanges(readFileSync(file, 'utf8'));
    const target = { id: selected.id, test: selected.test, file: basename(rel), pkgDir, importPath };
    // go test -run cannot run one subtest alone without its siblings, and a subtest's checks cannot be told
    // apart from its siblings' in the parent body, so a subtest is not a selection this adapter can isolate.
    if (selected.assertion?.includes('/')) {
      return { ...target, top: '', name: '', declared: null,
        reason: `${selected.id}: selecting the subtest ${selected.assertion} is not supported; select its top-level test` };
    }
    const names = selected.assertion ? [selected.assertion].filter(n => declared.has(n))
      : [...declared.keys()].filter(n => idToken(selected.id).test(n));
    if (names.length !== 1 || declared.get(names[0])!.length !== 1) {
      return { ...target, top: '', name: '', declared: null,
        reason: `Expected exactly one test function in ${selected.test} for ${selected.id}; found ${names.length}` };
    }
    return { ...target, top: names[0], name: names[0], declared: declared.get(names[0])![0] };
  });
  // One -run pattern goes to every package, so a name selected in one package must not also be a test in another.
  const chosen = targets.filter(t => t.top);
  for (const pkgDir of new Set(chosen.map(t => t.pkgDir))) {
    const dir = join(root, pkgDir);
    const local = new Set(chosen.filter(t => t.pkgDir === pkgDir).map(t => t.top));
    const names = new Set(readdirSync(dir).filter(f => f.endsWith('_test.go'))
      .flatMap(f => [...declaredRanges(readFileSync(join(dir, f), 'utf8')).keys()]));
    for (const t of chosen) {
      if (t.pkgDir !== pkgDir && !local.has(t.top) && names.has(t.top) && !t.reason) {
        t.reason = `${t.id}: ${t.top} is also a test in ${pkgDir}, which would run it too; select tests that only one package declares`;
      }
    }
  }
  return targets;
}

const eventSchema = z.object({
  Time: z.string().optional(), Action: z.enum(['start', 'run', 'pause', 'cont', 'pass', 'bench', 'fail', 'output', 'skip',
    'build-output', 'build-fail']),
  Package: z.string().optional(), ImportPath: z.string().optional(), Test: z.string().optional(),
  Output: z.string().optional(), Elapsed: z.number().optional(), FailedBuild: z.string().optional(),
  // Go 1.25 labels output lines: test framing, a failed check's message and its continuation. Nothing reads the label;
  // a value Go does not document still refuses the report.
  OutputType: z.enum(['frame', 'error', 'error-continue']).optional(),
}).strict();
const MESSAGE_LIMIT = 2000;
const bounded = (text: string) => text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}… [truncated]` : text;
const reportSchema = z.object({
  run: z.string(),
  error: z.string().max(MESSAGE_LIMIT + 20).optional(),
  packages: z.record(z.string(), z.enum(['pass', 'fail', 'skip'])),
  cases: z.array(z.object({ pkg: z.string(), name: z.string(), status: z.enum(['passed', 'failed', 'skipped', 'error']),
    failures: z.array(z.string().max(MESSAGE_LIMIT + 20)) }).strict()),
}).strict();

interface GoCase { pkg: string; name: string; status: 'passed' | 'failed' | 'skipped' | 'error'; failures: string[] }

function casesOf(stdout: string): { cases: GoCase[]; packages: Map<string, string> } {
  const output = new Map<string, string[]>();
  const terminal = new Map<string, string>();
  const started = new Set<string>();
  const packages = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const event = eventSchema.parse(JSON.parse(line));
    if (!event.Package) continue;
    if (!event.Test) {
      if (event.Action === 'pass' || event.Action === 'fail' || event.Action === 'skip') packages.set(event.Package, event.Action);
      continue;
    }
    const key = `${event.Package}\0${event.Test}`;
    if (event.Action === 'run') started.add(key);
    else if (event.Action === 'output') output.set(key, [...(output.get(key) ?? []), event.Output ?? '']);
    else if (event.Action === 'pass' || event.Action === 'fail' || event.Action === 'skip') {
      if (terminal.has(key)) throw new Error(`test ${event.Test} finished twice`);
      terminal.set(key, event.Action);
    }
  }
  const cases: GoCase[] = [];
  for (const key of started) {
    const [pkg, name] = key.split('\0');
    const action = terminal.get(key);
    if (!action) throw new Error(`test ${name} started but never finished`);
    const lines = output.get(key) ?? [];
    const crashed = lines.some(l => /^panic: |\[recovered\]|^\s*panic: |test timed out after/.test(l));
    // Only where the check sits: the message after it can quote any value the test touched.
    const reported = lines.map(l => /^\s+([\w.-]+_test\.go:\d+): /.exec(l)?.[1]).filter((l): l is string => !!l);
    cases.push({ pkg, name, status: action === 'pass' ? 'passed' : action === 'skip' ? 'skipped' : crashed ? 'error' : 'failed',
      failures: action === 'fail' ? (crashed ? ['Error: panic or timeout'] : reported.map(r => bounded(`AssertionError: ${r}`))) : [] });
  }
  for (const key of terminal.keys()) if (!started.has(key)) throw new Error(`test ${key.split('\0')[1]} finished without starting`);
  return { cases, packages };
}

/**
 * The receipt keeps only what the evidence rules read: per test its package, name, status and bounded check lines,
 * and each package's result. The raw -json stream carries everything the tests printed, so it is not saved.
 */
export function summarizeGoTest(stdout: string, run: string): string {
  try {
    const { cases, packages } = casesOf(stdout);
    return JSON.stringify({ run, packages: Object.fromEntries(packages), cases });
  } catch (error) {
    return JSON.stringify({ run, error: bounded((error as Error).message), packages: {}, cases: [] });
  }
}

/** Evidence from a Go receipt's summary of go test -json events, with RED only from a reported test failure. */
export function goEvidence(root: string, selection: TestSelection[], report: string, exitCode: number | null): Evidence {
  const reasons: string[] = [];
  const assertions: ExecutionReceipt['assertions'] = [];
  const matchedKeys: string[] = [];
  let green = false;
  let red = false;
  try {
    const { run, error, cases, packages: finished } = reportSchema.parse(JSON.parse(report));
    const targets = targetsOf(root, selection);
    if (run !== runPattern(targets)) throw new Error('the report was not made for this selection');
    if (error) throw new Error(error);
    const packages = new Map(Object.entries(finished));
    for (const t of targets) {
      if (t.reason) { reasons.push(t.reason); continue; }
      if (packages.get(t.importPath) === undefined) reasons.push(`go test did not finish package ${t.importPath} (build failure or crash)`);
      const matches = cases.filter(c => c.pkg === t.importPath && c.name === t.name);
      if (matches.length !== 1) { reasons.push(`Expected exactly one executed assertion for ${t.id}; found ${matches.length}`); continue; }
      const [match] = matches;
      if (match.status === 'passed' && !CHECK_CALL.test(t.declared!.body)) {
        reasons.push(`${t.id} passed but ${t.top} calls no t.Error, t.Fatal, t.Fail or assert/require helper Orca can see`);
      }
      // t.Log prints the same file_test.go:N: prefix as t.Error, so only a line that lands on a check call
      // inside the selected function counts as an assertion failure.
      const failures = match.failures.filter(f => {
        const at = /^AssertionError: ([\w.-]+_test\.go):(\d+)$/.exec(f);
        return at !== null && at[1] === t.file && t.declared!.checkLines.has(Number(at[2]));
      });
      if (match.status === 'failed' && failures.length === 0) {
        reasons.push(`${t.id} failed without a reported check (t.Error, t.Fatal) line in ${t.top}`);
      }
      // go test reports that the function returned without a failure, not that a check ran: method-pass evidence.
      assertions.push({ id: t.id, test: t.test, name: match.name, status: match.status, failures,
        ...(match.status === 'passed' ? { evidence: 'method-pass' as const } : {}) });
      matchedKeys.push(`${t.importPath}\0${match.name}`);
    }
    if (new Set(matchedKeys).size !== matchedKeys.length) {
      reasons.push('An executed assertion was reused for multiple required IDs');
    }
    const top = (name: string) => name.split('/')[0];
    const failedTops = new Set(cases.filter(c => c.status === 'failed' || c.status === 'error').map(c => `${c.pkg}\0${top(c.name)}`));
    const selectedTops = new Set(targets.map(t => `${t.importPath}\0${t.top}`));
    const errored = cases.some(c => c.status === 'error');
    green = exitCode === 0 && failedTops.size === 0 && assertions.length === selection.length &&
      assertions.every(a => a.status === 'passed');
    const failed = assertions.filter(a => a.status === 'failed');
    red = exitCode === 1 && !errored && assertions.length === selection.length &&
      assertions.every(a => a.status === 'passed' || a.status === 'failed') && failed.length > 0 &&
      [...failedTops].every(k => selectedTops.has(k)) &&
      failed.every(a => a.failures.length > 0 && a.failures.every(f => /^AssertionError\b/.test(f)));
    if (!green && !red) reasons.push('Required assertions did not establish GREEN or assertion-failure RED');
  } catch (error) {
    reasons.push(`Missing or invalid go test report: ${(error as Error).message}`);
  }
  return { assertions, reasons, outcome: reasons.length === 0 ? green ? 'green' : red ? 'red' : 'inconclusive' : 'inconclusive' };
}

/** One anchored -run pattern for the selected top-level tests; an empty selection is never sent. */
function runPattern(targets: Target[]): string {
  const tops = [...new Set(targets.filter(t => t.top).map(t => t.top))].sort();
  return tops.length ? `^(${tops.join('|')})$` : '';
}

/** Runs the selected Go tests through `go test -json` (no shell) and builds a receipt like executeTests' Vitest path. */
export function executeGoTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.some(s => s.property)) throw new Error('property receipts are not supported for tdd.framework go-test');
  const targets = targetsOf(root, selection);
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const runner = { ...goRunnerIdentity(), node_version: process.version, framework: 'go-test' as const };
  const entry = runner.entry;
  const source = sourceBinding(root);
  const run = runPattern(targets);
  const packages = [...new Set(targets.filter(t => t.top).map(t => t.pkgDir))].sort();
  const args = ['test', '-json', '-count=1', `-run=${run}`, ...packages];
  const started_at = new Date().toISOString();
  const result = run
    ? spawnSync(entry, args, { cwd: root, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024, env: goEnv() })
    : { status: null, stdout: '', stderr: 'no test function matched the selection; go test was not started', error: undefined };
  const report = summarizeGoTest(result.stdout ?? '', run);
  const tail = (text: string) => text.length > 64000 ? text.slice(-64000) : text;
  const reasons: string[] = [];
  if (result.error) reasons.push(`Runner failed: ${result.error.message}`);
  const evidence = goEvidence(root, selection, report, result.status);
  reasons.push(...evidence.reasons);
  if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(source) ||
      selection.some(s => hashBytes(readFileSync(selectedFile(root, s.test))) !== tests[s.test]) ||
      hashBytes(readFileSync(entry)) !== runner.sha256) reasons.push('Execution inputs changed while the runner was running');
  // go test -json carries every line the tests print, so the console stays out of the saved receipt.
  return withDiagnostics({ version: 1, outcome: reasons.length === 0 ? evidence.outcome : 'inconclusive',
    source, tests, runner, selection, command: { executable: entry, args: run ? args : [], exit_code: result.status,
      stdout: '', stderr: '' }, report, report_sha256: hashBytes(report),
    assertions: evidence.assertions, reasons, started_at, finished_at: new Date().toISOString() },
  { stdout: tail(result.stdout ?? ''), stderr: tail(result.stderr ?? '') });
}
