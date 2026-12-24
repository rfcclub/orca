import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { stringify as toYaml } from 'yaml';
import { compileContract } from '../../src/contract/compile.js';
import { reviewedCodeDiff } from '../../src/harness/code-diff.js';
import { sourceBinding } from '../../src/verify/execution.js';
import { buildVerificationReportData, renderVerificationHtml } from '../../src/verify/html-report.js';

const CLI = resolve('dist/cli/index.js');
const REPO_NODE_MODULES = resolve('node_modules');
const dirs: string[] = [];
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function initGitRepo(root: string): void {
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  symlinkSync(REPO_NODE_MODULES, join(root, 'node_modules'));
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
}

function runCli(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
  });
}

function makeProject(changeName = 'demo', opts: { withGit?: boolean; spec?: string; traceability?: unknown; testCode?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orca-html-report-'));
  dirs.push(root);
  const change = join(root, 'orca', 'changes', changeName);
  const specDir = join(change, 'specs', 'sample');
  mkdirSync(specDir, { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', type: 'module' }));
  writeFileSync(join(root, 'tests', 'custom.test.ts'), opts.testCode ?? 'export const ok = true;\n');
  writeFileSync(join(root, 'tests', 'other.test.ts'), 'export const other = true;\n');
  writeFileSync(join(change, 'intent.md'), '# Intent\n\n## Intent Approval\nStatus: APPROVED\n');
  writeFileSync(join(specDir, 'spec.md'), opts.spec ?? [
    '### Requirement: Single behavior',
    'The system SHALL work correctly.',
    '',
    '#### Scenario: passes',
    '- **WHEN** valid input arrives',
    '- **THEN** it succeeds',
    '',
  ].join('\n'));
  writeFileSync(join(change, '.traceability.yaml'), toYaml(opts.traceability ?? {
    scenarios: [
      { scenario: 'single-behavior-passes', test: 'tests/custom.test.ts', assertion: 'single behavior passes' },
    ],
  }));
  if (opts.withGit) initGitRepo(root);
  return { root, change, specDir, testFile: join(root, 'tests', 'custom.test.ts') };
}

function makeVitestReport(
  root: string,
  suites: Array<{ file: string; assertions: Array<{ fullName: string; status: string; failureMessages: string[] }> }>,
  success: boolean,
): string {
  const all = suites.flatMap(s => s.assertions);
  return JSON.stringify({
    success,
    numTotalTests: all.length,
    numPassedTests: all.filter(a => a.status === 'passed').length,
    numFailedTests: all.filter(a => a.status === 'failed').length,
    numPendingTests: all.filter(a => a.status === 'pending' || a.status === 'skipped').length,
    numTodoTests: all.filter(a => a.status === 'todo').length,
    testResults: suites.map(s => ({
      name: realpathSync(join(root, s.file)),
      status: s.assertions.some(a => a.status === 'failed') ? 'failed' : 'passed',
      message: '',
      assertionResults: s.assertions,
    })),
  });
}

function makeSingleGreenFixture(testBody: string) {
  const p = makeProject('demo', {
    withGit: true,
    testCode: [
      "import { expect, it } from 'vitest';",
      `it('single behavior passes', () => { ${testBody} });`,
      '',
    ].join('\n'),
  });
  return p;
}

describe('offline HTML verification report (#95)', () => {
  it('reproduces real CLI-generated RED failure as failed=1 and coverage_only=0 (not coverage-only)', () => {
    const p = makeSingleGreenFixture('expect(1).toBe(2);');
    const verify = runCli(p.root, ['verify', 'demo', '--skip-state-check']);
    expect(verify.status).toBe(1);
    const saved = JSON.parse(readFileSync(join(p.change, '.orca-verify.json'), 'utf8'));
    expect(saved.mode).toBe('executable');
    expect(saved.execution_verified).toBe(false);
    expect(saved.execution.outcome).toBe('red');

    const data = buildVerificationReportData(p.root, p.change, 'demo', { generatedAt: '2026-12-24T01:00:00Z' });
    expect(data.receiptState).toBe('executable');
    expect(data.receiptOutcome).toBe('red');
    expect(data.summary.failed).toBe(1);
    expect(data.summary.passed).toBe(0);
    expect(data.summary.coverage_only).toBe(0);
    expect(data.summary.unverified).toBe(0);

    const html = renderVerificationHtml(data);
    expect(html).toContain('Receipt outcome: red.');
    expect(html).toContain('Content-Security-Policy');
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/https?:\/\//i);
  });

  it('rejects damaged reporter payload, missing inputs, and unavailable git binding instead of promoting to passed', () => {
    const p = makeSingleGreenFixture('expect(1 + 1).toBe(2);');
    const verify = runCli(p.root, ['verify', 'demo', '--skip-state-check']);
    expect(verify.status, verify.stdout + verify.stderr).toBe(0);

    const baseline = buildVerificationReportData(p.root, p.change, 'demo');
    expect(baseline.receiptState).toBe('executable');
    expect(baseline.receiptOutcome).toBe('green');
    expect(baseline.summary.passed).toBe(1);

    const verifyPath = join(p.change, '.orca-verify.json');
    const originalRaw = readFileSync(verifyPath, 'utf8');
    const original = JSON.parse(originalRaw);

    // 1. Damaged reporter payload (report_sha256 mismatch)
    const badReport = structuredClone(original);
    badReport.execution.report = '{}';
    writeFileSync(verifyPath, JSON.stringify(badReport, null, 2));
    const damaged = buildVerificationReportData(p.root, p.change, 'demo');
    expect(damaged.receiptState).toBe('invalid');
    expect(damaged.summary.passed).toBe(0);
    expect(damaged.summary.unverified).toBe(1);

    // 2. Missing inputs field
    const noInputs = structuredClone(original);
    delete noInputs.inputs;
    writeFileSync(verifyPath, JSON.stringify(noInputs, null, 2));
    const missingInputs = buildVerificationReportData(p.root, p.change, 'demo');
    expect(missingInputs.receiptState).toBe('invalid');
    expect(missingInputs.summary.passed).toBe(0);

    // 3. Unavailable git binding (no .git)
    writeFileSync(verifyPath, originalRaw);
    rmSync(join(p.root, '.git'), { recursive: true, force: true });
    const noGit = buildVerificationReportData(p.root, p.change, 'demo');
    expect(noGit.receiptState).toBe('invalid');
    expect(noGit.summary.passed).toBe(0);
    expect(noGit.receiptReasons.join(' ')).toContain('git source binding unavailable');
  });

  it('refuses --out collisions on receipts, verdicts, symlinks, and non-report files without altering bytes', () => {
    const p = makeSingleGreenFixture('expect(1 + 1).toBe(2);');
    const verify = runCli(p.root, ['verify', 'demo', '--skip-state-check']);
    expect(verify.status, verify.stdout + verify.stderr).toBe(0);

    const receiptPath = join(p.change, '.orca-verify.json');
    const receiptBefore = readFileSync(receiptPath);
    const verdictDir = join(p.change, '.harness', 'gate-verdicts');
    mkdirSync(verdictDir, { recursive: true });
    const verdictPath = join(verdictDir, '1000.json');
    writeFileSync(verdictPath, JSON.stringify({ verdict: 'PASS', trust_score: 95, blocking_issues: [] }));
    const verdictBefore = readFileSync(verdictPath);

    const aliasDir = mkdtempSync(join(tmpdir(), 'orca-html-alias-'));
    dirs.push(aliasDir);
    const symlinkPath = join(aliasDir, 'link.html');
    symlinkSync(receiptPath, symlinkPath);

    const nonReportPath = join(aliasDir, 'existing.html');
    writeFileSync(nonReportPath, '<!DOCTYPE html><html><body>handcrafted</body></html>');
    const nonReportBefore = readFileSync(nonReportPath);

    for (const target of [receiptPath, verdictPath, symlinkPath, nonReportPath]) {
      const res = runCli(p.root, ['report', 'demo', '--out', target]);
      expect(res.status, `target=${target}: ${res.stdout} ${res.stderr}`).toBe(1);
    }
    expect(readFileSync(receiptPath)).toEqual(receiptBefore);
    expect(readFileSync(verdictPath)).toEqual(verdictBefore);
    expect(readFileSync(nonReportPath)).toEqual(nonReportBefore);

    // Re-rendering over a previously generated Orca report succeeds.
    const generated = join(aliasDir, 'ok.html');
    expect(runCli(p.root, ['report', 'demo', '--out', generated]).status).toBe(0);
    expect(runCli(p.root, ['report', 'demo', '--out', generated]).status).toBe(0);
  });

  it('keeps real green receipt fresh across repeated default and outside-project renders, while unignored in-repo path goes stale', () => {
    const p = makeSingleGreenFixture('expect(1 + 1).toBe(2);');
    const verify = runCli(p.root, ['verify', 'demo', '--skip-state-check']);
    expect(verify.status, verify.stdout + verify.stderr).toBe(0);

    // Default machine-artifact path: orca/changes/demo/.harness/report.html
    // Confirm Lightweight reviewedCodeDiff stays clean before and after default render in a tracked repo.
    const diffBefore = reviewedCodeDiff(p.change, { lightweight: true });
    expect(diffBefore).toBe('');
    expect(runCli(p.root, ['report', 'demo']).status).toBe(0);
    expect(runCli(p.root, ['report', 'demo']).status).toBe(0);
    expect(reviewedCodeDiff(p.change, { lightweight: true })).toBe('');
    const afterDefault = buildVerificationReportData(p.root, p.change, 'demo');
    expect(afterDefault.receiptState).toBe('executable');
    expect(afterDefault.summary.passed).toBe(1);
    // Other files inside the change directory (including old report.html and non-report .harness paths) are refused.
    expect(runCli(p.root, ['report', 'demo', '--out', join(p.change, 'report.html')]).status).toBe(1);
    expect(runCli(p.root, ['report', 'demo', '--out', join(p.change, '.harness', 'other.html')]).status).toBe(1);

    // Outside-project path
    const outsideDir = mkdtempSync(join(tmpdir(), 'orca-html-out-'));
    dirs.push(outsideDir);
    const outsideReport = join(outsideDir, 'demo.html');
    expect(runCli(p.root, ['report', 'demo', '--out', outsideReport]).status).toBe(0);
    expect(runCli(p.root, ['report', 'demo', '--out', outsideReport]).status).toBe(0);
    const afterOutside = buildVerificationReportData(p.root, p.change, 'demo');
    expect(afterOutside.receiptState).toBe('executable');
    expect(afterOutside.summary.passed).toBe(1);

    // Contrast: unignored in-repo artifacts/ path makes the receipt stale on the next render.
    const inRepoReport = join(p.root, 'artifacts', 'demo.html');
    expect(runCli(p.root, ['report', 'demo', '--out', inRepoReport]).status).toBe(0);
    const afterInRepo = buildVerificationReportData(p.root, p.change, 'demo');
    expect(afterInRepo.receiptState).toBe('stale');
    expect(afterInRepo.summary.passed).toBe(0);
  });

  it('never counts coverage-only records as executed passes and omits SHOULD/MAY from missing_mapping', () => {
    const p = makeProject('demo', {
      spec: [
        '### Requirement: Mixed',
        'The system SHALL handle required behavior.',
        '',
        '#### Scenario: required',
        '- **WHEN** called',
        '- **THEN** works',
        '',
        '### Requirement: Optional',
        'The system SHOULD handle optional behavior.',
        '',
        '#### Scenario: optional',
        '- **WHEN** optional runs',
        '- **THEN** nice to have',
        '',
      ].join('\n'),
      traceability: {
        scenarios: [
          { scenario: 'mixed-required', test: 'tests/custom.test.ts', assertion: '[required] works' },
        ],
      },
    });
    writeFileSync(join(p.change, '.orca-verify.json'), JSON.stringify({
      mode: 'coverage-only',
      passed: true,
      coverage: 100,
    }));
    const data = buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true });
    expect(data.receiptState).toBe('coverage-only');
    expect(data.summary.passed).toBe(0);
    expect(data.summary.coverage_only).toBe(1);
    expect(data.summary.missing_mapping).toBe(0);
    expect(data.summary.unverified).toBe(1);
    const html = renderVerificationHtml(data);
    expect(html).toContain('coverage-only');
    expect(html).toContain('never presented as executed passes');
  });

  it('marks assertions stale when test bytes change or spec_source is added after verification', () => {
    const p = makeProject('demo', { withGit: true });
    const compiled = compileContract(p.root, p.change, 'demo', { network: false });
    const src = sourceBinding(p.root);
    const report = makeVitestReport(p.root, [{
      file: 'tests/custom.test.ts',
      assertions: [{ fullName: 'single behavior passes', status: 'passed', failureMessages: [] }],
    }], true);
    writeFileSync(join(p.change, '.orca-verify.json'), JSON.stringify({
      version: 1,
      mode: 'executable',
      change: 'demo',
      passed: true,
      execution_verified: true,
      inputs: compiled.result.inputs,
      replay: null,
      execution: {
        version: 1,
        outcome: 'green',
        source: src,
        tests: { 'tests/custom.test.ts': sha(readFileSync(p.testFile)) },
        runner: { entry: '/usr/bin/vitest', sha256: 'c'.repeat(64), version: '4.1.10', node_version: process.version },
        selection: compiled.selection,
        command: { executable: 'vitest', args: ['run'], exit_code: 0, stdout: 'RAW_SECRET_LOG_LINE', stderr: '' },
        report,
        report_sha256: sha(report),
        assertions: [{ id: 'single-behavior-passes', test: 'tests/custom.test.ts', name: 'single behavior passes', status: 'passed', failures: [] }],
        reasons: [],
        started_at: '2026-12-24T00:00:00Z',
        finished_at: '2026-12-24T00:00:01Z',
      },
    }, null, 2));

    const fresh = buildVerificationReportData(p.root, p.change, 'demo');
    expect(fresh.receiptState).toBe('executable');
    expect(fresh.summary.passed).toBe(1);
    expect(renderVerificationHtml(fresh)).not.toContain('RAW_SECRET_LOG_LINE');

    // Adding spec_source binding after verification invalidates the receipt.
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
    const addedSpecSource = buildVerificationReportData(p.root, p.change, 'demo');
    expect(addedSpecSource.receiptState).toBe('stale');
    expect(addedSpecSource.receiptReasons.join(' ')).toContain('spec_source binding was added');
    expect(addedSpecSource.summary.passed).toBe(0);

    // Mutating test bytes marks stale.
    writeFileSync(p.testFile, 'export const ok = false; // mutated\n');
    const mutated = buildVerificationReportData(p.root, p.change, 'demo');
    expect(mutated.receiptState).toBe('stale');
    expect(mutated.summary.passed).toBe(0);
    expect(mutated.receiptReasons.join(' ')).toContain('test file changed: tests/custom.test.ts');
  });

  it('orders numeric Seal verdicts, prevents task PASS from hiding change BLOCK, ignores plan verdicts, and fails closed', () => {
    const p = makeProject('demo');
    const verdictDir = join(p.change, '.harness', 'gate-verdicts');
    mkdirSync(verdictDir, { recursive: true });

    // Task-only PASS with no change-level verdict does not become a change-level PASS.
    writeFileSync(join(verdictDir, '500.json'), JSON.stringify({ task_id: 'T1', verdict: 'PASS', trust_score: 100, blocking_issues: [] }));
    expect(buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true }).seal).toBeNull();
    rmSync(join(verdictDir, '500.json'));

    writeFileSync(join(verdictDir, '2.json'), JSON.stringify({ verdict: 'PASS', trust_score: 90, blocking_issues: [] }));
    writeFileSync(join(verdictDir, '10.json'), JSON.stringify({ verdict: 'REVISE', trust_score: 70, blocking_issues: [] }));
    writeFileSync(join(verdictDir, '999999-plan.json'), JSON.stringify({ kind: 'plan', artifact: 'plan.json', verdict: 'PASS' }));

    const ordered = buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true });
    expect(ordered.seal?.scope).toBe('change');
    expect(ordered.seal?.verdict).toBe('REVISE');

    // Change-level BLOCK followed by a task-only PASS must keep reporting BLOCK (never green PASS).
    writeFileSync(join(verdictDir, '1000.json'), JSON.stringify({
      verdict: 'BLOCK',
      trust_score: 40,
      blocking_issues: [{ rule_id: 'TW900', type: 'evidence', severity: 'HIGH', evidence: 'Blocking change issue' }],
    }));
    writeFileSync(join(verdictDir, '2000.json'), JSON.stringify({ task_id: 'T2', verdict: 'PASS', trust_score: 100, blocking_issues: [] }));
    const blocked = buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true });
    expect(blocked.seal?.verdict).toBe('BLOCK');
    expect(blocked.seal?.scope).toBe('change');
    expect(blocked.seal?.blocking_issues[0]?.rule_id).toBe('TW900');

    // Corrupt verdict fails closed to BLOCK (does not fall back to older verdicts).
    writeFileSync(join(verdictDir, '3000.json'), '{not-json');
    const corrupt = buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true });
    expect(corrupt.seal?.verdict).toBe('BLOCK');
    expect(corrupt.seal?.blocking_issues[0]?.type).toBe('invalid-verdict');

    // Pending recheck marker fails closed to BLOCK.
    const pendingDir = join(p.change, '.harness', '.gate-code-recheck-pending');
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(join(pendingDir, '123-abc.json'), '{}');
    const pending = buildVerificationReportData(p.root, p.change, 'demo', { skipGitCheck: true });
    expect(pending.seal?.verdict).toBe('BLOCK');
    expect(pending.seal?.blocking_issues[0]?.type).toBe('recheck-pending');
  });

  it('escapes hostile markup in spec content, test names, and Seal findings', () => {
    const p = makeProject('demo', {
      spec: [
        '### Requirement: <script>alert(1)</script>',
        'The system SHALL escape <img src=x onerror=alert(2)> content.',
        '',
        '#### Scenario: xss',
        '- **WHEN** "><svg onload=alert(3)> arrives',
        '- **THEN** it is escaped safely',
        '',
      ].join('\n'),
      traceability: {
        scenarios: [{ scenario: 'script-alert-1-script-xss', test: 'tests/custom.test.ts', assertion: "' onclick='evil()" }],
      },
    });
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

  it('supports Lightweight local:spec.md changes and does not mutate receipts via CLI', () => {
    const p = makeProject('lw');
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
    writeFileSync(join(p.change, '.orca-verify.json'), JSON.stringify({
      version: 1,
      mode: 'executable',
      change: 'lw',
      passed: false,
      execution_verified: false,
      inputs: compileContract(p.root, p.change, 'lw', { network: false }).result.inputs,
      spec_source: { source: 'local:spec.md', sha256: sha(specContent) },
      replay: null,
      execution: null,
    }));
    const before = readFileSync(join(p.change, '.orca-verify.json'), 'utf8');
    const outFile = join(p.root, 'out', 'lw.html');
    const res = runCli(p.root, ['report', 'lw', '--out', outFile]);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('Wrote offline HTML report');
    expect(readFileSync(join(p.change, '.orca-verify.json'), 'utf8')).toBe(before);
    const html = readFileSync(outFile, 'utf8');
    expect(html).toContain('lightweight');
    expect(html).toContain('AC-1');
    expect(html).toContain('invalid');
  });
});
