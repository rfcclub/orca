import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { hashBytes, selectedFile, sourceBinding, type ExecutionReceipt, type TestSelection } from './execution.js';

type Evidence = Pick<ExecutionReceipt, 'assertions' | 'reasons' | 'outcome'>;

/**
 * Select python3 without invoking a shell; an explicit override must be absolute.
 * The path is returned as found, not resolved: a venv's python3 is a symlink to the base interpreter,
 * and starting the resolved file would lose the venv's pyvenv.cfg and its packages.
 */
export function pythonBinary(): string {
  const given = process.env.ORCA_PYTHON;
  if (given !== undefined && !isAbsolute(given)) throw new Error('ORCA_PYTHON must be an absolute path');
  const candidates = given ? [given] : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, 'python3'));
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      if (statSync(real).isFile()) { accessSync(real, constants.X_OK); return candidate; }
    } catch { /* Try the next PATH entry. */ }
  }
  throw new Error('python3 binary not found on PATH (set ORCA_PYTHON)');
}

/**
 * The launch path, the bytes of the interpreter it resolves to, and the version with sys.prefix,
 * so a receipt from one venv is not accepted for another venv on the same base interpreter.
 */
export function pythonRunnerIdentity(): { entry: string; sha256: string; version: string } {
  const entry = pythonBinary();
  const out = execFileSync(entry, ['-I', '-c', 'import sys; print("Python " + sys.version.split()[0]); print("prefix=" + sys.prefix)'],
    { encoding: 'utf8', timeout: 10000 }).trim();
  const minor = /^Python 3\.(\d+)\./.exec(out);
  // pycache_prefix, which keeps the project's own bytecode caches out of the run, arrived in Python 3.8.
  if (!minor || Number(minor[1]) < 8) throw new Error('python-unittest requires Python 3.8 or newer');
  return { entry, sha256: hashBytes(readFileSync(realpathSync(entry))), version: out };
}

