import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { hashBytes, selectedFile, sourceBinding, withDiagnostics, type ExecutionReceipt, type TestSelection } from './execution.js';

type Evidence = Pick<ExecutionReceipt, 'assertions' | 'reasons' | 'outcome'>;

export const DOTNET_FRAMEWORK = 'dotnet-test';
const TRX_NAME = 'orca.trx';

/** The dotnet muxer on PATH (or ORCA_DOTNET, which must be absolute), resolved to its real file. */
export function dotnetBinary(platform: NodeJS.Platform = process.platform): string {
  const given = process.env.ORCA_DOTNET;
  if (given !== undefined && !isAbsolute(given)) throw new Error('ORCA_DOTNET must be an absolute path');
  const name = platform === 'win32' ? 'dotnet.exe' : 'dotnet';
  const candidates = given ? [given] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, name));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return realpathSync(candidate);
  }
  throw new Error(`${name} not found on PATH (set ORCA_DOTNET)`);
}

/** No telemetry, no first-run banner, no build servers left running, and English runner messages. */
const dotnetEnv = () => ({ ...process.env, CI: 'true', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1',
  DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1', MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_UI_LANGUAGE: 'en-US', VSLANG: '1033' });

/**
 * The identity a dotnet receipt binds: the muxer's real path and sha256, and the SDK it resolves for this
 * project (`dotnet --version` run at the project root, so a global.json pin counts). SDK 8 or later is
 * required: builds go to a temporary --artifacts-path, so a run leaves no bin/ or obj/ in the tree.
 */
export function dotnetRunnerIdentity(root: string): { entry: string; sha256: string; version: string } {
  const entry = dotnetBinary();
  const sdk = execFileSync(entry, ['--version'], { cwd: root, encoding: 'utf8', env: dotnetEnv(), stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const major = Number(/^(\d+)\./.exec(sdk)?.[1]);
  if (!(major >= 8)) throw new Error(`tdd.framework dotnet-test needs the .NET SDK 8 or later (found ${sdk || 'none'})`);
  return { entry, sha256: hashBytes(readFileSync(entry)), version: `.NET SDK ${sdk}` };
}

/** The one .csproj in the nearest directory at or above the test file, inside the project. */
export function testProjectOf(root: string, test: string): string {
  const base = realpathSync(root);
  const file = selectedFile(root, test);
  if (!file.endsWith('.cs')) throw new Error(`dotnet-test test must be a .cs file: ${test}`);
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const projects = readdirSync(dir).filter(f => f.endsWith('.csproj'));
    if (projects.length > 1) throw new Error(`more than one .csproj in ${relative(base, dir) || '.'}; Orca cannot tell which one holds ${test}`);
    if (projects.length === 1) return relative(base, join(dir, projects[0])).split('\\').join('/');
    if (dir === base) throw new Error(`no .csproj at or above ${test}`);
  }
}

/**
 * The target frameworks MSBuild itself evaluates for the test project, read with `dotnet msbuild -getProperty`
 * before anything builds, so a framework list from an imported file, the SDK, the environment or a custom
 * artifacts layout counts as much as one in the .csproj. Each framework's run would write the same TRX file and the
 * last would hide the others, so exactly one framework is accepted: `TargetFramework`, or a `TargetFrameworks`
 * with a single entry.
 */
export function evaluatedFrameworks(output: string): string[] {
  const data = JSON.parse(output) as { Properties?: { TargetFramework?: unknown; TargetFrameworks?: unknown } };
  const list = (value: unknown) => (typeof value === 'string' ? value : '').split(';').map(v => v.trim()).filter(Boolean);
  const plural = list(data.Properties?.TargetFrameworks);
  return plural.length ? plural : list(data.Properties?.TargetFramework);
}

/** True when the file declares a partial type, whose test methods may live in another file the adapters report alike. */
export function declaresPartialType(source: string): boolean {
  return /\bpartial\s+(?:class|struct|record)\b/.test(codeOnly(source));
}

/** Strip comments and string and char literals (verbatim, raw and interpolated too) so only code is read. */
function codeOnly(source: string): string {
  return source.replace(/"""[\s\S]*?"""|\$?@"(?:""|[^"])*"|@?\$"(?:\\.|[^"\\\n])*"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    m => m.replace(/[^\n]/g, ' '));
}

/**
 * The classes one C# file declares, by the name the test adapters report: namespace-qualified, a nested
 * class after a `+`, a generic class with its arity (`Ns.Outer+Inner`, `Ns.Box\`1`).
 */
export function declaredClasses(source: string): string[] {
  const code = codeOnly(source);
  const token = /\bnamespace\s+([\w.]+)\s*([;{])|\b(?:class|record|struct)\s+([A-Za-z_]\w*)\s*(<[^<>{};]*>)?|[{}]/g;
  const scopes: { kind: 'namespace' | 'class' | 'other'; name: string }[] = [];
  let fileNamespace = '';
  let pending: { kind: 'namespace' | 'class'; name: string } | null = null;
  const out: string[] = [];
  const nameOf = (simple: string) => {
    const ns = [fileNamespace, ...scopes.filter(s => s.kind === 'namespace').map(s => s.name)].filter(Boolean).join('.');
    const outer = scopes.filter(s => s.kind === 'class').map(s => s.name);
    const nested = [...outer, simple].join('+');
    return ns ? `${ns}.${nested}` : nested;
  };
  for (const m of code.matchAll(token)) {
    if (m[1]) {
      if (m[2] === ';') fileNamespace = m[1];
      else scopes.push({ kind: 'namespace', name: m[1] });
      pending = null;
    } else if (m[3]) {
      const arity = m[4] ? m[4].split(',').length : 0;
      const simple = arity ? `${m[3]}\`${arity}` : m[3];
      out.push(nameOf(simple));
      pending = { kind: 'class', name: simple };
    } else if (m[0] === '{') {
      scopes.push(pending ?? { kind: 'other', name: '' });
      pending = null;
    } else {
      scopes.pop();
      pending = null;
    }
  }
  return [...new Set(out)];
}

const ASSERTION_CALL = /(?:^|[^\w.])(?:Assert|ClassicAssert|CollectionAssert|StringAssert|FileAssert|DirectoryAssert)\s*\.\s*\w+\s*[<(]|\.\s*Should\s*\(\s*\)/;

/**
 * No dotnet test adapter counts assertions, so a method body is read instead: the selected method must be
 * declared once in the file and its body must call Assert.*, CollectionAssert.*, StringAssert.* or a
 * FluentAssertions .Should(). An assertion made only inside a helper is not seen, so that test stays
 * inconclusive rather than GREEN.
 */
export function methodCallsAssertion(source: string, method: string): boolean {
  const code = codeOnly(source);
  const name = method.replace(/[^\w]/g, '\\$&');
  const declarations = [...code.matchAll(new RegExp(`(?:^|[^\\w.])(?:void|Task|ValueTask)\\s+${name}\\s*\\(`, 'g'))];
  if (declarations.length !== 1) return false;
  let at = declarations[0].index! + declarations[0][0].length;
  for (let level = 1; at < code.length && level > 0; at++) {
    if (code[at] === '(') level++;
    else if (code[at] === ')') level--;
  }
  const rest = code.slice(at);
  const arrow = /^\s*=>/.exec(rest);
  if (arrow) {
    const end = rest.indexOf(';');
    return end > 0 && ASSERTION_CALL.test(rest.slice(arrow[0].length, end));
  }
  const open = /^\s*\{/.exec(rest);
  if (!open) return false;
  const start = at + open[0].length - 1;
  let depth = 0;
  for (at = start; at < code.length; at++) {
    if (code[at] === '{') depth++;
    else if (code[at] === '}' && --depth === 0) return ASSERTION_CALL.test(code.slice(start + 1, at));
  }
  return false;
}

interface XmlNode { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string }

const decode = (text: string) => text.replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
    : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()]);

/** A small well-formedness-checking reader for one TRX file: elements, attributes, text and CDATA. */
function parseTrx(xml: string): XmlNode {
  const source = xml.replace(/^\uFEFF?\s*<\?xml[^?]*\?>/, '');
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/y;
  let at = 0;
  while (at < source.length) {
    token.lastIndex = at;
    const m = token.exec(source);
    if (!m) throw new Error(`unexpected TRX content at ${at}`);
    at = token.lastIndex;
    const [whole, cdata, closing, name, attrText, selfClosing, text] = m;
    const top = stack[stack.length - 1];
    if (cdata !== undefined) { top.text += cdata; continue; }
    if (whole.startsWith('<!--')) continue;
    if (text !== undefined) {
      if (top === root && text.trim()) throw new Error('text outside the TRX TestRun');
      top.text += decode(text);
      continue;
    }
    if (closing) {
      if (stack.length < 2 || top.name !== name) throw new Error(`unbalanced TRX </${name}>`);
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of attrText.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decode(a[2] ?? a[3]);
    const node: XmlNode = { name, attrs, children: [], text: '' };
    top.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1 || root.children.length !== 1 || root.children[0].name !== 'TestRun') throw new Error('malformed TRX report');
  return root.children[0];
}

const all = (node: XmlNode, name: string): XmlNode[] =>
  node.children.flatMap(c => [...(c.name === name ? [c] : []), ...all(c, name)]);

type Adapter = 'xunit' | 'nunit' | 'mstest';

function adapterOf(type: string): Adapter | null {
  const t = type.toLowerCase();
  if (t.startsWith('executor://xunit/')) return 'xunit';
  if (t.startsWith('executor://nunit3testexecutor')) return 'nunit';
  if (t.startsWith('executor://mstestadapter/')) return 'mstest';
  return null;
}

/** xunit and NUnit name any exception but their own assertion failures as `Full.TypeName : message`. */
const EXCEPTION_PREFIX = /^\s*((?:[A-Za-z_][\w`]*[.+])+[A-Za-z_][\w`]*) : /;
/** MSTest's assertion failures read `Assert.AreEqual failed. …`; an exception reads `Test method … threw exception:`. */
const MSTEST_ASSERTION = /^\s*(?:Assert|CollectionAssert|StringAssert)\.\w+ failed\./;
const MSTEST_EXCEPTION = /threw exception:\s*(?:\r?\n)?\s*((?:[A-Za-z_][\w`]*[.+])*[A-Za-z_][\w`]*):/;

/**
 * What one failed result records: its kind and, for an exception, its type. The message is never kept: an
 * assertion message quotes the actual and expected values, which can be any data the test touched.
 */
export function failureKind(adapter: Adapter | null, message: string): { assertion: boolean; failure: string } {
  if (adapter === 'mstest') {
    if (MSTEST_ASSERTION.test(message)) return { assertion: true, failure: 'AssertionError: MSTest assertion' };
    return { assertion: false, failure: `Error: ${MSTEST_EXCEPTION.exec(message)?.[1] ?? 'unknown'}` };
  }
  if (adapter === 'xunit' || adapter === 'nunit') {
    const exception = EXCEPTION_PREFIX.exec(message);
    if (exception) return { assertion: false, failure: `Error: ${exception[1]}` };
    if (!message.trim()) return { assertion: false, failure: 'Error: unknown' };
    return { assertion: true, failure: `AssertionError: ${adapter === 'xunit' ? 'xUnit' : 'NUnit'} assertion` };
  }
  return { assertion: false, failure: 'Error: unknown test adapter' };
}

interface DotnetCase {
  className: string;
  fullName: string;
  status: 'passed' | 'failed' | 'error' | 'skipped';
  failures: string[];
}

const COUNTERS = ['total', 'executed', 'passed', 'failed', 'error', 'timeout', 'aborted', 'inconclusive', 'notExecuted'] as const;

/** Cases of one TRX report, joined to their test definitions by testId. */
function casesOf(xml: string): { cases: DotnetCase[]; totals: Record<string, number> } {
  const run = parseTrx(xml);
  const definitions = new Map<string, { className: string; name: string; adapter: Adapter | null }>();
  for (const unit of all(run, 'UnitTest')) {
    const method = unit.children.find(c => c.name === 'TestMethod');
    if (!unit.attrs.id || !method) throw new Error('a TRX UnitTest has no id or TestMethod');
    definitions.set(unit.attrs.id, { className: method.attrs.className ?? '', name: method.attrs.name ?? '', adapter: adapterOf(method.attrs.adapterTypeName ?? '') });
  }
  const counters = all(run, 'Counters')[0];
  if (!counters) throw new Error('the TRX report has no Counters');
  const totals = Object.fromEntries(COUNTERS.map(k => {
    const n = Number(counters.attrs[k] ?? '0');
    if (!Number.isInteger(n) || n < 0) throw new Error(`invalid TRX counter ${k}`);
    return [k, n];
  }));
  const cases: DotnetCase[] = [];
  for (const result of all(run, 'UnitTestResult')) {
    // A data-driven test can nest its rows as InnerResults; each row is a result of its own.
    if (all(result, 'InnerResults').length) throw new Error(`${result.attrs.testName ?? ''} has inner results; parameterized rows are not supported`);
    const definition = definitions.get(result.attrs.testId ?? '');
    if (!definition) throw new Error(`TRX result ${result.attrs.testName ?? ''} has no test definition`);
    const [top, ...nested] = definition.className.split('+');
    const outcome = result.attrs.outcome ?? '';
    const message = all(result, 'Message')[0]?.text ?? '';
    let status: DotnetCase['status'];
    let failures: string[] = [];
    if (outcome === 'Passed') status = 'passed';
    else if (outcome === 'NotExecuted' || outcome === 'Inconclusive' || outcome === 'Skipped') status = 'skipped';
    else if (outcome === 'Failed') {
      const kind = failureKind(definition.adapter, message);
      status = kind.assertion ? 'failed' : 'error';
      failures = [kind.failure];
    } else {
      status = 'error';
      failures = [`Error: outcome ${outcome || 'missing'}`];
    }
    cases.push({ className: top, fullName: [...nested, definition.name].join(' > '), status, failures });
  }
  return { cases, totals };
}

const caseSchema = z.object({
  className: z.string(), fullName: z.string(),
  status: z.enum(['passed', 'failed', 'error', 'skipped']),
  failures: z.array(z.string().max(400)),
}).strict();
const reportSchema = z.object({
  reports: z.number().int().nonnegative(),
  error: z.string().max(2000).optional(),
  totals: z.record(z.string(), z.number().int()),
  cases: z.array(caseSchema),
}).strict();

/**
 * The receipt keeps only what the evidence rules read: per case its class, name, status and failure kind,
 * plus the run's counters. A TRX file carries failure messages, stack traces and captured output, so the
 * raw report never leaves the machine that ran it.
 */
export function summarizeTrx(xml: string | null): string {
  try {
    if (xml === null) throw new Error('no TRX report was written for this run');
    const { cases, totals } = casesOf(xml);
    return JSON.stringify({ reports: 1, totals, cases });
  } catch (error) {
    const message = (error as Error).message;
    return JSON.stringify({ reports: xml === null ? 0 : 1, error: message.length > 2000 ? `${message.slice(0, 2000)}… [truncated]` : message, totals: {}, cases: [] });
  }
}

/** CALC-001 becomes the token CALC_001, which a C# method name can carry. */
const idToken = (id: string) => new RegExp(`(?:^|[^A-Za-z0-9])${id.replace(/[^\w]/g, '_')}(?![0-9])`);

/** Evidence from a dotnet receipt's report: the same rules as Maven's, RED only from an assertion failure. */
export function dotnetEvidence(root: string, selection: TestSelection[], report: string, exitCode: number | null): Evidence {
  const reasons: string[] = [];
  const assertions: ExecutionReceipt['assertions'] = [];
  let green = false;
  let red = false;
  try {
    const { error, cases, totals } = reportSchema.parse(JSON.parse(report));
    if (error) throw new Error(error);
    const failedTotal = cases.filter(c => c.status === 'failed').length;
    const erroredTotal = cases.filter(c => c.status === 'error').length;
    if (totals.total !== cases.length || totals.passed !== cases.filter(c => c.status === 'passed').length ||
        (totals.failed ?? 0) + (totals.error ?? 0) + (totals.timeout ?? 0) + (totals.aborted ?? 0) !== failedTotal + erroredTotal) {
      reasons.push('Reporter assertion totals are inconsistent');
    }
    const identities: string[] = [];
    for (const selected of selection) {
      const source = readFileSync(selectedFile(root, selected.test), 'utf8');
      if (declaresPartialType(source)) {
        reasons.push(`${selected.test} declares a partial type, so Orca cannot bind its results to this file`);
        continue;
      }
      const classes = new Set(declaredClasses(source).map(c => c.split('+')[0]));
      const token = idToken(selected.id);
      const matches = cases.filter(c => classes.has(c.className))
        .filter(c => selected.assertion ? c.fullName === selected.assertion : token.test(c.fullName));
      if (matches.length !== 1) {
        reasons.push(`Expected exactly one executed assertion for ${selected.id}; found ${matches.length}`);
        continue;
      }
      const [match] = matches;
      identities.push(`${match.className}\0${match.fullName}`);
      if (match.status === 'passed' && !methodCallsAssertion(source, match.fullName.split(' > ').pop() ?? '')) {
        reasons.push(`${selected.id} passed but its test method calls no assertion Orca can see`);
      }
      // The adapters report that the method returned, not that an assertion ran, so a pass is method-pass evidence.
      assertions.push({ id: selected.id, test: selected.test, name: match.fullName, status: match.status, failures: match.failures,
        ...(match.status === 'passed' ? { evidence: 'method-pass' as const } : {}) });
    }
    if (new Set(identities).size !== identities.length) {
      reasons.push('An executed assertion was reused for multiple required IDs');
    }
    green = exitCode === 0 && failedTotal === 0 && erroredTotal === 0 && assertions.length === selection.length &&
      assertions.every(a => a.status === 'passed');
    const failed = assertions.filter(a => a.status === 'failed');
    red = exitCode === 1 && erroredTotal === 0 && assertions.length === selection.length &&
      assertions.every(a => a.status === 'passed' || a.status === 'failed') &&
      failed.length > 0 && failed.length === failedTotal &&
      failed.every(a => a.failures.length > 0 && a.failures.every(f => /^AssertionError\b/.test(f)));
    if (!green && !red) reasons.push('Required assertions did not establish GREEN or assertion-failure RED');
  } catch (error) {
    reasons.push(`Missing or invalid TRX report: ${(error as Error).message}`);
  }
  return { assertions, reasons, outcome: reasons.length === 0 ? green ? 'green' : red ? 'red' : 'inconclusive' : 'inconclusive' };
}

/** `--filter` text that runs every class the selected files declare, and their nested classes. */
export function dotnetFilter(classes: string[]): string {
  const escape = (text: string) => text.replace(/[\\()&|=!~]/g, '\\$&');
  return [...new Set(classes)].flatMap(c => [`FullyQualifiedName~${escape(c)}.`, `FullyQualifiedName~${escape(c)}+`]).join('|');
}

/** Runs the selected test classes through `dotnet test` (no shell) and builds a receipt like executeTests' Vitest path. */
export function executeDotnetTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.some(s => s.property)) throw new Error('property receipts are not supported for tdd.framework dotnet-test');
  const projects = [...new Set(selection.map(s => testProjectOf(root, s.test)))];
  if (projects.length !== 1) throw new Error(`dotnet-test runs one test project at a time; the selection spans ${projects.join(', ')}`);
  const partial = selection.filter(s => declaresPartialType(readFileSync(selectedFile(root, s.test), 'utf8'))).map(s => s.test);
  if (partial.length) throw new Error(`dotnet-test cannot bind results to one file: ${partial.join(', ')} declares a partial type`);
  const classes = selection.flatMap(s => declaredClasses(readFileSync(selectedFile(root, s.test), 'utf8')).filter(c => !c.includes('+')));
  if (classes.length === 0) throw new Error('the selected .cs files declare no class');
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const runner = { ...dotnetRunnerIdentity(root), node_version: process.version, framework: 'dotnet-test' as const };
  const entry = runner.entry;
  const source = sourceBinding(root);
  const temp = mkdtempSync(join(tmpdir(), 'orca-dotnet-'));
  const results = join(temp, 'results');
  const artifacts = join(temp, 'artifacts');
  const started_at = new Date().toISOString();
  try {
    // The query sees the same artifacts path the run will use, and the run is then pinned to the one framework it
    // found with --framework, so a condition that evaluates differently during the test build cannot add another.
    const frameworks = evaluatedFrameworks(execFileSync(entry, ['msbuild', projects[0], '-nologo', `-property:ArtifactsPath=${artifacts}`,
      '-getProperty:TargetFramework', '-getProperty:TargetFrameworks'],
    { cwd: root, encoding: 'utf8', env: dotnetEnv(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 }));
    if (frameworks.length !== 1) {
      throw new Error(`dotnet-test needs a test project that MSBuild evaluates to one target framework; ${projects[0]} evaluates to ${
        frameworks.length ? frameworks.join(', ') : 'none'}`);
    }
    // Build output goes to a temporary --artifacts-path, so the run writes no bin/ or obj/ into the project.
    const args = ['test', projects[0], '--nologo', '--framework', frameworks[0], '--artifacts-path', artifacts,
      '--results-directory', results, '--logger', `trx;LogFileName=${TRX_NAME}`, '--filter', dotnetFilter(classes)];
    const run = spawnSync(entry, args, { cwd: root, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024, env: dotnetEnv() });
    const trx = join(results, TRX_NAME);
    const report = summarizeTrx(existsSync(trx) ? readFileSync(trx, 'utf8') : null);
    const reasons: string[] = [];
    if (run.error) reasons.push(`Runner failed: ${run.error.message}`);
    // A second check after the run: more than one framework folder under the artifacts path means more than one ran.
    const output = join(artifacts, 'bin', basename(projects[0], '.csproj'));
    if (existsSync(output) && readdirSync(output).length > 1) reasons.push('The test project built for more than one target framework');
    const evidence = dotnetEvidence(root, selection, report, run.status);
    reasons.push(...evidence.reasons);
    if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(source) ||
        selection.some(s => hashBytes(readFileSync(selectedFile(root, s.test))) !== tests[s.test]) ||
        hashBytes(readFileSync(entry)) !== runner.sha256) {
      reasons.push('Execution inputs changed while the runner was running');
    }
    const tail = (text: string) => text.length > 64000 ? text.slice(-64000) : text;
    // The console repeats failure messages and whatever the tests print, so it stays out of the saved receipt.
    return withDiagnostics({ version: 1, outcome: reasons.length === 0 ? evidence.outcome : 'inconclusive',
      source, tests, runner, selection, command: { executable: entry, args, exit_code: run.status, stdout: '', stderr: '' },
      report, report_sha256: hashBytes(report),
      assertions: evidence.assertions, reasons, started_at, finished_at: new Date().toISOString() },
    { stdout: tail(run.stdout ?? ''), stderr: tail(run.stderr ?? '') });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
