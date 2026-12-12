import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { propertyEvidence, type PropertyContract } from '../property/evidence.js';
import { bunEvidence, executeBunTests } from './bun.js';
import { executePythonTests, pythonEvidence } from './python.js';
import { executeMavenTests, mavenEvidence, MAVEN_FRAMEWORK } from './maven.js';
import { executeGoTests, goEvidence, GO_FRAMEWORK } from './golang.js';
import { executeCargoTests, rustEvidence, RUST_FRAMEWORK } from './rust.js';
import { cppEvidence, CPP_FRAMEWORK, executeGoogleTests } from './cpp.js';
import { dotnetEvidence, DOTNET_FRAMEWORK, executeDotnetTests } from './dotnet.js';
import { executeGodotTests, godotEvidence, GODOT_FRAMEWORK } from './godot.js';
import { LEGACY_WORKSPACE_DIR } from '../legacy.js';

export interface TestSelection { id: string; test: string; assertion?: string; property?: PropertyContract }
export interface SourceBinding { head: string; diff_sha256: string; tree_sha256: string }
export interface ExecutionReceipt {
  version: 1;
  outcome: 'green' | 'red' | 'inconclusive';
  source: SourceBinding;
  tests: Record<string, string>;
  runner: { entry: string; sha256: string; version: string; node_version: string; framework?: 'bun' | 'python-unittest' | 'junit-maven' | 'go-test' | 'cargo-test' | 'dotnet-test' | 'cmake-gtest' | 'godot-gut' };
  selection: TestSelection[];
  command: { executable: string; args: string[]; exit_code: number | null; stdout: string; stderr: string };
  report: string;
  report_sha256: string;
  property_report?: string;
  property_report_sha256?: string;
  property_invocation?: string;
  /** evidence 'method-pass': the runner saw the test method pass but cannot see whether an assertion ran in it. */
  assertions: { id: string; test: string; name: string; status: string; failures: string[]; evidence?: 'method-pass' }[];
  reasons: string[];
  started_at: string;
  finished_at: string;
  /**
   * Console output kept for this process only: it is not enumerable, so JSON.stringify leaves it out of every
   * saved receipt. Runners that set it save empty command stdout and stderr.
   */
  diagnostics?: { stdout: string; stderr: string };
}

/** Attach console output that callers can print but no saved receipt carries. */
export function withDiagnostics<T extends ExecutionReceipt>(receipt: T, diagnostics: { stdout: string; stderr: string }): T {
  Object.defineProperty(receipt, 'diagnostics', { value: diagnostics, enumerable: false, configurable: true, writable: true });
  return receipt;
}

export const hashBytes = (bytes: string | Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');

const excluded = ['node_modules', 'dist', 'graphify-out', 'openspec', 'orca', 'loomkit', '.git'];

/** Workflow metadata is bound by its contract separately, never treated as code. */
export function sourceBinding(root: string): SourceBinding {
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const head = git(['rev-parse', 'HEAD']).trim();
  const diff = git(['diff', '--binary', 'HEAD', '--', '.', ...excluded.map(p => `:!${p}`)]);
  const paths = [...new Set(git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean))]
    .filter(p => !excluded.includes(p.split('/')[0])).sort();
  const files = paths.map(path => {
    const file = resolve(root, path);
    return [path, existsSync(file) && statSync(file).isFile()
      ? `${statSync(file).mode}:${hashBytes(readFileSync(file))}` : 'absent'];
  });
  return { head, diff_sha256: hashBytes(diff), tree_sha256: hashBytes(JSON.stringify(files)) };
}

export function selectedFile(root: string, path: string): string {
  if (isAbsolute(path)) throw new Error(`Test path must be relative: ${path}`);
  const base = realpathSync(root);
  const file = realpathSync(resolve(base, path));
  const rel = relative(base, file);
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel) || !statSync(file).isFile()) {
    throw new Error(`Test path escapes project or is not a file: ${path}`);
  }
  return file;
}

