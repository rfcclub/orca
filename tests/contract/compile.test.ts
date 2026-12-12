import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileContract, serializeContract } from '../../src/contract/compile.js';
import { readTestContract } from '../../src/verify/change.js';
import { cmdCheckContract } from '../../src/cli/commands/check-contract.js';

const roots: string[] = [];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function project(name = 'demo') {
  const root = mkdtempSync(join(tmpdir(), 'orca-contract-'));
  roots.push(root);
  const change = join(root, 'orca', 'changes', name);
  mkdirSync(change, { recursive: true });
  const write = (rel: string, text: string) => {
    const path = join(root, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  const compile = (opts = {}) => compileContract(root, change, name, opts);
  return { root, change, write, compile, name };
}

const property = (title: string, extra = '') => [
  `#### Property: ${title}`,
  '- **FOR ALL** items: valid inputs',
  '- **THEN** the order is kept',
  '- **RUNS** 100',
  extra,
].filter(Boolean).join('\n');

const standardSpec = [
  '# Demo', '', '## Purpose', 'Demo.', '', '## Requirements', '',
  '### Requirement: Sorting', 'The system SHALL sort.', '',
  '#### Scenario: Empty list', '- **WHEN** the list is empty', '- **THEN** result = []', '',
  property('stable order'), '',
  '### Requirement: Logging', 'The system MAY log.', '',
  '#### Scenario: Debug line', '- **WHEN** debug is on', '- **THEN** a line is written', '',
].join('\n');

const trace = (entries: string) => `scenarios:\n${entries}`;

it('lists Standard scenarios and properties with ids, strengths, spans and default selections', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', standardSpec);
  p.write('gen.ts', 'export const g = 1;\n');
  p.write('orca/changes/demo/.traceability.yaml', trace('  - scenario: sorting-stable-order\n    test: tests/p.test.ts\n    generators: [gen.ts]\n'));
  p.write('tests/p.test.ts', '');
  p.write('tests/demo/demo/sorting-empty-list.test.ts', '');
  const { result } = p.compile();
  expect(result.workflow).toBe('standard');
  expect(result.contract_valid).toBe(true);
  expect(result.execution).toBe('NOT_RUN');
  expect(result.obligations.map(o => [o.kind, o.id, o.strength, o.mandatory, o.source.line])).toEqual([
    ['scenario', 'sorting-empty-list', 'SHALL', true, 11],
    ['property', 'sorting-stable-order', 'SHALL', true, 15],
    ['scenario', 'logging-debug-line', 'MAY', false, 23],
  ]);
  const [empty, stable, debug] = result.obligations;
  expect(empty.selection).toEqual({ test: 'tests/demo/demo/sorting-empty-list.test.ts', mapping: 'default' });
  expect(stable.selection).toEqual({ test: 'tests/p.test.ts', mapping: 'explicit' });
  expect(stable.property).toMatchObject({ runs: 100, generators: ['gen.ts'], corpus: 'orca/corpus/sorting-stable-order.json' });
  expect(empty.then).toEqual(['result = []']);
  expect(debug.selection).toBeUndefined();
});

it('reports several independent problems in one pass, not just the first', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', [
    '# Demo', '## Purpose', 'x', '## Requirements', '',
    '### Requirement: A', 'The system SHALL do A.', '',
    '#### Scenario: One', '- **WHEN** x', '- **THEN** y = 1', '',
    '#### Scenario: One', '- **WHEN** x', '- **THEN** y = 2', '',
    '#### Property: broken', '- **FOR ALL** x: ints', '- **THEN** ok', '- **RUNS** 0', '',
    property('unmapped'), '',
  ].join('\n'));
  const { result, blocking } = p.compile();
  const codes = result.diagnostics.map(d => d.code);
  expect(codes).toContain('ORCA_DUPLICATE_ID');
  expect(codes).toContain('ORCA_PROPERTY_RUNS_INVALID');
  expect(codes).toContain('ORCA_PROPERTY_GENERATOR_MAPPING_MISSING');
  expect(codes.filter(c => c === 'ORCA_DUPLICATE_ID')).toHaveLength(1);
  const dup = result.diagnostics.find(d => d.code === 'ORCA_DUPLICATE_ID')!;
  expect(dup.location).toEqual({ file: 'orca/changes/demo/spec.md', line: 13 });
  expect(dup.related).toEqual([{ file: 'orca/changes/demo/spec.md', line: 9 }]);
  expect(result.contract_valid).toBe(false);
  expect(blocking).toMatch(/^Invalid spec: /);
});

