import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { hashBytes, selectedFile, sourceBinding, withDiagnostics, type ExecutionReceipt, type TestSelection } from './execution.js';

type Evidence = Pick<ExecutionReceipt, 'assertions' | 'reasons' | 'outcome'>;

export const GODOT_FRAMEWORK = 'godot-gut';
const GUT_DIR = 'addons/gut';
/** GUT 9.6 is the first release whose error tracking Orca has checked: an engine error or push_error in a test fails it. */
const GUT_MINIMUM = [9, 6] as const;

/** The Godot binary from ORCA_GODOT (absolute) or PATH (godot4, then godot), resolved to its real file. */
export function godotBinary(platform: NodeJS.Platform = process.platform): string {
  const given = process.env.ORCA_GODOT;
  if (given !== undefined && !isAbsolute(given)) throw new Error('ORCA_GODOT must be an absolute path');
  const names = platform === 'win32' ? ['godot4.exe', 'godot.exe'] : ['godot4', 'godot'];
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const candidates = given ? [given] : names.flatMap(name => dirs.map(dir => join(dir, name)));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return realpathSync(candidate);
  }
  throw new Error(`${names.join(' or ')} not found on PATH (set ORCA_GODOT)`);
}

/**
 * Godot's user data, editor settings and caches go to a private home, so a run neither reads nor writes the
 * developer's own (user:// files, editor config, the logs of earlier runs).
 */
const godotEnv = (home: string) => ({ ...process.env, CI: 'true', HOME: home, USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CACHE_HOME: join(home, '.cache'),
  APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') });

/** The directory of the nearest project.godot at or above the selected .gd file, inside the repository. */
export function godotProjectOf(root: string, test: string): string {
  const base = realpathSync(root);
  const file = selectedFile(root, test);
  if (!file.endsWith('.gd')) throw new Error(`godot-gut test must be a .gd file: ${test}`);
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'project.godot'))) return relative(base, dir).split('\\').join('/') || '.';
    if (dir === base) throw new Error(`no project.godot at or above ${test}`);
  }
}

/** The one Godot project every selected file belongs to. */
export function godotProjectOfSelection(root: string, selection: Pick<TestSelection, 'test'>[]): string {
  const projects = [...new Set(selection.map(s => godotProjectOf(root, s.test)))];
  if (projects.length !== 1) throw new Error(`godot-gut runs one Godot project at a time; the selection spans ${projects.join(', ')}`);
  return projects[0];
}

/** Names at the project root that the run's copy leaves out: Godot's cache, Git's data and GUT's config file. */
const NOT_COPIED = new Set(['.godot', '.git', '.gutconfig.json']);

/**
 * Symbolic links inside the project, outside what the copy leaves out. A link would let the copy read files from
 * outside the project, whose bytes no receipt binds, so a project that holds one is refused before Godot starts.
 */
export function linkedProjectEntries(projectDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(projectDir, path).split('\\').join('/');
      if (dir === projectDir && NOT_COPIED.has(entry.name)) continue;
      if (entry.isSymbolicLink()) found.push(rel);
      else if (entry.isDirectory()) walk(path);
    }
  };
  walk(projectDir);
  return found.sort();
}

/** Every file of the project's GUT addon, hashed by path and bytes, so a receipt binds the GUT that ran. */
function addonDigest(addon: string): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
      else throw new Error(`${relative(addon, path)} in the GUT addon is not a regular file`);
    }
  };
  walk(addon);
  return hashBytes(files.map(f => `${relative(addon, f).split('\\').join('/')}\0${hashBytes(readFileSync(f))}\n`).join(''));
}

/** GUT's version from addons/gut/plugin.cfg; 9.6 or later is required. */
export function gutVersion(pluginCfg: string): string {
  const version = /^\s*version\s*=\s*"([^"]+)"/m.exec(pluginCfg)?.[1];
  const [major, minor] = (version ?? '').split('.').map(Number);
  if (!version || !(major > GUT_MINIMUM[0] || (major === GUT_MINIMUM[0] && minor >= GUT_MINIMUM[1]))) {
    throw new Error(`tdd.framework godot-gut needs GUT ${GUT_MINIMUM.join('.')} or later in ${GUT_DIR} (found ${version ?? 'none'})`);
  }
  return version;
}

/**
 * The identity a godot-gut receipt binds: the Godot binary's real path and sha256, `godot --version` (4.x is
 * required), and the GUT version with a digest of every file in the project's addons/gut.
 */
