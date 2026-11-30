# Changelog

All notable changes to LTMi-XT are documented in this file.

The file format itself follows semantic versioning. The reference TypeScript
implementation tracks the format version. Patch revisions (e.g., 0.3.1)
amend documentation and empirical findings without changing the format.

## [0.3.1-r1] — 2026-11-30 — reference brought into conformance with the spec

Found by an external verification pass that rebuilt every derivation
independently in Python and checked existing bundles byte by byte.

### Fixed (breaking for ids and lattice coords produced by earlier reference builds)

- **BLAKE2b-128.** `blake2b128Hex` truncated a blake2b512 digest. The spec
  and the Python implementation use native BLAKE2b with digest_size=16, a
  different function. Added `format/blake2b.ts` (RFC 7693); ids now match
  Python `hashlib` (3,000-case fuzz, 0 mismatches; same fuzz on the old code:
  3,000 of 3,000 mismatched).
- **Lattice coordinates** now follow spec §2.4 exactly (lowercase "/"-joined
  prefixes, first 4 digest bytes big-endian mod 64). The old construction
  hashed "ltmi/topic:" prefixes case-sensitively and took one byte.
- **Byte offsets.** The crystallizer reported JavaScript string indices
  (UTF-16 units), not UTF-8 bytes, and when it could not find a statement it
  fell back to the model's own offsets or to `[slabStart, slabStart+120)`.
  On the C1-C3 production corpora 28 of 48 loci pointed at text that did not
  contain their claim. Offsets are now UTF-8 bytes; a statement is placed on
  an exact match or on the sentence (or adjacent pair) holding at least 80%
  of its content tokens, and is dropped otherwise. No invented spans.
- **Horizon lifecycle** (spec §2.5) was specified but unimplemented. Added
  the `archived` horizon, `applyLifecycle()` (short decay, long → archived
  after 90 days unreferenced), decay reinforcement in `touch()`, archived
  exclusion in `retrieve()` (opt back in with `includeArchived`), and
  `getById()`.
- **Determinism.** `manifest.created` read the wall clock; it now comes from
  `opts.chrono.now`, and two builds of the same input are byte-identical.
- **Versions.** Writer emits `ltmi/0.3.1`; reader accepts 0.1 through 0.3.1.

### Added

- `tests/conformance.test.mts`: golden values from Python hashlib and the
  spec pseudocode, the RFC 7693 vector, UTF-8 offsets on non-ASCII text,
  dropped unlocatable statements, lifecycle and archived retrieval.
- `tools/python/ltmi_validate.py` + `ltmi_core.py`: the conformance validator
  promised in file-format-spec §13, with source-span grounding checks and a
  BLAKE2b-256 Merkle root over loci for corpus-level proofs.

### Migration

Bundles from earlier reference builds keep valid statements and breadcrumbs
but their ids, lattice coords and many offsets do not verify. Re-derive them
with a migration tool that re-locates each statement in its source and drops
what it cannot ground (see the 2026-11 verification report).

## [0.3.1] — 2026-05-12

### Reframed (file format unchanged)

- **`lattice` field semantics.** Reframed from "model-conditioning signal"
  (v0.1 framing) to "per-locus deterministic identifier." The bytes on
  disk are unchanged; downstream consumers should NOT assume the lattice
  coord carries semantic information their model will exploit. See
  [`docs/empirical-findings-2026-05-12.md`](docs/empirical-findings-2026-05-12.md)
  for the three-way ablation (BLAKE2b / PCA-3D / uniform-random per-locus)
  that drove this reframing.

### Added

- `latticeRandomPerLocus(locusId, dim, seed)` in `reference/ts/src/format/lattice.ts`
  — uniform-random per-locus 3D coord, deterministic by (locusId, seed).
  The negative-control coord scheme used in the 2026-05-12 ablation;
  shipped as a primitive for downstream labs that want to replicate.
- `multiResolutionCoord(coord, fineDim)` — decomposes a fine-grained 3D
  coord into coarse/medium/fine levels (4³ / 16³ / 64³ by default).
  Useful for visualization and multi-scale consumers.
- Both helpers exported from `index.ts` with a `MultiResCoord` type.
- 2 smoke tests for the new helpers (determinism, in-range, math correctness).
- `docs/empirical-findings-2026-05-12.md` — full ablation results,
  Mercury 2 adversarial review, and v0.4 pre-registered remediation plan.

### Updated

- `docs/file-format-spec.md` — title bumped to v0.3.1; added §0 amendment
  summary at the top.
- `reference/ts/src/format/lattice.ts` — header comment block updated
  with EMPIRICAL STATUS section noting recommended vs not-recommended uses.
- `docs/paper.md` §12 — roadmap rewritten to reflect v0.4 conditioning
  redesign (attention-bias direction + V1-V6 LoRA remediation experiment).

### Walked back

- v0.3's recommendation that PCA-3D be the new default coord scheme.
  Today's downstream-perplexity test (paired bootstrap, n=36, 4 metrics)
  shows PCA-3D and BLAKE2b are statistically indistinguishable. BLAKE2b
  is restored as the recommended default for the T2 use case (zero
  encoder dependency, zero basis-file shipping).

## [0.2.0] — 2026-05-11

### Updated

- Two-role separation for the lattice field clarified: Role A (retrieval
  index) deprecated in favor of TF-IDF cosine; Role B (model-conditioning
  tag) retained. See `docs/file-format-spec.md` §0 v0.2 amendment.

## [0.1.0] — 2026-05-08

### Added

- Initial open release of the LTMi-XT format and reference TypeScript
  implementation. Pipeline stages: crystallize → topologize → chronologize
  → index. Apache 2.0 license on code, CC BY 4.0 on spec.
- Reference CLI under `apps/cli/`.
- File format spec `docs/file-format-spec.md`.
- Paper `docs/paper.md`.
- Benchmarks `docs/benchmarks-v0.1.md`.
