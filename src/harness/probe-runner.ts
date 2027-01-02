import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { frameworkOf } from '../verify/execution.js'
import { bunBinary } from '../verify/bun.js'
import { pythonBinary } from '../verify/python.js'
import { checkLinesByTest, GO_FRAMEWORK, goBinary } from '../verify/golang.js'
import { MAVEN_FRAMEWORK, mavenBinary, testClassOf } from '../verify/maven.js'
import { MAVEN_PROBE_KILL, mavenProbeWrapper } from './maven-probe-wrapper.js'
import { resolveMavenModule } from '../verify/maven-reactor.js'
import { declaredClasses, declaresPartialType, DOTNET_FRAMEWORK, dotnetFilter, dotnetRunnerIdentity, evaluatedFrameworks,
  testProjectOf } from '../verify/dotnet.js'

/** Surefire prints the assertion's exception class at the start of the failure's stack (standalone Maven projects). */
const JUNIT_ASSERTION = /^\s*(?:\[ERROR\]\s+)?(?:org\.opentest4j\.AssertionFailedError|java\.lang\.AssertionError|org\.junit\.ComparisonFailure|junit\.framework\.(?:AssertionFailedError|ComparisonFailure))\b/m

/**
 * How Seal's mutation probe runs one task's test for this project's tdd.framework.
 *
 * The probe swaps each mutation into the test file, runs `run_command` and counts a run as a kill
 * only when it exits 1 and its output proves an assertion failed (Bun: a marked failed expect;
 * otherwise `failure_pattern`). A compile error, a crash or a missing tool is never a kill, so a
 * pattern must match only the runner's own assertion-failure text.
 */
export type ProbeRunner =
  | {
      run_command: [string, string[]]
      assertion_evidence?: 'bun' | 'output-text'
      failure_pattern?: RegExp
      timeout_ms?: number
      /** Removes what this probe made outside the project; the caller runs it once every mutation has run. */
      cleanup?: () => void
      /**
       * Reasons of the runs whose evidence could not be read (Maven module tests: see maven-probe-wrapper). Such a
       * run is neither a kill nor a survivor; the caller reads this before cleanup and reports it on its own.
       */
      invalid?: () => string[]
    }
  | { skip: string }

/** vitest and python-unittest print `AssertionError: …` at the start of a line (Seal's default pattern). */
const ASSERTION_ERROR_LINE = /^\s*(?:error: )?AssertionError\b/m
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The Go probe runs only the test functions this file declares, and counts a kill only on a failure line
 * at one of their check calls: t.Errorf / t.Fatalf print `    file_test.go:12: message`, but so does t.Log,
 * so the line number must be a line a check call spans. Build errors have a column and no indent. Seal's
 * mutations rewrite text within a line, never add or remove lines, so the original file's lines hold.
 */
export function goProbe(source: string, file: string): { run: string; failure_pattern: RegExp } | { skip: string } {
  const tests = [...checkLinesByTest(source)].filter(([, lines]) => lines.size > 0)
  const lines = [...new Set(tests.flatMap(([, l]) => [...l]))].sort((a, b) => a - b)
  if (tests.length === 0) return { skip: `${file} declares no test function with a check call Orca can see` }
  return {
    run: `^(?:${tests.map(([name]) => escape(name)).join('|')})$`,
    failure_pattern: new RegExp(`^\\s+${escape(file)}:(?:${lines.join('|')}): `, 'm'),
  }
}

/**
 * Python reads a cached .pyc when its recorded size and mtime match the source, and a mutation often keeps
 * both. -B only stops writes, so the run also gets an empty pycache_prefix that nothing ever writes to
 * (Python 3.8+, checked here, because an older interpreter ignores the option and would read the cache).
 */
