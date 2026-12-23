import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));
const dirs: string[] = [];

function emptyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-help-flag-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SUBCOMMANDS = [
  'loop', 'loop-watch', 'init', 'intent', 'phase', 'spec', 'design', 'plan', 'verify',
  'check-contract', 'verify-receipt', 'spec-digest', 'record-red', 'property-probe',
  'check-outcomes', 'review-outcome', 'archive', 'publish', 'show', 'status', 'adapt',
  'self-check', 'gate-code', 'check', 'gate-plan', 'craft', 'gate-pipeline', 'learn',
  'plan-json', 'task', 'issue', 'pr', 'gha', 'version',
];

describe('CLI --help and -h handling across subcommands', () => {
  it('prints help and exits 0 without running or writing files for every subcommand', () => {
    const cwd = emptyDir();
    for (const sub of SUBCOMMANDS) {
      for (const flag of ['--help', '-h']) {
        const res = spawnSync(process.execPath, [cli, sub, flag], {
          cwd,
          encoding: 'utf8',
          timeout: 10000,
        });
        expect(res.status, `${sub} ${flag}: stdout=${res.stdout} stderr=${res.stderr}`).toBe(0);
        expect(res.stdout, `${sub} ${flag}`).toContain('Usage: orca <command> [options]');
        expect(readdirSync(cwd), `${sub} ${flag} wrote files`).toEqual([]);
      }
    }
  }, 30000);

  it('prints help for nested subcommands like issue create --help', () => {
    const cwd = emptyDir();
    const res = spawnSync(process.execPath, [cli, 'issue', 'create', '--help'], {
      cwd,
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('Usage: orca <command> [options]');
    expect(readdirSync(cwd)).toEqual([]);
  });

  it('still rejects unknown commands even when --help is passed', () => {
    const cwd = emptyDir();
    const res = spawnSync(process.execPath, [cli, 'no-such-command', '--help'], {
      cwd,
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Unknown command: no-such-command');
  });

  it('does not treat --help after -- as a help request', () => {
    const cwd = emptyDir();
    const res = spawnSync(process.execPath, [cli, 'adapt', '--', '--help'], {
      cwd,
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(res.stdout).not.toContain('Usage: orca <command> [options]');
  });
});
