import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GhCliPort } from '../issue/gh-cli.js';
import { hashBytes } from './execution.js';

export interface SpecSourceBinding {
  source: string;
  sha256: string;
}

interface ResolvedSpecSource extends SpecSourceBinding {
  ids: string[];
  criteria: string;
}

const ISSUE_SOURCE = /^github:([\w.-]+\/[\w.-]+)#([1-9]\d*)$/;
export const SOURCE_FORM_ERROR = 'Spec Source must be local:spec.md or github:owner/repo#number';
/** True when the source is one of the two forms Orca can read; says nothing about whether it exists. */
export function isValidSourceForm(source: string): boolean {
  const issue = ISSUE_SOURCE.exec(source);
  return source === 'local:spec.md' || (!!issue && Number.isSafeInteger(Number(issue[2])));
}
const LOCAL = 'local:spec.md';
const heading = /^##[ \t]+Acceptance Criteria[ \t]*\r?$/;
const criterion = /^ {0,3}- (AC-[1-9]\d*): WHEN (\S.*) THEN (\S.*)$/;

/** Preserve line positions, but let only Markdown outside literals define headings and metadata. */
export function visibleLines(lines: string[], keepCommentPrefix = false): string[] {
  let fence: string | undefined;
  let comment = false;
  return lines.map(line => {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) {
        fence = undefined;
      }
      return '';
    }
    if (!comment && keepCommentPrefix && line.includes('<!--') && line.slice(0, line.indexOf('<!--')).trim()) {
      // An inline comment after visible text: keep the text on both sides of each closed comment.
      let visible = '';
      let rest = line;
      for (let open = rest.indexOf('<!--'); open !== -1; open = rest.indexOf('<!--')) {
        visible += rest.slice(0, open);
        const close = rest.indexOf('-->', open + 4);
        if (close === -1) {
          comment = true;
          return unindent(visible);
        }
        rest = rest.slice(close + 3);
      }
      return unindent(visible + rest);
    }
    if (comment || line.includes('<!--')) {
      // A line that opens with, or continues, a comment shows no metadata.
      const prefix = !comment && keepCommentPrefix ? line.slice(0, line.indexOf('<!--')) : '';
      const opened = line.lastIndexOf('<!--');
      const closed = line.lastIndexOf('-->');
      comment = opened > closed || (comment && opened === -1 && closed === -1);
      return unindent(prefix);
    }
    if (mark) {
      fence = mark[1];
      return '';
    }
    return unindent(line);
  });
}

/** CommonMark: up to three leading spaces keep a line ordinary Markdown; four make it code. */
function unindent(line: string): string {
  return line.replace(/^ {1,3}(?=\S)/, '');
}

