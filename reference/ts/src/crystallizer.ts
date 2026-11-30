// Stage 1 — Crystallization: messy prose → atomic loci.
// One LLM round-trip per ~2KB slab. Slabs overlap so pronouns can be resolved
// within a single call.

import type {
  ChatRequest,
  Locus,
  LocusKind,
  Provider,
} from "./types.js";

const SLAB_BYTES_DEFAULT = 2_000;
const SLAB_OVERLAP_DEFAULT = 240;

const VALID_KINDS = new Set<LocusKind>([
  "fact",
  "definition",
  "claim",
  "example",
  "instruction",
  "opinion",
  "uncertainty",
]);

export interface CrystallizerOptions {
  provider: Provider;
  systemPrompt: string;
  slabBytes?: number;
  slabOverlap?: number;
}

/**
 * Output of the crystallizer — a partial locus that has not yet been given a
 * breadcrumb, lattice coordinate, or chronological metadata. Source is
 * attached but the id is not yet derived.
 */
export interface CrystallizedLocus {
  statement: string;
  kind: LocusKind;
  confidence: number;
  source: { id: string; offset: [number, number] };
}

interface RawLocus {
  statement?: unknown;
  kind?: unknown;
  confidence?: unknown;
  source_offset?: unknown;
}

function splitSlabs(text: string, slabBytes: number, overlap: number): Array<{ slab: string; start: number }> {
  if (text.length <= slabBytes) return [{ slab: text, start: 0 }];
  const slabs: Array<{ slab: string; start: number }> = [];
  let i = 0;
  while (i < text.length) {
    const end = Math.min(text.length, i + slabBytes);
    slabs.push({ slab: text.slice(i, end), start: i });
    if (end === text.length) break;
    i = end - overlap;
  }
  return slabs;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Try to recover a fenced JSON block.
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1]);
      } catch {}
    }
    // Try to recover the largest balanced JSON object.
    const start = text.indexOf("{");
    if (start === -1) throw new Error("No JSON object in crystallizer output.");
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (escaped) { escaped = false; continue; }
      if (c === "\\") { escaped = true; continue; }
      if (c === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (c === "{") depth++;
      if (c === "}") {
        depth--;
        if (depth === 0) return JSON.parse(text.slice(start, i + 1));
      }
    }
    throw new Error("Unbalanced JSON object in crystallizer output.");
  }
}

const STOP = new Set(
  ("a an the of to in on at by for with as and or but not is are was were be been being this that these those it its " +
    "from into than then there their they them which who whom what when where how why can could will would should may " +
    "might do does did has have had also such other some any each all more most very").split(" "),
);

/** Lowercased ASCII alphanumeric tokens minus stopwords (same rule as the Python verifier). */
function contentTokens(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => !STOP.has(t));
}

