import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stringify as toYaml } from 'yaml';
import { readLatestVerdicts } from '../../src/harness/gate-plan.js';
import { installOrcaFromRelease } from '../../scripts/ci-install-orca.mjs';
import { decideActionOutcome, readEffectiveSealVerdict } from '../../scripts/ci-verify-action.mjs';

const ACTION_SCRIPT = resolve('scripts/ci-verify-action.mjs');
const ACTION_YML = resolve('action.yml');
const ORCA_CLI = resolve('dist/cli/index.js');
const REPO_NODE_MODULES = resolve('node_modules');
const dirs: string[] = [];
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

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

function makeConsumerRepo(testBody: string) {
  const root = mkdtempSync(join(tmpdir(), 'orca-action-consumer-'));
  const outDir = mkdtempSync(join(tmpdir(), 'orca-action-out-'));
  dirs.push(root, outDir);
  const changeDir = join(root, 'orca', 'changes', 'demo');
  mkdirSync(join(changeDir, 'specs', 'sample'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.0.0', type: 'module' }));
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  symlinkSync(REPO_NODE_MODULES, join(root, 'node_modules'));
  writeFileSync(join(root, 'tests', 'demo.test.ts'), [
    "import { expect, it } from 'vitest';",
    `it('demo works', () => { ${testBody} });`,
    '',
  ].join('\n'));
  writeFileSync(join(changeDir, 'intent.md'), '# Intent\n\n## Intent Approval\nStatus: APPROVED\n');
  writeFileSync(join(changeDir, 'specs', 'sample', 'spec.md'), [
    '### Requirement: Demo',
    'The system SHALL work.',
    '',
    '#### Scenario: works',
    '- **WHEN** invoked',
    '- **THEN** it succeeds',
    '',
  ].join('\n'));
  writeFileSync(join(changeDir, '.traceability.yaml'), toYaml({
    scenarios: [{ scenario: 'demo-works', test: 'tests/demo.test.ts', assertion: 'demo works' }],
  }));
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
  const head = git(root, ['rev-parse', 'HEAD']);
  return {
    root,
    outDir,
    changeDir,
    head,
    resultPath: join(outDir, 'result.json'),
    summaryPath: join(outDir, 'summary.md'),
    outputPath: join(outDir, 'github-output.txt'),
  };
}

function runAction(extraEnv: Record<string, string>) {
  return spawnSync(process.execPath, [ACTION_SCRIPT], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      ORCA_CMD: process.execPath,
      ORCA_CLI_ENTRY: ORCA_CLI,
      ...extraEnv,
    },
  });
}

