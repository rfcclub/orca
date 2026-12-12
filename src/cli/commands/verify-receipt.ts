import { readFileSync } from 'node:fs';
import { readExpectation, verifySealReceipt, type ReceiptVerification } from '../../verify/seal-receipt.js';

export interface VerifyReceiptOptions {
  json?: boolean;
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
  log(opts.json ? JSON.stringify(result, null, 2) : render(result));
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
