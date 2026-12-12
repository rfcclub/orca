import { expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasSpecSource, readApprovedSpecSource, resolveSpecSource } from '../../src/verify/spec-source.js';

const approval = '## Intent Approval\nStatus: APPROVED';

it('keeps the standard workflow when spec source examples are outside approval', () => {
  const intent = [
    '# Intent', '## Problem', 'Show an example of the opt-in fields.',
    '```text', 'Spec Source: local:spec.md', 'Spec SHA-256: example', '```',
    'Spec Source: local:spec.md', '', approval,
  ].join('\n');
  expect(hasSpecSource(intent)).toBe(false);
  expect(readApprovedSpecSource('.', intent)).toBeUndefined();
});

it('ignores fenced and commented examples within and after the final approval', () => {
  const intent = [
    approval, '~~~text', 'Spec Source: local:spec.md', '~~~',
    '<!--', 'Spec SHA-256: example', '-->',
    '```md', '## Intent Approval', 'Spec Source: local:spec.md', '```',
    '## Notes', 'Spec Source: local:spec.md',
  ].join('\r\n');
  expect(hasSpecSource(intent)).toBe(false);
  expect(readApprovedSpecSource('.', intent)).toBeUndefined();
});

it('still refuses a real incomplete lightweight binding in the final approval', () => {
  const intent = approval + '\nSpec Source: local:spec.md\n<!--\nSpec SHA-256: example\n-->';
  expect(hasSpecSource(intent)).toBe(true);
  expect(() => readApprovedSpecSource('.', intent)).toThrow('Exactly one Spec SHA-256');
});

it('reads approval fields and headings indented by up to three spaces, as Markdown renders them', () => {
  const intent = ['# Intent', '  ## Intent Approval', '   Status: APPROVED', ' Spec Source: local:spec.md', '  Spec SHA-256: example'].join('\n');
  expect(hasSpecSource(intent)).toBe(true);
  expect(() => readApprovedSpecSource('.', intent)).toThrow('Spec SHA-256 must be the approved');
});

it('treats four-space indentation as a code block, not as approval metadata', () => {
  const intent = [approval, '    Spec Source: local:spec.md', '    Spec SHA-256: example'].join('\n');
  expect(hasSpecSource(intent)).toBe(false);
});

it('keeps visible text after an inline comment closed on the same line', () => {
  const intent = ['## Intent Approval', 'Status: <!-- reviewed 2026-12-12 --> APPROVED',
    'Spec Source: <!-- chosen source --> local:spec.md', 'Spec SHA-256: example'].join('\n');
  expect(() => readApprovedSpecSource('.', intent)).toThrow('Spec SHA-256 must be the approved');
});

it('still hides a line that opens with a comment and text inside an unclosed comment', () => {
  const intent = [approval, '<!-- note --> Spec Source: local:spec.md', 'Spec SHA-256: x <!-- open', 'Spec Source: hidden', '-->'].join('\n');
  expect(() => readApprovedSpecSource('.', intent)).toThrow('Exactly one Spec Source');
});

it('accepts criteria and their heading indented by up to three spaces and refuses an indented code line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-spec-source-indent-'));
  try {
    writeFileSync(join(dir, 'spec.md'), '# Spec\n  ## Acceptance Criteria\n- AC-1: WHEN a THEN b\n   - AC-2: WHEN c THEN d\n');
    expect(resolveSpecSource(dir, 'local:spec.md').ids).toEqual(['AC-1', 'AC-2']);
    writeFileSync(join(dir, 'spec.md'), '# Spec\n## Acceptance Criteria\n- AC-1: WHEN a THEN b\n    - AC-2: WHEN c THEN d\n');
    expect(() => resolveSpecSource(dir, 'local:spec.md')).toThrow('one `- AC-1: WHEN ... THEN ...` line');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
