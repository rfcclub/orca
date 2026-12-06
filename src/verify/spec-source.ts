import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GhCliPort } from '../issue/gh-cli.js';
import { hasApprovalRecord } from '../harness/gate-plan.js';
import { hashBytes } from './execution.js';

export interface SpecSourceBinding {
  source: string;
  sha256: string;
}

interface ResolvedSpecSource extends SpecSourceBinding {
  ids: string[];
}

const ISSUE_SOURCE = /^github:([\w.-]+\/[\w.-]+)#([1-9]\d*)$/;
const LOCAL = 'local:spec.md';
const heading = /^##[ \t]+Acceptance Criteria[ \t]*\r?$/;
const criterion = /^- (AC-[1-9]\d*): WHEN (\S.*) THEN (\S.*)$/;

export function hasSpecSource(intent: string): boolean {
  return /^(?:Spec Source|Spec SHA-256):/m.test(intent);
}

/** Extract only the exact bytes under the explicitly named, unique heading. */
function criteriaSection(text: string): string {
  const lines = text.split('\n');
  const starts: number[] = [];
  const sections: number[] = [];
  let fence: string | undefined;
  let comment = false;
  lines.forEach((line, index) => {
    if (comment || line.includes('<!--')) {
      const opened = line.lastIndexOf('<!--');
      const closed = line.lastIndexOf('-->');
      comment = opened > closed || (comment && opened === -1 && closed === -1);
      return;
    }
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    if (mark) {
      if (!fence) fence = mark[1];
      else if (mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = undefined;
      return;
    }
    if (fence || !/^#{1,2}[ \t]+/.test(line)) return;
    sections.push(index);
    if (heading.test(line)) starts.push(index);
  });
  if (starts.length !== 1) throw new Error('Spec source needs exactly one ## Acceptance Criteria section');
  const end = sections.find(index => index > starts[0]);
  return lines.slice(starts[0] + 1, end).join('\n') + (end === undefined ? '' : '\n');
}

export function resolveSpecSource(changeDir: string, source: string): ResolvedSpecSource {
  if (['specs', 'proposal.md', 'design.md', 'tasks.md', 'plan.json', 'phase.json'].some(f => existsSync(join(changeDir, f))) ||
      (source !== LOCAL && existsSync(join(changeDir, 'spec.md')))) {
    throw new Error('Lightweight spec source cannot be combined with full-workflow artifacts or a second spec');
  }
  let text: string;
  if (source === LOCAL) {
    const file = join(changeDir, 'spec.md');
    if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error('Local spec source requires a regular spec.md');
    text = readFileSync(file, 'utf8');
    if (/^#{3,4}\s+(?:Requirement|Scenario|Property):/m.test(text)) {
      throw new Error('A full local spec must use the full workflow');
    }
  } else {
    const issue = ISSUE_SOURCE.exec(source);
    const number = Number(issue?.[2]);
    if (!issue || !Number.isSafeInteger(number)) throw new Error('Spec Source must be local:spec.md or github:owner/repo#number');
    try {
      text = new GhCliPort(issue[1]).getIssueBodySync(number);
    } catch {
      throw new Error(`GitHub issue spec unavailable: ${source}; confirm gh authentication and issue access`);
    }
  }
  const section = criteriaSection(text);
  const ids: string[] = [];
  for (const raw of section.split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const match = criterion.exec(line);
    if (!match) throw new Error('Use one `- AC-1: WHEN ... THEN ...` line per lightweight criterion');
    if (ids.includes(match[1])) throw new Error(`Duplicate lightweight criterion: ${match[1]}`);
    ids.push(match[1]);
  }
  if (!ids.length) throw new Error('Spec source has no acceptance criteria');
  return { source, sha256: hashBytes(source === LOCAL ? text : section), ids };
}

export function readApprovedSpecSource(changeDir: string, intent: string): ResolvedSpecSource | undefined {
  if (!hasSpecSource(intent)) return undefined;
  if (!hasApprovalRecord(intent)) throw new Error('Lightweight spec source needs an approved intent');
  const approvals = [...intent.matchAll(/^##\s+Intent Approval\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/gm)];
  const approved = approvals.at(-1)![1];
  const field = (name: string) => {
    const whole = [...intent.matchAll(new RegExp(`^${name}:[ \\t]*(.*)$`, 'gm'))];
    const local = [...approved.matchAll(new RegExp(`^${name}:[ \\t]*(.*)$`, 'gm'))];
    if (whole.length !== 1 || local.length !== 1) throw new Error(`Exactly one ${name} is required inside ## Intent Approval`);
    return local[0][1].trim();
  };
  const source = field('Spec Source');
  const expected = field('Spec SHA-256');
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Spec SHA-256 must be the approved 64-character lowercase digest');
  const actual = resolveSpecSource(changeDir, source);
  if (actual.sha256 !== expected) throw new Error('The approved spec source changed; obtain approval for the new digest and rerun verification');
  return actual;
}
