"""Spec-exact LTMi-XT primitives: canonical JSON, BLAKE2b ids, lattice, byte spans, Merkle proofs.

@author Thomas G. and Sophia, SOPHIA XT LLC (sophiaxt.com)

This module is the single place where the LTMi-XT v0.3.1 derivation rules
live for the 2026-11 verification. Everything else (validator, crystallizer,
retrieval harness) imports from here, so a spec question has one answer.

What it does:
  - canonical_json: RFC 8785 (JCS) serialization, including ECMAScript number
    formatting, so Python and the TS reference can agree byte for byte.
  - blake2b_128: native BLAKE2b with digest_size=16, as the spec's pseudocode
    says. Not a truncated blake2b512, which is a different function.
  - lattice_for_breadcrumb: spec v0.3 section 2.4 construction, verbatim.
  - locus/source/corpus id derivation (repo format spec section 4.4 and 9).
  - Byte-offset helpers that work on UTF-8 bytes, never on str indices.
  - A content Merkle tree over loci, with per-locus inclusion proofs, so a
    whole training corpus can be checked against one 32-byte root.

What it won't do: call models, touch the network, or mutate inputs.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
from typing import Any, Iterable, Sequence

LATTICE_DIM = 64
SPEC_KINDS_V031 = {"fact", "rule", "definition"}
REPO_KINDS_V01 = {"fact", "definition", "claim", "example", "instruction", "opinion", "uncertainty"}
HORIZONS = {"short", "long", "archived"}


# ─── Canonical JSON (RFC 8785) ──────────────────────────────────────────

def _es_number(x: float | int) -> str:
    """Format a number the way ECMAScript Number.prototype.toString does (JCS rule)."""
    if isinstance(x, bool):
        raise TypeError("bool is not a number here")
    if isinstance(x, int):
        return str(x)
    if not math.isfinite(x):
        raise ValueError("canonical JSON does not allow NaN or Infinity")
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    # repr gives the shortest round-trip digits; re-lay them out per ECMA-262 7.1.12.1.
    r = repr(abs(x))
    if "e" in r or "E" in r:
        mant, exp = r.lower().split("e")
        exp_i = int(exp)
    else:
        mant, exp_i = r, 0
    if "." in mant:
        ip, fp = mant.split(".")
    else:
        ip, fp = mant, ""
    digits = (ip + fp).lstrip("0")
    # n = position of decimal point relative to the digit string start
    lead_zeros = len(ip + fp) - len((ip + fp).lstrip("0"))
    n = len(ip) - lead_zeros + exp_i
    digits = digits.rstrip("0") or "0"
    k = len(digits)
    if k <= n <= 21:
        out = digits + "0" * (n - k)
    elif 0 < n <= 21:
        out = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        out = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        es = ("+" if e >= 0 else "-") + str(abs(e))
        out = digits[0] + ("." + digits[1:] if k > 1 else "") + "e" + es
    return sign + out


def _es_string(s: str) -> str:
    """JSON string escaping as JSON.stringify does it (only quote, backslash, controls)."""
    return json.dumps(s, ensure_ascii=False)


def canonical_json(value: Any) -> str:
    """Serialize value per RFC 8785: sorted keys (UTF-16 order), no whitespace, ES numbers."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return _es_number(value)
    if isinstance(value, str):
        return _es_string(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value.keys(), key=lambda k: k.encode("utf-16-be"))
        return "{" + ",".join(_es_string(k) + ":" + canonical_json(value[k]) for k in keys) + "}"
    raise TypeError(f"cannot canonicalize {type(value).__name__}")


# ─── Hashes and identifiers ─────────────────────────────────────────────

def blake2b_128(data: str | bytes) -> str:
    """Native BLAKE2b-128 hex digest (digest_size=16) of UTF-8 text or raw bytes."""
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.blake2b(data, digest_size=16).hexdigest()


