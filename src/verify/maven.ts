import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { resolveMavenModule } from './maven-reactor.js';
import { kotlinTestClass } from './maven-kotlin.js';
import { hashBytes, selectedFile, sourceBinding, withDiagnostics, type ExecutionReceipt, type TestSelection } from './execution.js';

type Evidence = Pick<ExecutionReceipt, 'assertions' | 'reasons' | 'outcome'>;

export const MAVEN_FRAMEWORK = 'junit-maven';
const TEST_ROOT = 'src/test/java/';
const REPORTS = join('target', 'surefire-reports');

/**
 * The mvn launcher on PATH (or ORCA_MVN, which must be absolute), resolved to its real file.
 * Windows is refused: mvn.cmd cannot be started without a shell.
 */
export function mavenBinary(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') throw new Error('tdd.framework junit-maven is not supported on Windows yet (mvn.cmd needs a shell)');
  const given = process.env.ORCA_MVN;
  if (given !== undefined && !isAbsolute(given)) throw new Error('ORCA_MVN must be an absolute path');
  const candidates = given ? [given] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, 'mvn'));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return realpathSync(candidate);
  }
  throw new Error('mvn not found on PATH (set ORCA_MVN)');
}

/** The identity a Maven receipt binds: the launcher's real path and sha256, and `mvn --version` (Maven build, JDK, OS). */
export function mavenRunnerIdentity(): { entry: string; sha256: string; version: string } {
  const entry = mavenBinary();
  const version = execFileSync(entry, ['--version', '--batch-mode'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\n').map(l => l.trimEnd()).filter(Boolean).join('\n');
  return { entry, sha256: hashBytes(readFileSync(entry)), version };
}

/** demo/CalcTest.java under src/test/java/ is the class demo.CalcTest. Anything else is not a Maven test class. */
export function testClassOf(root: string, test: string): string {
  const module = resolveMavenModule(root, test);
  const file = selectedFile(root, test);
  const rel = relative(realpathSync(join(root, module)), file).split('\\').join('/');
  if (/^src\/test\/(?:kotlin|java)\/.+\.kt$/.test(rel)) return kotlinTestClass(readFileSync(file, 'utf8'));
  const match = /^src\/test\/java\/((?:[A-Za-z_$][\w$]*\/)*[A-Za-z_$][\w$]*)\.java$/.exec(rel);
  if (!match) throw new Error(`junit-maven test must be a .java file under ${TEST_ROOT}: ${test}`);
  return match[1].split('/').join('.');
}

interface XmlNode { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string }
const ELEMENTS = new Set(['testsuite', 'properties', 'property', 'testcase', 'failure', 'error', 'skipped',
  'system-out', 'system-err', 'flakyFailure', 'flakyError', 'rerunFailure', 'rerunError', 'stackTrace']);

const decode = (text: string) => text.replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
    : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()]);

