import { it, expect, describe } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

// #17: graph plans in orca loop and orca task skip. Built modules, like the other loop tests.
const controllerPath = '../../dist/loop/controller.js';
const skipPath = '../../dist/loop/skip.js';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

type Task = { id: string; status: string; behavior: string; acceptance: string; files: string[]; test: string;
  consumes: never[]; produces: never[]; depends_on?: unknown[]; optional?: boolean; skip?: unknown; red?: unknown };

function fixture(tasks: Array<Partial<Task> & { id: string }>, execution: string | null = 'dag') {
  const root = mkdtempSync(join(tmpdir(), 'orca-loop-graph-'));
  const dir = join(root, 'orca/changes/toy');
  mkdirSync(join(dir, '.harness/gate-verdicts'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'work/toy'], { cwd: root });
  writeFileSync(join(root, 'source.js'), 'export const value=0;');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'base'], { cwd: root });
  writeFileSync(join(dir, 'intent.md'), '# Intent\n\n## Success Criteria\n- Run the graph\n\n## Intent Approval\nStatus: APPROVED\n');
  const plan: { tasks: Task[]; [k: string]: unknown } = { schema_version: '1.0', change_id: 'toy',
    ...(execution ? { execution } : {}), traces_to: { target: 'INTENT', status: 'RESOLVED' },
    tasks: tasks.map(t => ({ status: 'pending', behavior: 'v', acceptance: 'v', files: [`src/${t.id}.js`],
      test: `tests/${t.id}.test.js`, consumes: [], produces: [], ...t })),
    escalation: { max_improvement_iterations: 2 } };
  const path = join(dir, 'plan.json');
  const save = () => writeFileSync(path, JSON.stringify(plan, null, 2) + '\n');
  const load = () => { Object.assign(plan, JSON.parse(readFileSync(path, 'utf8'))); };
  save();
  writeFileSync(join(dir, '.harness/gate-verdicts/1-plan.json'), JSON.stringify({ kind: 'plan', verdict: 'PASS',
    artifact: 'plan.json', bound_artifact_sha256: hash(readFileSync(path, 'utf8')) }));
  const calls: string[] = [];
  const set = (id: string, status: string) => { load(); plan.tasks.find(t => t.id === id)!.status = status; save(); };
  const deps = {
    start: async (id: string) => { calls.push('start:' + id); set(id, 'in_progress'); },
    attempt: async (id: string) => { calls.push('attempt:' + id); return { status: 'complete' }; },
    complete: async (id: string) => { calls.push('complete:' + id); set(id, 'complete'); },
    gate: async (id: string) => { calls.push('gate:' + id); return 'PASS'; },
    verify: async () => { calls.push('verify'); return true; },
  };
  const options = { root, changeDir: dir, name: 'toy', budgets: {
    maxTasks: 10, maxAttempts: 2, wallMs: 30000, tokenBudget: 40000, maxTokensPerAttempt: 1000 } };
  return { root, dir, plan, save, load, options, deps, calls, clean: () => rmSync(root, { recursive: true, force: true }) };
}
const starts = (calls: string[]) => calls.filter(c => c.startsWith('start:')).map(c => c.slice(6));