function approvalSection(intent: string): string[] {
  // Keep metadata that begins outside a comment even when annotated at end of line.
  const lines = visibleLines(intent.split(/\r?\n/), true);
  const fromEnd = [...lines].reverse().findIndex(line => /^##[ \t]+Intent Approval[ \t]*$/.test(line));
  if (fromEnd === -1) return [];
  const start = lines.length - 1 - fromEnd;
  const end = lines.findIndex((line, i) => i > start && /^#{1,2}[ \t]+/.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

function hasBindingField(section: string[]): boolean {
  return section.some(line => /^(?:Spec Source|Spec SHA-256):/.test(line));
}

export function hasSpecSource(intent: string): boolean {
  return hasBindingField(approvalSection(intent));
}

/** Extract only the exact bytes under the explicitly named, unique heading, and the 0-based line it starts after. */
export function criteriaSectionAt(text: string): { section: string; startLine: number } {
  const lines = text.split('\n');
  const starts: number[] = [];
  const sections: number[] = [];
  visibleLines(lines).forEach((line, index) => {
    if (!/^#{1,2}[ \t]+/.test(line)) return;
    sections.push(index);
    if (heading.test(line)) starts.push(index);
  });
  if (starts.length !== 1) throw new Error('Spec source needs exactly one ## Acceptance Criteria section');
  const end = sections.find(index => index > starts[0]);
  return { section: lines.slice(starts[0] + 1, end).join('\n') + (end === undefined ? '' : '\n'), startLine: starts[0] + 1 };
}

export interface CriterionLine {
  /** 0-based line inside the criteria section. */
  index: number;
  id?: string;
  text: string;
  problem?: 'malformed' | 'duplicate';
}

/** Every non-blank line of a criteria section, each either one criterion or a stated problem. */
export function scanCriteria(section: string): CriterionLine[] {
  const seen = new Set<string>();
  const out: CriterionLine[] = [];
  section.split('\n').forEach((raw, index) => {
    const line = raw.trimEnd();
    if (!line.trim()) return;
    const match = criterion.exec(line);
    if (!match) { out.push({ index, text: line, problem: 'malformed' }); return; }
    if (seen.has(match[1])) { out.push({ index, id: match[1], text: line, problem: 'duplicate' }); return; }
    seen.add(match[1]);
    out.push({ index, id: match[1], text: line });
  });
  return out;
}

export const MALFORMED_CRITERION = 'Use one `- AC-1: WHEN ... THEN ...` line per lightweight criterion';

/** The source text a Spec Source names. A GitHub source is a network read. */
export function readSpecSourceText(changeDir: string, source: string): string {
  if (['specs', 'proposal.md', 'design.md', 'tasks.md', 'plan.json', 'phase.json'].some(f => existsSync(join(changeDir, f))) ||
      (source !== LOCAL && existsSync(join(changeDir, 'spec.md')))) {
    throw new Error('Lightweight spec source cannot be combined with full-workflow artifacts or a second spec');
  }
  if (source === LOCAL) {
    const file = join(changeDir, 'spec.md');
    if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error('Local spec source requires a regular spec.md');
    const text = readFileSync(file, 'utf8');
    if (visibleLines(text.split(/\r?\n/), true).some(line => /^#{3,4}[ \t]+(?:Requirement|Scenario|Property):/.test(line))) {
      throw new Error('A full local spec must use the full workflow');
    }
    return text;
  }
  const issue = ISSUE_SOURCE.exec(source);
  const number = Number(issue?.[2]);
  if (!issue || !Number.isSafeInteger(number)) throw new Error(SOURCE_FORM_ERROR);
  try {
    return new GhCliPort(issue[1]).getIssueBodySync(number);
  } catch {
    throw new Error(`GitHub issue spec unavailable: ${source}; confirm gh authentication and issue access`);
  }
}

export const isLocalSource = (source: string) => source === LOCAL;
export const sourceDigest = (source: string, text: string, section: string) => hashBytes(source === LOCAL ? text : section);

export function resolveSpecSource(changeDir: string, source: string): ResolvedSpecSource {
  const text = readSpecSourceText(changeDir, source);
  const { section } = criteriaSectionAt(text);
  const lines = scanCriteria(section);
  const bad = lines.find(l => l.problem);
  if (bad?.problem === 'malformed') throw new Error(MALFORMED_CRITERION);
  if (bad?.problem === 'duplicate') throw new Error(`Duplicate lightweight criterion: ${bad.id}`);
  const ids = lines.map(l => l.id!);
  if (!ids.length) throw new Error('Spec source has no acceptance criteria');
  return { source, sha256: sourceDigest(source, text, section), ids, criteria: section };
}

export interface SpecSourceFields {
  approved: boolean;
  source: string;
  expected: string;
}

/**
 * The Spec Source binding written in ## Intent Approval, read without resolving the source.
 * Undefined when the intent names no binding; throws when the binding fields are malformed.
 */
export function readSpecSourceFields(intent: string): SpecSourceFields | undefined {
  const approved = approvalSection(intent);
  if (!hasBindingField(approved)) return undefined;
  const field = (name: string) => {
    const prefix = name + ':';
    const matches = approved.filter(line => line.startsWith(prefix));
    if (matches.length !== 1) throw new Error(`Exactly one ${name} is required inside ## Intent Approval`);
    return matches[0].slice(prefix.length).trim();
  };
  const isApproved = approved.some(line => /^Status:[ \t]*APPROVED[ \t]*$/.test(line));
  if (!isApproved) {
    // a draft is not checked: take the source it names, if it names exactly one
    const named = approved.filter(line => line.startsWith('Spec Source:'));
    return { approved: false, source: named.length === 1 ? named[0].slice('Spec Source:'.length).trim() : '', expected: '' };
  }
  const source = field('Spec Source');
  const expected = field('Spec SHA-256');
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Spec SHA-256 must be the approved 64-character lowercase digest');
  return { approved: true, source, expected };
}

export function readApprovedSpecSource(changeDir: string, intent: string): ResolvedSpecSource | undefined {
  const fields = readSpecSourceFields(intent);
  if (!fields) return undefined;
  if (!fields.approved) throw new Error('Lightweight spec source needs an approved intent');
  const actual = resolveSpecSource(changeDir, fields.source);
  if (actual.sha256 !== fields.expected) throw new Error('The approved spec source changed; obtain approval for the new digest and rerun verification');
  return actual;
}
