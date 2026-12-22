import { runIssueCheck, type IssueCheckOptions } from '../../harness/issue-check.js'
import type { OrcaProfileMode } from '../../harness/colony-workflow.js'
import type { FormalGateMode } from '../../harness/formal-gate.js'

function argValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  if (i < 0) return undefined
  const v = args[i + 1]
  if (!v || v.startsWith('--')) throw new Error(`${flag} requires a value`)
  return v
}

export async function cmdCheck(args: string[], deps: { root?: string } = {}): Promise<number> {
  const formalRaw = argValue(args, '--formal')
  if (formalRaw !== undefined && formalRaw !== 'off' && formalRaw !== 'auto' && formalRaw !== 'required') {
    throw new Error('--formal must be one of: off, auto, required')
  }

  const profileRaw = argValue(args, '--profile')
  if (profileRaw !== undefined && !['auto', 'helium', 'neon', 'carbon'].includes(profileRaw)) {
    throw new Error('--profile must be one of: auto, helium, neon, carbon')
  }

  const formalBin = argValue(args, '--formal-bin')
  const formalCheckBin = argValue(args, '--formal-check-bin')
  const formalVersion = argValue(args, '--formal-version')

  const opts: IssueCheckOptions = {
    projectRoot: deps.root ?? process.cwd(),
    base: argValue(args, '--base'),
    issue: argValue(args, '--issue'),
    specFile: argValue(args, '--spec'),
    testCmd: argValue(args, '--test-cmd'),
    testLogPath: argValue(args, '--test-log'),
    buildCmd: argValue(args, '--build-cmd'),
    ...(formalRaw ? { formal: formalRaw as FormalGateMode } : {}),
    profile: (profileRaw as OrcaProfileMode | undefined) ?? 'auto',
    sistersOnly: args.includes('--sisters-only'),
    actor: argValue(args, '--actor'),
    requireIsolation: args.includes('--require-isolation'),
    ...(formalBin || formalCheckBin || formalVersion
      ? {
          gdpWired: {
            ...(formalBin ? { bin: formalBin } : {}),
            ...(formalCheckBin ? { checkBin: formalCheckBin } : {}),
            ...(formalVersion ? { version: formalVersion } : {}),
          },
        }
      : {}),
    allowEmptyDiff: args.includes('--allow-empty'),
    receiptPath: argValue(args, '--receipt'),
  }

  const receipt = await runIssueCheck(opts)
  if (args.includes('--json')) {
    console.log(JSON.stringify(receipt, null, 2))
  } else {
    const icon = receipt.decision === 'SHIP' ? '✓' : '✗'
    console.log(`\n${icon}  Orca issue-pr check: ${receipt.decision}`)
    console.log(`  HEAD: ${receipt.head_sha.slice(0, 12)} (base ${receipt.base_ref})`)
    console.log(`  Diff SHA256: ${receipt.diff_sha256.slice(0, 16)}... (${receipt.reviewed_files.length} files)`)
    if (receipt.spec_source) {
      console.log(`  Spec: ${receipt.spec_source.source} (${receipt.spec_source.criteria_ids.join(', ')})`)
    }
    console.log(`  Profile: ${receipt.profile_resolved.resolved} (requested ${receipt.profile_resolved.requested}, workspace ${receipt.workspace_isolation.kind})`)
    if (receipt.colony_actor.sisters_only) {
      console.log(`  Colony actor: ${receipt.colony_actor.actor || '(none)'} (${receipt.colony_actor.allowed ? 'sisters-verified' : 'REJECTED'})`)
    }
    console.log(`  Formal (gdp-wired): ${receipt.formal_gate.status} (${receipt.formal_gate.proven} proven, ${receipt.formal_gate.refuted} refuted)`)
    console.log(`  Seal verdict: ${receipt.seal_verdict} (trust: ${receipt.trust_score})`)
    if (receipt.blocking_issues.length > 0) {
      console.log('  Blocking issues:')
      for (const issue of receipt.blocking_issues) {
        console.log(`    [${issue.severity}] ${issue.rule_id ?? issue.type}: ${issue.evidence}`)
      }
    }
    if (receipt.advisory_notes.length > 0) {
      console.log('  Advisory notes:')
      for (const n of receipt.advisory_notes) console.log(`    - ${n}`)
    }
  }

  return receipt.decision === 'SHIP' ? 0 : 1
}
