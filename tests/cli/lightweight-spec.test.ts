import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGateCode } from '../../src/harness/gate-code.ts';
import { readLatestVerdicts } from '../../src/harness/gate-plan.ts';

const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
const modules = fileURLToPath(new URL('../../node_modules', import.meta.url));
const line = '- AC-1: WHEN the value is read THEN it is two.';
const spec = '# Value spec\n\n## Acceptance Criteria\n' + line + '\n';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const roots: string[] = [];

function project(mode: 'local' | 'github' = 'local', overrides: { test?: string; approved?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orca-lightweight-spec-'));
  roots.push(root);
  const change = join(root, 'orca', 'changes', 'value-fix');
  mkdirSync(change, { recursive: true });
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(root, '.gitignore'), 'node_modules\n.orca-*.json\nissue.json\ngh-calls\n');
  writeFileSync(join(root, 'source.js'), 'export const value = 1;\n');
  const selection = overrides.test ?? "it('[AC-1] reads the value', () => expect(value).toBe(2));";
  writeFileSync(join(root, 'tests/value.test.js'), "import {it, expect} from 'vitest';\nimport {value} from '../source.js';\n" + selection + '\n');
  writeFileSync(join(change, '.traceability.yaml'), 'scenarios:\n  - scenario: AC-1\n    test: tests/value.test.js\n    status: passing\n');
  const source = mode === 'local' ? 'local:spec.md' : 'github:owner/repo#12';
  const section = mode === 'local' ? spec : line + '\n';
  writeFileSync(join(change, 'intent.md'), '# Intent\n\n## Problem\nValue is wrong.\n\n## Intent Approval\nStatus: ' +
    (overrides.approved === false ? 'DRAFT' : 'APPROVED') + '\nSpec Source: ' + source + '\nSpec SHA-256: ' + hash(section) + '\n');
  if (mode === 'local') writeFileSync(join(change, 'spec.md'), spec);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const issueFile = join(root, 'issue.json');
  const issue = (body: string) => writeFileSync(issueFile, JSON.stringify({ number: 12, body }));
  issue('No criteria here');
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GH_FIXTURE_CALLS"\n' +
    '[ "$*" = "api repos/owner/repo/issues/12" ] || exit 74\ncat "$GH_FIXTURE_ISSUE"\n', { mode: 0o755 });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q'); git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid','commit','-qm','fixture');
  symlinkSync(modules, join(root, 'node_modules'), 'dir');
  const base = git('rev-parse', 'HEAD').trim();
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env: {
      ...process.env, PATH: bin + delimiter + process.env.PATH, GH_FIXTURE_ISSUE: issueFile, GH_FIXTURE_CALLS: join(root, 'gh-calls'),
    } });
    return { ...result, combined: result.stdout + result.stderr };
  };
  const fix = () => writeFileSync(join(root, 'source.js'), 'export const value = 2;\n');
  const receipt = (file = '.orca-verify.json') => JSON.parse(readFileSync(join(change, file), 'utf8'));
  return { root, change, base, run, fix, issue, issueFile, receipt, bin, git };
}

afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

it('records real RED and verifies replay against the accepted local spec without design or tasks', () => {
  const p = project();
  const digest = p.run('spec-digest', 'value-fix', 'local:spec.md');
  expect(digest.status, digest.combined).toBe(0);
  expect(digest.stdout).toContain(hash(spec));
  const red = p.run('record-red', 'value-fix');
  expect(red.status, red.combined).toBe(0);
  expect(p.receipt('.orca-red.json').execution.assertions[0].id).toBe('AC-1');
  p.fix();
  const green = p.run('verify', 'value-fix', '--base', p.base);
  expect(green.status, green.combined).toBe(0);
  expect(p.receipt().spec_source).toEqual({ source: 'local:spec.md', sha256: hash(spec) });
  expect(p.receipt().replay.base.outcome).toBe('red');
  expect(p.receipt().replay.head.outcome).toBe('green');
  expect(readdirSync(p.change).filter(file => ['tasks.md', 'design.md', 'plan.json'].includes(file))).toEqual([]);
  expect(() => readFileSync(join(p.root, 'gh-calls'))).toThrow();
}, 30000);

