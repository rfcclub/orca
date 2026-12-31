import { it, expect } from 'vitest';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const cli = process.env.ORCA_TEST_CLI ?? fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
const gateModule = '../../dist/harness/gate-plan.js';
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orca-loop-cli-')), dir = join(root, 'orca/changes/toy');
  mkdirSync(join(dir, 'specs/toy'), { recursive: true }); mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  for (const [name, id, n] of [['a', 'T1', 2], ['b', 'T2', 3]]) {
    writeFileSync(join(root, `${name}.js`), 'export const value=0;');
    writeFileSync(join(root, `tests/${name}.test.js`), `import{it,expect}from'vitest';import{value}from'../${name}.js';it('[${id}]',()=>expect(value).toBe(${n}));`);
  }
  execFileSync('git', ['init', '-q', '-b', 'work/toy'], { cwd: root }); execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'base'], { cwd: root });
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  writeFileSync(join(dir, 'intent.md'), '# Intent\n\n## Success Criteria\n- SC-1 Complete both required values\n\n## Intent Approval\nStatus: APPROVED\n');
  const plan = { schema_version: '1.0', change_id: 'toy', traces_to: { target: 'INTENT', status: 'RESOLVED' },
    tasks: [['a', 'T1', 2], ['b', 'T2', 3]].map(([a, id, n]) => ({ id, status: 'pending',
      behavior: `SC-1 ${a} value equals ${n}`, acceptance: `${a} value equals ${n}`, files: [`${a}.js`],
      test: `tests/${a}.test.js`, assertion: `[${id}]`, consumes: [], produces: [] })),
    escalation: { max_improvement_iterations: 2 } };
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
  writeFileSync(join(dir, 'specs/toy/spec.md'), `## ADDED Requirements\n\n### Requirement: A\nA MUST return its required value.\n\n#### Scenario: Value\n- **WHEN** a runs\n- **THEN** a value equals 2\n\n### Requirement: B\nB MUST return its required value.\n\n#### Scenario: Value\n- **WHEN** b runs\n- **THEN** b value equals 3\n`);
  writeFileSync(join(dir, '.traceability.yaml'), 'scenarios:\n  - scenario: a-value\n    test: tests/a.test.js\n    assertion: "[T1]"\n  - scenario: b-value\n    test: tests/b.test.js\n    assertion: "[T2]"\n');
  writeFileSync(join(dir, 'self-check.md'), 'Human-authored review; preserve this file.\n');
  const driver = join(root, 'driver.cjs');
  writeFileSync(driver, `const fs=require('fs'),p=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const t=p.call.task,n=t.id==='T1'?2:3;
console.log(JSON.stringify({files:{[t.files[0]]:'export const value='+n+';'}}));`);
  const configPath = join(root, 'loop.config.json');
  writeFileSync(configPath, JSON.stringify({ pilotfishModule: process.env.ORCA_TEST_PILOTFISH_MODULE ?? require.resolve('@gotako/pilotfish'),
    roles: { apply: 'fixture' }, driver: { command: process.execPath, args: [driver, '{promptFile}', '{maxTokens}'], env: [] } }));
  const gate = await import(gateModule);
  expect((await gate.runGatePlan({ changeDir: dir })).verdict).toBe('PASS');
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 60000 });
  return { root, dir, configPath, run, clean: () => rmSync(root, { recursive: true, force: true }) };
}

