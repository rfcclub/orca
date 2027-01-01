import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script helper without types
import { classifyRun } from '../../scripts/corpus-result.mjs';

describe('corpus run classification', () => {
  it('treats a completed nonzero exit as an orderly refusal', () => {
    expect(classifyRun({ status: 1, signal: null }).kind).toBe('refused');
  });
  it('treats exit 0 as passed', () => {
    expect(classifyRun({ status: 0, signal: null }).kind).toBe('passed');
  });
  it('treats a timeout, signal, spawn error or missing status as interrupted', () => {
    expect(classifyRun({ status: null, signal: 'SIGTERM', error: new Error('spawnSync ETIMEDOUT') }).kind).toBe('interrupted');
    expect(classifyRun({ status: null, signal: 'SIGKILL' }).kind).toBe('interrupted');
    expect(classifyRun({ status: null, signal: null, error: new Error('ENOENT') }).kind).toBe('interrupted');
    expect(classifyRun({ status: 1, signal: null, error: new Error('ETIMEDOUT') }).kind).toBe('interrupted');
    expect(classifyRun({ status: null, signal: null }).kind).toBe('interrupted');
  });
});