it.skipIf(process.platform === 'win32')('uses the selected issue section, rechecks it and rejects drift or missing access', () => {
  const p = project('github');
  p.issue('# Context\n\n## Acceptance Criteria\n' + line + '\n## Other\nUnrelated prose.\n');
  const inventory = p.run('check-contract', 'value-fix', '--json', '--resolve-github');
  expect(inventory.status, inventory.combined).toBe(0);
  expect(JSON.parse(inventory.stdout).obligations[0].source).toEqual({ file: 'github:owner/repo#12', line: 4 });
  expect(p.run('check-contract', 'value-fix', '--json').status).toBe(1);
  p.fix();
  const verified = p.run('verify', 'value-fix', '--base', p.base);
  expect(verified.status, verified.combined).toBe(0);
  expect(p.receipt().spec_source).toEqual({ source: 'github:owner/repo#12', sha256: hash(line + '\n') });
  expect(readdirSync(p.change)).not.toContain('spec.md');
  p.issue('## Acceptance Criteria\n' + line.replace('two', 'three') + '\n');
  const archive = p.run('archive', 'value-fix');
  expect(archive.combined).toContain('approved spec source changed');
  expect(archive.status).toBe(1);
  const stale = p.run('verify', 'value-fix', '--base', p.base);
  expect(stale.combined).toContain('approved spec source changed');
  expect(stale.status).toBe(1);
  expect(p.receipt().passed).toBe(false);
  rmSync(p.issueFile);
  const unavailable = p.run('verify', 'value-fix', '--base', p.base);
  expect(unavailable.combined).toContain('issue spec unavailable');
  expect(unavailable.status).toBe(1);
}, 30000);

it('does not accept a draft, standalone GREEN or coverage-only bookkeeping', () => {
  const draft = project('local', { approved: false });
  expect(draft.run('record-red', 'value-fix').combined).toContain('approved intent');
  const p = project();
  p.fix();
  const green = p.run('verify', 'value-fix');
  expect(green.combined).toContain('--base is required');
  expect(green.status).toBe(1);
  const summary = p.run('verify', 'value-fix', '--coverage-only');
  expect(summary.status).toBe(1);
}, 30000);

it('requires the selected test to fail for the mapped behavior: an unrelated failure is not RED', () => {
  const p = project('local', { test: "it('[AC-1]', () => expect(value).toBe(1));\nit('unrelated', () => expect(value).toBe(2));" });
  const result = p.run('record-red', 'value-fix');
  expect(result.status).toBe(1);
  expect(p.receipt('.orca-red.json').red_recorded).toBe(false);
}, 30000);

it('does not let a lightweight source hide a full spec or its required Properties', () => {
  const p = project();
  const dir = join(p.change, 'specs', 'shared');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'spec.md'), '# Shared Specification\n### Requirement: Required\nMUST hold.\n#### Property: Invariant\n');
  const result = p.run('verify', 'value-fix', '--base', p.base);
  expect(result.combined).toContain('cannot be combined with full-workflow artifacts');
  expect(result.status).toBe(1);
}, 30000);

it('detects an issue edit during the same execution', () => {
  if (process.platform === 'win32') return;
  const p = project('github', { test: "it('[AC-1]', () => expect(value).toBe(2));" });
  // First fetch returns the approved bytes, every subsequent fetch a changed contract.
  writeFileSync(join(p.root, 'bin', 'gh'), [
    '#!/bin/sh',
    'if [ -f "$GH_FIXTURE_CALLS" ]; then cat "$GH_FIXTURE_ISSUE.changed";',
    'else touch "$GH_FIXTURE_CALLS"; cat "$GH_FIXTURE_ISSUE"; fi',
  ].join('\n'), { mode: 0o755 });
  p.issue('## Acceptance Criteria\n' + line + '\n');
  writeFileSync(p.issueFile + '.changed', JSON.stringify({ number: 12, body: '## Acceptance Criteria\n' + line.replace('two', 'three') + '\n' }));
  p.fix();
  const verification = p.run('verify', 'value-fix', '--base', p.base);
  expect(verification.combined).toContain('approved spec source changed');
  expect(verification.status).toBe(1);
}, 30000);

