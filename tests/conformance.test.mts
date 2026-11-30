// Spec-conformance tests: golden values from an independent implementation.
//
// @author Thomas G. and Sophia, SOPHIA XT LLC (sophiaxt.com)
//
// The smoke tests check the reference against itself, which let it drift
// from the spec (truncated blake2b512, non-spec lattice, string-index
// offsets, invented fallback spans, no archived horizon) with every test
// green. These tests pin values computed by Python hashlib and the spec
// pseudocode (ltmi-verify-2026-11/results/golden_vectors.json), plus the
// RFC 7693 test vector, so a drift fails loudly.
//
// Run: node --test --import tsx tests/conformance.test.mts

import test from "node:test";
import assert from "node:assert/strict";
import {
  applyLifecycle,
  blake2bHex,
  blake2b128Hex,
  buildBundle,
  crystallize,
  deriveCorpusId,
  deriveLocusId,
  deriveSourceId,
  getById,
  latticeCoord,
  retrieve,
  serializeJsonl,
  touch,
  type Locus,
  type Provider,
} from "../reference/ts/src/index.js";

test("BLAKE2b-512 matches RFC 7693 Appendix A ('abc')", () => {
  assert.equal(
    blake2bHex("abc", 64),
    "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d1" +
      "7d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
  );
});

test("BLAKE2b-128 matches Python hashlib.blake2b(digest_size=16)", () => {
  assert.equal(blake2b128Hex(""), "cae66941d9efbd404e4d88758ea67670");
  assert.equal(blake2b128Hex("abc"), "cf4ab791c62b8d2b2109c90275287816");
  assert.equal(blake2b128Hex("Kraków café — ΟΔΟΣ 😀"), "43180f67bca0cab4c5c743fea4e861dd");
  assert.equal(blake2b128Hex("x".repeat(300)), "c2f093e41879e412280bfcc0ed6533e4"); // multi-block
});

test("lattice coord matches spec §2.4 pseudocode, including Greek final sigma", () => {
  assert.deepEqual(latticeCoord(["AI", "Diffusion", "Cassandra T1", "Architecture"]), [24, 8, 11]);
  assert.deepEqual(latticeCoord(["Biology", "Cells", "Mitosis", null]), [54, 17, 28]);
  assert.deepEqual(latticeCoord(["ΟΔΟΣ", "Σοφία", "ΣΣ", "x"]), [17, 27, 33]);
  assert.deepEqual(latticeCoord(["Chemistry", "Redox", "Oxidants", "def"]), [12, 51, 1]);
});

test("ids match the spec derivation", () => {
  assert.equal(
    deriveLocusId(["AI", "Diffusion", "Cassandra T1", "Architecture"], "Cassandra T1 uses 28 transformer layers.", { id: "s-test", offset: [0, 50] }),
    "a-a391e1f29fb461375673a96e81b2edc6",
  );
  assert.equal(deriveSourceId("Café ΟΔΟΣ\n"), "s-2ccc6e496f919296e77dd15f4205f956");
  assert.equal(deriveCorpusId(["a-2", "a-1"]), "c-691369f372dfefb5c3daa96980048902");
});

/** Provider that returns a fixed crystallizer reply and a fixed topologizer reply. */
function mockProvider(statements: string[]): Provider {
  return {
    name: "mock",
    async chat(req) {
      if (req.user.includes("inputText")) {
        return { text: JSON.stringify({ loci: statements.map((s) => ({ statement: s, kind: "fact", confidence: 0.9 })) }) };
      }
      const ids = [...req.user.matchAll(/"id": "(t-\d+)"/g)].map((m) => m[1]);
      return { text: JSON.stringify({ assignments: ids.map((id) => ({ id, breadcrumb: ["Places", "Poland", "Kraków", id] })) }) };
    },
  };
}

const NONASCII = "Kraków is a city in Poland. Café culture grew there after 1990. Żubrówka is a vodka made in Białystok.";

