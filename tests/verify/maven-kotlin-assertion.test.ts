import { describe, expect, it } from 'vitest';
import { methodCallsAssertion } from '../../src/verify/maven.js';

describe('MAVEN-127 Kotlin assertion evidence', () => {
  it('recognizes assertions in uniquely named block and expression body methods', () => {
    const source = `class Test {
      fun \`with spaces!\`() = runTest { assertThat(value).isEqualTo(1) }
      fun ordinary() { assertTrue(true) }
      fun empty() { /* assertTrue(true) */ val s = "assertTrue(true)" }
      fun duplicate() { assertTrue(true) }
      fun duplicate(value: Int) { assertTrue(true) }
    }`;
    expect(methodCallsAssertion(source, 'with spaces!')).toBe(true);
    expect(methodCallsAssertion(source, 'ordinary')).toBe(true);
    expect(methodCallsAssertion(source, 'empty')).toBe(false);
    expect(methodCallsAssertion(source, 'duplicate')).toBe(false);
  });

  it('does not borrow assertions from another method after a bodyless expression', () => {
    const source = `class Test {
      fun empty() = Unit
      fun other() { assertTrue(true) }
    }`;
    expect(methodCallsAssertion(source, 'empty')).toBe(false);
  });
});