it('loop CLI completes two actual RED/Pilotfish/GREEN tasks and fresh verification without GitHub', async () => {
  const f = await fixture();
  try {
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const state = JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8'));
    expect(state.status).toBe('complete');
    const plan = JSON.parse(readFileSync(join(f.dir, 'plan.json'), 'utf8'));
    expect(plan.tasks.map((t: any) => [t.status, t.red.outcome, t.green.outcome])).toEqual([
      ['complete', 'red', 'green'], ['complete', 'red', 'green'],
    ]);
    expect(JSON.parse(readFileSync(join(f.dir, '.orca-verify.json'), 'utf8')).execution_verified).toBe(true);
    expect(readFileSync(join(f.dir, 'self-check.md'), 'utf8')).toBe('Human-authored review; preserve this file.\n');
    writeFileSync(join(f.root, 'a.js'), readFileSync(join(f.root, 'a.js'), 'utf8') + '\n// Unreviewed edit that keeps tests green\n');
    const stale = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(stale.status, stale.stdout + stale.stderr).toBe(2);
    expect(stale.stdout).toMatch(/stale.*gate|stale PASS/i);
  } finally { f.clean(); }
}, 60000);

it('loop CLI stops after task quota and resumes the remaining task', async () => {
  const f = await fixture();
  try {
    const args = ['loop', 'toy', '--config', f.configPath, '--max-tasks', '1'];
    const first = f.run(args);
    expect(first.status, first.stdout + first.stderr).toBe(2);
    expect(first.stdout).toContain('Task budget exhausted');
    const before = JSON.parse(readFileSync(join(f.dir, 'plan.json'), 'utf8')).tasks[0].green.report_sha256;
    const second = f.run(args);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(f.dir, 'plan.json'), 'utf8')).tasks[0].green.report_sha256).toBe(before);
  } finally { f.clean(); }
}, 60000);

it('local ready polling consumes a ready marker and runs the same bounded controller', async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.dir, '.harness/loop-ready.json'), '{"version":1,"ready":true}');
    const result = f.run(['loop-watch', '--once', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8')).status).toBe('complete');
    expect(existsSync(join(f.dir, '.harness/loop-ready.json'))).toBe(false);
    expect(existsSync(join(f.dir, '.harness/loop-ready.consumed.json'))).toBe(true);
  } finally { f.clean(); }
}, 60000);

it('loop preserves enabled phase enforcement while task gates nest inside apply', async () => {
  const f = await fixture();
  try {
    const modulePath = '../../dist/harness/phase-json.js';
    const phases = await import(modulePath);
    const p = phases.createPhaseJson(f.dir, 'toy');
    for (const phase of p.lifecycle.slice(0, p.lifecycle.indexOf('apply'))) p.phases[phase].status = 'complete';
    phases.writePhaseJson(f.dir, p);
    execFileSync('git', ['add', '--', join(f.dir, 'phase.json')], { cwd: f.root });
    execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'track phase state'], { cwd: f.root });
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const after = phases.readPhaseJson(f.dir);
    expect(after.phases.apply.status).toBe('complete');
    expect(after.phases['gate-code'].status).toBe('complete');
    expect(after.phases.verify.status).toBe('complete');
    expect(result.stdout + result.stderr).not.toContain('--skip-state-check');
    const guardModule = '../../dist/harness/transition-guard.js';
    const { TransitionGuard } = await import(guardModule);
    expect(() => new TransitionGuard(f.dir).canEnter('finish')).not.toThrow();
    writeFileSync(join(f.root, 'a.js'), 'export const value=999;');
    expect(() => new TransitionGuard(f.dir).canEnter('finish')).toThrow(/stale PASS/);
  } finally { f.clean(); }
}, 60000);

