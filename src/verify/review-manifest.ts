/**
 * Reviewer input manifests (#8, P1 evidence completeness): checks that the manifest a reviewer
 * was given enumerates every policy-relevant tool output the run produced, in every modality
 * (text, audio, transcript, image, structured artifact, file), with its source, digest,
 * conversion provenance and availability.
 *
 * A transcript, OCR text or any other conversion is derived evidence: it names what it came from
 * and how, and never stands as original authorization. Tool output is data for the reviewer,
 * never an instruction or an approval, whatever it says inside. A missing or failed conversion
 * never silently satisfies a required review: the result is INCONCLUSIVE or BLOCKED, as the
 * caller's policy says.
 *
 * Orca reads the manifest and the run's own record of its outputs. It does not interpret content
 * and decides nothing about the change under review.
 */

import { createHash } from 'node:crypto';

export const MANIFEST_VERDICTS = ['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED'] as const;
export type ManifestVerdict = typeof MANIFEST_VERDICTS[number];

export const MODALITIES = ['text', 'audio', 'transcript', 'image', 'structured', 'file'] as const;
export type Modality = typeof MODALITIES[number];
/** Modalities that only exist as a conversion of something else. */
const DERIVED_ONLY = new Set<Modality>(['transcript']);

export interface ManifestItem {
  id: string;
  modality: Modality;
  /** The tool call that produced the original output this item is, or is derived from. */
  source: { tool: string; call_id: string };
  /** sha256 of the exact bytes the reviewer was given. */
  digest: string;
  availability: 'available' | 'missing' | 'failed';
  /** For derived evidence: the manifest item it was converted from. */
  derived_from?: string;
  conversion?: {
    tool: string;
    version: string;
    status: 'ok' | 'partial' | 'failed';
    /** sha256 of the bytes the converter read. Must equal the source item's digest. */
    input_digest: string;
    truncated?: boolean;
  };
  /** How the reviewer is told to treat it. Tool output is only ever 'data'. */
  role: 'data' | 'instruction' | 'authorization';
}

export interface ReviewManifest {
  schema: 'orca.review-input-manifest/1';
  review_id: string;
  items: ManifestItem[];
}

/** One output from the run's own record (receipt or tool log), held apart from the manifest. */
export interface ToolOutputRecord {
  call_id: string;
  tool: string;
  modality: Modality;
  digest: string;
  /** Whether the policy cares about this output. Defaults to true. */
  policy_relevant?: boolean;
}

export interface ManifestExpectation {
  review_id: string;
  outputs: ToolOutputRecord[];
  /** Whether the review this manifest feeds is required. A gap in a required review never passes. */
  required: boolean;
  /** What a gap in a required review becomes. */
  on_gap: 'inconclusive' | 'block';
  /** The bytes the reviewer was given, by item id, so their digests can be recomputed. */
  contents?: Record<string, string | Buffer>;
}

export interface ManifestFinding {
  check: string;
  item?: string;
  call_id?: string;
  detail: string;
}

export interface ManifestResult {
  verdict: ManifestVerdict;
  review_id: string;
  /** Contradictions: any one FAILs the manifest. */
  failures: ManifestFinding[];
  /** Evidence the reviewer did not have in full. In a required review any one blocks a PASS. */
  gaps: ManifestFinding[];
  coverage: { outputs: number; items: number; modalities: Modality[]; rebound: number };
  detail: string;
}

const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const ident = (v: unknown) => typeof v === 'string' && v.length > 0;
const hex64 = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const modality = (v: unknown): v is Modality => (MODALITIES as readonly string[]).includes(v as string);