it('reads Lightweight criteria with line numbers and reports malformed and duplicate lines', () => {
  const p = project();
  const spec = ['# Fix', '', '## Acceptance Criteria', '- AC-1: WHEN a THEN b', '- AC-2 broken line', '- AC-1: WHEN c THEN d', ''].join('\n');
  p.write('orca/changes/demo/spec.md', spec);
  p.write('orca/changes/demo/intent.md', `# Intent\n\n## Intent Approval\nStatus: APPROVED\nSpec Source: local:spec.md\nSpec SHA-256: ${'0'.repeat(64)}\n`);
  const { result } = p.compile();
  expect(result.workflow).toBe('lightweight');
  expect(result.obligations.map(o => [o.kind, o.id, o.source.line])).toEqual([['criterion', 'AC-1', 4]]);
  const by = (code: string) => result.diagnostics.find(d => d.code === code)!;
  expect(by('ORCA_CRITERION_MALFORMED').location).toEqual({ file: 'orca/changes/demo/spec.md', line: 5 });
  expect(by('ORCA_DUPLICATE_ID')).toMatchObject({ obligation_id: 'AC-1', location: { line: 6 }, related: [{ line: 4 }] });
  expect(by('ORCA_SOURCE_DIGEST_MISMATCH').observed).toEqual({ sha256: expect.any(String) });
  expect(by('ORCA_CRITERION_MAPPING_MISSING').obligation_id).toBe('AC-1');
});

it('treats a draft Lightweight intent as an inventory that authorizes nothing, while verify still refuses it', () => {
  const p = project();
  const spec = '# Fix\n\n## Acceptance Criteria\n- AC-1: WHEN a THEN b\n';
  p.write('orca/changes/demo/spec.md', spec);
  p.write('orca/changes/demo/intent.md', '# Intent\n\n## Intent Approval\nStatus: DRAFT\nSpec Source: local:spec.md\n');
  p.write('orca/changes/demo/.traceability.yaml', trace('  - scenario: AC-1\n    test: tests/a.test.ts\n'));
  p.write('tests/a.test.ts', '');
  const { result } = p.compile();
  expect(result.status.approval).toBe('draft');
  expect(result.contract_valid).toBe(true);
  expect(result.diagnostics.map(d => [d.code, d.severity])).toEqual([['ORCA_APPROVAL_DRAFT', 'info']]);
  expect(result.spec_source).toBeUndefined();
  expect(() => readTestContract(p.root, p.change, p.name)).toThrow('Lightweight spec source needs an approved intent');
});

it('verifies an approved Lightweight contract with the same selection verify executes', () => {
  const p = project();
  const spec = '# Fix\n\n## Acceptance Criteria\n- AC-1: WHEN a THEN b\n';
  p.write('orca/changes/demo/spec.md', spec);
  p.write('orca/changes/demo/intent.md', `# Intent\n\n## Intent Approval\nStatus: APPROVED\nSpec Source: local:spec.md\nSpec SHA-256: ${hash(spec)}\n`);
  p.write('orca/changes/demo/.traceability.yaml', trace('  - scenario: AC-1\n    test: tests/a.test.ts\n    status: passing\n'));
  p.write('tests/a.test.ts', '');
  const { result } = p.compile();
  expect(result.contract_valid).toBe(true);
  expect(result.spec_source).toEqual({ source: 'local:spec.md', sha256: hash(spec) });
  const verify = readTestContract(p.root, p.change, p.name);
  expect(verify.selection).toEqual([{ id: 'AC-1', test: 'tests/a.test.ts' }]);
  expect(verify.bookkeepingPassing).toEqual(['AC-1']);
  expect(result.obligations[0].selection).toEqual({ test: 'tests/a.test.ts', mapping: 'explicit' });
});

