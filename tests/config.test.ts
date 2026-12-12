import { describe, it, expect } from 'vitest';
import { loadConfig, type OrcaConfig } from '../src/config/loader.js';

describe('Config System', () => {
  it('applies all defaults on empty config', () => {
    const config = loadConfig(null);
    expect(config.schema).toBe('spec-driven');
    expect(config.tdd.framework).toBe('vitest');
    expect(config.tdd.enforce).toBe(true);
    expect(config.tdd.coverageThreshold).toBe(100);
    expect(config.context).toBe('');
  });

  it('fills missing fields with defaults', () => {
    const yaml = `tdd:\n  framework: jest\n`;
    const config = loadConfig(yaml);
    expect(config.tdd.framework).toBe('jest');
    expect(config.tdd.enforce).toBe(true); // default
    expect(config.tdd.coverageThreshold).toBe(100); // default
  });

  it('validates coverage_threshold range (0-100)', () => {
    expect(() => loadConfig(`tdd:\n  coverage_threshold: 150\n`)).toThrow(/100/);
  });

  it('reads accept_method_pass, off by default', () => {
    expect(loadConfig(`tdd:\n  framework: junit-maven\n`).tdd.acceptMethodPass).toBe(false);
    expect(loadConfig(`tdd:\n  accept_method_pass: true\n`).tdd.acceptMethodPass).toBe(true);
    expect(() => loadConfig(`tdd:\n  accept_method_pass: false\n  accept_method_pass: true\n`)).toThrow(/more than once/);
    expect(() => loadConfig(`tdd:\n  accept_method_pass: true\ntdd:\n  accept_method_pass: false\n`)).toThrow(/more than once/);
  });

  it('validates framework enum', () => {
    expect(() => loadConfig(`tdd:\n  framework: unknown-thing\n`)).toThrow(/vitest|jest|pytest|xunit|custom/);
  });;

  it('substitutes env vars', () => {
    process.env.TEST_ORCA_CMD = 'my-custom-runner';
    const config = loadConfig(`tdd:\n  framework: custom\n  command: \${TEST_ORCA_CMD}\n`);
    expect(config.tdd.command).toBe('my-custom-runner');
    delete process.env.TEST_ORCA_CMD;
  });

  it('errors on undefined env var', () => {
    expect(() => loadConfig(`tdd:\n  command: \${NONEXISTENT_VAR_12345}\n`)).toThrow(/not set/);
  });

  it('uses defaults when config not found', () => {
    const config = loadConfig(null);
    expect(config.schema).toBe('spec-driven');
  });

  it('reads issue.public_cleaning, which defaults to on when the section is present', () => {
    expect(loadConfig('issue:\n  public_cleaning: false\n').issue?.public_cleaning).toBe(false);
    expect(loadConfig('issue:\n  public_cleaning: true\n').issue?.public_cleaning).toBe(true);
  });
});