it('newly created source is staged before recording GREEN so its gate binding remains current', async () => {
  const f = await fixture();
  try {
    const path = join(f.dir, 'plan.json'), plan = JSON.parse(readFileSync(path, 'utf8'));
    plan.tasks[0].files = ['created.js'];
    writeFileSync(path, JSON.stringify(plan, null, 2) + '\n');
    writeFileSync(join(f.root, 'tests/a.test.js'), `import{it,expect}from'vitest';import{existsSync,readFileSync}from'node:fs';it('[T1]',()=>{expect(existsSync('created.js')).toBe(true);expect(readFileSync('created.js','utf8')).toBe('export const value=2;')});`);
    const gate = await import(gateModule); expect((await gate.runGatePlan({ changeDir: f.dir })).verdict).toBe('PASS');
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { f.clean(); }
}, 60000);

it('changing driver configuration stops the loop before a second model call', async () => {
  const f = await fixture();
  try {
    const driver = join(f.root, 'driver.cjs');
    writeFileSync(driver, readFileSync(driver, 'utf8') + `\nconst config=${JSON.stringify(f.configPath)};fs.writeFileSync(config,fs.readFileSync(config,'utf8')+'\\n');`);
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(result.stdout).toMatch(/configuration.*changed/i);
    expect(JSON.parse(readFileSync(join(f.dir, 'plan.json'), 'utf8')).tasks[1].status).toBe('pending');
  } finally { f.clean(); }
}, 60000);

it('killing the controller after task one prevents orphan writes and resumes only task two', async () => {
  const f = await fixture();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const marker = join(f.root, 'second-attempt.started');
    const driver = join(f.root, 'driver.cjs');
    const original = readFileSync(driver, 'utf8');
    writeFileSync(driver, original.replace("console.log(JSON.stringify", `
if(t.id==='T2'){fs.writeFileSync(${JSON.stringify(marker)},'started');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2000);}
console.log(JSON.stringify`));
    child = spawn(process.execPath, [cli, 'loop', 'toy', '--config', f.configPath], {
      cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.resume(); child.stderr!.resume();
    const deadline = Date.now() + 30000;
    while (!existsSync(marker) && Date.now() < deadline && child.exitCode === null) {
      await new Promise(done => setTimeout(done, 25));
    }
    expect(existsSync(marker)).toBe(true);
    const before = JSON.parse(readFileSync(join(f.dir, 'plan.json'), 'utf8')).tasks[0].green.report_sha256;
    const closed = new Promise<void>(done => child!.once('close', () => done()));
    child.kill('SIGKILL');
    await closed;
    await new Promise(done => setTimeout(done, 2500));
    expect(readFileSync(join(f.root, 'b.js'), 'utf8')).toBe('export const value=0;');
    const resumed = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    const plan = JSON.parse(readFileSync(join(f.dir, 'plan.json'), 'utf8'));
    expect(plan.tasks[0].green.report_sha256).toBe(before);
    expect(JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8')).attempts).toEqual({ T1: 1, T2: 2 });
  } finally { child?.kill('SIGKILL'); f.clean(); }
}, 60000);

it('unsupported driver configuration returns a bounded handoff without starting a task', async () => {
  const f = await fixture();
  try {
    const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
    config.driver.args = ['{promptFile}'];
    writeFileSync(f.configPath, JSON.stringify(config));
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    const handoff = JSON.parse(result.stdout);
    expect(handoff.reason).toMatch(/maxTokens|cap/i);
    expect(handoff.next_command).toContain('--config');
    expect(JSON.parse(readFileSync(join(f.dir, 'plan.json'), 'utf8')).tasks.every((t: any) => t.status === 'pending')).toBe(true);
  } finally { f.clean(); }
}, 60000);

it('loop CLI finalizes the change when the last open task is an optional one skipped after the others were gated (#17)', async () => {
  const f = await fixture();
  try {
    // T2's value already holds, so its traced scenario passes in verify although its task is skipped.
    writeFileSync(join(f.root, 'b.js'), 'export const value=3;');
    execFileSync('git', ['add', 'b.js'], { cwd: f.root });
    execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'b ready'], { cwd: f.root });
    const path = join(f.dir, 'plan.json'), plan = JSON.parse(readFileSync(path, 'utf8'));
    plan.execution = 'dag'; plan.tasks[1].optional = true;
    writeFileSync(path, JSON.stringify(plan, null, 2) + '\n');
    const gate = await import(gateModule); expect((await gate.runGatePlan({ changeDir: f.dir })).verdict).toBe('PASS');
    const args = ['loop', 'toy', '--config', f.configPath, '--max-tasks', '1'];
    const first = f.run(args);
    expect(first.status, first.stdout + first.stderr).toBe(2);
    expect(first.stdout).toContain('Task budget exhausted');
    const skip = f.run(['task', 'skip', 'toy', 'T2', '--reason', 'value already holds']);
    expect(skip.status, skip.stdout + skip.stderr).toBe(0);
    const second = f.run(args);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    const state = JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8'));
    expect(state.status).toBe('complete');
    expect(state.finalized).toBe(true);
    const events = readFileSync(join(f.dir, '.harness/loop-events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(events.filter(e => e.kind === 'gate').map(e => e.detail.task)).toEqual(['T1', null]);
    expect(JSON.parse(readFileSync(join(f.dir, '.orca-verify.json'), 'utf8')).execution_verified).toBe(true);
  } finally { f.clean(); }
}, 60000);

it('loop CLI --parallel runs independent tasks in their own worktrees at once and cleans them up (#17 slice 2)', async () => {
  const f = await fixture();
  const log = mkdtempSync(join(tmpdir(), 'orca-loop-parallel-log-'));
  try {
    const path = join(f.dir, 'plan.json'), plan = JSON.parse(readFileSync(path, 'utf8'));
    plan.execution = 'dag';
    writeFileSync(path, JSON.stringify(plan, null, 2) + '\n');
    const gate = await import(gateModule); expect((await gate.runGatePlan({ changeDir: f.dir })).verdict).toBe('PASS');
    // The driver records when each call starts and ends, outside the project, and holds each call for a while.
    const driver = join(f.root, 'driver.cjs');
    writeFileSync(driver, `const fs=require('fs'),p=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const t=p.call.task,n=t.id==='T1'?2:3,log=${JSON.stringify(join(log, 'calls'))};
fs.appendFileSync(log,'start '+t.id+'\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1500);
fs.appendFileSync(log,'end '+t.id+'\\n');
console.log(JSON.stringify({files:{[t.files[0]]:'export const value='+n+';'}}));`);
    execFileSync('git', ['add', 'driver.cjs'], { cwd: f.root });
    execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'slow driver'], { cwd: f.root });
    const result = f.run(['loop', 'toy', '--config', f.configPath, '--parallel', '2']);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8')).status).toBe('complete');
    const calls = readFileSync(join(log, 'calls'), 'utf8').trim().split('\n');
    expect(calls.slice(0, 2).sort()).toEqual(['start T1', 'start T2']);
    expect(readFileSync(join(f.root, 'a.js'), 'utf8')).toBe('export const value=2;');
    expect(readFileSync(join(f.root, 'b.js'), 'utf8')).toBe('export const value=3;');
    expect(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: f.root, encoding: 'utf8' }).match(/^worktree /gm)).toHaveLength(1);
    expect(execFileSync('git', ['branch', '--list', 'work/toy--*'], { cwd: f.root, encoding: 'utf8' }).trim()).toBe('');
    expect(JSON.parse(readFileSync(join(f.dir, '.orca-verify.json'), 'utf8')).execution_verified).toBe(true);
  } finally { f.clean(); rmSync(log, { recursive: true, force: true }); }
}, 60000);

