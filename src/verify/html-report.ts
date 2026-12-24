import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { compileContract, type Diagnostic, type Obligation } from '../contract/compile.js';
import { VERIFY_FILE } from '../legacy.js';
import { hashBytes, selectedFile, sourceBinding, type ExecutionReceipt } from './execution.js';

export type ObligationResultStatus =
  | 'passed'
  | 'failed'
  | 'missing-mapping'
  | 'skipped'
  | 'unverified'
  | 'stale'
  | 'coverage-only';

export type ReceiptState = 'executable' | 'coverage-only' | 'stale' | 'missing' | 'invalid';

export interface ReportObligationRow {
  id: string;
  kind: Obligation['kind'];
  requirement?: string;
  strength: Obligation['strength'];
  mandatory: boolean;
  text: string;
  source: string;
  status: ObligationResultStatus;
  statusNote?: string;
  mappedTest?: string;
  mappedAssertion?: string;
  evidenceRef?: string;
}

export interface ReportSealFinding {
  type: string;
  severity: string;
  evidence: string;
  rule_id?: string;
}

export interface ReportSealSummary {
  file: string;
  verdict: string;
  trust_score?: number;
  risk_level?: string;
  timestamp?: string;
  blocking_issues: ReportSealFinding[];
  advisory_notes: string[];
}

export interface VerificationReportData {
  change: string;
  workflow: 'standard' | 'lightweight';
  revision: string;
  generatedAt: string;
  contractValid: boolean;
  contractStatus: { structure: string; mapping: string; approval: string };
  receiptState: ReceiptState;
  receiptOutcome?: string;
  receiptReasons: string[];
  runner?: { framework: string; version: string; node_version: string };
  evidenceRefs: {
    reportSha256?: string;
    diffSha256?: string;
    treeSha256?: string;
    specSource?: string;
    specSha256?: string;
    replayBase?: string;
  };
  summary: {
    total: number;
    mandatory: number;
    passed: number;
    failed: number;
    missing_mapping: number;
    skipped: number;
    unverified: number;
    stale: number;
    coverage_only: number;
  };
  obligations: ReportObligationRow[];
  diagnostics: Diagnostic[];
  seal: ReportSealSummary | null;
}

export interface BuildReportOptions {
  generatedAt?: string;
  /** Disable reading git HEAD / working-tree source binding (useful for pure fixture tests). */
  skipGitCheck?: boolean;
}

const SKIPPED_STATUSES = new Set(['skipped', 'pending', 'todo', 'disabled']);
const SAFE_CLASSES = new Set([
  'passed', 'failed', 'missing-mapping', 'skipped', 'unverified', 'stale', 'coverage-only',
  'executable', 'missing', 'invalid', 'pass', 'revise', 'block', 'escalate', 'other',
]);

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeCssClass(raw: string): string {
  const norm = raw.toLowerCase();
  return SAFE_CLASSES.has(norm) ? norm : 'other';
}

function sealVerdictClass(verdict: string): string {
  const v = verdict.toUpperCase();
  if (v === 'PASS' || v === 'APPROVE') return 'pass';
  if (v === 'REVISE') return 'revise';
  if (v === 'BLOCK' || v === 'REJECT' || v === 'FAILED') return 'block';
  if (v.includes('ESCALATE')) return 'escalate';
  return 'other';
}

function readJsonFile(path: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return { ok: false, error: 'Receipt JSON could not be parsed' };
  }
}