it('reports a malformed binding as one global error', () => {
  const p = project();
  p.write('orca/changes/demo/intent.md', '# Intent\n\n## Intent Approval\nStatus: APPROVED\nSpec Source: local:spec.md\nSpec SHA-256: x\n');
  const { result, blocking } = p.compile();
  expect(result.diagnostics.map(d => d.code)).toEqual(['ORCA_SOURCE_BINDING_INVALID']);
  expect(result).toMatchObject({ workflow: 'lightweight', obligations: [], status: { approval: 'invalid' } });
  expect(blocking).toBe('Spec SHA-256 must be the approved 64-character lowercase digest');
});

it('refuses an approved binding with a blank or unknown source, as verify does', () => {
  const p = project();
  for (const source of ['', 'gitlab:owner/repo#1']) {
    p.write('orca/changes/demo/intent.md', `# Intent\n\n## Intent Approval\nStatus: APPROVED\nSpec Source: ${source}\nSpec SHA-256: ${'0'.repeat(64)}\n`);
    const { result, blocking } = p.compile();
    expect(result.diagnostics.map(d => d.code)).toEqual(['ORCA_SOURCE_BINDING_INVALID']);
    expect(blocking).toBe('Spec Source must be local:spec.md or github:owner/repo#number');
    expect(() => readTestContract(p.root, p.change, p.name)).toThrow('Spec Source must be local:spec.md or github:owner/repo#number');
  }
});

it('reports a selected test file that does not exist, explicit or by convention', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', standardSpec.replace(property('stable order'), '') + [
    '### Requirement: Paging', 'The system MUST page.', '', '#### Scenario: Next', '- **WHEN** x', '- **THEN** y = 1', '',
  ].join('\n'));
  p.write('orca/changes/demo/.traceability.yaml', trace('  - scenario: paging-next\n    test: tests/missing.test.ts\n'));
  const { result, blocking } = p.compile();
  const missing = result.diagnostics.filter(d => d.code === 'ORCA_TEST_FILE_UNREADABLE');
  expect(missing.map(d => [d.obligation_id, d.observed])).toEqual([
    ['sorting-empty-list', { test: 'tests/demo/demo/sorting-empty-list.test.ts', mapping: 'default' }],
    ['paging-next', { test: 'tests/missing.test.ts', mapping: 'explicit' }],
  ]);
  expect(result.status.mapping).toBe('invalid');
  expect(blocking).toBeUndefined();
  p.write('orca/changes/demo/.traceability.yaml', trace('  - scenario: paging-next\n    test: ../outside.test.ts\n'));
  writeFileSync(join(p.root, '..', 'outside.test.ts'), '');
  try {
    expect(p.compile().result.diagnostics.find(d => d.obligation_id === 'paging-next')?.message).toMatch(/escapes project/);
  } finally {
    rmSync(join(p.root, '..', 'outside.test.ts'), { force: true });
  }
});

it('keeps both records when two spec files reuse an id across strengths, and binds the test to the required one', () => {
  const p = project();
  const one = (strength: string) => ['# S', '## Purpose', 'x', '## Requirements', '',
    '### Requirement: A', `The system ${strength} do A.`, '', '#### Scenario: One', '- **WHEN** x', '- **THEN** y = 1', ''].join('\n');
  p.write('orca/changes/demo/specs/first/spec.md', one('SHOULD'));
  p.write('orca/changes/demo/specs/second/spec.md', one('MUST'));
  p.write('tests/demo/second/a-one.test.ts', '');
  const { result, selection } = p.compile();
  expect(result.obligations.map(o => [o.strength, o.source.file, o.selection?.test])).toEqual([
    ['SHOULD', 'orca/changes/demo/specs/first/spec.md', undefined],
    ['MUST', 'orca/changes/demo/specs/second/spec.md', 'tests/demo/second/a-one.test.ts'],
  ]);
  expect(result.diagnostics.map(d => [d.code, d.location?.file])).toEqual([['ORCA_DUPLICATE_ID', 'orca/changes/demo/specs/second/spec.md']]);
  expect(selection).toEqual([{ id: 'a-one', test: 'tests/demo/second/a-one.test.ts' }]);
});

