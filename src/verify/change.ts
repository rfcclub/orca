import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { compileContract } from '../contract/compile.js';
import { findUnacceptedProposed } from '../issue/proposed.js';
import { executeTests, frameworkOf, hashBytes, methodPassRefusal, selectedFile, sourceBinding, validateExecutionReceipt,
  type ExecutionReceipt, type TestSelection } from './execution.js';
import { replayTests } from './replay.js';
import { bunRunnerIdentity } from './bun.js';
import { pythonRunnerIdentity } from './python.js';
import { mavenRunnerIdentity, MAVEN_FRAMEWORK } from './maven.js';
import { dotnetRunnerIdentity, DOTNET_FRAMEWORK } from './dotnet.js';
import { godotRunnerIdentity, GODOT_FRAMEWORK } from './godot.js';
import { goRunnerIdentity, GO_FRAMEWORK } from './golang.js';
import { rustRunnerIdentity, RUST_FRAMEWORK } from './rust.js';
import { cppRunnerIdentity, CPP_FRAMEWORK } from './cpp.js';
import { type SpecSourceBinding } from './spec-source.js';

/**
 * Derive requirements from current files rather than a cached assertion list. The rules live in the
 * contract compiler, shared with `orca check-contract`; verify stops at the first problem that
 * blocks it, worded as before.
 */
export function readTestContract(root: string, changeDir: string, _name: string) {
  const compiled = compileContract(root, changeDir, _name, { network: true });
  if (compiled.blocking !== undefined) throw new Error(compiled.blocking);
  const { inputs, spec_source: specSource } = compiled.result;
  return { mandatory: compiled.mandatory, inputs, bookkeepingPassing: compiled.bookkeepingPassing, specSource,
    selection: compiled.selection };
}

const receiptSchema = z.object({
  version: z.literal(1), mode: z.literal('executable'), change: z.string(),
  passed: z.literal(true), execution_verified: z.literal(true),
  inputs: z.record(z.string(), z.string().nullable()),
  execution: z.unknown(),
  spec_source: z.object({ source: z.string(), sha256: z.string() }).optional(),
  replay: z.object({
    passed: z.literal(true), base_revision: z.string().regex(/^[a-f0-9]{40,64}$/),
    setup: z.object({ harness: z.record(z.string(), z.string()) }),
  }).nullable(),
});