function readLatestSealVerdict(changeDir: string): ReportSealSummary | null {
  const verdictDir = join(changeDir, '.harness', 'gate-verdicts');
  if (!existsSync(verdictDir)) return null;
  let files: string[];
  try {
    files = readdirSync(verdictDir).filter(f => f.endsWith('.json')).sort().reverse();
  } catch {
    return null;
  }
  for (const file of files) {
    const parsed = readJsonFile(join(verdictDir, file));
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) continue;
    const obj = parsed.value as Record<string, unknown>;
    const rawIssues = Array.isArray(obj.blocking_issues)
      ? obj.blocking_issues
      : Array.isArray(obj.blockingIssues) ? obj.blockingIssues : [];
    const blocking_issues: ReportSealFinding[] = rawIssues
      .filter((i): i is Record<string, unknown> => Boolean(i) && typeof i === 'object' && !Array.isArray(i))
      .map(i => ({
        type: typeof i.type === 'string' ? i.type : 'finding',
        severity: typeof i.severity === 'string' ? i.severity : 'UNKNOWN',
        evidence: typeof i.evidence === 'string' ? i.evidence : '',
        ...(typeof i.rule_id === 'string' ? { rule_id: i.rule_id } : {}),
      }));
    const advisory_notes = Array.isArray(obj.advisory_notes)
      ? obj.advisory_notes.filter((n): n is string => typeof n === 'string')
      : [];
    return {
      file,
      verdict: typeof obj.verdict === 'string' ? obj.verdict : 'UNKNOWN',
      ...(typeof obj.trust_score === 'number' ? { trust_score: obj.trust_score } : {}),
      ...(typeof obj.risk_level === 'string' ? { risk_level: obj.risk_level } : {}),
      ...(typeof obj.timestamp === 'string' ? { timestamp: obj.timestamp } : {}),
      blocking_issues,
      advisory_notes,
    };
  }
  return null;
}

function classifyObligation(
  o: Obligation,
  root: string,
  missingMappingIds: Set<string>,
  receiptState: ReceiptState,
  execution: ExecutionReceipt | null,
): { status: ObligationResultStatus; note?: string; evidenceRef?: string } {
  if (!o.selection || missingMappingIds.has(o.id) || (o.selection.mapping === 'default' && !existsSync(join(root, o.selection.test)))) {
    return { status: 'missing-mapping', note: 'No test mapping in .traceability.yaml' };
  }
  if (receiptState === 'coverage-only') {
    return { status: 'coverage-only', note: 'Coverage-only record is not an executed pass' };
  }
  if (receiptState === 'stale') {
    return { status: 'stale', note: 'Receipt no longer matches current contract, source, or tests' };
  }
  if (receiptState === 'missing' || receiptState === 'invalid' || !execution) {
    return { status: 'unverified', note: receiptState === 'invalid' ? 'Receipt is invalid JSON' : 'No verification receipt found' };
  }

  const matched = Array.isArray(execution.assertions)
    ? execution.assertions.filter(a => a.id === o.id)
    : [];
  if (matched.length === 0) {
    return { status: 'unverified', note: 'No executed assertion recorded for this ID' };
  }
  const hasFailed = matched.some(a => a.status === 'failed');
  if (hasFailed) {
    const count = matched.filter(a => a.status === 'failed').length;
    return { status: 'failed', note: `${count} mapped assertion${count === 1 ? '' : 's'} failed (raw logs omitted)` };
  }
  const hasSkipped = matched.some(a => SKIPPED_STATUSES.has(a.status));
  if (hasSkipped) {
    return { status: 'skipped', note: 'Mapped assertion was skipped or pending' };
  }
  const methodPass = matched.some(a => a.evidence === 'method-pass');
  if (methodPass) {
    return { status: 'unverified', note: 'method-pass only: assertion execution not proven' };
  }
  const allPassed = matched.every(a => a.status === 'passed');
  if (allPassed) {
    const ref = execution.report_sha256 ? `report:${execution.report_sha256.slice(0, 12)}` : undefined;
    return { status: 'passed', note: `${matched.length} executed assertion${matched.length === 1 ? '' : 's'} passed`, evidenceRef: ref };
  }
  return { status: 'unverified', note: 'Unrecognized assertion status' };
}

/**
 * Pure read-only aggregation of the #44 contract inventory, existing verification receipt
 * (.orca-verify.json), and latest Seal verdict (.harness/gate-verdicts/*.json).
 * Never executes tests, writes files, or alters verdicts/receipts.
 */