def lattice_for_breadcrumb(breadcrumb: Sequence[str | None], dim: int = LATTICE_DIM) -> tuple[int, int, int]:
    """Spec v0.3 section 2.4: lowercase '/'-joined k-prefix, BLAKE2b-128, first 4 bytes big-endian mod dim."""
    if len(breadcrumb) != 4:
        raise ValueError("breadcrumb must have exactly 4 levels")
    # sx: null trailing levels hash as empty strings; the spec pseudocode assumes strings.
    parts = ["" if b is None else str(b) for b in breadcrumb]
    out = []
    for k in (1, 2, 3):
        prefix = "/".join(parts[:k]).lower()
        h = hashlib.blake2b(prefix.encode("utf-8"), digest_size=16).digest()
        out.append(int.from_bytes(h[:4], "big") % dim)
    return (out[0], out[1], out[2])


def derive_locus_id(breadcrumb: Sequence[Any], statement: str, source: dict) -> str:
    """Repo format spec 4.4: a- + blake2b_128(JCS({breadcrumb, statement, source}))."""
    return "a-" + blake2b_128(canonical_json({
        "breadcrumb": list(breadcrumb),
        "statement": statement,
        "source": {"id": source["id"], "offset": list(source["offset"])},
    }))


def derive_source_id(source_bytes: bytes) -> str:
    """Repo format spec 9: s- + blake2b_128(source bytes)."""
    return "s-" + blake2b_128(source_bytes)


def derive_corpus_id(locus_ids: Iterable[str]) -> str:
    """c- + blake2b_128(JCS(sorted locus ids)), matching the TS deriveCorpusId shape."""
    return "c-" + blake2b_128(canonical_json(sorted(locus_ids)))


# ─── Byte spans ─────────────────────────────────────────────────────────

_WS = re.compile(r"\s+")
_TOK = re.compile(r"[a-z0-9]+")
_STOP = set("""a an the of to in on at by for with as and or but not is are was were be been being this that these
those it its from into than then there their they them which who whom what when where how why can could will would
should may might do does did has have had also such other some any each all more most very""".split())


def is_utf8_boundary(b: bytes, i: int) -> bool:
    """True if byte index i is a valid UTF-8 character boundary in b (0 and len(b) included)."""
    if i == 0 or i == len(b):
        return True
    if i < 0 or i > len(b):
        return False
    return (b[i] & 0xC0) != 0x80


def content_tokens(s: str) -> list[str]:
    """Lowercased alphanumeric tokens minus a small stopword list."""
    return [t for t in _TOK.findall(s.lower()) if t not in _STOP]


def grounding_level(statement: str, source_bytes: bytes, offset: Sequence[int]) -> tuple[str, float]:
    """Classify how the byte span supports the statement.

    Returns (level, token_recall) where level is one of:
      INVALID     offsets out of range, reversed, or not on UTF-8 boundaries
      EXACT       span bytes decode to exactly the statement
      NORMALIZED  equal after whitespace collapse and casefold
      SUPPORTED   >= 0.8 of the statement's content tokens occur in the span
      PARTIAL     >= 0.5
      UNSUPPORTED below 0.5
    """
    a, b = int(offset[0]), int(offset[1])
    if not (0 <= a <= b <= len(source_bytes)) or not is_utf8_boundary(source_bytes, a) or not is_utf8_boundary(source_bytes, b):
        return "INVALID", 0.0
    span = source_bytes[a:b].decode("utf-8")
    if span == statement:
        return "EXACT", 1.0
    if _WS.sub(" ", span).strip().casefold() == _WS.sub(" ", statement).strip().casefold():
        return "NORMALIZED", 1.0
    st = content_tokens(statement)
    if not st:
        return "UNSUPPORTED", 0.0
    sp = set(content_tokens(span))
    recall = sum(1 for t in st if t in sp) / len(st)
    if recall >= 0.8:
        return "SUPPORTED", recall
    if recall >= 0.5:
        return "PARTIAL", recall
    return "UNSUPPORTED", recall


COREF_WINDOW_BYTES = 600


def _stem(t: str) -> str:
    """Crude plural fold so 'losses' grounds 'loss' and 'epochs' grounds 'epoch'."""
    if len(t) > 4 and t.endswith("es") and t[-3] in "sxz":
        return t[:-2]
    if len(t) > 3 and t.endswith("s") and not t.endswith("ss"):
        return t[:-1]
    return t


