#!/usr/bin/env python3
"""Re-run the D1 three-source vote on the external-base frozen triads.

Sources (identical definitions to TF-D1, docs/steps/TF-D1.md §4):
  OrthoDB v13.0   finest Poales-level HOG per member (work/orthodb_membership.tsv)
  Compara 116     default-set EMF gene tree per member (work/compara_trees.json)
  GeneTribe v1.2  connected component per member (work/clusters.json)

A source is available iff all three triad members are covered; it supports iff
all three land in one group.  strict = >=2 available and >=2 support;
conflict = >=2 available and <2 support; insufficient_votes = <2 available.
This is the TF-D1 rule, kept so the naive-14 and external-base numbers are
directly comparable.  A stricter "unanimous" flag (all available sources agree)
is also emitted, without changing the primary verdict.

Outputs: tables/triad_votes.tsv, tables/kappa.json, tables/agreement.json.
"""
import itertools
import json
import os
import sys
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib_d1b import (BASE, COMPARA_TREES, GENETRIBE_CLUSTERS, ORTHODB_MEMBERSHIP,
                     TABLES, ensure_dirs, json_dump, load_members, read_tsv,
                     sha256_file, write_tsv)


def load_sources():
    orth = {}
    for r in read_tsv(ORTHODB_MEMBERSHIP):
        if r.get("hog_id"):
            orth[r["member_id"]] = r["hog_id"]
    cp = json.loads(COMPARA_TREES.read_text())["tree_of"]
    cl = json.loads(GENETRIBE_CLUSTERS.read_text())["clusters"]
    gt = {}
    for cid, s in cl.items():
        for mid in s["mads_members"]:
            gt[mid] = cid
    return {"OrthoDB": orth, "Compara": cp, "GeneTribe": gt}


def vote_triad(triad, sources):
    votes = {}
    for name, part in sources.items():
        if all(m in part for m in triad):
            votes[name] = 1 if len({part[m] for m in triad}) == 1 else 0
        else:
            votes[name] = None
    avail = [k for k, v in votes.items() if v is not None]
    agree = sum(1 for v in votes.values() if v == 1)
    if len(avail) < 2:
        verdict = "insufficient_votes"
    elif agree >= 2:
        verdict = "strict"
    else:
        verdict = "conflict"
    unanimous = bool(avail) and all(votes[k] == 1 for k in avail)
    if len(avail) < 2:
        verdict_unanimous = "insufficient_votes"
    elif unanimous:
        verdict_unanimous = "strict"
    else:
        verdict_unanimous = "conflict"
    dissent = [k for k in avail if votes[k] == 0]
    return votes, len(avail), agree, verdict, verdict_unanimous, unanimous, dissent


def kappa(pa, pb, members):
    both = [m for m in members if m in pa and m in pb]
    n = len(both)
    if n < 2:
        return None
    a = [pa[m] for m in both]
    b = [pb[m] for m in both]
    same_a = same_b = agree = 0
    for i in range(n):
        for j in range(i + 1, n):
            sa = a[i] == a[j]
            sb = b[i] == b[j]
            same_a += sa
            same_b += sb
            agree += (sa == sb)
    total = n * (n - 1) / 2
    po = agree / total
    pa1 = same_a / total
    pb1 = same_b / total
    pe = pa1 * pb1 + (1 - pa1) * (1 - pb1)
    k = (po - pe) / (1 - pe) if pe != 1 else None
    return {"n_members": n, "n_pairs": int(total), "po": round(po, 4),
            "pe": round(pe, 4), "kappa": round(k, 4) if k is not None else None}