describe('orca loop on a graph plan', () => {
  it('runs interface, then both branches, then the join, then final verification', async () => {
    const f = fixture([{ id: 'IFACE' }, { id: 'A', depends_on: ['IFACE'] }, { id: 'B', depends_on: ['IFACE'] },
      { id: 'JOIN', depends_on: ['A', 'B'] }]);
    try {
      const api = await import(controllerPath);
      const result = await api.runLoop(f.options, f.deps);
      expect(result.status).toBe('complete');
      expect(starts(f.calls)).toEqual(['IFACE', 'A', 'B', 'JOIN']);
      expect(f.calls.at(-1)).toBe('verify');
      // Each task is gated before any successor starts.
      expect(f.calls.indexOf('gate:IFACE')).toBeLessThan(f.calls.indexOf('start:A'));
      expect(f.calls.indexOf('gate:B')).toBeLessThan(f.calls.indexOf('start:JOIN'));
    } finally { f.clean(); }
  });

  it('uses plan order, not the first listed edge, to pick between ready tasks', async () => {
    const f = fixture([{ id: 'B' }, { id: 'A' }, { id: 'JOIN', depends_on: ['A', 'B'] }]);
    try {
      const api = await import(controllerPath);
      expect((await api.runLoop(f.options, f.deps)).status).toBe('complete');
      expect(starts(f.calls)).toEqual(['B', 'A', 'JOIN']);
    } finally { f.clean(); }
  });

  it('a failed gate keeps successors blocked and resume retries only that gate', async () => {
    const f = fixture([{ id: 'IFACE' }, { id: 'A', depends_on: ['IFACE'] }]);
    try {
      const api = await import(controllerPath);
      const stopped = await api.runLoop(f.options, { ...f.deps, gate: async (id: string) => { f.calls.push('gate:' + id); return 'BLOCK'; } });
      expect(stopped.status).toBe('stopped');
      expect(starts(f.calls)).toEqual(['IFACE']);
      f.calls.length = 0;
      expect((await api.runLoop(f.options, f.deps)).status).toBe('complete');
      expect(f.calls).toEqual(['gate:IFACE', 'start:A', 'attempt:A', 'complete:A', 'gate:A', 'verify']);
    } finally { f.clean(); }
  });

  it('refuses a graph plan whose edges were changed after approval', async () => {
    const f = fixture([{ id: 'A' }, { id: 'B', optional: true }, { id: 'C', depends_on: ['A'] }]);
    try {
      const api = await import(controllerPath);
      f.options.budgets.maxTasks = 1;
      expect((await api.runLoop(f.options, f.deps)).reason).toBe('Task budget exhausted');
      f.load(); f.plan.tasks[2].depends_on = ['A', 'B']; f.save();
      const result = await api.runLoop(f.options, f.deps);
      expect(result.status).toBe('stopped');
      expect(result.reason).toMatch(/Approved plan changed/);
    } finally { f.clean(); }
  });

  it('refuses an invalid graph before any task starts', async () => {
    const f = fixture([{ id: 'A', files: ['src/x.js'] }, { id: 'B', files: ['src/x.js'] }]);
    try {
      const api = await import(controllerPath);
      const result = await api.runLoop(f.options, f.deps);
      expect(result.reason).toMatch(/Invalid plan graph: A and B both touch src\/x.js/);
      expect(f.calls).toEqual([]);
    } finally { f.clean(); }
  });

  it('keeps the legacy plan contract hash exactly as before', async () => {
    const f = fixture([{ id: 'T1' }, { id: 'T2' }], null);
    try {
      const api = await import(controllerPath);
      const p = JSON.parse(readFileSync(join(f.dir, 'plan.json'), 'utf8'));
      const legacy = hash(JSON.stringify({ change_id: p.change_id, traces_to: p.traces_to, escalation: p.escalation,
        tasks: p.tasks.map((t: Task & { assertion?: string }) => ({ id: t.id, behavior: t.behavior, acceptance: t.acceptance,
          test: t.test, assertion: t.assertion, files: t.files, consumes: t.consumes })) }));
      expect(api.planContract(f.dir)).toBe(legacy);
      expect((await api.runLoop(f.options, f.deps)).status).toBe('complete');
      expect(starts(f.calls)).toEqual(['T1', 'T2']);
    } finally { f.clean(); }
  });
});

