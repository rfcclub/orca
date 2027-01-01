import { spawn, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, openSync, closeSync, writeFileSync, readFileSync, unlinkSync, renameSync } from 'node:fs';
import { resolve, relative, sep, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function safePath(root: string, path: string): string {
  const base = realpathSync(root), rel = relative(resolve(root), resolve(path));
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith(sep)) throw new Error('Path outside project root');
  let current = base;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (existsSync(current) || (() => { try { lstatSync(current); return true; } catch { return false; } })()) {
      if (lstatSync(current).isSymbolicLink()) throw new Error('Symlink path is unsupported');
    }
  }
  return resolve(base, rel);
}

export function processIdentity(pid: number): string {
  // lstart is formatted by locale and printed in local time; the worker runs with LANG=C.UTF-8
  // and no TZ, so pin both sides to C and UTC.
  return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim();
}
/**
 * Lock `started` is `{ 'C/UTC': processIdentity(pid) }`. Older Orca compared a string in its own
 * locale and timezone and rejects a non-string `started` as 'Invalid project lock; operator
 * recovery required' without removing it, so it cannot take over this version's live lock.
 */
const IDENTITY_FORMAT = 'C/UTC';
/**
 * Custody recorded inside the project lock, so it survives the owner's exit at the lock's own scope.
 * `pending` is written when a stop begins; only a confirmed outcome replaces it.
 */
export interface LockCustody { pending?: boolean; nested?: boolean; groups?: number[] }
export type ProjectLock = (() => void) & { setCustody(custody: LockCustody): void };
/**
 * Filesystem calls used to persist custody; a seam so tests can inject exact faults per channel.
 * Failure model: custody is written through up to three channels (in place, rename, sidecar). If all
 * three fail, nothing can be recorded on this filesystem; setCustody throws, the lock is never released,
 * and the caller reports an unrecorded stop. That residual case is accepted and is not made fail-closed,
 * because a surviving lock of a dead owner with no record is also what a crash leaves, and it must stay recoverable.
 */
