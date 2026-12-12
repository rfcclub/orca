import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { findChangeSpecFiles } from '../cli/utils.js';
import { parseSpec, type Property } from '../spec/parser.js';
import { validateSpec } from '../spec/validator.js';
import { corpusPath } from '../property/corpus-path.js';
import { hasApprovalRecord } from '../harness/gate-plan.js';
import { hashBytes, selectedFile, type TestSelection } from '../verify/execution.js';
import {
  criteriaSectionAt, isLocalSource, isValidSourceForm, MALFORMED_CRITERION, readSpecSourceFields, readSpecSourceText, scanCriteria,
  SOURCE_FORM_ERROR, sourceDigest, visibleLines, type SpecSourceBinding,
} from '../verify/spec-source.js';

/**
 * The contract front end: reads a change's spec (Standard spec.md files or a Lightweight criteria
 * source) and its .traceability.yaml into one inventory of obligations, with every independent
 * authoring problem as a structured diagnostic. It runs no tests, writes nothing, and makes no
 * network request unless asked to resolve a GitHub source. `orca check-contract` prints it; verify
 * reads the same result through readTestContract, so both apply one set of rules.
 *
 * A valid contract says only that the inventory is well formed and mapped. It establishes no test
 * execution, no correctness and no readiness to ship: execution is always NOT_RUN here.
 */
export const CONTRACT_SCHEMA_VERSION = '1';
export const CONTRACT_COMPILER_VERSION = '1';
const MAX_SPEC_SCHEMA_VERSION = 1;

export type Severity = 'error' | 'warning' | 'info';
export type Phase = 'source' | 'structure' | 'mapping' | 'approval';
export type RepairKind =
  | 'ADD_GENERATOR_MAPPING' | 'ADD_TEST_MAPPING' | 'ADD_THEN_CLAUSE' | 'FIX_CRITERION_LINE' | 'FIX_MAPPING_ENTRY'
  | 'FIX_PROPERTY_CLAUSE' | 'FIX_SCHEMA_VERSION' | 'MOVE_OUT_OF_LITERAL' | 'OBTAIN_APPROVAL' | 'REMOVE_DUPLICATE_MAPPING'
  | 'REMOVE_UNKNOWN_MAPPING' | 'RENAME_DUPLICATE_ID' | 'RESOLVE_SOURCE' | 'SPLIT_SCENARIO' | 'FIX_SOURCE';

export interface SourceLocation { file: string; line?: number }

export interface Diagnostic {
  code: string;
  severity: Severity;
  phase: Phase;
  message: string;
  location?: SourceLocation;
  related?: SourceLocation[];
  obligation_id?: string;
  expected?: Record<string, unknown>;
  observed?: Record<string, unknown>;
  repair_kind?: RepairKind;
}

export interface Obligation {
  kind: 'scenario' | 'property' | 'criterion';
  id: string;
  strength: 'SHALL' | 'MUST' | 'SHOULD' | 'MAY';
  /** SHALL/MUST obligations (and every Lightweight criterion) are what verify requires. */
  mandatory: boolean;
  source: SourceLocation;
  text: string;
  /** Requirement title for Standard obligations. */
  requirement?: string;
  /** Natural-language clauses are kept as prose; they are bound to tests, never evaluated. */
  then?: string[];
  selection?: { test: string; assertion?: string; mapping: 'explicit' | 'default' };
  property?: { runs: number | null; max_discard_ratio: number; coverage: Record<string, number>; generators?: string[]; corpus?: string };
}

export interface ContractResult {
  schema_version: string;
  compiler_version: string;
  change: string;
  workflow: 'standard' | 'lightweight';
  /** True when no error-severity diagnostic was found. Says nothing about execution. */
  contract_valid: boolean;
  status: { structure: 'valid' | 'invalid'; mapping: 'valid' | 'invalid' | 'not_checked'; approval: 'approved' | 'draft' | 'none' | 'invalid' };
  execution: 'NOT_RUN';
  obligations: Obligation[];
  diagnostics: Diagnostic[];
  /** SHA-256 of every input the contract was read from (null when absent), in a stable order. */
  inputs: Record<string, string | null>;
  spec_source?: SpecSourceBinding;
}

export interface CompileOptions {
  /** Resolve a github: Spec Source with the gh CLI. Off by default: a check makes no network request. */
  network?: boolean;
}