// The runner never counts helpers called in setup or teardown. Replacing a helper, fail,
// failureException or the test dispatch makes the case unverified, even if it returns normally.
// The report is separate from stdout/stderr so ordinary test output is not parsed as evidence.
const runnerSource = String.raw`
import importlib.util
import json
import os
import sys
import unittest

root, output, paths, cache = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), sys.argv[4]

# Checked before any project module is imported: without the empty cache prefix the run could load
# stale bytecode instead of the hashed source, so the result would not be evidence for that source.
if sys.version_info < (3, 8) or os.path.realpath(getattr(sys, 'pycache_prefix', None) or '') != os.path.realpath(cache):
    with open(output, 'w', encoding='utf-8') as file:
        json.dump({'version': 1, 'success': False, 'cases': [],
                   'errors': ['unsupported interpreter: Python 3.8+ with the isolated pycache_prefix is required']}, file)
    sys.exit(1)
sys.path[0:0] = list(dict.fromkeys([os.path.dirname(os.path.join(root, path)) for path in paths] + [root]))
helper_names = (
    'assertEqual', 'assertNotEqual', 'assertTrue', 'assertFalse', 'assertIs', 'assertIsNot',
    'assertIsNone', 'assertIsNotNone', 'assertIn', 'assertNotIn', 'assertIsInstance',
    'assertNotIsInstance', 'assertGreater', 'assertGreaterEqual', 'assertLess', 'assertLessEqual',
    'assertAlmostEqual', 'assertNotAlmostEqual', 'assertRegex', 'assertNotRegex',
    'assertCountEqual', 'assertSequenceEqual', 'assertListEqual', 'assertTupleEqual',
    'assertSetEqual', 'assertDictEqual', 'assertMultiLineEqual', 'assertRaises',
    'assertRaisesRegex', 'assertWarns', 'assertWarnsRegex', 'fail',
)
wrapped = {}
context_arities = {'assertRaises': 1, 'assertRaisesRegex': 2, 'assertWarns': 1, 'assertWarnsRegex': 2}
for name in helper_names:
    original = getattr(unittest.TestCase, name)
    def make_wrapper(method, helper_name):
        def wrapper(self, *args, **kwargs):
            active = getattr(self, '_orca_in_method', False)
            if active:
                self._orca_assertions += 1
                # Constructing a context does not establish that it was entered or exited.
                if helper_name in context_arities and len(args) <= context_arities[helper_name]:
                    self._orca_context_unverified = True
            try:
                return method(self, *args, **kwargs)
            except AssertionError as error:
                if active:
                    # Keep the exception itself: an id() can be reused once a swallowed one is freed.
                    self._orca_failed_assertions.append(error)
                raise
        return wrapper
    wrapped[name] = make_wrapper(original, name)
    setattr(unittest.TestCase, name, wrapped[name])

original_call = unittest.TestCase._callTestMethod
def call_method(self, method):
    self._orca_in_method = True
    try:
        return original_call(self, method)
    finally:
        self._orca_in_method = False
        self._orca_method_finished = True
unittest.TestCase._callTestMethod = call_method

def flatten(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from flatten(item)
        else:
            yield item

metadata = {}
tests = []
errors = []
for index, path in enumerate(paths):
    try:
        spec = importlib.util.spec_from_file_location('_orca_unittest_' + str(index), os.path.join(root, path))
        if spec is None or spec.loader is None:
            raise RuntimeError('not a Python source module')
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        for test in flatten(unittest.defaultTestLoader.loadTestsFromModule(module)):
            cls = type(test)
            method_name = getattr(test, '_testMethodName', '')
            method = getattr(cls, method_name, None)
            metadata[id(test)] = {
                'file': path, 'name': cls.__name__ + '.' + method_name,
                'doc': getattr(method, '__doc__', None) or '',
            }
            tests.append(test)
    except Exception as error:
        errors.append(type(error).__name__ + ': ' + str(error))

class Result(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.cases = []
        self.events = {}

    def startTest(self, test):
        super().startTest(test)
        test._orca_in_method = False
        test._orca_assertions = 0
        test._orca_failed_assertions = []
        test._orca_method_finished = False
        test._orca_subtest_failed = False
        test._orca_context_unverified = False
        cls = type(test)
        test._orca_trusted = (
            isinstance(test, unittest.TestCase)
            and cls._callTestMethod is call_method
            and cls.run is unittest.TestCase.run
            and cls.__call__ is unittest.TestCase.__call__
            and cls.failureException is AssertionError
            and all(getattr(cls, name, None) is wrapped[name] for name in helper_names)
        )
        self.events[id(test)] = []

    def addSuccess(self, test):
        super().addSuccess(test)
        self.events[id(test)].append(('passed', ''))

    def addFailure(self, test, err):
        super().addFailure(test, err)
        observed = any(e is err[1] for e in test._orca_failed_assertions)
        status = 'failed' if observed and test._orca_trusted else 'unverified'
        self.events[id(test)].append((status, 'AssertionError: ' + str(err[1]) if status == 'failed' else ''))

    def addError(self, test, err):
        super().addError(test, err)
        events = self.events.get(id(test))
        if events is None:
            errors.append('fixture error: ' + type(err[1]).__name__ + ': ' + str(err[1]))
        else:
            events.append(('unverified', ''))

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        parent = getattr(test, 'test_case', test)
        events = self.events.get(id(parent))
        if events is None:
            errors.append('fixture skipped: ' + str(reason))
        else:
            events.append(('skipped', ''))

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.events[id(test)].append(('unverified', ''))

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self.events[id(test)].append(('unverified', ''))

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            test._orca_subtest_failed = True
            observed = any(e is err[1] for e in test._orca_failed_assertions)
            status = 'failed' if observed and test._orca_trusted else 'unverified'
            message = 'AssertionError: ' + str(err[1]) if status == 'failed' else ''
            self.events[id(test)].append((status, message))

    def stopTest(self, test):
        events = self.events.pop(id(test))
        kinds = [kind for kind, _ in events]
        failures = [message for kind, message in events if kind == 'failed']
        failed = bool(test._orca_subtest_failed or any(t is test for t, _ in self.errors + self.failures)
                      or any(t is test for t in self.unexpectedSuccesses))
        if 'skipped' in kinds and len(kinds) == 1:
            status = 'skipped'
        elif ('unverified' in kinds or not kinds or not test._orca_trusted
              or test._orca_context_unverified or not test._orca_method_finished):
            status = 'unverified'
        elif 'failed' in kinds:
            status = 'failed'
        elif (kinds == ['passed'] and test._orca_assertions > 0
              and not test._orca_failed_assertions):
            status = 'passed'
        else:
            status = 'unverified'
        self.cases.append({**metadata[id(test)], 'status': status, 'failed': failed,
                           'calls': test._orca_assertions, 'failures': failures})
        super().stopTest(test)

result = Result()
unittest.TestSuite(tests).run(result)
success = result.wasSuccessful() and not errors
with open(output, 'w', encoding='utf-8') as file:
    json.dump({'version': 1, 'success': success, 'errors': errors, 'cases': result.cases}, file)
sys.exit(0 if success else 1)
`;

const caseSchema = z.object({
  file: z.string().min(1), name: z.string().min(1), doc: z.string(),
  status: z.enum(['passed', 'failed', 'skipped', 'unverified']), failed: z.boolean(),
  calls: z.number().int().nonnegative(), failures: z.array(z.string()),
}).strict();
const reportSchema = z.object({ version: z.literal(1), success: z.boolean(),
  errors: z.array(z.string()), cases: z.array(caseSchema) }).strict();

