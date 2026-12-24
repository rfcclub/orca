import { spawnSync } from 'node:child_process';
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const CHANGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BASE_REF_RE = /^[A-Za-z0-9._^~:/-]+$/;
const LEGACY_WORKSPACE_DIR = 'loomkit';
const KNOWN_VERDICTS = new Set(['PASS', 'PASS_WITH_WARNINGS', 'REVISE', 'REQUEST_REVIEWERS', 'BLOCK']);
const VERDICT_SEVERITY = { PASS: 0, PASS_WITH_WARNINGS: 1, REVISE: 2, REQUEST_REVIEWERS: 3, BLOCK: 4 };

function normalizeVerdict(v) {
  const upper = String(v ?? '').trim().toUpperCase();
  if (upper === 'APPROVE') return 'PASS';
  if (upper === 'REJECT' || upper === 'FAILED' || upper === 'FAIL') return 'BLOCK';
  return upper;
}

function verdictSeverity(v) {
  if (v === undefined) return -1;
  return Object.hasOwn(VERDICT_SEVERITY, v) ? VERDICT_SEVERITY[v] : 4;
}

function compareVerdictFiles(a, b) {
  const ma = /^(\d+)/.exec(a);
  const mb = /^(\d+)/.exec(b);
  if (ma && mb) {
    const da = BigInt(ma[1]);
    const db = BigInt(mb[1]);
    if (da !== db) return da < db ? -1 : 1;
  }
  return a.localeCompare(b);
}

function hasPendingRecheck(changeDir) {
  const p = join(changeDir, '.harness', '.gate-code-recheck-pending');
  if (!existsSync(p)) return false;
  try {
    return statSync(p).isDirectory() ? readdirSync(p).length > 0 : true;
  } catch {
    return true;
  }
}

function harnessUnwritable(changeDir) {
  for (const dir of [join(changeDir, '.harness'), join(changeDir, '.harness', '.gate-code-recheck-pending')]) {
    if (!existsSync(dir)) continue;
    try {
      accessSync(dir, constants.W_OK | constants.X_OK);
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Read-only effective Seal code verdict matching src/harness/gate-plan.ts readLatestVerdicts.
 * Plan verdicts (kind: "plan") are ignored. A task-only PASS never hides a change-level BLOCK
 * or stands in for a missing change-level verdict. Corrupt/pending/unwritable states fail closed to BLOCK.
 */
export function readEffectiveSealVerdict(changeDir) {
  const verdictDir = join(changeDir, '.harness', 'gate-verdicts');
  let code;
  if (existsSync(verdictDir)) {
    let hasChangeLevel = false;
    let names;
    try {
      names = readdirSync(verdictDir);
    } catch {
      names = [];
      code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true, scope: 'change' };
    }
    for (const file of names.filter(f => f.endsWith('.json')).sort(compareVerdictFiles)) {
      let raw;
      try {
        raw = JSON.parse(readFileSync(join(verdictDir, file), 'utf8'));
      } catch {
        code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true, scope: 'change' };
        continue;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true, scope: 'change' };
        continue;
      }
      if (raw.kind === 'plan') continue;
      const normalized = typeof raw.verdict === 'string' ? normalizeVerdict(raw.verdict) : undefined;
      const known = normalized !== undefined && KNOWN_VERDICTS.has(normalized);
      const effective = known
        ? {
            verdict: normalized,
            trust_score: typeof raw.trust_score === 'number' ? raw.trust_score : undefined,
            scope: typeof raw.task_id === 'string' && raw.task_id ? `task:${raw.task_id}` : 'change',
            blocking_issues_count: Array.isArray(raw.blocking_issues) ? raw.blocking_issues.length : 0,
            invalid_receipt: false,
          }
        : {
            verdict: 'BLOCK',
            trust_score: 0,
            scope: typeof raw.task_id === 'string' && raw.task_id ? `task:${raw.task_id}` : 'change',
            blocking_issues_count: Array.isArray(raw.blocking_issues) ? raw.blocking_issues.length : 0,
            invalid_receipt: true,
          };
      const failing = effective.verdict !== 'PASS' && effective.verdict !== 'PASS_WITH_WARNINGS';
      if (!raw.task_id) {
        hasChangeLevel = true;
        code = effective;
      } else if ((failing || hasChangeLevel) && verdictSeverity(effective.verdict) > verdictSeverity(code?.verdict)) {
        code = effective;
      }
    }
  }
  if (hasPendingRecheck(changeDir)) {
    code = { verdict: 'BLOCK', trust_score: 0, scope: 'change', blocking_issues_count: 1, recheck_pending: true };
  }
  if (code && harnessUnwritable(changeDir)) {
    code = { verdict: 'BLOCK', trust_score: 0, scope: 'change', blocking_issues_count: 1, harness_unwritable: true };
  }
  if (!code) return { status: 'none', verdict: 'none' };
  return { status: 'present', ...code };
}

