import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  appendFileSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

/**
 * Pure rollout decision rule:
 * - Only validated policy failures (verdict === 'fail' && failureKind === 'policy') become advisory in shadow mode.
 * - Execution errors, invalid/stale/incomplete evidence, and missing evidence ALWAYS fail closed (exit 1).
 */
export function decideActionOutcome(mode, verdict, failureKind) {
  const wouldBlock = verdict !== 'pass';
  const advisory = mode === 'shadow' && verdict === 'fail' && failureKind === 'policy';
  const actionExitCode = verdict === 'pass' || advisory ? 0 : 1;
  return { wouldBlock, advisory, actionExitCode };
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
      code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true, rule_ids: [], scope: 'change' };
    }
    for (const file of names.filter(f => f.endsWith('.json')).sort(compareVerdictFiles)) {
      let raw;
      try {
        raw = JSON.parse(readFileSync(join(verdictDir, file), 'utf8'));
      } catch {
        code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true, rule_ids: [], scope: 'change' };
        continue;
      }
      if (!isPlainObject(raw)) {
        code = { verdict: 'BLOCK', trust_score: 0, invalid_receipt: true, rule_ids: [], scope: 'change' };
        continue;
      }
      if (raw.kind === 'plan') continue;
      const normalized = typeof raw.verdict === 'string' ? normalizeGateVerdict(raw.verdict) : undefined;
      const known = normalized !== undefined && KNOWN_VERDICTS.has(normalized);
      const scope = typeof raw.task_id === 'string' && raw.task_id ? `task:${raw.task_id}` : 'change';
      const ruleIds = Array.isArray(raw.blocking_issues)
        ? [...new Set(raw.blocking_issues.map(i => (isPlainObject(i) && typeof i.rule_id === 'string' ? i.rule_id : '')).filter(Boolean))].sort()
        : [];
      const effective = known
        ? {
            verdict: normalized,
            ...(typeof raw.trust_score === 'number' ? { trust_score: raw.trust_score } : {}),
            scope,
            blocking_issues_count: Array.isArray(raw.blocking_issues) ? raw.blocking_issues.length : 0,
            rule_ids: ruleIds,
            invalid_receipt: false,
          }
        : {
            verdict: 'BLOCK',
            trust_score: 0,
            scope,
            blocking_issues_count: Array.isArray(raw.blocking_issues) ? raw.blocking_issues.length : 0,
            rule_ids: ruleIds,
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
    code = { verdict: 'BLOCK', trust_score: 0, scope: 'change', blocking_issues_count: 1, rule_ids: [], recheck_pending: true };
  }
  if (code && harnessUnwritable(changeDir)) {
    code = { verdict: 'BLOCK', trust_score: 0, scope: 'change', blocking_issues_count: 1, rule_ids: [], harness_unwritable: true };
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

/**
 * Resolves and imports Orca's canonical offline evidence validators from the installed
 * Orca package (never duplicating runner/method-pass/sourceBinding/reporter rules).
 */
async function loadOrcaValidators(orcaCmd, orcaCliEntry, explicitRoot) {
  const candidates = [];
  if (explicitRoot) candidates.push(resolve(explicitRoot));
  for (const entry of [orcaCliEntry, orcaCmd]) {
    if (!entry) continue;
    try {
      const real = realpathSync(entry);
      candidates.push(resolve(dirname(real), '..', '..'));
    } catch {
      // Ignore unresolvable candidate
    }
  }
  for (const pkgRoot of candidates) {
    const execPath = join(pkgRoot, 'dist', 'verify', 'execution.js');
    const compilePath = join(pkgRoot, 'dist', 'contract', 'compile.js');
    if (existsSync(execPath) && existsSync(compilePath)) {
      const execution = await import(pathToFileURL(execPath).href);
      const compile = await import(pathToFileURL(compilePath).href);
      if (typeof execution.validateExecutionReceipt === 'function' &&
          typeof execution.methodPassRefusal === 'function' &&
          typeof execution.sourceBinding === 'function' &&
          typeof execution.selectedFile === 'function' &&
          typeof execution.hashBytes === 'function' &&
          typeof compile.compileContract === 'function') {
        return {
          validateExecutionReceipt: execution.validateExecutionReceipt,
          methodPassRefusal: execution.methodPassRefusal,
          sourceBinding: execution.sourceBinding,
          selectedFile: execution.selectedFile,
          hashBytes: execution.hashBytes,
          compileContract: compile.compileContract,
        };
      }
    }
  }
  return null;
}

function checkFreshReceiptBindings(workdir, changeDir, change, checkedRevision, receipt, opts) {
  const errors = [];
  const { beforeHash, afterHash, startedAtMs, validators, expectOutcome } = opts;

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
  if (expectOutcome === 'green' && (receipt.passed !== true || receipt.execution_verified !== true)) {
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
  if (exec.outcome !== expectOutcome) errors.push(`Execution outcome is "${String(exec.outcome)}", expected "${expectOutcome}"`);
  if (!Array.isArray(exec.reasons) || exec.reasons.length > 0) {
    errors.push('Execution receipt contains unresolved reasons or is missing reasons array');
  }
  if (expectOutcome === 'green' && (!isPlainObject(exec.command) || exec.command.exit_code !== 0)) {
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
  }
  if (!Array.isArray(exec.selection) || exec.selection.length === 0) {
    errors.push('Execution receipt is missing required test selection');
  }
  if (!Array.isArray(exec.assertions) || exec.assertions.length === 0) {
    errors.push('Execution receipt is missing executed assertions');
  }
  if (typeof exec.report !== 'string' || exec.report.length === 0 ||
      typeof exec.report_sha256 !== 'string' || !HEX64_RE.test(exec.report_sha256)) {
    errors.push('Execution receipt is missing reporter payload or report_sha256');
  } else if (sha256(exec.report) !== exec.report_sha256) {
    errors.push('Execution report_sha256 does not match recorded reporter payload');
  }

  if (expectOutcome === 'green' && receipt.spec_source !== undefined) {
    const r = receipt.replay;
    if (!isPlainObject(r) || r.passed !== true ||
        typeof r.base_revision !== 'string' || !HEX_REV_RE.test(r.base_revision) ||
        !isPlainObject(r.setup) || !isPlainObject(r.setup.harness)) {
      errors.push('Lightweight spec_source receipt is missing a valid passing RED/GREEN replay');
    }
  }

  if (!validators) {
    errors.push('Canonical Orca evidence validators could not be loaded from the installed Orca package');
    return errors;
  }

  if (expectOutcome === 'green' && Array.isArray(exec.assertions)) {
    const refusal = validators.methodPassRefusal(workdir, exec);
    if (refusal) errors.push(refusal);
  }
  if (!validators.validateExecutionReceipt(workdir, exec)) {
    errors.push('Execution receipt failed canonical validateExecutionReceipt check (reporter, selection, property, or method-pass policy)');
  }

  try {
    const currentSource = validators.sourceBinding(workdir);
    if (JSON.stringify(currentSource) !== JSON.stringify(exec.source)) {
      errors.push('Execution source binding does not match current git sourceBinding');
    }
  } catch (err) {
    errors.push(`Cannot verify current git sourceBinding: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (isPlainObject(exec.tests)) {
    for (const [testPath, expectedHash] of Object.entries(exec.tests)) {
      if (typeof expectedHash !== 'string' || !HEX64_RE.test(expectedHash)) {
        errors.push(`Invalid test hash binding for ${testPath}`);
        continue;
      }
      try {
        const actualHash = validators.hashBytes(readFileSync(validators.selectedFile(workdir, testPath)));
        if (actualHash !== expectedHash) {
          errors.push(`Bound test file changed after execution: ${testPath}`);
        }
      } catch (err) {
        errors.push(`Bound test file unreadable (${testPath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const compiled = validators.compileContract(workdir, changeDir, change, { network: false });
  const unresolvedGithub = compiled.result.diagnostics.some(d => d.code === 'ORCA_SOURCE_UNRESOLVED');
  if (!unresolvedGithub) {
    if (compiled.blocking !== undefined) {
      errors.push(`Contract invalid: ${compiled.blocking}`);
    } else {
      if (JSON.stringify(compiled.result.inputs) !== JSON.stringify(receipt.inputs)) {
        errors.push('Receipt inputs do not match current contract inputs');
      }
      if (JSON.stringify(compiled.selection) !== JSON.stringify(exec.selection)) {
        errors.push('Execution selection does not match current contract selection');
      }
      if (compiled.result.spec_source && JSON.stringify(compiled.result.spec_source) !== JSON.stringify(receipt.spec_source)) {
        errors.push('Receipt spec_source does not match current approved spec_source');
      }
      if (!compiled.result.spec_source && receipt.spec_source) {
        errors.push('Approved spec_source was removed after execution');
      }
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
  const heading = result.mode === 'shadow'
    ? result.would_block
      ? `## Orca Verification [SHADOW · would-block]: \`${result.verdict}\``
      : `## Orca Verification [SHADOW]: \`${result.verdict}\``
    : `## Orca Verification: \`${result.verdict}\``;
  const lines = [
    heading,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Mode | \`${result.mode}\`${result.mode === 'shadow' ? ' (observation only; never satisfies required enforcement)' : ''} |`,
    `| Check identity | \`${result.check_identity}\` |`,
    `| Change | \`${result.change}\` |`,
    `| Checked revision | \`${result.checked_revision}\` |`,
    `| Verdict | \`${result.verdict}\` |`,
    `| Failure kind | \`${result.failure_kind}\` |`,
    `| Would block | \`${result.would_block}\` |`,
    `| Advisory | \`${result.advisory}\` |`,
    `| Execution outcome | \`${result.execution_outcome}\` |`,
    `| Seal gate verdict | \`${result.seal.verdict}\`${result.seal.scope ? ` (scope: \`${result.seal.scope}\`)` : ''} |`,
    `| Exit code | \`${result.exit_code}\` |`,
  ];
  if (result.rule_ids.length > 0) {
    lines.push(`| Rule IDs | ${result.rule_ids.map(r => `\`${r}\``).join(', ')} |`);
  }
  const refs = Object.entries(result.evidence_refs).filter(([, v]) => Boolean(v));
  if (refs.length > 0) {
    lines.push('', '### Evidence references');
    for (const [k, v] of refs) lines.push(`- \`${k}\`: \`${v}\``);
  }
  if (result.failures.length > 0) {
    lines.push('', '### Failures');
    for (const f of result.failures) lines.push(`- ${f}`);
  }
  if (result.mode === 'shadow') {
    if (result.advisory) {
      lines.push('', '> **SHADOW mode:** Validated policy failure emitted as a non-blocking advisory outcome. No canonical PASS receipt was minted and no phase was advanced.');
    } else if (result.verdict === 'pass') {
      lines.push('', '> **SHADOW mode:** Observed PASS without minting or modifying any canonical `.orca-verify.json` receipt or advancing phase.');
    } else {
      lines.push('', '> **SHADOW mode (fail-closed):** Execution error, invalid evidence, or missing evidence exited non-zero and was not converted into an advisory pass.');
    }
  }
  return lines.join('\n') + '\n';
}

function assertPathInsideShadow(shadowDir, relPath) {
  if (!relPath || isAbsolute(relPath) || relPath.startsWith('..')) {
    throw new Error(`Shadow workspace path escapes disposable copy: ${relPath}`);
  }
  const realShadow = realpathSync(shadowDir);
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  let cur = realShadow;
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    if (st.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = realpathSync(cur);
      } catch {
        throw new Error(`Shadow workspace path contains dangling symlink: ${relPath}`);
      }
      const relTarget = relative(realShadow, targetReal);
      if (relTarget.startsWith('..') || isAbsolute(relTarget)) {
        throw new Error(`Shadow workspace path escapes disposable copy via symlink: ${relPath}`);
      }
    }
  }
}

function createShadowWorkspace(workdir, tempRoot) {
  const shadowDir = mkdtempSync(join(tempRoot, 'orca-shadow-ws-'));
  const realWorkdir = realpathSync(workdir);
  try {
    for (const name of readdirSync(realWorkdir)) {
      const src = join(realWorkdir, name);
      const dst = join(shadowDir, name);
      if (name === 'node_modules') {
        const st = lstatSync(src);
        symlinkSync(st.isSymbolicLink() ? readlinkSync(src) : src, dst);
        continue;
      }
      cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    }
    return shadowDir;
  } catch (err) {
    rmSync(shadowDir, { recursive: true, force: true });
    throw err;
  }
}

export async function runCiVerifyAction(env = process.env) {
  const workdir = resolve(env.ORCA_WORKDIR || process.cwd());
  const change = (env.ORCA_CHANGE || '').trim();
  const base = (env.ORCA_BASE || '').trim();
  // Mode is read only from ORCA_MODE (never from repo files). Protect .github/workflows/ with CODEOWNERS / required workflows.
  const rawMode = (env.ORCA_MODE ?? '').trim();
  const modeValid = rawMode === '' || rawMode === 'enforce' || rawMode === 'shadow';
  const mode = rawMode === 'shadow' ? 'shadow' : 'enforce';
  const orcaCmd = (env.ORCA_CMD || '').trim();
  const orcaCliEntry = (env.ORCA_CLI_ENTRY || '').trim();
  const validatorRoot = (env.ORCA_VALIDATOR_ROOT || '').trim();
  const tempRoot = env.RUNNER_TEMP || tmpdir();
  const safeName = CHANGE_ID_RE.test(change) ? change : 'invalid-change';
  const resultPath = env.ORCA_RESULT_PATH
    ? resolve(env.ORCA_RESULT_PATH)
    : join(tempRoot, `orca-verify-${safeName}.json`);

  const checkedRevision = readCheckedRevision(workdir);
  const result = {
    schema_version: 1,
    mode,
    check_identity: `orca-verify:${mode}`,
    change,
    checked_revision: checkedRevision,
    verdict: 'error',
    failure_kind: 'execution-error',
    would_block: true,
    advisory: false,
    execution_outcome: 'not-run',
    exit_code: 1,
    action_exit_code: 1,
    rule_ids: [],
    evidence_refs: {},
    seal: { status: 'none', verdict: 'none' },
    failures: [],
  };

  const finish = () => {
    result.rule_ids = Array.isArray(result.seal.rule_ids) ? [...result.seal.rule_ids] : [];
    const decision = decideActionOutcome(result.mode, result.verdict, result.failure_kind);
    result.would_block = decision.wouldBlock;
    result.advisory = decision.advisory;
    result.action_exit_code = decision.actionExitCode;

    const safeOut = assertSafeResultPath(workdir, resultPath);
    mkdirSync(dirname(safeOut), { recursive: true });
    writeFileSync(safeOut, JSON.stringify(result, null, 2) + '\n', 'utf8');
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, renderSummary(result), 'utf8');
    }
    writeGithubOutput(env.GITHUB_OUTPUT, {
      verdict: result.verdict,
      mode: result.mode,
      'failure-kind': result.failure_kind,
      'would-block': String(result.would_block),
      advisory: String(result.advisory),
      'check-identity': result.check_identity,
      'result-path': safeOut,
      'checked-revision': result.checked_revision,
      change: result.change,
      'seal-verdict': result.seal.verdict,
    });
    return { exitCode: decision.actionExitCode, result, resultPath: safeOut };
  };

  if (!modeValid) {
    result.verdict = 'error';
    result.failure_kind = 'execution-error';
    result.failures.push(`Invalid ORCA_MODE: "${rawMode}" (expected "enforce" or "shadow")`);
    return finish();
  }
  if (!change || !CHANGE_ID_RE.test(change)) {
    result.verdict = 'error';
    result.failure_kind = 'execution-error';
    result.failures.push(`Invalid change ID: "${change}" (expected [A-Za-z0-9][A-Za-z0-9._-]*)`);
    return finish();
  }
  if (base && (base.startsWith('-') || !BASE_REF_RE.test(base))) {
    result.verdict = 'error';
    result.failure_kind = 'execution-error';
    result.failures.push(`Invalid base ref: "${base}"`);
    return finish();
  }
  if (!orcaCmd) {
    result.verdict = 'error';
    result.failure_kind = 'execution-error';
    result.failures.push('ORCA_CMD is required');
    return finish();
  }

  const workspaceDir = findWorkspaceDir(workdir);
  const changeDir = join(workspaceDir, 'changes', change);
  if (!existsSync(changeDir) || !statSync(changeDir).isDirectory()) {
    result.verdict = 'missing-evidence';
    result.failure_kind = 'missing-evidence';
    result.failures.push(`Change directory not found: ${relative(workdir, changeDir)}`);
    return finish();
  }

  const origReceiptPath = join(changeDir, '.orca-verify.json');
  const priorReceiptBytes = existsSync(origReceiptPath) ? readFileSync(origReceiptPath) : null;
  const beforeHash = priorReceiptBytes ? sha256(priorReceiptBytes) : null;
  const startedAtMs = Date.now();

  result.seal = readEffectiveSealVerdict(changeDir);

  const cmdArgs = [];
  if (orcaCliEntry) cmdArgs.push(orcaCliEntry);
  cmdArgs.push('verify', change);
  if (base) cmdArgs.push('--base', base);

  let shadowDir = null;
  let execRoot = workdir;
  let execChangeDir = changeDir;
  let execReceiptPath = origReceiptPath;
  let run;
  let receiptBytes = null;
  let afterHash = null;
  let validators = null;
  let greenErrors = [];
  let redErrors = [];
  let parsedReceipt = null;
  let receiptReadError = null;
  try {
    if (mode === 'shadow') {
      // Never write canonical receipts to the original workspace in shadow mode, not even transiently.
      const relChange = relative(workdir, changeDir);
      shadowDir = createShadowWorkspace(workdir, tempRoot);
      assertPathInsideShadow(shadowDir, relChange);
      assertPathInsideShadow(shadowDir, join(relChange, '.orca-verify.json'));
      assertPathInsideShadow(shadowDir, join(relChange, 'phase.json'));
      assertPathInsideShadow(shadowDir, join(relChange, '.harness'));
      execRoot = shadowDir;
      execChangeDir = join(shadowDir, relChange);
      execReceiptPath = join(execChangeDir, '.orca-verify.json');
    }
    run = spawnSync(orcaCmd, cmdArgs, {
      cwd: execRoot,
      encoding: 'utf8',
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (!run.error && existsSync(execReceiptPath)) {
      receiptBytes = readFileSync(execReceiptPath);
      afterHash = sha256(receiptBytes);
      try {
        parsedReceipt = JSON.parse(receiptBytes.toString('utf8'));
      } catch (e) {
        receiptReadError = e;
      }
      if (isPlainObject(parsedReceipt) && parsedReceipt.mode !== 'coverage-only') {
        validators = await loadOrcaValidators(orcaCmd, orcaCliEntry, validatorRoot);
        greenErrors = checkFreshReceiptBindings(execRoot, execChangeDir, change, checkedRevision, parsedReceipt, {
          beforeHash,
          afterHash,
          startedAtMs,
          validators,
          expectOutcome: 'green',
        });
        const execObj = isPlainObject(parsedReceipt.execution) ? parsedReceipt.execution : null;
        if (execObj?.outcome === 'red') {
          redErrors = checkFreshReceiptBindings(execRoot, execChangeDir, change, checkedRevision, parsedReceipt, {
            beforeHash,
            afterHash,
            startedAtMs,
            validators,
            expectOutcome: 'red',
          });
        }
      }
    }
  } catch (err) {
    result.verdict = 'error';
    result.failure_kind = 'execution-error';
    result.failures.push(`Shadow workspace isolation failed: ${(err instanceof Error ? err.message : String(err))}`);
    return finish();
  } finally {
    if (shadowDir) {
      rmSync(shadowDir, { recursive: true, force: true });
    }
  }

  if (run.error) {
    result.verdict = 'error';
    result.failure_kind = 'execution-error';
    result.failures.push(`Failed to execute Orca runner: ${run.error.message}`);
    return finish();
  }

  result.exit_code = typeof run.status === 'number' ? run.status : 1;
  result.seal = readEffectiveSealVerdict(changeDir);

  if (receiptBytes === null) {
    result.verdict = 'missing-evidence';
    result.failure_kind = 'missing-evidence';
    result.failures.push('Missing verification receipt (.orca-verify.json) after running orca verify');
    return finish();
  }

  if (receiptReadError) {
    result.verdict = 'fail';
    result.failure_kind = 'evidence-invalid';
    result.execution_outcome = 'invalid-receipt';
    result.failures.push('Verification receipt (.orca-verify.json) is invalid JSON');
    return finish();
  }

  const receipt = parsedReceipt;
  if (!isPlainObject(receipt)) {
    result.verdict = 'fail';
    result.failure_kind = 'evidence-invalid';
    result.execution_outcome = 'invalid-receipt';
    result.failures.push('Verification receipt (.orca-verify.json) root must be an object');
    return finish();
  }

  if (receipt.mode === 'coverage-only') {
    result.verdict = 'fail';
    result.failure_kind = 'evidence-invalid';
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

  if (run.signal === null && run.status === 0 && greenErrors.length === 0) {
    result.verdict = 'pass';
    result.failure_kind = 'none';
    result.exit_code = 0;
    return finish();
  }

  // Otherwise fail. Classify strictly so shadow mode ONLY makes validated policy failures advisory.
  result.verdict = 'fail';
  if (run.signal !== null || (run.status !== 0 && run.status !== 1)) {
    result.failure_kind = 'execution-error';
  } else if (beforeHash !== null && afterHash === beforeHash) {
    result.failure_kind = 'evidence-invalid';
    result.execution_outcome = 'stale-receipt';
  } else if (run.status === 1 && exec?.outcome === 'red') {
    result.failure_kind = redErrors.length === 0 ? 'policy' : 'evidence-invalid';
    for (const err of redErrors) {
      if (!result.failures.includes(err)) result.failures.push(err);
    }
  } else if (exec?.outcome === 'inconclusive' || exec === null) {
    result.failure_kind = 'execution-error';
  } else {
    result.failure_kind = 'evidence-invalid';
  }

  for (const err of greenErrors) {
    if (!result.failures.includes(err)) result.failures.push(err);
  }
  if (result.failures.length === 0) {
    result.failures.push(`Executable verification did not establish GREEN (exit=${result.exit_code}, mode=${String(receipt.mode)}, outcome=${result.execution_outcome})`);
  }

  return finish();
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  runCiVerifyAction(process.env)
    .then((out) => {
      process.exitCode = out.exitCode;
    })
    .catch((err) => {
      console.error(`orca verify action failed: ${(err instanceof Error ? err.message : String(err))}`);
      process.exitCode = 1;
    });
}