export const custodyIo = { write: writeFileSync as typeof writeFileSync, rename: renameSync as typeof renameSync };
export function acquireProjectLock(root: string): ProjectLock {
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).trim();
  const path = safePath(gitDir, join(gitDir, 'orca-loop.lock'));
  const sidecar = `${path}.custody`;
  const owner = { pid: process.pid, started: { [IDENTITY_FORMAT]: processIdentity(process.pid) }, key: randomUUID() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(owner)); } finally { closeSync(fd); }
      const release = () => {
        const current = JSON.parse(readFileSync(path, 'utf8'));
        if (current.key !== owner.key) throw new Error('Loop lock ownership changed');
        unlinkSync(path);
        try { unlinkSync(sidecar); } catch { /* none written */ }
      };
      release.setCustody = (custody: LockCustody) => {
        const current = JSON.parse(readFileSync(path, 'utf8'));
        if (current.key !== owner.key) throw new Error('Loop lock ownership changed');
        const next = JSON.stringify({ ...current, custody });
        try { custodyIo.write(path, next, { mode: 0o600 }); return; } catch { /* try the next channel */ }
        // An in-place write can fail on a read-only file; replacing it through a rename needs only the folder.
        try {
          const temporary = `${path}.${randomUUID()}.tmp`;
          custodyIo.write(temporary, next, { mode: 0o600 });
          custodyIo.rename(temporary, path);
          return;
        } catch { /* try the sidecar */ }
        // Last channel: a separate file bound to this owner's key, read by the next run. If this fails too,
        // custody cannot be persisted and the error propagates so the stop is reported as unrecorded.
        custodyIo.write(sidecar, JSON.stringify({ key: owner.key, custody }), { mode: 0o600 });
      };
      return release;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const previous = JSON.parse(readFileSync(path, 'utf8'));
      const current = typeof previous.started === 'object' && previous.started !== null ? previous.started[IDENTITY_FORMAT] : undefined;
      const legacy = typeof previous.started === 'string';
      if (!Number.isSafeInteger(previous.pid) || previous.pid <= 0 || (!legacy && typeof current !== 'string')) throw new Error('Invalid project lock; operator recovery required');
      let live = true;
      try { process.kill(previous.pid, 0); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') live = false; else throw e;
      }
      if (live && processIdentity(previous.pid) === (legacy ? previous.started : current)) throw new Error('Project loop already running: live lock owner');
      // An older Orca wrote `started` in its own locale and timezone, which cannot be recomputed:
      // a live owner of such a lock may still be running, so never remove it.
      let custody = previous.custody as LockCustody | undefined;
      if (!custody) {
        // Custody that could only be recorded in the sidecar still binds the next run, when it names this lock's owner.
        let raw: string | undefined;
        try { raw = readFileSync(sidecar, 'utf8'); } catch (e) {
          // Only a genuinely absent sidecar means no record; any other read failure is unknown custody.
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Custody record unreadable; operator recovery required: verify no loop processes run, then remove the project loop lock and its .custody file');
        }
        if (raw !== undefined) {
          let side: { key?: unknown; custody?: unknown } | undefined;
          try { side = JSON.parse(raw); } catch { side = undefined; }
          if (!side || typeof side !== 'object') throw new Error('Custody record malformed; operator recovery required: verify no loop processes run, then remove the project loop lock and its .custody file');
          // A well-formed record bound to another owner says nothing about this lock's owner.
          if (side.key === previous.key && side.custody && typeof side.custody === 'object') custody = side.custody as LockCustody;
          else if (side.key === previous.key) throw new Error('Custody record malformed; operator recovery required: verify no loop processes run, then remove the project loop lock and its .custody file');
        }
      }
      if (custody) {
        const groups = custody.groups;
        const bad = custody.pending || custody.nested || !Array.isArray(groups) || groups.some(g => !Number.isSafeInteger(g) || g <= 0);
        if (bad) throw new Error('Previous loop could not confirm its processes stopped; operator recovery required: verify none run, then remove the project loop lock');
        if (groups!.some(groupAlive)) throw new Error('Previous loop processes may still be running; wait for them to exit, then run again');
      }
      if (live && legacy) throw new Error('Project lock from an older Orca has a live owner; operator recovery required');
      unlinkSync(path);
      try { unlinkSync(sidecar); } catch { /* none written */ }
    }
  }
  throw new Error('Project loop lock unavailable');
}

const liveGroups = new Set<number>();
/** Workers started by runBounded whose completion (`close`) has not yet been recorded. */
const outstanding = new Set<symbol>();
/** Number of worker completion receipts that have not arrived. */
export function outstandingReceipts(): number { return outstanding.size; }
async function waitReceipts(ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (outstanding.size && Date.now() < until) await new Promise(r => setTimeout(r, 25));
}
/**
 * Decide whether a stop is confirmed. Group disappearance alone is not enough: every worker's
 * completion receipt must also have arrived within `receiptMs`, otherwise custody is retained.
 */
export async function confirmStop(unresolved: number[], receiptMs: number): Promise<{ confirmed: boolean; nested: boolean; groups: number[] }> {
  await waitReceipts(receiptMs);
  const groups = unresolved.filter(g => Number.isSafeInteger(g) && g > 0);
  const nested = nestedUnconfirmed || unreceipted || outstanding.size > 0;
  return { confirmed: !unresolved.length && !nested, nested, groups };
}
/** Exit status of a worker that could not confirm its own model processes stopped. */
export const NESTED_UNCONFIRMED_EXIT = 75;
let nestedUnconfirmed = false;
let stopInProgress = false;
let unreceipted = false;
/** True when a child was ended by a signal during a stop: it never gave a positive receipt of its own stop. */
export function hasUnreceiptedStop(): boolean { return unreceipted; }
/** True once any child exited with NESTED_UNCONFIRMED_EXIT; stays true for the life of the process. */
export function hasNestedUnconfirmed(): boolean { return nestedUnconfirmed; }
function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
async function waitGone(ms: number): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    for (const pid of [...liveGroups]) if (!groupAlive(pid)) liveGroups.delete(pid);
    if (!liveGroups.size || Date.now() >= until) return;
    await new Promise(r => setTimeout(r, 25));
  }
}
/**
 * Stop every process group runBounded started: SIGTERM, wait up to `termMs`, then SIGKILL and wait
 * up to `killMs`. Returns the group ids still alive; they stay registered because a signal is not
 * confirmed termination.
 */