function pythonProbeArgs(python: string): { args: string[]; cleanup: () => void } {
  const version = execFileSync(python, ['-I', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8' }).trim()
  const [major, minor] = version.split('.').map(Number)
  if (major < 3 || (major === 3 && minor < 8)) throw new Error(`Python ${version} has no pycache_prefix (3.8+ is required)`)
  const own = mkdtempSync(join(tmpdir(), 'orca-probe-pyc-'))
  return { args: ['-B', '-X', `pycache_prefix=${join(own, 'empty')}`], cleanup: () => rmSync(own, { recursive: true, force: true }) }
}

/**
 * `dotnet test` prints each failed test's message under `Error Message:`. The adapters' own assertion failures
 * start `Assert.Equal() Failure` (xUnit), `Expected: …` (NUnit) or `Assert.AreEqual failed.` (MSTest); an
 * exception starts with its type (`System.InvalidOperationException : …`, or MSTest's `Test method … threw
 * exception:`), and a compile error prints no `Error Message:` at all.
 */
export const DOTNET_ASSERTION = /^\s+Error Message:\r?\n\s+(?:Assert\.\w+\(\) Failure\b|(?:Assert|CollectionAssert|StringAssert)\.\w+ failed\.|Expected: )/m

/**
 * The .NET probe runs the classes the test file declares, in its test project, pinned to the one target framework
 * MSBuild evaluates (a second framework's run could kill a mutation the first one missed). Build output goes to a
 * private temporary folder that belongs to this probe alone: its mutations rebuild there incrementally (each one
 * rewrites the test file, so MSBuild sees it newer than the last build), no other probe shares it, and `cleanup`
 * removes it. A skip or an error removes it at once.
 */
function dotnetProbe(root: string, rel: string): ProbeRunner {
  const source = readFileSync(join(root, rel), 'utf8')
  if (declaresPartialType(source)) return { skip: `${basename(rel)} declares a partial type, so its tests could be another file's` }
  const classes = declaredClasses(source).filter(c => !c.includes('+'))
  if (classes.length === 0) return { skip: `${basename(rel)} declares no class` }
  const project = testProjectOf(root, rel)
  const { entry } = dotnetRunnerIdentity(root)
  const env = { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', MSBUILDDISABLENODEREUSE: '1' }
  const own = mkdtempSync(join(tmpdir(), 'orca-probe-dotnet-'))
  const cleanup = () => rmSync(own, { recursive: true, force: true })
  const artifacts = join(own, 'artifacts')
  try {
    const frameworks = evaluatedFrameworks(execFileSync(entry, ['msbuild', project, '-nologo', `-property:ArtifactsPath=${artifacts}`,
      '-getProperty:TargetFramework', '-getProperty:TargetFrameworks'], { cwd: root, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000 }))
    if (frameworks.length !== 1) {
      cleanup()
      return { skip: `${project} evaluates to ${frameworks.length ? frameworks.join(', ') : 'no'} target frameworks, not one` }
    }
    return {
      run_command: [entry, ['test', project, '--nologo', '--framework', frameworks[0], '--artifacts-path', artifacts, '--filter', dotnetFilter(classes)]],
      assertion_evidence: 'output-text',
      failure_pattern: DOTNET_ASSERTION,
      timeout_ms: 600_000,
      cleanup,
    }
  } catch (error) {
    cleanup()
    throw error
  }
}

/** Another Maven test file in the repository that declares the same class, whose failure would be misread as this file's kill. */
function otherMavenTestWithClass(root: string, rel: string, cls: string): string | undefined {
  const walk = (dir: string): string | undefined => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || ['.git', 'node_modules', 'target'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { const hit = walk(path); if (hit) return hit; continue }
      const other = relative(root, path).split(sep).join('/')
      if (other === rel.split(sep).join('/') || !/\/src\/test\/(?:java|kotlin)\/.+\.(?:java|kt)$|^src\/test\/(?:java|kotlin)\/.+\.(?:java|kt)$/.test(other)) continue
      try { if (testClassOf(root, other) === cls) return other } catch { /* not a test the verifier can select */ }
    }
    return undefined
  }
  return walk(root)
}

export function probeRunner(root: string, testFile: string): ProbeRunner {
  const framework = frameworkOf(root)
  const rel = relative(realpathSync(root), realpathSync(testFile))
  try {
    switch (framework) {
      case 'vitest': {
        const packagePath = createRequire(join(resolve(root), 'package.json')).resolve('vitest/package.json')
        const entry = realpathSync(join(dirname(packagePath), 'vitest.mjs'))
        return {
          run_command: [process.execPath, [entry, 'run', rel, '--root', resolve(root)]],
          assertion_evidence: 'output-text',
          failure_pattern: ASSERTION_ERROR_LINE,
          timeout_ms: 120_000,
        }
      }
      case 'bun':
        return { run_command: [bunBinary(), ['test', rel]], assertion_evidence: 'bun' }
      case 'python-unittest': {
        const python = pythonBinary()
        const { args, cleanup } = pythonProbeArgs(python)
        return {
          run_command: [python, [...args, '-m', 'unittest', rel]],
          assertion_evidence: 'output-text',
          failure_pattern: ASSERTION_ERROR_LINE,
          timeout_ms: 120_000,
          cleanup,
        }
      }
      case GO_FRAMEWORK: {
        const pkg = dirname(rel)
        const probe = goProbe(readFileSync(join(root, rel), 'utf8'), basename(rel))
        if ('skip' in probe) return probe
        return {
          run_command: [goBinary(), ['test', '-count=1', '-run', probe.run, pkg === '.' ? '.' : `./${pkg.split(sep).join('/')}`]],
          assertion_evidence: 'output-text',
          failure_pattern: probe.failure_pattern,
          timeout_ms: 300_000,
        }
      }
      case MAVEN_FRAMEWORK: {
        // Same module selection as verification: -pl <module> -am for a module test, the plain run for a root test.
        const module = resolveMavenModule(root, rel)
        const cls = testClassOf(root, rel)
        const twin = otherMavenTestWithClass(root, rel, cls)
        if (twin) return { skip: `Maven reactor mutation probe cannot attribute a failure to ${rel}: ${twin} declares the same test class ${cls}` }
        if (module === '.') {
          // A standalone project has one module, so Maven's own failure text attributes the kill.
          return {
            run_command: [mavenBinary(), ['--batch-mode', '--no-transfer-progress', 'test', `-Dtest=${cls}`, '-Dsurefire.failIfNoSpecifiedTests=true']],
            assertion_evidence: 'output-text',
            failure_pattern: JUNIT_ASSERTION,
            timeout_ms: 600_000,
          }
        }
        // A kill needs this run's own report from the owning module (see maven-probe-wrapper); console text never counts.
        const wrapper = mavenProbeWrapper()
        // Nested classes run with their outer class only when named, as in verification.
        const args = ['--batch-mode', '--no-transfer-progress', '-pl', module, '-am', 'test', `-Dtest=${cls},${cls}$*`, '-Dsurefire.failIfNoSpecifiedTests=false']
        return {
          run_command: [process.execPath, [wrapper.script, mavenBinary(), resolve(root), module, cls, ...args]],
          assertion_evidence: 'output-text',
          failure_pattern: new RegExp(`^${MAVEN_PROBE_KILL}$`, 'm'),
          timeout_ms: 600_000,
          cleanup: wrapper.cleanup,
          invalid: wrapper.invalid,
        }
      }
      case DOTNET_FRAMEWORK:
        return dotnetProbe(root, rel)
      default:
        return { skip: `tdd.framework ${framework} has no mutation-probe runner yet` }
    }
  } catch (error) {
    return { skip: `the ${framework} runner is unavailable: ${(error as Error).message}` }
  }
}
