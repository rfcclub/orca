/**
 * Cleans intent text before it becomes a public GitHub issue. The patterns are data in this file,
 * each with its own test, so the list can grow without touching the cleaning logic.
 *
 * Cleaning replaces what it can recognise; anything that still matches a detector afterwards makes
 * the caller fail closed, so a pattern the cleaner cannot rewrite is never published silently.
 */

export interface CleaningPattern {
  kind: string;
  /** Global regex. Used both to rewrite and, afterwards, to detect what is left. */
  pattern: RegExp;
  replacement: string;
}

export interface CleaningChange {
  line: number;
  kind: string;
  before: string;
  after: string;
}

export interface Residual {
  line: number;
  kind: string;
  text: string;
}

export interface CleaningResult {
  text: string;
  changes: CleaningChange[];
  residual: Residual[];
}

const DATE = /\b\d{4}-\d{2}-\d{2}\b/;
const URL = /https:\/\/[^\s)>\]"']+/g;

/**
 * A line that attributes a private conversation: a chat or channel named next to a date or a message
 * id, or a translation note. The whole line is replaced by a neutral sentence that keeps the date and
 * any public links, because the rest of such a line is usually a verbatim quote.
 */
const ATTRIBUTION = /\b(?:chat|channel|dm|direct message|telegram|discord|slack|signal|whatsapp|mesh)\b[^\n]*?(?:\d{4}-\d{2}-\d{2}|\b\d{4,}\b)|\btranslated from\b|\(translated\)/i;

export const PATTERNS: CleaningPattern[] = [
  { kind: 'message-id', pattern: /\b(?:message|msg|chat|thread)(?:[ _-]?(?:id|ts)\s*[:=#]?|\s*[:=#])\s*-?\d{3,}(?:\.\d+)?\b/gi, replacement: '' },
  { kind: 'home-path', pattern: /(?:\/home\/|\/Users\/)[^\s/'"`)]+/g, replacement: '<home>' },
  { kind: 'home-path', pattern: /\b[A-Za-z]:\\Users\\[^\s\\'"`)]+/g, replacement: '<home>' },
  { kind: 'private-directory', pattern: /(?:^|(?<=[\s'"`(]))(?:\/root|\/var\/folders|\/private\/var|~\/\.(?:ssh|config|aws|gnupg|kube|docker))(?=[/\s'"`)]|$)/gm, replacement: '<private-dir>' },
  { kind: 'private-address', pattern: /\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})\b/g, replacement: '<private-address>' },
  { kind: 'private-host', pattern: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|internal|lan|home\.arpa|ts\.net)\b/gi, replacement: '<private-host>' },
];

function neutralSentence(line: string): string {
  const indent = /^(\s*(?:[-*]\s+)?)/.exec(line)?.[1] ?? '';
  const date = DATE.exec(line)?.[0];
  const links = (line.match(URL) ?? []).filter(link => !PATTERNS.some(p => new RegExp(p.pattern.source, p.pattern.flags).test(link)));
  const when = date ? ` on ${date}` : '';
  const refs = links.length ? ` (see ${links.join(', ')})` : '';
  return `${indent}The owner asked for this in a private conversation${when}${refs}.`;
}

/** Lines that still look private after cleaning; any of them blocks publication. */
export function detectPrivate(text: string): Residual[] {
  const found: Residual[] = [];
  text.split('\n').forEach((line, index) => {
    if (ATTRIBUTION.test(line) && !line.includes('The owner asked for this in a private conversation')) {
      found.push({ line: index + 1, kind: 'chat-attribution', text: line });
    }
    for (const p of PATTERNS) {
      if (new RegExp(p.pattern.source, p.pattern.flags).test(line)) found.push({ line: index + 1, kind: p.kind, text: line });
    }
  });
  return found;
}

export function cleanPublicText(text: string): CleaningResult {
  const changes: CleaningChange[] = [];
  const lines = text.split('\n').map((line, index) => {
    if (ATTRIBUTION.test(line)) {
      const after = neutralSentence(line);
      changes.push({ line: index + 1, kind: 'chat-attribution', before: line, after });
      return after;
    }
    let after = line;
    for (const p of PATTERNS) {
      const next = after.replace(new RegExp(p.pattern.source, p.pattern.flags), p.replacement);
      if (next !== after) {
        changes.push({ line: index + 1, kind: p.kind, before: after, after: next });
        after = next;
      }
    }
    return tidy(after, line);
  });
  const cleaned = lines.join('\n');
  return { text: cleaned, changes, residual: detectPrivate(cleaned) };
}

/** Removing an id can leave "( )" or a double space; tidy only lines that were changed. */
function tidy(after: string, before: string): string {
  if (after === before) return after;
  const indent = /^\s*/.exec(before)?.[0] ?? '';
  const body = after.replace(/\(\s*[,;]?\s*\)/g, '').replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').trim();
  return indent + body;
}

/** Lines that differ, for the dry run: `-` original, `+` cleaned. */
export function lineDiff(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    if (a[i] !== undefined) out.push(`- ${i + 1}: ${a[i]}`);
    if (b[i] !== undefined) out.push(`+ ${i + 1}: ${b[i]}`);
  }
  return out.join('\n');
}