export async function terminateAllGroups(opts: { termMs: number; killMs: number }): Promise<number[]> {
  stopInProgress = true;
  const send = (sig: NodeJS.Signals) => { for (const pid of liveGroups) { try { process.kill(-pid, sig); } catch { /* already gone */ } } };
  if (opts.termMs > 0) { send('SIGTERM'); await waitGone(opts.termMs); }
  if (liveGroups.size) { send('SIGKILL'); await waitGone(opts.killMs); }
  return [...liveGroups];
}
/** Process groups started by runBounded that are not yet confirmed gone. */
export function trackedGroups(): number[] { return [...liveGroups]; }
/** True when any of these process groups is still alive. */
export function anyGroupAlive(pids: number[]): boolean { return pids.some(groupAlive); }

export interface ProcessResult { exit_code: number | null; stdout: string; stderr: string; timed_out: boolean; output_exceeded: boolean }
export function runBounded(opts: { command: string; args: string[]; cwd: string; timeoutMs: number;
  env?: Record<string, string>; maxOutputBytes?: number }): Promise<ProcessResult> {
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) return Promise.reject(new Error('Wall-clock budget exhausted'));
  const cap = opts.maxOutputBytes ?? 1024 * 1024;
  return new Promise((accept, reject) => {
    const child = spawn(opts.command, opts.args, { cwd: opts.cwd, detached: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', LANG: 'C.UTF-8', ...opts.env } });
    if (child.pid) liveGroups.add(child.pid);
    const receipt = Symbol('receipt');
    outstanding.add(receipt);
    let out = Buffer.alloc(0), err = Buffer.alloc(0), bytes = 0;
    const result: ProcessResult = { exit_code: null, stdout: '', stderr: '', timed_out: false, output_exceeded: false };
    const kill = () => {
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      }
      // Forget the group only once it is confirmed gone; otherwise it stays tracked for a later stop.
      if (child.pid && !groupAlive(child.pid)) liveGroups.delete(child.pid);
    };
    const timer = setTimeout(() => { result.timed_out = true; kill(); }, opts.timeoutMs);
    const collect = (which: 'out' | 'err', data: Buffer) => {
      const saved = data.subarray(0, Math.max(0, cap - bytes));
      if (which === 'out') out = Buffer.concat([out, saved]); else err = Buffer.concat([err, saved]);
      bytes += data.length;
      if (bytes > cap) { result.output_exceeded = true; kill(); }
    };
    child.stdout.on('data', b => collect('out', b));
    child.stderr.on('data', b => collect('err', b));
    child.on('error', error => { clearTimeout(timer); kill(); outstanding.delete(receipt); reject(error); });
    child.on('close', code => {
      clearTimeout(timer); kill(); outstanding.delete(receipt);
      if (code === NESTED_UNCONFIRMED_EXIT) nestedUnconfirmed = true;
      // A worker that exits by signal while a stop runs was forced down before its handler could report.
      if (stopInProgress && code === null) unreceipted = true;
      result.exit_code = result.timed_out || result.output_exceeded ? null : code;
      result.stdout = out.toString('utf8'); result.stderr = err.toString('utf8'); accept(result);
    });
  });
}
