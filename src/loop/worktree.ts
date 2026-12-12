import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { safePath } from './process.js';

export interface TaskWorktree { path: string; branch: string; remove: () => void }

const git = (cwd: string, args: string[], env?: Record<string, string>) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();

/**
 * A private worktree for one task's model attempts (#17 slice 2). It starts from a snapshot of the main
 * worktree as the loop sees it (HEAD plus staged, unstaged and untracked files that git does not ignore),
 * so earlier tasks' uncommitted output is there. The branch is `<work-branch>--<task>`; the worktree lives
 * under the git directory, outside the project tree. Nothing in the main worktree or index changes.
 * An existing worktree for the same task and branch is reused, so a retry keeps the previous attempt's
 * writes, as a retry in the main worktree does; remove it once its files have been copied back.
 */
export function createTaskWorktree(root: string, taskId: string): TaskWorktree {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(taskId)) throw new Error(`Task id ${taskId} cannot name a worktree; use letters, digits, . _ -`);
  const gitDir = git(root, ['rev-parse', '--absolute-git-dir']);
  const work = git(root, ['symbolic-ref', '--short', 'HEAD']);
  const branch = `${work}--${taskId}`;
  git(root, ['check-ref-format', '--branch', branch]);
  const path = join(gitDir, 'orca-worktrees', taskId);
  const remove = () => {
    if (existsSync(path)) { try { git(root, ['worktree', 'remove', '--force', path]); } catch { rmSync(path, { recursive: true, force: true }); } }
    git(root, ['worktree', 'prune']);
    try { git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]); git(root, ['branch', '-D', branch]); } catch { /* no branch */ }
  };
  if (existsSync(path)) {
    let current = '';
    try { current = git(path, ['symbolic-ref', '--short', 'HEAD']); } catch { /* not a usable worktree */ }
    if (current === branch) return { path, branch, remove };
  }
  // Anything else at this path is debris from a stopped run; the caller holds the project lock.
  remove();
  const index = join(gitDir, `orca-snapshot-${taskId}.index`);
  const identity = { GIT_AUTHOR_NAME: 'orca loop', GIT_AUTHOR_EMAIL: 'orca-loop@localhost',
    GIT_COMMITTER_NAME: 'orca loop', GIT_COMMITTER_EMAIL: 'orca-loop@localhost' };
  let commit: string;
  try {
    git(root, ['read-tree', 'HEAD'], { GIT_INDEX_FILE: index });
    git(root, ['add', '-A', '--', '.'], { GIT_INDEX_FILE: index });
    const tree = git(root, ['write-tree'], { GIT_INDEX_FILE: index });
    commit = git(root, ['commit-tree', tree, '-p', 'HEAD', '-m', `orca loop snapshot for ${taskId}`], identity);
  } finally { rmSync(index, { force: true }); }
  mkdirSync(dirname(path), { recursive: true });
  git(root, ['worktree', 'add', '--quiet', '-b', branch, path, commit]);
  // Ignored dependencies are not in the snapshot; share the main worktree's installed copy.
  const deps = join(root, 'node_modules');
  if (existsSync(deps) && !existsSync(join(path, 'node_modules'))) symlinkSync(realpathSync(deps), join(path, 'node_modules'), 'dir');
  return { path, branch, remove };
}

/** Copy a task's declared production files from its worktree back into the main worktree. */
export function copyTaskFiles(from: string, to: string, files: string[]): string[] {
  const copied: string[] = [];
  for (const file of files) {
    const source = safePath(from, resolve(from, file));
    if (!existsSync(source)) continue;
    const target = safePath(to, resolve(to, file));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(source));
    copied.push(file);
  }
  return copied;
}