async function joinFixture(suiteExit: number | null) {
  const f = await fixture();
  const out = mkdtempSync(join(tmpdir(), 'orca-loop-suite-'));
  const path = join(f.dir, 'plan.json'), plan = JSON.parse(readFileSync(path, 'utf8'));
  plan.execution = 'dag'; plan.tasks[1].depends_on = ['T1']; plan.tasks[1].kind = 'join';
  writeFileSync(path, JSON.stringify(plan, null, 2) + '\n');
  const gate = await import(gateModule); expect((await gate.runGatePlan({ changeDir: f.dir })).verdict).toBe('PASS');
  if (suiteExit !== null) {
    // The suite records that it ran (outside the project) and what it saw, then exits with the given code.
    const marker = join(out, 'suite-ran');
    const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
    config.suite = { command: process.execPath, args: ['-e',
      `require('fs').writeFileSync(${JSON.stringify(marker)}, require('fs').readFileSync('a.js','utf8')); console.error('suite says ${suiteExit}'); process.exit(${suiteExit})`] };
    writeFileSync(f.configPath, JSON.stringify(config));
  }
  return { ...f, marker: join(out, 'suite-ran'), clean: () => { f.clean(); rmSync(out, { recursive: true, force: true }); } };
}

it('loop CLI runs the configured suite before a join task gate and completes when it passes (#17 slice 2)', async () => {
  const f = await joinFixture(0);
  try {
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(f.marker, 'utf8')).toBe('export const value=2;');   // T1 was in place when the suite ran
    const events = readFileSync(join(f.dir, '.harness/loop-events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(events.filter(e => e.kind === 'suite').map(e => e.detail)).toEqual([{ task: 'T2', passed: true }]);
  } finally { f.clean(); }
}, 60000);

it('loop CLI stops at a join when the suite fails, naming the failure (#17 slice 2)', async () => {
  const f = await joinFixture(1);
  try {
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(JSON.parse(result.stdout).reason).toBe('Full suite failed at join T2: exit 1: suite says 1');
  } finally { f.clean(); }
}, 60000);

it('loop CLI refuses a plan with a join task when no suite is configured (#17 slice 2)', async () => {
  const f = await joinFixture(null);
  try {
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).reason).toContain('join task T2 needs "suite"');
    expect(existsSync(join(f.dir, '.harness/loop-state.json'))).toBe(false);
  } finally { f.clean(); }
}, 60000);

