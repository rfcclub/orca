import type { GitHubPort } from './github.js';
import { APPROVED_LABEL, loadActors } from './approve-flow.js';
import { decideApproval, kindOf } from './approval.js';
import type { Actors, LabelEvent } from './types.js';

/**
 * What happens to an approved issue after approval, kept on the issue as labels (no other store):
 * one `owner:<login>` label for the agent that carries it, and at most one `status:*` label.
 *
 *   approved (orca:approved, no owner) -> claimed (owner + status:in-development)
 *   -> status:pr-open -> status:done, with status:needs-human possible at any point.
 *
 * An issue without a status label (created before this existed) is simply "approved" or "not approved".
 */
export const OWNER_PREFIX = 'owner:';
export const STATUSES = ['in-development', 'pr-open', 'needs-human', 'done'] as const;
export type IssueStatus = typeof STATUSES[number];
export const statusLabel = (s: IssueStatus) => `status:${s}`;
export const STATUS_LABELS = STATUSES.map(statusLabel);
/** The workflow account that adds orca:approved after the approve button is ticked. */
export const DEFAULT_BOT_LOGIN = 'github-actions[bot]';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ownersOf = (labels: string[]) => labels.filter(l => l.startsWith(OWNER_PREFIX)).map(l => l.slice(OWNER_PREFIX.length));

export type ClaimResult =
  | { claimed: true; status: IssueStatus | null }
  | { claimed: false; reason: 'not-approved' | 'approval-not-trusted' | 'taken' | 'retry'; owner?: string; detail: string };

/** Who added the label as it is now: the latest event for it must be `labeled`, or nobody is known. */
function lastLabeler(events: LabelEvent[], label: string): string | undefined {
  const last = [...events].reverse().find(e => e.label === label);
  return last?.action === 'labeled' ? last.actor : undefined;
}

/**
 * Among the owner labels on the issue now, the one whose current claim began first. A label's current
 * claim is its latest `labeled` event; an older one belongs to an earlier claim that was released.
 * When the events do not yet show a current claim for every present label (they can lag the labels),
 * no owner can be established and the result is undefined, so the caller fails closed.
 */
export function currentOwnerLabel(events: LabelEvent[], present: string[]): string | undefined {
  const start = new Map<string, number>();
  for (const label of present) {
    const last = events.map((e, i) => ({ e, i })).filter(({ e }) => e.label === label).at(-1);
    if (!last || last.e.action !== 'labeled') return undefined;
    start.set(label, last.i);
  }
  return [...start].sort((a, b) => a[1] - b[1])[0]?.[0];
}

/**
 * The approval counts only when the account that added orca:approved could approve it: the
 * approval workflow, or a reviewer who passes the same role and four-eyes rules as the button.
 * The claiming agent never counts, so a hand-added label cannot turn into a claim.
 */
function approvalTrusted(events: LabelEvent[], actors: Actors, author: string, agent: string, botLogin: string): string | null {
  const actor = lastLabeler(events, APPROVED_LABEL);
  if (!actor) return 'the label events do not show who added the current orca:approved (they can lag); retry later';
  if (same(actor, agent)) return `orca:approved was added by @${actor}, the agent that is claiming`;
  if (same(actor, botLogin)) return null;
  const decision = decideApproval({ approver: actor, authors: [author, agent], actors });
  return decision.ok ? null : `orca:approved was added by @${actor}, who cannot approve this issue (${decision.reason})`;
}

const LABEL_COLOR = 'ededed';

/** Puts exactly one status label on the issue; the others are removed. */
async function replaceStatus(port: GitHubPort, number: number, labels: string[], status: IssueStatus): Promise<void> {
  const target = statusLabel(status);
  for (const l of labels) if (STATUS_LABELS.includes(l) && l !== target) await port.removeLabel(number, l);
  if (!labels.includes(target)) {
    // a repository set up before status labels existed does not have them yet
    await port.ensureLabel(target, LABEL_COLOR, 'managed by orca');
    await port.addLabel(number, target);
  }
}

/**
 * Claims an approved, unowned issue for `agent`. GitHub has no conditional label write, so the claim
 * is add-then-check: after adding its owner label the agent reads the label events, and among owner
 * labels still on the issue the one whose current claim began first wins. Every racing agent reads
 * the same order, so exactly one keeps its label; the others remove theirs and are told the issue is
 * taken. When the order cannot be read yet, the agent removes its label and is told to retry.
 *
 * Claiming again an issue the agent already owns is allowed (a claim that stopped half way can be
 * finished), but goes through the same approval check and owner arbitration as a first claim.
 */