def coref_supported(statement: str, source_bytes: bytes, offset: Sequence[int], window: int = COREF_WINDOW_BYTES) -> bool:
    """True when a rewritten statement is grounded by its span plus resolved antecedents.

    Rules (no invention): every content token of the statement occurs in the
    span or before it in the same paragraph (at least `window` bytes back); every purely numeric token occurs
    in the span itself (values are the claim; mixed identifiers such as t1 are
    names and may come from context); the span contributes at least two of the
    statement's tokens. Tokens are compared after a crude plural fold.
    """
    a, b = int(offset[0]), int(offset[1])
    if not (0 <= a <= b <= len(source_bytes)) or not is_utf8_boundary(source_bytes, a) or not is_utf8_boundary(source_bytes, b):
        return False
    st = [_stem(t) for t in content_tokens(statement)]
    if not st:
        return False
    span = {_stem(t) for t in content_tokens(source_bytes[a:b].decode("utf-8"))}
    # sx: antecedent window = max(window bytes, start of the current paragraph).
    para = source_bytes.rfind(b"\n\n", 0, a)
    w0 = min(max(0, a - window), 0 if para < 0 else para)
    while w0 < a and not is_utf8_boundary(source_bytes, w0):
        w0 += 1
    ctx = {_stem(t) for t in content_tokens(source_bytes[w0:a].decode("utf-8"))}
    if sum(t in span for t in set(st)) < 2:
        return False
    if any(t.isdigit() and t not in span for t in st):
        return False
    return all(t in span or t in ctx for t in st)


# ─── Content Merkle tree ────────────────────────────────────────────────
# sx: RFC 6962-style domain separation (0x00 leaf, 0x01 node) with BLAKE2b-256.
# 128-bit ids are fine as names; a commitment over a whole corpus wants 256.

def _h256(b: bytes) -> bytes:
    return hashlib.blake2b(b, digest_size=32).digest()


def locus_leaf(locus: dict, source_bytes: bytes | None) -> bytes:
    """Leaf hash binding a locus's immutable content and, when known, the exact source span bytes."""
    a, b = locus["source"]["offset"]
    span_hash = blake2b_128(source_bytes[a:b]) if source_bytes is not None else None
    payload = canonical_json({
        "id": locus["id"],
        "breadcrumb": list(locus["breadcrumb"]),
        "statement": locus["statement"],
        "source": {"id": locus["source"]["id"], "offset": [a, b]},
        "span": span_hash,
    })
    return _h256(b"\x00" + payload.encode("utf-8"))


def merkle_levels(leaves: list[bytes]) -> list[list[bytes]]:
    """All tree levels, bottom first. Odd nodes are promoted unchanged (no duplication)."""
    if not leaves:
        return [[_h256(b"")]]
    levels = [leaves]
    while len(levels[-1]) > 1:
        cur = levels[-1]
        nxt = [_h256(b"\x01" + cur[i] + cur[i + 1]) for i in range(0, len(cur) - 1, 2)]
        if len(cur) % 2:
            nxt.append(cur[-1])
        levels.append(nxt)
    return levels


def merkle_proof(levels: list[list[bytes]], index: int) -> list[tuple[str, str]]:
    """Inclusion proof for leaf `index`: list of (side, hex) siblings from bottom to top."""
    proof = []
    for lvl in levels[:-1]:
        sib = index ^ 1
        if sib < len(lvl):
            proof.append(("L" if sib < index else "R", lvl[sib].hex()))
        index //= 2
    return proof


def merkle_verify(leaf: bytes, proof: list[tuple[str, str]], root_hex: str) -> bool:
    """Recompute the root from a leaf and its proof."""
    h = leaf
    for side, sib_hex in proof:
        sib = bytes.fromhex(sib_hex)
        h = _h256(b"\x01" + sib + h) if side == "L" else _h256(b"\x01" + h + sib)
    return h.hex() == root_hex


def corpus_root(loci: list[dict], sources: dict[str, bytes]) -> tuple[str, list[list[bytes]], list[str]]:
    """Merkle root over loci sorted by id. Returns (root_hex, levels, sorted_ids)."""
    order = sorted(range(len(loci)), key=lambda i: loci[i]["id"])
    leaves = [locus_leaf(loci[i], sources.get(loci[i]["source"]["id"])) for i in order]
    levels = merkle_levels(leaves)
    return levels[-1][0].hex(), levels, [loci[i]["id"] for i in order]
