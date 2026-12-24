import { getChangeDir, changeExists } from '../utils.js'
import { runGatePlan, runForgeGatePlan, forgeVerdictToCode, GatePlanError, GatePlanInputError } from '../../harness/gate-plan.js'
import { forgeGateExitCode } from '../../harness/forge-gate-decision.js'

export interface GatePlanCommandOptions {
  llm?: string
  planFormat?: string
  parentPlan?: string
  json?: boolean
}

export async function cmdGatePlan(name: string, opts: GatePlanCommandOptions = {}): Promise<void> {
  if (opts.planFormat !== undefined && opts.planFormat !== 'forge') {
    console.error(`✗  Invalid --plan-format "${opts.planFormat}" (expected "forge").`)
    process.exit(2)
  }
  if (opts.parentPlan !== undefined && opts.planFormat !== 'forge') {
    console.error('✗  --parent-plan requires --plan-format forge.')
    process.exit(2)
  }

  if (opts.planFormat === 'forge') {
    if (opts.llm !== undefined) {
      console.error('✗  --llm is not supported with --plan-format forge.')
      process.exit(2)
    }
    try {
      const result = await runForgeGatePlan({ planPath: name, parentPlanPath: opts.parentPlan })
      const exitCode = forgeGateExitCode(forgeVerdictToCode(result.verdict))
      const ok = exitCode === 0
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2))
      } else {
        console.log(`\n${ok ? '✓' : '✗'}  Forge plan verdict: ${result.verdict}`)
        console.log(`  Reviewed: ${name} (SHA256: ${result.bound_artifact_sha256.slice(0, 16)}...)`)
        if (result.missing_fields.length > 0) {
          console.log(`  Missing v1 adapter fields: ${result.missing_fields.join(', ')}`)
        }
        for (const issue of result.blocking_issues) {
          console.log(`  [${issue.severity}] ${issue.rule_id ? `${issue.rule_id} ` : ''}${issue.type}: ${issue.evidence}`)
        }
        for (const issue of result.non_blocking_issues) {
          console.log(`  [warning/${issue.severity}] ${issue.rule_id ? `${issue.rule_id} ` : ''}${issue.type}: ${issue.evidence}`)
        }
        for (const note of result.advisory_notes) {
          console.log(`  Note: ${note}`)
        }
      }
      if (exitCode !== 0) process.exit(exitCode)
      return
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof GatePlanInputError) {
        console.error(`✗  Invalid Forge plan input: ${msg}`)
        process.exit(2)
      }
      console.error(`✗  Gate failed: ${msg}`)
      process.exit(1)
    }
  }

  if (!changeExists(name)) {
    console.error(`✗  Change "${name}" not found.`)
    process.exit(1)
  }

  try {
    const result = await runGatePlan({ changeDir: getChangeDir(name), llmProvider: opts.llm })
    if (result.verdict === 'NOT_APPLICABLE') {
      console.log(`Plan review not applicable: approved Lightweight spec (${result.criteria_count} criteria).`)
      console.log(`  Next: orca record-red ${name}; then implement, gate-code and verify --base.`)
      return
    }
    const ok = result.verdict === 'PASS' || result.verdict === 'PASS_WITH_WARNINGS'
    console.log(`\n${ok ? '✓' : '✗'}  Plan verdict: ${result.verdict}`)
    console.log(`  Trust score: ${result.trust_score}`)
    console.log(`  Reviewed: ${result.artifact} (${result.criteria_count} locked criteria)`)
    console.log(`  Artifact SHA256: ${result.bound_artifact_sha256.slice(0, 16)}...`)

    for (const note of result.advisory_notes ?? []) console.log(`  Advisory: ${note}`)
    for (const issue of result.blocking_issues) {
      console.log(`  [${issue.severity}] ${issue.type}: ${issue.evidence}`)
    }
    console.log(`\n  Next: ${result.next_action}`)
    if (!ok) process.exit(1)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`✗  ${err instanceof GatePlanError ? 'Cannot gate plan' : 'Gate failed'}: ${msg}`)
    process.exit(1)
  }
}
