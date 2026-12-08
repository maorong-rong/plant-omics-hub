#!/usr/bin/env python3
"""Recompute TF-D1B headline numbers from the emitted tables and verify every
sha256, mapping count, vote and gate arithmetic.  Non-zero exit on error.

Outputs: tables/selfcheck.txt (human readable) and tables/selfcheck.json.
"""
import json
import os
import sys
from pathlib import Path
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib_d1b import (BASE, DATA, REST, TABLES, load_members, read_tsv,
                     sha256_file, subgenome)

errors = []
warnings = []


def check(cond, msg):
    if not cond:
        errors.append(msg)


def main():
    members = {m["member_id"]: m for m in load_members()}
    mmap = read_tsv(TABLES / "member_map.tsv")
    base = json.loads((TABLES / "base_summary.json").read_text())
    detail = read_tsv(TABLES / "triad_base_detail.tsv")
    votes = read_tsv(TABLES / "triad_votes.tsv")
    agreement = json.loads((TABLES / "agreement.json").read_text())
    manifest = read_tsv(DATA / "rest_manifest.tsv")

    # --- member table -----------------------------------------------------
    check(len(mmap) == 302, f"member_map rows {len(mmap)} != 302")
    check(set(r["member_id"] for r in mmap) == set(members), "member_map ids differ from frozen list")
    status = Counter(r["status"] for r in mmap)
    check(sum(status.values()) == 302, "member_map status counts do not sum to 302")
    lc = [r for r in mmap if r["low_confidence"] == "yes"]
    check(len(lc) == 36, f"LC members {len(lc)} != 36")
    check(all(r["status"] == "no_ensembl" for r in lc), "LC member without no_ensembl status")
    check(status["no_ensembl"] == 36, "no_ensembl != 36")
    with_ens = [r for r in mmap if r["ensembl_gene_id"]]
    check(len(with_ens) == 266, f"members with Ensembl {len(with_ens)} != 266")
    check(status["mapped_complete"] == base["mapping"]["complete_all"],
          "mapped_complete differs from base_summary")
    check(status["mapped_complete"] + status["mapped_partial"] + status["mapped_partial_single"]
          == base["mapping"]["any_all"], "any mapping count differs from base_summary")

    # --- base table -------------------------------------------------------
    check(len(detail) == base["triads"]["n_base_triads_with_frozen"],
          "detail row count differs from base_summary")
    check(len(detail) == len(read_tsv(TABLES / "triad_base.tsv")),
          "triad_base.tsv and detail row counts differ")
    check(len({r["triad_id"] for r in detail}) == len(detail), "duplicate triad_id")
    base_rows = read_tsv(TABLES / "triad_base.tsv")
    check(all(r["sha256"] == base["base"]["manifest_sha256"] for r in base_rows),
          "triad_base sha256 column differs from manifest sha")
    for r in detail:
        genes = [r["member_a_02G"], r["member_b_02G"], r["member_d_02G"]]
        check(len(set(genes)) == 3, f"{r['triad_id']} duplicate members")
        check([subgenome(g) for g in genes] == ["A", "B", "D"],
              f"{r['triad_id']} subgenomes are not A/B/D")
        frozen = [g for g in genes if any(m["ensembl_gene_id"] == g for m in members.values())]
        check(int(r["n_frozen"]) == len(frozen), f"{r['triad_id']} n_frozen mismatch")
        check(len(frozen) >= 1, f"{r['triad_id']} has no frozen member")
        if r["chrom_consistent"] != "yes":
            warnings.append(f"{r['triad_id']} cross-chromosome-group ({r['chrom_group']})")

    # --- vote table -------------------------------------------------------
    frozen_detail = [r for r in detail if r["n_frozen"] == "3"]
    check(len(votes) == len(frozen_detail), "vote rows != frozen triads")
    check(len(votes) == agreement["n_frozen_triads"], "vote rows != agreement n_frozen_triads")
    for r in votes:
        triad = (r["member_A"], r["member_B"], r["member_D"])
        check(all(g in members for g in triad), f"{r['triad_id']} member not in frozen list")
        check([subgenome(g) for g in triad] == ["A", "B", "D"], f"{r['triad_id']} non-ABD")
        check(len(set(triad)) == 3, f"{r['triad_id']} duplicate members")
        vals = [r["vote_OrthoDB"], r["vote_Compara"], r["vote_GeneTribe"]]
        avail = sum(1 for v in vals if v != "NA")
        agree = sum(1 for v in vals if v == "1")
        check(avail == int(r["votes_available"]), f"{r['triad_id']} available mismatch")
        check(agree == int(r["votes_agree"]), f"{r['triad_id']} agree mismatch")
        exp = "strict" if (avail >= 2 and agree >= 2) else ("conflict" if avail >= 2 else "insufficient_votes")
        check(r["verdict"] == exp, f"{r['triad_id']} verdict {r['verdict']} != {exp}")
    verdicts = Counter(r["verdict"] for r in votes)
    for v in ("strict", "conflict", "insufficient_votes"):
        check(verdicts[v] == agreement["vote"][v]["total"], f"{v} count differs from agreement")

    # --- source sha256 ----------------------------------------------------
    for name, src in agreement["inputs"]["sources"].items():
        sp = BASE / src["file"] if not os.path.isabs(src["file"]) else Path(src["file"])
        check(sha256_file(sp) == src["sha256"], f"{name} source sha256 changed")

    # --- REST cache sha256 ------------------------------------------------
    bad_sha = []
    bad_404 = []
    for r in manifest:
        path = REST / f"{r['ensembl_gene_id']}.json"
        check(path.exists(), f"missing cache {path}")
        if path.exists() and sha256_file(path) != r["sha256"]:
            bad_sha.append(r["ensembl_gene_id"])
        if r["http_status"] == "404":
            bad_404.append(r["ensembl_gene_id"])
    check(not bad_sha, f"cache sha256 mismatch: {bad_sha[:5]}")
    check(not bad_404, f"404 responses: {bad_404[:5]}")

    # --- gate -------------------------------------------------------------
    g = agreement["gate"]
    vu = Counter(r["verdict_unanimous"] for r in votes)
    for v in ("strict", "conflict", "insufficient_votes"):
        check(vu[v] == agreement["vote_unanimous"][v]["total"],
              f"unanimous {v} count differs from agreement")
    gu = agreement["gate_unanimous"]
    check(gu["n_valid"] == vu["strict"] + vu["conflict"], "unanimous n_valid mismatch")
    check(gu["mikc_valid"] == sum(1 for r in votes if r["verdict_unanimous"] in ("strict", "conflict")
                                  and r["mads_type"] == "MIKC"), "unanimous mikc mismatch")
    check(gu["conflict"] == vu["conflict"], "unanimous conflict mismatch")
    check(gu["go"] == (gu["n_valid"] >= 30 and gu["mikc_valid"] >= 20 and gu["conflict"] >= 10
                       and gu["base_reproducible"]), "unanimous go arithmetic mismatch")
    check(g["n_valid"] == verdicts["strict"] + verdicts["conflict"], "n_valid != strict+conflict")
    check(g["mikc_valid"] == sum(1 for r in votes if r["verdict"] in ("strict", "conflict") and r["mads_type"] == "MIKC"),
          "mikc_valid mismatch")
    check(g["conflict"] == verdicts["conflict"], "conflict gate count mismatch")
    check(g["go"] == (g["n_valid"] >= 30 and g["mikc_valid"] >= 20 and g["conflict"] >= 10 and g["base_reproducible"]),
          "go flag arithmetic mismatch")

    lines = []
    lines.append("TF-D1B selfcheck")
    lines.append(f"members: {len(members)} (LC {len(lc)}; with Ensembl {len(with_ens)})")
    lines.append(f"mapping status: {dict(status)}")
    lines.append(f"base triads with frozen member: {len(detail)}; frozen triads: {len(votes)}")
    lines.append(f"verdicts: {dict(verdicts)}")
    lines.append(f"REST cache files verified: {len(manifest)}")
    lines.append(f"warnings: {len(warnings)}")
    for w in warnings:
        lines.append(f"  WARN {w}")
    lines.append(f"errors: {len(errors)}")
    for e in errors:
        lines.append(f"  ERROR {e}")
    lines.append(f"gate (D1 majority): {json.dumps(g, ensure_ascii=False)}")
    lines.append(f"gate (unanimous): {json.dumps(gu, ensure_ascii=False)}")
    text = "\n".join(lines) + "\n"
    (TABLES / "selfcheck.txt").write_text(text)
    (TABLES / "selfcheck.json").write_text(json.dumps(
        {"errors": errors, "warnings": warnings, "status": dict(status),
         "manifest_files": len(manifest), "gate": g, "gate_unanimous": gu},
        indent=1, ensure_ascii=False) + "\n")
    print(text, end="")
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
