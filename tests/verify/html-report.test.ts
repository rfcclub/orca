import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { stringify as toYaml } from 'yaml';
import { buildVerificationReportData, renderVerificationHtml } from '../../src/verify/html-report.js';

const CLI = resolve('dist/cli/index.js');
const dirs: string[] = [];
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeProject(changeName = 'demo') {
  const root = mkdtempSync(join(tmpdir(), 'orca-html-report-'));
  dirs.push(root);
  const change = join(root, 'orca', 'changes', changeName);
  const specDir = join(change, 'specs', 'sample');
  mkdirSync(specDir, { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  // Use a filename that does not match the capability/change name so unmapped scenarios stay unmapped.
  writeFileSync(join(root, 'tests', 'custom.test.ts'), 'export const ok = true;\n');
  // A second test file keeps the unmapped scenario from falling back to a single-file default mapping.
  writeFileSync(join(root, 'tests', 'other.test.ts'), 'export const other = true;\n');
  writeFileSync(join(change, 'intent.md'), '# Intent\n\n## Intent Approval\nStatus: APPROVED\n');
  writeFileSync(join(specDir, 'spec.md'), [
    '### Requirement: Mixed outcomes',
    'The system SHALL handle mixed outcomes.',
    '',
    '#### Scenario: passes',
    '- **WHEN** valid input arrives',
    '- **THEN** it succeeds',
    '',
    '#### Scenario: fails',
    '- **WHEN** invalid input arrives',
    '- **THEN** it fails',
    '',
    '#### Scenario: skips',
    '- **WHEN** skipped',
    '- **THEN** marked skipped',
    '',
    '#### Scenario: method-only',
    '- **WHEN** runner reports method pass only',
    '- **THEN** stays unverified',
    '',
    '#### Scenario: unmapped',
    '- **WHEN** no test mapping exists',
    '- **THEN** shows missing mapping',
    '',
  ].join('\n'));
  writeFileSync(join(change, '.traceability.yaml'), toYaml({
    scenarios: [
      { scenario: 'mixed-outcomes-passes', test: 'tests/custom.test.ts', assertion: '[passes] works' },
      { scenario: 'mixed-outcomes-fails', test: 'tests/custom.test.ts', assertion: '[fails] breaks' },
      { scenario: 'mixed-outcomes-skips', test: 'tests/other.test.ts', assertion: '[skips] skip' },
      { scenario: 'mixed-outcomes-method-only', test: 'tests/custom.test.ts', assertion: '[method-only] m' },
    ],
  }));
  return { root, change, specDir, testFile: join(root, 'tests', 'custom.test.ts') };
}

function writeExecutableReceipt(root: string, change: string, name: string, assertions: any[], over: Record<string, unknown> = {}) {
  const data = buildVerificationReportData(root, change, name, { skipGitCheck: true });
  const selection = data.obligations
    .filter(o => o.mappedTest)
    .map(o => ({ id: o.id, test: o.mappedTest!, ...(o.mappedAssertion ? { assertion: o.mappedAssertion } : {}) }));
  const tests: Record<string, string> = {};
  for (const s of selection) tests[s.test] = sha(readFileSync(join(root, s.test)));
  const receipt = {
    version: 1,
    mode: 'executable',
    change: name,
    passed: assertions.every(a => a.status === 'passed'),
    execution_verified: true,
    execution: {
      version: 1,
      outcome: assertions.some(a => a.status === 'failed') ? 'red' : 'green',
      source: { head: '0123456789abcdef0123456789abcdef01234567', diff_sha256: 'a'.repeat(64), tree_sha256: 'b'.repeat(64) },
      tests,
      runner: { entry: '/usr/bin/vitest', sha256: 'c'.repeat(64), version: '4.1.10', node_version: 'v22.0.0' },
      selection,
      command: { executable: 'vitest', args: ['run'], exit_code: 1, stdout: 'RAW_SECRET_LOG_LINE stdout', stderr: 'RAW_SECRET_LOG_LINE stderr' },
      report: '{}',
      report_sha256: 'd'.repeat(64),
      assertions,
      reasons: [],
      started_at: '2026-12-24T00:00:00Z',
      finished_at: '2026-12-24T00:00:01Z',
    },
    ...over,
  };
  writeFileSync(join(change, '.orca-verify.json'), JSON.stringify(receipt, null, 2));
}

describe('offline HTML verification report (#95)', () => {
  it('distinguishes executed pass, failure, skipped, unverified method-pass, and missing mapping without raw logs or external assets', () => {
    const p = makeProject();
    writeExecutableReceipt(p.root, p.change, 'demo', [
      { id: 'mixed-outcomes-passes', test: 'tests/custom.test.ts', name: '[passes] works', status: 'passed', failures: [] },
      { id: 'mixed-outcomes-fails', test: 'tests/custom.test.ts', name: '[fails] breaks', status: 'failed', failures: ['RAW_SECRET_LOG_LINE failure stack'] },
      { id: 'mixed-outcomes-skips', test: 'tests/other.test.ts', name: '[skips] skip', status: 'skipped', failures: [] },
      { id: 'mixed-outcomes-method-only', test: 'tests/custom.test.ts', name: '[method-only] m', status: 'passed', failures: [], evidence: 'method-pass' },
    ]);
    const verdictDir = join(p.change, '.harness', 'gate-verdicts');
    mkdirSync(verdictDir, { recursive: true });
    writeFileSync(join(verdictDir, '1000.json'), JSON.stringify({
      verdict: 'REVISE',
      trust_score: 75,
      risk_level: 'HIGH',
      blocking_issues: [{ rule_id: 'TW201', type: 'evidence', severity: 'HIGH', evidence: 'Missing independent check' }],
      advisory_notes: ['Advisory note one'],
    }));

    const data = buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true, generatedAt: '2026-12-24T01:00:00Z' });
    expect(data.receiptState).toBe('executable');
    expect(data.revision).toBe('0123456789abcdef0123456789abcdef01234567');
    expect(data.summary).toEqual({
      total: 5,
      mandatory: 5,
      passed: 1,
      failed: 1,
      missing_mapping: 1,
      skipped: 1,
      unverified: 1,
      stale: 0,
      coverage_only: 0,
    });
    expect(data.seal?.verdict).toBe('REVISE');
    expect(data.seal?.blocking_issues[0]?.rule_id).toBe('TW201');

    const html = renderVerificationHtml(data);
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain('TW201');
    expect(html).toContain('Advisory note one');
    expect(html).not.toContain('RAW_SECRET_LOG_LINE');
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/https?:\/\//i);
  });

  it('never counts coverage-only records as executed passes', () => {
    const p = makeProject();
    writeFileSync(join(p.change, '.orca-verify.json'), JSON.stringify({
      mode: 'coverage-only',
      passed: true,
      coverage: 100,
    }));
    const data = buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true });
    expect(data.receiptState).toBe('coverage-only');
    expect(data.summary.passed).toBe(0);
    expect(data.summary.coverage_only).toBe(4);
    expect(data.summary.missing_mapping).toBe(1);
    const html = renderVerificationHtml(data);
    expect(html).toContain('coverage-only');
    expect(html).toContain('never presented as executed passes');
  });

  it('marks assertions stale when test bytes change after verification', () => {
    const p = makeProject();
    writeExecutableReceipt(p.root, p.change, 'demo', [
      { id: 'mixed-outcomes-passes', test: 'tests/custom.test.ts', name: '[passes] works', status: 'passed', failures: [] },
    ]);
    writeFileSync(p.testFile, 'export const ok = false; // mutated\n');
    const data = buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true });
    expect(data.receiptState).toBe('stale');
    expect(data.summary.passed).toBe(0);
    expect(data.summary.stale).toBe(4);
    expect(data.receiptReasons.join(' ')).toContain('test file changed: tests/custom.test.ts');
  });

  it('escapes hostile markup in spec content, test names, and Seal findings', () => {
    const p = makeProject();
    writeFileSync(join(p.specDir, 'spec.md'), [
      '### Requirement: <script>alert(1)</script>',
      'The system SHALL escape <img src=x onerror=alert(2)> content.',
      '',
      '#### Scenario: xss',
      '- **WHEN** "><svg onload=alert(3)> arrives',
      '- **THEN** it is escaped safely',
      '',
    ].join('\n'));
    writeFileSync(join(p.change, '.traceability.yaml'), toYaml({
      scenarios: [{ scenario: 'script-alert-1-script-xss', test: 'tests/custom.test.ts', assertion: "' onclick='evil()" }],
    }));
    const verdictDir = join(p.change, '.harness', 'gate-verdicts');
    mkdirSync(verdictDir, { recursive: true });
    writeFileSync(join(verdictDir, '2000.json'), JSON.stringify({
      verdict: '<script>bad</script>',
      blocking_issues: [{ rule_id: 'R1', type: 'xss', severity: 'HIGH', evidence: '<img src=x onerror=alert(9)>' }],
      advisory_notes: ['<svg onload=alert(10)>'],
    }));
    const html = renderVerificationHtml(buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true }));
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/<svg\b/i);
    expect(html).not.toContain("onclick='evil()");
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(9)&gt;');
    expect(html).toContain('&lt;svg onload=alert(10)&gt;');
    expect(html).toContain('&#39; onclick=&#39;evil()');
  });

  it('supports Lightweight local:spec.md changes and does not mutate receipts or exit code via CLI', () => {
    const p = makeProject('lw');
    // Remove the entire specs/ directory so compileContract sees a pure Lightweight change.
    rmSync(join(p.change, 'specs'), { recursive: true, force: true });
    const specContent = '## Acceptance Criteria\n- AC-1: WHEN read THEN returns two.\n';
    writeFileSync(join(p.change, 'spec.md'), specContent);
    writeFileSync(join(p.change, 'intent.md'), [
      '# Intent',
      '',
      '## Intent Approval',
      'Status: APPROVED',
      'Spec Source: local:spec.md',
      `Spec SHA-256: ${sha(specContent)}`,
      '',
    ].join('\n'));
    writeFileSync(join(p.change, '.traceability.yaml'), toYaml({
      scenarios: [{ scenario: 'AC-1', test: 'tests/custom.test.ts', assertion: '[AC-1] two' }],
    }));
    writeExecutableReceipt(p.root, p.change, 'lw', [
      { id: 'AC-1', test: 'tests/custom.test.ts', name: '[AC-1] two', status: 'failed', failures: ['RAW_SECRET_LOG_LINE'] },
    ]);
    const before = readFileSync(join(p.change, '.orca-verify.json'), 'utf8');
    const outFile = join(p.root, 'out', 'lw.html');
    const stdout = execFileSync(process.execPath, [CLI, 'report', 'lw', '--out', outFile], { cwd: p.root, encoding: 'utf8' });
    expect(stdout).toContain('Wrote offline HTML report');
    const after = readFileSync(join(p.change, '.orca-verify.json'), 'utf8');
    expect(after).toBe(before);
    const html = readFileSync(outFile, 'utf8');
    expect(html).toContain('lightweight');
    expect(html).toContain('AC-1');
    expect(html).toContain('failed');
    expect(html).not.toContain('RAW_SECRET_LOG_LINE');
  });
});
