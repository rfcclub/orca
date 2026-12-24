#!/usr/bin/env node

import { cmdInit } from './commands/init.js';
import { cmdIntent } from './commands/intent.js';
import { cmdPhase } from './commands/phase.js';
import { cmdSpec } from './commands/spec.js';
import { cmdDesign } from './commands/design.js';
import { cmdPlan } from './commands/plan.js';
import { cmdVerify } from './commands/verify.js';
import { cmdArchive } from './commands/archive.js';
import { cmdStatus } from './commands/status.js';
import { cmdAdapt } from './commands/adapt.js';
import { cmdPublish } from './commands/publish.js';
import { cmdShow } from './commands/show.js';
import { cmdSelfCheck } from './commands/self-check.js';
import { cmdGateCode } from './commands/gate-code.js';
import { cmdGatePlan } from './commands/gate-plan.js';
import { cmdCraft } from './commands/craft.js';
import { cmdGatePipeline } from './commands/gate-pipeline.js';
import { cmdLearn } from './commands/learn.js';
import { cmdPlanJson } from './commands/plan-json.js';
import { cmdTask } from './commands/task.js';
import { cmdIssue } from './commands/issue.js';
import { cmdPr } from './commands/pr.js';
import { cmdGha } from './commands/gha.js';
import { cmdCheckOutcomes } from './commands/check-outcomes.js';
import { cmdReviewOutcome } from './commands/review-outcome.js';
import { cmdPropertyProbe } from './commands/property-probe.js';
import { cmdLoop, cmdLoopWatch } from './commands/loop.js';
import { readFileSync } from 'node:fs';
import { getChangeDir } from './utils.js';
import { cmdCheckContract } from './commands/check-contract.js';
import { cmdReport } from './commands/report.js';
import { cmdCheck } from './commands/check.js';
import { cmdVerifyReceipt } from './commands/verify-receipt.js';
import { resolveSpecSource } from '../verify/spec-source.js';

const command = process.argv[2];
const args = process.argv.slice(3);

const KNOWN_COMMANDS = new Set([
  'loop', 'loop-watch', 'init', 'intent', 'phase', 'spec', 'design', 'plan', 'verify',
  'check-contract', 'report', 'verify-receipt', 'spec-digest', 'record-red', 'property-probe',
  'check-outcomes', 'review-outcome', 'archive', 'publish', 'show', 'status', 'adapt',
  'self-check', 'gate-code', 'check', 'gate-plan', 'craft', 'gate-pipeline', 'learn',
  'plan-json', 'task', 'issue', 'pr', 'gha', 'version',
]);

const NESTED_SUBCOMMANDS = new Set(['phase', 'plan-json', 'task', 'issue', 'pr', 'gha']);

function wantsHelp(cmd: string, argv: string[]): boolean {
  if (argv[0] === '--help' || argv[0] === '-h') return true;
  return NESTED_SUBCOMMANDS.has(cmd) &&
    Boolean(argv[0]) &&
    !argv[0].startsWith('-') &&
    (argv[1] === '--help' || argv[1] === '-h');
}