// #17 slice 3: reviewers fan out on the gate's diff; routes choose what a failing outcome hands back.
function addReviewers(f: { configPath: string }, out: string, reviewers: Array<[string, string]>, routes?: object) {
  const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
  config.reviewers = reviewers.map(([name, stdout]) => ({ name, command: process.execPath, args: ['-e',
    `const fs=require('fs');fs.appendFileSync(${JSON.stringify(join(out, name))}, fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(${JSON.stringify(stdout)})`,
    '{diffFile}'] }));
  if (routes) config.routes = routes;
  writeFileSync(f.configPath, JSON.stringify(config));
}

it('loop CLI stops on the most severe reviewer verdict before the code gate records a pass (#17 slice 3)', async () => {
  const f = await fixture(), out = mkdtempSync(join(tmpdir(), 'orca-loop-review-'));
  try {
    addReviewers(f, out, [['lenient', '{"verdict":"PASS"}'], ['strict', '{"verdict":"REVISE","summary":"missing null check"}']],
      { REVISE: 'hammerhead' });
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    const stopped = JSON.parse(result.stdout);
    expect(stopped.reason).toBe('Code gate REVISE: reviewer strict (missing null check)');
    expect(stopped.next_command).toMatch(/^hammerhead-debug open --symptom 'T1: Code gate REVISE/);
    // Both reviewers saw the same diff, with T1's GREEN change in it; no task gate verdict was written.
    expect(readFileSync(join(out, 'strict'), 'utf8')).toContain('export const value=2;');
    expect(readFileSync(join(out, 'lenient'), 'utf8')).toBe(readFileSync(join(out, 'strict'), 'utf8'));
    const verdicts = execFileSync('ls', [join(f.dir, '.harness/gate-verdicts')], { encoding: 'utf8' }).trim().split('\n')
      .map(n => JSON.parse(readFileSync(join(f.dir, '.harness/gate-verdicts', n), 'utf8')));
    expect(verdicts.filter(v => v.task_id === 'T1')).toEqual([]);
  } finally { f.clean(); rmSync(out, { recursive: true, force: true }); }
}, 60000);

it('loop CLI completes when every reviewer passes, and a reviewer that prints no verdict blocks (#17 slice 3)', async () => {
  const f = await fixture(), out = mkdtempSync(join(tmpdir(), 'orca-loop-review-'));
  try {
    addReviewers(f, out, [['one', '{"verdict":"PASS"}'], ['two', '{"verdict":"PASS_WITH_WARNINGS","summary":"naming"}']]);
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const receipts = execFileSync('ls', [join(f.dir, '.harness/loop-commands')], { encoding: 'utf8' });
    expect(receipts.match(/-review-one-/g)).toHaveLength(2);   // one per task gate
    expect(receipts.match(/-review-two-/g)).toHaveLength(2);
  } finally { f.clean(); rmSync(out, { recursive: true, force: true }); }
  const g = await fixture(), out2 = mkdtempSync(join(tmpdir(), 'orca-loop-review-'));
  try {
    addReviewers(g, out2, [['broken', 'looks fine to me']], { BLOCK: 'review' });
    const result = g.run(['loop', 'toy', '--config', g.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(JSON.parse(result.stdout).reason).toMatch(/^Code gate BLOCK: reviewer broken \(printed no \{"verdict": \.\.\.\} JSON\)\. Next: commit, push/);
  } finally { g.clean(); rmSync(out2, { recursive: true, force: true }); }
}, 120000);

it('loop CLI routes a failing join suite to hammerhead with the suite as the repro (#17 slice 3)', async () => {
  const f = await joinFixture(1);
  try {
    const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
    config.routes = { suite_failed: 'hammerhead' };
    writeFileSync(f.configPath, JSON.stringify(config));
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    const stopped = JSON.parse(result.stdout);
    expect(stopped.reason).toBe('Full suite failed at join T2: exit 1: suite says 1');
    expect(stopped.next_command).toContain(`--repro '`);
    expect(stopped.next_command).toContain('suite says');
    expect(stopped.next_command).toMatch(/^hammerhead-debug open --symptom 'T2: Full suite failed/);
  } finally { f.clean(); }
}, 60000);

it('loop CLI refuses a route that would continue and a reviewer without the diff (#17 slice 3)', async () => {
  const f = await fixture();
  try {
    const base = JSON.parse(readFileSync(f.configPath, 'utf8'));
    for (const [patch, message] of [
      [{ routes: { REVISE: 'continue' } }, /routes/],
      [{ routes: { PASS: 'human' } }, /routes|Unrecognized/],
      [{ reviewers: [{ name: 'r', command: 'true', args: [] }] }, /reviewer args need \{diffFile\}/],
    ] as const) {
      writeFileSync(f.configPath, JSON.stringify({ ...base, ...patch }));
      const result = f.run(['loop', 'toy', '--config', f.configPath]);
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout).reason).toMatch(/^Fix loop configuration/);
      expect(JSON.parse(result.stdout).reason).toMatch(message);
    }
  } finally { f.clean(); }
}, 60000);

// A reviewer as a script: `diff` is the reviewed diff's path, `task` the task id or "change".
function scriptReviewer(f: { configPath: string }, name: string, body: string) {
  const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
  config.reviewers = [...(config.reviewers ?? []), { name, command: process.execPath,
    args: ['-e', `const fs=require('fs'),diff=process.argv[1],task=process.argv[2];${body}`, '{diffFile}', '{task}'] }];
  writeFileSync(f.configPath, JSON.stringify(config));
}
const receiptsOf = (dir: string) => execFileSync('ls', [join(dir, '.harness/loop-commands')], { encoding: 'utf8' });
const changeVerdicts = (dir: string) => execFileSync('ls', [join(dir, '.harness/gate-verdicts')], { encoding: 'utf8' }).trim().split('\n')
  .map(n => JSON.parse(readFileSync(join(dir, '.harness/gate-verdicts', n), 'utf8'))).filter(v => v.artifact !== 'plan.json' && !v.task_id);

it('loop CLI keeps Apply open when a reviewer vetoes the last task (#17 slice 3)', async () => {
  const f = await fixture();
  try {
    scriptReviewer(f, 'final', `console.log(JSON.stringify({verdict: task==='change' ? 'REVISE' : 'PASS', summary: 'final look'}))`);
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(JSON.parse(result.stdout).reason).toBe('Code gate REVISE: reviewer final (final look)');
    expect(receiptsOf(f.dir)).not.toContain('finish-apply');
    expect(changeVerdicts(f.dir)).toEqual([]);
  } finally { f.clean(); }
}, 60000);

it('loop CLI keeps Apply open when a reviewer vetoes the change after an optional skip (#17 slice 3)', async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, 'b.js'), 'export const value=3;');
    execFileSync('git', ['add', 'b.js'], { cwd: f.root });
    execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'b ready'], { cwd: f.root });
    const path = join(f.dir, 'plan.json'), plan = JSON.parse(readFileSync(path, 'utf8'));
    plan.execution = 'dag'; plan.tasks[1].optional = true;
    writeFileSync(path, JSON.stringify(plan, null, 2) + '\n');
    const gate = await import(gateModule); expect((await gate.runGatePlan({ changeDir: f.dir })).verdict).toBe('PASS');
    scriptReviewer(f, 'final', `console.log(JSON.stringify({verdict: task==='change' ? 'BLOCK' : 'PASS'}))`);
    const args = ['loop', 'toy', '--config', f.configPath, '--max-tasks', '1'];
    expect(f.run(args).stdout).toContain('Task budget exhausted');
    expect(f.run(['task', 'skip', 'toy', 'T2', '--reason', 'value already holds']).status).toBe(0);
    const second = f.run(args);
    expect(second.status, second.stdout + second.stderr).toBe(2);
    expect(JSON.parse(second.stdout).reason).toBe('Code gate BLOCK: reviewer final');
    expect(receiptsOf(f.dir)).not.toContain('finish-apply');
    expect(JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8')).finalized).not.toBe(true);
  } finally { f.clean(); }
}, 60000);