/** Internal: the compiled result plus what verify needs and the first error verify would have thrown. */
export interface CompiledContract {
  result: ContractResult;
  mandatory: string[];
  selection: TestSelection[];
  bookkeepingPassing: string[];
  /** Message of the first problem that blocks verification, worded as verify has always worded it. */
  blocking?: string;
}

const mappingSchema = z.object({
  scenario: z.string().min(1), test: z.string().min(1).optional(),
  assertion: z.string().min(1).optional(), status: z.string().optional(),
  generators: z.array(z.string().min(1)).nonempty().optional(), corpus: z.string().min(1).optional(),
});

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Where each Scenario/Property heading sits, exactly as the parser splits them, and whether it is inside a literal. */
function headingLines(text: string): Map<string, { line: number; literal: boolean }[]> {
  // Split the same way as the visible lines, so a CRLF heading does not keep its \r and miss the regex.
  const lines = text.split(/\r?\n/);
  const visible = visibleLines(lines);
  const out = new Map<string, { line: number; literal: boolean }[]>();
  let requirement: string | undefined;
  lines.forEach((line, index) => {
    const req = /^###\s+Requirement:\s+(.*)$/.exec(line);
    if (req) { requirement = req[1].trim(); return; }
    const block = /^####\s+(?:Scenario|Property):\s+(.*)$/.exec(line);
    if (!block || requirement === undefined) return;
    const id = slugify(`${requirement} ${block[1].trim()}`);
    const list = out.get(id) ?? [];
    list.push({ line: index + 1, literal: visible[index].trim() === '' });
    out.set(id, list);
  });
  return out;
}

const PROPERTY_CODES: Array<[RegExp, string, RepairKind]> = [
  [/^unsupported clause/, 'ORCA_PROPERTY_CLAUSE_UNSUPPORTED', 'FIX_PROPERTY_CLAUSE'],
  [/^AND before FOR ALL/, 'ORCA_PROPERTY_AND_BEFORE_FOR_ALL', 'FIX_PROPERTY_CLAUSE'],
  [/^RUNS must be/, 'ORCA_PROPERTY_RUNS_INVALID', 'FIX_PROPERTY_CLAUSE'],
  [/^requires exactly one RUNS/, 'ORCA_PROPERTY_RUNS_COUNT', 'FIX_PROPERTY_CLAUSE'],
  [/^DISCARDS must be/, 'ORCA_PROPERTY_DISCARDS_INVALID', 'FIX_PROPERTY_CLAUSE'],
  [/^duplicate DISCARDS/, 'ORCA_PROPERTY_DISCARDS_DUPLICATE', 'FIX_PROPERTY_CLAUSE'],
  [/COVERAGE/, 'ORCA_PROPERTY_COVERAGE_INVALID', 'FIX_PROPERTY_CLAUSE'],
  [/^requires exactly one FOR ALL/, 'ORCA_PROPERTY_FOR_ALL_COUNT', 'FIX_PROPERTY_CLAUSE'],
  [/^missing THEN/, 'ORCA_PROPERTY_MISSING_THEN', 'ADD_THEN_CLAUSE'],
];

/** Turns one validator message into a coded diagnostic. Unknown wording keeps a generic code. */
function validatorDiagnostic(message: string, file: string, headings: ReturnType<typeof headingLines>): Diagnostic {
  const base = { severity: 'error' as const, phase: 'structure' as const, message };
  if (message.startsWith('OR not supported')) {
    return { ...base, code: 'ORCA_SCENARIO_OR', location: { file }, repair_kind: 'SPLIT_SCENARIO' };
  }
  const dup = /^duplicate scenario\/property ID "(.+)"$/.exec(message);
  if (dup) {
    const at = headings.get(dup[1]) ?? [];
    return { ...base, code: 'ORCA_DUPLICATE_ID', obligation_id: dup[1], location: { file, line: at[1]?.line ?? at[0]?.line },
      related: at.slice(0, 1).map(h => ({ file, line: h.line })), repair_kind: 'RENAME_DUPLICATE_ID' };
  }
  const sc = /^scenario "(.+)" missing THEN clause$/.exec(message);
  if (sc) {
    return { ...base, code: 'ORCA_SCENARIO_MISSING_THEN', obligation_id: sc[1], location: { file, line: headings.get(sc[1])?.[0]?.line },
      repair_kind: 'ADD_THEN_CLAUSE' };
  }
  const prop = /^property "(.+?)": (.+)$/.exec(message);
  if (prop) {
    const [, id, detail] = prop;
    const [, code, repair] = PROPERTY_CODES.find(([re]) => re.test(detail)) ?? [, 'ORCA_PROPERTY_INVALID', 'FIX_PROPERTY_CLAUSE' as RepairKind];
    return { ...base, code: code!, obligation_id: id, location: { file, line: headings.get(id)?.[0]?.line }, repair_kind: repair };
  }
  return { ...base, code: 'ORCA_SPEC_INVALID', location: { file } };
}

