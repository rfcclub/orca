import { afterEach, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  return { root, change, base, run, fix, issue, issueFile, receipt };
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
