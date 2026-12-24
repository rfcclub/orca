import { createHash } from 'node:crypto';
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
const HEX64_RE = /^[a-f0-9]{64}$/;
const HEX_REV_RE = /^[a-f0-9]{40,64}$/;
const LEGACY_WORKSPACE_DIR = 'loomkit';
const KNOWN_VERDICTS = new Set(['PASS', 'PASS_WITH_WARNINGS', 'REVISE', 'REQUEST_REVIEWERS', 'BLOCK']);
const LEGACY_ESCALATIONS = new Set(['ESCALATE_TO_HUMAN', 'ESCALATE_TO_REVIEWER']);
const VERDICT_SEVERITY = { PASS: 0, PASS_WITH_WARNINGS: 1, REVISE: 2, REQUEST_REVIEWERS: 3, BLOCK: 4 };

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Exact parity with normalizeGateVerdict in src/harness/types.ts. */
function normalizeGateVerdict(value) {
  return LEGACY_ESCALATIONS.has(value) ? 'REQUEST_REVIEWERS' : value;
}

function verdictSeverity(v) {
  if (v === undefined) return -1;
  return Object.hasOwn(VERDICT_SEVERITY, v) ? VERDICT_SEVERITY[v] : 4;
}

function compareVerdictFiles(a, b) {
  const ma = /^(\d+)/.exec(a);
  const mb = /^(\d+)/.exec(b);
  if (ma && mb) {
    const da = Number(ma[1]);
    const db = Number(mb[1]);
    if (da !== db) return da - db;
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
 * Plan verdicts (kind: "plan") are ignored. Legacy ESCALATE_TO_HUMAN / ESCALATE_TO_REVIEWER
 * normalize to REQUEST_REVIEWERS. A task-only PASS never hides a change-level BLOCK or stands
 * in for a missing change-level verdict. Corrupt/pending/unwritable states fail closed to BLOCK.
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
      if (!isPlainObject(raw)) {
        code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true, scope: 'change' };
        continue;
      }
      if (raw.kind === 'plan') continue;
      const normalized = typeof raw.verdict === 'string' ? normalizeGateVerdict(raw.verdict) : undefined;
      const known = normalized !== undefined && KNOWN_VERDICTS.has(normalized);
      const scope = typeof raw.task_id === 'string' && raw.task_id ? `task:${raw.task_id}` : 'change';
      const effective = known
        ? {
            verdict: normalized,
            ...(typeof raw.trust_score === 'number' ? { trust_score: raw.trust_score } : {}),
            scope,
            blocking_issues_count: Array.isArray(raw.blocking_issues) ? raw.blocking_issues.length : 0,
            invalid_receipt: false,
          }
        : {
            verdict: 'BLOCK',
            trust_score: 0,
            scope,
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

function validateFreshExecutableReceipt(workdir, change, checkedRevision, receipt, opts) {
  const errors = [];
  const { beforeHash, afterHash, startedAtMs } = opts;

  if (beforeHash !== null && afterHash === beforeHash) {
    errors.push('Verification receipt (.orca-verify.json) was not regenerated by this invocation');
  }
  const ts = typeof receipt.timestamp === 'string' ? Date.parse(receipt.timestamp) : NaN;
  if (!Number.isFinite(ts) || ts < startedAtMs - 5000) {
    errors.push('Verification receipt timestamp is missing or older than this invocation');
  }

  if (receipt.version !== 1) errors.push(`Expected receipt version 1 (got ${String(receipt.version)})`);
  if (receipt.mode !== 'executable') errors.push(`Expected executable receipt mode (got ${String(receipt.mode)})`);
  if (receipt.change !== change) errors.push(`Receipt change "${String(receipt.change)}" does not match "${change}"`);
  if (receipt.passed !== true || receipt.execution_verified !== true) {
    errors.push('Receipt does not confirm passed=true and execution_verified=true');
  }
  if (!isPlainObject(receipt.inputs)) {
    errors.push('Receipt is missing required inputs digest map');
  }

  const exec = isPlainObject(receipt.execution) ? receipt.execution : null;
  if (!exec) {
    errors.push('Receipt is missing execution record');
    return errors;
  }

  if (exec.version !== 1) errors.push(`Expected execution version 1 (got ${String(exec.version)})`);
  if (exec.outcome !== 'green') errors.push(`Execution outcome is "${String(exec.outcome)}", not "green"`);
  if (!Array.isArray(exec.reasons) || exec.reasons.length > 0) {
    errors.push('Execution receipt contains unresolved reasons or is missing reasons array');
  }
  if (!isPlainObject(exec.command) || exec.command.exit_code !== 0) {
    errors.push('Execution command exit_code must be 0');
  }

  if (!isPlainObject(exec.source)) {
    errors.push('Execution receipt is missing source binding');
  } else {
    if (typeof exec.source.head !== 'string' || !HEX_REV_RE.test(exec.source.head)) {
      errors.push('Execution source.head is missing or invalid');
    } else if (!HEX_REV_RE.test(checkedRevision)) {
      errors.push('Checked git revision is unavailable; cannot bind source.head');
    } else if (exec.source.head !== checkedRevision) {
      errors.push(`Execution source.head (${exec.source.head}) does not match checked revision (${checkedRevision})`);
    }
    if (typeof exec.source.diff_sha256 !== 'string' || !HEX64_RE.test(exec.source.diff_sha256)) {
      errors.push('Execution source.diff_sha256 is missing or invalid');
    }
    if (typeof exec.source.tree_sha256 !== 'string' || !HEX64_RE.test(exec.source.tree_sha256)) {
      errors.push('Execution source.tree_sha256 is missing or invalid');
    }
  }

  if (!isPlainObject(exec.runner) ||
      typeof exec.runner.entry !== 'string' || !exec.runner.entry ||
      typeof exec.runner.sha256 !== 'string' || !HEX64_RE.test(exec.runner.sha256) ||
      typeof exec.runner.version !== 'string' || !exec.runner.version ||
      typeof exec.runner.node_version !== 'string' || !exec.runner.node_version) {
    errors.push('Execution receipt is missing valid runner binding fields');
  }

  if (!isPlainObject(exec.tests) || Object.keys(exec.tests).length === 0) {
    errors.push('Execution receipt is missing test file hash bindings');
  } else {
    const base = existsSync(workdir) ? realpathSync(workdir) : resolve(workdir);
    for (const [testPath, expectedHash] of Object.entries(exec.tests)) {
      if (typeof expectedHash !== 'string' || !HEX64_RE.test(expectedHash)) {
        errors.push(`Invalid test hash binding for ${testPath}`);
        continue;
      }
      if (isAbsolute(testPath)) {
        errors.push(`Test path must be relative: ${testPath}`);
        continue;
      }
      try {
        const realTest = realpathSync(resolve(base, testPath));
        if (!isInside(base, realTest) || !statSync(realTest).isFile()) {
          errors.push(`Bound test path escapes repository or is not a file: ${testPath}`);
          continue;
        }
        const actualHash = sha256(readFileSync(realTest));
        if (actualHash !== expectedHash) {
          errors.push(`Bound test file changed after execution: ${testPath}`);
        }
      } catch {
        errors.push(`Bound test file is unreadable: ${testPath}`);
      }
    }
  }

  if (!Array.isArray(exec.selection) || exec.selection.length === 0) {
    errors.push('Execution receipt is missing required test selection');
  }

  if (!Array.isArray(exec.assertions) || exec.assertions.length === 0) {
    errors.push('Execution receipt is missing executed assertions');
  } else {
    for (const a of exec.assertions) {
      if (!isPlainObject(a) || a.status !== 'passed') {
        errors.push(`Assertion did not pass: ${isPlainObject(a) ? String(a.id) : '(invalid)'}`);
      } else if (a.evidence === 'method-pass') {
        errors.push(`Assertion ${String(a.id)} relies on method-pass only`);
      }
    }
  }

  if (typeof exec.report !== 'string' || exec.report.length === 0 ||
      typeof exec.report_sha256 !== 'string' || !HEX64_RE.test(exec.report_sha256)) {
    errors.push('Execution receipt is missing reporter payload or report_sha256');
  } else if (sha256(exec.report) !== exec.report_sha256) {
    errors.push('Execution report_sha256 does not match recorded reporter payload');
  }

  if (receipt.spec_source !== undefined) {
    const r = receipt.replay;
    if (!isPlainObject(r) || r.passed !== true ||
        typeof r.base_revision !== 'string' || !HEX_REV_RE.test(r.base_revision) ||
        !isPlainObject(r.setup) || !isPlainObject(r.setup.harness)) {
      errors.push('Lightweight spec_source receipt is missing a valid passing RED/GREEN replay');
    }
  }

  return errors;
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

  const receiptPath = join(changeDir, '.orca-verify.json');
  const beforeHash = existsSync(receiptPath) ? sha256(readFileSync(receiptPath)) : null;
  const startedAtMs = Date.now();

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
  result.seal = readEffectiveSealVerdict(changeDir);

  if (!existsSync(receiptPath)) {
    result.verdict = 'missing-evidence';
    result.failures.push('Missing verification receipt (.orca-verify.json) after running orca verify');
    return finish();
  }

  let receiptBytes;
  let receipt;
  try {
    receiptBytes = readFileSync(receiptPath);
    receipt = JSON.parse(receiptBytes.toString('utf8'));
  } catch {
    result.verdict = 'fail';
    result.execution_outcome = 'invalid-receipt';
    result.failures.push('Verification receipt (.orca-verify.json) is invalid JSON');
    return finish();
  }
  const afterHash = sha256(receiptBytes);

  if (!isPlainObject(receipt)) {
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

  const exec = isPlainObject(receipt.execution) ? receipt.execution : null;
  if (exec) {
    result.execution_outcome = typeof exec.outcome === 'string' ? exec.outcome : 'unknown';
    if (typeof exec.report_sha256 === 'string') result.evidence_refs.report_sha256 = exec.report_sha256;
    if (isPlainObject(exec.source)) {
      if (typeof exec.source.diff_sha256 === 'string') result.evidence_refs.diff_sha256 = exec.source.diff_sha256;
      if (typeof exec.source.tree_sha256 === 'string') result.evidence_refs.tree_sha256 = exec.source.tree_sha256;
    }
  }
  if (isPlainObject(receipt.spec_source)) {
    if (typeof receipt.spec_source.source === 'string') result.evidence_refs.spec_source = receipt.spec_source.source;
    if (typeof receipt.spec_source.sha256 === 'string') result.evidence_refs.spec_sha256 = receipt.spec_source.sha256;
  }
  if (isPlainObject(receipt.replay) && typeof receipt.replay.base_revision === 'string') {
    result.evidence_refs.replay_base = receipt.replay.base_revision;
  }

  if (Array.isArray(receipt.reasons)) {
    for (const r of receipt.reasons) {
      if (typeof r === 'string' && r.trim()) result.failures.push(r.trim());
    }
  }

  const validationErrors = validateFreshExecutableReceipt(workdir, change, checkedRevision, receipt, {
    beforeHash,
    afterHash,
    startedAtMs,
  });

  if (run.status === 0 && validationErrors.length === 0) {
    result.verdict = 'pass';
    result.exit_code = 0;
  } else {
    result.verdict = 'fail';
    if (beforeHash !== null && afterHash === beforeHash) {
      result.execution_outcome = 'stale-receipt';
    }
    for (const err of validationErrors) {
      if (!result.failures.includes(err)) result.failures.push(err);
    }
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
