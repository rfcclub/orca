import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { changeExists, getChangeDir, getProjectRoot } from '../utils.js';
import { buildVerificationReportData, HTML_REPORT_MARKER, renderVerificationHtml } from '../../verify/html-report.js';

export interface ReportCommandOptions {
  out?: string;
  log?: (s: string) => void;
}

const PROTECTED_BASENAMES = new Set([
  '.orca-verify.json',
  '.orca-red.json',
  'phase.json',
  'plan.json',
  '.traceability.yaml',
  '.traceability.yml',
  'intent.md',
  'spec.md',
  'proposal.md',
  'design.md',
  'tasks.md',
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
]);

const PROTECTED_ROOT_DIRS = new Set([
  '.git',
  'src',
  'tests',
  'specs',
  'scripts',
  'adapters',
  'skills',
  'docs',
]);

function resolveWithExistingAncestor(target: string): string {
  const abs = resolve(target);
  const missing: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    missing.unshift(basename(cur));
    cur = parent;
  }
  const base = existsSync(cur) ? realpathSync(cur) : cur;
  return missing.length ? join(base, ...missing) : base;
}

function isInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertSafeOutputPath(root: string, changeDir: string, outPath: string): string {
  const absOut = resolve(outPath);
  const changeReal = realpathSync(changeDir);
  const harnessDir = join(changeReal, '.harness');
  const defaultReport = join(harnessDir, 'report.html');

  // Reject symlinks directly at the target path (including broken symlinks) so --out cannot alias evidence.
  let existingStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingStat = lstatSync(absOut);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (existingStat?.isSymbolicLink()) {
    throw new Error(`Refusing to write report through symlink target: ${absOut}`);
  }
  if (existingStat && !existingStat.isFile()) {
    throw new Error(`Refusing to write report to non-regular file target: ${absOut}`);
  }

  // Reject symlinked .harness directory when targeting the default report location.
  let harnessIsSymlink = false;
  try {
    harnessIsSymlink = lstatSync(harnessDir).isSymbolicLink();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (harnessIsSymlink && absOut.toLowerCase() === defaultReport.toLowerCase()) {
    throw new Error(`Refusing to write report through symlinked .harness directory: ${absOut}`);
  }

  const rootReal = realpathSync(root);
  const canonicalOut = resolveWithExistingAncestor(absOut);
  const outLower = canonicalOut.toLowerCase();
  const baseLower = basename(canonicalOut).toLowerCase();
  const isDefaultReport = !harnessIsSymlink && outLower === defaultReport.toLowerCase();

  if (PROTECTED_BASENAMES.has(baseLower)) {
    throw new Error(`Refusing to write report to protected file path: ${absOut}`);
  }

  const parts = canonicalOut.split(/[\\/]/).map(s => s.toLowerCase());
  if (parts.includes('.git')) {
    throw new Error(`Refusing to write report inside protected directory (.git): ${absOut}`);
  }
  if (parts.includes('.harness') && !isDefaultReport) {
    throw new Error(`Refusing to write report inside protected directory (.harness): ${absOut}`);
  }

  if (isInside(rootReal, canonicalOut)) {
    const relFromRoot = relative(rootReal, canonicalOut);
    const firstSeg = relFromRoot.split(/[\\/]/)[0]?.toLowerCase() ?? '';
    if (PROTECTED_ROOT_DIRS.has(firstSeg)) {
      throw new Error(`Refusing to write report inside protected project directory (${firstSeg}): ${absOut}`);
    }
  }

  if (isInside(changeReal, canonicalOut) && !isDefaultReport) {
    throw new Error(`Refusing to write report to protected change path (only .harness/report.html is allowed inside a change directory): ${absOut}`);
  }

  // If the target already exists, only overwrite a previously generated Orca offline HTML report.
  if (existingStat) {
    const fd = openSync(canonicalOut, 'r');
    try {
      const buf = Buffer.alloc(512);
      const read = readSync(fd, buf, 0, buf.length, 0);
      const prefix = buf.subarray(0, read).toString('utf8');
      if (!prefix.includes(HTML_REPORT_MARKER)) {
        throw new Error(`Refusing to overwrite existing non-report file: ${absOut}`);
      }
    } finally {
      closeSync(fd);
    }
  }

  return canonicalOut;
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
  const outPath = opts.out ? resolve(opts.out) : join(changeDir, '.harness', 'report.html');
  try {
    const safeOut = assertSafeOutputPath(root, changeDir, outPath);
    const data = buildVerificationReportData(root, changeDir, name);
    const html = renderVerificationHtml(data);
    mkdirSync(dirname(safeOut), { recursive: true });
    const tmpPath = join(dirname(safeOut), `.orca-report-${process.pid}-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmpPath, html, { encoding: 'utf8', flag: 'wx' });
      renameSync(tmpPath, safeOut);
    } catch (writeErr) {
      rmSync(tmpPath, { force: true });
      throw writeErr;
    }
    log(`✓ Wrote offline HTML report: ${safeOut} (receipt: ${data.receiptState}, ${data.summary.passed}/${data.summary.total} executed pass)`);
    return 0;
  } catch (error) {
    log(`✗  Could not write report: ${(error as Error).message}`);
    return 1;
  }
}