export function compileContract(root: string, changeDir: string, name: string, opts: CompileOptions = {}): CompiledContract {
  const diagnostics: Diagnostic[] = [];
  const obligations: InternalObligation[] = [];
  const inputs: Record<string, string | null> = {};
  const mandatory: string[] = [];
  const defaults: Record<string, string> = {};
  const properties = new Map<string, Property>();
  const byId = new Map<string, InternalObligation>();
  let blocking: string | undefined;
  let structureValid = true;
  let mappingChecked = false;
  let approval: ContractResult['status']['approval'] = 'none';
  let specSource: SpecSourceBinding | undefined;
  let workflow: ContractResult['workflow'] = 'standard';
  const rel = (path: string) => relative(root, path);

  /** Records a diagnostic; `legacy` is the message verify throws for it, when it blocks verify. */
  const report = (d: Diagnostic, legacy?: string) => {
    diagnostics.push(d);
    if (legacy !== undefined && blocking === undefined) blocking = legacy;
  };
  const finish = (): CompiledContract => {
    const errors = diagnostics.filter(d => d.severity === 'error');
    const mappingErrors = errors.some(d => d.phase === 'mapping');
    const result: ContractResult = {
      schema_version: CONTRACT_SCHEMA_VERSION,
      compiler_version: CONTRACT_COMPILER_VERSION,
      change: name,
      workflow,
      contract_valid: errors.length === 0,
      status: {
        structure: structureValid && !errors.some(d => d.phase === 'structure' || d.phase === 'source') ? 'valid' : 'invalid',
        mapping: !mappingChecked ? 'not_checked' : mappingErrors ? 'invalid' : 'valid',
        approval,
      },
      execution: 'NOT_RUN',
      obligations,
      diagnostics,
      inputs,
      ...(specSource ? { spec_source: specSource } : {}),
    };
    const selection = mandatory.map(id => {
      const o = byId.get(id);
      return o?.selectionRaw ?? { id, test: defaults[id] };
    });
    return { result, mandatory, selection, bookkeepingPassing, blocking };
  };
  const bookkeepingPassing: string[] = [];

  // ---- source and approval
  const intent = join(changeDir, 'intent.md');
  const intentBytes = existsSync(intent) ? readFileSync(intent) : null;
  const intentText = intentBytes?.toString('utf8') ?? '';
  let fields: ReturnType<typeof readSpecSourceFields>;
  try {
    fields = readSpecSourceFields(intentText);
  } catch (error) {
    // A malformed binding is a global error: no partial inventory may stand in for it.
    workflow = 'lightweight';
    approval = 'invalid';
    structureValid = false;
    report({ code: 'ORCA_SOURCE_BINDING_INVALID', severity: 'error', phase: 'approval', message: (error as Error).message,
      location: { file: rel(intent) }, repair_kind: 'FIX_SOURCE' }, (error as Error).message);
    return finish();
  }

  if (fields) {
    workflow = 'lightweight';
    approval = fields.approved ? 'approved' : 'draft';
    if (!fields.approved) {
      // A draft is reported, never an error for the check; verify still refuses it.
      report({ code: 'ORCA_APPROVAL_DRAFT', severity: 'info', phase: 'approval', location: { file: rel(intent) },
        message: 'The intent is not approved: this inventory is a draft and authorizes nothing', repair_kind: 'OBTAIN_APPROVAL' },
      'Lightweight spec source needs an approved intent');
    }
    const source = fields.source;
    if ((source || fields.approved) && !isValidSourceForm(source)) {
      // an approved binding must name a readable source; verify has always refused this
      approval = fields.approved ? 'invalid' : approval;
      structureValid = false;
      report({ code: 'ORCA_SOURCE_BINDING_INVALID', severity: 'error', phase: 'approval', message: SOURCE_FORM_ERROR,
        location: { file: rel(intent) }, observed: { source }, repair_kind: 'FIX_SOURCE' }, SOURCE_FORM_ERROR);
      return finish();
    }
    if (!source) {
      structureValid = false;
      report({ code: 'ORCA_SOURCE_NOT_NAMED', severity: 'error', phase: 'source', location: { file: rel(intent) },
        message: 'The draft names no single Spec Source, so there are no criteria to read', repair_kind: 'FIX_SOURCE' });
      return finish();
    }
    if (!isLocalSource(source) && !opts.network) {
      structureValid = false;
      report({ code: 'ORCA_SOURCE_UNRESOLVED', severity: 'error', phase: 'source', location: { file: source },
        message: `Spec Source ${source} was not read: resolving a GitHub source needs --resolve-github (a network request)`,
        repair_kind: 'RESOLVE_SOURCE' });
      return finish();
    }
    let text: string;
    let section: string;
    let startLine: number;
    try {
      text = readSpecSourceText(changeDir, source);
      ({ section, startLine } = criteriaSectionAt(text));
    } catch (error) {
      structureValid = false;
      report({ code: 'ORCA_SOURCE_UNREADABLE', severity: 'error', phase: 'source',
        message: (error as Error).message, location: { file: source }, repair_kind: 'FIX_SOURCE' }, (error as Error).message);
      return finish();
    }
    const file = isLocalSource(source) ? rel(join(changeDir, 'spec.md')) : source;
    const lineOf = (i: number) => startLine + i + 1;
    const lines = scanCriteria(section);
    for (const l of lines) {
      if (l.problem === 'malformed') {
        report({ code: 'ORCA_CRITERION_MALFORMED', severity: 'error', phase: 'structure', message: MALFORMED_CRITERION,
          location: { file, line: lineOf(l.index) }, observed: { line: l.text },
          expected: { line: '- AC-<n>: WHEN <condition> THEN <outcome>' }, repair_kind: 'FIX_CRITERION_LINE' }, MALFORMED_CRITERION);
      } else if (l.problem === 'duplicate') {
        const first = lines.find(x => x.id === l.id && !x.problem)!;
        report({ code: 'ORCA_DUPLICATE_ID', severity: 'error', phase: 'structure', obligation_id: l.id,
          message: `Duplicate lightweight criterion: ${l.id}`, location: { file, line: lineOf(l.index) },
          related: [{ file, line: lineOf(first.index) }], repair_kind: 'RENAME_DUPLICATE_ID' }, `Duplicate lightweight criterion: ${l.id}`);
      } else {
        const o: InternalObligation = { kind: 'criterion', id: l.id!, strength: 'MUST', mandatory: true,
          source: { file, line: lineOf(l.index) }, text: l.text.trim().replace(/^- /, '') };
        obligations.push(o);
        byId.set(o.id, o);
        mandatory.push(o.id);
      }
    }
    if (!lines.length) {
      report({ code: 'ORCA_CRITERIA_EMPTY', severity: 'error', phase: 'structure', message: 'Spec source has no acceptance criteria',
        location: { file }, repair_kind: 'FIX_CRITERION_LINE' }, 'Spec source has no acceptance criteria');
    }
    const digest = sourceDigest(source, text, section);
    if (fields.approved) {
      specSource = { source, sha256: digest };
      if (digest !== fields.expected) {
        approval = 'invalid';
        report({ code: 'ORCA_SOURCE_DIGEST_MISMATCH', severity: 'error', phase: 'approval', location: { file: rel(intent) },
          message: 'The approved spec source changed; obtain approval for the new digest and rerun verification',
          expected: { sha256: fields.expected }, observed: { sha256: digest }, repair_kind: 'OBTAIN_APPROVAL' },
        'The approved spec source changed; obtain approval for the new digest and rerun verification');
      }
    }
  } else {
    approval = intentBytes === null ? 'none' : hasApprovalRecord(intentText) ? 'approved' : 'draft';
  }

  // ---- Standard spec files
  const specFiles = fields ? [] : findChangeSpecFiles(changeDir, name);
  if (!fields && !specFiles.length) {
    structureValid = false;
    report({ code: 'ORCA_SPEC_NOT_FOUND', severity: 'error', phase: 'source', message: 'No spec.md found',
      location: { file: rel(changeDir) }, repair_kind: 'FIX_SOURCE' }, 'No spec.md found');
    return finish();
  }
  for (const specFile of specFiles) {
    const file = rel(specFile);
    const text = readFileSync(specFile, 'utf8');
    inputs[file] = hashBytes(text);
    const headings = headingLines(text);
    const validation = validateSpec(text);
    if (!validation.valid) {
      const legacy = `Invalid spec: ${validation.errors.join('; ')}`;
      for (const e of validation.errors) report(validatorDiagnostic(e, file, headings), legacy);
    }
    const spec = parseSpec(text);
    if (spec.schemaVersion > MAX_SPEC_SCHEMA_VERSION) {
      // verify has always only warned here; the check refuses to call such a contract valid
      report({ code: 'ORCA_SPEC_SCHEMA_UNSUPPORTED', severity: 'error', phase: 'structure', location: { file },
        message: `spec uses schema v${spec.schemaVersion}, Orca supports up to v${MAX_SPEC_SCHEMA_VERSION}`,
        expected: { schema_version: `<= ${MAX_SPEC_SCHEMA_VERSION}` }, observed: { schema_version: spec.schemaVersion },
        repair_kind: 'FIX_SCHEMA_VERSION' });
    }
    for (const w of spec.warnings.filter(w => !w.startsWith('spec uses schema'))) {
      report({ code: 'ORCA_REQUIREMENT_NO_KEYWORD', severity: 'warning', phase: 'structure', message: w, location: { file } });
    }
    for (const [id, at] of headings) {
      for (const h of at.filter(h => h.literal)) {
        // verify still reads such a heading as an obligation; say so instead of reading it differently
        report({ code: 'ORCA_BLOCK_IN_LITERAL', severity: 'error', phase: 'structure', obligation_id: id, location: { file, line: h.line },
          message: `"${id}" is a Scenario/Property heading inside a code fence or HTML comment; verify would still count it. Move it out of the literal, or indent it so it is not a heading`,
          repair_kind: 'MOVE_OUT_OF_LITERAL' });
      }
    }
    for (const req of spec.requirements) {
      const isMandatory = req.strength === 'SHALL' || req.strength === 'MUST';
      const add = (kind: 'scenario' | 'property', block: { id: string; title: string; then: { text: string }[] }, property?: Property) => {
        const at = headings.get(block.id) ?? [];
        const seenBefore = byId.has(block.id);
        if (isMandatory) {
          if (mandatory.includes(block.id)) {
            // a duplicate inside one file is already reported by the validator above
            if (byId.get(block.id)?.source.file === file) return;
            const message = kind === 'scenario' ? `Duplicate required scenario ID: ${block.id}` : `Duplicate required scenario/property ID: ${block.id}`;
            const prior = byId.get(block.id);
            report({ code: 'ORCA_DUPLICATE_ID', severity: 'error', phase: 'structure', obligation_id: block.id, message,
              location: { file, line: at.at(-1)?.line }, related: prior ? [prior.source] : [], repair_kind: 'RENAME_DUPLICATE_ID' }, message);
          } else {
            mandatory.push(block.id);
            defaults[block.id] = `tests/${name}/${basename(dirname(specFile))}/${block.id}.test.ts`;
            if (property) properties.set(block.id, property);
          }
        }
        if (seenBefore) {
          const prior = byId.get(block.id)!;
          // a collision across strengths is reported here; two required records were reported above
          if (prior.source.file !== file && !(isMandatory && prior.mandatory)) {
            report({ code: 'ORCA_DUPLICATE_ID', severity: 'error', phase: 'structure', obligation_id: block.id,
              message: `"${block.id}" is defined in two spec files (${prior.strength} and ${req.strength}); rename one`,
              location: { file, line: at.at(-1)?.line }, related: [prior.source], repair_kind: 'RENAME_DUPLICATE_ID' });
          } else return;
        }
        const o: InternalObligation = {
          kind, id: block.id, strength: req.strength, mandatory: isMandatory, requirement: req.title,
          source: { file, line: at[0]?.line }, text: block.title, then: block.then.map(t => t.text),
          ...(property ? { property: { runs: property.runs, max_discard_ratio: property.maxDiscardRatio ?? 0, coverage: property.coverage } } : {}),
        };
        obligations.push(o);
        // the record verify's selection binds to is the required one
        if (!seenBefore || (isMandatory && !byId.get(o.id)!.mandatory)) byId.set(o.id, o);
      };
      for (const sc of req.scenarios) add('scenario', sc);
      for (const p of req.properties ?? []) add('property', p, p);
    }
  }

  // ---- mappings
  const trace = join(changeDir, '.traceability.yaml');
  const traceFile = rel(trace);
  // Read once, inside the handled block below, so an unreadable mapping file becomes a diagnostic, not a crash.
  inputs[traceFile] = null;
  const mapped = new Set<string>();
  // An entry already diagnosed is not reported again as unmapped by the sweeps after the loop.
  const diagnosed = new Set<string>();
  mappingChecked = true;
  if (existsSync(trace)) {
    let entries: unknown[] | undefined;
    try {
      const bytes = readFileSync(trace);
      inputs[traceFile] = hashBytes(bytes);
      const data = z.object({ scenarios: z.array(z.unknown()).optional(), mappings: z.array(z.unknown()).optional() })
        .parse(parseYaml(bytes.toString('utf8')));
      entries = data.scenarios ?? data.mappings;
      if (!entries) throw new Error('Traceability needs a scenarios or mappings array');
    } catch (error) {
      report({ code: 'ORCA_MAPPING_FILE_INVALID', severity: 'error', phase: 'mapping', message: (error as Error).message,
        location: { file: traceFile }, repair_kind: 'FIX_MAPPING_ENTRY' }, (error as Error).message);
      entries = undefined;
    }
    for (const [index, raw] of (entries ?? []).entries()) {
      const at = { file: traceFile };
      const fail = (code: string, message: string, extra: Partial<Diagnostic> = {}, blocks = true) => {
        if (extra.obligation_id) diagnosed.add(extra.obligation_id);
        report({ code, severity: 'error', phase: 'mapping', message, location: at, ...extra }, blocks ? message : undefined);
      };
      const parsed = mappingSchema.safeParse(raw);
      if (!parsed.success) {
        fail('ORCA_MAPPING_ENTRY_INVALID', parsed.error.message, { observed: { entry: index }, repair_kind: 'FIX_MAPPING_ENTRY' });
        continue;
      }
      const entry = parsed.data;
      if (!mandatory.includes(entry.scenario)) {
        // never counted as coverage; reported so a typo does not go unseen
        report({ code: 'ORCA_MAPPING_UNKNOWN_ID', severity: 'warning', phase: 'mapping', location: at, obligation_id: entry.scenario,
          message: `Mapping for "${entry.scenario}" matches no required obligation and is ignored`, repair_kind: 'REMOVE_UNKNOWN_MAPPING' });
        continue;
      }
      if (mapped.has(entry.scenario)) {
        fail('ORCA_MAPPING_DUPLICATE', `Duplicate mapping: ${entry.scenario}`, { obligation_id: entry.scenario, repair_kind: 'REMOVE_DUPLICATE_MAPPING' });
        continue;
      }
      if (fields && !entry.test) {
        fail('ORCA_CRITERION_MAPPING_MISSING', `Lightweight criterion needs an explicit test mapping: ${entry.scenario}`,
          { obligation_id: entry.scenario, expected: { test: 'explicit path' }, observed: { test: null }, repair_kind: 'ADD_TEST_MAPPING' });
        continue;
      }
      if (fields && (entry.generators || entry.corpus)) {
        fail('ORCA_LIGHTWEIGHT_PROPERTY_MAPPING', 'Property mappings require the full workflow', { obligation_id: entry.scenario,
          repair_kind: 'FIX_MAPPING_ENTRY' });
        continue;
      }
      const selected: TestSelection = { id: entry.scenario, test: entry.test ?? defaults[entry.scenario],
        ...(entry.assertion ? { assertion: entry.assertion } : {}) };
      const property = properties.get(entry.scenario);
      if (property) {
        if (!entry.generators) {
          fail('ORCA_PROPERTY_GENERATOR_MAPPING_MISSING', `Property needs generator source mappings: ${entry.scenario}`, {
            obligation_id: entry.scenario, expected: { generator_sources: 'nonempty' }, observed: { generator_sources: [] },
            repair_kind: 'ADD_GENERATOR_MAPPING' });
          continue;
        }
        const corpus = entry.corpus ?? `orca/corpus/${entry.scenario}.json`;
        try {
          corpusPath(root, corpus);
        } catch (error) {
          fail('ORCA_PROPERTY_CORPUS_PATH_INVALID', (error as Error).message, { obligation_id: entry.scenario, observed: { corpus },
            repair_kind: 'FIX_MAPPING_ENTRY' });
          continue;
        }
        let unreadable = false;
        for (const generator of entry.generators) {
          try {
            inputs[generator] = hashBytes(readFileSync(selectedFile(root, generator)));
          } catch (error) {
            fail('ORCA_PROPERTY_GENERATOR_UNREADABLE', (error as Error).message, { obligation_id: entry.scenario,
              observed: { generator }, repair_kind: 'ADD_GENERATOR_MAPPING' });
            unreadable = true;
            break;
          }
        }
        if (unreadable) continue;
        try {
          inputs[corpus] = existsSync(resolve(root, corpus)) ? hashBytes(readFileSync(selectedFile(root, corpus))) : null;
        } catch (error) {
          fail('ORCA_PROPERTY_CORPUS_PATH_INVALID', (error as Error).message, { obligation_id: entry.scenario, observed: { corpus },
            repair_kind: 'FIX_MAPPING_ENTRY' });
          continue;
        }
        selected.property = { runs: property.runs!, maxDiscardRatio: property.maxDiscardRatio ?? 0,
          coverage: property.coverage, generators: [...new Set(entry.generators)], corpus };
      }
      mapped.add(entry.scenario);
      const o = byId.get(entry.scenario);
      if (o) {
        o.selectionRaw = selected;
        o.selection = { test: selected.test, ...(selected.assertion ? { assertion: selected.assertion } : {}), mapping: 'explicit' };
        if (o.property && selected.property) {
          o.property.generators = selected.property.generators;
          o.property.corpus = selected.property.corpus;
        }
      }
      if (entry.status === 'passing') bookkeepingPassing.push(entry.scenario);
    }
  }
  inputs[rel(intent)] = intentBytes ? hashBytes(intentBytes) : null;
  if (fields) {
    for (const id of mandatory) if (!mapped.has(id) && !diagnosed.has(id)) {
      const message = `Lightweight criterion needs an explicit test mapping: ${id}`;
      report({ code: 'ORCA_CRITERION_MAPPING_MISSING', severity: 'error', phase: 'mapping', obligation_id: id, message,
        location: byId.get(id)?.source, expected: { test: 'explicit path' }, observed: { test: null }, repair_kind: 'ADD_TEST_MAPPING' }, message);
    }
  }
  for (const id of properties.keys()) if (!mapped.has(id) && !diagnosed.has(id)) {
    const message = `Property needs generator source mappings: ${id}`;
    report({ code: 'ORCA_PROPERTY_GENERATOR_MAPPING_MISSING', severity: 'error', phase: 'mapping', obligation_id: id, message,
      location: byId.get(id)?.source, expected: { generator_sources: 'nonempty' }, observed: { generator_sources: [] },
      repair_kind: 'ADD_GENERATOR_MAPPING' }, message);
  }
  for (const o of obligations) {
    // A diagnosed entry gets no default selection: its explicit mapping failed, so a default would be a second, false finding.
    if (o.mandatory && !o.selection && defaults[o.id] && byId.get(o.id) === o && !diagnosed.has(o.id)) o.selection = { test: defaults[o.id], mapping: 'default' };
  }
  // A selected test must be a readable file inside the project; checked without running it. verify
  // reports the same problem when it executes, so this does not change what verify throws.
  const checkedTests = new Set<string>();
  for (const o of obligations) {
    const test = o.mandatory && byId.get(o.id) === o ? o.selection?.test : undefined;
    if (!test || checkedTests.has(`${o.id}\0${test}`)) continue;
    checkedTests.add(`${o.id}\0${test}`);
    try {
      selectedFile(root, test);
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      report({ code: 'ORCA_TEST_FILE_UNREADABLE', severity: 'error', phase: 'mapping', obligation_id: o.id,
        message: missing ? `Selected test file does not exist: ${test}` : (error as Error).message,
        location: o.source, observed: { test, mapping: o.selection!.mapping }, repair_kind: 'ADD_TEST_MAPPING' });
    }
  }
  return finish();
}

interface InternalObligation extends Obligation {
  /** The exact selection verify executes; kept off the printed inventory. */
  selectionRaw?: TestSelection;
}

/** The printable result: internal fields removed, keys in a fixed order. */
export function serializeContract(result: ContractResult): string {
  const clean = {
    ...result,
    obligations: result.obligations.map(o => {
      const { selectionRaw: _drop, ...rest } = o as InternalObligation;
      return rest;
    }),
  };
  return JSON.stringify(clean, null, 2);
}