export function buildVerificationReportData(
  root: string,
  changeDir: string,
  name: string,
  opts: BuildReportOptions = {},
): VerificationReportData {
  const compiled = compileContract(root, changeDir, name, { network: false });
  const { result } = compiled;
  const verifyPath = join(changeDir, VERIFY_FILE);

  let receiptState: ReceiptState = 'missing';
  let receiptOutcome: string | undefined;
  const receiptReasons: string[] = [];
  let execution: ExecutionReceipt | null = null;
  let runner: VerificationReportData['runner'];
  const evidenceRefs: VerificationReportData['evidenceRefs'] = {};

  if (result.spec_source) {
    evidenceRefs.specSource = result.spec_source.source;
    evidenceRefs.specSha256 = result.spec_source.sha256;
  }

  let revision = 'unavailable';
  const hasGit = existsSync(join(root, '.git'));
  if (!opts.skipGitCheck && hasGit) {
    try {
      revision = sourceBinding(root).head;
    } catch {
      revision = 'unavailable';
    }
  }

  const missingMappingIds = new Set(
    result.diagnostics
      .filter(d => d.phase === 'mapping' && d.severity === 'error' && typeof d.obligation_id === 'string')
      .map(d => d.obligation_id!),
  );
  const validSelection = compiled.selection.filter(s => {
    if (missingMappingIds.has(s.id)) return false;
    const o = result.obligations.find(item => item.id === s.id);
    return !(o?.selection?.mapping === 'default' && !existsSync(join(root, s.test)));
  });

  if (existsSync(verifyPath)) {
    const parsed = readJsonFile(verifyPath);
    if (!parsed.ok) {
      receiptState = 'invalid';
      receiptReasons.push(parsed.error);
    } else if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      receiptState = 'invalid';
      receiptReasons.push('Receipt root is not an object');
    } else {
      const rec = parsed.value as Record<string, unknown>;
      const isExecutable = rec.mode === 'executable' && rec.execution_verified === true && rec.execution && typeof rec.execution === 'object';
      if (!isExecutable) {
        receiptState = 'coverage-only';
        receiptReasons.push('Receipt is coverage-only or lacks verified execution metadata; never counted as executed pass.');
      } else {
        const exec = rec.execution as ExecutionReceipt;
        execution = exec;
        receiptOutcome = typeof exec.outcome === 'string' ? exec.outcome : undefined;
        if (exec.source?.head && revision === 'unavailable') revision = exec.source.head;
        if (exec.runner) {
          runner = {
            framework: exec.runner.framework ?? 'vitest',
            version: exec.runner.version ?? 'unknown',
            node_version: exec.runner.node_version ?? 'unknown',
          };
        }
        evidenceRefs.reportSha256 = exec.report_sha256;
        evidenceRefs.diffSha256 = exec.source?.diff_sha256;
        evidenceRefs.treeSha256 = exec.source?.tree_sha256;
        const replay = rec.replay as { base_revision?: string } | null | undefined;
        if (replay?.base_revision) evidenceRefs.replayBase = replay.base_revision;

        const staleReasons: string[] = [];
        if (rec.change !== name) staleReasons.push(`receipt change "${String(rec.change)}" does not match "${name}"`);
        if (rec.inputs && JSON.stringify(result.inputs) !== JSON.stringify(rec.inputs)) {
          staleReasons.push('contract inputs changed since receipt was recorded');
        }
        if (exec.selection && JSON.stringify(validSelection) !== JSON.stringify(exec.selection)) {
          staleReasons.push('test selection changed since receipt was recorded');
        }
        if (result.spec_source && rec.spec_source) {
          if (JSON.stringify(result.spec_source) !== JSON.stringify(rec.spec_source)) {
            staleReasons.push('approved spec_source binding changed');
          }
        } else if (rec.spec_source && !result.spec_source) {
          staleReasons.push('approved spec_source binding was removed');
        }
        if (!opts.skipGitCheck && hasGit && exec.source) {
          try {
            const currentSource = sourceBinding(root);
            if (JSON.stringify(currentSource) !== JSON.stringify(exec.source)) {
              staleReasons.push('git source binding changed since receipt was recorded');
            }
          } catch {
            // Non-git fixture: fall back to checking test file hashes directly below.
          }
        }
        if (exec.tests && typeof exec.tests === 'object') {
          for (const [testPath, expectedHash] of Object.entries(exec.tests)) {
            if (typeof expectedHash !== 'string' || !expectedHash) continue;
            try {
              const actualHash = hashBytes(readFileSync(selectedFile(root, testPath)));
              if (actualHash !== expectedHash) {
                staleReasons.push(`test file changed: ${testPath}`);
              }
            } catch {
              staleReasons.push(`test file unreadable: ${testPath}`);
            }
          }
        }
        if (staleReasons.length > 0) {
          receiptState = 'stale';
          receiptReasons.push(...staleReasons);
        } else {
          receiptState = 'executable';
        }
      }
    }
  } else {
    receiptState = 'missing';
    receiptReasons.push(`No ${VERIFY_FILE} found in change directory.`);
  }

  const obligations: ReportObligationRow[] = result.obligations.map(o => {
    const classified = classifyObligation(o, root, missingMappingIds, receiptState, execution);
    const source = o.source.line ? `${o.source.file}:${o.source.line}` : o.source.file;
    return {
      id: o.id,
      kind: o.kind,
      requirement: o.requirement,
      strength: o.strength,
      mandatory: o.mandatory,
      text: o.text,
      source,
      status: classified.status,
      statusNote: classified.note,
      mappedTest: classified.status === 'missing-mapping' ? undefined : o.selection?.test,
      mappedAssertion: classified.status === 'missing-mapping' ? undefined : o.selection?.assertion,
      evidenceRef: classified.evidenceRef,
    };
  });

  const summary = {
    total: obligations.length,
    mandatory: obligations.filter(o => o.mandatory).length,
    passed: obligations.filter(o => o.status === 'passed').length,
    failed: obligations.filter(o => o.status === 'failed').length,
    missing_mapping: obligations.filter(o => o.status === 'missing-mapping').length,
    skipped: obligations.filter(o => o.status === 'skipped').length,
    unverified: obligations.filter(o => o.status === 'unverified').length,
    stale: obligations.filter(o => o.status === 'stale').length,
    coverage_only: obligations.filter(o => o.status === 'coverage-only').length,
  };

  return {
    change: name,
    workflow: result.workflow,
    revision,
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
    contractValid: result.contract_valid,
    contractStatus: { ...result.status },
    receiptState,
    receiptOutcome,
    receiptReasons,
    runner,
    evidenceRefs,
    summary,
    obligations,
    diagnostics: result.diagnostics,
    seal: readLatestSealVerdict(changeDir),
  };
}

