import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { surefireReaderSource } from '../verify/maven.js'

/** What the wrapper prints, alone on a line, when the owning module's own report shows an assertion failure. */
export const MAVEN_PROBE_KILL = 'ORCA_MAVEN_PROBE_KILL'
/**
 * The wrapper's exit status when this run's evidence cannot be read: no report although Maven passed, a report the
 * verifier's reader refuses, totals that disagree with the cases, a rerun, a report contradicting Maven's status,
 * or no case of the selected class in a passing run. Seal counts a kill only on exit 1 and a survivor only on
 * exit 0, so such a run is neither. The reason is appended to the file named by `invalidLog`.
 */
export const MAVEN_PROBE_INVALID_STATUS = 3

/**
 * A standalone script that runs Maven once and prints MAVEN_PROBE_KILL only when this run's Surefire report,
 * written by the owning module under a fresh suffix, holds a failed test case of the selected class with a
 * JUnit assertion failure type. The report is read with the verifier's strict reader (surefireReaderSource),
 * never by splitting text, so output a test writes into its report cannot pose as a failure element.
 * Console text, other modules' reports, errors and a missing report never count as a kill.
 * Arguments: <maven> <root> <module> <class> <maven args...>. It exits with Maven's status, or
 * MAVEN_PROBE_INVALID_STATUS when the evidence is invalid.
 */
const SCRIPT = () => `
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
${surefireReaderSource()}
const [maven, root, moduleDir, cls, ...args] = process.argv.slice(2)
const invalidLog = path.join(__dirname, 'invalid.log')
const nonce = 'orcaprobe' + crypto.randomUUID().replace(/-/g, '')
const reports = path.join(root, moduleDir, 'target', 'surefire-reports')
const run = spawnSync(maven, [...args, '-Dsurefire.reportNameSuffix=' + nonce, '-Dsurefire.rerunFailingTestsCount=0'],
  { cwd: root, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: 'true', MAVEN_ARGS: undefined } })
const ASSERTION = /^(?:org\\.opentest4j\\.AssertionFailedError|java\\.lang\\.AssertionError|kotlin\\.AssertionError|org\\.junit\\.ComparisonFailure|junit\\.framework\\.AssertionFailedError|org\\.opentest4j\\.MultipleFailuresError)$/
function ours() {
  try {
    const real = fs.realpathSync(reports)
    const rel = path.relative(fs.realpathSync(path.join(root, moduleDir)), real)
    if (rel.startsWith('..') || path.isAbsolute(rel)) return []
    return fs.readdirSync(real).filter(f => f.startsWith('TEST-') && f.endsWith('-' + nonce + '.xml') && !fs.lstatSync(path.join(real, f)).isSymbolicLink()).map(f => path.join(real, f))
  } catch { return [] }
}
if (process.env.ORCA_PROBE_DEBUG) fs.writeSync(2, String(run.stdout) + String(run.stderr))
const files = ours()
const texts = {}
let invalid = null
try {
  for (const file of files) texts[path.basename(file)] = fs.readFileSync(file, 'utf8')
} catch (error) {
  invalid = 'a Surefire report of this run could not be read: ' + (error && error.code ? error.code : String(error))
}
// Remove only this run's regular report files; anything else with a report's name is left as it is.
for (const file of files) { try { if (fs.lstatSync(file).isFile()) fs.rmSync(file, { force: true }) } catch {} }
let killed = false
if (invalid !== null) {
  // Reported below; nothing from an unreadable report counts.
} else if (files.length === 0) {
  // A failed run with no report (a compile error) is neither a kill nor evidence of a survivor; Seal does not count it.
  if (run.status === 0) invalid = 'no Surefire report was written for this run'
} else {
  const summary = JSON.parse(summarizeSurefire(texts, nonce, moduleDir))
  // The reader folds a nested class (Outer$Inner) into its outer class, so @Nested cases belong to the selected class.
  const mine = summary.cases.filter(c => c.className === cls)
  const failed = summary.cases.filter(c => c.status === 'failed' || c.status === 'error')
  if (summary.error) invalid = 'invalid Surefire report: ' + summary.error
  else if (!totalsAgree(summary.cases, summary.totals)) invalid = 'Surefire report totals do not match its test cases'
  else if (summary.cases.some(c => c.status === 'flaky')) invalid = 'Surefire reran a test; a rerun result is not evidence'
  else if (run.status === 0 && failed.length > 0) invalid = 'Maven passed but its Surefire report holds a failed test'
  else if (run.status === 0 && !mine.some(c => c.status === 'passed')) invalid = 'no test case of ' + cls + ' ran (skipped cases do not count)'
  else if (run.status === 1) {
    killed = mine.some(c => c.status === 'failed' && c.failures.some(f => ASSERTION.test(f.replace(/^[^:]*: /, ''))))
  }
}
if (invalid !== null) {
  fs.appendFileSync(invalidLog, invalid + '\\n')
  process.exit(${MAVEN_PROBE_INVALID_STATUS})
}
if (killed) console.log('${MAVEN_PROBE_KILL}')
process.exit(run.status === null ? 2 : run.status)
`

/**
 * Writes the wrapper to its own temp folder; cleanup removes it. `invalid()` lists the reasons of the runs whose
 * evidence was invalid, one per run, for the caller to report apart from a kill or a survivor.
 */
export function mavenProbeWrapper(): { script: string; cleanup: () => void; invalid: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'orca-maven-probe-'))
  const script = join(dir, 'probe.cjs')
  writeFileSync(script, SCRIPT())
  const log = join(dir, 'invalid.log')
  return {
    script,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    invalid: () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
  }
}