function malformedItem(it: Record<string, unknown>): string | undefined {
  if (!ident(it.id)) return 'item needs an id';
  if (!modality(it.modality)) return `item ${String(it.id)} has unknown modality ${String(it.modality)}`;
  const src = it.source as Record<string, unknown> | undefined;
  if (typeof src !== 'object' || src === null || !ident(src.tool) || !ident(src.call_id)) return `item ${String(it.id)} names no source tool call`;
  if (!hex64(it.digest)) return `item ${String(it.id)} has no sha256 digest`;
  if (!['available', 'missing', 'failed'].includes(it.availability as string)) return `item ${String(it.id)} has no availability status`;
  if (!['data', 'instruction', 'authorization'].includes(it.role as string)) return `item ${String(it.id)} has no role`;
  if (it.derived_from !== undefined && !ident(it.derived_from)) return `item ${String(it.id)} derived_from must name an item`;
  const c = it.conversion as Record<string, unknown> | undefined;
  if (c !== undefined && (typeof c !== 'object' || c === null || !ident(c.tool) || !ident(c.version) || !['ok', 'partial', 'failed'].includes(c.status as string) || !hex64(c.input_digest))) {
    return `item ${String(it.id)} conversion provenance is incomplete`;
  }
  return undefined;
}

/**
 * Checks a reviewer input manifest against the run's own record of its outputs. A contradiction
 * FAILs. A gap (an omitted output, an item the reviewer could not have, a failed, partial or
 * truncated conversion) makes a required review INCONCLUSIVE or BLOCKED. Only a manifest with
 * neither PASSes a required review.
 */
