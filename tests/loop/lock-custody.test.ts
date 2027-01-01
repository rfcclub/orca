import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('project lock custody survives the owner exit', () => {
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), 'orca-custody-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    return { root, lock: join(root, '.git', 'orca-loop.lock') };
  };
  // A dead owner: pid 2147483646 does not exist, so the lock is reclaimable unless custody says otherwise.
  const deadLock = (lock: string, custody?: unknown) =>
    writeFileSync(lock, JSON.stringify({ pid: 2147483646, started: { 'C/UTC': 'x' }, key: 'dead', ...(custody ? { custody } : {}) }));

  it('a pending marker blocks the next run (write failure fails closed)', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      deadLock(lock, { pending: true });
      expect(() => acquireProjectLock(root)).toThrow(/operator recovery required/);
      expect(existsSync(lock)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('an unconfirmed nested worker stop blocks the next run', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      deadLock(lock, { nested: true, groups: [] });
      expect(() => acquireProjectLock(root)).toThrow(/operator recovery required/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a confirmed record with no live groups is reclaimed', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      deadLock(lock, { groups: [] });
      const release = acquireProjectLock(root);
      expect(JSON.parse(readFileSync(lock, 'utf8')).pid).toBe(process.pid);
      release();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('live groups in the record block the next run', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      const { spawn } = await import('node:child_process');
      const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      try {
        deadLock(lock, { groups: [child.pid] });
        expect(() => acquireProjectLock(root)).toThrow(/may still be running/);
      } finally { process.kill(-child.pid!, 'SIGKILL'); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('setCustody writes into the owner lock and a worker exit 75 is remembered', async () => {
    const { acquireProjectLock, runBounded, hasNestedUnconfirmed } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      const release = acquireProjectLock(root);
      release.setCustody({ pending: true });
      expect(JSON.parse(readFileSync(lock, 'utf8')).custody).toEqual({ pending: true });
      release();
      expect(hasNestedUnconfirmed()).toBe(false);
      const r = await runBounded({ command: process.execPath, args: ['-e', 'process.exit(75)'], cwd: root, timeoutMs: 10000 });
      expect(r.exit_code).toBe(75);
      expect(hasNestedUnconfirmed()).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a worker forced down by the stop gives no receipt and is unconfirmed', async () => {
    const { runBounded, terminateAllGroups, hasUnreceiptedStop } = await import('../../src/loop/process.js');
    const { root } = repo();
    try {
      expect(hasUnreceiptedStop()).toBe(false);
      const run = runBounded({ command: process.execPath, args: ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], cwd: root, timeoutMs: 30000 });
      await new Promise(r => setTimeout(r, 300));
      expect(await terminateAllGroups({ termMs: 200, killMs: 3000 })).toEqual([]);
      expect((await run).exit_code).toBeNull();
      expect(hasUnreceiptedStop()).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a lock marked pending at start is not reclaimed after the owner dies', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      const release = acquireProjectLock(root);
      release.setCustody({ pending: true });
      const held = JSON.parse(readFileSync(lock, 'utf8'));
      writeFileSync(lock, JSON.stringify({ ...held, pid: 2147483646 }));
      expect(() => acquireProjectLock(root)).toThrow(/operator recovery required/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