/** A strict reader for one Surefire XML report: known elements, attributes, text and CDATA. Anything else throws. */
function parseSurefire(xml: string): XmlNode {
  const source = xml.replace(/^\uFEFF?\s*<\?xml[^?]*\?>/, '');
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>|([^<]+)/y;
  let at = 0;
  while (at < source.length) {
    token.lastIndex = at;
    const m = token.exec(source);
    if (!m) throw new Error(`unexpected Surefire report content at ${at}`);
    at = token.lastIndex;
    const [whole, cdata, closing, name, attrText, selfClosing, text] = m;
    const top = stack[stack.length - 1];
    if (cdata !== undefined) { top.text += cdata; continue; }
    if (whole.startsWith('<!--')) continue;
    if (text !== undefined) {
      if (top === root && text.trim()) throw new Error('text outside the Surefire testsuite');
      top.text += decode(text);
      continue;
    }
    if (!ELEMENTS.has(name)) throw new Error(`unknown Surefire element <${name}>`);
    if (closing) {
      if (stack.length < 2 || top.name !== name) throw new Error(`unbalanced Surefire </${name}>`);
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of attrText.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[a[1]] = decode(a[2]);
    const node: XmlNode = { name, attrs, children: [], text: '' };
    top.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1 || root.children.length !== 1 || root.children[0].name !== 'testsuite') throw new Error('malformed Surefire report');
  return root.children[0];
}

interface MavenCase {
  className: string;
  fullName: string;
  status: 'passed' | 'failed' | 'error' | 'skipped' | 'flaky';
  failures: string[];
}

const MESSAGE_LIMIT = 2000;
const bounded = (text: string) => text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}… [truncated]` : text;

const count = (value: string | undefined) => {
  const n = Number(value ?? '0');
  if (!Number.isInteger(n) || n < 0) throw new Error(`invalid Surefire count ${value}`);
  return n;
};

/** Cases of every report this run wrote; the nonce in each classname ties a case to this invocation. */
function casesOf(files: Record<string, string>, nonce: string): { cases: MavenCase[]; totals: Record<string, number> } {
  const cases: MavenCase[] = [];
  const totals = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  const suffix = `(${nonce})`;
  for (const xml of Object.values(files)) {
    const suite = parseSurefire(xml);
    totals.tests += count(suite.attrs.tests);
    totals.failures += count(suite.attrs.failures);
    totals.errors += count(suite.attrs.errors);
    totals.skipped += count(suite.attrs.skipped);
    // Surefire up to 3.5.2 puts the suffix on every testcase classname; later versions put it only on the suite name.
    const suiteTagged = (suite.attrs.name ?? '').endsWith(suffix);
    for (const node of suite.children) {
      if (node.name !== 'testcase') continue;
      const classname = node.attrs.classname ?? '';
      const caseTagged = classname.endsWith(suffix);
      // A classname tagged with another run's suffix never counts, whatever the suite says; a Java class name has no parentheses.
      const otherTag = !caseTagged && /\([^()]*\)$/.test(classname);
      if (otherTag || (!caseTagged && !suiteTagged)) throw new Error(`testcase ${node.attrs.name ?? ''} does not carry this run's report suffix`);
      const className = caseTagged ? classname.slice(0, -suffix.length) : classname;
      const kinds = node.children.map(c => c.name);
      const failure = node.children.find(c => c.name === 'failure' || c.name === 'error');
      const status: MavenCase['status'] = kinds.some(k => /^(flaky|rerun)/.test(k)) ? 'flaky'
        : kinds.includes('error') ? 'error' : kinds.includes('failure') ? 'failed' : kinds.includes('skipped') ? 'skipped' : 'passed';
      const nested = className.split('$').slice(1);
      const type = failure?.attrs.type ?? '';
      // A JUnit failure element only proves an assertion when its exception type is an assertion failure.
      // An IllegalStateException thrown by the test is an error path, never RED.
      const assertionFailure = failure?.name === 'failure' && /(?:^|\.)(?:AssertionError|AssertionFailedError|ComparisonFailure)$/.test(type);
      cases.push({
        className: className.split('$')[0],
        fullName: [...nested, node.attrs.name ?? ''].join(' > '),
        status,
        // Only the kind and the exception type: a failure message can quote any value the test touched.
        failures: failure ? [bounded(`${assertionFailure ? 'AssertionError' : 'Error'}: ${type || 'unknown'}`)] : [],
      });
    }
  }
  return { cases, totals };
}

/** Strip comments, string and char literals so brace matching and the assertion scan read only code. */
function codeOnly(source: string): string {
  return source.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    m => m.replace(/[^\n]/g, ' '));
}

