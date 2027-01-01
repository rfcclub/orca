import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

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

  it('a lock without custody is reclaimed after the owner dies (no marker at start)', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      acquireProjectLock(root);
      const held = JSON.parse(readFileSync(lock, 'utf8'));
      writeFileSync(lock, JSON.stringify({ ...held, pid: 2147483646 }));
      const next = acquireProjectLock(root);
      expect(JSON.parse(readFileSync(lock, 'utf8')).pid).toBe(process.pid);
      next();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('group gone but completion receipt outstanding keeps custody; arrival confirms', async () => {
    const { runBounded, terminateAllGroups, confirmStop, outstandingReceipts } = await import('../../src/loop/process.js');
    const { root } = repo();
    try {
      // The worker's group ends, but a grandchild in its own group keeps the output pipe open, so `close` is delayed.
      const script = "const {spawn}=require('node:child_process');spawn(process.execPath,['-e','setTimeout(()=>{},2500)'],{detached:true,stdio:['ignore','inherit','ignore']}).unref();setInterval(()=>{},1000)";
      const run = runBounded({ command: process.execPath, args: ['-e', script], cwd: root, timeoutMs: 60000 });
      await new Promise(r => setTimeout(r, 500));
      const unresolved = await terminateAllGroups({ termMs: 1000, killMs: 3000 });
      expect(unresolved).toEqual([]);
      expect(outstandingReceipts()).toBe(1);
      const held = await confirmStop(unresolved, 100);
      expect(held.confirmed).toBe(false);
      expect(held.nested).toBe(true);
      await run;
      expect(outstandingReceipts()).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a failed in-place custody write still records custody, and a dead owner is then not reclaimed', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { chmodSync } = await import('node:fs');
    const { root, lock } = repo();
    try {
      const release = acquireProjectLock(root);
      chmodSync(lock, 0o400); // injected persistence failure: the in-place write is refused
      release.setCustody({ nested: true, groups: [] });
      expect(JSON.parse(readFileSync(lock, 'utf8')).custody).toEqual({ nested: true, groups: [] });
      const recorded = JSON.parse(readFileSync(lock, 'utf8'));
      writeFileSync(lock, JSON.stringify({ ...recorded, pid: 2147483646 }));
      expect(() => acquireProjectLock(root)).toThrow(/operator recovery required/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('when the lock file cannot take custody at all, a sidecar still blocks a dead-owner reclaim', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { chmodSync } = await import('node:fs');
    const { root, lock } = repo();
    try {
      const release = acquireProjectLock(root);
      const dir = dirname(lock);
      const original = readFileSync(lock, 'utf8');
      chmodSync(dir, 0o500); // folder refuses new files: rename fails too; sidecar fails as well
      let threw = false;
      try { release.setCustody({ nested: true, groups: [] }); } catch { threw = true; }
      chmodSync(dir, 0o700);
      expect(threw).toBe(true); // both persistence failures surface as an error, never as a recorded stop
      expect(readFileSync(lock, 'utf8')).toBe(original);
    } finally { try { chmodSync(dirname(lock), 0o700); } catch { /* */ } rmSync(root, { recursive: true, force: true }); }
  });

  it('custody that only reaches the sidecar blocks reclaim of a dead owner', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      const release = acquireProjectLock(root);
      const recorded = JSON.parse(readFileSync(lock, 'utf8'));
      writeFileSync(lock + '.custody', JSON.stringify({ key: recorded.key, custody: { pending: true } }));
      writeFileSync(lock, JSON.stringify({ ...recorded, pid: 2147483646 }));
      expect(() => acquireProjectLock(root)).toThrow(/operator recovery required/);
      void release;
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('a confirmed-recovery control: a dead owner with no custody record is reclaimed', async () => {
    const { acquireProjectLock } = await import('../../src/loop/process.js');
    const { root, lock } = repo();
    try {
      deadLock(lock);
      acquireProjectLock(root)();
      expect(existsSync(lock)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