it('loop CLI stops when the code changes while reviewers run, before the gate (#17 slice 3)', async () => {
  const f = await fixture();
  try {
    scriptReviewer(f, 'meddler', `fs.appendFileSync('a.js','\\n// harmless edit\\n');console.log('{"verdict":"PASS"}')`);
    const result = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(JSON.parse(result.stdout).reason).toMatch(/^Code gate BLOCK: the reviewed code changed while reviewers ran/);
    const verdicts = execFileSync('ls', [join(f.dir, '.harness/gate-verdicts')], { encoding: 'utf8' }).trim().split('\n')
      .map(n => JSON.parse(readFileSync(join(f.dir, '.harness/gate-verdicts', n), 'utf8')));
    expect(verdicts.filter(v => v.task_id === 'T1')).toEqual([]);
  } finally { f.clean(); }
}, 60000);

it('a passing final gate bound to code the reviewers did not pass leaves no passing evidence (#71)', async () => {
  const f = await fixture();
  try {
    const phases = await import('../../dist/harness/phase-json.js' as string);
    const p = phases.createPhaseJson(f.dir, 'toy');
    for (const phase of p.lifecycle.slice(0, p.lifecycle.indexOf('apply'))) p.phases[phase].status = 'complete';
    phases.writePhaseJson(f.dir, p);
    execFileSync('git', ['add', '--', join(f.dir, 'phase.json')], { cwd: f.root });
    execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'track phase state'], { cwd: f.root });
    const done = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(phases.readPhaseJson(f.dir).phases['gate-code'].status).toBe('complete');
    // Simulate the post-run mismatch: the reviewers passed one digest, the code gate binds the live diff.
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim();
    const input = join(f.dir, '.harness/mismatch-input.json');
    writeFileSync(input, JSON.stringify({ root: f.root, changeDir: f.dir, selfCheckPath: join(f.dir, '.harness/loop-self-check.md'),
      expect: { diffSha256: '0'.repeat(64), head } }));
    const worker = fileURLToPath(new URL('../../dist/loop/gate-worker.js', import.meta.url));
    const out = spawnSync(process.execPath, [worker, input], { cwd: f.root, encoding: 'utf8', timeout: 60000 });
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(JSON.parse(out.stdout).verdict).toBe('BLOCK');
    const latest = execFileSync('ls', [join(f.dir, '.harness/gate-verdicts')], { encoding: 'utf8' }).trim().split('\n')
      .filter(n => /^\d+\.json$/.test(n)).sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5))).at(-1)!;
    expect(JSON.parse(readFileSync(join(f.dir, '.harness/gate-verdicts', latest), 'utf8'))).toMatchObject({ verdict: 'BLOCK', source: 'orca-loop' });
    const gateWorker = await import('../../dist/loop/gate-worker.js' as string);
    expect(() => gateWorker.requireFreshLoopGate(f.root, f.dir)).toThrow(/Final passing code gate required/);
    const after = phases.readPhaseJson(f.dir);
    expect(after.gate_code_verdict.verdict).toBe('BLOCK');
    expect(after.phases['gate-code'].status).not.toBe('complete');
    const { TransitionGuard } = await import('../../dist/harness/transition-guard.js' as string);
    expect(() => new TransitionGuard(f.dir).canEnter('finish')).toThrow(/BLOCK/);
  } finally { f.clean(); }
}, 90000);