it('admits an approved lightweight spec without a plan verdict but holds shipping until code and executable evidence pass', async () => {
  const p = project();
  const plan = p.run('gate-plan', 'value-fix');
  expect(plan.status, plan.combined).toBe(0);
  expect(plan.combined).toContain('not applicable');
  expect(() => readFileSync(join(p.change, '.harness', 'locked-criteria.json'))).toThrow();
  p.fix();
  await gate(p);
  const withoutReplay = p.run('gate-pipeline');
  expect(withoutReplay.status, withoutReplay.combined).toBe(1);
  const verified = p.run('verify', 'value-fix', '--base', p.base);
  expect(verified.status, verified.combined).toBe(0);
  const pipeline = p.run('gate-pipeline');
  expect(pipeline.status, pipeline.combined).toBe(0);
  expect(pipeline.combined).toContain('Pipeline decision: SHIP');
  await gate(p, undefined, 'REVISE');
  expect(p.run('gate-pipeline').combined).toContain('not a passing verdict');
  await gate(p, undefined, 'ESCALATE_TO_REVIEWER');
  const review = p.run('gate-pipeline');
  expect(review.status, review.combined).toBe(1);
  expect(review.combined).toContain('Pipeline decision: REQUEST_REVIEWERS');
  expect(review.combined).toContain('commit, push and open or update the pull request');
  await gate(p);
  writeFileSync(join(p.root, 'source.js'), 'export const value = 2; // new diff\n');
  const reverified = p.run('verify', 'value-fix', '--base', p.base);
  expect(reverified.status, reverified.combined).toBe(0);
  expect(p.run('gate-pipeline').combined).toContain('no longer matches the current diff');
  writeFileSync(join(p.change, 'spec.md'), spec.replace('two', 'three'));
  expect(p.run('gate-plan', 'value-fix').combined).toContain('approved spec source changed');
  expect(p.run('gate-pipeline').status).toBe(1);
}, 40000);

async function gate(p: ReturnType<typeof project>, duringReview?: () => void, verdict = 'PASS') {
  writeFileSync(join(p.change, 'self-check.md'),
    '# Self-Check\n\n## Claims\n- fix: value is two\n\n## Evidence\n```json\n[]\n```\n');
  let specSeen: unknown;
  await runGateCode({ changeDir: p.change, projectRoot: p.root, sealReviewFn: async (input: unknown) => {
    specSeen = (input as { spec: unknown }).spec;
    duringReview?.();
    return { verdict, trust_score: 100, blocking_issues: [], next_action: 'none' };
  } });
  return specSeen;
}

it('passes the approved local criteria to the code reviewer', async () => {
  const p = project();
  p.fix();
  expect(await gate(p)).toContain(line);
}, 30000);

