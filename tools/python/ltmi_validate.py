"""LTMi-XT bundle validator: every conformance clause, every locus, with a Merkle root.

@author Thomas G. and Sophia, SOPHIA XT LLC (sophiaxt.com)

Checks a bundle (JSON {manifest, loci} or JSONL) against the v0.3.1 spec and
the repo format spec, and, when the source texts are supplied, checks that
every byte offset slices back to text that supports its statement. Prints a
JSON report; exit code 0 only when the bundle is fully conformant.

It won't repair anything. Fixing is the producer's job; this only measures.

Usage:
  python ltmi_validate.py BUNDLE [--sources DIR_OR_FILE ...] [--map SRCID=PATH ...] [--strict] [--out report.json]
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

from ltmi_core import (
    HORIZONS, REPO_KINDS_V01, SPEC_KINDS_V031, corpus_root, derive_corpus_id, derive_locus_id,
    coref_supported, derive_source_id, grounding_level, lattice_for_breadcrumb,
)

ISO_Z = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$")
PRONOUN_START = re.compile(r"^(it|this|they|that)\b", re.I)
REQUIRED = ["id", "breadcrumb", "lattice", "statement", "kind", "confidence", "horizon", "decay", "source"]
REQUIRED_V031 = ["first_seen", "last_referenced", "references"]


def load_bundle(path: Path) -> tuple[dict, list[dict]]:
    """Read either the JSON-object form or the JSONL form."""
    text = path.read_text(encoding="utf-8")
    try:
        d = json.loads(text)
        if isinstance(d, dict) and "loci" in d:
            return d.get("manifest", {}), d["loci"]
    except json.JSONDecodeError:
        pass
    lines = [l for l in text.split("\n") if l]
    return json.loads(lines[0]), [json.loads(l) for l in lines[1:]]


def load_sources(paths: list[str], mapping: list[str]) -> dict[str, bytes]:
    """Index source files by their content-derived s- id, plus any explicit SRCID=PATH pins."""
    out: dict[str, bytes] = {}
    for p in paths:
        pp = Path(p)
        files = [f for f in pp.rglob("*") if f.is_file()] if pp.is_dir() else [pp]
        for f in files:
            b = f.read_bytes()
            out[derive_source_id(b)] = b
    for m in mapping:
        sid, p = m.split("=", 1)
        out[sid] = Path(p).read_bytes()
    return out


def validate(manifest: dict, loci: list[dict], sources: dict[str, bytes], strict: bool = False) -> dict:
    """Run every check; strict=True also fails any span that is not byte-EXACT (extractive corpora)."""
    fails: Counter = Counter()
    examples: dict[str, list] = {}
    grounding: Counter = Counter()

    def fail(check: str, i: int, detail: str = "") -> None:
        fails[check] += 1
        ex = examples.setdefault(check, [])
        if len(ex) < 3:
            ex.append({"locus": i, "detail": detail[:200]})

    for i, L in enumerate(loci):
        missing = [k for k in REQUIRED if k not in L]
        if missing:
            fail("required_fields", i, ",".join(missing))
        if any(k not in L for k in REQUIRED_V031):
            fail("v031_chrono_fields", i)
        bc = L.get("breadcrumb")
        if not (isinstance(bc, list) and len(bc) == 4 and bc[0]):
            fail("breadcrumb_shape", i, repr(bc))
            continue
        if any(bc[j] is None and any(x is not None for x in bc[j + 1:]) for j in range(4)):
            fail("breadcrumb_leading_null", i, repr(bc))
        lat = L.get("lattice")
        if not (isinstance(lat, list) and len(lat) == 3 and all(isinstance(v, int) and 0 <= v < 64 for v in lat)):
            fail("lattice_range", i, repr(lat))
        elif tuple(lat) != lattice_for_breadcrumb(bc):
            fail("lattice_derivable", i, f"{lat} != {list(lattice_for_breadcrumb(bc))}")
        st = L.get("statement", "")
        if not isinstance(st, str) or not st.strip():
            fail("statement_empty", i)
        else:
            if len(st) > 600:
                fail("statement_len", i, str(len(st)))
            if PRONOUN_START.match(st):
                fail("statement_pronoun_start", i, st[:80])
        if L.get("kind") not in SPEC_KINDS_V031:
            fail("kind_spec_v031", i, str(L.get("kind")))
        if L.get("kind") not in REPO_KINDS_V01 | SPEC_KINDS_V031:
            fail("kind_any_version", i, str(L.get("kind")))
        for f in ("confidence", "decay"):
            v = L.get(f)
            if not (isinstance(v, (int, float)) and 0 <= v <= 1):
                fail(f + "_range", i, repr(v))
        if L.get("horizon") not in HORIZONS:
            fail("horizon_enum", i, str(L.get("horizon")))
        if L.get("horizon") == "long" and L.get("decay") != 1.0:
            fail("long_decay_is_1", i, repr(L.get("decay")))
        for f in ("first_seen", "last_referenced"):
            if f in L and not (isinstance(L[f], str) and ISO_Z.match(L[f])):
                fail(f + "_iso_z", i, repr(L[f]))
        src = L.get("source")
        if not (isinstance(src, dict) and isinstance(src.get("id"), str) and isinstance(src.get("offset"), list) and len(src["offset"]) == 2):
            fail("source_shape", i, repr(src))
            grounding["NO_SOURCE_FIELD"] += 1
            continue
        if not re.fullmatch(r"s-[0-9a-f]{32}", src["id"]):
            fail("source_id_format", i, src["id"])
        if L.get("id") != derive_locus_id(bc, st, src):
            fail("id_derivable", i, f"{L.get('id')} != {derive_locus_id(bc, st, src)}")
        sb = sources.get(src["id"])
        if sb is None:
            grounding["SOURCE_TEXT_MISSING"] += 1
            continue
        lvl, _ = grounding_level(st, sb, src["offset"])
        if lvl in ("PARTIAL", "UNSUPPORTED") and coref_supported(st, sb, src["offset"]):
            lvl = "SUPPORTED_COREF"
        grounding[lvl] += 1
        if lvl in ("INVALID", "UNSUPPORTED", "PARTIAL") or (strict and lvl != "EXACT"):
            fail("offset_grounding", i, f"{lvl} {src['offset']} :: {st[:80]}")

    ids = [L.get("id", "") for L in loci]
    if len(set(ids)) != len(ids):
        fail("id_unique", -1, f"{len(ids) - len(set(ids))} duplicates")
    if manifest.get("loci") != len(loci):
        fail("manifest_count", -1, f"{manifest.get('loci')} vs {len(loci)}")
    if manifest.get("corpus_id") != derive_corpus_id(ids):
        fail("manifest_corpus_id", -1, f"{manifest.get('corpus_id')} != {derive_corpus_id(ids)}")
    if str(manifest.get("v")) not in ("ltmi/0.1", "ltmi/0.2", "ltmi/0.3", "ltmi/0.3.1"):
        fail("manifest_version", -1, str(manifest.get("v")))

    root = None
    if all(isinstance(L.get("source"), dict) and "id" in L for L in loci) and loci:
        root, _, _ = corpus_root(loci, sources)
    return {
        "n_loci": len(loci),
        "n_sources_supplied": len(sources),
        "conformant": sum(fails.values()) == 0,
        "fail_counts": dict(sorted(fails.items())),
        "grounding": dict(sorted(grounding.items())),
        "examples": examples,
        "merkle_root": root,
    }


def main() -> int:
    """CLI entry point."""
    ap = argparse.ArgumentParser()
    ap.add_argument("bundle")
    ap.add_argument("--sources", nargs="*", default=[])
    ap.add_argument("--map", nargs="*", default=[])
    ap.add_argument("--out")
    ap.add_argument("--strict", action="store_true", help="every statement must equal its source bytes exactly")
    a = ap.parse_args()
    manifest, loci = load_bundle(Path(a.bundle))
    rep = validate(manifest, loci, load_sources(a.sources, a.map), strict=a.strict)
    rep["bundle"] = Path(a.bundle).name
    s = json.dumps(rep, indent=2, ensure_ascii=False)
    if a.out:
        Path(a.out).write_text(s, encoding="utf-8")
    print(s)
    return 0 if rep["conformant"] else 1


if __name__ == "__main__":
    sys.exit(main())
