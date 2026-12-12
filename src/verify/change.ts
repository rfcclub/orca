import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { findChangeSpecFiles } from '../cli/utils.js';
import { parseSpec } from '../spec/parser.js';
import { validateSpec } from '../spec/validator.js';
import type { Property } from '../spec/parser.js';
import { corpusPath } from '../property/corpus-path.js';
import { findUnacceptedProposed } from '../issue/proposed.js';
import { executeTests, frameworkOf, hashBytes, methodPassRefusal, selectedFile, sourceBinding, validateExecutionReceipt,
  type ExecutionReceipt, type TestSelection } from './execution.js';
import { replayTests } from './replay.js';
import { bunRunnerIdentity } from './bun.js';
import { pythonRunnerIdentity } from './python.js';
import { mavenRunnerIdentity, MAVEN_FRAMEWORK } from './maven.js';
import { goRunnerIdentity, GO_FRAMEWORK } from './golang.js';
import { rustRunnerIdentity, RUST_FRAMEWORK } from './rust.js';
import { cppRunnerIdentity, CPP_FRAMEWORK } from './cpp.js';
import { readApprovedSpecSource, type SpecSourceBinding } from './spec-source.js';

const mappingSchema = z.object({
  scenario: z.string().min(1), test: z.string().min(1).optional(),
  assertion: z.string().min(1).optional(), status: z.string().optional(),
  generators: z.array(z.string().min(1)).nonempty().optional(), corpus: z.string().min(1).optional(),
});

/** Derive requirements from current files rather than a cached assertion list. */
export function readTestContract(root: string, changeDir: string, name: string) {
  const intent = join(changeDir, 'intent.md');
  const intentBytes = existsSync(intent) ? readFileSync(intent) : null;
  const selected = readApprovedSpecSource(changeDir, intentBytes?.toString('utf8') ?? '');
  const specFiles = selected ? [] : findChangeSpecFiles(changeDir, name);
  if (!selected && !specFiles.length) throw new Error('No spec.md found');
  const mandatory: string[] = [...(selected?.ids ?? [])];
  const specSource = selected ? { source: selected.source, sha256: selected.sha256 } : undefined;
  const defaults: Record<string, string> = {};
  const properties = new Map<string, Property>();
  const inputs: Record<string, string | null> = {};
  for (const specFile of specFiles) {
    const text = readFileSync(specFile, 'utf8');
    inputs[relative(root, specFile)] = hashBytes(text);
    const validation = validateSpec(text);
    if (!validation.valid) throw new Error(`Invalid spec: ${validation.errors.join('; ')}`);
    for (const req of parseSpec(text).requirements) {
      if (req.strength !== 'SHALL' && req.strength !== 'MUST') continue;
      for (const sc of req.scenarios) {
        if (mandatory.includes(sc.id)) throw new Error(`Duplicate required scenario ID: ${sc.id}`);
        mandatory.push(sc.id);
        defaults[sc.id] = `tests/${name}/${basename(dirname(specFile))}/${sc.id}.test.ts`;
      }
      for (const property of req.properties ?? []) {
        if (mandatory.includes(property.id)) throw new Error(`Duplicate required scenario/property ID: ${property.id}`);
        mandatory.push(property.id);
        properties.set(property.id, property);
        defaults[property.id] = `tests/${name}/${basename(dirname(specFile))}/${property.id}.test.ts`;
      }
    }
  }
  const mappings = new Map<string, TestSelection>();
  const bookkeepingPassing: string[] = [];
  const trace = join(changeDir, '.traceability.yaml');
  inputs[relative(root, trace)] = existsSync(trace) ? hashBytes(readFileSync(trace)) : null;
  if (existsSync(trace)) {
    const data = z.object({ scenarios: z.array(z.unknown()).optional(), mappings: z.array(z.unknown()).optional() })
      .parse(parseYaml(readFileSync(trace, 'utf8')));
    const entries = data.scenarios ?? data.mappings;
    if (!entries) throw new Error('Traceability needs a scenarios or mappings array');
    for (const raw of entries) {
      const entry = mappingSchema.parse(raw);
      if (!mandatory.includes(entry.scenario)) continue;
      if (mappings.has(entry.scenario)) throw new Error(`Duplicate mapping: ${entry.scenario}`);
      if (specSource && !entry.test) throw new Error(`Lightweight criterion needs an explicit test mapping: ${entry.scenario}`);
      if (specSource && (entry.generators || entry.corpus)) throw new Error('Property mappings require the full workflow');
      const selected: TestSelection = { id: entry.scenario, test: entry.test ?? defaults[entry.scenario],
        ...(entry.assertion ? { assertion: entry.assertion } : {}) };
      const property = properties.get(entry.scenario);
      if (property) {
        if (!entry.generators) throw new Error(`Property needs generator source mappings: ${entry.scenario}`);
        const corpus = entry.corpus ?? `orca/corpus/${entry.scenario}.json`;
        corpusPath(root, corpus);
        for (const generator of entry.generators) inputs[generator] = hashBytes(readFileSync(selectedFile(root, generator)));
        inputs[corpus] = existsSync(resolve(root, corpus)) ? hashBytes(readFileSync(selectedFile(root, corpus))) : null;
        selected.property = { runs: property.runs!, maxDiscardRatio: property.maxDiscardRatio ?? 0,
          coverage: property.coverage, generators: [...new Set(entry.generators)], corpus };
      }
      mappings.set(entry.scenario, selected);
      if (entry.status === 'passing') bookkeepingPassing.push(entry.scenario);
    }
  }
  inputs[relative(root, intent)] = intentBytes ? hashBytes(intentBytes) : null;
  if (selected) for (const id of mandatory) if (!mappings.has(id)) {
    throw new Error(`Lightweight criterion needs an explicit test mapping: ${id}`);
  }
  for (const id of properties.keys()) if (!mappings.has(id)) throw new Error(`Property needs generator source mappings: ${id}`);
  return { mandatory, inputs, bookkeepingPassing, specSource,
    selection: mandatory.map(id => mappings.get(id) ?? { id, test: defaults[id] }) };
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
        execution.runner.framework === RUST_FRAMEWORK || execution.runner.framework === CPP_FRAMEWORK) {
      const framework = execution.runner.framework;
      const identity = framework === MAVEN_FRAMEWORK ? mavenRunnerIdentity() : framework === GO_FRAMEWORK ? goRunnerIdentity()
        : framework === RUST_FRAMEWORK ? rustRunnerIdentity(root) : cppRunnerIdentity();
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
