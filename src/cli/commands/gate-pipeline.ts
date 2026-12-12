import { join } from 'path'
import { existsSync, readFileSync } from 'fs'
import { listChanges, getChangeDir, getProjectRoot } from '../utils.js'
import { hasSpecSource, readApprovedSpecSource } from '../../verify/spec-source.js'
import { checkChangeEvidence } from '../../verify/change.js'
import { reviewedCodeDiff, reviewedCodeHead } from '../../harness/code-diff.js'
import { sha256String } from '../../harness/phase-json.js'
import { hasApprovalRecord, readLatestVerdicts } from '../../harness/gate-plan.js'
import { runPipelineGate } from '../../harness/pipeline-gate.js'
import type { PipelineVerdictEntry } from '../../harness/pipeline-gate.js'

export function cmdGatePipeline(): void {
  const changes = listChanges()

  if (changes.length === 0) {
    console.log('No changes found. Nothing to gate.')
    return
  }

  const verdicts: PipelineVerdictEntry[] = []

  for (const change of changes) {
    const changeDir = getChangeDir(change)
    const latest = readLatestVerdicts(changeDir)
    const intentPath = join(changeDir, 'intent.md')
    const intent = existsSync(intentPath) ? readFileSync(intentPath, 'utf-8') : ''
    if (hasSpecSource(intent)) {
      try {
        const approved = readApprovedSpecSource(changeDir, intent)!
        const code = latest.code
        if (!code || code.spec_source?.source !== approved.source || code.spec_source.sha256 !== approved.sha256) {
          throw new Error('No code verdict bound to the approved Lightweight spec; rerun gate-code')
        }
        // A review request keeps its verdict once every freshness check below holds; it never ships.
        if (code.verdict !== 'PASS' && code.verdict !== 'PASS_WITH_WARNINGS' && code.verdict !== 'REQUEST_REVIEWERS') {
          throw new Error(`Lightweight code gate returned ${code.verdict}, not a passing verdict`)
        }
        const headMatches = () => code.bound_head_sha === reviewedCodeHead(changeDir)
        if (!headMatches()) throw new Error('Lightweight code verdict no longer matches the current Git revision; rerun gate-code')
        const assertMatchingDiff = () => {
          const diff = reviewedCodeDiff(changeDir, { lightweight: true })
          if (!diff || code.bound_diff_sha256 !== sha256String(diff)) {
            throw new Error('Lightweight code verdict no longer matches the current diff; rerun gate-code')
          }
        }
        assertMatchingDiff()
        const evidence = checkChangeEvidence(getProjectRoot(), changeDir, change, { specSource: approved })
        if (!evidence.valid) throw new Error(evidence.reasons.join('; '))
        assertMatchingDiff()
        if (!headMatches()) throw new Error('Git revision changed during Lightweight pipeline verification; rerun gate-code')
        verdicts.push({ change, verdict: code.verdict, trust_score: code.trust_score })
      } catch (error) {
        console.log(`  ${change}: ${(error as Error).message}`)
        verdicts.push({ change, verdict: 'BLOCK' })
      }
      continue
    }
    const required = hasApprovalRecord(intent)
    verdicts.push({
      verdict: (latest.code?.verdict ?? undefined) as unknown as 'PASS',
      change,
      trust_score: latest.code?.trust_score,
      plan: { verdict: latest.plan?.verdict, required },
    })
  }

  const result = runPipelineGate(verdicts)
  const icon = result.decision === 'SHIP' ? '✓' : '✗'

  console.log(`\n${icon}  Pipeline decision: ${result.decision}`)
  console.log(`  ${result.summary}`)

  if (result.aggregate_trust_score !== undefined) {
    console.log(`  Aggregate trust score: ${result.aggregate_trust_score}`)
  }

  if (result.blocking && result.blocking.length > 0) {
    console.log('  Blocking changes:')
    for (const b of result.blocking) console.log(`    - ${b}`)
  }

  for (const w of result.warnings ?? []) console.log(`  ⚠ ${w}`)

  if (result.decision !== 'SHIP') process.exit(1)
}
