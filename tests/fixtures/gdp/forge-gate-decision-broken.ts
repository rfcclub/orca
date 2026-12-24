// Negative control: fails to escalate PASS/PASS_WITH_WARNINGS when sealPlanVersion: 1 is absent.
// gdp: law missing_v1_never_passes: hasV1 == 0 implies result >= 2
export function decideForgeGateVerdict(sealVerdictCode: number, hasV1: number): number {
  if (sealVerdictCode < 0 || sealVerdictCode > 4) return 4
  if (hasV1 === 0 && sealVerdictCode === 0) return 0
  return sealVerdictCode
}
