import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FakeGitHub } from '../helpers/fake-github.js';
import { cmdIssue } from '../../src/cli/commands/issue.js';
import { APPROVED_LABEL } from '../../src/issue/approve-flow.js';

const ENH_BODY = ['Problem', 'Desired outcome', 'Non-goals', 'Constraints', 'Success criteria']
  .map(h => `## ${h}\n\ntext\n`).join('\n');

const BUG_BODY = ['Repro steps', 'Expected', 'Actual', 'Environment']
  .map(h => `### ${h}\n\ntext\n`).join('\n');

let dir: string;
let gh: FakeGitHub;
let out: string[];
const deps = (extra = {}) => ({
  port: gh, repo: 'GotakoVN/orca', changesDir: dir, log: (s: string) => out.push(s), config: {}, ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orca-cli-issue-'));
  gh = new FakeGitHub();
  out = [];
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('cmdIssue', () => {
  it('classify prints the result and the missing sections', async () => {
    gh.addIssue({ number: 3, author: 'a', labels: ['enhancement'], body: '## Problem\n\nx\n' });
    await cmdIssue(['classify', '3'], deps());
    expect(out.join('\n')).toContain('non-conforming');
    expect(out.join('\n')).toContain('Non-goals');
  });

  it('open creates the change folder from an approved issue and names the approver', async () => {
    gh.addIssue({ number: 12, author: 'a', labels: ['enhancement', APPROVED_LABEL], body: ENH_BODY });
    await gh.createComment(12, 'Approved by @alice. This issue is now the approved intent of record.');
    await cmdIssue(['open', '12', '--name', 'my-change'], deps());
    const intent = readFileSync(join(dir, 'my-change', 'intent.md'), 'utf-8');
    expect(intent).toContain('Issue: GotakoVN/orca#12');
    expect(intent).toContain('Approved by: alice');
  });

  it('open refuses an unapproved issue and writes nothing', async () => {
    gh.addIssue({ number: 12, author: 'a', labels: ['enhancement'], body: ENH_BODY });
    await expect(cmdIssue(['open', '12', '--name', 'my-change'], deps())).rejects.toThrow(/not approved/);
    expect(existsSync(join(dir, 'my-change'))).toBe(false);
  });

  it('open creates a bug change folder without an approval record', async () => {
    gh.addIssue({ number: 7, author: 'a', labels: ['bug'], body: BUG_BODY });
    await cmdIssue(['open', '7', '--name', 'fix-nan'], deps());
    const intent = readFileSync(join(dir, 'fix-nan', 'intent.md'), 'utf-8');
    expect(intent).toContain('Issue: GotakoVN/orca#7');
    expect(intent).toContain('Status: NOT REQUIRED');
    expect(intent).not.toContain('Approved by:');
    expect(existsSync(join(dir, 'fix-nan', 'tasks.md'))).toBe(true);
  });

  it('open requires --name', async () => {
    gh.addIssue({ number: 12, author: 'a', labels: ['enhancement', APPROVED_LABEL], body: ENH_BODY });
    await expect(cmdIssue(['open', '12'], deps())).rejects.toThrow(/--name/);
  });

  it('draft prints the comment and does not post it without --post', async () => {
    gh.addIssue({ number: 4, author: 'a', labels: ['enhancement'], body: '## Problem\n\nx\n' });
    await cmdIssue(['draft', '4'], deps({ config: { provider: 'local' } }));
    expect(out.join('\n')).toContain('[orca-proposed]');
    expect(gh.calls.some(c => c.startsWith('createComment'))).toBe(false);
  });

  it('draft --post posts the comment', async () => {
    gh.addIssue({ number: 4, author: 'a', labels: ['enhancement'], body: '## Problem\n\nx\n' });
    await cmdIssue(['draft', '4', '--post'], deps({ config: { provider: 'local' } }));
    expect(gh.calls.some(c => c.startsWith('createComment'))).toBe(true);
  });

  it('draft without a configured provider fails and sends nothing', async () => {
    gh.addIssue({ number: 4, author: 'a', labels: ['enhancement'], body: '## Problem\n\nx\n' });
    await expect(cmdIssue(['draft', '4'], deps())).rejects.toThrow(/drafting\.provider/);
    expect(gh.calls.some(c => c.startsWith('createComment'))).toBe(false);
  });

  it('rejects an unknown subcommand and a bad issue number', async () => {
    await expect(cmdIssue(['frobnicate', '1'], deps())).rejects.toThrow(/Usage/);
    await expect(cmdIssue(['classify', 'abc'], deps())).rejects.toThrow(/issue number/);
  });
});

describe('cmdIssue claim, status and release', () => {
  beforeEach(() => {
    gh.setDefaultBranchFile('openspec/actors.yaml', 'reviewers:\n  - login: alice\n    kind: human\nagents:\n  - agent-a\n');
    gh.addIssue({ number: 9, author: 'agent-a', labels: ['enhancement'], body: 'x' });
  });

  it('claims as the current login, then moves through statuses', async () => {
    gh.labelAs(9, APPROVED_LABEL, 'github-actions[bot]');
    gh.actingAs = 'agent-b';
    await cmdIssue(['claim', '9'], deps());
    expect(out.at(-1)).toBe('#9 is claimed by agent-b (status:in-development)');
    await cmdIssue(['status', '9', 'needs-human', '--question', 'Which API version?'], deps());
    expect((await gh.getIssue(9)).labels).toContain('status:needs-human');
    gh.actingAs = 'alice';
    await cmdIssue(['status', '9', 'in-development'], deps());
    await cmdIssue(['release', '9'], deps());
    expect(out.at(-1)).toBe('#9 released (removed owner:agent-b, status:in-development)');
  });

  it('fails a claim on an unapproved issue with the reason', async () => {
    await expect(cmdIssue(['claim', '9'], deps())).rejects.toThrow(/only an approved issue/);
  });

  it('rejects an unknown status', async () => {
    await expect(cmdIssue(['status', '9', 'shipped'], deps())).rejects.toThrow(/invalid status/);
  });
});

describe('cmdIssue create and init', () => {
  it('create makes one issue from a change and a repeat is refused quietly', async () => {
    const { mkdirSync, writeFileSync } = await import('fs');
    mkdirSync(join(dir, 'c1'), { recursive: true });
    writeFileSync(join(dir, 'c1', 'intent.md'), `# Intent: c1\n\n${ENH_BODY}`);
    await cmdIssue(['create', '--from-change', 'c1', '--shape', 'enhancement'], deps());
    await cmdIssue(['create', '--from-change', 'c1', '--shape', 'enhancement'], deps());
    expect(gh.created).toHaveLength(1);
    expect(out.join('\n')).toContain('already has an issue');
  });

  it('create cleans by default and --public-cleaning=off publishes as written', async () => {
    const { mkdirSync, writeFileSync } = await import('fs');
    const intent = `# Intent: c2\n\nLogs in /home/gary/x on 10.0.0.7\n\n${ENH_BODY}`;
    for (const name of ['c2', 'c3']) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'intent.md'), intent);
    }
    await cmdIssue(['create', '--from-change', 'c2', '--shape', 'enhancement'], deps({ publicCleaning: true }));
    expect(gh.created[0].body).toContain('Logs in <home>/x on <private-address>');
    await cmdIssue(['create', '--from-change', 'c3', '--shape', 'enhancement', '--public-cleaning=off'], deps({ publicCleaning: true }));
    expect(gh.created[1].body).toBe(intent);
  });

  it('create rejects an unknown --public-cleaning value', async () => {
    await expect(cmdIssue(['create', '--from-change', 'c1', '--shape', 'bug', '--public-cleaning', 'maybe'], deps()))
      .rejects.toThrow(/expected on or off/);
  });

  it('create falls back to config issue.public_cleaning when no flag is given', async () => {
    const { mkdirSync, writeFileSync } = await import('fs');
    const intent = `# Intent: c4\n\nLogs in /home/gary/x\n\n${ENH_BODY}`;
    mkdirSync(join(dir, 'c4'), { recursive: true });
    writeFileSync(join(dir, 'c4', 'intent.md'), intent);
    await cmdIssue(['create', '--from-change', 'c4', '--shape', 'enhancement'], deps({ publicCleaning: false }));
    expect(gh.created[0].body).toBe(intent);
  });

  it('create without --from-change or --shape shows the usage', async () => {
    await expect(cmdIssue(['create'], deps())).rejects.toThrow(/--from-change/);
  });

  it('init sets up labels, workflow and actors', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orca-cli-init-'));
    try {
      await cmdIssue(['init', '--reviewer', 'alice', '--agent', 'agent-oc'], deps({ projectRoot: root }));
      expect(existsSync(join(root, '.github', 'workflows', 'orca-issue.yml'))).toBe(true);
      expect(readFileSync(join(root, 'openspec', 'actors.yaml'), 'utf-8')).toContain('login: alice');
      expect(gh.labelsEnsured).toContain('orca:spec');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