/** Sentence spans of a slab as [start, end) string indices. */
function sentenceSpans(slab: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /[^.!?\n]+(?:[.!?]+["')\]]*|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(slab)) !== null) {
    if (m[0].length === 0) { re.lastIndex++; continue; }
    const lead = m[0].length - m[0].trimStart().length;
    const body = m[0].trim();
    if (body.length > 0) out.push([m.index + lead, m.index + lead + body.length]);
  }
  return out;
}

/** Minimum share of a statement's content tokens that its source span must contain. */
export const MIN_SPAN_RECALL = 0.8;

/**
 * Locate the source span for a statement, in slab string indices.
 *   1. Exact substring of the slab.
 *   2. The single sentence (or adjacent pair) holding >= MIN_SPAN_RECALL of the
 *      statement's content tokens, best recall first, shortest span on ties.
 * Returns null when neither holds. The caller drops the locus rather than
 * inventing a span: before 2026-11-30 this function fell back to the model's
 * own offsets or to [slabStart, slabStart+120), and 28 of the 48 production
 * loci in the C1-C3 corpora pointed at text that did not contain their claim.
 */
function deriveOffset(statement: string, slab: string): [number, number] | null {
  const exact = slab.indexOf(statement);
  if (exact >= 0) return [exact, exact + statement.length];
  const st = contentTokens(statement);
  if (st.length === 0) return null;
  const spans = sentenceSpans(slab);
  const cands: Array<[number, number]> = [...spans];
  for (let i = 0; i + 1 < spans.length; i++) cands.push([spans[i][0], spans[i + 1][1]]);
  let best: [number, number] | null = null;
  let bestRecall = 0;
  for (const [a, b] of cands) {
    const have = new Set(contentTokens(slab.slice(a, b)));
    const recall = st.filter((t) => have.has(t)).length / st.length;
    if (recall > bestRecall || (recall === bestRecall && best && b - a < best[1] - best[0])) {
      best = [a, b];
      bestRecall = recall;
    }
  }
  return best && bestRecall >= MIN_SPAN_RECALL ? best : null;
}

function coerceLocus(raw: RawLocus, slabStart: number, slab: string): CrystallizedLocus | null {
  // Offsets here are full-text STRING indices; crystallize() converts them to UTF-8 bytes.
  if (typeof raw.statement !== "string" || raw.statement.trim().length === 0) return null;
  const statement = raw.statement.trim();
  if (statement.length > 600) return null;

  let kind: LocusKind = "claim";
  if (typeof raw.kind === "string" && VALID_KINDS.has(raw.kind as LocusKind)) {
    kind = raw.kind as LocusKind;
  }

  let confidence = 0.7;
  if (typeof raw.confidence === "number" && raw.confidence >= 0 && raw.confidence <= 1) {
    confidence = raw.confidence;
  }

  const local = deriveOffset(statement, slab);
  if (!local) return null; // sx: unlocatable claim is dropped, never given a made-up span
  const offset: [number, number] = [slabStart + local[0], slabStart + local[1]];

  return {
    statement,
    kind,
    confidence,
    source: { id: "", offset }, // source.id filled in by the indexer
  };
}

export async function crystallizeSlab(
  slab: string,
  slabStart: number,
  opts: CrystallizerOptions,
): Promise<CrystallizedLocus[]> {
  // Some providers (notably Mercury 2) return empty content for plain-text
  // user messages but reliably produce JSON when the user message itself is
  // a JSON object. We wrap the prose accordingly.
  // We deliberately do NOT ask the model for source byte offsets. Reasoning
  // models (e.g. Mercury 2) burn enormous reasoning budgets computing them
  // and run out of completion tokens. Offsets are derived server-side via a
  // simple indexOf below; see coerceLocus.
  const userMsg = JSON.stringify(
    {
      instruction:
        "Convert the input text below into a clean stream of atomic self-contained statements. Resolve pronouns. Split compound claims. Skip non-substantive content. Return only valid JSON matching the requiredJsonSchema.",
      requiredJsonSchema: {
        loci: [
          {
            statement: "string",
            kind: "fact OR definition OR claim OR example OR instruction OR opinion OR uncertainty",
            confidence: "number from 0.0 to 1.0",
          },
        ],
      },
      inputText: slab,
    },
    null,
    2,
  );
  const req: ChatRequest = {
    system: opts.systemPrompt,
    user: userMsg,
    jsonMode: false,
    maxTokens: 2048,
    temperature: 0.1,
  };
  const res = await opts.provider.chat(req);
  if (!res.text || res.text.trim().length === 0) {
    throw new Error("Crystallizer received empty response from provider.");
  }
  const parsed = tryParseJson(res.text) as { loci?: RawLocus[] };
  const arr = Array.isArray(parsed?.loci) ? parsed.loci : [];
  const out: CrystallizedLocus[] = [];
  for (const raw of arr) {
    const c = coerceLocus(raw, slabStart, slab);
    if (c) out.push(c);
  }
  return out;
}

export async function crystallize(
  text: string,
  opts: CrystallizerOptions,
): Promise<CrystallizedLocus[]> {
  const slabs = splitSlabs(
    text,
    opts.slabBytes ?? SLAB_BYTES_DEFAULT,
    opts.slabOverlap ?? SLAB_OVERLAP_DEFAULT,
  );
  const all: CrystallizedLocus[] = [];
  for (const { slab, start } of slabs) {
    const out = await crystallizeSlab(slab, start, opts);
    all.push(...out);
  }
  const toByte = utf8OffsetTable(text);
  for (const l of all) l.source.offset = [toByte[l.source.offset[0]], toByte[l.source.offset[1]]];
  return dedupeByStatement(all);
}

/** UTF-8 byte offset of every string index of `text` (length + 1 entries). */
export function utf8OffsetTable(text: string): number[] {
  const tab = new Array<number>(text.length + 1);
  let acc = 0;
  for (let i = 0; i < text.length; i++) {
    tab[i] = acc;
    const c = text.charCodeAt(i);
    if (c < 0x80) acc += 1;
    else if (c < 0x800) acc += 2;
    else if (c >= 0xd800 && c <= 0xdbff) acc += 4; // high surrogate carries the 4-byte pair
    else if (c >= 0xdc00 && c <= 0xdfff) acc += 0; // low surrogate already counted
    else acc += 3;
  }
  tab[text.length] = acc;
  return tab;
}

function dedupeByStatement(loci: CrystallizedLocus[]): CrystallizedLocus[] {
  const seen = new Set<string>();
  const out: CrystallizedLocus[] = [];
  for (const l of loci) {
    const key = l.statement.replace(/\s+/g, " ").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l);
  }
  return out;
}

export const _internals = { splitSlabs, tryParseJson, coerceLocus, dedupeByStatement, deriveOffset, sentenceSpans, contentTokens };