/** Validate the structured report both when executing and when checking a receipt. */
export function pythonEvidence(root: string, selection: TestSelection[], report: string, exitCode: number | null): Evidence {
  const assertions: ExecutionReceipt['assertions'] = [];
  const reasons: string[] = [];
  let green = false;
  let red = false;
  try {
    const data = reportSchema.parse(JSON.parse(report));
    if (data.success !== (data.errors.length === 0 && data.cases.every(c => !c.failed)) ||
        exitCode !== (data.success ? 0 : 1)) reasons.push('Python result and exit status are inconsistent');
    if (data.errors.length) reasons.push(`Python collection or fixture error: ${data.errors.join('; ')}`);
    for (const c of data.cases) {
      if ((c.status === 'passed' && (c.failed || c.calls === 0 || c.failures.length > 0)) ||
          (c.status === 'failed' && (!c.failed || c.calls === 0 || c.failures.length === 0)) ||
          (c.status === 'skipped' && c.failed)) reasons.push('Python case report is inconsistent');
    }
    const matched: z.infer<typeof caseSchema>[] = [];
    for (const selected of selection) {
      const file = selectedFile(root, selected.test);
      const matches = data.cases.filter(c => selectedFile(root, c.file) === file)
        .filter(c => selected.assertion ? c.name === selected.assertion : c.doc.includes(`[${selected.id}]`));
      if (matches.length !== 1) { reasons.push(`Expected exactly one executed assertion for ${selected.id}; found ${matches.length}`); continue; }
      const c = matches[0];
      matched.push(c);
      assertions.push({ id: selected.id, test: selected.test, name: c.name, status: c.status, failures: c.failures });
    }
    if (new Set(matched.map(c => `${selectedFile(root, c.file)}\0${c.name}`)).size !== matched.length) {
      reasons.push('An executed assertion was reused for multiple required IDs');
    }
    green = data.success && matched.length === selection.length && matched.every(c => c.status === 'passed');
    const failed = matched.filter(c => c.status === 'failed');
    red = !data.success && matched.length === selection.length && failed.length > 0 &&
      matched.every(c => c.status === 'passed' || c.status === 'failed') &&
      data.cases.filter(c => c.failed).length === failed.length &&
      failed.every(c => c.failures.every(f => /^AssertionError\b/.test(f)));
    if (!green && !red) reasons.push('Required assertions did not establish GREEN or assertion-failure RED');
  } catch (error) {
    reasons.push(`Missing or invalid Python unittest report: ${(error as Error).message}`);
  }
  return { assertions, reasons, outcome: reasons.length === 0 ? green ? 'green' : red ? 'red' : 'inconclusive' : 'inconclusive' };
}

/** Execute real unittest methods in a separate Python process and bind the result. */
export function executePythonTests(root: string, selection: TestSelection[]): ExecutionReceipt {
  if (selection.some(s => s.property)) throw new Error('property receipts are not supported for tdd.framework python-unittest');
  const tests = Object.fromEntries(selection.map(s => [s.test, hashBytes(readFileSync(selectedFile(root, s.test)))]));
  const runner = { ...pythonRunnerIdentity(), node_version: process.version, framework: 'python-unittest' as const };
  const source = sourceBinding(root);
  const base = realpathSync(root);
  const temp = mkdtempSync(join(tmpdir(), 'orca-python-unittest-'));
  const script = join(temp, 'runner.py');
  const output = join(temp, 'report.json');
  writeFileSync(script, runnerSource, { mode: 0o600 });
  const files = [...new Set(selection.map(s => relative(base, selectedFile(root, s.test))))];
  // -B only stops writes; an empty pycache_prefix stops Python reading the project's own bytecode caches,
  // so the source that was hashed is the source that runs.
  const cache = join(temp, 'pycache');
  const args = ['-I', '-B', '-X', `pycache_prefix=${cache}`, script, base, output, JSON.stringify(files), cache];
  const started_at = new Date().toISOString();
  try {
    const run = spawnSync(runner.entry, args, { cwd: root, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });
    const report = existsSync(output) ? readFileSync(output, 'utf8') : '';
    const evidence = pythonEvidence(root, selection, report, run.status);
    const reasons = [...evidence.reasons];
    if (run.error) reasons.push(`Runner failed: ${run.error.message}`);
    try {
      if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(source) ||
          selection.some(s => hashBytes(readFileSync(selectedFile(root, s.test))) !== tests[s.test]) ||
          hashBytes(readFileSync(realpathSync(runner.entry))) !== runner.sha256) reasons.push('Execution inputs changed while the runner was running');
    } catch { reasons.push('Execution inputs changed while the runner was running'); }
    return { version: 1, outcome: reasons.length === 0 ? evidence.outcome : 'inconclusive',
      source, tests, runner, selection, command: { executable: runner.entry, args, exit_code: run.status,
        stdout: run.stdout ?? '', stderr: run.stderr ?? '' }, report, report_sha256: hashBytes(report),
      assertions: evidence.assertions, reasons, started_at, finished_at: new Date().toISOString() };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