async function main() {
if (command && KNOWN_COMMANDS.has(command) && wantsHelp(command, args)) {
  printHelp();
  return;
}
switch (command) {
  case 'loop':
    if (!args[0] || args[0].startsWith('--')) throw new Error('Usage: orca loop <name> [--config loop.config.json]');
    await cmdLoop(args[0], args.slice(1));
    break;
  case 'loop-watch':
    await cmdLoopWatch(args);
    break;
  case 'init':
    cmdInit();
    break;
  case 'intent':
    if (!args[0] || args[0].startsWith('--')) { console.error('Usage: orca intent <name> [--phase-json]'); process.exit(1); }
    cmdIntent(args[0], { phaseJson: args.includes('--phase-json') });
    break;
  case 'phase':
    cmdPhase(args);
    break;
  case 'spec':
    if (!args[0]) { console.error('Usage: orca spec <name>'); process.exit(1); }
    cmdSpec(args[0]);
    break;
  case 'design':
    if (!args[0]) { console.error('Usage: orca design <name>'); process.exit(1); }
    cmdDesign(args[0]);
    break;
  case 'plan':
    if (!args[0]) { console.error('Usage: orca plan <name>'); process.exit(1); }
    cmdPlan(args[0]);
    break;
  case 'verify':
    cmdVerify(args[0]?.startsWith('--') ? undefined : args[0], {
      skip: args.includes('--skip-state-check'), coverageOnly: args.includes('--coverage-only'),
      base: argumentValue(args, '--base'),
      harness: argumentValue(args, '--harness')?.split(',').map(s => s.trim()).filter(Boolean),
      runnerOutput: args.includes('--runner-output'),
    });
    break;
  case 'check-contract':
    if (!args[0] || args[0].startsWith('--')) {
      console.error('Usage: orca check-contract <name> [--json] [--resolve-github]');
      process.exit(1);
    }
    process.exitCode = cmdCheckContract(args[0], { json: args.includes('--json'), resolveGithub: args.includes('--resolve-github') });
    break;
  case 'report': {
    if (!args[0] || args[0].startsWith('-')) {
      console.error('Usage: orca report <name> [--out <file>]');
      process.exit(1);
    }
    const out = args.includes('--out') ? argumentValue(args, '--out') : undefined;
    if (args.includes('--out') && !out) {
      console.error('Usage: orca report <name> [--out <file>]');
      process.exit(1);
    }
    process.exitCode = cmdReport(args[0], { out });
    break;
  }
  case 'verify-receipt': {
    const expectation = args.includes('--expect') ? argumentValue(args, '--expect') : undefined;
    if (!args[0] || args[0].startsWith('--') || !expectation) {
      console.error('Usage: orca verify-receipt <receipt.json> --expect <expectation.json> [--replay-policy <policy.json>] [--json]');
      process.exit(1);
    }
    process.exitCode = await cmdVerifyReceipt(args[0], expectation, {
      json: args.includes('--json'),
      replayPolicy: args.includes('--replay-policy') ? argumentValue(args, '--replay-policy') : undefined,
    });
    break;
  }
  case 'spec-digest': {
    if (args.length !== 2 || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(args[0])) {
      console.error('Usage: orca spec-digest <name> <local:spec.md | github:owner/repo#number>');
      process.exit(1);
    }
    try {
      const { source, sha256 } = resolveSpecSource(getChangeDir(args[0]), args[1]);
      console.log(`Spec Source: ${source}\nSpec SHA-256: ${sha256}`);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
    break;
  }
  case 'record-red':
    if (!args[0]) { console.error('Usage: orca record-red <name>'); process.exit(1); }
    cmdVerify(args[0], { expected: 'red' });
    break;
  case 'property-probe':
    if (!args[0] || !argumentValue(args, '--property')) {
      console.error('Usage: orca property-probe <name> --property <id> [--mutation <json>] [--equivalence <review.json>]');
      process.exit(1);
    }
    cmdPropertyProbe(args[0], { property: argumentValue(args, '--property')!,
      mutation: argumentValue(args, '--mutation'), equivalence: argumentValue(args, '--equivalence') });
    break;
  case 'check-outcomes':
    if (!args[0]) { console.error('Usage: orca check-outcomes <name> [--online | --local-review]'); process.exit(1); }
    await cmdCheckOutcomes(args[0], { online: args.includes('--online'), localReview: args.includes('--local-review') });
    break;
  case 'review-outcome':
    if (!args[0]) { console.error('Usage: orca review-outcome <name> --stage <id> --digest <sha256> --reviewer <id> --key <path>'); process.exit(1); }
    await cmdReviewOutcome(args[0], args.slice(1));
    break;
  case 'archive':
    if (!args[0]) { console.error('Usage: orca archive <name> [--force --reason="..."]'); process.exit(1); }
    const force = process.argv.includes('--force');
    const reasonIdx = process.argv.indexOf('--reason');
    const reason = reasonIdx >= 0 ? process.argv[reasonIdx + 1] : '';
    cmdArchive(args[0], { force, reason });
    break;
  case 'publish':
    const dryRun = process.argv.includes('--dry-run');
    cmdPublish({ dryRun });
    break;
  case 'show':
    cmdShow(args[0] || undefined);
    break;
  case 'status':
    await cmdStatus();
    break;
  case 'adapt':
    if (!args[0]) { console.error('Usage: orca adapt <tool> (claude-code | codex)'); process.exit(1); }
    cmdAdapt(args[0]);
    break;
  case 'self-check':
    if (!args[0]) { console.error('Usage: orca self-check <name>'); process.exit(1); }
    cmdSelfCheck(args[0]);
    break;
  case 'gate-code':
    if (!args[0]) { console.error('Usage: orca gate-code <name> [--skip-state-check] [--llm [provider]] [--formal <off|auto|required>]'); process.exit(1); }
    {
      const llmIdx = args.indexOf('--llm')
      const llm = llmIdx >= 0 ? (args[llmIdx + 1] && !args[llmIdx + 1].startsWith('-') ? args[llmIdx + 1] : '') : undefined
      const formalRaw = argumentValue(args, '--formal')
      if (formalRaw !== undefined && formalRaw !== 'off' && formalRaw !== 'auto' && formalRaw !== 'required') {
        console.error(`Invalid --formal mode "${formalRaw}" (expected off, auto, or required)`)
        process.exit(1)
      }
      await cmdGateCode(args[0], { skip: process.argv.includes('--skip-state-check'), llm, formal: formalRaw as ('off' | 'auto' | 'required' | undefined) })
    }
    break;
  case 'check':
    process.exitCode = await cmdCheck(args);
    break;
  case 'gate-plan':
    if (!args[0]) {
      console.error('Usage: orca gate-plan <name|plan.json> [--plan-format forge] [--parent-plan <file>] [--json] [--llm [provider]]');
      process.exit(1);
    }
    {
      const llmIdx = args.indexOf('--llm')
      const llm = llmIdx >= 0 ? (args[llmIdx + 1] && !args[llmIdx + 1].startsWith('-') ? args[llmIdx + 1] : '') : undefined
      const fmtIdx = args.indexOf('--plan-format')
      const parentIdx = args.indexOf('--parent-plan')
      if (fmtIdx >= 0 && (!args[fmtIdx + 1] || args[fmtIdx + 1].startsWith('-'))) {
        console.error('Missing value for --plan-format (expected "forge").')
        process.exit(2)
      }
      if (parentIdx >= 0 && (!args[parentIdx + 1] || args[parentIdx + 1].startsWith('-'))) {
        console.error('Missing value for --parent-plan <file>.')
        process.exit(2)
      }
      const planFormat = fmtIdx >= 0 ? args[fmtIdx + 1] : undefined
      const parentPlan = parentIdx >= 0 ? args[parentIdx + 1] : undefined
      const json = args.includes('--json')
      await cmdGatePlan(args[0], { llm, planFormat, parentPlan, json })
    }
    break;
  case 'craft':
    if (!args[0]) { console.error('Usage: orca craft <name>'); process.exit(1); }
    cmdCraft(args[0]);
    break;
  case 'gate-pipeline':
    cmdGatePipeline();
    break;
  case 'learn':
    if (!args[0]) { console.error('Usage: orca learn <name>'); process.exit(1); }
    cmdLearn(args[0]);
    break;
  case 'plan-json':
    if (!args[0] || !args[1]) { console.error('Usage: orca plan-json <init|add|start|complete|finish|show> <name> [options]'); process.exit(1); }
    await cmdPlanJson(args[0], args[1], args.slice(2));
    break;
  case 'task':
    await cmdTask(args);
    break;
  case 'issue':
    await cmdIssue(args);
    break;
  case 'pr':
    await cmdPr(args);
    break;
  case 'gha':
    await cmdGha(args[0]);
    break;
  case 'help':
  case '--help':
  case '-h':
    printHelp();
    break;
  case 'version':
  case '--version':
  case '-v':
    // Orca's own package.json (package root from dist/cli/), not the working directory's.
    console.log(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);
    break;
  default:
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
}
}

main().catch(err => { console.error(err); process.exit(1); });

function printHelp(): void {
  console.log(`
Orca — Harness Engineering Framework

Usage: orca <command> [options]

Workflow commands:
  init                    Scaffold orca/ directory
  intent <name> [--phase-json]
                          Create an intent artifact (problem, outcome, non-goals);
                          --phase-json also creates phase.json (phase enforcement on)
  phase init <name>       Create phase.json for a change: turns phase enforcement on
                          (a change without phase.json runs in degraded mode)
  spec-digest <name> <src>
                          Lightweight workflow: show binding for local:spec.md
                          or github:owner/repo#number; approval remains human
                          Standard spec/design/plan workflow stays the default
  spec <name>             Create a new change with proposal + spec
  design <name>           Add design.md to existing change
  plan <name>             Add tasks.md to existing change
  show [name]             Show change details (all changes if no name)
  verify [name]           Execute configured runner for required assertion mappings
                          --coverage-only: historical bookkeeping, never execution proof
                          --base <commit> [--harness tests/helper.ts,vitest.config.ts]
                          Replay identical regression tests at base and current source
                          --runner-output: on failure, print the end of the runner's console (never saved)
  check-contract <name>   Read-only: list the change's obligations and every spec/mapping problem
                          [--json] [--resolve-github]; runs no tests and writes nothing
  report <name>           Read-only: render a standalone offline HTML verification report
                          [--out <file>] (defaults to orca/changes/<name>/report.html)
  verify-receipt <file>   Read-only: check a Seal agent-execution receipt against a trusted
                          expectation (--expect <expectation.json>) [--json]; exit 0 only if VERIFIED
                          --replay-policy <policy.json>: re-judge the recorded actions (audit only)
  record-red <name>       Record genuine assertion-failure RED with input bindings
  property-probe <name>   Record isolated mutation outcome (--property, --mutation)
                          --equivalence <review.json>: operator-signed equivalence review
  check-outcomes <name>   Check outcome evidence [--local-review | --online]
  review-outcome <name>   Sign local review (--stage, --digest, --reviewer, --key)
  archive <name>          Archive verified change

Harness commands:
  loop <name>            Drive an approved plan through bounded Pilotfish, gates and verify
                          --config <json> --max-tasks --max-attempts --wall-ms
                          --token-budget --max-tokens (driver-enforced per-attempt cap)
                          --parallel N runs up to N ready tasks of a graph plan at once
  loop-watch             Poll local ready files (--once | --max-polls, --interval-ms)
                          --max-changes defaults to 1; same loop options apply
  self-check <name>       Scaffold self-check.md (claims, evidence, limitations)
  gate-plan <name|plan>   Run SEAL plan review (openspec change folder, or --plan-format forge [--parent-plan <file>] [--json])
  gate-code <name>        Run SEAL gate on current diff [--skip-state-check] [--llm [provider]] [--formal <off|auto|required>]
  check                   Zero-folder issue-pr gate matching live PR workflows (base/HEAD diff, tests, gdp-wired, Seal)
                          [--issue owner/repo#n | --spec file] [--base ref] [--test-cmd "..."] [--build-cmd "..."]
                          [--profile auto|helium|neon|carbon] [--sisters-only] [--actor name] [--require-isolation]
                          [--formal auto|required|off] [--receipt file] [--json]
  craft <name>            Show craft review verdict (maintainability)
  gate-pipeline           Aggregate all change verdicts → SHIP/HOLD/REQUEST_REVIEWERS
  learn <name>            Extract lessons from gate history
  plan-json <action> <name> [options]
                          Weak-model task list, nested inside phase.json's apply phase
                          (enforced only for a change with phase.json: orca phase init <name>)
                          (init|add|start|red|complete|finish|show)
                          init:     --trace <INTENT-ID> --resolved-by <name> [--dag]
                          add:      --id --behavior --acceptance --files --test [--assertion] [--consumes]
                                    [--depends-on T1,T2?] [--optional]  (graph plans; T2? accepts a skip)
                          start/red:<task-id> [--skip-state-check] (requires executed assertion RED)
                          complete: <task-id> [--debug-session --debug-cycle --root-cause] [--escalated]
                          finish:   closes phase.json's "apply" phase once all tasks are complete
                          show:     (no options)
  task skip <name> <task-id> --reason "..."
                          Skip a pending optional task in a graph plan (docs/task-graph.md)

Optional GitHub issue commands (local intent.md works without GitHub):
  issue classify <n>      Check an issue's sections against its bug/enhancement shape
  issue draft <n> [--post]  Draft missing sections as tagged lines (needs drafting.provider)
  issue open <n> --name <change>
                          Create the change folder from an approved issue
  issue create --from-change <name> --shape <bug|enhancement> [--title <t>] [--dry-run] [--public-cleaning=on|off]
                          Create one issue from a change's intent.md (once; never approved; private text cleaned)
  issue claim <n>         Claim an approved, unowned issue for the gh login (owner:<login>, status:in-development)
  issue status <n> <in-development|pr-open|needs-human|done> [--question <q>]
                          Move a claimed issue; needs-human posts the question and only a human reviewer moves it back
  issue release <n>       Human reviewer frees a stale claim
  issue init --reviewer <login> [--agent <login>] [--force]
                          Set up a repo: orca labels, workflow, openspec/actors.yaml
  gha run                 GitHub Action entry point (reads the event payload; sets labels/comments)

PR commands (GitHub App as the authoring identity):
  pr create --repo owner/name --head branch --title <t> [--body <b>] [--base <branch>] [--issue <n>]
                          Create a pull request as the github-app App installation
  pr token [--repo owner/name]
                          Print a short-lived installation token (for gh/GIT_AUTH)

Other:
  publish [--dry-run]     Publish current version to npm
  status                  Show current changes + coverage
  adapt <tool>            Show adapter instructions (claude-code | codex)
  help                    Show this help
  version                 Print the installed Orca version (also --version, -v)
`);
}

function argumentValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}
