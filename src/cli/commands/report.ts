import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { changeExists, getChangeDir, getProjectRoot } from '../utils.js';
import { buildVerificationReportData, renderVerificationHtml } from '../../verify/html-report.js';

export interface ReportCommandOptions {
  out?: string;
  log?: (s: string) => void;
}

/**
 * Read-only presentation command: renders a standalone offline HTML report for one change
 * from its contract inventory, existing verification receipt, and latest Seal verdict.
 * Never alters verdicts, receipts, or verification exit semantics.
 */
export function cmdReport(name: string, opts: ReportCommandOptions = {}): number {
  const log = opts.log ?? console.log;
  if (!changeExists(name)) {
    log(`✗  Change "${name}" not found.`);
    return 1;
  }
  const root = getProjectRoot();
  const changeDir = getChangeDir(name);
  const outPath = opts.out ? resolve(opts.out) : join(changeDir, 'report.html');
  try {
    const data = buildVerificationReportData(root, changeDir, name);
    const html = renderVerificationHtml(data);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, html, 'utf8');
    log(`✓ Wrote offline HTML report: ${outPath} (receipt: ${data.receiptState}, ${data.summary.passed}/${data.summary.total} executed pass)`);
    return 0;
  } catch (error) {
    log(`✗  Could not write report: ${(error as Error).message}`);
    return 1;
  }
}