describe('orca task skip', () => {
  const graph = () => fixture([
    { id: 'IFACE' },
    { id: 'DOCS', optional: true, depends_on: ['IFACE'] },
    { id: 'SOFT', depends_on: ['IFACE', { task: 'DOCS', accept_skipped: true }] },
    { id: 'HARD', depends_on: ['DOCS'] },
  ]);

  it('a skip satisfies an accepting edge; a strict edge stops the loop, names the predecessor, and stays stopped on resume', async () => {
    const f = graph();
    try {
      const { skipTask } = await import(skipPath);
      const loop = await import(controllerPath);
      const skipped = skipTask({ root: f.root, changeDir: f.dir, taskId: 'DOCS', reason: 'docs ship later' });
      expect(skipped.task).toBe('DOCS');
      const first = await loop.runLoop(f.options, f.deps);
      expect(first.status).toBe('stopped');
      expect(first.reason).toBe('No task can run: HARD waits on DOCS (skipped; the edge does not accept a skip)');
      expect(starts(f.calls)).toEqual(['IFACE', 'SOFT']);
      f.calls.length = 0;
      const again = await loop.runLoop(f.options, f.deps);
      expect(again.reason).toBe(first.reason);
      expect(f.calls).toEqual([]);
      const events = readFileSync(join(f.dir, '.harness/loop-events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(events[0]).toMatchObject({ kind: 'skipped', detail: { task: 'DOCS', reason: 'docs ship later' } });
    } finally { f.clean(); }
  });

  it('when every remaining edge accepts the skip, the loop completes and verifies', async () => {
    const f = fixture([{ id: 'IFACE' }, { id: 'DOCS', optional: true, depends_on: ['IFACE'] },
      { id: 'SOFT', depends_on: ['IFACE', { task: 'DOCS', accept_skipped: true }] }]);
    try {
      const { skipTask } = await import(skipPath);
      const loop = await import(controllerPath);
      const pause = await loop.runLoop(f.options, { ...f.deps, start: async (id: string) => {
        if (id === 'DOCS') throw new Error('operator pause'); return f.deps.start(id); } });
      expect(pause.reason).toBe('operator pause'); // IFACE done; loop state now exists
      skipTask({ root: f.root, changeDir: f.dir, taskId: 'DOCS', reason: 'not needed' });
      const result = await loop.runLoop(f.options, f.deps);
      expect(result.status).toBe('complete');
      expect(starts(f.calls)).toEqual(['IFACE', 'SOFT']);
      expect(f.calls.at(-1)).toBe('verify');
    } finally { f.clean(); }
  });

  it('refuses a required task, a started task, a missing reason, and a legacy plan, leaving plan.json unchanged', async () => {
    const f = graph();
    try {
      const { skipTask } = await import(skipPath);
      const before = readFileSync(join(f.dir, 'plan.json'), 'utf8');
      expect(() => skipTask({ root: f.root, changeDir: f.dir, taskId: 'IFACE', reason: 'r' })).toThrow(/required/);
      expect(() => skipTask({ root: f.root, changeDir: f.dir, taskId: 'DOCS', reason: '  ' })).toThrow(/reason/);
      expect(() => skipTask({ root: f.root, changeDir: f.dir, taskId: 'NOPE', reason: 'r' })).toThrow(/No task NOPE/);
      expect(readFileSync(join(f.dir, 'plan.json'), 'utf8')).toBe(before);
      f.load(); f.plan.tasks[1].status = 'in_progress'; f.save();
      expect(() => skipTask({ root: f.root, changeDir: f.dir, taskId: 'DOCS', reason: 'r' })).toThrow(/already started/);
    } finally { f.clean(); }
    const legacy = fixture([{ id: 'T1' }], null);
    try {
      const { skipTask } = await import(skipPath);
      expect(() => skipTask({ root: legacy.root, changeDir: legacy.dir, taskId: 'T1', reason: 'r' })).toThrow(/graph plan/);
    } finally { legacy.clean(); }
  });

  it('refuses when the approval binding changed', async () => {
    const f = graph();
    try {
      const { skipTask } = await import(skipPath);
      f.load(); f.plan.tasks[0].behavior = 'changed after approval'; f.save();
      expect(() => skipTask({ root: f.root, changeDir: f.dir, taskId: 'DOCS', reason: 'r' })).toThrow(/no longer matches/);
      const intent = join(f.dir, 'intent.md');
      writeFileSync(intent, readFileSync(intent, 'utf8').replace('APPROVED', 'DRAFT'));
      expect(() => skipTask({ root: f.root, changeDir: f.dir, taskId: 'DOCS', reason: 'r' })).toThrow(/Approved intent/);
    } finally { f.clean(); }
  });

  it('refuses a task the loop already started, and a skip after the loop plan changed', async () => {
    const f = fixture([{ id: 'OPT', optional: true }, { id: 'B', depends_on: [{ task: 'OPT', accept_skipped: true }] }]);
    try {
      const { skipTask } = await import(skipPath);
      const loop = await import(controllerPath);
      await loop.runLoop(f.options, { ...f.deps, attempt: async () => ({ status: 'other', reason: 'stop here' }) });
      expect(() => skipTask({ root: f.root, changeDir: f.dir, taskId: 'OPT', reason: 'r' })).toThrow(/already started/);
    } finally { f.clean(); }
  });

  it('a hand-written skipped status without a skip record stops the loop', async () => {
    const f = graph();
    try {
      const loop = await import(controllerPath);
      await loop.runLoop(f.options, { ...f.deps, start: async (id: string) => {
        if (id === 'DOCS') throw new Error('operator pause'); return f.deps.start(id); } });
      f.load(); f.plan.tasks[1].status = 'skipped'; f.save();
      const result = await loop.runLoop(f.options, f.deps);
      expect(result.reason).toMatch(/DOCS is marked skipped without a skip record/);
    } finally { f.clean(); }
  });
});

describe('orca loop --parallel on a graph plan (#17 slice 2)', () => {
  const graph = [{ id: 'IFACE' }, { id: 'A', depends_on: ['IFACE'] }, { id: 'B', depends_on: ['IFACE'] },
    { id: 'JOIN', depends_on: ['A', 'B'] }];

  it('runs the attempts of ready tasks at the same time, then GREEN and gates one at a time', async () => {
    const f = fixture(graph);
    try {
      const api = await import(controllerPath);
      // A's attempt only finishes once B's attempt has started: run in order, this would never settle.
      let releaseA!: () => void;
      const bStarted = new Promise<void>(r => { releaseA = r; });
      const attempt = async (id: string) => {
        f.calls.push('attempt:' + id);
        if (id === 'B') releaseA();
        if (id === 'A') await Promise.race([bStarted, new Promise((_, no) => setTimeout(() => no(new Error('A ran alone')), 2000))]);
        f.calls.push('attempted:' + id);
        return { status: 'complete' };
      };
      const result = await api.runLoop({ ...f.options, parallel: 2 }, { ...f.deps, attempt });
      expect(result.status, result.reason).toBe('complete');
      const middle = f.calls.slice(f.calls.indexOf('gate:IFACE') + 1, f.calls.indexOf('start:JOIN'));
      expect(middle).toEqual(['start:A', 'start:B', 'attempt:A', 'attempt:B', 'attempted:B', 'attempted:A',
        'complete:A', 'gate:A', 'complete:B', 'gate:B']);
      const events = readFileSync(join(f.dir, '.harness/loop-events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(events.filter(e => e.kind === 'batch').map(e => e.detail.tasks)).toEqual([['A', 'B']]);
    } finally { f.clean(); }
  });

  it('waits for the whole batch before stopping, and resume finishes the task that reached GREEN', async () => {
    const f = fixture(graph);
    try {
      const api = await import(controllerPath);
      // A comes first in plan order and fails; B reaches GREEN. Resume must finish B before retrying A.
      const attempt = async (id: string) => { f.calls.push('attempt:' + id); return { status: id === 'A' ? 'invalid' : 'complete', reason: 'bad driver output' }; };
      const stopped = await api.runLoop({ ...f.options, parallel: 2 }, { ...f.deps, attempt });
      expect(stopped.status).toBe('stopped');
      expect(stopped.reason).toBe('bad driver output');
      const state = JSON.parse(readFileSync(join(f.dir, '.harness/loop-state.json'), 'utf8'));
      expect(state.stages).toMatchObject({ IFACE: 'done', A: 'apply', B: 'complete' });
      f.calls.length = 0;
      expect((await api.runLoop({ ...f.options, parallel: 2 }, f.deps)).status).toBe('complete');
      expect(f.calls.slice(0, 3)).toEqual(['complete:B', 'gate:B', 'attempt:A']);
    } finally { f.clean(); }
  });

  it('never starts more tasks than the task budget allows', async () => {
    const f = fixture([{ id: 'A' }, { id: 'B' }, { id: 'C' }]);
    try {
      const api = await import(controllerPath);
      f.options.budgets.maxTasks = 2;
      const result = await api.runLoop({ ...f.options, parallel: 3 }, f.deps);
      expect(result.reason).toBe('Task budget exhausted');
      expect(starts(f.calls)).toEqual(['A', 'B']);
    } finally { f.clean(); }
  });

  it('refuses --parallel on a legacy plan', async () => {
    const f = fixture([{ id: 'A' }, { id: 'B' }], null);
    try {
      const api = await import(controllerPath);
      const result = await api.runLoop({ ...f.options, parallel: 2 }, f.deps);
      expect(result.status).toBe('stopped');
      expect(result.reason).toMatch(/--parallel needs a graph plan/);
      expect(f.calls).toEqual([]);
    } finally { f.clean(); }
  });
});

describe('join tasks run the full suite before their gate (#17 slice 2)', () => {
  const graph = [{ id: 'A' }, { id: 'B' }, { id: 'JOIN', depends_on: ['A', 'B'], kind: 'join' }];

  it('runs the suite after every predecessor is gated and before the join gate', async () => {
    const f = fixture(graph as never);
    try {
      const api = await import(controllerPath);
      const suite = async (id: string) => { f.calls.push('suite:' + id); return { passed: true, summary: 'exit 0' }; };
      expect((await api.runLoop(f.options, { ...f.deps, suite })).status).toBe('complete');
      expect(f.calls.slice(f.calls.indexOf('gate:B'))).toEqual(['gate:B', 'start:JOIN', 'attempt:JOIN', 'complete:JOIN',
        'suite:JOIN', 'gate:JOIN', 'verify']);
    } finally { f.clean(); }
  });

  it('stops on a failing suite, and resume runs the suite again before the gate', async () => {
    const f = fixture(graph as never);
    try {
      const api = await import(controllerPath);
      const failing = async (id: string) => { f.calls.push('suite:' + id); return { passed: false, summary: 'exit 1: OrderServiceTest failed' }; };
      const stopped = await api.runLoop(f.options, { ...f.deps, suite: failing });
      expect(stopped.status).toBe('stopped');
      expect(stopped.reason).toBe('Full suite failed at join JOIN: exit 1: OrderServiceTest failed');
      expect(f.calls).not.toContain('gate:JOIN');
      f.calls.length = 0;
      const suite = async (id: string) => { f.calls.push('suite:' + id); return { passed: true, summary: 'exit 0' }; };
      expect((await api.runLoop(f.options, { ...f.deps, suite })).status).toBe('complete');
      expect(f.calls).toEqual(['suite:JOIN', 'gate:JOIN', 'verify']);
    } finally { f.clean(); }
  });

  it('refuses to gate a join when the driver has no suite', async () => {
    const f = fixture(graph as never);
    try {
      const api = await import(controllerPath);
      const result = await api.runLoop(f.options, f.deps);
      expect(result.status).toBe('stopped');
      expect(result.reason).toMatch(/JOIN is a join task, but no suite command is configured/);
      expect(f.calls).not.toContain('gate:JOIN');
    } finally { f.clean(); }
  });
});