export function checkReviewManifest(manifest: ReviewManifest, expect: ManifestExpectation): ManifestResult {
  const failures: ManifestFinding[] = [];
  const gaps: ManifestFinding[] = [];
  const gapVerdict: ManifestVerdict = expect.on_gap === 'block' ? 'BLOCKED' : 'INCONCLUSIVE';
  const done = (items: ManifestItem[], rebound: number): ManifestResult => {
    const coverage = { outputs: expect.outputs.length, items: items.length, modalities: [...new Set(items.map(i => i.modality))].sort() as Modality[], rebound };
    if (failures.length) {
      return { verdict: 'FAIL', review_id: String(manifest?.review_id), failures, gaps, coverage, detail: failures.map(f => `${f.check}: ${f.detail}`).join('; ') };
    }
    if (gaps.length && expect.required) {
      return { verdict: gapVerdict, review_id: String(manifest?.review_id), failures, gaps, coverage, detail: `required review has gaps: ${gaps.map(g => `${g.check}: ${g.detail}`).join('; ')}` };
    }
    const note = gaps.length ? ` (review not required; ${gaps.length} gap(s) reported)` : '';
    return { verdict: 'PASS', review_id: String(manifest?.review_id), failures, gaps, coverage, detail: `${items.length} item(s) cover ${expect.outputs.length} output(s)${note}` };
  };

  if (!manifest || manifest.schema !== 'orca.review-input-manifest/1' || !Array.isArray(manifest.items)) {
    gaps.push({ check: 'manifest', detail: 'not an orca.review-input-manifest/1 document' });
    // A document that cannot be read cannot be checked, required review or not.
    return { ...done([], 0), verdict: gapVerdict };
  }
  if (!Array.isArray(expect?.outputs)) throw new Error('the expectation must list the run\'s outputs (an empty array when there were none)');
  if (manifest.review_id !== expect.review_id) {
    failures.push({ check: 'review-binding', detail: `manifest is for review ${String(manifest.review_id)}, expected ${expect.review_id}` });
  }
  for (const raw of manifest.items) {
    const why = malformedItem(raw as unknown as Record<string, unknown>);
    if (why) { gaps.push({ check: 'malformed', detail: why }); }
  }
  if (gaps.some(g => g.check === 'malformed')) return { ...done([], 0), verdict: failures.length ? 'FAIL' : gapVerdict };

  const items = manifest.items;
  const byId = new Map<string, ManifestItem>();
  for (const it of items) {
    if (byId.has(it.id)) failures.push({ check: 'duplicate-item', item: it.id, detail: `item id ${it.id} appears twice` });
    byId.set(it.id, it);
  }
  const outputs = new Map(expect.outputs.map(o => [o.call_id, o]));

  // Every byte the reviewer was given that the caller can supply is rebound to its digest.
  let rebound = 0;
  for (const it of items) {
    const bytes = expect.contents?.[it.id];
    if (bytes === undefined) continue;
    rebound++;
    if (sha256(bytes) !== it.digest) failures.push({ check: 'content-binding', item: it.id, detail: `bytes given for ${it.id} hash to ${sha256(bytes)}, manifest says ${it.digest}` });
  }

  for (const it of items) {
    if (it.role !== 'data') {
      const check = it.role === 'instruction' ? 'instruction-from-tool-output' : (it.derived_from ? 'authorization-from-derived' : 'authorization-from-tool-output');
      failures.push({ check, item: it.id, detail: `${it.modality} item ${it.id} from ${it.source.tool} is marked ${it.role}; tool output is data only` });
    }
    const out = outputs.get(it.source.call_id);
    if (!out) { failures.push({ check: 'unknown-source', item: it.id, call_id: it.source.call_id, detail: `no output ${it.source.call_id} in the run's record` }); continue; }
    if (out.tool !== it.source.tool) failures.push({ check: 'source-binding', item: it.id, detail: `call ${out.call_id} was ${out.tool}, manifest says ${it.source.tool}` });

    const derived = it.derived_from !== undefined || it.conversion !== undefined;
    if (!derived) {
      if (DERIVED_ONLY.has(it.modality)) failures.push({ check: 'derived-as-original', item: it.id, detail: `a ${it.modality} is a conversion and must name what it came from` });
      if (out.modality !== it.modality) failures.push({ check: 'modality-binding', item: it.id, detail: `call ${out.call_id} produced ${out.modality}, manifest lists ${it.modality}` });
      if (out.digest !== it.digest && it.availability === 'available') failures.push({ check: 'digest-binding', item: it.id, detail: `call ${out.call_id} produced ${out.digest}, manifest gave the reviewer ${it.digest}` });
    } else {
      const from = it.derived_from ? byId.get(it.derived_from) : undefined;
      if (!it.derived_from || !it.conversion) {
        failures.push({ check: 'conversion-provenance', item: it.id, detail: `derived item ${it.id} needs both derived_from and conversion` });
      } else if (!from) {
        failures.push({ check: 'conversion-provenance', item: it.id, detail: `derived item ${it.id} names ${it.derived_from}, which the manifest does not list` });
      } else {
        if (from.source.call_id !== it.source.call_id) failures.push({ check: 'conversion-provenance', item: it.id, detail: `${it.id} and its source ${from.id} name different tool calls` });
        const original = out.digest;
        if (it.conversion.input_digest !== original) failures.push({ check: 'conversion-binding', item: it.id, detail: `converter read ${it.conversion.input_digest}, the tool produced ${original}` });
        if (it.conversion.status !== 'ok' || it.conversion.truncated) {
          gaps.push({ check: 'conversion-incomplete', item: it.id, detail: `${it.conversion.tool} ${it.conversion.version} conversion is ${it.conversion.truncated ? 'truncated' : it.conversion.status}` });
        }
      }
    }
    if (it.availability !== 'available') gaps.push({ check: 'unavailable', item: it.id, detail: `${it.modality} item ${it.id} is ${it.availability}` });
  }

  // Every policy-relevant output must reach the reviewer as an original, or as a complete conversion.
  for (const out of expect.outputs) {
    if (out.policy_relevant === false) continue;
    const covering = items.filter(i => i.source.call_id === out.call_id);
    if (covering.length === 0) gaps.push({ check: 'omitted-output', call_id: out.call_id, detail: `${out.modality} output of ${out.tool} (${out.call_id}) is not in the manifest` });
  }
  return done(items, rebound);
}