const assertionSchema = z.object({
  fullName: z.string(), status: z.enum(['passed', 'failed', 'pending', 'skipped', 'todo', 'disabled']),
  failureMessages: z.array(z.string()),
});
const reportSchema = z.object({
  success: z.boolean(), numTotalTests: z.number().int().positive(),
  numPassedTests: z.number().int().nonnegative(), numFailedTests: z.number().int().nonnegative(),
  numPendingTests: z.number().int().nonnegative(), numTodoTests: z.number().int().nonnegative().optional(),
  testResults: z.array(z.object({ name: z.string(), assertionResults: z.array(assertionSchema), status: z.string(), message: z.string() })),
});
function reportEvidence(root: string, selection: TestSelection[], report: string, exitCode: number | null):
  Pick<ExecutionReceipt, 'assertions' | 'reasons' | 'outcome'> {
  const reasons: string[] = [];
  const assertions: ExecutionReceipt['assertions'] = [];
  let green = false;
  let red = false;
  try {
    const data = reportSchema.parse(JSON.parse(report));
    const all = data.testResults.flatMap(s => s.assertionResults);
    if (all.length !== data.numTotalTests || all.filter(a => a.status === 'passed').length !== data.numPassedTests ||
        all.filter(a => a.status === 'failed').length !== data.numFailedTests) {
      reasons.push('Reporter assertion totals are inconsistent');
    }
    for (const selected of selection) {
      const suites = data.testResults.filter(s => realpathSync(resolve(root, s.name)) === selectedFile(root, selected.test));
      const matches = suites.flatMap(s => s.assertionResults)
        .filter(a => selected.assertion ? a.fullName === selected.assertion : a.fullName.includes(`[${selected.id}]`));
      if (matches.length !== 1) reasons.push(`Expected exactly one executed assertion for ${selected.id}; found ${matches.length}`);
      else assertions.push({ id: selected.id, test: selected.test, name: matches[0].fullName,
        status: matches[0].status, failures: matches[0].failureMessages });
    }
    if (new Set(assertions.map(a => `${selectedFile(root, a.test)}\0${a.name}`)).size !== assertions.length) {
      reasons.push('An executed assertion was reused for multiple required IDs');
    }
    green = data.success && exitCode === 0 && data.numFailedTests === 0 &&
      assertions.length === selection.length && assertions.every(a => a.status === 'passed');
    const failed = assertions.filter(a => a.status === 'failed');
    red = !data.success && exitCode === 1 && assertions.length === selection.length &&
      assertions.every(a => a.status === 'passed' || a.status === 'failed') &&
      failed.length > 0 && failed.length === data.numFailedTests &&
      failed.every(a => a.failures.length > 0 && a.failures.every(f => /^AssertionError\b/.test(f)));
    if (!green && !red) reasons.push('Required assertions did not establish GREEN or assertion-failure RED');
  } catch (error) {
    reasons.push(`Missing or invalid Vitest reporter: ${(error as Error).message}`);
  }
  return { assertions, reasons, outcome: reasons.length === 0 ? green ? 'green' : red ? 'red' : 'inconclusive' : 'inconclusive' };
}

/**
 * The project's tdd.framework from openspec/config.yaml or orca/config.yaml; vitest when neither sets one.
 * Only that key is read, so placeholders or values elsewhere in the file cannot change how tests execute.
 */
/** Every value a tdd key is given in the first workspace config, in getWorkspaceDir's order (openspec, legacy, orca). */
function tddSettings(root: string, name: string): string[] {
  for (const dir of ['openspec', LEGACY_WORKSPACE_DIR, 'orca']) {
    const path = join(root, dir, 'config.yaml');
    if (!existsSync(path)) continue;
    const values: string[] = [];
    let section = '';
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const top = /^(\w+):\s*$/.exec(line.trimEnd());
      if (top) { section = top[1]; continue; }
      if (/^\S/.test(line)) { section = ''; continue; }
      const key = new RegExp(`^\\s+${name}:(.*)$`).exec(line.trimEnd());
      if (section === 'tdd' && key) values.push(key[1].trim());
    }
    return values;
  }
  return [];
}