export function godotRunnerIdentity(root: string, selection: Pick<TestSelection, 'test'>[]): { entry: string; sha256: string; version: string } {
  const project = join(realpathSync(root), godotProjectOfSelection(root, selection));
  const addon = join(project, GUT_DIR);
  const linked = linkedProjectEntries(project);
  if (linked.length) {
    throw new Error(`godot-gut cannot run a project that holds symbolic links, since they reach files no receipt binds: ${
      linked.slice(0, 5).join(', ')}${linked.length > 5 ? ', …' : ''}`);
  }
  const entry = godotBinary();
  if (!existsSync(join(addon, 'gut_cmdln.gd')) || !existsSync(join(addon, 'plugin.cfg'))) {
    throw new Error(`godot-gut needs GUT installed in the project at ${GUT_DIR} (gut_cmdln.gd and plugin.cfg)`);
  }
  const gut = gutVersion(readFileSync(join(addon, 'plugin.cfg'), 'utf8'));
  const home = mkdtempSync(join(tmpdir(), 'orca-godot-home-'));
  try {
    const godot = execFileSync(entry, ['--headless', '--version'], { encoding: 'utf8', env: godotEnv(home), stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 })
      .trim().split('\n').pop()!.trim();
    if (!/^4\./.test(godot)) throw new Error(`tdd.framework godot-gut needs Godot 4 (found ${godot || 'none'})`);
    return { entry, sha256: hashBytes(readFileSync(entry)), version: `Godot ${godot}\nGUT ${gut} sha256:${addonDigest(addon)}` };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * GUT's post-run hook, written into the run's private copy of the project. It saves GUT's own results dictionary,
 * which keeps every failure text of a test (GUT's JUnit export keeps only the first, so an engine error after a
 * failed assertion would not show there), and every error GUT's error tracker saw. The tracker files an error
 * raised in before_each, after_each or anywhere outside a test body under no test, and GUT does not fail a test
 * for it, so the evidence rules read those themselves.
 */
const HOOK = `extends "res://addons/gut/hook_script.gd"

func run():
	var results = load("res://addons/gut/result_exporter.gd").new().get_results_dictionary(gut)
	var errors = []
	for test_id in gut.error_tracker.errors.items.keys():
		for error in gut.error_tracker.errors.items[test_id]:
			errors.append({"test": str(test_id), "type": str(error.get_error_type_name()), "code": str(error.code), "handled": error.handled})
	results["orca"] = {"errors": errors, "no_test": str(GutUtils.NO_TEST)}
	var file = FileAccess.open(OS.get_environment("ORCA_GUT_REPORT"), FileAccess.WRITE)
	file.store_string(JSON.stringify(results))
	file.close()
`;

interface GodotCase { suite: string; name: string; status: 'passed' | 'failed' | 'error' | 'skipped' | 'risky'; assertions: number; failures: string[] }

const MESSAGE_LIMIT = 400;
const bounded = (text: string) => text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}… [truncated]` : text;
const ASSERT_FAILURE = 'AssertionError: GUT assert';
/** GUT's error tracker fails a test with this text when an engine error or push_error happened in it. */
const UNEXPECTED = /^Unexpected Errors:/;

const gutTest = z.object({
  status: z.string(),
  passing: z.array(z.string()),
  failing: z.array(z.string()),
  pending: z.array(z.string()),
}).passthrough();
const gutResults = z.object({
  orca: z.object({
    errors: z.array(z.object({ test: z.string(), type: z.string(), code: z.string(), handled: z.boolean() })),
    no_test: z.string(),
  }),
  test_scripts: z.object({
    props: z.object({ tests: z.number().int().nonnegative(), failures: z.number().int().nonnegative(), passing: z.number().int().nonnegative(),
      pending: z.number().int().nonnegative(), risky: z.number().int().nonnegative(), errors: z.number().int().nonnegative() }).passthrough(),
    scripts: z.union([z.record(z.string(), z.object({ props: z.object({ failures: z.number().int().nonnegative() }).passthrough(),
      tests: z.record(z.string(), gutTest) }).passthrough()), z.array(z.never())]),
  }).passthrough(),
}).passthrough();

/**
 * A failure text names only its kind: a failed assert, or the error types GUT's tracker listed (`<engine-2>`,
 * `<push_error>`). Assert messages and error texts can carry the values a test handled, so they stay out.
 */
function failureKind(text: string): string {
  if (!UNEXPECTED.test(text)) return ASSERT_FAILURE;
  const types = [...new Set([...text.matchAll(/^\[\d+\] <([\w-]+)>/gm)].map(m => m[1]))];
  return `Error: unexpected ${types.length ? types.join(', ') : 'error'}`;
}

/**
 * A failure to read a report, with a fixed message: a parser's own message can quote the text it read, and the
 * report and the receipt's reasons are saved.
 */
class ReportError extends Error {}

/**
 * Every message the summary may save in its `error` field. A saved report is read back when a receipt is checked
 * again, so only these fixed texts are accepted there and copied into the reasons.
 */
const SUMMARY_ERRORS = ['GUT wrote no results for this run', 'GUT results are not valid JSON',
  'GUT results do not have the shape Orca reads', 'GUT reported a script outside res://', 'GUT results could not be read'] as const;
const summaryError = (error: unknown) =>
  error instanceof ReportError && (SUMMARY_ERRORS as readonly string[]).includes(error.message) ? error.message : 'GUT results could not be read';

/** A warning reaches GUT's error tracker too, but GUT never fails a test for one. */
const isWarning = (type: string) => /warn/i.test(type);

/** Cases of one GUT results dictionary, classed the way the evidence rules read them. */
function casesOf(json: string): { cases: GodotCase[]; totals: Record<string, number>; outside: string[] } {
  let data: unknown;
  try { data = JSON.parse(json); } catch { throw new ReportError('GUT results are not valid JSON'); }
  const checked = gutResults.safeParse(data);
  if (!checked.success) throw new ReportError('GUT results do not have the shape Orca reads');
  const parsed = checked.data;
  const results = parsed.test_scripts;
  const cases: GodotCase[] = [];
  const outside: string[] = [];
  const scripts = Array.isArray(results.scripts) ? {} : results.scripts;
  for (const [script, data] of Object.entries(scripts)) {
    if (!script.startsWith('res://')) throw new ReportError('GUT reported a script outside res://');
    let failing = 0;
    for (const [name, test] of Object.entries(data.tests)) {
      let status: GodotCase['status'];
      if (test.status === 'pass') status = test.failing.length === 0 && test.passing.length > 0 ? 'passed' : 'error';
      else if (test.status === 'fail') status = test.failing.length > 0 && !test.failing.some(f => UNEXPECTED.test(f)) ? 'failed' : 'error';
      else if (test.status === 'pending') status = 'skipped';
      else if (test.status === 'no asserts') status = 'risky';
      else status = 'error';
      failing += test.failing.length;
      cases.push({ suite: script.slice('res://'.length), name, status, assertions: test.passing.length + test.failing.length,
        failures: test.failing.map(failureKind) });
    }
    // The script's failed-assert count also counts asserts in before_all and after_all, which belong to no test.
    if (data.props.failures !== failing) outside.push(bounded(`${script}: ${data.props.failures - failing} failed assert(s) outside a test`));
  }
  for (const error of parsed.orca.errors) {
    if (error.test === parsed.orca.no_test && !error.handled && !isWarning(error.type)) outside.push(bounded(`<${error.type}> error outside a test`));
  }
  const { tests, failures, passing, pending, risky, errors } = results.props;
  return { cases, totals: { tests, failures, passing, pending, risky, errors }, outside: outside.slice(0, 20) };
}

const caseSchema = z.object({
  suite: z.string(), name: z.string(),
  status: z.enum(['passed', 'failed', 'error', 'skipped', 'risky']),
  assertions: z.number().int().nonnegative(),
  failures: z.array(z.string().max(MESSAGE_LIMIT + 20)),
}).strict();
const reportSchema = z.object({
  reports: z.union([z.literal(0), z.literal(1)]),
  error: z.enum(SUMMARY_ERRORS).optional(),
  totals: z.record(z.string(), z.number().int()),
  outside: z.array(z.string().max(MESSAGE_LIMIT + 20)),
  cases: z.array(caseSchema),
}).strict();

/**
 * The receipt keeps only what the evidence rules read: per case its script, name, status, assertion count and
 * failure kinds, GUT's run totals, and the kinds of errors and failed asserts that happened outside any test. The
 * raw results (which carry every assert's text) and the console stay out of the saved receipt.
 */
export function summarizeGut(json: string | null): string {
  try {
    if (json === null) throw new ReportError('GUT wrote no results for this run');
    const { cases, totals, outside } = casesOf(json);
    return JSON.stringify({ reports: 1, totals, outside, cases });
  } catch (error) {
    return JSON.stringify({ reports: json === null ? 0 : 1, error: summaryError(error),
      totals: {}, outside: [], cases: [] });
  }
}

/** CALC-001 matches calc_001 in a test name, in any case, as a token of its own. */
const idToken = (id: string) => new RegExp(`(?:^|[^A-Za-z0-9])${id.replace(/[^\w]/g, '_')}(?![0-9])`, 'i');

/** Evidence from a godot-gut receipt's report: GREEN from passing tests that asserted, RED only from failed assertions. */
export function godotEvidence(root: string, selection: TestSelection[], report: string, exitCode: number | null): Evidence {
  const reasons: string[] = [];
  const assertions: ExecutionReceipt['assertions'] = [];
  let green = false;
  let red = false;
  try {
    let data: unknown;
    try { data = JSON.parse(report); } catch { throw new ReportError('the report is not valid JSON'); }
    const checked = reportSchema.safeParse(data);
    if (!checked.success) throw new ReportError('the report does not have the shape Orca writes');
    const { reports, error, cases, totals, outside } = checked.data;
    if (error) throw new ReportError(error);
    // One run writes one results file; a verdict needs exactly that one.
    if (reports !== 1) throw new ReportError('the report holds no GUT results');
    // The live summary only writes consistent cases; a saved report is checked again, since evidence is rebuilt from it.
    const consistent = (c: GodotCase) =>
      c.status === 'passed' ? c.assertions > 0 && c.failures.length === 0
      : c.status === 'failed' ? c.failures.length > 0 && c.assertions >= c.failures.length && c.failures.every(f => f === ASSERT_FAILURE)
      : c.status === 'error' ? c.failures.length > 0 && c.assertions >= c.failures.length
      : c.status === 'risky' ? c.assertions === 0 && c.failures.length === 0
      : c.failures.length === 0;
    if (!cases.every(consistent)) reasons.push('A reported case is inconsistent with its status');
    const project = godotProjectOfSelection(root, selection);
    const failedTotal = cases.filter(c => c.status === 'failed').length;
    const erroredTotal = cases.filter(c => c.status === 'error').length;
    if (totals.tests !== cases.length || totals.passing !== cases.filter(c => c.status === 'passed').length ||
        totals.failures !== failedTotal + erroredTotal || totals.pending !== cases.filter(c => c.status === 'skipped').length ||
        totals.risky !== cases.filter(c => c.status === 'risky').length) {
      reasons.push('Reporter assertion totals are inconsistent');
    }
    if (totals.errors) reasons.push(`GUT logged ${totals.errors} error(s) of its own during the run`);
    if (outside.length) reasons.push(`Something failed outside a test (before_each, after_each, before_all or after_all): ${outside[0]}`);
    const identities: string[] = [];
    for (const selected of selection) {
      const file = relative(join(realpathSync(root), project), selectedFile(root, selected.test)).split('\\').join('/');
      const token = idToken(selected.id);
      const matches = cases
        .filter(c => c.suite === file || (c.suite.startsWith(`${file}.`) && /^[A-Za-z_]\w*$/.test(c.suite.slice(file.length + 1))))
        .map(c => ({ ...c, fullName: c.suite === file ? c.name : `${c.suite.slice(file.length + 1)} > ${c.name}` }))
        .filter(c => selected.assertion ? c.fullName === selected.assertion : token.test(c.name));
      if (matches.length !== 1) {
        reasons.push(`Expected exactly one executed assertion for ${selected.id}; found ${matches.length}`);
        continue;
      }
      const [match] = matches;
      identities.push(`${match.suite}\0${match.name}`);
      assertions.push({ id: selected.id, test: selected.test, name: match.fullName, status: match.status, failures: match.failures });
    }
    if (new Set(identities).size !== identities.length) reasons.push('An executed assertion was reused for multiple required IDs');
    green = exitCode === 0 && failedTotal === 0 && erroredTotal === 0 && assertions.length === selection.length &&
      assertions.every(a => a.status === 'passed');
    const failed = assertions.filter(a => a.status === 'failed');
    red = exitCode === 1 && erroredTotal === 0 && assertions.length === selection.length &&
      assertions.every(a => a.status === 'passed' || a.status === 'failed') &&
      failed.length > 0 && failed.length === failedTotal &&
      failed.every(a => a.failures.length > 0 && a.failures.every(f => f === ASSERT_FAILURE));
    if (!green && !red) reasons.push('Required assertions did not establish GREEN or assertion-failure RED');
  } catch (error) {
    reasons.push(`Missing or invalid GUT report: ${error instanceof ReportError ? error.message : (error as Error).message}`);
  }
  return { assertions, reasons, outcome: reasons.length === 0 ? green ? 'green' : red ? 'red' : 'inconclusive' : 'inconclusive' };
}

/**
 * Runs the selected GUT scripts headless and builds a receipt like executeTests' Vitest path. The run works on a
 * private copy of the Godot project, so Godot's import cache (.godot/) and GUT's files land outside the repository,
 * and the project's .gutconfig.json, which can name pre- and post-run scripts, is left out of the copy.
 */
export function executeGodotTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.some(s => s.property)) throw new Error('property receipts are not supported for tdd.framework godot-gut');
  const project = godotProjectOfSelection(root, selection);
  const base = realpathSync(root);
  const projectDir = join(base, project);
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const runner = { ...godotRunnerIdentity(root, selection), node_version: process.version, framework: GODOT_FRAMEWORK as 'godot-gut' };
  const entry = runner.entry;
  const source = sourceBinding(root);
  const temp = mkdtempSync(join(tmpdir(), 'orca-godot-'));
  const copy = join(temp, 'project');
  const home = join(temp, 'home');
  const reportFile = join(temp, 'results.json');
  const started_at = new Date().toISOString();
  try {
    mkdirSync(home, { recursive: true });
    // godotRunnerIdentity has refused a project with links, so the copy holds only the project's own files; a link
    // made since then is refused again here rather than copied.
    cpSync(projectDir, copy, { recursive: true, verbatimSymlinks: true,
      filter: from => {
        if (from !== projectDir && dirname(from) === projectDir && NOT_COPIED.has(basename(from))) return false;
        if (lstatSync(from).isSymbolicLink()) throw new Error(`godot-gut cannot copy the symbolic link ${relative(projectDir, from)}`);
        return true;
      } });
    const hookDir = `orca_${randomUUID().replace(/-/g, '')}`;
    mkdirSync(join(copy, hookDir));
    writeFileSync(join(copy, hookDir, 'post_run.gd'), HOOK);
    const env = { ...godotEnv(home), ORCA_GUT_REPORT: reportFile };
    const reasons: string[] = [];
    // A fresh project has no global class cache yet, so `extends GutTest` would not resolve; --import builds it.
    const imported = spawnSync(entry, ['--headless', '--path', copy, '--import'], { cwd: temp, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024, env });
    if (imported.error || imported.status !== 0) reasons.push(`Godot's import of the project failed (exit ${imported.status ?? imported.error?.message})`);
    const scripts = selection.map(s => `res://${relative(projectDir, selectedFile(root, s.test)).split('\\').join('/')}`);
    const args = ['--headless', '--path', copy, '-s', `res://${GUT_DIR}/gut_cmdln.gd`, `-gtest=${[...new Set(scripts)].join(',')}`,
      '-gconfig=', `-gpost_run_script=res://${hookDir}/post_run.gd`, '-gdisable_colors', '-gexit'];
    const run = spawnSync(entry, args, { cwd: temp, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024, env });
    const report = summarizeGut(existsSync(reportFile) ? readFileSync(reportFile, 'utf8') : null);
    if (run.error) reasons.push(`Runner failed: ${run.error.message}`);
    const evidence = godotEvidence(root, selection, report, run.status);
    reasons.push(...evidence.reasons);
    if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(source) ||
        selection.some(s => hashBytes(readFileSync(selectedFile(root, s.test))) !== tests[s.test] ||
          hashBytes(readFileSync(join(copy, relative(projectDir, selectedFile(root, s.test))))) !== tests[s.test]) ||
        hashBytes(readFileSync(entry)) !== runner.sha256) {
      reasons.push('Execution inputs changed while the runner was running');
    }
    const tail = (text: string) => text.length > 64000 ? text.slice(-64000) : text;
    return withDiagnostics({ version: 1, outcome: reasons.length === 0 ? evidence.outcome : 'inconclusive',
      source, tests, runner, selection, command: { executable: entry, args, exit_code: run.status, stdout: '', stderr: '' },
      report, report_sha256: hashBytes(report),
      assertions: evidence.assertions, reasons, started_at, finished_at: new Date().toISOString() },
    { stdout: tail(run.stdout ?? ''), stderr: tail(run.stderr ?? '') });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
