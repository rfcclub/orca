import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkTestPinsBehavior } from 'seal-gate'
import { DOTNET_ASSERTION, goProbe, probeRunner } from '../../src/harness/probe-runner.ts'

const modules = fileURLToPath(new URL('../../node_modules', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }) })

const GO_CALC_TEST = 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tt.Log("adding")\n\tif Add(2, 3) != 5 { t.Errorf("wrong sum") }\n}\n'

const has = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); return true } catch { return false } }
const hasGo = has('go', ['version'])
const hasPython = has('python3', ['--version'])
const hasMaven = has('mvn', ['--version']) && has('javac', ['-version'])
const hasDotnet = (() => { try { return Number(execFileSync('dotnet', ['--version'], { encoding: 'utf8' }).split('.')[0]) >= 8 } catch { return false } })()
const csproj = (packages: string, framework = '<TargetFramework>net8.0</TargetFramework>') => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>${framework}<IsPackable>false</IsPackable><IsTestProject>true</IsTestProject></PropertyGroup>
  <ItemGroup><Compile Include="../../src/Calc/*.cs" /></ItemGroup>
  <ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.6.0" />${packages}</ItemGroup>
</Project>
`
const XUNIT = '<PackageReference Include="xunit" Version="2.4.2" /><PackageReference Include="xunit.runner.visualstudio" Version="2.4.5" />'
const CALC_CS = 'namespace Calc;\npublic static class Calculator { public static int Add(int a, int b) { return a + b; } }\n'

function project(framework: string | null, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-probe-'))
  roots.push(root)
  if (framework) files = { 'openspec/config.yaml': `schema: spec-driven\ntdd:\n  framework: ${framework}\n`, ...files }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

async function probe(root: string, test: string) {
  const runner = probeRunner(root, join(root, test))
  if ('skip' in runner) throw new Error(runner.skip)
  const { cleanup, ...run } = runner
  try {
    return await checkTestPinsBehavior({ test_file: join(root, test), workdir: root, ...run } as never)
  } finally {
    cleanup?.()
  }
}

describe('probeRunner picks the configured runner', () => {
  it('runs vitest for the default framework, not bun', () => {
    const root = project(null, { 'package.json': '{"type":"module"}\n', 'tests/a.test.js': '' })
    symlinkSync(modules, join(root, 'node_modules'), 'dir')
    const runner = probeRunner(root, join(root, 'tests/a.test.js'))
    expect(runner).toMatchObject({ assertion_evidence: 'output-text' })
    if ('skip' in runner) throw new Error(runner.skip)
    expect(runner.run_command[0]).toBe(process.execPath)
    expect(runner.run_command[1]).toEqual([expect.stringMatching(/vitest\.mjs$/), 'run', 'tests/a.test.js', '--root', expect.any(String)])
  })

  it('keeps bun test with its marked-assertion evidence for tdd.framework bun', () => {
    const root = project('bun', { 'tests/a.test.ts': '' })
    const runner = probeRunner(root, join(root, 'tests/a.test.ts'))
    if ('skip' in runner) return expect(runner.skip).toMatch(/bun runner is unavailable/)
    expect(runner).toMatchObject({ assertion_evidence: 'bun' })
    expect(runner.run_command[1]).toEqual(['test', 'tests/a.test.ts'])
  })

  it.runIf(hasGo)('runs go test on the test file\'s package, only on the tests that file declares', () => {
    const root = project('go-test', { 'calc/calc_test.go': GO_CALC_TEST, 'calc/empty_test.go': 'package calc\n' })
    const runner = probeRunner(root, join(root, 'calc/calc_test.go'))
    if ('skip' in runner) throw new Error(runner.skip)
    expect(runner.run_command[1]).toEqual(['test', '-count=1', '-run', '^(?:TestAdd)$', './calc'])
    expect(probeRunner(root, join(root, 'calc/empty_test.go'))).toEqual({ skip: 'empty_test.go declares no test function with a check call Orca can see' })
  })

  it.runIf(hasMaven)('runs mvn test on the test class', () => {
    const root = project('junit-maven', { 'src/test/java/demo/CalcTest.java': '' })
    const runner = probeRunner(root, join(root, 'src/test/java/demo/CalcTest.java'))
    if ('skip' in runner) throw new Error(runner.skip)
    expect(runner.run_command[1]).toContain('-Dtest=demo.CalcTest')
  })

  it.runIf(hasDotnet)('runs dotnet test on the classes the file declares, pinned to the one evaluated framework', () => {
    const files = { 'src/Calc/Calc.cs': CALC_CS, 'tests/Calc.Tests/CalcTests.cs': 'using Xunit;\nnamespace Calc.Tests;\npublic class CalcTests { [Fact] public void A() { Assert.Equal(5, Calc.Calculator.Add(2, 3)); } }\n' }
    const root = project('dotnet-test', { ...files, 'tests/Calc.Tests/Calc.Tests.csproj': csproj(XUNIT) })
    const runner = probeRunner(root, join(root, 'tests/Calc.Tests/CalcTests.cs'))
    if ('skip' in runner) throw new Error(runner.skip)
    expect(runner.run_command[1].slice(0, 5)).toEqual(['test', 'tests/Calc.Tests/Calc.Tests.csproj', '--nologo', '--framework', 'net8.0'])
    expect(runner.run_command[1].at(-1)).toBe('FullyQualifiedName~Calc.Tests.CalcTests.|FullyQualifiedName~Calc.Tests.CalcTests+')
    // Each probe builds in a private folder of its own, which only its cleanup removes; nothing is built yet.
    const artifacts = runner.run_command[1][runner.run_command[1].indexOf('--artifacts-path') + 1]
    expect(artifacts.startsWith(tmpdir())).toBe(true)
    expect(existsSync(artifacts)).toBe(false)
    const other = probeRunner(root, join(root, 'tests/Calc.Tests/CalcTests.cs'))
    if ('skip' in other) throw new Error(other.skip)
    const otherArtifacts = other.run_command[1][other.run_command[1].indexOf('--artifacts-path') + 1]
    expect(dirname(otherArtifacts)).not.toBe(dirname(artifacts))
    runner.cleanup!()
    expect(existsSync(dirname(artifacts))).toBe(false)
    expect(existsSync(dirname(otherArtifacts))).toBe(true)
    other.cleanup!()
    expect(existsSync(dirname(otherArtifacts))).toBe(false)
    // A skip leaves no folder behind.
    const probeFolders = () => readdirSync(tmpdir()).filter(name => name.startsWith('orca-probe-dotnet-')).length
    const before = probeFolders()
    const multi = project('dotnet-test', { ...files,
      'tests/Calc.Tests/Calc.Tests.csproj': csproj(XUNIT, '<TargetFrameworks>net8.0;net7.0</TargetFrameworks>') })
    expect(probeRunner(multi, join(multi, 'tests/Calc.Tests/CalcTests.cs'))).toEqual({
      skip: 'tests/Calc.Tests/Calc.Tests.csproj evaluates to net8.0, net7.0 target frameworks, not one' })
    expect(probeFolders()).toBe(before)
    const partial = project('dotnet-test', { ...files, 'tests/Calc.Tests/Calc.Tests.csproj': csproj(XUNIT),
      'tests/Calc.Tests/CalcTests.cs': 'namespace Calc.Tests;\npublic partial class CalcTests { }\n' })
    expect(probeRunner(partial, join(partial, 'tests/Calc.Tests/CalcTests.cs'))).toMatchObject({ skip: expect.stringMatching(/partial type/) })
  }, 300000)

  it('names a framework it cannot probe instead of running bun on it', () => {
    const root = project('cargo-test', { 'tests/calc.rs': '' })
    expect(probeRunner(root, join(root, 'tests/calc.rs'))).toEqual({ skip: 'tdd.framework cargo-test has no mutation-probe runner yet' })
  })

  it('counts only assertion text as a kill, never a build error or a panic', () => {
    const pattern = (framework: string, file: string) => {
      const root = project(framework, { [file]: '' })
      const runner = probeRunner(root, join(root, file))
      if ('skip' in runner) return undefined
      return runner.failure_pattern
    }
    const probe = goProbe(GO_CALC_TEST, 'calc_test.go')
    if ('skip' in probe) throw new Error(probe.skip)
    const go = probe.failure_pattern
    expect(go.test('--- FAIL: TestAdd (0.00s)\n    calc_test.go:7: got 6, want 5\nFAIL\n')).toBe(true)
    // t.Log prints the same shape, from a line that is not a check call.
    expect(go.test('--- FAIL: TestAdd (0.00s)\n    calc_test.go:6: adding\nFAIL\n')).toBe(false)
    // Another file's failure in the same package.
    expect(go.test('--- FAIL: TestOther (0.00s)\n    other_test.go:7: unrelated\nFAIL\n')).toBe(false)
    expect(go.test('# ex/calc [ex/calc.test]\ncalc/calc_test.go:7:3: undefined: ad\nFAIL\tex/calc [build failed]\n')).toBe(false)
    expect(go.test('--- FAIL: TestAdd (0.00s)\npanic: runtime error [recovered]\n\t/tmp/x/calc/calc_test.go:6 +0x18\n')).toBe(false)
    const java = pattern('junit-maven', 'src/test/java/demo/CalcTest.java')
    if (java) {
      expect(java.test('org.opentest4j.AssertionFailedError: expected: <6> but was: <5>\n')).toBe(true)
      expect(java.test('[ERROR] COMPILATION ERROR :\n[ERROR] CalcTest.java:[5,3] cannot find symbol\n')).toBe(false)
    }
    const failed = (message: string) => `  Failed T.C.A [5 ms]\n  Error Message:\n${message}\n  Stack Trace:\n     at T.C.A()\n`
    expect(DOTNET_ASSERTION.test(failed('   Assert.Equal() Failure\nExpected: 5\nActual:   -1'))).toBe(true)
    expect(DOTNET_ASSERTION.test(failed('     Expected: 5\n  But was:  -1\n'))).toBe(true)
    expect(DOTNET_ASSERTION.test(failed('   Assert.AreEqual failed. Expected:<5>. Actual:<-1>. '))).toBe(true)
    expect(DOTNET_ASSERTION.test(failed('   System.InvalidOperationException : Expected: x'))).toBe(false)
    expect(DOTNET_ASSERTION.test(failed('   Test method T.C.E threw exception: \nSystem.InvalidOperationException: Expected: x'))).toBe(false)
    expect(DOTNET_ASSERTION.test('CalcTests.cs(3,40): error CS0103: The name \'Ad\' does not exist in the current context\n')).toBe(false)
    const python = pattern('python-unittest', 'tests/test_calc.py')
    if (python) {
      expect(python.test('Traceback (most recent call last):\nAssertionError: 6 != 5\n')).toBe(true)
      expect(python.test('SyntaxError: invalid syntax\n')).toBe(false)
    }
  })
})

// A test that pins its behaviour: every mutation fails an assertion. A weak one: a number in a
// comment comes first, so the number mutation changes nothing the test checks and survives.
describe('Seal mutation probe through the configured runner', () => {
  it('vitest: pinned and unpinned', async () => {
    const files = { 'package.json': '{"type":"module"}\n', 'calc.js': 'export const add = (a, b) => a + b\n' }
    const root = project(null, { ...files,
      'tests/pinned.test.js': "import { it, expect } from 'vitest'\nimport { add } from '../calc.js'\nit('adds', () => { expect(add(2, 3)).toBe(5) })\n",
      'tests/weak.test.js': "// limit 42\nimport { it, expect } from 'vitest'\nimport { add } from '../calc.js'\nit('adds', () => { expect(add(1, 1) > 0).toBeTruthy() })\n",
    })
    symlinkSync(modules, join(root, 'node_modules'), 'dir')
    expect(await probe(root, 'tests/pinned.test.js')).toEqual({ pinned: true, survivors: [] })
    expect(await probe(root, 'tests/weak.test.js')).toMatchObject({ pinned: false })
  }, 120000)

  it.runIf(hasPython)('python-unittest: pinned and unpinned', async () => {
    const root = project('python-unittest', {
      'calc.py': 'def add(a, b):\n    return a + b\n',
      'tests/__init__.py': '',
      'tests/test_pinned.py': 'import unittest\nfrom calc import add\n\nclass T(unittest.TestCase):\n    def test_adds(self):\n        self.assertEqual(add(2, 3), 5)\n',
      'tests/test_weak.py': '# limit 42\nimport unittest\nfrom calc import add\n\nclass T(unittest.TestCase):\n    def test_adds(self):\n        self.assertTrue(add(1, 1) > 0)\n',
    })
    expect(await probe(root, 'tests/test_pinned.py')).toEqual({ pinned: true, survivors: [] })
    expect(await probe(root, 'tests/test_weak.py')).toMatchObject({ pinned: false })
  }, 120000)

  it.runIf(hasDotnet)('dotnet-test: pinned and unpinned', async () => {
    const xunit = (comment: string, body: string) => `${comment}using Xunit;\nnamespace Calc.Tests;\npublic class CalcTests { [Fact] public void A() { ${body} } }\n`
    const root = project('dotnet-test', { 'src/Calc/Calc.cs': CALC_CS, 'tests/Calc.Tests/Calc.Tests.csproj': csproj(XUNIT),
      'tests/Calc.Tests/CalcTests.cs': xunit('', 'Assert.Equal(5, Calc.Calculator.Add(2, 3));') })
    expect(await probe(root, 'tests/Calc.Tests/CalcTests.cs')).toEqual({ pinned: true, survivors: [] })
    writeFileSync(join(root, 'tests/Calc.Tests/CalcTests.cs'), xunit('// limit 42\n', 'Assert.True(Calc.Calculator.Add(1, 1) > 0);'))
    expect(await probe(root, 'tests/Calc.Tests/CalcTests.cs')).toMatchObject({ pinned: false })
    expect(existsSync(join(root, 'tests/Calc.Tests/bin')) || existsSync(join(root, 'tests/Calc.Tests/obj'))).toBe(false)
  }, 900000)

  it.runIf(hasGo)('go-test: pinned and unpinned', async () => {
    const root = project('go-test', {
      'go.mod': 'module ex\n\ngo 1.21\n',
      'calc/calc.go': 'package calc\n\nfunc Add(a, b int) int { return a + b }\n',
      'calc/calc_test.go': 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(2, 3) != 5 {\n\t\tt.Errorf("wrong sum")\n\t}\n}\n',
      'weak/calc.go': 'package weak\n\nfunc Add(a, b int) int { return a + b }\n',
      'weak/calc_test.go': '// limit 42\npackage weak\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 1) < 0 {\n\t\tt.Errorf("negative sum")\n\t}\n}\n',
    })
    expect(await probe(root, 'calc/calc_test.go')).toEqual({ pinned: true, survivors: [] })
    expect(await probe(root, 'weak/calc_test.go')).toMatchObject({ pinned: false })
  }, 300000)

  it.runIf(hasGo)('go-test: a logged line or another test\'s failure is never a kill', async () => {
    const root = project('go-test', {
      'go.mod': 'module ex\n\ngo 1.21\n',
      // Flipping true to false fails the test, but the only line it prints is the t.Log.
      'mix/mix_test.go': 'package mix\n\nimport "testing"\n\nfunc TestWeak(t *testing.T) {\n\tok := true\n\tif !ok {\n\t\tt.Log("state changed")\n\t\tt.Fail()\n\t}\n}\n',
      // A failing test elsewhere in the package: outside the probe's -run, so the baseline still passes.
      'mix/other_test.go': 'package mix\n\nimport "testing"\n\nfunc TestOther(t *testing.T) {\n\tt.Errorf("unrelated")\n}\n',
    })
    const result = await probe(root, 'mix/mix_test.go')
    expect(result).toMatchObject({ skipped: true, reason: expect.stringContaining('no mutation run failed with assertion-failure evidence') })
  }, 300000)

  it.runIf(hasPython)('python-unittest: a stale .pyc with the same size and mtime is never run', () => {
    const root = project('python-unittest', {
      'tests/__init__.py': '',
      'tests/test_calc.py': 'import unittest\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(1, 1)\n',
    })
    const file = join(root, 'tests/test_calc.py')
    execFileSync('python3', ['-m', 'compileall', '-q', join(root, 'tests')])
    const { atime, mtime } = statSync(file)
    // The same number of bytes, and the original mtime: the cached bytecode still looks current.
    writeFileSync(file, 'import unittest\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(1, 2)\n')
    utimesSync(file, atime, mtime)
    const runner = probeRunner(root, file)
    if ('skip' in runner) throw new Error(runner.skip)
    const stale = (() => { try { execFileSync(runner.run_command[0], ['-B', '-m', 'unittest', 'tests/test_calc.py'], { cwd: root, stdio: 'pipe' }); return 'passed' } catch { return 'failed' } })()
    const isolated = (() => { try { execFileSync(...runner.run_command, { cwd: root, stdio: 'pipe' }); return 'passed' } catch { return 'failed' } })()
    expect(stale).toBe('passed') // -B alone reads the old bytecode
    expect(isolated).toBe('failed')
  })

  it.runIf(hasMaven)('junit-maven: pinned and unpinned', async () => {
    const pom = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>calc</artifactId><version>1.0</version>
  <properties><maven.compiler.release>17</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
  <dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.11.3</version><scope>test</scope></dependency></dependencies>
  <build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><version>3.5.2</version></plugin></plugins></build>
</project>
`
    const testClass = (name: string, body: string, head = '') =>
      `${head}package demo;\nimport org.junit.jupiter.api.*;\nimport static org.junit.jupiter.api.Assertions.*;\nclass ${name} {\n${body}\n}\n`
    const root = project('junit-maven', {
      'pom.xml': pom,
      'src/main/java/demo/Calc.java': 'package demo;\npublic class Calc { public static int add(int a, int b) { return a + b; } }\n',
      'src/test/java/demo/PinnedTest.java': testClass('PinnedTest', '  @Test void adds() { assertEquals(5, Calc.add(2, 3)); }'),
      'src/test/java/demo/WeakTest.java': testClass('WeakTest', '  @Test void adds() { assertTrue(Calc.add(1, 1) > 0); }', '// limit 42\n'),
    })
    expect(await probe(root, 'src/test/java/demo/PinnedTest.java')).toEqual({ pinned: true, survivors: [] })
    expect(await probe(root, 'src/test/java/demo/WeakTest.java')).toMatchObject({ pinned: false })
  }, 900000)
})