test("offsets are UTF-8 byte offsets that slice back to the statement", async () => {
  const stmts = ["Café culture grew there after 1990.", "Żubrówka is a vodka made in Białystok."];
  const out = await crystallize(NONASCII, { provider: mockProvider(stmts), systemPrompt: "" });
  const bytes = new TextEncoder().encode(NONASCII);
  const dec = new TextDecoder();
  assert.equal(out.length, 2);
  for (const l of out) assert.equal(dec.decode(bytes.slice(l.source.offset[0], l.source.offset[1])), l.statement);
});

test("a rewritten statement gets its supporting span; an unlocatable one is dropped", async () => {
  const stmts = ["Café culture grew in Kraków after 1990.", "The moon is made of basalt and regolith."];
  const out = await crystallize(NONASCII, { provider: mockProvider(stmts), systemPrompt: "" });
  assert.equal(out.length, 1);
  const bytes = new TextEncoder().encode(NONASCII);
  const span = new TextDecoder().decode(bytes.slice(out[0].source.offset[0], out[0].source.offset[1]));
  // "in Kraków" resolves "there" from the previous sentence, so the pair is the honest ground.
  assert.equal(span, "Kraków is a city in Poland. Café culture grew there after 1990.");
});

test("buildBundle is byte-identical across runs with a fixed clock", async () => {
  const opts = {
    crystallizer: { provider: mockProvider(["Kraków is a city in Poland."]), systemPrompt: "" },
    topologizer: { provider: mockProvider([]), systemPrompt: "" },
    chrono: { now: () => new Date("2026-11-30T00:00:00Z") },
  };
  const a = serializeJsonl(await buildBundle([{ text: NONASCII, canonical: true }], opts));
  const b = serializeJsonl(await buildBundle([{ text: NONASCII, canonical: true }], opts));
  assert.equal(a, b);
  assert.match(a, /"created":"2026-11-30T00:00:00.000Z"/);
});

function locus(id: string, horizon: Locus["horizon"], lastRef: string): Locus {
  return {
    id, breadcrumb: ["Places", "Poland", "Kraków", id], lattice: latticeCoord(["Places", "Poland", "Kraków", id]),
    statement: `Kraków fact ${id}.`, kind: "fact", confidence: 0.9, horizon, decay: horizon === "short" ? 0.5 : 1.0,
    source: { id: "s-x", offset: [0, 27] }, first_seen: lastRef, last_referenced: lastRef, references: 0,
  };
}

test("long loci unreferenced > 90 days are archived; provenance unchanged", () => {
  const now = new Date("2026-11-30T00:00:00Z");
  const old = locus("a-old", "long", "2026-08-31T00:00:00Z"); // 91 days
  const recent = locus("a-new", "long", "2026-09-02T00:00:00Z"); // 89 days
  const before = JSON.stringify({ s: old.statement, src: old.source, bc: old.breadcrumb });
  const demoted = applyLifecycle([old, recent], { now });
  assert.deepEqual(demoted, ["a-old"]);
  assert.equal(old.horizon, "archived");
  assert.equal(recent.horizon, "long");
  assert.equal(JSON.stringify({ s: old.statement, src: old.source, bc: old.breadcrumb }), before);
});

test("archived loci leave default retrieval but stay reachable by id", async () => {
  const loci = [locus("a-arch", "archived", "2026-01-01T00:00:00Z"), locus("a-live", "long", "2026-11-01T00:00:00Z")];
  const r = await retrieve("Kraków fact", { loci, k: 10 });
  assert.deepEqual(r.results.map((x) => x.locus.id), ["a-live"]);
  const all = await retrieve("Kraków fact", { loci, k: 10, includeArchived: true });
  assert.equal(all.results.length, 2);
  assert.equal(getById(loci, "a-arch")?.horizon, "archived");
});

test("short decay halves per half-life; three references promote to long", () => {
  const s = locus("a-s", "short", "2026-11-30T00:00:00Z");
  applyLifecycle([s], { now: new Date("2026-11-30T02:00:00Z"), shortHalfLifeHours: 1 });
  assert.ok(Math.abs(s.decay - 0.25) < 1e-12);
  for (let i = 0; i < 3; i++) touch([s], ["a-s"], 3, new Date("2026-11-30T03:00:00Z"));
  assert.equal(s.horizon, "long");
  assert.equal(s.decay, 1.0);
});