it.skipIf(process.platform === 'win32')('passes only the approved issue criteria to code review and refuses changing issue text', async () => {
  const p = project('github');
  vi.stubEnv('PATH', p.bin + delimiter + process.env.PATH);
  vi.stubEnv('GH_FIXTURE_ISSUE', p.issueFile);
  vi.stubEnv('GH_FIXTURE_CALLS', join(p.root, 'gh-calls'));
  try {
    p.fix();
    p.issue('# Issue\nUnapproved prose.\n## Acceptance Criteria\n' + line + '\n## Outro\nOther prose.\n');
    const seen = await gate(p);
    expect(seen).toContain(line);
    expect(seen).not.toContain('Unapproved prose');
    const dir = join(p.change, '.harness', 'gate-verdicts');
    const before = readdirSync(dir);
    const approved = readFileSync(p.issueFile, 'utf8');
    // The final read of the approved source throws; the prior PASS is superseded by a stated BLOCK,
    // never by a new passing verdict, and the run leaves no marker behind.
    await expect(gate(p, () => p.issue('## Acceptance Criteria\n' + line.replace('two', 'three') + '\n')))
      .rejects.toThrow('approved spec source changed');
    const added = readdirSync(dir).filter(name => !before.includes(name));
    expect(added).toHaveLength(1);
    const receipt = JSON.parse(readFileSync(join(dir, added[0]!), 'utf8'));
    expect(receipt.verdict).toBe('BLOCK');
    expect(receipt.blocking_issues[0].rule_id).toBe('GATE_RUN_ABORTED');
    expect(readdirSync(join(p.change, '.harness', '.gate-code-recheck-pending'))).toEqual([]);
    expect(readLatestVerdicts(p.change).code?.verdict).toBe('BLOCK');
    // A later valid run in the same process clears the blocked state.
    writeFileSync(p.issueFile, approved);
    await gate(p);
    expect(readLatestVerdicts(p.change).code?.verdict).toBe('PASS');
  } finally {
    vi.unstubAllEnvs();
  }
}, 30000);

it('bulk verify replays a valid lightweight receipt without replacing it and refuses stale evidence', () => {
  const p = project();
  p.fix();
  const verified = p.run('verify', 'value-fix', '--base', p.base);
  expect(verified.status, verified.combined).toBe(0);
  const path = join(p.change, '.orca-verify.json');
  const before = readFileSync(path, 'utf8');
  const bulk = p.run('verify');
  expect(bulk.status, bulk.combined).toBe(0);
  expect(bulk.combined).toContain('RED/GREEN');
  expect(readFileSync(path, 'utf8')).toBe(before);
  writeFileSync(join(p.change, 'spec.md'), spec.replace('two', 'three'));
  const stale = p.run('verify');
  expect(stale.status).toBe(1);
  expect(stale.combined).toContain('approved spec source changed');
  expect(readFileSync(path, 'utf8')).toBe(before);
}, 40000);

it('prints usage instead of a stack trace for missing spec-digest arguments', () => {
  const p = project();
  const result = p.run('spec-digest');
  expect(result.status).toBe(1);
  expect(result.combined.trim()).toBe('Usage: orca spec-digest <name> <local:spec.md | github:owner/repo#number>');
});

it('requires a new lightweight code review after the Git revision changes', async () => {
  const p = project();
  p.fix();
  await gate(p);
  const diff = p.git('diff', 'HEAD', '--', 'source.js');
  expect(diff).not.toBe('');
  p.git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-qm', 'update review baseline');
  expect(p.git('diff', 'HEAD', '--', 'source.js')).toBe(diff);

  const verified = p.run('verify', 'value-fix', '--base', p.base);
  expect(verified.status, verified.combined).toBe(0);
  const stale = p.run('gate-pipeline');
  expect(stale.status).toBe(1);
  expect(stale.combined).toContain('no longer matches the current Git revision');

  await gate(p);
  const current = p.run('gate-pipeline');
  expect(current.status, current.combined).toBe(0);
  expect(current.combined).toContain('Pipeline decision: SHIP');
}, 40000);

it('does not record a lightweight code verdict if the Git revision changes during review', async () => {
  const p = project();
  p.fix();
  await expect(gate(p, () => {
    p.git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--allow-empty', '-qm', 'update review baseline');
  })).rejects.toThrow('Reviewed revision changed during gate-code');
  expect(() => readdirSync(join(p.change, '.harness', 'gate-verdicts'))).toThrow();
}, 30000);

it('permits full-workflow headings in examples but rejects actual headings in a local spec', () => {
  const p = project();
  const example = ['# Example', '```markdown', '### Requirement: Example', '```',
    '<!--', '#### Property: Illustration', '-->', ''].join('\n');
  const file = join(p.change, 'spec.md');
  writeFileSync(file, example + spec);
  const literal = p.run('spec-digest', 'value-fix', 'local:spec.md');
  expect(literal.status, literal.combined).toBe(0);
  expect(literal.combined).toContain(hash(example + spec));
  writeFileSync(file, '### Requirement: Actual <!-- note -->\n' + spec);
  const actual = p.run('spec-digest', 'value-fix', 'local:spec.md');
  expect(actual.status).toBe(1);
  expect(actual.combined).toContain('must use the full workflow');
});

