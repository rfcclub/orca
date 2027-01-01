import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { replayTests } from '../../src/verify/replay.js';
import { mavenEvidence } from '../../src/verify/maven.js';

const available = (() => {
  try {
    execFileSync('mvn', ['--version'], { stdio: 'ignore' });
    execFileSync('javac', ['-version'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();

it.runIf(process.env.ORCA_REQUIRE_MAVEN === '1')('Maven and javac are available in CI', () => {
  expect(available).toBe(true);
});

const pom = (body: string) => `<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>${body}</project>`;
const parent = '<parent><groupId>fixture</groupId><artifactId>reactor</artifactId><version>1.0</version></parent>';
const dependency = '<dependency><groupId>fixture</groupId><artifactId>shared</artifactId><version>1.0</version></dependency>';
const junit = '<dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.11.3</version><scope>test</scope></dependency>';
const javaTest = 'java-app/src/test/java/demo/CalcTest.java';
const kotlinTest = 'kotlin-app/src/test/kotlin/unrelated/Different.kt';
const shared = 'shared/src/main/java/demo/Calc.java';

it.skipIf(!available)('replays real Java and Kotlin reactor selections against a shared upstream module (#139)', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-real-reactor-'));
  const oldMvn = process.env.ORCA_MVN;
  const write = (path: string, content: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root });
  try {
    delete process.env.ORCA_MVN;
    write('.gitignore', 'target/\n');
    write('openspec/config.yaml', 'schema: spec-driven\ntdd:\n  framework: junit-maven\n  accept_method_pass: true\n');
    write('pom.xml', pom(`<groupId>fixture</groupId><artifactId>reactor</artifactId><version>1.0</version><packaging>pom</packaging>
      <modules><module>shared</module><module>java-app</module><module>kotlin-app</module></modules>
      <properties><maven.compiler.release>17</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
      <build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin><plugin><artifactId>maven-surefire-plugin</artifactId><version>3.5.2</version></plugin></plugins></build>`));
    write('shared/pom.xml', pom(`${parent}<artifactId>shared</artifactId>`));
    write('java-app/pom.xml', pom(`${parent}<artifactId>java-app</artifactId><dependencies>${dependency}${junit}</dependencies>`));
    write('kotlin-app/pom.xml', pom(`${parent}<artifactId>kotlin-app</artifactId><dependencies>${dependency}${junit}
      <dependency><groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-stdlib</artifactId><version>2.1.10</version></dependency></dependencies>
      <build><plugins><plugin><groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-maven-plugin</artifactId><version>2.1.10</version>
      <executions><execution><id>test-compile</id><phase>test-compile</phase><goals><goal>test-compile</goal></goals>
      <configuration><jvmTarget>17</jvmTarget><sourceDirs><sourceDir>src/test/kotlin</sourceDir></sourceDirs></configuration>
      </execution></executions></plugin></plugins></build>`));
    const calc = (operator: string) => `package demo; public class Calc { public static int add(int a, int b) { return a ${operator} b; } }`;
    write(shared, calc('-'));
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'base');
    write(javaTest, 'package demo; import org.junit.jupiter.api.Test; import static org.junit.jupiter.api.Assertions.*; class CalcTest { @Test void CALC_001() { assertEquals(5, Calc.add(2, 3)); } }');
    write(kotlinTest, 'package demo\nimport org.junit.jupiter.api.Test\nimport org.junit.jupiter.api.Assertions.assertEquals\nclass CalcTest { @Test fun CALC_001() { assertEquals(5, Calc.add(2, 3)) } }\n');
    write(shared, calc('+'));
    git('add', '.'); git('commit', '-qm', 'fix');
    const selections = [{ id: 'CALC-001', test: javaTest }, { id: 'CALC-001', test: kotlinTest }];
    const receipts = selections.map(selection => replayTests(root, 'HEAD~1', [selection]));
    for (const [index, replay] of receipts.entries()) {
      expect(replay.passed, replay.reasons.join('\n')).toBe(true);
      expect(replay.base.outcome).toBe('red');
      expect(replay.head.outcome).toBe('green');
      expect(replay.head.command.args).toEqual(expect.arrayContaining(['-pl', index === 0 ? 'java-app' : 'kotlin-app', '-am', '-Dtest=demo.CalcTest,demo.CalcTest$*']));
      expect(replay.head.assertions[0].status).toBe('passed');
      expect(replay.setup.dependency_root).toBe('maven-local-repository');
      expect(mavenEvidence(root, [selections[1 - index]], replay.head.report, 0).outcome).toBe('inconclusive');
    }
  } finally {
    if (oldMvn === undefined) delete process.env.ORCA_MVN;
    else process.env.ORCA_MVN = oldMvn;
    rmSync(root, { recursive: true, force: true });
  }
}, 900000);