def main():
    ensure_dirs()
    members = {m["member_id"]: m for m in load_members()}
    base = json.loads((TABLES / "base_summary.json").read_text())
    detail = read_tsv(TABLES / "triad_base_detail.tsv")
    sources = load_sources()

    rows = []
    for d in detail:
        if d["n_frozen"] != "3":
            continue
        triad = (d["member_a_03G"], d["member_b_03G"], d["member_d_03G"])
        subs = [members[g]["subfamily"] for g in triad]
        types = {members[g]["mads_type"] for g in triad}
        if types == {"MIKC"}:
            mads_type = "MIKC"
        elif types == {"TypeI"}:
            mads_type = "TypeI"
        else:
            mads_type = "mixed"
        votes, avail, agree, verdict, verdict_unanimous, unanimous, dissent = vote_triad(triad, sources)
        rows.append({
            "triad_id": d["triad_id"],
            "member_A": triad[0], "member_B": triad[1], "member_D": triad[2],
            "chrom_group": d["chrom_group"],
            "subfamily": ";".join(sorted(set(subs))),
            "mads_type": mads_type,
            "vote_OrthoDB": votes["OrthoDB"],
            "vote_Compara": votes["Compara"],
            "vote_GeneTribe": votes["GeneTribe"],
            "votes_available": avail,
            "votes_agree": agree,
            "verdict": verdict,
            "verdict_unanimous": verdict_unanimous,
            "unanimous": "yes" if unanimous else "no",
            "dissenting_sources": ";".join(dissent),
        })

    def fmt(v):
        return "NA" if v is None else str(v)

    out = []
    for r in rows:
        rr = dict(r)
        for k in ("vote_OrthoDB", "vote_Compara", "vote_GeneTribe"):
            rr[k] = fmt(rr[k])
        out.append(rr)
    write_tsv(TABLES / "triad_votes.tsv", list(out[0].keys()), out)

    # analysis members = union of frozen-triad members
    analysis = sorted({g for r in rows for g in (r["member_A"], r["member_B"], r["member_D"])})
    subsets = {
        "all": analysis,
        "MIKC": sorted({g for r in rows if r["mads_type"] == "MIKC"
                        for g in (r["member_A"], r["member_B"], r["member_D"])}),
        "TypeI": sorted({g for r in rows if r["mads_type"] == "TypeI"
                         for g in (r["member_A"], r["member_B"], r["member_D"])}),
        "A": sorted({r["member_A"] for r in rows}),
        "B": sorted({r["member_B"] for r in rows}),
        "D": sorted({r["member_D"] for r in rows}),
    }
    pairs = list(itertools.combinations(sources, 2))
    kappas = {}
    for label, subset in subsets.items():
        kappas[label] = {"n_members": len(subset), "pairs": {}}
        for s1, s2 in pairs:
            kappas[label]["pairs"][f"{s1}|{s2}"] = kappa(sources[s1], sources[s2], subset)

    def counts(pred):
        return {"total": sum(1 for r in rows if pred(r)),
                "three_vote": sum(1 for r in rows if pred(r) and r["votes_available"] == 3),
                "two_vote": sum(1 for r in rows if pred(r) and r["votes_available"] == 2)}

    verdict_counts = {v: counts(lambda r, v=v: r["verdict"] == v)
                      for v in ("strict", "conflict", "insufficient_votes")}
    verdict_counts_unanimous = {v: counts(lambda r, v=v: r["verdict_unanimous"] == v)
                                for v in ("strict", "conflict", "insufficient_votes")}
    strata = {
        "by_type": {t: {v: sum(1 for r in rows if r["mads_type"] == t and r["verdict"] == v)
                        for v in ("strict", "conflict", "insufficient_votes")}
                    for t in ("MIKC", "TypeI", "mixed")},
        "by_votes": {str(k): {v: sum(1 for r in rows if r["votes_available"] == k and r["verdict"] == v)
                              for v in ("strict", "conflict", "insufficient_votes")}
                     for k in (3, 2)},
        "unanimous": sum(1 for r in rows if r["unanimous"] == "yes"),
        "any_disagreement": sum(1 for r in rows if r["unanimous"] == "no" and r["votes_available"] >= 2),
    }
    strata_unanimous = {
        "by_type": {t: {v: sum(1 for r in rows if r["mads_type"] == t and r["verdict_unanimous"] == v)
                        for v in ("strict", "conflict", "insufficient_votes")}
                    for t in ("MIKC", "TypeI", "mixed")},
    }

    per_source = {}
    for name, part in sources.items():
        av = [r for r in rows if r[f"vote_{name}"] is not None]
        sup = [r for r in av if r[f"vote_{name}"] == 1]
        per_source[name] = {
            "covered_members_302": sum(1 for m in members if m in part),
            "available": len(av), "support": len(sup),
            "rate": round(len(sup) / len(av), 4) if av else None,
        }

    valid = [r for r in rows if r["verdict"] in ("strict", "conflict")]
    mikc_valid = sum(1 for r in valid if r["mads_type"] == "MIKC")
    conflict_valid = sum(1 for r in valid if r["verdict"] == "conflict")
    n_valid = len(valid)
    valid_u = [r for r in rows if r["verdict_unanimous"] in ("strict", "conflict")]
    mikc_valid_u = sum(1 for r in valid_u if r["mads_type"] == "MIKC")
    conflict_valid_u = sum(1 for r in valid_u if r["verdict_unanimous"] == "conflict")
    n_valid_u = len(valid_u)
    gate = {
        "base_reproducible": bool(base["base"]["manifest_sha256"]
                                  and (TABLES / "triad_base.tsv").exists()),
        "n_valid": n_valid,
        "n_valid_ge_30": n_valid >= 30,
        "mikc_valid": mikc_valid,
        "mikc_ge_20": mikc_valid >= 20,
        "conflict": conflict_valid,
        "conflict_ge_10": conflict_valid >= 10,
        "go": bool(n_valid >= 30 and mikc_valid >= 20 and conflict_valid >= 10
                   and base["base"]["manifest_sha256"]),
    }
    gate_unanimous = {
        "base_reproducible": gate["base_reproducible"],
        "n_valid": n_valid_u,
        "n_valid_ge_30": n_valid_u >= 30,
        "mikc_valid": mikc_valid_u,
        "mikc_ge_20": mikc_valid_u >= 20,
        "conflict": conflict_valid_u,
        "conflict_ge_10": conflict_valid_u >= 10,
        "go": bool(n_valid_u >= 30 and mikc_valid_u >= 20 and conflict_valid_u >= 10
                   and gate["base_reproducible"]),
    }

    agreement = {
        "inputs": {
            "frozen_members": len(members),
            "members_with_ensembl": base["members"]["n_with_ensembl"],
            "sources": {
                "Compara": {"file": os.path.relpath(COMPARA_TREES, BASE), "sha256": sha256_file(COMPARA_TREES)},
                "OrthoDB": {"file": os.path.relpath(ORTHODB_MEMBERSHIP, BASE), "sha256": sha256_file(ORTHODB_MEMBERSHIP)},
                "GeneTribe": {"file": os.path.relpath(GENETRIBE_CLUSTERS, BASE), "sha256": sha256_file(GENETRIBE_CLUSTERS)},
            },
        },
        "base": base["base"],
        "mapping": base["mapping"],
        "base_triads": base["triads"],
        "definitions": {
            "triad": "component of Ensembl Plants homoeolog_one2one pairs with exactly one A, one B and one D gene",
            "frozen_triad": "base triad whose three members are all in the 302 frozen MADS list",
            "vote": "source available iff all 3 members covered; support iff same group; strict = >=2 available and >=2 support; conflict = >=2 available and <2 support",
            "vote_unanimous": "strict = >=2 available and every available source supports; conflict = >=2 available with at least one dissenting source",
            "kappa": "pairwise co-membership agreement over the analysis members, both sources must cover the member",
        },
        "n_frozen_triads": len(rows),
        "n_valid_triads": n_valid,
        "vote": verdict_counts,
        "vote_unanimous": verdict_counts_unanimous,
        "strata": strata,
        "strata_unanimous": strata_unanimous,
        "per_source_support": per_source,
        "cohens_kappa": kappas,
        "gate": gate,
        "gate_unanimous": gate_unanimous,
    }
    json_dump(kappas, TABLES / "kappa.json")
    json_dump(agreement, TABLES / "agreement.json")
    print(json.dumps(agreement, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
