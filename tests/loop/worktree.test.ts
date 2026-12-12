import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// #17 slice 2: task worktrees for parallel attempts. Built module, like the other loop tests.
const worktreePath = '../../dist/loop/worktree.js';
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function repo(branch = 'work/toy') {
  const root = mkdtempSync(join(tmpdir(), 'orca-worktree-'));
  git(root, 'init', '-q', '-b', branch);
  mkdirSync(join(root, 'src')); mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'src/a.js'), 'export const a = 0;');
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'base');
  return { root, clean: () => rmSync(root, { recursive: true, force: true }) };
}
const owner = (planContract = 'plan-1') => ({ planContract, admit: ['src/a.js', 'tests/a.test.js', 'src/b.js'] });

describe('task worktrees', () => {
  it('snapshots tracked changes and admitted task files, never other untracked files', async () => {
    const r = repo();
    try {
      const { createTaskWorktree } = await import(worktreePath);
      writeFileSync(join(r.root, 'src/a.js'), 'export const a = 1;');          // unstaged change to a tracked file
      writeFileSync(join(r.root, 'tests/a.test.js'), 'test file');           // untracked, admitted
      writeFileSync(join(r.root, 'notes.env'), 'SECRET=1');                  // untracked, not admitted
      writeFileSync(join(r.root, 'ignored.txt'), 'ignored');
      const wt = createTaskWorktree(r.root, 'toy', 'T1', owner());
      expect(readFileSync(join(wt.path, 'src/a.js'), 'utf8')).toBe('export const a = 1;');
      expect(readFileSync(join(wt.path, 'tests/a.test.js'), 'utf8')).toBe('test file');
      expect(existsSync(join(wt.path, 'notes.env'))).toBe(false);
      expect(git(r.root, 'ls-tree', '-r', '--name-only', wt.branch)).not.toContain('notes.env');
      expect(git(r.root, 'status', '--porcelain')).toContain('?? notes.env');   // main index untouched
      expect(git(r.root, 'diff', '--cached', '--name-only')).toBe('');
      wt.remove();
      expect(existsSync(wt.path)).toBe(false);
      expect(git(r.root, 'branch', '--list', wt.branch)).toBe('');
    } finally { r.clean(); }
  });

  it('sees a same-size edit whose stat matches its racy index entry (fixed timestamps)', async () => {
    // Git skips re-reading a file whose stat matches its index entry unless the entry is "racy" (its mtime is not
    // older than the index file's). Fixed timestamps make the main index racy for src/a.js; a copied index that
    // got a fresh mtime made the edit invisible to `git add -u`. ctime is not settable, so the fixture repo ignores it.
    const T = new Date(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), 'orca-worktree-racy-'));
    try {
      git(root, 'init', '-q', '-b', 'work/toy'); git(root, 'config', 'core.trustctime', 'false');
      mkdirSync(join(root, 'src'));
      const file = join(root, 'src/a.js'), index = join(root, '.git/index');
      writeFileSync(file, 'export const a = 0;'); utimesSync(file, T, T);
      git(root, 'add', '.'); git(root, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'base');
      writeFileSync(file, 'export const a = 1;'); utimesSync(file, T, T);   // same size, same mtime as its entry
      utimesSync(index, T, T);
      expect(statSync(file).mtimeMs).toBe(T.getTime());
      expect(statSync(index).mtimeMs).toBe(T.getTime());                  // entry mtime >= index mtime: racy
      expect(git(root, 'ls-files', '--debug', 'src/a.js')).toMatch(new RegExp(`mtime: ${T.getTime() / 1000}:0[\\s\\S]*size: 19\\b`));
      const { createTaskWorktree } = await import(worktreePath);
      const wt = createTaskWorktree(root, 'toy', 'T1', owner());
      expect(readFileSync(join(wt.path, 'src/a.js'), 'utf8')).toBe('export const a = 1;');
      wt.remove();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses, and keeps, a pre-existing branch it did not make', async () => {
    const r = repo();
    try {
      const { createTaskWorktree } = await import(worktreePath);
      git(r.root, 'branch', 'work/toy--toy--T1');
      expect(() => createTaskWorktree(r.root, 'toy', 'T1', owner())).toThrow(/already exists and orca loop has no record/);
      expect(git(r.root, 'branch', '--list', 'work/toy--toy--T1')).toContain('work/toy--toy--T1');
    } finally { r.clean(); }
  });

  it('keeps two changes with the same task id apart', async () => {
    const r = repo();
    try {
      const { createTaskWorktree } = await import(worktreePath);
      const one = createTaskWorktree(r.root, 'toy', 'T1', owner());
      const two = createTaskWorktree(r.root, 'other', 'T1', owner());
      expect(one.path).not.toBe(two.path);
      expect([one.branch, two.branch]).toEqual(['work/toy--toy--T1', 'work/toy--other--T1']);
      one.remove();
      expect(existsSync(two.path)).toBe(true);
      expect(git(r.root, 'branch', '--list', two.branch)).toContain(two.branch);
    } finally { r.clean(); }
  });

  it('reuses its worktree under the same plan and starts fresh under another', async () => {
    const r = repo();
    try {
      const { createTaskWorktree } = await import(worktreePath);
      const first = createTaskWorktree(r.root, 'toy', 'T1', owner());
      writeFileSync(join(first.path, 'src/a.js'), 'export const a = 2;');   // a previous attempt's write
      const again = createTaskWorktree(r.root, 'toy', 'T1', owner());
      expect(readFileSync(join(again.path, 'src/a.js'), 'utf8')).toBe('export const a = 2;');
      const replanned = createTaskWorktree(r.root, 'toy', 'T1', owner('plan-2'));
      expect(readFileSync(join(replanned.path, 'src/a.js'), 'utf8')).toBe('export const a = 0;');
    } finally { r.clean(); }
  });

  it('refuses to run from a protected branch', async () => {
    const r = repo('master');
    try {
      const { createTaskWorktree } = await import(worktreePath);
      expect(() => createTaskWorktree(r.root, 'toy', 'T1', owner())).toThrow(/work branch/);
    } finally { r.clean(); }
  });

  it('admits only regular files, so an admitted directory cannot sweep in untracked files', async () => {
    const r = repo();
    try {
      const { createTaskWorktree } = await import(worktreePath);
      mkdirSync(join(r.root, 'drafts'));
      writeFileSync(join(r.root, 'drafts/secret.env'), 'SECRET=1');
      const wt = createTaskWorktree(r.root, 'toy', 'T1', { planContract: 'plan-1', admit: ['drafts', 'src/a.js'] });
      expect(git(r.root, 'ls-tree', '-r', '--name-only', wt.branch)).not.toContain('drafts/secret.env');
      expect(existsSync(join(wt.path, 'drafts'))).toBe(false);
    } finally { r.clean(); }
  });

  it('keeps a task branch that gained commits outside the loop, on cleanup and on a new plan', async () => {
    const r = repo();
    try {
      const { createTaskWorktree } = await import(worktreePath);
      const wt = createTaskWorktree(r.root, 'toy', 'T1', owner());
      writeFileSync(join(wt.path, 'src/a.js'), 'export const a = 9;');
      git(wt.path, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qam', 'hand edit');
      const moved = git(r.root, 'rev-parse', wt.branch);
      expect(() => wt.remove()).toThrow(/commits orca loop did not make/);
      expect(() => createTaskWorktree(r.root, 'toy', 'T1', owner('plan-2'))).toThrow(/commits orca loop did not make/);
      expect(git(r.root, 'rev-parse', wt.branch)).toBe(moved);
      expect(existsSync(wt.path)).toBe(true);
    } finally { r.clean(); }
  });

  it('keeps a task worktree git refuses to remove, and anything unregistered at its path', async () => {
    const r = repo();
    try {
      const { createTaskWorktree } = await import(worktreePath);
      const wt = createTaskWorktree(r.root, 'toy', 'T1', owner());
      git(r.root, 'worktree', 'lock', wt.path);
      expect(() => wt.remove()).toThrow(/Could not remove task worktree/);
      expect(existsSync(join(wt.path, 'src/a.js'))).toBe(true);
      expect(git(r.root, 'branch', '--list', wt.branch)).toContain(wt.branch);
      git(r.root, 'worktree', 'unlock', wt.path);
      wt.remove();
      const gitDir = git(r.root, 'rev-parse', '--absolute-git-dir');
      const stray = join(gitDir, 'orca-worktrees/toy/T2');
      mkdirSync(stray, { recursive: true }); writeFileSync(join(stray, 'keep.txt'), 'not ours');
      expect(() => createTaskWorktree(r.root, 'toy', 'T2', owner())).toThrow(/not a task worktree orca loop can account for/);
      expect(readFileSync(join(stray, 'keep.txt'), 'utf8')).toBe('not ours');
    } finally { r.clean(); }
  });

  it('keeps an unrelated registered worktree at the reserved path, with its files and branch', async () => {
    const r = repo();
    try {
      const { createTaskWorktree } = await import(worktreePath);
      const gitDir = git(r.root, 'rev-parse', '--absolute-git-dir');
      const reserved = join(gitDir, 'orca-worktrees/toy/T1');
      mkdirSync(join(gitDir, 'orca-worktrees/toy'), { recursive: true });
      git(r.root, 'worktree', 'add', '--quiet', '-b', 'someone-else', reserved, 'HEAD');
      writeFileSync(join(reserved, 'wip.txt'), 'uncommitted work');
      expect(() => createTaskWorktree(r.root, 'toy', 'T1', owner())).toThrow(/not a task worktree orca loop can account for/);
      expect(readFileSync(join(reserved, 'wip.txt'), 'utf8')).toBe('uncommitted work');
      expect(git(r.root, 'branch', '--list', 'someone-else')).toContain('someone-else');
    } finally { r.clean(); }
  });
});