const ASSERTION_CALL = /(?:^|[^\w$])(?:assert\w*|fail|verify|then)\s*\(/;

/**
 * JUnit counts no assertions, so a method body is read instead: the selected method must be declared once in
 * the selected file and its body must call an assert*, fail, verify or then helper. An assertion made only
 * inside another method is not seen, so that test stays inconclusive rather than GREEN.
 */
export function methodCallsAssertion(source: string, method: string): boolean {
  const code = codeOnly(source);
  const name = method.replace(/[^\w$]/g, '\\$&');
  // A Kotlin `fun` may be named with backticks (`works with spaces`); Java never is.
  // A backticked name is not wrapped in a backticked copy when it already contains backticks.
  const kotlinName = /^[A-Za-z_$][\w$]*$/.test(method) ? '' : '|' + String.fromCharCode(96) + name + String.fromCharCode(96);
  const declarations = [...code.matchAll(new RegExp(`(?:^|[^\\w$.])(?:void\\s+${name}|fun\\s+(?:${name}${kotlinName}))\\s*\\(`, 'g'))];
  if (declarations.length !== 1) return false;
  const declaration = declarations[0];
  let at = declaration.index! + declaration[0].length;
  let parentheses = 1;
  while (at < code.length && parentheses > 0) {
    if (code[at] === '(') parentheses++;
    else if (code[at] === ')') parentheses--;
    at++;
  }
  if (parentheses !== 0) return false;
  const body = /^(?:\s+throws\s+[\w$.]+(?:\s*,\s*[\w$.]+)*)?(?:\s*:\s*[\w?.<>]+)?\s*(?:=\s*\w+(?:\([^()]*\))?\s*)?\{/.exec(code.slice(at));
  if (!body) return false;
  at += body[0].length - 1;
  const start = at;
  let depth = 0;
  for (; at < code.length; at++) {
    if (code[at] === '{') depth++;
    else if (code[at] === '}' && --depth === 0) return ASSERTION_CALL.test(code.slice(start + 1, at));
  }
  return false;
}

/** CALC-001 becomes the token CALC_001, which a Java method name can carry. */
const idToken = (id: string) => id.replace(/[^\w$]/g, '_');

const caseSchema = z.object({
  className: z.string(), fullName: z.string(),
  status: z.enum(['passed', 'failed', 'error', 'skipped', 'flaky']),
  failures: z.array(z.string().max(MESSAGE_LIMIT + 40)),
}).strict();
const reportSchema = z.object({
  nonce: z.string().regex(/^orca[0-9a-f]{32}$/),
  module: z.string(),
  reports: z.number().int().nonnegative(),
  error: z.string().max(MESSAGE_LIMIT).optional(),
  totals: z.object({ tests: z.number().int(), failures: z.number().int(), errors: z.number().int(), skipped: z.number().int() }).strict(),
  cases: z.array(caseSchema),
}).strict();

/**
 * The receipt keeps only what the evidence rules read: per case its class, name, status and a bounded failure
 * line, plus the suite totals. Surefire XML can hold system properties, environment and captured test output,
 * so the raw reports never leave the machine that ran them.
 */
export function summarizeSurefire(files: Record<string, string>, nonce: string, module = '.'): string {
  const empty = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  const reports = Object.keys(files).length;
  try {
    if (reports === 0) throw new Error('no Surefire report was written for this run');
    const { cases, totals } = casesOf(files, nonce);
    return JSON.stringify({ nonce, module, reports, totals, cases });
  } catch (error) {
    return JSON.stringify({ nonce, module, reports, error: bounded((error as Error).message), totals: empty, cases: [] });
  }
}

/** Whether a summary's suite totals agree with the statuses of the cases it lists. */
function totalsAgree(cases: { status: string }[], totals: { tests: number; failures: number; errors: number; skipped: number }): boolean {
  const of = (status: string) => cases.filter(c => c.status === status).length;
  return totals.tests === cases.length && totals.failures === of('failed') && totals.errors === of('error') && totals.skipped === of('skipped');
}

/**
 * The verifier's own Surefire reading (strict parse, this run's suffix on every case, bounded failure lines) and
 * its totals check, as standalone JavaScript. The Maven mutation-probe wrapper is a plain script run by node, so
 * it cannot import this module; it embeds this text instead, so the probe and verification read a report alike.
 * Defines `summarizeSurefire(files, nonce, module)` and `totalsAgree(cases, totals)`.
 */
export function surefireReaderSource(): string {
  return [
    `const ELEMENTS = new Set(${JSON.stringify([...ELEMENTS])});`,
    `const decode = ${decode.toString()};`,
    `const MESSAGE_LIMIT = ${MESSAGE_LIMIT};`,
    `const bounded = ${bounded.toString()};`,
    `const count = ${count.toString()};`,
    parseSurefire.toString(),
    casesOf.toString(),
    summarizeSurefire.toString(),
    totalsAgree.toString(),
  ].join('\n');
}

/** Evidence from a Maven receipt's report; the same rules as Vitest's, with RED from a JUnit failure, never an error. */
export function mavenEvidence(root: string, selection: TestSelection[], report: string, exitCode: number | null): Evidence {
  const reasons: string[] = [];
  const assertions: ExecutionReceipt['assertions'] = [];
  let green = false;
  let red = false;
  try {
    const { error, cases, totals, module } = reportSchema.parse(JSON.parse(report));
    if (selection.some(s => resolveMavenModule(root, s.test) !== module)) throw new Error('Surefire report module does not match selection');
    if (error) throw new Error(error);
    const failedTotal = cases.filter(c => c.status === 'failed').length;
    const erroredTotal = cases.filter(c => c.status === 'error').length;
    if (!totalsAgree(cases, totals)) reasons.push('Reporter assertion totals are inconsistent');
    if (cases.some(c => c.status === 'flaky')) reasons.push('Surefire reran a flaky test; a rerun result is not evidence');
    for (const selected of selection) {
      const className = testClassOf(root, selected.test);
      const token = new RegExp(`(?:^|[^A-Za-z0-9])${idToken(selected.id).replace(/[$]/g, '\\$')}(?![0-9])`);
      const matches = cases.filter(c => c.className === className)
        .filter(c => selected.assertion ? c.fullName === selected.assertion : token.test(c.fullName));
      if (matches.length !== 1) {
        reasons.push(`Expected exactly one executed assertion for ${selected.id}; found ${matches.length}`);
        continue;
      }
      const [match] = matches;
      if (match.status === 'passed') {
        const method = match.fullName.split(' > ').pop() ?? '';
        if (!methodCallsAssertion(readFileSync(selectedFile(root, selected.test), 'utf8'), method)) {
          reasons.push(`${selected.id} passed but its test method calls no assertion Orca can see`);
        }
      }
      // JUnit reports that the method returned, not that an assertion ran, so a pass is method-pass evidence.
      assertions.push({ id: selected.id, test: selected.test, name: match.fullName, status: match.status, failures: match.failures,
        ...(match.status === 'passed' ? { evidence: 'method-pass' as const } : {}) });
    }
    if (new Set(assertions.map(a => `${testClassOf(root, a.test)}\0${a.name}`)).size !== assertions.length) {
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
    reasons.push(`Missing or invalid Surefire report: ${(error as Error).message}`);
  }
  return { assertions, reasons, outcome: reasons.length === 0 ? green ? 'green' : red ? 'red' : 'inconclusive' : 'inconclusive' };
}

/** Runs the selected JUnit classes through `mvn test` (no shell) and builds a receipt like executeTests' Vitest path. */
export function executeMavenTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.some(s => s.property)) throw new Error('property receipts are not supported for tdd.framework junit-maven');
  if (!existsSync(join(root, 'pom.xml'))) throw new Error('tdd.framework junit-maven needs a pom.xml at the project root');
  const modules = [...new Set(selection.map(s => resolveMavenModule(root, s.test)))];
  if (modules.length !== 1) throw new Error('Maven selection must belong to one module');
  const module = modules[0];
  const classes = [...new Set(selection.map(s => testClassOf(root, s.test)))];
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const runner = { ...mavenRunnerIdentity(), node_version: process.version, framework: 'junit-maven' as const };
  const entry = runner.entry;
  const source = sourceBinding(root);
  const nonce = `orca${randomUUID().replace(/-/g, '')}`;
  const moduleRoot = realpathSync(join(root, module));
  const reports = join(moduleRoot, REPORTS);
  const safeReports = () => {
    if (!existsSync(reports) || lstatSync(join(moduleRoot, 'target')).isSymbolicLink() || lstatSync(reports).isSymbolicLink()) return false;
    const rel = relative(moduleRoot, realpathSync(reports));
    return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
  };
  const ours = () => safeReports() ? readdirSync(reports).filter(f => f.startsWith('TEST-') && f.endsWith(`-${nonce}.xml`) && !lstatSync(join(reports, f)).isSymbolicLink() && statSync(join(reports, f)).isFile()).sort() : [];
  // Nested classes run with their outer class only when named; the $* pattern names them.
  const args = ['--batch-mode', '--no-transfer-progress', ...(module === '.' ? [] : ['-pl', module, '-am']), 'test', `-Dtest=${classes.flatMap(c => [c, `${c}$*`]).join(',')}`,
    `-Dsurefire.failIfNoSpecifiedTests=${module === '.' ? 'true' : 'false'}`, `-Dsurefire.reportNameSuffix=${nonce}`, '-DtrimStackTrace=false',
    '-Dsurefire.rerunFailingTestsCount=0', '-Dmaven.test.failure.ignore=false'];
  const started_at = new Date().toISOString();
  try {
    const run = spawnSync(entry, args, { cwd: root, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CI: 'true', MAVEN_ARGS: undefined } });
    const files = Object.fromEntries(ours().map(f => [f, readFileSync(join(reports, f), 'utf8')]));
    const report = summarizeSurefire(files, nonce, module);
    const reasons: string[] = [];
    if (run.error) reasons.push(`Runner failed: ${run.error.message}`);
    const evidence = mavenEvidence(root, selection, report, run.status);
    reasons.push(...evidence.reasons);
    if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(source) ||
        selection.some(s => hashBytes(readFileSync(selectedFile(root, s.test))) !== tests[s.test]) ||
        hashBytes(readFileSync(entry)) !== runner.sha256) {
      reasons.push('Execution inputs changed while the runner was running (is target/ ignored by git?)');
    }
    const tail = (text: string) => text.length > 64000 ? text.slice(-64000) : text;
    // Maven's console repeats failure messages and whatever the tests print, so it stays out of the saved receipt.
    return withDiagnostics({ version: 1, outcome: reasons.length === 0 ? evidence.outcome : 'inconclusive',
      source, tests, runner, selection, command: { executable: entry, args, exit_code: run.status, stdout: '', stderr: '' },
      report, report_sha256: hashBytes(report),
      assertions: evidence.assertions, reasons, started_at, finished_at: new Date().toISOString() },
    { stdout: tail(run.stdout ?? ''), stderr: tail(run.stderr ?? '') });
  } finally {
    for (const file of ours()) rmSync(join(reports, file), { force: true });
    for (const file of safeReports() ? readdirSync(reports).filter(f => f.endsWith(`-${nonce}.txt`)) : []) {
      rmSync(join(reports, file), { force: true });
    }
  }
}
