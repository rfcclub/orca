// Pure integer decision table for gate-code empty-input and empty/invalid-response routing.
// Codes:
//   0 = proceed
//   1 = block_seal_input
//   2 = block_seal_review

// gdp: law empty_input_fails_seal_input: (hasDiff == 0 and hasBulletClaims == 0) implies result == 1
// gdp: law non_empty_diff_proceeds: hasDiff != 0 implies result == 0
// gdp: law bullet_claims_proceed: hasBulletClaims != 0 implies result == 0
// gdp: law input_action_bounded: result == 0 or result == 1
export function decideGateCodeInputAction(hasDiff: number, hasBulletClaims: number): number {
  if (hasDiff === 0 && hasBulletClaims === 0) return 1
  return 0
}

// gdp: law empty_response_blocks: isEmptyResponse != 0 implies result == 2
// gdp: law invalid_payload_blocks: isValidPayload == 0 implies result == 2
// gdp: law valid_non_empty_proceeds: (isEmptyResponse == 0 and isValidPayload != 0) implies result == 0
// gdp: law response_action_bounded: result == 0 or result == 2
export function decideGateCodeResponseAction(isEmptyResponse: number, isValidPayload: number): number {
  if (isEmptyResponse !== 0 || isValidPayload === 0) return 2
  return 0
}