it('does not read a GitHub source without --resolve-github', () => {
  const p = project();
  p.write('orca/changes/demo/intent.md', `# Intent\n\n## Intent Approval\nStatus: APPROVED\nSpec Source: github:owner/repo#1\nSpec SHA-256: ${'0'.repeat(64)}\n`);
  const { result } = p.compile();
  expect(result.diagnostics.map(d => d.code)).toEqual(['ORCA_SOURCE_UNRESOLVED']);
  expect(result.status.structure).toBe('invalid');
  expect(result.contract_valid).toBe(false);
});

it('flags a heading inside a code fence without changing what verify reads', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', [
    '# Demo', '## Purpose', 'x', '## Requirements', '',
    '### Requirement: A', 'The system SHALL do A.', '',
    '#### Scenario: Real', '- **WHEN** x', '- **THEN** y = 1', '',
    '```md', '#### Scenario: Example', '- **WHEN** x', '- **THEN** y = 2', '```', '',
  ].join('\n'));
  const { result, blocking, mandatory } = p.compile();
  const literal = result.diagnostics.find(d => d.code === 'ORCA_BLOCK_IN_LITERAL')!;
  expect(literal).toMatchObject({ severity: 'error', obligation_id: 'a-example', location: { line: 14 } });
  expect(result.contract_valid).toBe(false);
  expect(blocking).toBeUndefined();
  expect(mandatory).toEqual(['a-real', 'a-example']);
});

it('rejects an unsupported spec schema as invalid while verify keeps only warning', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', 'schema_version: 2\n' + standardSpec.replace(property('stable order'), ''));
  const { result } = p.compile();
  expect(result.diagnostics.find(d => d.code === 'ORCA_SPEC_SCHEMA_UNSUPPORTED')).toMatchObject({
    severity: 'error', observed: { schema_version: 2 }, repair_kind: 'FIX_SCHEMA_VERSION' });
  expect(result.contract_valid).toBe(false);
  expect(() => readTestContract(p.root, p.change, p.name)).not.toThrow();
});

it('warns about a mapping for an unknown id and never counts it', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', standardSpec.replace(property('stable order'), ''));
  p.write('orca/changes/demo/.traceability.yaml', trace('  - scenario: sorting-empty-lst\n    test: tests/x.test.ts\n'));
  p.write('tests/demo/demo/sorting-empty-list.test.ts', '');
  const { result, selection } = p.compile();
  expect(result.diagnostics.map(d => [d.code, d.severity])).toEqual([['ORCA_MAPPING_UNKNOWN_ID', 'warning']]);
  expect(result.contract_valid).toBe(true);
  expect(selection).toEqual([{ id: 'sorting-empty-list', test: 'tests/demo/demo/sorting-empty-list.test.ts' }]);
});

it('keeps the messages verify has always thrown', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', standardSpec);
  expect(() => readTestContract(p.root, p.change, p.name)).toThrow('Property needs generator source mappings: sorting-stable-order');
  rmSync(join(p.change, 'spec.md'));
  expect(() => readTestContract(p.root, p.change, p.name)).toThrow('No spec.md found');
});

it('writes nothing, and its output is deterministic and follows the input bytes', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', standardSpec.replace(property('stable order'), ''));
  const snapshot = () => readdirSync(p.root, { recursive: true }).map(f => `${f}:${statSync(join(p.root, String(f))).mtimeMs}`).sort();
  const before = snapshot();
  const first = serializeContract(p.compile().result);
  expect(serializeContract(p.compile().result)).toBe(first);
  expect(snapshot()).toEqual(before);
  expect(first).not.toContain('selectionRaw');
  const specDigest = JSON.parse(first).inputs['orca/changes/demo/spec.md'];
  expect(specDigest).toBe(hash(readFileSync(join(p.change, 'spec.md'), 'utf8')));
  p.write('orca/changes/demo/spec.md', standardSpec.replace(property('stable order'), '') + '\n');
  expect(JSON.parse(serializeContract(p.compile().result)).inputs['orca/changes/demo/spec.md']).not.toBe(specDigest);
});

