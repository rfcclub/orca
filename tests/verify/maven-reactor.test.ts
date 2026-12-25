import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveMavenModule } from '../../src/verify/maven-reactor.js';

const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-reactor-'));
  roots.push(dir);
  return dir;
}
function file(dir: string, path: string, content: string): void {
  const target = join(dir, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
const pom = (content = '') => `<project><modelVersion>4.0.0</modelVersion>${content}</project>`;
const modules = (...paths: string[]) => `<modules>${paths.map(path => `<module>${path}</module>`).join('')}</modules>`;
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('Maven reactor literal module resolution', () => {
  it('resolves root, direct and nested test owners', () => {
    const dir = root();
    file(dir, 'pom.xml', pom(modules('app', 'parent')));
    file(dir, 'app/pom.xml', pom());
    file(dir, 'parent/pom.xml', pom(modules('child')));
    file(dir, 'parent/child/pom.xml', pom());
    for (const path of ['src/test/java/T.java', 'app/src/test/java/T.java', 'parent/child/src/test/kotlin/T.kt']) file(dir, path, 'test');
    expect(resolveMavenModule(dir, 'src/test/java/T.java')).toBe('.');
    expect(resolveMavenModule(dir, 'app/src/test/java/T.java')).toBe('app');
    expect(resolveMavenModule(dir, 'parent/child/src/test/kotlin/T.kt')).toBe('parent/child');
  });

  it('refuses an unlisted module', () => {
    const dir = root();
    file(dir, 'pom.xml', pom());
    file(dir, 'other/pom.xml', pom());
    file(dir, 'other/src/test/java/T.java', 'test');
    expect(() => resolveMavenModule(dir, 'other/src/test/java/T.java')).toThrow();
  });

  it.each([modules('${child}'), `<profiles><profile>${modules('app')}</profile></profiles>`, modules('../outside')])
  ('refuses dynamic or escaping declarations: %s', declaration => {
    const dir = root();
    file(dir, 'pom.xml', pom(declaration));
    file(dir, 'src/test/java/T.java', 'test');
    expect(() => resolveMavenModule(dir, 'src/test/java/T.java')).toThrow();
  });

  it('refuses symlink escapes in modules and selected tests', () => {
    const dir = root();
    const outside = root();
    file(outside, 'pom.xml', pom());
    file(outside, 'src/test/java/T.java', 'test');
    symlinkSync(outside, join(dir, 'app'));
    file(dir, 'pom.xml', pom(modules('app')));
    expect(() => resolveMavenModule(dir, 'app/src/test/java/T.java')).toThrow();
    file(dir, 'pom.xml', pom());
    mkdirSync(join(dir, 'src/test/java'), { recursive: true });
    symlinkSync(join(outside, 'src/test/java/T.java'), join(dir, 'src/test/java/T.java'));
    expect(() => resolveMavenModule(dir, 'src/test/java/T.java')).toThrow();
  });
});