const STYLES = `
:root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; line-height: 1.45; }
body { max-width: 1120px; margin: 0 auto; padding: 1.5rem; background: #fafafa; color: #18181b; }
h1, h2 { margin-top: 0; }
.meta, .banner, section { background: #fff; border: 1px solid #e4e4e7; border-radius: 8px; padding: 1rem 1.25rem; margin-bottom: 1rem; }
.meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.5rem 1rem; font-size: 0.92rem; }
.meta-label { color: #52525b; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.03em; }
.banner.warn { border-color: #d97706; background: #fffbeb; color: #78350f; }
.counts { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 0.75rem; margin-bottom: 1rem; }
.card { background: #fff; border: 1px solid #e4e4e7; border-radius: 8px; padding: 0.75rem; text-align: center; }
.card .num { font-size: 1.5rem; font-weight: 700; display: block; }
.card .lbl { font-size: 0.8rem; color: #52525b; }
table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
th, td { text-align: left; border-bottom: 1px solid #e4e4e7; padding: 0.55rem 0.5rem; vertical-align: top; }
th { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.03em; color: #52525b; }
.badge { display: inline-block; padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.78rem; font-weight: 600; white-space: nowrap; }
.badge.passed, .badge.pass { background: #dcfce7; color: #166534; }
.badge.failed, .badge.block { background: #fee2e2; color: #991b1b; }
.badge.missing-mapping, .badge.revise, .badge.stale { background: #fef3c7; color: #92400e; }
.badge.skipped, .badge.unverified, .badge.coverage-only, .badge.other { background: #e4e4e7; color: #27272a; }
.badge.escalate { background: #ede9fe; color: #5b21b6; }
code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.84em; word-break: break-all; }
.muted { color: #52525b; font-size: 0.85rem; }
footer { color: #52525b; font-size: 0.82rem; margin-top: 1.5rem; }
@media (prefers-color-scheme: dark) {
  body { background: #09090b; color: #f4f4f5; }
  .meta, .banner, section, .card { background: #18181b; border-color: #27272a; }
  .banner.warn { background: #2d1b06; border-color: #b45309; color: #fde68a; }
  th, td { border-color: #27272a; }
  .meta-label, .card .lbl, th, .muted, footer { color: #a1a1aa; }
}
`;

