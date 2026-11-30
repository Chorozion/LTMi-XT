// Hash-derived lattice coordinate. See paper §5.2 + docs/empirical-findings-2026-05-12.md.
//
// We hash each cumulative breadcrumb prefix and combine to produce a
// (x, y, z) ∈ [0, 63]³ such that loci sharing the first three breadcrumb
// levels land at the same cell.
//
// EMPIRICAL STATUS (v0.3.1, 2026-05-12)
// -------------------------------------
// The lattice coordinate is a per-locus DETERMINISTIC IDENTIFIER. In our
// reference Cassandra T2 implementation it is NOT a semantic conditioning
// signal — three-way ablation (BLAKE2b vs PCA-3D vs uniform-random per
// locus) showed statistically indistinguishable downstream behavior, with
// unforced inference byte-identical between the random and BLAKE2b arms.
//
// Recommended uses for this coordinate:
//   1. Spatial clustering for retrieval-time topic neighborhood discovery
//      (loci sharing k breadcrumb levels share k lattice coords by
//      construction — that's a MECHANICAL property, not a statistical claim)
//   2. Deterministic per-locus identity (acts as a fingerprint)
//
// NOT recommended:
//   - Treat as a learned semantic embedding the LM will exploit. It won't —
//     not at our scale, not in our v0.1 reference triple-attention
//     implementation. See docs/empirical-findings-2026-05-12.md for the
//     full ablation.

import { createHash } from "node:crypto";
import type { Breadcrumb, LatticeCoord } from "../types.js";
import { blake2b, blake2bHex } from "./blake2b.js";

const utf8 = new TextEncoder();


const LATTICE_DIM = 64;

export function blake2b128Hex(input: string | Uint8Array): string {
  // Native BLAKE2b with digest_size=16, per spec §2.4 and format spec §2.2.
  // Before 2026-11-30 this truncated blake2b512, which is a different function:
  // ids and coords from that version are not reproducible by spec implementations.
  return blake2bHex(input, 16);
}

/**
 * Compute the lattice coordinate for a breadcrumb path (spec v0.3 §2.4).
 *
 * Axis k (k = 1, 2, 3) hashes the lowercase "/"-joined first k breadcrumb
 * levels with BLAKE2b-128 and takes the first 4 digest bytes big-endian mod 64.
 * The fourth `claim` level is not part of the cell address, so claims under
 * one concept share a cell. Null levels hash as empty strings.
 * String.prototype.toLowerCase and Python str.lower() agree here, including
 * Greek final sigma (golden test in tests/conformance.test.mts).
 */
export function latticeCoord(breadcrumb: Breadcrumb): LatticeCoord {
  const parts = breadcrumb.map((b) => b ?? "");
  const axis = (k: number): number => {
    const d = blake2b(utf8.encode(parts.slice(0, k).join("/").toLowerCase()), 16);
    const u32 = ((d[0] << 24) >>> 0) + (d[1] << 16) + (d[2] << 8) + d[3];
    return u32 % LATTICE_DIM;
  };
  return [axis(1), axis(2), axis(3)] as const;
}

/** Chebyshev (L∞) distance between two cells. */
export function chebyshev(a: LatticeCoord, b: LatticeCoord): number {
  return Math.max(
    Math.abs(a[0] - b[0]),
    Math.abs(a[1] - b[1]),
    Math.abs(a[2] - b[2]),
  );
}

/** How many leading breadcrumb levels match. */
export function breadcrumbPrefixMatch(a: Breadcrumb, b: Breadcrumb): number {
  let n = 0;
  for (let i = 0; i < 4; i++) {
    if (a[i] != null && a[i] === b[i]) n++;
    else break;
  }
  return n;
}

export const LATTICE = { DIM: LATTICE_DIM } as const;


// ─────────────────────────────────────────────────────────────────────────
// Alternative coord schemes (v0.3.1) — ablation parity with Python `lensx.ltmi`
// ─────────────────────────────────────────────────────────────────────────

/**
 * Uniform-random per-locus 3D coord, deterministic by (locusId, seed).
 *
 * This is the negative-control coord scheme from the 2026-05-12 three-way
 * ablation. Empirically indistinguishable from BLAKE2b on Cassandra T2
 * downstream metrics — included here for ablation studies and as an
 * honest reference for what the lattice channel does NOT carry.
 *
 * @param locusId  any string uniquely identifying the locus
 * @param dim      lattice dimension (default 64)
 * @param seed     global seed combined with locusId for determinism
 */
export function latticeRandomPerLocus(
  locusId: string,
  dim: number = LATTICE_DIM,
  seed: number = 0xC0FFEE,
): LatticeCoord {
  const key = `${seed.toString(16)}/${locusId}`;
  const h = createHash("sha256").update(key, "utf8").digest("hex");
  // Three independent 4-byte chunks
  const x = parseInt(h.slice(0, 8), 16) % dim;
  const y = parseInt(h.slice(8, 16), 16) % dim;
  const z = parseInt(h.slice(16, 24), 16) % dim;
  return [x, y, z] as const;
}


export interface MultiResCoord {
  coarse: LatticeCoord;
  medium: LatticeCoord;
  fine: LatticeCoord;
}

/**
 * Decompose a fine-grained 3D coord into coarse/medium/fine levels.
 *
 * Multi-resolution decomposition matching the V3 intervention's embedding
 * scheme: coarse 4³, medium 16³, fine 64³ (assuming fineDim=64). Useful
 * for visualization (zooming hierarchies) and for any consumer that wants
 * to operate at multiple lattice scales.
 *
 * @param coord     a fine-grained (x, y, z), each in [0, fineDim)
 * @param fineDim   the fine-level lattice dim (default 64)
 */
export function multiResolutionCoord(
  coord: LatticeCoord,
  fineDim: number = LATTICE_DIM,
): MultiResCoord {
  const coarseDiv = Math.max(1, Math.floor(fineDim / 4));   // 4³ resolution
  const mediumDiv = Math.max(1, Math.floor(fineDim / 16));  // 16³ resolution
  return {
    coarse: [
      Math.floor(coord[0] / coarseDiv),
      Math.floor(coord[1] / coarseDiv),
      Math.floor(coord[2] / coarseDiv),
    ] as const,
    medium: [
      Math.floor(coord[0] / mediumDiv),
      Math.floor(coord[1] / mediumDiv),
      Math.floor(coord[2] / mediumDiv),
    ] as const,
    fine: coord,
  };
}