it('refuses to force-archive mixed Lightweight and Standard artifacts', () => {
  const p = project();
  const dir = join(p.change, 'specs', 'shared');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'spec.md'), '# Shared Specification\n');
  const mixed = p.run('archive', 'value-fix', '--force', '--reason', 'fixture');
  expect(mixed.status).toBe(1);
  expect(mixed.combined).toContain('cannot be combined with full-workflow artifacts');
  expect(readdirSync(p.change)).toContain('specs');

  rmSync(join(p.change, 'specs'), { recursive: true });
  const clean = p.run('archive', 'value-fix', '--force', '--reason', 'fixture');
  expect(clean.status, clean.combined).toBe(0);
  expect(clean.combined).toContain('Forced archive');
});

it('preserves Standard trust memory when a later diff check refuses the verdict', async () => {
  const p = project();
  writeFileSync(join(p.change, 'intent.md'), '# Intent\n');
  p.fix();
  await expect(gate(p, () => {
    writeFileSync(join(p.root, 'source.js'), 'export const value = 3;\n');
  })).rejects.toThrow('Reviewed diff changed');
  expect(readFileSync(join(p.change, '.harness', 'trust-memory.json'), 'utf8').trim()).not.toBe('');
  expect(() => readdirSync(join(p.change, '.harness', 'gate-verdicts'))).toThrow();
}, 30000);

it('reviews staged new files and refuses untracked paths or a changed diff in the pipeline', async () => {
  const p = project();
  const added = join(p.root, 'helper.js');
  writeFileSync(added, 'export const label = "value";\n');
  await expect(gate(p)).rejects.toThrow('Untracked paths are not in the Lightweight code diff');
  expect(() => readdirSync(join(p.change, '.harness', 'gate-verdicts'))).toThrow();

  p.git('add', 'helper.js');
  p.fix();
  await gate(p);
  const verified = p.run('verify', 'value-fix', '--base', p.base);
  expect(verified.status, verified.combined).toBe(0);
  expect(p.run('gate-pipeline').combined).toContain('Pipeline decision: SHIP');

  const extra = join(p.root, 'another-helper.js');
  writeFileSync(extra, 'export const label = "other";\n');
  const untracked = p.run('gate-pipeline');
  expect(untracked.status).toBe(1);
  expect(untracked.combined).toContain('Untracked paths are not in the Lightweight code diff');
  rmSync(extra);

  writeFileSync(added, 'export const label = "changed";\n');
  const stale = p.run('gate-pipeline');
  expect(stale.status).toBe(1);
  expect(stale.combined).toContain('no longer matches the current diff');
}, 40000);

it('does not treat a self-check as a substitute for the Lightweight code diff', async () => {
  const p = project();
  await expect(gate(p)).rejects.toThrow('requires a non-empty change against Git HEAD');
}, 30000);

it('retains Lightweight approval fields with trailing HTML annotations', () => {
  const p = project();
  const path = join(p.change, 'intent.md');
  writeFileSync(path, readFileSync(path, 'utf8')
    .replace(/^Spec Source: .+$/m, '$& <!-- reviewed source -->')
    .replace(/^Spec SHA-256: .+$/m, '$& <!-- reviewed digest -->'));
  p.fix();
  const missingBase = p.run('verify', 'value-fix');
  expect(missingBase.status).toBe(1);
  expect(missingBase.combined).toContain('--base is required for lightweight spec RED/GREEN replay');
  const verified = p.run('verify', 'value-fix', '--base', p.base);
  expect(verified.status, verified.combined).toBe(0);
  expect(p.receipt().spec_source).toEqual({ source: 'local:spec.md', sha256: hash(spec) });
}, 30000);