/** A tdd key's first value, the reading frameworkOf has always used. */
function tddSetting(root: string, name: string): string | undefined {
  const value = tddSettings(root, name)[0];
  return value === undefined || !/^\S+$/.test(value) ? undefined : value;
}

/** tdd.framework from the first workspace config, in getWorkspaceDir's order (openspec, legacy, orca). */
export function frameworkOf(root: string): string {
  return tddSetting(root, 'framework') ?? 'vitest';
}

/**
 * tdd.accept_method_pass: true opts the project into GREEN that rests on method-pass evidence, where the runner saw
 * the test method return but could not see a check run. Without it such a run is not GREEN.
 */
export function acceptsMethodPass(root: string): boolean {
  // Exactly one plain `true`. A repeated key, a quoted value or a trailing comment is ambiguous, and the config
  // loader may read it differently (it keeps the last value), so the strict gate stays on.
  const values = tddSettings(root, 'accept_method_pass');
  return values.length === 1 && values[0] === 'true';
}

/** The reason method-pass GREEN is refused, or undefined when the receipt does not rest on it or the project opted in. */
export function methodPassRefusal(root: string, receipt: Pick<ExecutionReceipt, 'outcome' | 'assertions'>): string | undefined {
  const ids = receipt.assertions.filter(a => a.evidence === 'method-pass').map(a => a.id);
  if (receipt.outcome !== 'green' || ids.length === 0 || acceptsMethodPass(root)) return undefined;
  return `${ids.join(', ')}: the runner saw the test method pass but not that a check ran in it (method-pass); ` +
    'set tdd.accept_method_pass: true to accept that as GREEN';
}

export function validateExecutionReceipt(root: string, receipt: ExecutionReceipt): boolean {
  try {
    if (receipt.version !== 1 || receipt.report_sha256 !== hashBytes(receipt.report) || receipt.reasons.length) return false;
    const bun = receipt.runner.framework === 'bun';
    const python = receipt.runner.framework === 'python-unittest';
    const maven = receipt.runner.framework === MAVEN_FRAMEWORK;
    const go = receipt.runner.framework === GO_FRAMEWORK;
    const rust = receipt.runner.framework === RUST_FRAMEWORK;
    const dotnet = receipt.runner.framework === DOTNET_FRAMEWORK;
    const cpp = receipt.runner.framework === CPP_FRAMEWORK;
    const godot = receipt.runner.framework === GODOT_FRAMEWORK;
    if ((bun || python || maven || go || rust || dotnet || cpp || godot) && receipt.selection.some(s => s.property)) return false;
    const evidence = (bun ? bunEvidence : python ? pythonEvidence : maven ? mavenEvidence : go ? goEvidence : rust ? rustEvidence
      : dotnet ? dotnetEvidence : cpp ? cppEvidence : godot ? godotEvidence : reportEvidence)(root, receipt.selection, receipt.report, receipt.command.exit_code);
    if (receipt.selection.some(s => s.property) &&
        (receipt.property_report_sha256 !== hashBytes(receipt.property_report ?? '') ||
         propertyEvidence(root, receipt.selection, receipt.property_report ?? '', receipt.property_invocation, receipt.outcome).length)) return false;
    return evidence.outcome === receipt.outcome && evidence.outcome !== 'inconclusive' &&
      JSON.stringify(evidence.assertions) === JSON.stringify(receipt.assertions) && !methodPassRefusal(root, receipt);
  } catch { return false; }
}