export async function claimIssue(input: { port: GitHubPort; number: number; agent: string; botLogin?: string }): Promise<ClaimResult> {
  const { port, number, agent } = input;
  const issue = await port.getIssue(number);
  if (!issue.labels.includes(APPROVED_LABEL)) {
    return { claimed: false, reason: 'not-approved', detail: `#${number} has no ${APPROVED_LABEL}; only an approved issue can be claimed` };
  }
  const current = ownersOf(issue.labels);
  const owned = current.some(o => same(o, agent));
  if (current.length && !owned) {
    return { claimed: false, reason: 'taken', owner: current[0], detail: `#${number} is already claimed by ${current[0]}` };
  }
  const why = approvalTrusted(await port.listLabelEvents(number), await loadActors(port), issue.author, agent, input.botLogin ?? DEFAULT_BOT_LOGIN);
  if (why) return { claimed: false, reason: 'approval-not-trusted', detail: `#${number}: ${why}` };

  const mine = issue.labels.find(l => l.startsWith(OWNER_PREFIX) && same(l.slice(OWNER_PREFIX.length), agent)) ?? `${OWNER_PREFIX}${agent}`;
  if (!owned) {
    // a per-agent label does not exist until its first claim
    await port.ensureLabel(mine, LABEL_COLOR, `claimed by ${agent} (managed by orca)`);
    await port.addLabel(number, mine);
  }

  const after = await port.getIssue(number);
  const present = after.labels.filter(l => l.startsWith(OWNER_PREFIX));
  if (present.length > 1 || !present.includes(mine)) {
    // our label already gone means the winner took it back for us; with one owner left, that is the winner
    const winner = present.includes(mine) ? currentOwnerLabel(await port.listLabelEvents(number), present)
      : present.length === 1 ? present[0] : undefined;
    if (winner !== mine) {
      if (present.includes(mine)) await port.removeLabel(number, mine);
      if (!winner) {
        return { claimed: false, reason: 'retry', detail: `#${number}: another claim is in progress and its order is not visible yet; retry the claim` };
      }
      const owner = winner.slice(OWNER_PREFIX.length);
      return { claimed: false, reason: 'taken', owner, detail: `#${number} was claimed by ${owner} first` };
    }
    // the winner leaves exactly one owner: a rival that lost but stopped before taking its label back
    for (const other of present) if (other !== mine) await port.removeLabel(number, other);
  }
  const existing = STATUSES.find(st => after.labels.includes(statusLabel(st)));
  if (!owned || !existing) {
    await replaceStatus(port, number, after.labels, 'in-development');
    return { claimed: true, status: 'in-development' };
  }
  return { claimed: true, status: existing };
}

/**
 * Moves a claimed issue to a status. The owning agent may set any status; needs-human needs a stated
 * question, which is posted on the issue, and leaves the owner label in place. Only a human reviewer
 * moves an issue out of needs-human, because that is the point where the human answers.
 */
export async function setIssueStatus(input: {
  port: GitHubPort; number: number; actor: string; status: IssueStatus; question?: string; botLogin?: string;
}): Promise<void> {
  const { port, number, actor, status } = input;
  if (!STATUSES.includes(status)) throw new Error(`invalid status "${status}" (expected ${STATUSES.join(', ')})`);
  const issue = await port.getIssue(number);
  const owners = ownersOf(issue.labels);
  if (!owners.length) throw new Error(`#${number} is not claimed; claim it first`);

  const actors = await loadActors(port);
  const isHumanReviewer = actors.reviewers.some(r => same(r.login, actor)) && kindOf(actor, actors) === 'human';
  const isOwner = owners.some(o => same(o, actor));
  if (isOwner && !isHumanReviewer) {
    // an owner label alone proves nothing: it may have been added by hand to an unapproved issue
    if (!issue.labels.includes(APPROVED_LABEL)) throw new Error(`#${number} has no ${APPROVED_LABEL}; its status cannot change`);
    const why = approvalTrusted(await port.listLabelEvents(number), actors, issue.author, actor, input.botLogin ?? DEFAULT_BOT_LOGIN);
    if (why) throw new Error(`#${number}: ${why}`);
  }
  if (issue.labels.includes(statusLabel('needs-human')) && status !== 'needs-human' && !isHumanReviewer) {
    throw new Error(`#${number} waits for a human; only a human reviewer can move it back to ${status}`);
  }
  if (!isOwner && !isHumanReviewer) throw new Error(`@${actor} does not own #${number} (owner: ${owners.join(', ')})`);

  if (status === 'needs-human') {
    const question = input.question?.trim();
    if (!question) throw new Error('needs-human requires a stated question (--question "...")');
    await port.createComment(number, `Needs human: @${actor} stopped work on this issue and asks:\n\n> ${question.replace(/\n/g, '\n> ')}\n\nA human reviewer answers here and moves the issue back with \`orca issue status ${number} in-development\`.`);
  }
  await replaceStatus(port, number, issue.labels, status);
}

/** A human reviewer frees an issue whose agent disappeared: owner and status labels are removed. */
export async function releaseClaim(input: { port: GitHubPort; number: number; actor: string }): Promise<string[]> {
  const { port, number, actor } = input;
  const actors = await loadActors(port);
  if (!(actors.reviewers.some(r => same(r.login, actor)) && kindOf(actor, actors) === 'human')) {
    throw new Error(`only a human reviewer can release a claim; @${actor} is not one`);
  }
  const issue = await port.getIssue(number);
  const removed = issue.labels.filter(l => l.startsWith(OWNER_PREFIX) || STATUS_LABELS.includes(l));
  for (const l of removed) await port.removeLabel(number, l);
  return removed;
}
