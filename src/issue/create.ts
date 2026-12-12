import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { classifyIssue, type Shape } from './classify.js';
import type { GitHubPort } from './github.js';
import { cleanPublicText, lineDiff } from './public-cleaning.js';

export interface CreateIssueInput {
  port: GitHubPort;
  repo: string;
  changesDir: string;
  name: string;
  /** `bug` or `enhancement`; anything else is rejected. */
  shape: string;
  title?: string;
  dryRun?: boolean;
  /**
   * Clean private material (chat attributions, message ids, home paths, private addresses) out of the
   * title and body before anything reaches GitHub. Default on; turning it off is an explicit choice.
   */
  publicCleaning?: boolean;
  log?: (s: string) => void;
}

export interface CreateIssueResult {
  created: boolean;
  url?: string;
}

const SHAPES: Shape[] = ['bug', 'enhancement'];
/** Records the created issue inside the change folder so a change is never turned into two issues. */
export const ISSUE_MARKER = '.issue';

function titleOf(intent: string, name: string): string {
  const h = intent.match(/^#\s+(?:Intent:\s*)?(.+?)\s*$/m);
  return h?.[1] ?? name;
}

/**
 * Turns a change folder's intent.md into one issue. The body is the intent text as written (nothing is
 * filled in) after public cleaning, which is on unless turned off, the only label is the shape, and approval is never added: approval stays with a human.
 */
export async function createIssueFromChange(input: CreateIssueInput): Promise<CreateIssueResult> {
  const { port, repo, changesDir, name } = input;
  const log = input.log ?? (() => {});
  if (!SHAPES.includes(input.shape as Shape)) throw new Error(`invalid shape "${input.shape}" (expected bug or enhancement)`);

  const dir = join(changesDir, name);
  const intentPath = join(dir, 'intent.md');
  if (!existsSync(intentPath)) throw new Error(`no intent.md in ${dir}`);

  const markerPath = join(dir, ISSUE_MARKER);
  if (existsSync(markerPath)) {
    const url = readFileSync(markerPath, 'utf-8').trim();
    log(`${name} already has an issue: ${url}`);
    return { created: false, url };
  }

  const original = readFileSync(intentPath, 'utf-8');
  const rawTitle = input.title ?? titleOf(original, name);
  const cleaning = input.publicCleaning ?? true;
  let body = original;
  let title = rawTitle;
  if (cleaning) {
    const cleanedBody = cleanPublicText(original);
    const cleanedTitle = cleanPublicText(rawTitle);
    const residual = [
      ...cleanedTitle.residual.map(r => `title: ${r.kind}`),
      ...cleanedBody.residual.map(r => `line ${r.line}: ${r.kind}`),
    ];
    if (residual.length) {
      throw new Error(`public cleaning left private material in ${intentPath}; nothing was published. Fix these lines:\n  ${residual.join('\n  ')}`);
    }
    body = cleanedBody.text;
    title = cleanedTitle.text;
  }
  const labels = [input.shape];
  const c = classifyIssue({ labels, body });

  if (input.dryRun) {
    const lines = [
      `dry run: would create in ${repo}`,
      `  title: ${title}`,
      `  labels: ${labels.join(', ')}`,
      `  ${c.result}${c.missing.length ? ` (missing: ${c.missing.join(', ')})` : ''}`,
    ];
    if (!cleaning) {
      lines.push('  public cleaning: OFF (text is published exactly as written)');
    } else {
      const diff = [title === rawTitle ? '' : `- title: ${rawTitle}\n+ title: ${title}`, lineDiff(original, body)].filter(Boolean).join('\n');
      lines.push(`  public cleaning: on (${diff ? 'changes below' : 'no changes'})`);
      if (diff) lines.push('--- diff (original -> cleaned)', diff);
      lines.push('--- cleaned body', body);
    }
    log(lines.join('\n'));
    return { created: false };
  }

  const { number } = await port.createIssue({ title, body, labels });
  const url = `https://github.com/${repo}/issues/${number}`;
  writeFileSync(markerPath, `${url}\n`, 'utf-8');
  log(`created ${url} (${c.result}${c.missing.length ? `; missing: ${c.missing.join(', ')}` : ''})`);
  return { created: true, url };
}
