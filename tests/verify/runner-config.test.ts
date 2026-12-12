import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bunBinary } from '../../src/verify/bun.js';
import { frameworkOf } from '../../src/verify/execution.js';

const roots: string[] = [];
const temp = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); roots.push(dir); return dir; };
const saved = { PATH: process.env.PATH, ORCA_BUN: process.env.ORCA_BUN };
afterEach(() => {
  process.env.PATH = saved.PATH;
  if (saved.ORCA_BUN === undefined) delete process.env.ORCA_BUN; else process.env.ORCA_BUN = saved.ORCA_BUN;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const config = (root: string, dir: string, framework: string) => {
  mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, dir, 'config.yaml'), `schema: spec-driven\ntdd:\n  framework: ${framework}\n`);
};

it('reads tdd.framework from a legacy loomkit/config.yaml instead of falling back to vitest', () => {
  const root = temp('orca-framework-legacy-');
  config(root, 'loomkit', 'bun');
  expect(frameworkOf(root)).toBe('bun');
});

it('keeps openspec first and prefers the legacy workspace over orca, as getWorkspaceDir does', () => {
  const root = temp('orca-framework-order-');
  config(root, 'orca', 'vitest');
  config(root, 'loomkit', 'bun');
  expect(frameworkOf(root)).toBe('bun');
  config(root, 'openspec', 'vitest');
  expect(frameworkOf(root)).toBe('vitest');
});

it('on Windows resolves bun.exe and never the extensionless shim beside it', () => {
  const bin = temp('orca-bun-win-');
  writeFileSync(join(bin, 'bun'), '#!/bin/sh\n');
  writeFileSync(join(bin, 'bun.exe'), 'MZ');
  delete process.env.ORCA_BUN;
  process.env.PATH = bin;
  expect(bunBinary('win32')).toBe(realpathSync(join(bin, 'bun.exe')));
  expect(bunBinary('linux')).toBe(realpathSync(join(bin, 'bun')));
});

it('on Windows with only the shim on PATH reports bun.exe missing', () => {
  const bin = temp('orca-bun-shim-');
  writeFileSync(join(bin, 'bun'), '#!/bin/sh\n');
  delete process.env.ORCA_BUN;
  process.env.PATH = bin;
  expect(() => bunBinary('win32')).toThrow('bun.exe binary not found on PATH (set ORCA_BUN)');
});
