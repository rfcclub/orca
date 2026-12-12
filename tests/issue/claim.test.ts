import { describe, it, expect, beforeEach } from 'vitest';
import { FakeGitHub } from '../helpers/fake-github.js';
import { APPROVED_LABEL, ACTORS_PATH } from '../../src/issue/approve-flow.js';
import { claimIssue, releaseClaim, setIssueStatus, DEFAULT_BOT_LOGIN } from '../../src/issue/claim.js';
import type { GitHubPort } from '../../src/issue/github.js';

const ACTORS = 'reviewers:\n  - login: alice\n    kind: human\n  - login: reviewer-bot\n    kind: agent\nagents:\n  - agent-a\n  - agent-b\n';

let gh: FakeGitHub;

/** The same fake, seen by one agent: every call is made as `login`. */
function as(login: string): GitHubPort {
  return new Proxy(gh, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? (...a: unknown[]) => { target.actingAs = login; return v.apply(target, a); } : v;
    },
  });
}

function approvedIssue(n = 7, approver = DEFAULT_BOT_LOGIN): void {
  gh.addIssue({ number: n, author: 'agent-a', labels: ['enhancement'], body: 'intent' });
  gh.labelAs(n, APPROVED_LABEL, approver);
}

const labels = async (n = 7) => (await gh.getIssue(n)).labels;

beforeEach(() => {
  gh = new FakeGitHub();
  gh.setDefaultBranchFile(ACTORS_PATH, ACTORS);
});

describe('claimIssue', () => {
  it('claims an approved, unowned issue and shows owner and status on it', async () => {
    approvedIssue();
    expect(await claimIssue({ port: as('agent-b'), number: 7, agent: 'agent-b' })).toEqual({ claimed: true });
    expect(await labels()).toEqual(expect.arrayContaining(['owner:agent-b', 'status:in-development', APPROVED_LABEL]));
  });

  it('lets exactly one of two agents win when they claim at the same time', async () => {
    approvedIssue();
    const [a, b] = await Promise.all([
      claimIssue({ port: as('agent-a'), number: 7, agent: 'agent-a' }),
      claimIssue({ port: as('agent-b'), number: 7, agent: 'agent-b' }),
    ]);
    expect([a.claimed, b.claimed].filter(Boolean)).toHaveLength(1);
    const loser = a.claimed ? b : a;
    expect(loser).toMatchObject({ claimed: false, reason: 'taken' });
    expect((await labels()).filter(l => l.startsWith('owner:'))).toHaveLength(1);
    // both agents passed the first check and wrote their label; the later one took it back
    expect(gh.calls.filter(c => c.startsWith('addLabel:7:owner:'))).toHaveLength(2);
    expect(gh.calls.filter(c => c.startsWith('removeLabel:7:owner:'))).toHaveLength(1);
  });

  it('refuses a second claim on a claimed issue', async () => {
    approvedIssue();
    await claimIssue({ port: as('agent-a'), number: 7, agent: 'agent-a' });
    const r = await claimIssue({ port: as('agent-b'), number: 7, agent: 'agent-b' });
    expect(r).toMatchObject({ claimed: false, reason: 'taken', owner: 'agent-a' });
    expect(await labels()).not.toContain('owner:agent-b');
  });

  it('refuses a claim on an unapproved issue and writes nothing', async () => {
    gh.addIssue({ number: 7, author: 'agent-a', labels: ['enhancement'], body: 'intent' });
    const r = await claimIssue({ port: as('agent-b'), number: 7, agent: 'agent-b' });
    expect(r).toMatchObject({ claimed: false, reason: 'not-approved' });
    expect(gh.calls.some(c => c.startsWith('addLabel'))).toBe(false);
  });

  it('refuses when orca:approved was added by the claiming agent itself', async () => {
    approvedIssue(7, 'agent-b');
    const r = await claimIssue({ port: as('agent-b'), number: 7, agent: 'agent-b' });
    expect(r).toMatchObject({ claimed: false, reason: 'approval-not-trusted' });
    expect(await labels()).not.toContain('owner:agent-b');
  });

  it('refuses when orca:approved was added by someone without the reviewer role', async () => {
    approvedIssue(7, 'mallory');
    expect(await claimIssue({ port: as('agent-b'), number: 7, agent: 'agent-b' })).toMatchObject({ reason: 'approval-not-trusted' });
  });

  it('accepts an approval label added by a human reviewer by hand', async () => {
    approvedIssue(7, 'alice');
    expect(await claimIssue({ port: as('agent-b'), number: 7, agent: 'agent-b' })).toEqual({ claimed: true });
  });

  it('keeps working for an approved issue that predates status labels', async () => {
    approvedIssue();
    gh.labelAs(7, 'orca:spec', 'alice');
    expect(await claimIssue({ port: as('agent-a'), number: 7, agent: 'agent-a' })).toEqual({ claimed: true });
  });
});

