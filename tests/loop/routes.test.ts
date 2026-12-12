import { describe, it, expect } from 'vitest';
import { DEFAULT_ROUTES, mostSevere, readReviewerVerdict, routeStop, routesSchema } from '../../src/loop/routes.js';

const ok = (stdout: string) => ({ exit_code: 0, stdout, stderr: '' });
const ctx = { name: 'toy', dir: '/p/orca/changes/toy', resumeCommand: 'orca loop toy' };

describe('verdict routing (#17 slice 3)', () => {
  it('combines verdicts by severity and treats anything unknown as BLOCK', () => {
    expect(mostSevere([])).toBe('PASS');
    expect(mostSevere(['PASS', 'PASS_WITH_WARNINGS'])).toBe('PASS_WITH_WARNINGS');
    expect(mostSevere(['REVISE', 'PASS', 'REQUEST_REVIEWERS'])).toBe('REQUEST_REVIEWERS');
    expect(mostSevere(['ESCALATE_TO_HUMAN'])).toBe('REQUEST_REVIEWERS');
    expect(mostSevere(['PASS', 'SHIP_IT'])).toBe('BLOCK');
    for (const inherited of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) expect(mostSevere([inherited])).toBe('BLOCK');
  });

  it('reads a reviewer verdict and fails closed on anything else', () => {
    expect(readReviewerVerdict(ok('{"verdict":"REVISE","summary":"x"}'))).toEqual({ verdict: 'REVISE', summary: 'x' });
    expect(readReviewerVerdict(ok('{"verdict":"maybe"}')).verdict).toBe('BLOCK');
    expect(readReviewerVerdict(ok('PASS')).verdict).toBe('BLOCK');
    expect(readReviewerVerdict(ok('{"verdict":"constructor"}')).verdict).toBe('BLOCK');
    expect(readReviewerVerdict({ exit_code: 3, stdout: '{"verdict":"PASS"}', stderr: 'boom' })).toEqual({ verdict: 'BLOCK', summary: 'exited 3: boom' });
    expect(readReviewerVerdict({ exit_code: null, timed_out: true, stdout: '', stderr: '' }).verdict).toBe('BLOCK');
  });

  it('only offers stops: no route continues, and no passing verdict can be routed', () => {
    expect(routesSchema.safeParse({ REVISE: 'continue' }).success).toBe(false);
    expect(routesSchema.safeParse({ PASS: 'human' }).success).toBe(false);
    expect(Object.values(DEFAULT_ROUTES).every(r => ['human', 'review', 'hammerhead'].includes(r))).toBe(true);
  });

  it('builds the next step for each route, keeping today\'s stops by default', () => {
    expect(routeStop(undefined, 'BLOCK', 'Code gate BLOCK', ctx)).toEqual({ reason: 'Code gate BLOCK', next: 'orca loop toy' });
    expect(routeStop({ BLOCK: 'review' }, 'BLOCK', 'Code gate BLOCK', ctx).reason).toMatch(/^Code gate BLOCK\. Next: commit, push/);
    expect(routeStop(undefined, 'attempts_exhausted', 'Attempt budget exhausted', { ...ctx, task: 'T1', symptom: 'T1: test still failing' }).next)
      .toBe("hammerhead-debug open --symptom 'T1: test still failing' --repro 'orca verify '\\''toy'\\''' --dir '/p/orca/changes/toy'");
  });
});
