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
  /**
   * The recorded output this item is, or is derived from. One tool call can produce several
   * outputs, so the output id, not the call id, is what binds an item to the run's record.
   */
  source: { tool: string; call_id: string; output_id: string };
  /** sha256 of the exact bytes the reviewer was given. */
  digest: string;
  availability: 'available' | 'missing' | 'failed';
  /** For derived evidence: the manifest item it was converted from. */
  derived_from?: string;
  conversion?: {
    tool: string;
    version: string;
    status: 'ok' | 'partial' | 'failed';
    /** sha256 of the bytes the converter read. Must equal the digest of the item named in derived_from. */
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
  /** Unique per output, also when one call produced several. */
  output_id: string;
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
  /**
   * A trusted delivery receipt from the channel that fed the reviewer: item id to the sha256 of
   * the bytes it delivered. An item with neither its bytes nor a delivery record has no proof it
   * reached the reviewer, whatever its own availability says.
   */
  delivered?: Record<string, string>;
}

export interface ManifestFinding {
  check: string;
  item?: string;
  output_id?: string;
  detail: string;
}

export interface ManifestResult {
  verdict: ManifestVerdict;
  review_id: string;
  /** Contradictions: any one FAILs the manifest. */
  failures: ManifestFinding[];
  /** Evidence the reviewer did not have in full. In a required review any one blocks a PASS. */
  gaps: ManifestFinding[];
  /** rebound: items whose digest was recomputed from bytes or matched to a delivery record. */
  coverage: { outputs: number; items: number; modalities: Modality[]; rebound: number };
  detail: string;
}

const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const ident = (v: unknown) => typeof v === 'string' && v.length > 0;
const hex64 = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const modality = (v: unknown): v is Modality => (MODALITIES as readonly string[]).includes(v as string);