it('prints JSON from the CLI and exits 1 on an error-severity diagnostic', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', standardSpec.replace(property('stable order'), ''));
  p.write('tests/demo/demo/sorting-empty-list.test.ts', '');
  const cwd = process.cwd();
  process.chdir(p.root);
  try {
    const out: string[] = [];
    expect(cmdCheckContract('demo', { json: true, log: s => out.push(s) })).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({ change: 'demo', contract_valid: true, execution: 'NOT_RUN' });
    const text: string[] = [];
    expect(cmdCheckContract('demo', { log: s => text.push(s) })).toBe(0);
    expect(text[0]).toContain('A valid contract is not a test run');
    p.write('orca/changes/demo/spec.md', 'schema_version: 9\n' + standardSpec);
    expect(cmdCheckContract('demo', { json: true, log: () => {} })).toBe(1);
    expect(cmdCheckContract('missing', { log: () => {} })).toBe(1);
  } finally {
    process.chdir(cwd);
  }
});

it('reads CRLF spec headings with their lines, as verify does', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', standardSpec.split('\n').join('\r\n'));
  p.write('gen.ts', 'export const g = 1;\n');
  p.write('orca/changes/demo/.traceability.yaml', trace('  - scenario: sorting-stable-order\n    test: tests/p.test.ts\n    generators: [gen.ts]\n'));
  p.write('tests/p.test.ts', '');
  p.write('tests/demo/demo/sorting-empty-list.test.ts', '');
  const { result } = p.compile();
  expect(result.contract_valid, JSON.stringify(result.diagnostics)).toBe(true);
  expect(result.obligations.filter(o => o.mandatory).map(o => [o.id, o.source.line])).toEqual([
    ['sorting-empty-list', 11],
    ['sorting-stable-order', 15],
  ]);
});

it('reports a property mapping problem once, not again as an unmapped property', () => {
  for (const entry of ['  - scenario: sorting-stable-order\n    test: tests/p.test.ts\n',
    '  - scenario: sorting-stable-order\n    test: tests/p.test.ts\n    generators: [missing.ts]\n']) {
    const p = project();
    p.write('orca/changes/demo/spec.md', standardSpec);
    p.write('orca/changes/demo/.traceability.yaml', trace(entry));
    p.write('tests/p.test.ts', '');
    p.write('tests/demo/demo/sorting-empty-list.test.ts', '');
    const { result } = p.compile();
    const codes = result.diagnostics.filter(d => d.obligation_id === 'sorting-stable-order').map(d => d.code);
    expect(codes, JSON.stringify(result.diagnostics)).toHaveLength(1);
    expect(codes[0]).toMatch(/^ORCA_PROPERTY_GENERATOR_(MAPPING_MISSING|UNREADABLE)$/);
  }
});

it('reports a Lightweight criterion without a test once', () => {
  const p = project();
  const spec = ['# Fix', '', '## Acceptance Criteria', '- AC-1: WHEN a THEN b', ''].join('\n');
  p.write('orca/changes/demo/spec.md', spec);
  p.write('orca/changes/demo/intent.md', `# Intent\n\n## Intent Approval\nStatus: APPROVED\nSpec Source: local:spec.md\nSpec SHA-256: ${hash(spec)}\n`);
  p.write('orca/changes/demo/.traceability.yaml', trace('  - scenario: AC-1\n'));
  const { result } = p.compile();
  expect(result.diagnostics.filter(d => d.code === 'ORCA_CRITERION_MAPPING_MISSING'), JSON.stringify(result.diagnostics)).toHaveLength(1);
});

it('reports an unreadable mapping file as a diagnostic instead of throwing', () => {
  const p = project();
  p.write('orca/changes/demo/spec.md', standardSpec);
  mkdirSync(join(p.change, '.traceability.yaml'));
  const { result } = p.compile();
  expect(result.contract_valid).toBe(false);
  expect(result.diagnostics.filter(d => d.code === 'ORCA_MAPPING_FILE_INVALID')).toHaveLength(1);
});
