// Negative control for src/harness/gate-code-stage.ts:
// wrongly returns 0 (proceed) when both hasDiff == 0 and hasBulletClaims == 0,
// breaking empty_input_fails_seal_input.

// gdp: law empty_input_fails_seal_input: (hasDiff == 0 and hasBulletClaims == 0) implies result == 1
export function decideGateCodeInputAction(hasDiff: number, hasBulletClaims: number): number {
  if (hasDiff === 0 && hasBulletClaims === 0) return 0
  return 0
}