it('loop CLI stops the worker and its model, records stopped and frees the lock on SIGTERM', async () => {
  const f = await fixture();
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  const pids: number[] = [];
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const pidFile = join(f.root, 'driver.pid');
    // The driver records its own pid and its parent (the Pilotfish worker), then idles.
    writeFileSync(join(f.root, 'driver.cjs'), `require('fs').writeFileSync(${JSON.stringify(pidFile)},process.pid+' '+process.ppid);setInterval(()=>{},1000);`);
    child = spawn(process.execPath, [cli, 'loop', 'toy', '--config', f.configPath], { cwd: f.root, stdio: 'ignore' });
    const exited = new Promise<number | null>(done => child!.on('exit', code => done(code)));
    for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise(r => setTimeout(r, 100));
    expect(existsSync(pidFile)).toBe(true);
    const [modelPid, workerPid] = readFileSync(pidFile, 'utf8').split(' ').map(Number);
    pids.push(modelPid, workerPid);
    expect(workerPid).not.toBe(child.pid);
    child.kill('SIGTERM');
    expect(await exited).not.toBe(0);
    expect(gone(modelPid), 'model process is gone').toBe(true);
    expect(gone(workerPid), 'worker process is gone').toBe(true);
    const state = JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8'));
    expect(state.status).toBe('stopped');
    expect(state.reason).toMatch(/SIGTERM/);
    expect(state.reason).not.toMatch(/unconfirmed/);
    expect(state.next_command).toBeTruthy();
    expect(state.attempts.T1).toBe(1);
    // The model exit that follows the signal must not start another attempt or rewrite the stopped state.
    await new Promise(r => setTimeout(r, 1500));
    expect(readFileSync(pidFile, 'utf8')).toBe(`${modelPid} ${workerPid}`);
    const later = JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8'));
    expect(later.status).toBe('stopped');
    expect(later.reason).toBe(state.reason);
    expect(later.attempts.T1).toBe(1);
    expect(existsSync(join(f.dir, '.harness/loop-custody.json'))).toBe(false);
    expect(existsSync(join(f.root, '.git/orca-loop.lock'))).toBe(false);
    // Resume with a harmless driver: the saved attempt stays counted and no earlier process remains.
    writeFileSync(join(f.root, 'driver.cjs'), `const fs=require('fs'),p=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const t=p.call.task,n=t.id==='T1'?2:3;console.log(JSON.stringify({files:{[t.files[0]]:'export const value='+n+';'}}));`);
    const resumed = f.run(['loop', 'toy', '--config', f.configPath]);
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    const after = JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8'));
    expect(after.attempts.T1).toBeGreaterThanOrEqual(2);
    expect(gone(modelPid) && gone(workerPid)).toBe(true);
  } finally {
    for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    if (child?.pid) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } }
    f.clean();
  }
}, 90000);