describe('reusable GitHub Action (#94)', () => {
  it('installs a checksum-verified release tarball outside the consumer repo and rejects tampered digests', async () => {
    const c = makeConsumerRepo('expect(3 + 3).toBe(6);');
    const packDir = mkdtempSync(join(tmpdir(), 'orca-action-pack-'));
    const prefix = mkdtempSync(join(tmpdir(), 'orca-action-prefix-'));
    dirs.push(packDir, prefix);
    const filename = execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir], { encoding: 'utf8' })
      .trim().split('\n').pop()!;
    const tgzBytes = readFileSync(join(packDir, filename));
    const digest = sha256(tgzBytes);
    const sidecar = `${digest}  ${filename}\n`;

    const server = createServer((req, res) => {
      if (req.url === `/v1.7.1/${filename}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(tgzBytes);
      } else if (req.url === `/v1.7.1/${filename}.sha256`) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(sidecar);
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      // Tampered pinned SHA-256 must fail before install.
      await expect(installOrcaFromRelease({
        ORCA_VERSION: '1.7.1',
        ORCA_SHA256: '0'.repeat(64),
        ORCA_RELEASE_BASE_URL: baseUrl,
        ORCA_INSTALL_PREFIX: prefix,
      })).rejects.toThrow('Checksum mismatch against pinned orca-sha256');

      // Valid checksum installs cleanly and runs against the separate consumer repo.
      const installed = await installOrcaFromRelease({
        ORCA_VERSION: '1.7.1',
        ORCA_SHA256: digest,
        ORCA_RELEASE_BASE_URL: baseUrl,
        ORCA_INSTALL_PREFIX: prefix,
      });
      expect(installed.sha256).toBe(digest);
      const res = runAction({
        ORCA_WORKDIR: c.root,
        ORCA_CHANGE: 'demo',
        ORCA_CMD: installed.cmd,
        ORCA_CLI_ENTRY: '',
        ORCA_RESULT_PATH: c.resultPath,
      });
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(JSON.parse(readFileSync(c.resultPath, 'utf8')).verdict).toBe('pass');
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  }, 60_000);

  it('passes from a separate consumer fixture with green executable verification and writes summary/outputs', () => {
    const c = makeConsumerRepo('expect(2 + 2).toBe(4);');
    const res = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_RESULT_PATH: c.resultPath,
      GITHUB_STEP_SUMMARY: c.summaryPath,
      GITHUB_OUTPUT: c.outputPath,
    });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    const json = JSON.parse(readFileSync(c.resultPath, 'utf8'));
    expect(json.schema_version).toBe(1);
    expect(json.verdict).toBe('pass');
    expect(json.change).toBe('demo');
    expect(json.checked_revision).toBe(c.head);
    expect(json.execution_outcome).toBe('green');
    expect(json.evidence_refs.report_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(json.evidence_refs.diff_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(json.evidence_refs.tree_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(json.seal).toEqual({ status: 'none', verdict: 'none' });
    expect(json.failures).toEqual([]);

    const summary = readFileSync(c.summaryPath, 'utf8');
    expect(summary).toContain('Orca Verification: `pass`');
    expect(summary).toContain(c.head);
    const output = readFileSync(c.outputPath, 'utf8');
    expect(output).toContain('verdict=pass');
    expect(output).toContain(`checked-revision=${c.head}`);
    expect(output).toContain('seal-verdict=none');
  });

  it('rejects an unchanged prior receipt and incomplete/tampered receipts even if the runner exits 0', () => {
    const c = makeConsumerRepo('expect(2 + 2).toBe(4);');
    // Generate a real green receipt first.
    const first = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_RESULT_PATH: c.resultPath,
    });
    expect(first.status).toBe(0);
    const receiptPath = join(c.changeDir, '.orca-verify.json');
    const realReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));

    // 1. Fake runner exits 0 without regenerating the prior valid green receipt.
    const noopScript = join(c.outDir, 'noop.mjs');
    writeFileSync(noopScript, 'process.exit(0);\n');
    const staleRes = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_CLI_ENTRY: noopScript,
      ORCA_RESULT_PATH: join(c.outDir, 'stale.json'),
    });
    expect(staleRes.status).toBe(1);
    const staleJson = JSON.parse(readFileSync(join(c.outDir, 'stale.json'), 'utf8'));
    expect(staleJson.verdict).toBe('fail');
    expect(staleJson.execution_outcome).toBe('stale-receipt');
    expect(staleJson.failures.join(' ')).toContain('not regenerated');

    // 2. Fake runner writes a fresh receipt missing report_sha256 and source binding.
    const badReceipt = structuredClone(realReceipt);
    badReceipt.timestamp = new Date(Date.now() + 1000).toISOString();
    delete badReceipt.execution.report_sha256;
    delete badReceipt.execution.source;
    const incompleteScript = join(c.outDir, 'incomplete.mjs');
    writeFileSync(incompleteScript, [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(receiptPath)}, ${JSON.stringify(JSON.stringify(badReceipt))});`,
      'process.exit(0);',
      '',
    ].join('\n'));
    const incRes = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_CLI_ENTRY: incompleteScript,
      ORCA_VALIDATOR_ROOT: resolve('.'),
      ORCA_RESULT_PATH: join(c.outDir, 'incomplete.json'),
    });
    expect(incRes.status).toBe(1);
    const incJson = JSON.parse(readFileSync(join(c.outDir, 'incomplete.json'), 'utf8'));
    expect(incJson.verdict).toBe('fail');
    expect(incJson.failures.join(' ')).toContain('source binding');
    expect(incJson.failures.join(' ')).toContain('report_sha256');

    // 3. Fresh receipt with syntactically valid 64-hex diff_sha256 and forged report JSON matching report_sha256 must fail canonical checks.
    const forged = structuredClone(realReceipt);
    forged.timestamp = new Date(Date.now() + 2000).toISOString();
    forged.execution.source.diff_sha256 = 'f'.repeat(64);
    forged.execution.report = JSON.stringify({ success: true, numTotalTests: 0, testResults: [] });
    forged.execution.report_sha256 = sha256(forged.execution.report);
    const forgedScript = join(c.outDir, 'forged.mjs');
    writeFileSync(forgedScript, [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(receiptPath)}, ${JSON.stringify(JSON.stringify(forged))});`,
      'process.exit(0);',
      '',
    ].join('\n'));
    const forgedRes = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_CLI_ENTRY: forgedScript,
      ORCA_VALIDATOR_ROOT: resolve('.'),
      ORCA_RESULT_PATH: join(c.outDir, 'forged.json'),
    });
    expect(forgedRes.status).toBe(1);
    const forgedJson = JSON.parse(readFileSync(join(c.outDir, 'forged.json'), 'utf8'));
    expect(forgedJson.verdict).toBe('fail');
    expect(forgedJson.failures.join(' ')).toContain('validateExecutionReceipt');
    expect(forgedJson.failures.join(' ')).toContain('sourceBinding');
  });

  it('executes direct script entrypoints when invoked through a symlinked directory (never silent exit 0)', () => {
    const linkParent = mkdtempSync(join(tmpdir(), 'orca-action-sym-'));
    dirs.push(linkParent);
    const symDir = join(linkParent, 'scripts-link');
    symlinkSync(resolve('scripts'), symDir);

    const installRun = spawnSync(process.execPath, [join(symDir, 'ci-install-orca.mjs')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ORCA_VERSION: '' },
    });
    expect(installRun.status).toBe(1);
    expect(installRun.stderr).toContain('Invalid ORCA_VERSION');

    const outPath = join(linkParent, 'sym-result.json');
    const verifyRun = spawnSync(process.execPath, [join(symDir, 'ci-verify-action.mjs')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ORCA_CHANGE: '../bad', ORCA_RESULT_PATH: outPath },
    });
    expect(verifyRun.status).toBe(1);
    expect(JSON.parse(readFileSync(outPath, 'utf8')).verdict).toBe('error');
  });

  it('respects tdd.accept_method_pass opt-in policy for a real Go consumer and refuses method-pass without opt-in', () => {
    const hasGo = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
    if (!hasGo) return;

    const root = mkdtempSync(join(tmpdir(), 'orca-action-go-'));
    const outDir = mkdtempSync(join(tmpdir(), 'orca-action-go-out-'));
    dirs.push(root, outDir);
    const changeDir = join(root, 'orca', 'changes', 'demo');
    mkdirSync(join(changeDir, 'specs', 'sample'), { recursive: true });
    writeFileSync(join(root, 'go.mod'), 'module example.com/demo\n\ngo 1.22\n');
    writeFileSync(join(root, 'demo_test.go'), [
      'package demo',
      '',
      'import "testing"',
      '',
      'func TestDemoWorks(t *testing.T) {',
      '\tif 2+2 != 4 {',
      '\t\tt.Fatalf("bad math")',
      '\t}',
      '}',
      '',
    ].join('\n'));
    writeFileSync(join(root, 'orca', 'config.yaml'), 'tdd:\n  framework: go-test\n  accept_method_pass: true\n');
    writeFileSync(join(changeDir, 'intent.md'), '# Intent\n\n## Intent Approval\nStatus: APPROVED\n');
    writeFileSync(join(changeDir, 'specs', 'sample', 'spec.md'), [
      '### Requirement: Demo',
      'The system SHALL work.',
      '',
      '#### Scenario: works',
      '- **WHEN** invoked',
      '- **THEN** it succeeds',
      '',
    ].join('\n'));
    writeFileSync(join(changeDir, '.traceability.yaml'), toYaml({
      scenarios: [{ scenario: 'demo-works', test: 'demo_test.go', assertion: 'TestDemoWorks' }],
    }));
    git(root, ['init', '-b', 'main']);
    git(root, ['add', '-A']);
    git(root, ['commit', '-m', 'init']);

    // With accept_method_pass: true -> PASS
    const optIn = runAction({
      ORCA_WORKDIR: root,
      ORCA_CHANGE: 'demo',
      ORCA_RESULT_PATH: join(outDir, 'go-pass.json'),
    });
    expect(optIn.status, optIn.stdout + optIn.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(outDir, 'go-pass.json'), 'utf8')).verdict).toBe('pass');

    // Without accept_method_pass: true -> FAIL with method-pass refusal
    writeFileSync(join(root, 'orca', 'config.yaml'), 'tdd:\n  framework: go-test\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-m', 'disable opt-in']);
    const optOut = runAction({
      ORCA_WORKDIR: root,
      ORCA_CHANGE: 'demo',
      ORCA_RESULT_PATH: join(outDir, 'go-fail.json'),
    });
    expect(optOut.status).toBe(1);
    const failJson = JSON.parse(readFileSync(join(outDir, 'go-fail.json'), 'utf8'));
    expect(failJson.verdict).toBe('fail');
    expect(failJson.failures.join(' ')).toContain('method-pass');
  }, 60_000);

  it('fails enforcement when executable verification is RED', () => {
    const c = makeConsumerRepo('expect(1).toBe(2);');
    const res = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_RESULT_PATH: c.resultPath,
      GITHUB_STEP_SUMMARY: c.summaryPath,
    });
    expect(res.status).toBe(1);
    const json = JSON.parse(readFileSync(c.resultPath, 'utf8'));
    expect(json.verdict).toBe('fail');
    expect(json.execution_outcome).toBe('red');
    expect(json.checked_revision).toBe(c.head);
    expect(json.failures.length).toBeGreaterThan(0);
    expect(readFileSync(c.summaryPath, 'utf8')).toContain('Orca Verification: `fail`');
  });

  it('fails closed on missing change evidence, missing receipt, runner error, and coverage-only receipt', () => {
    const c = makeConsumerRepo('expect(1).toBe(1);');

    const missing = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'no-such-change',
      ORCA_RESULT_PATH: join(c.outDir, 'missing.json'),
    });
    expect(missing.status).toBe(1);
    expect(JSON.parse(readFileSync(join(c.outDir, 'missing.json'), 'utf8')).verdict).toBe('missing-evidence');

    const runnerErr = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_CMD: join(c.outDir, 'does-not-exist'),
      ORCA_CLI_ENTRY: '',
      ORCA_RESULT_PATH: join(c.outDir, 'runner-err.json'),
    });
    expect(runnerErr.status).toBe(1);
    expect(JSON.parse(readFileSync(join(c.outDir, 'runner-err.json'), 'utf8')).verdict).toBe('error');

    const noopScript = join(c.outDir, 'noop.mjs');
    writeFileSync(noopScript, 'process.exit(0);\n');
    const noReceipt = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_CLI_ENTRY: noopScript,
      ORCA_RESULT_PATH: join(c.outDir, 'no-receipt.json'),
    });
    expect(noReceipt.status).toBe(1);
    expect(JSON.parse(readFileSync(join(c.outDir, 'no-receipt.json'), 'utf8')).verdict).toBe('missing-evidence');

    const covScript = join(c.outDir, 'cov.mjs');
    writeFileSync(covScript, [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(join(c.changeDir, '.orca-verify.json'))}, JSON.stringify({ version: 1, mode: 'coverage-only', passed: true }));`,
      'process.exit(0);',
      '',
    ].join('\n'));
    const cov = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_CLI_ENTRY: covScript,
      ORCA_RESULT_PATH: join(c.outDir, 'cov.json'),
    });
    expect(cov.status).toBe(1);
    const covJson = JSON.parse(readFileSync(join(c.outDir, 'cov.json'), 'utf8'));
    expect(covJson.verdict).toBe('fail');
    expect(covJson.execution_outcome).toBe('coverage-only');
  });

  it('rejects invalid change IDs and invalid base refs before running Orca', () => {
    const c = makeConsumerRepo('expect(1).toBe(1);');
    const badChange = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: '../evil',
      ORCA_RESULT_PATH: join(c.outDir, 'bad-change.json'),
    });
    expect(badChange.status).toBe(1);
    expect(JSON.parse(readFileSync(join(c.outDir, 'bad-change.json'), 'utf8')).verdict).toBe('error');

    const badBase = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_BASE: '--exec',
      ORCA_RESULT_PATH: join(c.outDir, 'bad-base.json'),
    });
    expect(badBase.status).toBe(1);
    expect(JSON.parse(readFileSync(join(c.outDir, 'bad-base.json'), 'utf8')).verdict).toBe('error');
  });

  it('matches readLatestVerdicts parity for legacy escalations, unknown statuses, task/plan scoping, and pending rechecks', () => {
    const cases = [
      { raw: 'ESCALATE_TO_HUMAN', expected: 'REQUEST_REVIEWERS', invalid: false },
      { raw: 'ESCALATE_TO_REVIEWER', expected: 'REQUEST_REVIEWERS', invalid: false },
      { raw: 'APPROVE', expected: 'BLOCK', invalid: true },
      { raw: 'UNKNOWN_STATUS', expected: 'BLOCK', invalid: true },
      { raw: 'PASS_WITH_WARNINGS', expected: 'PASS_WITH_WARNINGS', invalid: false },
    ];
    for (const tc of cases) {
      const c = makeConsumerRepo('expect(1).toBe(1);');
      const verdictDir = join(c.changeDir, '.harness', 'gate-verdicts');
      mkdirSync(verdictDir, { recursive: true });
      writeFileSync(join(verdictDir, '1000.json'), JSON.stringify({ verdict: tc.raw, trust_score: 40 }));
      const core = readLatestVerdicts(c.changeDir).code!;
      const action = readEffectiveSealVerdict(c.changeDir);
      expect(action.verdict, tc.raw).toBe(core.verdict);
      expect(action.verdict, tc.raw).toBe(tc.expected);
      expect(Boolean(action.invalid_receipt), tc.raw).toBe(Boolean(core.invalid_receipt));
      expect(Boolean(action.invalid_receipt), tc.raw).toBe(tc.invalid);
    }

    const c = makeConsumerRepo('expect(1).toBe(1);');
    const verdictDir = join(c.changeDir, '.harness', 'gate-verdicts');
    mkdirSync(verdictDir, { recursive: true });
    writeFileSync(join(verdictDir, '1000.json'), JSON.stringify({
      verdict: 'BLOCK',
      trust_score: 40,
      blocking_issues: [{ rule_id: 'TW900', severity: 'HIGH', evidence: 'blocker' }],
    }));
    writeFileSync(join(verdictDir, '2000.json'), JSON.stringify({ task_id: 'T1', verdict: 'PASS', trust_score: 100 }));
    writeFileSync(join(verdictDir, '9999-plan.json'), JSON.stringify({ kind: 'plan', verdict: 'PASS' }));

    const res = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_RESULT_PATH: c.resultPath,
      GITHUB_STEP_SUMMARY: c.summaryPath,
      GITHUB_OUTPUT: c.outputPath,
    });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    const json = JSON.parse(readFileSync(c.resultPath, 'utf8'));
    expect(json.seal.verdict).toBe('BLOCK');
    expect(json.seal.scope).toBe('change');
    expect(readFileSync(c.summaryPath, 'utf8')).toContain('`BLOCK` (scope: `change`)');
    expect(readFileSync(c.outputPath, 'utf8')).toContain('seal-verdict=BLOCK');

    writeFileSync(join(verdictDir, '3000.json'), JSON.stringify({ verdict: 'PASS', trust_score: 95 }));
    const pendingDir = join(c.changeDir, '.harness', '.gate-code-recheck-pending');
    mkdirSync(pendingDir, { recursive: true });
    writeFileSync(join(pendingDir, '999-x.json'), '{}');
    const pendingRes = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_RESULT_PATH: join(c.outDir, 'pending.json'),
    });
    expect(pendingRes.status).toBe(0);
    expect(JSON.parse(readFileSync(join(c.outDir, 'pending.json'), 'utf8')).seal.verdict).toBe('BLOCK');
  });

  it('uses checksum-verified release install and never interpolates inputs inside action.yml run blocks', () => {
    const yml = readFileSync(ACTION_YML, 'utf8');
    const runBlocks = [...yml.matchAll(/run:\s*\|\n((?:[ \t]+.*\n?)*)/g)].map(m => m[1] ?? '');
    expect(runBlocks.length).toBeGreaterThan(0);
    for (const block of runBlocks) {
      expect(block).not.toContain('${{ inputs.');
    }
    expect(yml).toContain('ci-install-orca.mjs');
    expect(yml).toContain('78951e403d2355fa256dca105201f3d38d9bfa6831ae269193010cd12ad1c30f');
    expect(yml).not.toContain('npm install --no-audit --no-fund --prefix "$prefix" "@gotako/orca@');
    expect(yml).toContain('ORCA_MODE: ${{ inputs.mode }}');
    expect(yml).toContain("default: 'enforce'");
    expect(yml).toContain("using: 'composite'");
  });

  it('matches verdicts verbatim across enforce and shadow modes while isolating receipts and failing closed on non-policy errors', () => {
    // Exhaustive truth table for decideActionOutcome (mode x verdict x failureKind).
    const kinds = ['none', 'policy', 'execution-error', 'evidence-invalid', 'missing-evidence'] as const;
    const verdicts = ['pass', 'fail', 'missing-evidence', 'error'] as const;
    for (const mode of ['enforce', 'shadow'] as const) {
      for (const verdict of verdicts) {
        for (const kind of kinds) {
          const d = decideActionOutcome(mode, verdict, kind);
          expect(d.wouldBlock).toBe(verdict !== 'pass');
          const expectedAdvisory = mode === 'shadow' && verdict === 'fail' && kind === 'policy';
          expect(d.advisory).toBe(expectedAdvisory);
          expect(d.actionExitCode).toBe(verdict === 'pass' || expectedAdvisory ? 0 : 1);
        }
      }
    }

    // 1. Passing fixture: shadow runs in an isolated workspace so .orca-verify.json NEVER appears even transiently.
    const passRepo = makeConsumerRepo('expect(2 + 2).toBe(4);');
    const passReceiptPath = join(passRepo.changeDir, '.orca-verify.json');
    const seenReceiptEvents: string[] = [];
    const watcher = watch(passRepo.changeDir, (_ev, filename) => {
      if (filename === '.orca-verify.json') seenReceiptEvents.push(String(_ev));
    });
    const passShd = runAction({
      ORCA_WORKDIR: passRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_RESULT_PATH: join(passRepo.outDir, 'pass-shd.json'),
      GITHUB_STEP_SUMMARY: join(passRepo.outDir, 'pass-shd.md'),
    });
    watcher.close();
    expect(passShd.status).toBe(0);
    expect(seenReceiptEvents).toEqual([]);
    expect(existsSync(passReceiptPath)).toBe(false);
    const passShdJ = JSON.parse(readFileSync(join(passRepo.outDir, 'pass-shd.json'), 'utf8'));
    expect(passShdJ.mode).toBe('shadow');
    expect(passShdJ.check_identity).toBe('orca-verify:shadow');
    expect(passShdJ.failure_kind).toBe('none');
    expect(passShdJ.would_block).toBe(false);
    expect(passShdJ.advisory).toBe(false);
    const passShdSummary = readFileSync(join(passRepo.outDir, 'pass-shd.md'), 'utf8');
    expect(passShdSummary).toContain('[SHADOW]');
    expect(passShdSummary).toContain('Observed PASS without minting or modifying');
    expect(passShdSummary).not.toContain('Validated policy failure emitted');
    expect(passShdSummary).not.toContain('SHADOW mode (fail-closed)');

    // Enforce creates a canonical receipt; a subsequent shadow GREEN preserves it byte-for-byte.
    const passEnf = runAction({
      ORCA_WORKDIR: passRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'enforce',
      ORCA_RESULT_PATH: join(passRepo.outDir, 'pass-enf.json'),
    });
    expect(passEnf.status).toBe(0);
    const priorBytes = readFileSync(passReceiptPath);
    const passShdExisting = runAction({
      ORCA_WORKDIR: passRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_RESULT_PATH: join(passRepo.outDir, 'pass-shd-existing.json'),
    });
    expect(passShdExisting.status).toBe(0);
    expect(readFileSync(passReceiptPath)).toEqual(priorBytes);

    const passEnfJ = JSON.parse(readFileSync(join(passRepo.outDir, 'pass-enf.json'), 'utf8'));
    expect(passShdJ.verdict).toBe(passEnfJ.verdict);
    expect(passShdJ.evidence_refs.diff_sha256).toBe(passEnfJ.evidence_refs.diff_sha256);
    expect(passShdJ.evidence_refs.tree_sha256).toBe(passEnfJ.evidence_refs.tree_sha256);
    expect(passShdJ.evidence_refs.report_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(passEnfJ.evidence_refs.report_sha256).toMatch(/^[a-f0-9]{64}$/);

    // 1b. Directory-alias symlink escaping the disposable copy fails closed without writing the original receipt.
    const aliasBase = mkdtempSync(join(tmpdir(), 'orca-alias-target-'));
    dirs.push(aliasBase);
    const aliasOrcaTarget = join(aliasBase, 'orca-config');
    const aliasChangeDir = join(aliasOrcaTarget, 'changes', 'demo');
    mkdirSync(aliasChangeDir, { recursive: true });
    writeFileSync(join(aliasChangeDir, '.traceability.yaml'), readFileSync(join(passRepo.changeDir, '.traceability.yaml')));
    mkdirSync(join(aliasChangeDir, 'specs'), { recursive: true });
    writeFileSync(join(aliasChangeDir, 'specs', 'spec.md'), '# demo\n');
    const aliasRepo = makeConsumerRepo('expect(2 + 2).toBe(4);');
    rmSync(join(aliasRepo.root, 'orca'), { recursive: true, force: true });
    symlinkSync(aliasOrcaTarget, join(aliasRepo.root, 'orca'));
    const aliasReceipt = join(aliasChangeDir, '.orca-verify.json');
    const aliasShd = runAction({
      ORCA_WORKDIR: aliasRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_RESULT_PATH: join(aliasRepo.outDir, 'alias-shd.json'),
    });
    expect(aliasShd.status).toBe(1);
    const aliasShdJ = JSON.parse(readFileSync(join(aliasRepo.outDir, 'alias-shd.json'), 'utf8'));
    expect(aliasShdJ.verdict).toBe('error');
    expect(aliasShdJ.failure_kind).toBe('execution-error');
    expect(aliasShdJ.advisory).toBe(false);
    expect(aliasShdJ.failures.join(' ')).toContain('escapes disposable copy via symlink');
    expect(existsSync(aliasReceipt)).toBe(false);

    // 1c. Dangling receipt symlink pointing outside the disposable copy also fails closed.
    const danglingRepo = makeConsumerRepo('expect(2 + 2).toBe(4);');
    const danglingTarget = join(aliasBase, 'never-created.orca-verify.json');
    symlinkSync(danglingTarget, join(danglingRepo.changeDir, '.orca-verify.json'));
    const danglingShd = runAction({
      ORCA_WORKDIR: danglingRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_RESULT_PATH: join(danglingRepo.outDir, 'dangling-shd.json'),
    });
    expect(danglingShd.status).toBe(1);
    const danglingShdJ = JSON.parse(readFileSync(join(danglingRepo.outDir, 'dangling-shd.json'), 'utf8'));
    expect(danglingShdJ.verdict).toBe('error');
    expect(danglingShdJ.failure_kind).toBe('execution-error');
    expect(danglingShdJ.advisory).toBe(false);
    expect(danglingShdJ.failures.join(' ')).toContain('dangling symlink');
    expect(existsSync(danglingTarget)).toBe(false);

    // 2. Blocking policy fixture (validated RED assertion + Seal BLOCK with rule_id): shadow exits 0 advisory while preserving verdict/rule_ids.
    const failRepo = makeConsumerRepo('expect(1).toBe(2);');
    const verdictDir = join(failRepo.changeDir, '.harness', 'gate-verdicts');
    mkdirSync(verdictDir, { recursive: true });
    writeFileSync(join(verdictDir, '1000.json'), JSON.stringify({
      verdict: 'BLOCK',
      trust_score: 40,
      blocking_issues: [{ rule_id: 'TW900', severity: 'HIGH', evidence: 'blocker' }],
    }));
    const failEnf = runAction({
      ORCA_WORKDIR: failRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'enforce',
      ORCA_RESULT_PATH: join(failRepo.outDir, 'fail-enf.json'),
    });
    const failReceiptBeforeShadow = readFileSync(join(failRepo.changeDir, '.orca-verify.json'));
    const failShd = runAction({
      ORCA_WORKDIR: failRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_RESULT_PATH: join(failRepo.outDir, 'fail-shd.json'),
      GITHUB_STEP_SUMMARY: join(failRepo.outDir, 'fail-shd.md'),
      GITHUB_OUTPUT: join(failRepo.outDir, 'fail-shd.out'),
    });
    expect(failEnf.status).toBe(1);
    expect(failShd.status).toBe(0);
    const failEnfJ = JSON.parse(readFileSync(join(failRepo.outDir, 'fail-enf.json'), 'utf8'));
    const failShdJ = JSON.parse(readFileSync(join(failRepo.outDir, 'fail-shd.json'), 'utf8'));
    expect(failEnfJ.failure_kind).toBe('policy');
    expect(failEnfJ.advisory).toBe(false);
    expect(failShdJ.failure_kind).toBe('policy');
    expect(failShdJ.advisory).toBe(true);
    expect(failShdJ.would_block).toBe(true);
    expect(failShdJ.verdict).toBe('fail');
    expect(failShdJ.verdict).toBe(failEnfJ.verdict);
    expect(failShdJ.execution_outcome).toBe('red');
    expect(failShdJ.rule_ids).toEqual(['TW900']);
    expect(failShdJ.rule_ids).toEqual(failEnfJ.rule_ids);
    expect(failShdJ.seal).toEqual(failEnfJ.seal);
    expect(failShdJ.evidence_refs.diff_sha256).toBe(failEnfJ.evidence_refs.diff_sha256);
    expect(failShdJ.evidence_refs.tree_sha256).toBe(failEnfJ.evidence_refs.tree_sha256);
    expect(failShdJ.evidence_refs.report_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(failEnfJ.evidence_refs.report_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(failShdJ.failures).toEqual(failEnfJ.failures);
    expect(readFileSync(join(failRepo.changeDir, '.orca-verify.json'))).toEqual(failReceiptBeforeShadow);
    const failShdSummary = readFileSync(join(failRepo.outDir, 'fail-shd.md'), 'utf8');
    expect(failShdSummary).toContain('[SHADOW · would-block]');
    expect(failShdSummary).toContain('Validated policy failure emitted as a non-blocking advisory outcome');
    expect(readFileSync(join(failRepo.outDir, 'fail-shd.out'), 'utf8')).toContain('check-identity=orca-verify:shadow');

    // 3. Inconclusive execution error (syntax error in test file) MUST fail closed even in shadow mode.
    const compileErrRepo = makeConsumerRepo('const broken = {{{;');
    const compileEnf = runAction({
      ORCA_WORKDIR: compileErrRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'enforce',
      ORCA_RESULT_PATH: join(compileErrRepo.outDir, 'comp-enf.json'),
    });
    const compileShd = runAction({
      ORCA_WORKDIR: compileErrRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_RESULT_PATH: join(compileErrRepo.outDir, 'comp-shd.json'),
      GITHUB_STEP_SUMMARY: join(compileErrRepo.outDir, 'comp-shd.md'),
    });
    expect(compileEnf.status).toBe(1);
    expect(compileShd.status).toBe(1);
    const compShdJ = JSON.parse(readFileSync(join(compileErrRepo.outDir, 'comp-shd.json'), 'utf8'));
    expect(compShdJ.failure_kind).toBe('execution-error');
    expect(compShdJ.execution_outcome).toBe('inconclusive');
    expect(compShdJ.advisory).toBe(false);
    expect(readFileSync(join(compileErrRepo.outDir, 'comp-shd.md'), 'utf8')).toContain('fail-closed');

    // 4. Evidence-integrity failures (stale prior receipt, coverage-only, forged receipt) MUST fail closed in shadow mode.
    const noopScript = join(passRepo.outDir, 'noop.mjs');
    writeFileSync(noopScript, 'process.exit(0);\n');
    const staleShd = runAction({
      ORCA_WORKDIR: passRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_CLI_ENTRY: noopScript,
      ORCA_VALIDATOR_ROOT: resolve('.'),
      ORCA_RESULT_PATH: join(passRepo.outDir, 'stale-shd.json'),
    });
    expect(staleShd.status).toBe(1);
    const staleShdJ = JSON.parse(readFileSync(join(passRepo.outDir, 'stale-shd.json'), 'utf8'));
    expect(staleShdJ.failure_kind).toBe('evidence-invalid');
    expect(staleShdJ.advisory).toBe(false);

    const covScript = join(passRepo.outDir, 'cov.mjs');
    writeFileSync(covScript, [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('orca/changes/demo/.orca-verify.json', JSON.stringify({ version: 1, mode: 'coverage-only', passed: true }));",
      'process.exit(0);',
      '',
    ].join('\n'));
    const covShd = runAction({
      ORCA_WORKDIR: passRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_CLI_ENTRY: covScript,
      ORCA_VALIDATOR_ROOT: resolve('.'),
      ORCA_RESULT_PATH: join(passRepo.outDir, 'cov-shd.json'),
    });
    expect(covShd.status).toBe(1);
    const covShdJ = JSON.parse(readFileSync(join(passRepo.outDir, 'cov-shd.json'), 'utf8'));
    expect(covShdJ.failure_kind).toBe('evidence-invalid');
    expect(covShdJ.advisory).toBe(false);
    // Original canonical receipt stays preserved byte-for-byte after failed shadow run too.
    expect(readFileSync(passReceiptPath)).toEqual(priorBytes);

    // 4b. Unexpected runner exit status (2) on a RED receipt stays execution-error (never advisory).
    const redReceiptBytes = failReceiptBeforeShadow.toString('utf8');
    const badExitScript = join(failRepo.outDir, 'bad-exit.mjs');
    writeFileSync(badExitScript, [
      "import { writeFileSync } from 'node:fs';",
      `const r = ${JSON.stringify(JSON.parse(redReceiptBytes))};`,
      'r.timestamp = new Date(Date.now() + 1000).toISOString();',
      "writeFileSync('orca/changes/demo/.orca-verify.json', JSON.stringify(r));",
      'process.exit(2);',
      '',
    ].join('\n'));
    const badExitShd = runAction({
      ORCA_WORKDIR: failRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_CLI_ENTRY: badExitScript,
      ORCA_VALIDATOR_ROOT: resolve('.'),
      ORCA_RESULT_PATH: join(failRepo.outDir, 'bad-exit.json'),
    });
    expect(badExitShd.status).toBe(1);
    const badExitJ = JSON.parse(readFileSync(join(failRepo.outDir, 'bad-exit.json'), 'utf8'));
    expect(badExitJ.failure_kind).toBe('execution-error');
    expect(badExitJ.advisory).toBe(false);

    // 5. Missing evidence and execution errors ALWAYS fail closed even in shadow mode.
    const missShd = runAction({
      ORCA_WORKDIR: failRepo.root,
      ORCA_CHANGE: 'no-such-change',
      ORCA_MODE: 'shadow',
      ORCA_RESULT_PATH: join(failRepo.outDir, 'miss-shd.json'),
    });
    expect(missShd.status).toBe(1);
    const missJ = JSON.parse(readFileSync(join(failRepo.outDir, 'miss-shd.json'), 'utf8'));
    expect(missJ.verdict).toBe('missing-evidence');
    expect(missJ.advisory).toBe(false);

    const errShd = runAction({
      ORCA_WORKDIR: failRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'shadow',
      ORCA_CMD: join(failRepo.outDir, 'missing-bin'),
      ORCA_CLI_ENTRY: '',
      ORCA_RESULT_PATH: join(failRepo.outDir, 'err-shd.json'),
    });
    expect(errShd.status).toBe(1);
    const errJ = JSON.parse(readFileSync(join(failRepo.outDir, 'err-shd.json'), 'utf8'));
    expect(errJ.verdict).toBe('error');
    expect(errJ.advisory).toBe(false);

    // 6. Invalid mode fails closed without a misleading shadow footer.
    const badMode = runAction({
      ORCA_WORKDIR: failRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_MODE: 'warn',
      ORCA_RESULT_PATH: join(failRepo.outDir, 'bad-mode.json'),
      GITHUB_STEP_SUMMARY: join(failRepo.outDir, 'bad-mode.md'),
    });
    expect(badMode.status).toBe(1);
    expect(JSON.parse(readFileSync(join(failRepo.outDir, 'bad-mode.json'), 'utf8')).verdict).toBe('error');
    expect(readFileSync(join(failRepo.outDir, 'bad-mode.md'), 'utf8')).not.toContain('SHADOW mode:');

    // 7. Repo/PR files cannot select shadow mode when ORCA_MODE is unset.
    writeFileSync(join(failRepo.root, '.orca-mode'), 'shadow\n');
    writeFileSync(join(failRepo.root, 'orca', 'config.yaml'), 'mode: shadow\n');
    git(failRepo.root, ['add', '-A']);
    git(failRepo.root, ['commit', '-m', 'attempt shadow override']);
    const untrusted = runAction({
      ORCA_WORKDIR: failRepo.root,
      ORCA_CHANGE: 'demo',
      ORCA_RESULT_PATH: join(failRepo.outDir, 'untrusted.json'),
    });
    expect(untrusted.status).toBe(1);
    const untrustedJ = JSON.parse(readFileSync(join(failRepo.outDir, 'untrusted.json'), 'utf8'));
    expect(untrustedJ.mode).toBe('enforce');
    expect(untrustedJ.advisory).toBe(false);
  }, 60_000);
});