describe('setIssueStatus', () => {
  beforeEach(async () => {
    approvedIssue();
    await claimIssue({ port: as('agent-a'), number: 7, agent: 'agent-a' });
  });

  it('replaces the previous status label so an issue has one status at a time', async () => {
    await setIssueStatus({ port: as('agent-a'), number: 7, actor: 'agent-a', status: 'pr-open' });
    const l = await labels();
    expect(l.filter(x => x.startsWith('status:'))).toEqual(['status:pr-open']);
  });

  it('moves to needs-human only with a question, posts it, and keeps the owner', async () => {
    await expect(setIssueStatus({ port: as('agent-a'), number: 7, actor: 'agent-a', status: 'needs-human' })).rejects.toThrow(/question/);
    await setIssueStatus({ port: as('agent-a'), number: 7, actor: 'agent-a', status: 'needs-human', question: 'Should deletes be soft?' });
    const l = await labels();
    expect(l).toContain('owner:agent-a');
    expect(l.filter(x => x.startsWith('status:'))).toEqual(['status:needs-human']);
    const comments = await gh.listComments(7);
    expect(comments.at(-1)?.body).toContain('Should deletes be soft?');
  });

  it('lets only a human reviewer move an issue back from needs-human', async () => {
    await setIssueStatus({ port: as('agent-a'), number: 7, actor: 'agent-a', status: 'needs-human', question: 'q?' });
    await expect(setIssueStatus({ port: as('agent-a'), number: 7, actor: 'agent-a', status: 'in-development' })).rejects.toThrow(/human reviewer/);
    await expect(setIssueStatus({ port: as('reviewer-bot'), number: 7, actor: 'reviewer-bot', status: 'in-development' })).rejects.toThrow(/human reviewer/);
    await setIssueStatus({ port: as('alice'), number: 7, actor: 'alice', status: 'in-development' });
    expect((await labels()).filter(x => x.startsWith('status:'))).toEqual(['status:in-development']);
  });

  it('refuses a status change from an agent that does not own the issue', async () => {
    await expect(setIssueStatus({ port: as('agent-b'), number: 7, actor: 'agent-b', status: 'done' })).rejects.toThrow(/does not own/);
  });

  it('refuses a status change on an unclaimed issue', async () => {
    approvedIssue(8);
    await expect(setIssueStatus({ port: as('agent-a'), number: 8, actor: 'agent-a', status: 'pr-open' })).rejects.toThrow(/not claimed/);
  });
});

describe('releaseClaim', () => {
  it('lets a human reviewer free a stale claim, and nobody else', async () => {
    approvedIssue();
    await claimIssue({ port: as('agent-a'), number: 7, agent: 'agent-a' });
    await expect(releaseClaim({ port: as('agent-b'), number: 7, actor: 'agent-b' })).rejects.toThrow(/human reviewer/);
    expect(await releaseClaim({ port: as('alice'), number: 7, actor: 'alice' })).toEqual(['owner:agent-a', 'status:in-development']);
    expect(await claimIssue({ port: as('agent-b'), number: 7, agent: 'agent-b' })).toEqual({ claimed: true });
  });
});
