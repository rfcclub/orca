import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stringify as toYaml } from 'yaml';

const ACTION_SCRIPT = resolve('scripts/ci-verify-action.mjs');
const ACTION_YML = resolve('action.yml');
const ORCA_CLI = resolve('dist/cli/index.js');
const REPO_NODE_MODULES = resolve('node_modules');
const dirs: string[] = [];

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

    // Missing change folder
    const missing = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'no-such-change',
      ORCA_RESULT_PATH: join(c.outDir, 'missing.json'),
    });
    expect(missing.status).toBe(1);
    expect(JSON.parse(readFileSync(join(c.outDir, 'missing.json'), 'utf8')).verdict).toBe('missing-evidence');

    // Runner error (binary does not exist)
    const runnerErr = runAction({
      ORCA_WORKDIR: c.root,
      ORCA_CHANGE: 'demo',
      ORCA_CMD: join(c.outDir, 'does-not-exist'),
      ORCA_CLI_ENTRY: '',
      ORCA_RESULT_PATH: join(c.outDir, 'runner-err.json'),
    });
    expect(runnerErr.status).toBe(1);
    expect(JSON.parse(readFileSync(join(c.outDir, 'runner-err.json'), 'utf8')).verdict).toBe('error');

    // Fake runner exiting 0 with no receipt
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

    // Fake runner exiting 0 with coverage-only receipt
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

  it('surfaces effective Seal code verdict without letting task PASS or plan PASS hide a change BLOCK', () => {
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
    expect(json.seal.status).toBe('present');
    expect(json.seal.verdict).toBe('BLOCK');
    expect(json.seal.scope).toBe('change');
    expect(json.seal.blocking_issues_count).toBe(1);
    expect(readFileSync(c.summaryPath, 'utf8')).toContain('`BLOCK` (scope: `change`)');
    expect(readFileSync(c.outputPath, 'utf8')).toContain('seal-verdict=BLOCK');

    // Pending recheck marker fails closed to BLOCK even after a change-level PASS.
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
    const pendingJson = JSON.parse(readFileSync(join(c.outDir, 'pending.json'), 'utf8'));
    expect(pendingJson.seal.verdict).toBe('BLOCK');
    expect(pendingJson.seal.recheck_pending).toBe(true);
  });

  it('never interpolates inputs directly inside action.yml run blocks', () => {
    const yml = readFileSync(ACTION_YML, 'utf8');
    const runBlocks = [...yml.matchAll(/run:\s*\|\n((?:[ \t]+.*\n?)*)/g)].map(m => m[1] ?? '');
    expect(runBlocks.length).toBeGreaterThan(0);
    for (const block of runBlocks) {
      expect(block).not.toContain('${{ inputs.');
    }
    expect(yml).toContain("using: 'composite'");
    expect(yml).toContain('ORCA_CHANGE: ${{ inputs.change }}');
    expect(yml).toContain('ORCA_BASE: ${{ inputs.base }}');
  });
});