/** Cached flags are insufficient: validate freshness and execute the current contract again. */
export function checkChangeEvidence(root: string, changeDir: string, name: string, opts: { execute?: boolean; specSource?: SpecSourceBinding } = {}): { valid: boolean; reasons: string[] } {
  try {
    const receipt = receiptSchema.parse(JSON.parse(readFileSync(join(changeDir, '.orca-verify.json'), 'utf8')));
    const current = readTestContract(root, changeDir, name);
    if (opts.specSource && (current.specSource?.source !== opts.specSource.source ||
        current.specSource.sha256 !== opts.specSource.sha256)) {
      throw new Error('The approved spec binding changed before verification');
    }
    const execution = receipt.execution as ExecutionReceipt;
    if (current.specSource && (!receipt.replay ||
        JSON.stringify(current.specSource) !== JSON.stringify(receipt.spec_source))) {
      throw new Error('Lightweight spec source verification receipt is stale or lacks RED/GREEN replay');
    }
    if (receipt.spec_source && !current.specSource) throw new Error('Approved spec source was removed');
    const refusal = methodPassRefusal(root, execution);
    if (refusal) throw new Error(refusal);
    if (receipt.change !== name || !validateExecutionReceipt(root, execution) || execution.outcome !== 'green' ||
        JSON.stringify(current.inputs) !== JSON.stringify(receipt.inputs) ||
        JSON.stringify(current.selection) !== JSON.stringify(execution.selection) ||
        JSON.stringify(sourceBinding(root)) !== JSON.stringify(execution.source) ||
        current.selection.some(s => execution.tests[s.test] !== hashBytes(readFileSync(selectedFile(root, s.test))))) {
      throw new Error('Executable verification receipt is stale or invalid');
    }
    if (execution.runner.framework === 'bun') {
      const bun = bunRunnerIdentity();
      if (frameworkOf(root) !== 'bun' || bun.entry !== execution.runner.entry || bun.sha256 !== execution.runner.sha256 ||
          bun.version !== execution.runner.version || process.version !== execution.runner.node_version) throw new Error('Runner binding changed');
    } else if (execution.runner.framework === 'python-unittest') {
      const python = pythonRunnerIdentity();
      if (frameworkOf(root) !== 'python-unittest' || python.entry !== execution.runner.entry ||
          python.sha256 !== execution.runner.sha256 || python.version !== execution.runner.version ||
          process.version !== execution.runner.node_version) throw new Error('Runner binding changed');
    } else if (execution.runner.framework === MAVEN_FRAMEWORK || execution.runner.framework === GO_FRAMEWORK ||
               execution.runner.framework === RUST_FRAMEWORK || execution.runner.framework === DOTNET_FRAMEWORK ||
               execution.runner.framework === CPP_FRAMEWORK || execution.runner.framework === GODOT_FRAMEWORK) {
      const framework = execution.runner.framework;
      const identity = framework === MAVEN_FRAMEWORK ? mavenRunnerIdentity() : framework === GO_FRAMEWORK ? goRunnerIdentity()
        : framework === RUST_FRAMEWORK ? rustRunnerIdentity(root) : framework === DOTNET_FRAMEWORK ? dotnetRunnerIdentity(root)
        : framework === CPP_FRAMEWORK ? cppRunnerIdentity() : godotRunnerIdentity(root, execution.selection);
      if (frameworkOf(root) !== framework || identity.entry !== execution.runner.entry || identity.sha256 !== execution.runner.sha256 ||
          identity.version !== execution.runner.version || process.version !== execution.runner.node_version) throw new Error('Runner binding changed');
    } else {
      const packagePath = createRequire(join(root, 'package.json')).resolve('vitest/package.json');
      const runner = realpathSync(join(dirname(packagePath), 'vitest.mjs'));
      if (runner !== execution.runner.entry || hashBytes(readFileSync(runner)) !== execution.runner.sha256 ||
          JSON.parse(readFileSync(packagePath, 'utf8')).version !== execution.runner.version ||
          process.version !== execution.runner.node_version) throw new Error('Runner binding changed');
    }
    const intent = join(changeDir, 'intent.md');
    if (existsSync(intent) && findUnacceptedProposed(readFileSync(intent, 'utf8')).length) throw new Error('Unaccepted proposed intent criteria');
    if (receipt.replay && opts.execute !== false) {
      const harness = Object.entries(receipt.replay.setup.harness);
      if (harness.some(([path, hash]) => hashBytes(readFileSync(selectedFile(root, path))) !== hash)) {
        throw new Error('Replay harness changed');
      }
      const replay = replayTests(root, receipt.replay.base_revision, current.selection, harness.map(([path]) => path));
      if (!replay.passed) throw new Error(`Replay failed: ${replay.reasons.join('; ')}`);
    } else if (!receipt.replay && opts.execute !== false) {
      const rerun = executeTests(root, current.selection);
      if (rerun.outcome !== 'green') throw new Error(`Execution did not establish GREEN: ${rerun.reasons.join('; ')}`);
    }
    const after = readTestContract(root, changeDir, name);
    if (JSON.stringify(after.inputs) !== JSON.stringify(current.inputs) ||
        JSON.stringify(after.specSource) !== JSON.stringify(current.specSource)) {
      throw new Error('Verification input changed during acceptance execution');
    }
    return { valid: true, reasons: [] };
  } catch (error) {
    return { valid: false, reasons: [(error as Error).message] };
  }
}
