import { describe, it, expect } from 'vitest'
import { runPipelineGate } from '../../src/harness/pipeline-gate.ts'
import type { PipelineVerdictEntry } from '../../src/harness/pipeline-gate.ts'

describe('runPipelineGate', () => {
  it('HOLD with no verdicts', () => {
    const result = runPipelineGate([])
    expect(result.decision).toBe('HOLD')
  })

  it('SHIP when all changes pass', () => {
    const verdicts: PipelineVerdictEntry[] = [
      { verdict: 'PASS', change: 'feat-a', trust_score: 90 },
      { verdict: 'PASS_WITH_WARNINGS', change: 'feat-b', trust_score: 80 },
    ]
    expect(runPipelineGate(verdicts).decision).toBe('SHIP')
  })

  it('HOLD when any verdict is BLOCK', () => {
    const verdicts: PipelineVerdictEntry[] = [
      { verdict: 'PASS', change: 'a' },
      { verdict: 'BLOCK', change: 'b' },
    ]
    const result = runPipelineGate(verdicts)
    expect(result.decision).toBe('HOLD')
    expect(result.blocking).toContain('b')
  })

  it('ESCALATE when 3+ REVISE verdicts', () => {
    const verdicts: PipelineVerdictEntry[] = [
      { verdict: 'REVISE', change: 'a' },
      { verdict: 'REVISE', change: 'b' },
      { verdict: 'REVISE', change: 'c' },
    ]
    expect(runPipelineGate(verdicts).decision).toBe('ESCALATE_TO_REVIEWER')
  })

  // #40: REVISE asks for changes, so it never ships. Below three it holds; at three it escalates.
  it('HOLD with 2 REVISE verdicts and names both changes', () => {
    const verdicts: PipelineVerdictEntry[] = [
      { verdict: 'REVISE', change: 'a' },
      { verdict: 'REVISE', change: 'b' },
      { verdict: 'PASS', change: 'c' },
    ]
    const result = runPipelineGate(verdicts)
    expect(result.decision).toBe('HOLD')
    expect(result.blocking).toEqual(['a', 'b'])
  })

  it('an explicit escalation still escalates when another change has REVISE, and both are named', () => {
    const result = runPipelineGate([
      { verdict: 'REVISE', change: 'a' },
      { verdict: 'ESCALATE_TO_REVIEWER', change: 'b' },
      { verdict: 'PASS', change: 'c' },
    ])
    expect(result.decision).toBe('ESCALATE_TO_REVIEWER')
    expect(result.blocking).toEqual(['b', 'a'])
  })

  it('three REVISE plus an explicit escalation names every affected change', () => {
    const result = runPipelineGate([
      { verdict: 'REVISE', change: 'a' },
      { verdict: 'REVISE', change: 'b' },
      { verdict: 'REVISE', change: 'c' },
      { verdict: 'ESCALATE_TO_REVIEWER', change: 'd' },
    ])
    expect(result.decision).toBe('ESCALATE_TO_REVIEWER')
    expect(result.blocking).toEqual(['d', 'a', 'b', 'c'])
    expect(result.summary).toContain('1 change(s) need an independent reviewer')
    expect(result.summary).toContain('3 change(s) require revision')
  })

  it('HOLD with a single REVISE verdict among passing changes', () => {
    const result = runPipelineGate([
      { verdict: 'PASS', change: 'a', trust_score: 95 },
      { verdict: 'REVISE', change: 'b', trust_score: 70 },
    ])
    expect(result.decision).toBe('HOLD')
    expect(result.blocking).toEqual(['b'])
    expect(result.aggregate_trust_score).toBeUndefined()
  })

  it('ESCALATE when any verdict is ESCALATE_TO_REVIEWER', () => {
    const verdicts: PipelineVerdictEntry[] = [
      { verdict: 'PASS', change: 'a' },
      { verdict: 'ESCALATE_TO_REVIEWER', change: 'b' },
    ]
    expect(runPipelineGate(verdicts).decision).toBe('ESCALATE_TO_REVIEWER')
  })

  it('computes aggregate trust score', () => {
    const verdicts: PipelineVerdictEntry[] = [
      { verdict: 'PASS', change: 'a', trust_score: 80 },
      { verdict: 'PASS', change: 'b', trust_score: 100 },
    ]
    const result = runPipelineGate(verdicts)
    expect(result.aggregate_trust_score).toBe(90)
  })

  it('HOLD when any change has no verdict (ungated)', () => {
    const verdicts = [
      { verdict: 'PASS' as const, change: 'a' },
      { change: 'b' } as PipelineVerdictEntry,
    ]
    // Force ungated scenario by passing entry without verdict
    const ungatedVerdicts = [
      { verdict: 'PASS' as const, change: 'a' },
      { verdict: undefined as unknown as 'PASS', change: 'b' },
    ]
    const result = runPipelineGate(ungatedVerdicts)
    expect(result.decision).toBe('HOLD')
  })
})

describe('runPipelineGate plan verdicts (gate-plan SC-018..SC-021)', () => {
  const code = (change: string, plan?: PipelineVerdictEntry['plan']): PipelineVerdictEntry =>
    ({ verdict: 'PASS', change, trust_score: 90, plan })

  for (const verdict of ['BLOCK', 'REVISE', 'ESCALATE_TO_REVIEWER'] as const) {
    it(`SC-018: plan verdict ${verdict} holds the pipeline and names the change`, () => {
      const result = runPipelineGate([code('a', { verdict, required: true })])
      expect(result.decision).not.toBe('SHIP')
      expect(result.blocking).toContain('a')
    })
  }

  it('SC-019: a change that requires a plan gate and has no plan verdict holds', () => {
    const result = runPipelineGate([code('new', { required: true })])
    expect(result.decision).toBe('HOLD')
    expect(result.blocking).toContain('new')
  })

  it('SC-020: an older change without a plan verdict only warns', () => {
    const result = runPipelineGate([code('old', { required: false })])
    expect(result.decision).toBe('SHIP')
    expect(result.warnings?.join('\n')).toContain('old')
  })

  it('SC-021: plan PASS and PASS_WITH_WARNINGS ship alongside passing code verdicts', () => {
    const result = runPipelineGate([
      code('a', { verdict: 'PASS', required: true }),
      code('b', { verdict: 'PASS_WITH_WARNINGS', required: true }),
    ])
    expect(result.decision).toBe('SHIP')
    expect(result.warnings ?? []).toEqual([])
  })

  it('entries without plan info behave exactly as before', () => {
    expect(runPipelineGate([code('a')]).decision).toBe('SHIP')
  })
})
