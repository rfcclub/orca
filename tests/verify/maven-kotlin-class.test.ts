import { describe, expect, it } from 'vitest';
import { kotlinTestClass } from '../../src/verify/maven-kotlin.js';

describe('Kotlin test class resolution', () => {
  it('uses declarations instead of the file path and ignores comments and strings', () => {
    expect(kotlinTestClass('package actual.pkg\n// class Decoy\nclass RealTest { val text = "class Fake" }')).toBe('actual.pkg.RealTest');
    expect(kotlinTestClass('class DefaultTest {}')).toBe('DefaultTest');
    expect(kotlinTestClass('class Test { fun `works with spaces`() {} }')).toBe('Test');
  });

  it('refuses ambiguous or unsupported declarations', () => {
    for (const source of [
      'class First {}\nclass Second {}',
      'package one\npackage two\nclass Test {}',
      'class Outer { class Inner {} }',
      'interface Test {}',
      'class `Test with spaces` {}',
      '/* class Fake /* nested */ class Fake2 */ class Test {}',
      'class Test { val s = "unterminated }',
    ]) expect(() => kotlinTestClass(source)).toThrow();
  });
});
