import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { safePath } from './process.js';

export interface TaskWorktree { path: string; branch: string; remove: () => void }
export interface TaskWorktreeOwner {
  /** The approved plan contract the attempts run under; a different contract never reuses a worktree. */
  planContract: string;
  /** Project-relative files the attempt may need that git might not track yet: the plan's task files and tests. */
  admit: string[];
}

const git = (cwd: string, args: string[], env?: Record<string, string>) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();
const succeeds = (cwd: string, args: string[]) => { try { git(cwd, args); return true; } catch { return false; } };
const ownerSchema = z.object({ version: z.literal(1), change: z.string(), task: z.string(), branch: z.string(),
  snapshot: z.string(), plan_contract: z.string() }).strict();
const name = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A private worktree for one task's model attempts (#17 slice 2), on branch `<work>--<change>--<task>` under
 * the git directory, outside the project tree. It starts from HEAD plus the main worktree's staged and
 * unstaged changes to tracked files, plus the admitted task files and tests; other untracked files never
 * enter the snapshot. An owner record beside it binds it to the change, task, plan contract and snapshot:
 * a retry under the same plan reuses it (keeping the previous attempt's writes, as a retry in the main
 * worktree does), and a branch of that name that the record does not prove is ours is refused, never removed.
 */
export function createTaskWorktree(root: string, change: string, taskId: string, owner: TaskWorktreeOwner): TaskWorktree {
  if (!name.test(change) || !name.test(taskId)) throw new Error(`Change ${change} / task ${taskId} cannot name a worktree; use letters, digits, . _ -`);
  const gitDir = git(root, ['rev-parse', '--absolute-git-dir']);
  const work = git(root, ['symbolic-ref', '--short', 'HEAD']);
  if (['main', 'master', 'trunk'].includes(work)) throw new Error('Task worktrees require a work branch');
  const branch = `${work}--${change}--${taskId}`;
  git(root, ['check-ref-format', '--branch', branch]);
  const folder = join(gitDir, 'orca-worktrees', change);
  const path = join(folder, taskId), recordPath = join(folder, `${taskId}.owner.json`);
  const record = (() => {
    if (!existsSync(recordPath)) return undefined;
    try { return ownerSchema.parse(JSON.parse(readFileSync(recordPath, 'utf8'))); } catch { return undefined; }
  })();
  const branchExists = succeeds(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  // The loop never commits in a task worktree, so a branch it owns still points exactly at its snapshot.
  const tip = () => succeeds(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    ? git(root, ['rev-parse', '--verify', `refs/heads/${branch}`]) : undefined;
  const ours = !!record && record.branch === branch && record.change === change && record.task === taskId &&
    branchExists && tip() === record.snapshot;
  // The registered worktree at our path, as `git worktree list --porcelain` describes it.
  const entry = () => {
    const paths = existsSync(path) ? [path, realpathSync(path)] : [path];
    return git(root, ['worktree', 'list', '--porcelain']).split(/\n\n+/).map(block => block.split('\n'))
      .find(lines => paths.some(candidate => lines[0] === `worktree ${candidate}`));
  };
  const removeAt = (snapshot: string | undefined) => () => {
    const current = tip();
    if (current !== undefined && current !== snapshot) {
      throw new Error(`Branch ${branch} has commits orca loop did not make; it is kept, so review it, then delete it and rerun`);
    }
    if (existsSync(path)) {
      // Registration is not ownership: only our branch, checked out at the recorded snapshot, is ours to remove.
      const lines = entry();
      if (!lines || snapshot === undefined || !lines.includes(`HEAD ${snapshot}`) || !lines.includes(`branch refs/heads/${branch}`)) {
        throw new Error(`${path} is not a task worktree orca loop can account for; it is kept, so check it, then delete it and rerun`);
      }
      try { git(root, ['worktree', 'remove', '--force', path]); } catch (error) {
        throw new Error(`Could not remove task worktree ${path}; it is kept: ${(error as Error).message.split('\n')[0]}`);
      }
    }
    git(root, ['worktree', 'prune']);
    // update-ref deletes only if the branch still points at the snapshot, even if another git client moved it since.
    if (current !== undefined) {
      try { git(root, ['update-ref', '-d', `refs/heads/${branch}`, current]); } catch {
        throw new Error(`Branch ${branch} moved while orca loop was cleaning up; it is kept, so review it, then delete it and rerun`);
      }
    }
    rmSync(recordPath, { force: true });
  };
  if (branchExists && !ours) {
    throw new Error(record && record.branch === branch
      ? `Branch ${branch} has commits orca loop did not make; it is kept, so review it, then delete it and rerun`
      : `Branch ${branch} already exists and orca loop has no record of making it; rename or delete it, then rerun`);
  }
  const remove = removeAt(record?.snapshot);
  if (ours && record!.plan_contract === owner.planContract && existsSync(path) &&
      succeeds(path, ['symbolic-ref', '--short', 'HEAD']) && git(path, ['symbolic-ref', '--short', 'HEAD']) === branch) {
    return { path, branch, remove };
  }
  // Our own worktree from another plan, or debris at our private path: the caller holds the project lock.
  if (ours || existsSync(path) || record) remove();

  const index = join(gitDir, `orca-snapshot-${change}-${taskId}.index`);
  const identity = { GIT_AUTHOR_NAME: 'orca loop', GIT_AUTHOR_EMAIL: 'orca-loop@localhost',
    GIT_COMMITTER_NAME: 'orca loop', GIT_COMMITTER_EMAIL: 'orca-loop@localhost' };
  let snapshot: string;
  try {
    const mainIndex = resolve(root, git(root, ['rev-parse', '--git-path', 'index']));
    if (existsSync(mainIndex)) {
      // Keep the index's own mtime: git re-reads an entry only while it is "racy" (not older than the index file),
      // so a copy with a fresh mtime hides a same-size edit made in the same second as the last index write.
      // Bytes and times come from one open file, so a git command that replaces the index meanwhile cannot pair
      // the old bytes with the newer file's later mtime. (Times kept to the millisecond only make the copy older,
      // which can only cause extra re-reads.)
      const fd = openSync(mainIndex, 'r');
      try {
        const { atime, mtime } = fstatSync(fd);
        writeFileSync(index, readFileSync(fd));
        utimesSync(index, atime, mtime);
      } finally { closeSync(fd); }
    } else git(root, ['read-tree', 'HEAD'], { GIT_INDEX_FILE: index });
    git(root, ['add', '-u', '--', '.'], { GIT_INDEX_FILE: index });
    const admitted = [...new Set(owner.admit)].filter(file => {
      const full = safePath(root, resolve(root, file));
      // Only regular files: staging a directory would sweep in untracked files nobody admitted.
      return existsSync(full) && lstatSync(full).isFile() && !succeeds(root, ['check-ignore', '-q', '--', file]);
    });
    if (admitted.length) git(root, ['add', '--', ...admitted], { GIT_INDEX_FILE: index });
    const tree = git(root, ['write-tree'], { GIT_INDEX_FILE: index });
    snapshot = git(root, ['commit-tree', tree, '-p', 'HEAD', '-m', `orca loop snapshot for ${change}/${taskId}`], identity);
  } finally { rmSync(index, { force: true }); }
  mkdirSync(folder, { recursive: true });
  git(root, ['worktree', 'add', '--quiet', '-b', branch, path, snapshot]);
  writeFileSync(recordPath, JSON.stringify({ version: 1, change, task: taskId, branch, snapshot, plan_contract: owner.planContract }, null, 2) + '\n', { mode: 0o600 });
  // Ignored dependencies are not in the snapshot; share the main worktree's installed copy.
  const deps = join(root, 'node_modules');
  if (existsSync(deps) && !existsSync(join(path, 'node_modules'))) symlinkSync(realpathSync(deps), join(path, 'node_modules'), 'dir');
  return { path, branch, remove: removeAt(snapshot) };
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