export function renderVerificationHtml(data: VerificationReportData): string {
  const e = escapeHtml;
  const banner = data.receiptState === 'coverage-only' || data.receiptState === 'stale' || data.receiptState === 'missing' || data.receiptState === 'invalid'
    ? `<div class="banner warn"><strong>Receipt state: ${e(data.receiptState)}.</strong> ${e(data.receiptReasons.join(' | '))} Coverage-only, stale, skipped, and unverified records are never presented as executed passes.</div>`
    : '';

  const rows = data.obligations.length === 0
    ? '<tr><td colspan="6" class="muted">No obligations found in contract inventory.</td></tr>'
    : data.obligations.map(o => {
      const mapping = o.mappedTest
        ? `<div class="mono">${e(o.mappedTest)}</div>${o.mappedAssertion ? `<div class="muted mono">${e(o.mappedAssertion)}</div>` : ''}`
        : '<span class="muted">unmapped</span>';
      const req = o.requirement ? `<div class="muted">${e(o.requirement)}</div>` : '';
      const note = o.statusNote ? `<div class="muted">${e(o.statusNote)}</div>` : '';
      const ref = o.evidenceRef
        ? `<div class="mono">${e(o.evidenceRef)}</div>`
        : `<div class="mono muted">${e(o.source)}</div>`;
      return `<tr>
  <td><div><strong>${e(o.id)}</strong></div>${req}<div class="muted">${e(o.kind)} · ${e(o.strength)}${o.mandatory ? ' (required)' : ''}</div></td>
  <td>${e(o.text)}</td>
  <td><span class="badge ${safeCssClass(o.status)}">${e(o.status)}</span>${note}</td>
  <td>${mapping}</td>
  <td class="mono">${data.runner ? e(`${data.runner.framework} ${data.runner.version}`) : '<span class="muted">none</span>'}</td>
  <td><div class="mono">${e(o.source)}</div>${ref !== `<div class="mono muted">${e(o.source)}</div>` ? ref : ''}</td>
</tr>`;
    }).join('\n');

  const diagSection = data.diagnostics.length === 0 ? '' : `<section>
<h2>Contract diagnostics (${data.diagnostics.length})</h2>
<table>
  <thead><tr><th>Severity</th><th>Code</th><th>Location</th><th>Message</th></tr></thead>
  <tbody>
  ${data.diagnostics.map(d => `<tr>
    <td><span class="badge ${safeCssClass(d.severity === 'error' ? 'failed' : 'other')}">${e(d.severity)}</span></td>
    <td class="mono">${e(d.code)}</td>
    <td class="mono">${e(d.location ? (d.location.line ? `${d.location.file}:${d.location.line}` : d.location.file) : '')}</td>
    <td>${e(d.message)}</td>
  </tr>`).join('\n')}
  </tbody>
</table>
</section>`;

  const sealSection = !data.seal ? `<section><h2>Seal findings</h2><p class="muted">No Seal verdict receipt found under <code>.harness/gate-verdicts/</code>.</p></section>` : `<section>
<h2>Seal findings</h2>
<p><span class="badge ${sealVerdictClass(data.seal.verdict)}">${e(data.seal.verdict)}</span>
${data.seal.trust_score !== undefined ? ` trust_score=${e(String(data.seal.trust_score))}` : ''}
${data.seal.risk_level ? ` · risk=${e(data.seal.risk_level)}` : ''}
· <span class="mono muted">${e(data.seal.file)}</span></p>
${data.seal.blocking_issues.length === 0
  ? '<p class="muted">No blocking issues recorded.</p>'
  : `<table><thead><tr><th>Severity</th><th>Rule</th><th>Type</th><th>Evidence</th></tr></thead><tbody>
${data.seal.blocking_issues.map(i => `<tr>
  <td>${e(i.severity)}</td>
  <td class="mono">${e(i.rule_id ?? '')}</td>
  <td class="mono">${e(i.type)}</td>
  <td>${e(i.evidence)}</td>
</tr>`).join('\n')}
</tbody></table>`}
${data.seal.advisory_notes.length === 0 ? '' : `<h3>Advisory notes</h3><ul>${data.seal.advisory_notes.map(n => `<li>${e(n)}</li>`).join('')}</ul>`}
</section>`;

  const evLines: string[] = [];
  if (data.evidenceRefs.reportSha256) evLines.push(`report_sha256: ${data.evidenceRefs.reportSha256}`);
  if (data.evidenceRefs.diffSha256) evLines.push(`diff_sha256: ${data.evidenceRefs.diffSha256}`);
  if (data.evidenceRefs.treeSha256) evLines.push(`tree_sha256: ${data.evidenceRefs.treeSha256}`);
  if (data.evidenceRefs.specSource) evLines.push(`spec_source: ${data.evidenceRefs.specSource}`);
  if (data.evidenceRefs.specSha256) evLines.push(`spec_sha256: ${data.evidenceRefs.specSha256}`);
  if (data.evidenceRefs.replayBase) evLines.push(`replay_base: ${data.evidenceRefs.replayBase}`);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Orca verification report: ${e(data.change)}</title>
<style>${STYLES}</style>
</head>
<body>
<h1>Verification report: ${e(data.change)}</h1>
<div class="meta">
  <div class="meta-grid">
    <div><div class="meta-label">Workflow</div>${e(data.workflow)}</div>
    <div><div class="meta-label">Revision</div><span class="mono">${e(data.revision)}</span></div>
    <div><div class="meta-label">Receipt state</div><span class="badge ${safeCssClass(data.receiptState)}">${e(data.receiptState)}</span>${data.receiptOutcome ? ` (${e(data.receiptOutcome)})` : ''}</div>
    <div><div class="meta-label">Runner</div>${data.runner ? e(`${data.runner.framework} ${data.runner.version} (node ${data.runner.node_version})`) : 'none'}</div>
    <div><div class="meta-label">Contract</div>${e(`structure=${data.contractStatus.structure}, mapping=${data.contractStatus.mapping}, approval=${data.contractStatus.approval}`)}</div>
    <div><div class="meta-label">Generated</div><span class="mono">${e(data.generatedAt)}</span></div>
  </div>
  ${evLines.length ? `<p class="muted mono">${evLines.map(l => e(l)).join('<br>')}</p>` : ''}
</div>
${banner}
<div class="counts">
  <div class="card"><span class="num">${data.summary.passed}</span><span class="lbl">Executed pass</span></div>
  <div class="card"><span class="num">${data.summary.failed}</span><span class="lbl">Failed</span></div>
  <div class="card"><span class="num">${data.summary.missing_mapping}</span><span class="lbl">Missing mapping</span></div>
  <div class="card"><span class="num">${data.summary.skipped}</span><span class="lbl">Skipped</span></div>
  <div class="card"><span class="num">${data.summary.unverified}</span><span class="lbl">Unverified</span></div>
  <div class="card"><span class="num">${data.summary.stale}</span><span class="lbl">Stale</span></div>
  <div class="card"><span class="num">${data.summary.coverage_only}</span><span class="lbl">Coverage-only</span></div>
</div>
<section>
<h2>Obligations (${data.summary.total} total, ${data.summary.mandatory} required)</h2>
<table>
  <thead><tr><th>Requirement / ID</th><th>Description</th><th>Status</th><th>Mapped test</th><th>Runner</th><th>Evidence</th></tr></thead>
  <tbody>
  ${rows}
  </tbody>
</table>
</section>
${diagSection}
${sealSection}
<footer>Standalone offline report rendered from Orca contract inventory and verification receipts. Raw console logs are omitted by default. Rendering is read-only and does not alter verdicts, receipts, or exit codes.</footer>
</body>
</html>
`;
}
