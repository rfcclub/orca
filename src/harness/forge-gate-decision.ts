// Pure integer decision table for Forge gate verdict and exit-code transitions.
// Codes match GateVerdict severity order:
//   0 = PASS, 1 = PASS_WITH_WARNINGS, 2 = REVISE, 3 = REQUEST_REVIEWERS, 4 = BLOCK.
// Any code outside 0..4 represents an unknown verdict and fails closed to BLOCK (4).

// gdp: law unknown_blocks: (sealVerdictCode < 0 or sealVerdictCode > 4) implies result == 4
// gdp: law missing_v1_never_passes: hasV1 == 0 implies result >= 2
// gdp: law missing_v1_escalates_pass: (hasV1 == 0 and (sealVerdictCode == 0 or sealVerdictCode == 1)) implies result == 3
// gdp: law preserves_failing_without_v1: (hasV1 == 0 and sealVerdictCode >= 2 and sealVerdictCode <= 4) implies result == sealVerdictCode
// gdp: law preserves_valid_verdict: (hasV1 != 0 and sealVerdictCode >= 0 and sealVerdictCode <= 4) implies result == sealVerdictCode
export function decideForgeGateVerdict(sealVerdictCode: number, hasV1: number): number {
  if (sealVerdictCode < 0 || sealVerdictCode > 4) return 4
  if (hasV1 === 0 && (sealVerdictCode === 0 || sealVerdictCode === 1)) return 3
  return sealVerdictCode
}

// gdp: law exit_zero_on_pass: (verdictCode == 0 or verdictCode == 1) implies result == 0
// gdp: law exit_nonzero_otherwise: (verdictCode != 0 and verdictCode != 1) implies result == 1
export function forgeGateExitCode(verdictCode: number): number {
  if (verdictCode === 0 || verdictCode === 1) return 0
  return 1
}
