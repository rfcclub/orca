import { z } from 'zod';
import { normalizeGateVerdict, REQUEST_REVIEWERS_NEXT_ACTION } from '../harness/types.js';

/**
 * Verdict routing and reviewer fan-out for `orca loop` (#17 slice 3).
 *
 * Every route is a kind of stop: a route only chooses what the loop hands back to the operator when a gate,
 * a join's suite or the attempt budget does not pass. No route can continue past a failing outcome, so the
 * table can never make the loop more permissive than the gates themselves.
 */
const route = z.enum(['human', 'review', 'hammerhead']);
export type Route = z.infer<typeof route>;
export const routesSchema = z.object({
  REVISE: route.optional(), REQUEST_REVIEWERS: route.optional(), BLOCK: route.optional(),
  attempts_exhausted: route.optional(), suite_failed: route.optional(),
}).strict();
export type Routes = z.infer<typeof routesSchema>;
export type RouteOutcome = keyof Routes;

/** Today's behaviour, unchanged when no table is configured. */
export const DEFAULT_ROUTES: Required<Routes> = {
  REVISE: 'human', REQUEST_REVIEWERS: 'human', BLOCK: 'human', attempts_exhausted: 'hammerhead', suite_failed: 'human',
};

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
export const reviewersSchema = z.array(z.object({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  command: z.string().min(1),
  /** `{diffFile}` is replaced by the path of the diff the gate reviews; `{task}` by the task id, or "change". */
  args: z.array(z.string()).refine(args => args.some(a => a.includes('{diffFile}')), 'reviewer args need {diffFile}'),
  env: z.array(envName).default([]),
}).strict()).max(8).refine(list => new Set(list.map(r => r.name)).size === list.length, 'reviewer names must be unique');
export type Reviewer = z.infer<typeof reviewersSchema>[number];

const SEVERITY: Readonly<Record<string, number>> = { PASS: 0, PASS_WITH_WARNINGS: 1, REVISE: 2, REQUEST_REVIEWERS: 3, BLOCK: 4 };
/** The most severe verdict; anything unknown counts as BLOCK, so a broken reviewer never lets a change through. */
const known = (verdict: string) => Object.hasOwn(SEVERITY, verdict);
export function mostSevere(verdicts: string[]): string {
  return verdicts.map(v => (known(normalizeGateVerdict(v)) ? normalizeGateVerdict(v) : 'BLOCK'))
    .reduce((worst, v) => (SEVERITY[v] > SEVERITY[worst] ? v : worst), 'PASS');
}

/** A reviewer's stdout must be one JSON object `{"verdict": ..., "summary"?: ...}`; anything else is a BLOCK. */
export function readReviewerVerdict(receipt: { exit_code: number | null; timed_out?: boolean; output_exceeded?: boolean; stdout: string; stderr: string }):
  { verdict: string; summary: string } {
  if (receipt.timed_out) return { verdict: 'BLOCK', summary: 'timed out' };
  if (receipt.output_exceeded) return { verdict: 'BLOCK', summary: 'output exceeded cap' };
  if (receipt.exit_code !== 0) return { verdict: 'BLOCK', summary: `exited ${receipt.exit_code}: ${receipt.stderr.trim().split('\n').slice(-2).join(' | ').slice(0, 300)}` };
  try {
    const parsed = z.object({ verdict: z.string(), summary: z.string().optional() }).passthrough().parse(JSON.parse(receipt.stdout));
    const verdict = normalizeGateVerdict(parsed.verdict);
    if (!known(verdict)) return { verdict: 'BLOCK', summary: `unknown verdict ${parsed.verdict.slice(0, 40)}` };
    return { verdict, summary: (parsed.summary ?? '').slice(0, 300) };
  } catch { return { verdict: 'BLOCK', summary: 'printed no {"verdict": ...} JSON' }; }
}

export interface RouteContext { name: string; dir: string; resumeCommand: string; task?: string; repro?: string; symptom?: string }
/** The stop a route hands back: the reason the operator reads and the command to run next. */
export function routeStop(routes: Routes | undefined, outcome: RouteOutcome, reason: string, ctx: RouteContext): { reason: string; next: string } {
  const chosen = routes?.[outcome] ?? DEFAULT_ROUTES[outcome];
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  if (chosen === 'review') return { reason: `${reason}. Next: ${REQUEST_REVIEWERS_NEXT_ACTION}`, next: ctx.resumeCommand };
  if (chosen === 'hammerhead') {
    const symptom = ctx.symptom ?? `${ctx.task ?? ctx.name}: ${reason}`;
    return { reason, next: `hammerhead-debug open --symptom ${quote(symptom)} --repro ${quote(ctx.repro ?? 'orca verify ' + quote(ctx.name))} --dir ${quote(ctx.dir)}` };
  }
  return { reason, next: ctx.resumeCommand };
}
