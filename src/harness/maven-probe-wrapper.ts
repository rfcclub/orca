import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** What the wrapper prints, alone on a line, when the owning module's own report shows an assertion failure. */
export const MAVEN_PROBE_KILL = 'ORCA_MAVEN_PROBE_KILL'

/**
 * A standalone script that runs Maven once and prints MAVEN_PROBE_KILL only when this run's Surefire report,
 * written by the owning module under a fresh suffix, holds a failed test case of the selected class with a
 * JUnit assertion failure type. Console text, other modules' reports, errors and a missing report never count.
 * Arguments: <maven> <root> <module> <class> <maven args...>. It exits with Maven's status.
 */
const SCRIPT = `
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const [maven, root, moduleDir, cls, ...args] = process.argv.slice(2)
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
let killed = false
const files = ours()
if (run.status === 1 && files.length > 0) {
  for (const file of files) {
    const xml = fs.readFileSync(file, 'utf8')
    for (const chunk of xml.split('<testcase').slice(1)) {
      const body = chunk.split('</testcase>')[0]
      const name = /classname="([^"]*)"/.exec(body)
      if (!name) continue
      const owner = name[1].replace(/\\(.*\\)$/, '')
      if (owner !== cls && !owner.startsWith(cls + '$')) continue
      for (const failure of body.matchAll(/<failure\\b[^>]*?\\btype="([^"]*)"/g)) if (ASSERTION.test(failure[1])) killed = true
    }
  }
}
for (const file of files) fs.rmSync(file, { force: true })
if (killed) console.log('${MAVEN_PROBE_KILL}')
process.exit(run.status === null ? 2 : run.status)
`

/** Writes the wrapper to its own temp folder; cleanup removes it. */
export function mavenProbeWrapper(): { script: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'orca-maven-probe-'))
  const script = join(dir, 'probe.cjs')
  writeFileSync(script, SCRIPT)
  return { script, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
