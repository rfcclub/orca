import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { executeTests, frameworkOf, hashBytes, selectedFile, sourceBinding, type ExecutionReceipt, type TestSelection } from './execution.js';
import { corpusPath } from '../property/corpus-path.js';
import { MAVEN_FRAMEWORK } from './maven.js';
import { resolveMavenModule } from './maven-reactor.js';
import { DOTNET_FRAMEWORK } from './dotnet.js';
import { GO_FRAMEWORK } from './golang.js';
import { RUST_FRAMEWORK } from './rust.js';
import { CPP_FRAMEWORK } from './cpp.js';
import { GODOT_FRAMEWORK } from './godot.js';

export interface ReplayReceipt {
  version: 1;
  passed: boolean;
  base_revision: string;
  base: ExecutionReceipt;
  head: ExecutionReceipt;
  setup: { kind: 'current-dependency-link'; dependency_root: string; lockfiles: Record<string, string | null>; harness: Record<string, string>;
    property_inputs: Record<string, string | null> };
  reasons: string[];
}

function overlayFile(checkout: string, path: string, bytes: Buffer): void {
  const base = realpathSync(checkout);
  const destination = resolve(base, path);
  const rel = relative(base, destination);
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error(`Unsafe replay overlay: ${path}`);
  for (let current = destination; current !== base; current = dirname(current)) {
    let link = false;
    try { link = lstatSync(current).isSymbolicLink(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (link) throw new Error(`Replay overlay follows a base symlink: ${path}`);
  }
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, bytes);
}

/** Base is isolated; the actual caller tree (including dirty source) is executed directly. */
export function replayTests(root: string, base: string, selection: TestSelection[], harnessPaths: string[] = []): ReplayReceipt {
  root = realpathSync(root);
  if (frameworkOf(root) === 'python-unittest') {
    throw new Error('Base/head replay is unsupported for tdd.framework python-unittest');
  }
  const git = (args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const revision = git(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).trim();
  const tests = selection.map(s => ({ path: relative(root, selectedFile(root, s.test)), bytes: readFileSync(selectedFile(root, s.test)) }));
  const baseSelection = selection.map((s, index) => ({ ...s, test: tests[index].path }));
  const propertyInputs = [...new Set(selection.flatMap(s => s.property ? [...s.property.generators, s.property.corpus] : []))]
    .map(path => {
      const corpus = selection.some(s => s.property?.corpus === path);
      const file = corpus ? corpusPath(root, path) : selectedFile(root, path);
      return { path, bytes: existsSync(file) ? readFileSync(file) : null };
    });
  // Maven, Go, Cargo and dotnet resolve dependencies from their own caches, CMake from the system, and a Godot
  // project carries its addons, so the base needs no node_modules link.
  const framework = frameworkOf(root);
  const maven = framework === MAVEN_FRAMEWORK;
  const go = framework === GO_FRAMEWORK;
  const rust = framework === RUST_FRAMEWORK;
  const dotnet = framework === DOTNET_FRAMEWORK;
  const cpp = framework === CPP_FRAMEWORK;
  const godot = framework === GODOT_FRAMEWORK;
  const node = !maven && !go && !rust && !dotnet && !cpp && !godot;
  const modules = maven ? [...new Set(selection.map(s => resolveMavenModule(root, s.test)))] : [];
  if (maven && modules.length !== 1) throw new Error('Maven selection must belong to one module');
  const harness = [...new Set(harnessPaths)].map(path => {
    const file = selectedFile(root, path);
    const canonical = relative(root, file);
    if (maven) {
      for (let current = resolve(root, path); current !== root && current.startsWith(`${root}/`); current = dirname(current)) {
        if (lstatSync(current).isSymbolicLink()) throw new Error(`Replay harness follows a symlink: ${path}`);
      }
    }
    const mavenTest = maven && canonical.startsWith(`${modules[0] === '.' ? '' : `${modules[0]}/`}src/test/`);
    if (maven ? !mavenTest : !/^(tests|test|__tests__)\//.test(canonical) &&
        !(go && (/_test\.go$/.test(canonical) || /(^|\/)testdata\//.test(canonical))) &&
        !(godot && /(^|\/)tests?\//.test(canonical)) &&
        !/^(vitest|vite)\.config\.[cm]?[jt]s$/.test(canonical) &&
        !/^tsconfig(?:\.[\w-]+)?\.json$/.test(canonical)) throw new Error(`Replay harness must be test-only: ${path}`);
    return { path: canonical, bytes: readFileSync(file) };
  });
  const dependency_root = maven ? 'maven-local-repository' : go ? 'go-module-cache' : rust ? 'cargo-registry' : dotnet ? 'nuget-package-cache'
    : cpp ? 'cmake-system-packages'
    : godot ? 'godot-project-addons'
    : realpathSync(join(root, 'node_modules'));
  const lockfiles = Object.fromEntries(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
    .map(path => [path, existsSync(join(root, path)) ? hashBytes(readFileSync(join(root, path))) : null]));
  const head = executeTests(root, selection);
  const temporary = mkdtempSync(join(tmpdir(), 'orca-replay-'));
  const checkout = join(temporary, 'base');
  let added = false;
  let receipt: ReplayReceipt | null = null;
  try {
    git(['worktree', 'add', '--detach', checkout, revision]);
    added = true;
    for (const test of [...tests, ...harness]) {
      overlayFile(checkout, test.path, test.bytes);
    }
    // The base runs with the head's runner choice: a base commit without the head's
    // tdd.framework config would otherwise run a Bun project's tests under Vitest.
    for (const config of ['openspec/config.yaml', 'orca/config.yaml']) {
      if (existsSync(join(root, config))) overlayFile(checkout, config, readFileSync(join(root, config)));
      else rmSync(join(checkout, config), { force: true });
    }
    for (const input of propertyInputs) {
      if (input.bytes) overlayFile(checkout, input.path, input.bytes);
      else {
        const file = corpusPath(checkout, input.path);
        if (existsSync(file)) rmSync(file);
      }
    }
    if (node) {
      rmSync(join(checkout, 'node_modules'), { recursive: true, force: true });
      symlinkSync(dependency_root, join(checkout, 'node_modules'), 'dir');
    }
    let moduleError = '';
    if (maven) {
      try {
        if (baseSelection.some(s => resolveMavenModule(checkout, s.test) !== modules[0])) throw new Error('module differs');
      } catch (error) { moduleError = `Base Maven module unavailable or invalid: ${(error as Error).message}`; }
    }
    const now = new Date().toISOString();
    const baseline: ExecutionReceipt = moduleError ? {
      version: 1, outcome: 'inconclusive', source: sourceBinding(checkout),
      tests: Object.fromEntries(tests.map(test => [test.path, hashBytes(test.bytes)])),
      runner: head.runner, selection: baseSelection,
      command: { executable: '', args: [], exit_code: null, stdout: '', stderr: '' },
      report: '', report_sha256: hashBytes(''), assertions: [], reasons: [moduleError], started_at: now, finished_at: now,
    } : executeTests(checkout, baseSelection);
    const reasons: string[] = [];
    if (moduleError) reasons.push(moduleError);
    if (frameworkOf(checkout) !== frameworkOf(root)) reasons.push('Base/head test framework differs');
    if (head.outcome !== 'green') reasons.push('Current source did not establish GREEN');
    if (baseline.outcome !== 'red') reasons.push('Base did not establish assertion-failure RED; setup failure is inconclusive');
    if (selection.some((s, index) => baseline.tests[baseSelection[index].test] !== head.tests[s.test])) reasons.push('Base/head regression test bytes differ');
    if (baseline.runner.sha256 !== head.runner.sha256 || baseline.runner.version !== head.runner.version) reasons.push('Base/head runner differs');
    if (JSON.stringify(sourceBinding(root)) !== JSON.stringify(head.source)) reasons.push('Caller source changed during replay');
    if (harness.some(h => hashBytes(readFileSync(selectedFile(root, h.path))) !== hashBytes(h.bytes))) reasons.push('Harness changed during replay');
    if (propertyInputs.some(input => {
      const path = resolve(root, input.path);
      const current = existsSync(path) ? hashBytes(readFileSync(path)) : null;
      return current !== (input.bytes ? hashBytes(input.bytes) : null);
    })) reasons.push('Property generator/corpus changed during replay');
    receipt = { version: 1, passed: reasons.length === 0, base_revision: revision, base: baseline, head,
      setup: { kind: 'current-dependency-link', dependency_root, lockfiles,
        harness: Object.fromEntries(harness.map(h => [h.path, hashBytes(h.bytes)])),
        property_inputs: Object.fromEntries(propertyInputs.map(input => [input.path, input.bytes ? hashBytes(input.bytes) : null])) }, reasons };
    return receipt;
  } finally {
    if (added) {
      try {
        git(['worktree', 'remove', '--force', checkout]);
        rmSync(temporary, { recursive: true, force: true });
      } catch (error) {
        if (!receipt) throw error;
        receipt.passed = false;
        receipt.reasons.push(`Temporary checkout cleanup failed: ${(error as Error).message}`);
      }
    } else rmSync(temporary, { recursive: true, force: true });
  }
}
