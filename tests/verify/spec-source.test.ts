import { expect, it } from 'vitest';
import { hasSpecSource, readApprovedSpecSource } from '../../src/verify/spec-source.js';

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
