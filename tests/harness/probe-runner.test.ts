import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkTestPinsBehavior } from 'seal-gate'
import { probeRunner } from '../../src/harness/probe-runner.ts'

const modules = fileURLToPath(new URL('../../node_modules', import.meta.url))
const roots: string[] = []
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }) })

const has = (cmd: string, args: string[]) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); return true } catch { return false } }
const hasGo = has('go', ['version'])
const hasPython = has('python3', ['--version'])
const hasMaven = has('mvn', ['--version']) && has('javac', ['-version'])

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
  return checkTestPinsBehavior({ test_file: join(root, test), workdir: root, ...runner } as never)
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

  it.runIf(hasGo)('runs go test on the test file\'s package', () => {
    const root = project('go-test', { 'calc/calc_test.go': '' })
    const runner = probeRunner(root, join(root, 'calc/calc_test.go'))
    if ('skip' in runner) throw new Error(runner.skip)
    expect(runner.run_command[1]).toEqual(['test', '-count=1', './calc'])
  })

  it.runIf(hasMaven)('runs mvn test on the test class', () => {
    const root = project('junit-maven', { 'src/test/java/demo/CalcTest.java': '' })
    const runner = probeRunner(root, join(root, 'src/test/java/demo/CalcTest.java'))
    if ('skip' in runner) throw new Error(runner.skip)
    expect(runner.run_command[1]).toContain('-Dtest=demo.CalcTest')
  })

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
    const go = pattern('go-test', 'calc/calc_test.go')
    if (go) {
      expect(go.test('--- FAIL: TestAdd (0.00s)\n    calc_test.go:7: got 6, want 5\nFAIL\n')).toBe(true)
      expect(go.test('# ex/calc [ex/calc.test]\ncalc/calc_test.go:7:3: undefined: ad\nFAIL\tex/calc [build failed]\n')).toBe(false)
      expect(go.test('--- FAIL: TestAdd (0.00s)\npanic: runtime error [recovered]\n\t/tmp/x/calc/calc_test.go:6 +0x18\n')).toBe(false)
    }
    const java = pattern('junit-maven', 'src/test/java/demo/CalcTest.java')
    if (java) {
      expect(java.test('org.opentest4j.AssertionFailedError: expected: <6> but was: <5>\n')).toBe(true)
      expect(java.test('[ERROR] COMPILATION ERROR :\n[ERROR] CalcTest.java:[5,3] cannot find symbol\n')).toBe(false)
    }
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