function findWorkspaceDir(workdir) {
  for (const name of ['openspec', LEGACY_WORKSPACE_DIR]) {
    const d = join(workdir, name);
    if (existsSync(d) && statSync(d).isDirectory()) return d;
  }
  return join(workdir, 'orca');
}

function readCheckedRevision(workdir) {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: workdir, encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return 'unavailable';
}

function isInside(base, target) {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertSafeResultPath(workdir, outPath) {
  const absOut = resolve(outPath);
  try {
    const st = lstatSync(absOut);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to write JSON result to non-regular or symlink path: ${absOut}`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const base = existsSync(workdir) ? realpathSync(workdir) : resolve(workdir);
  if (isInside(base, absOut)) {
    const rel = relative(base, absOut).toLowerCase();
    const parts = rel.split(/[\\/]/);
    if (parts.includes('.git') || parts.includes('.harness') || parts.includes('src') || parts.includes('tests') ||
        rel.endsWith('.orca-verify.json') || rel.endsWith('.orca-red.json')) {
      throw new Error(`Refusing to write JSON result to protected path inside repository: ${absOut}`);
    }
  }
  return absOut;
}

function writeGithubOutput(outputFile, entries) {
  if (!outputFile) return;
  const lines = [];
  for (const [key, value] of Object.entries(entries)) {
    const clean = String(value ?? '').replace(/[\r\n]+/g, ' ');
    lines.push(`${key}=${clean}`);
  }
  appendFileSync(outputFile, lines.join('\n') + '\n', 'utf8');
}

function renderSummary(result) {
  const lines = [
    `## Orca Verification: \`${result.verdict}\``,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Change | \`${result.change}\` |`,
    `| Checked revision | \`${result.checked_revision}\` |`,
    `| Execution outcome | \`${result.execution_outcome}\` |`,
    `| Seal gate verdict | \`${result.seal.verdict}\`${result.seal.scope ? ` (scope: \`${result.seal.scope}\`)` : ''} |`,
    `| Exit code | \`${result.exit_code}\` |`,
  ];
  const refs = Object.entries(result.evidence_refs).filter(([, v]) => Boolean(v));
  if (refs.length > 0) {
    lines.push('', '### Evidence references');
    for (const [k, v] of refs) lines.push(`- \`${k}\`: \`${v}\``);
  }
  if (result.failures.length > 0) {
    lines.push('', '### Failures');
    for (const f of result.failures) lines.push(`- ${f}`);
  }
  return lines.join('\n') + '\n';
}

export function runCiVerifyAction(env = process.env) {
  const workdir = resolve(env.ORCA_WORKDIR || process.cwd());
  const change = (env.ORCA_CHANGE || '').trim();
  const base = (env.ORCA_BASE || '').trim();
  const orcaCmd = (env.ORCA_CMD || '').trim();
  const orcaCliEntry = (env.ORCA_CLI_ENTRY || '').trim();
  const tempRoot = env.RUNNER_TEMP || tmpdir();
  const safeName = CHANGE_ID_RE.test(change) ? change : 'invalid-change';
  const resultPath = env.ORCA_RESULT_PATH
    ? resolve(env.ORCA_RESULT_PATH)
    : join(tempRoot, `orca-verify-${safeName}.json`);

  const checkedRevision = readCheckedRevision(workdir);
  const result = {
    schema_version: 1,
    change,
    checked_revision: checkedRevision,
    verdict: 'error',
    execution_outcome: 'not-run',
    exit_code: 1,
    evidence_refs: {},
    seal: { status: 'none', verdict: 'none' },
    failures: [],
  };

  const finish = () => {
    const safeOut = assertSafeResultPath(workdir, resultPath);
    mkdirSync(dirname(safeOut), { recursive: true });
    writeFileSync(safeOut, JSON.stringify(result, null, 2) + '\n', 'utf8');
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, renderSummary(result), 'utf8');
    }
    writeGithubOutput(env.GITHUB_OUTPUT, {
      verdict: result.verdict,
      'result-path': safeOut,
      'checked-revision': result.checked_revision,
      change: result.change,
      'seal-verdict': result.seal.verdict,
    });
    return { exitCode: result.verdict === 'pass' ? 0 : 1, result, resultPath: safeOut };
  };

  if (!change || !CHANGE_ID_RE.test(change)) {
    result.verdict = 'error';
    result.failures.push(`Invalid change ID: "${change}" (expected [A-Za-z0-9][A-Za-z0-9._-]*)`);
    return finish();
  }
  if (base && (base.startsWith('-') || !BASE_REF_RE.test(base))) {
    result.verdict = 'error';
    result.failures.push(`Invalid base ref: "${base}"`);
    return finish();
  }
  if (!orcaCmd) {
    result.verdict = 'error';
    result.failures.push('ORCA_CMD is required');
    return finish();
  }

  const workspaceDir = findWorkspaceDir(workdir);
  const changeDir = join(workspaceDir, 'changes', change);
  if (!existsSync(changeDir) || !statSync(changeDir).isDirectory()) {
    result.verdict = 'missing-evidence';
    result.failures.push(`Change directory not found: ${relative(workdir, changeDir)}`);
    return finish();
  }

  result.seal = readEffectiveSealVerdict(changeDir);

  const cmdArgs = [];
  if (orcaCliEntry) cmdArgs.push(orcaCliEntry);
  cmdArgs.push('verify', change);
  if (base) cmdArgs.push('--base', base);

  const run = spawnSync(orcaCmd, cmdArgs, {
    cwd: workdir,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });

  if (run.error) {
    result.verdict = 'error';
    result.failures.push(`Failed to execute Orca runner: ${run.error.message}`);
    return finish();
  }

  result.exit_code = typeof run.status === 'number' ? run.status : 1;

  // Re-read Seal verdict after verify in case nothing changed or pre-existing state is present.
  result.seal = readEffectiveSealVerdict(changeDir);

  const receiptPath = join(changeDir, '.orca-verify.json');
  if (!existsSync(receiptPath)) {
    result.verdict = 'missing-evidence';
    result.failures.push('Missing verification receipt (.orca-verify.json) after running orca verify');
    return finish();
  }

  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  } catch {
    result.verdict = 'fail';
    result.execution_outcome = 'invalid-receipt';
    result.failures.push('Verification receipt (.orca-verify.json) is invalid JSON');
    return finish();
  }

  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    result.verdict = 'fail';
    result.execution_outcome = 'invalid-receipt';
    result.failures.push('Verification receipt (.orca-verify.json) root must be an object');
    return finish();
  }

  if (receipt.mode === 'coverage-only') {
    result.verdict = 'fail';
    result.execution_outcome = 'coverage-only';
    result.failures.push('Coverage-only bookkeeping receipt is rejected; executable verification is required');
    return finish();
  }

  const exec = receipt.execution && typeof receipt.execution === 'object' ? receipt.execution : null;
  if (exec) {
    result.execution_outcome = typeof exec.outcome === 'string' ? exec.outcome : 'unknown';
    if (typeof exec.report_sha256 === 'string') result.evidence_refs.report_sha256 = exec.report_sha256;
    if (exec.source && typeof exec.source === 'object') {
      if (typeof exec.source.diff_sha256 === 'string') result.evidence_refs.diff_sha256 = exec.source.diff_sha256;
      if (typeof exec.source.tree_sha256 === 'string') result.evidence_refs.tree_sha256 = exec.source.tree_sha256;
    }
  }
  if (receipt.spec_source && typeof receipt.spec_source === 'object') {
    if (typeof receipt.spec_source.source === 'string') result.evidence_refs.spec_source = receipt.spec_source.source;
    if (typeof receipt.spec_source.sha256 === 'string') result.evidence_refs.spec_sha256 = receipt.spec_source.sha256;
  }
  if (receipt.replay && typeof receipt.replay === 'object' && typeof receipt.replay.base_revision === 'string') {
    result.evidence_refs.replay_base = receipt.replay.base_revision;
  }

  if (Array.isArray(receipt.reasons)) {
    for (const r of receipt.reasons) {
      if (typeof r === 'string' && r.trim()) result.failures.push(r.trim());
    }
  }

  const verifiedPass =
    run.status === 0 &&
    receipt.mode === 'executable' &&
    receipt.change === change &&
    receipt.passed === true &&
    receipt.execution_verified === true &&
    exec !== null &&
    exec.outcome === 'green';

  if (verifiedPass) {
    result.verdict = 'pass';
    result.exit_code = 0;
  } else {
    result.verdict = 'fail';
    if (result.failures.length === 0) {
      result.failures.push(`Executable verification did not establish GREEN (exit=${result.exit_code}, mode=${String(receipt.mode)}, outcome=${result.execution_outcome})`);
    }
  }

  return finish();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) {
  try {
    const out = runCiVerifyAction(process.env);
    process.exitCode = out.exitCode;
  } catch (err) {
    console.error(`orca verify action failed: ${(err instanceof Error ? err.message : String(err))}`);
    process.exitCode = 1;
  }
}
