import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { testClassOf } from '../../src/verify/maven.js';

const roots: string[] = [];
function file(dir: string, path: string, content: string): void {
  const target = join(dir, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
const pom = (content = '') => `<project><modelVersion>4.0.0</modelVersion>${content}</project>`;
const kt = 'package demo\n\nclass CalcTest {\n}\n';
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('Kotlin test under src/test/java', () => {
  it('resolves the declared class at the root and in a module, like src/test/kotlin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-ktjava-'));
    roots.push(dir);
    file(dir, 'pom.xml', pom('<modules><module>app</module></modules>'));
    file(dir, 'app/pom.xml', pom());
    file(dir, 'app/src/test/java/CalcTest.kt', kt);
    file(dir, 'app/src/test/kotlin/CalcTest.kt', kt);
    expect(testClassOf(dir, 'app/src/test/java/CalcTest.kt')).toBe('demo.CalcTest');
    expect(testClassOf(dir, 'app/src/test/kotlin/CalcTest.kt')).toBe('demo.CalcTest');
  });

  it('still refuses a .kt file outside the test roots', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-ktjava-'));
    roots.push(dir);
    file(dir, 'pom.xml', pom());
    file(dir, 'src/main/java/CalcTest.kt', kt);
    expect(() => testClassOf(dir, 'src/main/java/CalcTest.kt')).toThrow();
  });
});
