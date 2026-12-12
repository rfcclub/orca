import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { realpathSync } from 'node:fs'
import { frameworkOf } from '../verify/execution.js'
import { bunBinary } from '../verify/bun.js'
import { pythonBinary } from '../verify/python.js'
import { GO_FRAMEWORK, goBinary } from '../verify/golang.js'
import { MAVEN_FRAMEWORK, mavenBinary, testClassOf } from '../verify/maven.js'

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
    }
  | { skip: string }

/** vitest and python-unittest print `AssertionError: …` at the start of a line (Seal's default pattern). */
const ASSERTION_ERROR_LINE = /^\s*(?:error: )?AssertionError\b/m
/** t.Errorf / t.Fatalf print `    file_test.go:12: message`; build errors have a column and no indent, panics a hex offset. */
const GO_TEST_FAILURE = /^\s+[\w.-]+_test\.go:\d+: /m
/** Surefire prints the assertion's exception class at the start of the failure's stack. */
const JUNIT_ASSERTION = /^\s*(?:\[ERROR\]\s+)?(?:org\.opentest4j\.AssertionFailedError|java\.lang\.AssertionError|org\.junit\.ComparisonFailure|junit\.framework\.(?:AssertionFailedError|ComparisonFailure))\b/m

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
      case 'python-unittest':
        return {
          // -B: a mutation keeps the file's size and often its mtime second, so a .pyc written by an
          // earlier run would be taken as current and the mutation would never run.
          run_command: [pythonBinary(), ['-B', '-m', 'unittest', rel]],
          assertion_evidence: 'output-text',
          failure_pattern: ASSERTION_ERROR_LINE,
          timeout_ms: 120_000,
        }
      case GO_FRAMEWORK: {
        const pkg = dirname(rel)
        return {
          run_command: [goBinary(), ['test', '-count=1', pkg === '.' ? '.' : `./${pkg.split(sep).join('/')}`]],
          assertion_evidence: 'output-text',
          failure_pattern: GO_TEST_FAILURE,
          timeout_ms: 300_000,
        }
      }
      case MAVEN_FRAMEWORK:
        return {
          run_command: [mavenBinary(), ['--batch-mode', '--no-transfer-progress', 'test', `-Dtest=${testClassOf(root, rel)}`]],
          assertion_evidence: 'output-text',
          failure_pattern: JUNIT_ASSERTION,
          timeout_ms: 600_000,
        }
      default:
        return { skip: `tdd.framework ${framework} has no mutation-probe runner yet` }
    }
  } catch (error) {
    return { skip: `the ${framework} runner is unavailable: ${(error as Error).message}` }
  }
}
