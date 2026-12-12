import { readFileSync } from 'node:fs';
import { readExpectation, verifySealReceipt, type ReceiptVerification } from '../../verify/seal-receipt.js';
import { replaySealReceipt, type ReplayResult } from '../../verify/seal-replay.js';

export interface VerifyReceiptOptions {
  json?: boolean;
  /** A policy file to re-judge the recorded actions against (audit replay). Never changes the exit code. */
  replayPolicy?: string;
  log?: (s: string) => void;
}

/**
 * Read-only: checks a Seal agent-execution receipt against a trusted expectation file and prints
 * the result. Writes nothing and authorizes nothing. Returns 0 only for VERIFIED.
 */
export async function cmdVerifyReceipt(receiptPath: string, expectationPath: string, opts: VerifyReceiptOptions = {}): Promise<number> {
  const log = opts.log ?? console.log;
  let expectation;
  try {
    expectation = readExpectation(JSON.parse(readFileSync(expectationPath, 'utf8')));
  } catch (error) {
    log(`✗  expectation ${expectationPath}: ${(error as Error).message}`);
    return 1;
  }
  let receipt: unknown;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  } catch (error) {
    log(`✗  receipt ${receiptPath}: ${(error as Error).message}`);
    return 1;
  }
  const result = await verifySealReceipt(receipt, expectation);
  let replay: ReplayResult | { skipped: string } | undefined;
  if (opts.replayPolicy) {
    if (result.verdict === 'FAILED') replay = { skipped: 'the receipt failed verification, so replaying it would judge forged or broken evidence' };
    else {
      try {
        // Historical only when the anchor matched; otherwise the replay labels itself a simulation.
        const anchored = result.findings.some(f => f.check === 'anchor' && f.status === 'pass');
        replay = await replaySealReceipt(receipt, JSON.parse(readFileSync(opts.replayPolicy, 'utf8')),
          anchored && expectation.head_hash ? { head_hash: expectation.head_hash } : {});
      } catch (error) {
        replay = { skipped: `replay policy ${opts.replayPolicy}: ${(error as Error).message}` };
      }
    }
  }
  if (opts.json) log(JSON.stringify(replay ? { ...result, replay } : result, null, 2));
  else {
    log(render(result));
    if (replay) log(renderReplay(replay));
  }
  // Replay is evidence about the past. It never turns a result into VERIFIED.
  return result.verdict === 'VERIFIED' ? 0 : 1;
}

const MARK = { pass: '✓', fail: '✗', unknown: '?', blocked: '■' } as const;

function render(r: ReceiptVerification): string {
  const s = r.summary;
  const lines = [
    `${r.verdict === 'VERIFIED' ? '✓' : '✗'} ${r.verdict}: run ${s.run_id ?? '(unknown)'} ended ${s.final_state ?? '(unknown)'}`,
    `  decisions: ${s.decisions} (${s.allowed} allowed, ${s.denied} denied); outcomes: ${Object.entries(s.outcomes).map(([k, v]) => `${k} ${v}`).join(', ')}`,
  ];
  for (const d of s.denied_actions) lines.push(`  denied ${d.action_id}: ${d.codes.join(', ') || '(no reason code)'}`);
  for (const f of r.findings) lines.push(`  ${MARK[f.status]} ${f.check}: ${f.detail}`);
  for (const n of r.not_covered) lines.push(`  not covered: ${n}`);
  lines.push('  This result is evidence about the receipt. It authorizes nothing.');
  return lines.join('\n');
}

function renderReplay(r: ReplayResult | { skipped: string }): string {
  if ('skipped' in r) return `  replay skipped: ${r.skipped}`;
  const lines = [
    `  ${r.simulation ? `SIMULATION over unanchored records, not ${r.kind}` : r.kind} (authorizes execution: no)`,
    `    recorded under ${r.historical_policy.policy_id ?? '?'} v${r.historical_policy.version ?? '?'}; replayed under ${r.replay_policy.policy_id} v${r.replay_policy.version}${r.policy_changed ? ' (policy differs)' : ' (same policy)'}`,
    `    verifier: orca ${r.verifier.orca}, seal-gate ${r.verifier.seal_gate}`,
    `    same ${r.totals.same}, changed ${r.totals.changed}, unknown ${r.totals.unknown}`,
  ];
  for (const a of r.actions) {
    if (a.status === 'changed') lines.push(`    changed ${a.action_id}: was ${a.historical.decision}${a.historical.codes.length ? ` (${a.historical.codes.join(', ')})` : ''}, now ${a.replayed!.decision}${a.replayed!.codes.length ? ` (${a.replayed!.codes.join(', ')})` : ''}`);
    if (a.status === 'unknown') lines.push(`    unknown ${a.action_id}: ${a.detail}${a.rules_without_supervision ? `; other rules ${a.rules_without_supervision}` : ''}`);
  }
  for (const n of r.notes) lines.push(`    note: ${n}`);
  return lines.join('\n');
}