function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record !== undefined && record !== null && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function malformedItem(it: Record<string, unknown>): string | undefined {
  if (typeof it !== 'object' || it === null || Array.isArray(it)) return 'item is not an object';
  if (!ident(it.id)) return 'item needs an id';
  if (!modality(it.modality)) return `item ${String(it.id)} has unknown modality ${String(it.modality)}`;
  const src = it.source as Record<string, unknown> | undefined;
  if (typeof src !== 'object' || src === null || !ident(src.tool) || !ident(src.call_id) || !ident(src.output_id)) return `item ${String(it.id)} names no source tool call and output`;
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
  const outputs = new Map<string, ToolOutputRecord>();
  for (const o of expect.outputs) {
    if (!ident(o?.output_id)) throw new Error('every recorded output needs an output_id');
    if (outputs.has(o.output_id)) throw new Error(`output_id ${o.output_id} appears twice in the run's record`);
    outputs.set(o.output_id, o);
  }

  // Delivery: the item's own availability claim is not proof. Its bytes, or a trusted delivery
  // record, must show what the reviewer received.
  let rebound = 0;
  for (const it of items) {
    if (it.availability !== 'available') { gaps.push({ check: 'unavailable', item: it.id, detail: `${it.modality} item ${it.id} is ${it.availability}` }); continue; }
    // Item ids come from the untrusted manifest: look them up as own keys only, so an id like
    // "__proto__" cannot reach the prototype chain.
    const bytes = own(expect.contents, it.id);
    const receipt = own(expect.delivered, it.id);
    if (bytes !== undefined) {
      rebound++;
      if (typeof bytes !== 'string' && !(bytes instanceof Uint8Array)) failures.push({ check: 'content-binding', item: it.id, detail: `what was given as the bytes of ${it.id} is not a string or a byte buffer` });
      else if (sha256(bytes) !== it.digest) failures.push({ check: 'content-binding', item: it.id, detail: `bytes given for ${it.id} hash to ${sha256(bytes)}, manifest says ${it.digest}` });
    } else if (receipt !== undefined) {
      rebound++;
      if (receipt !== it.digest) failures.push({ check: 'delivery-binding', item: it.id, detail: `the delivery record for ${it.id} says ${receipt}, manifest says ${it.digest}` });
    } else {
      gaps.push({ check: 'undelivered', item: it.id, detail: `nothing shows the reviewer received ${it.id}: no bytes and no delivery record` });
    }
  }

  for (const it of items) {
    if (it.role !== 'data') {
      const check = it.role === 'instruction' ? 'instruction-from-tool-output' : (it.derived_from ? 'authorization-from-derived' : 'authorization-from-tool-output');
      failures.push({ check, item: it.id, detail: `${it.modality} item ${it.id} from ${it.source.tool} is marked ${it.role}; tool output is data only` });
    }
    const derived = it.derived_from !== undefined || it.conversion !== undefined;
    if (!derived) {
      const out = outputs.get(it.source.output_id);
      if (!out) { failures.push({ check: 'unknown-source', item: it.id, output_id: it.source.output_id, detail: `no output ${it.source.output_id} in the run's record` }); continue; }
      if (out.tool !== it.source.tool || out.call_id !== it.source.call_id) {
        failures.push({ check: 'source-binding', item: it.id, detail: `output ${out.output_id} came from ${out.tool} call ${out.call_id}, manifest says ${it.source.tool} call ${it.source.call_id}` });
      }
      if (DERIVED_ONLY.has(it.modality)) failures.push({ check: 'derived-as-original', item: it.id, detail: `a ${it.modality} is a conversion and must name what it came from` });
      if (out.modality !== it.modality) failures.push({ check: 'modality-binding', item: it.id, detail: `output ${out.output_id} is ${out.modality}, manifest lists ${it.modality}` });
      if (out.digest !== it.digest) failures.push({ check: 'digest-binding', item: it.id, detail: `output ${out.output_id} is ${out.digest}, manifest gave the reviewer ${it.digest}` });
      continue;
    }
    if (!it.derived_from || !it.conversion) {
      failures.push({ check: 'conversion-provenance', item: it.id, detail: `derived item ${it.id} needs both derived_from and conversion` });
      continue;
    }
    const parent = byId.get(it.derived_from);
    if (!parent) { failures.push({ check: 'conversion-lineage', item: it.id, detail: `derived item ${it.id} names ${it.derived_from}, which the manifest does not list` }); continue; }
    // Each conversion edge is checked against the bytes of the item it names, not the original output.
    if (it.conversion.input_digest !== parent.digest) {
      failures.push({ check: 'conversion-binding', item: it.id, detail: `converter read ${it.conversion.input_digest}, ${parent.id} is ${parent.digest}` });
    }
    // The lineage must end, without a cycle, at an original item for the exact recorded output.
    const visited = new Set<string>([it.id]);
    let node: ManifestItem | undefined = parent;
    let broken: string | undefined;
    while (node && (node.derived_from !== undefined || node.conversion !== undefined)) {
      if (visited.has(node.id)) { broken = `lineage of ${it.id} loops back to ${node.id}`; break; }
      visited.add(node.id);
      node = node.derived_from ? byId.get(node.derived_from) : undefined;
    }
    if (!broken && !node) broken = `lineage of ${it.id} does not reach an original item`;
    if (!broken && node && node.source.output_id !== it.source.output_id) broken = `${it.id} claims output ${it.source.output_id}, its lineage starts at ${node.source.output_id}`;
    if (!broken && node && !outputs.has(node.source.output_id)) broken = `lineage of ${it.id} starts at ${node.id}, which is not a recorded output`;
    if (broken) failures.push({ check: 'conversion-lineage', item: it.id, detail: broken });
    if (it.conversion.status !== 'ok' || it.conversion.truncated) {
      gaps.push({ check: 'conversion-incomplete', item: it.id, detail: `${it.conversion.tool} ${it.conversion.version} conversion is ${it.conversion.truncated ? 'truncated' : it.conversion.status}` });
    }
  }

  // Every policy-relevant output must be listed as an original, by its own output id.
  for (const out of expect.outputs) {
    if (out.policy_relevant === false) continue;
    const original = items.some(i => i.source.output_id === out.output_id && i.derived_from === undefined && i.conversion === undefined);
    if (!original) gaps.push({ check: 'omitted-output', output_id: out.output_id, detail: `${out.modality} output ${out.output_id} of ${out.tool} (${out.call_id}) is not in the manifest` });
  }
  return done(items, rebound);
}
