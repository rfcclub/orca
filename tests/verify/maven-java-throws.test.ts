import { describe, expect, it } from 'vitest';
import { methodCallsAssertion } from '../../src/verify/maven.js';

describe('JAVA-001 throws declarations', () => {
  it('recognizes qualified and multiple exceptions without borrowing another method body', () => {
    const source = `abstract class Test {
      void checked() throws java.io.IOException, Exception { assertTrue(true); }
      abstract void empty() throws Exception;
      void other() { assertTrue(true); }
    }`;
    expect(methodCallsAssertion(source, 'checked')).toBe(true);
    expect(methodCallsAssertion(source, 'empty')).toBe(false);
  });
});