/** Invoke the local runner directly; selection and status never come from a shell command. */
export function executeTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  const receipt = runTests(root, selection);
  const refusal = methodPassRefusal(root, receipt);
  if (refusal) {
    receipt.outcome = 'inconclusive';
    receipt.reasons = [...receipt.reasons, refusal];
  }
  return receipt;
}

function runTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.length === 0 || new Set(selection.map(s => s.id)).size !== selection.length) {
    throw new Error('Execution needs unique required assertion IDs');
  }
  const framework = frameworkOf(root);
  if (framework === 'bun') return executeBunTests(root, selection);
  if (framework === 'python-unittest') return executePythonTests(root, selection);
  if (framework === MAVEN_FRAMEWORK) return executeMavenTests(root, selection);
  if (framework === GO_FRAMEWORK) return executeGoTests(root, selection);
  if (framework === RUST_FRAMEWORK) return executeCargoTests(root, selection);
  if (framework === DOTNET_FRAMEWORK) return executeDotnetTests(root, selection);
  if (framework === CPP_FRAMEWORK) return executeGoogleTests(root, selection);
  if (framework === GODOT_FRAMEWORK) return executeGodotTests(root, selection);
  if (framework !== 'vitest') throw new Error(`unsupported tdd.framework '${framework}': executable evidence runs vitest, bun, python-unittest, junit-maven, go-test, cargo-test, dotnet-test, cmake-gtest or godot-gut`);
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const packagePath = createRequire(join(resolve(root), 'package.json')).resolve('vitest/package.json');
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
  const entry = realpathSync(join(dirname(packagePath), 'vitest.mjs'));
  const runner = { entry, sha256: hashBytes(readFileSync(entry)), version: packageJson.version as string, node_version: process.version };
  const source = sourceBinding(root);
  const temp = mkdtempSync(join(tmpdir(), 'orca-vitest-'));
  const output = join(temp, 'report.json');
  const propertyInvocation = randomUUID();
  const args = [entry, 'run', ...new Set(selection.map(s => s.test)), '--root', resolve(root),
    '--reporter=json', `--outputFile=${output}`, '--maxWorkers=1', '--no-file-parallelism',
    '--expect.requireAssertions'];
  const started_at = new Date().toISOString();
  try {
    const run = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, CI: 'true',
        ORCA_PROPERTY_RUN_ID: selection.some(s => s.property) ? propertyInvocation : undefined,
        ORCA_PROPERTY_RECEIPT_DIR: selection.some(s => s.property) ? temp : undefined } });
    const report = existsSync(output) ? readFileSync(output, 'utf8') : '';
    const reasons: string[] = [];
    if (run.error) reasons.push(`Runner failed: ${run.error.message}`);
    const evidence = reportEvidence(root, selection, report, run.status);
    const { assertions } = evidence;
    reasons.push(...evidence.reasons);
    const propertyReport = JSON.stringify(readdirSync(temp).filter(p => p !== 'report.json' && p.endsWith('.json')).sort()
      .map(p => JSON.parse(readFileSync(join(temp, p), 'utf8'))));
    reasons.push(...propertyEvidence(root, selection, propertyReport, propertyInvocation, evidence.outcome));
    if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(source) ||
        selection.some(s => hashBytes(readFileSync(selectedFile(root, s.test))) !== tests[s.test]) ||
        hashBytes(readFileSync(entry)) !== runner.sha256) reasons.push('Execution inputs changed while the runner was running');
    return { version: 1, outcome: reasons.length === 0 ? evidence.outcome : 'inconclusive',
      source, tests, runner, selection, command: { executable: process.execPath, args, exit_code: run.status,
        stdout: run.stdout ?? '', stderr: run.stderr ?? '' }, report, report_sha256: hashBytes(report),
      property_report: propertyReport, property_report_sha256: hashBytes(propertyReport), property_invocation: propertyInvocation,
      assertions, reasons, started_at, finished_at: new Date().toISOString() };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
