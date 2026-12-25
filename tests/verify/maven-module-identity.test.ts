import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveMavenModule } from '../../src/verify/maven-reactor.js';

let root = '';
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

it('issue 127: canonicalizes equivalent module test paths', () => {
  root = mkdtempSync(join(tmpdir(), 'orca-module-identity-'));
  mkdirSync(join(root, 'app/src/test/java'), { recursive: true });
  writeFileSync(join(root, 'pom.xml'), '<project><modules><module>app</module></modules></project>');
  writeFileSync(join(root, 'app/pom.xml'), '<project/>');
  writeFileSync(join(root, 'app/src/test/java/T.java'), 'class T {}');
  expect(resolveMavenModule(root, 'app/./src/test/java/T.java')).toBe('app');
});
