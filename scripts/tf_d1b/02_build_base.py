#!/usr/bin/env python3
"""Build the external A/B/D triad base from cached Ensembl Plants homoeolog pairs
and map the 302 frozen MADS members onto it.

Primary base = `homoeolog_one2one` calls from Ensembl Plants REST
(`compara=plants`, release 63 / Compara 116, response format condensed), fetched
by 01_fetch_rest.py.  Because one2one is an equivalence relation on the wheat
gene set, components of the homoeolog graph are the triad candidates; a component
with exactly one A, one B and one D gene is a base triad.

Outputs (under $D1B_BASE/tables/, mirrored to the repo by 05_make_report.py):
  triad_base.tsv          required 7 columns; every base triad anchored by >=1 frozen member
  triad_base_detail.tsv   same triads with 02G/03G ids, frozen count and type
  member_map.tsv          one row per 302 member: mapping status and triads
  base_summary.json       mapping rates, counts, base provenance
"""
import json
import os
import sys
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib_d1b import (DATA, REST, TABLES, ensure_dirs, json_dump, load_members,
                     read_tsv, sha256_file, subgenome, write_tsv)

BASE_SOURCE = "EnsemblPlants_REST_homology"
BASE_VERSION = "EnsemblPlants_release_63_Compara_116_REST_116"
MANIFEST = DATA / "rest_manifest.tsv"


def load_pairs(manifest):
    """Return (edges, per_gene) from the cached condensed REST responses."""
    edges = defaultdict(dict)          # gene -> partner -> set(types)
    per_gene = {}
    for row in manifest:
        gene = row["ensembl_gene_id"]
        path = REST / f"{gene}.json"
        doc = json.loads(path.read_text())
        recs = doc.get("data") or []
        hs = recs[0].get("homologies", []) if recs else []
        hom = [h for h in hs if "homoeolog" in h.get("type", "")]
        per_gene[gene] = {"n_homologies": len(hs), "n_homoeolog": len(hom),
                          "types": Counter(h.get("type") for h in hom)}
        for h in hom:
            partner = h.get("id") or ""
            if not partner.startswith("TraesCS"):
                continue
            if h.get("species") not in (None, "triticum_aestivum"):
                continue
            if not subgenome(partner):
                continue
            edges[gene].setdefault(partner, set()).add(h["type"])
    return edges, per_gene


class UF:
    def __init__(self):
        self.p = {}

    def find(self, x):
        self.p.setdefault(x, x)
        r = x
        while self.p[r] != r:
            r = self.p[r]
        while self.p[x] != x:
            self.p[x], x = r, self.p[x]
        return r

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.p[rb] = ra


def components(edges, kinds):
    uf = UF()
    for a, partners in edges.items():
        for b, types in partners.items():
            if types & kinds:
                uf.union(a, b)
    comps = defaultdict(set)
    for g in list(uf.p):
        comps[uf.find(g)].add(g)
    return list(comps.values())


def classify_component(genes):
    """Return (by_subgenome, triad_or_None)."""
    by = defaultdict(list)
    for g in genes:
        s = subgenome(g)
        if s:
            by[s].append(g)
    triad = None
    if len(by.get("A", [])) == 1 and len(by.get("B", [])) == 1 and len(by.get("D", [])) == 1 \
            and len(genes) == 3:
        triad = (by["A"][0], by["B"][0], by["D"][0])
    return by, triad


def main():
    ensure_dirs()
    manifest = read_tsv(MANIFEST)
    if not manifest:
        raise SystemExit("rest_manifest.tsv missing; run 01_fetch_rest.py first")
    members = load_members()
    member_by_ens = {m["ensembl_gene_id"]: m for m in members if m["ensembl_gene_id"]}
    ens_by_member = {m["member_id"]: m["ensembl_gene_id"] for m in members if m["ensembl_gene_id"]}
    member_ids = {m["member_id"] for m in members}

    edges, per_gene = load_pairs(manifest)
    manifest_sha = sha256_file(MANIFEST)
    http_status = {r["ensembl_gene_id"]: r["http_status"] for r in manifest}

    # primary: homoeolog_one2one; sensitivity: every homoeolog type
    comps = components(edges, {"homoeolog_one2one"})
    triads = []
    seen = set()
    for genes in comps:
        by, triad = classify_component(genes)
        if not triad:
            continue
        key = tuple(sorted(triad))
        if key in seen:
            continue
        seen.add(key)
        a, b, d = triad
        frozen = [g for g in triad if g in member_by_ens]
        if not frozen:
            continue
        chroms = {g[7] for g in triad}  # TraesCS<group><A|B|D>...
        triads.append({
            "genes": (a, b, d),
            "frozen": frozen,
            "n_frozen": len(frozen),
            "chrom_group": sorted(chroms)[0] if len(chroms) == 1 else "mixed",
            "chrom_consistent": len(chroms) == 1,
            "all_frozen": len(frozen) == 3,
        })

    # sensitivity: components over all homoeolog edges
    comps_all = components(edges, {"homoeolog_one2one", "homoeolog_many2many"})
    triads_many = []
    seen_many = set()
    for genes in comps_all:
        by, triad = classify_component(genes)
        if not triad:
            continue
        key = tuple(sorted(triad))
        if key in seen_many:
            continue
        seen_many.add(key)
        frozen = [g for g in triad if g in member_by_ens]
        if frozen:
            triads_many.append({"genes": triad, "n_frozen": len(frozen)})

    # deterministic ids: chromosome group, then A/B/D ids
    triads.sort(key=lambda t: (t["chrom_group"], t["genes"]))
    triads_many.sort(key=lambda t: (t["genes"],))
    for i, t in enumerate(triads, 1):
        t["triad_id"] = "TB%04d" % i

    # mapping status per member
    complete = defaultdict(list)
    for t in triads:
        if t["all_frozen"]:
            for g in t["genes"]:
                complete[member_by_ens[g]["member_id"]].append(t["triad_id"])
    any_triad = defaultdict(list)
    for t in triads:
        for g in t["frozen"]:
            any_triad[member_by_ens[g]["member_id"]].append((t["triad_id"], t["n_frozen"]))

    map_rows = []
    status_counts = Counter()
    for m in members:
        mid = m["member_id"]
        if not m["ensembl_gene_id"]:
            status = "no_ensembl"
        elif http_status.get(m["ensembl_gene_id"]) == "404":
            status = "http_404"
        elif mid in complete:
            status = "mapped_complete"
        elif mid in any_triad:
            status = "mapped_partial"
        elif per_gene.get(m["ensembl_gene_id"], {}).get("n_homoeolog", 0) > 0:
            status = "mapped_partial_single"
        else:
            status = "no_homoeolog"
        status_counts[status] += 1
        ids = sorted({tid for tid, _ in any_triad.get(mid, [])})
        map_rows.append({
            "member_id": mid,
            "low_confidence": m["low_confidence"],
            "subfamily": m["subfamily"],
            "mads_type": m["mads_type"],
            "subgenome": m["subgenome"],
            "ensembl_gene_id": m["ensembl_gene_id"],
            "status": status,
            "n_base_triads": len(ids),
            "n_complete_triads": len(complete.get(mid, [])),
            "triad_ids": ";".join(ids),
            "partner_subgenomes": ";".join(sorted({subgenome(p) for p in edges.get(m["ensembl_gene_id"], {}) if subgenome(p)})),
        })

    # required base table: every triad anchored by >=1 frozen member
    base_rows = []
    detail_rows = []
    for t in triads:
        a, b, d = t["genes"]
        def label(g):
            m = member_by_ens.get(g)
            return m["member_id"] if m else g
        base_rows.append({
            "triad_id": t["triad_id"],
            "member_a": label(a), "member_b": label(b), "member_d": label(d),
            "base_source": BASE_SOURCE,
            "base_version": BASE_VERSION,
            "sha256": manifest_sha,
        })
        frozen_members = [member_by_ens[g]["member_id"] for g in t["frozen"]]
        subs = [member_by_ens[g]["subfamily"] for g in t["frozen"]]
        types = [member_by_ens[g]["mads_type"] for g in t["frozen"]]
        detail_rows.append({
            "triad_id": t["triad_id"],
            "member_a_02G": a, "member_b_02G": b, "member_d_02G": d,
            "member_a_03G": label(a) if a in member_by_ens else "",
            "member_b_03G": label(b) if b in member_by_ens else "",
            "member_d_03G": label(d) if d in member_by_ens else "",
            "n_frozen": t["n_frozen"],
            "frozen_members": ";".join(frozen_members),
            "subfamily": ";".join(sorted(set(subs))),
            "mads_type": ";".join(sorted(set(types))),
            "chrom_group": t["chrom_group"],
            "chrom_consistent": "yes" if t["chrom_consistent"] else "no",
        })

    if not detail_rows:
        raise SystemExit("no base triad found; refusing to write empty tables")
    write_tsv(TABLES / "triad_base.tsv",
              ["triad_id", "member_a", "member_b", "member_d",
               "base_source", "base_version", "sha256"], base_rows)
    write_tsv(TABLES / "triad_base_detail.tsv", list(detail_rows[0].keys()), detail_rows)
    write_tsv(TABLES / "member_map.tsv", list(map_rows[0].keys()), map_rows)

    n_lc = sum(1 for m in members if m["low_confidence"] == "yes")
    n_non_lc = len(members) - n_lc
    complete_non_lc = sum(1 for m in members if m["low_confidence"] != "yes" and m["member_id"] in complete)
    any_non_lc = sum(1 for m in members if m["low_confidence"] != "yes"
                     and status_of(map_rows, m["member_id"]) in ("mapped_complete", "mapped_partial", "mapped_partial_single"))
    frozen_triads = [t for t in triads if t["all_frozen"]]
    type_counts = Counter()
    for t in frozen_triads:
        types = {member_by_ens[g]["mads_type"] for g in t["genes"]}
        type_counts["MIKC" if types == {"MIKC"} else ("TypeI" if types == {"TypeI"} else "mixed")] += 1

    summary = {
        "base": {
            "source": BASE_SOURCE, "version": BASE_VERSION,
            "manifest": "data/tf_d1b/rest_manifest.tsv", "manifest_sha256": manifest_sha,
            "n_genes_queried": len(manifest),
            "n_http_404": sum(1 for r in manifest if r["http_status"] == "404"),
            "n_no_homoeolog": sum(1 for r in manifest
                                     if r["http_status"] != "404" and r["n_homoeolog"] == "0"),
            "fetch_dates": sorted({r["fetched_at"][:10] for r in manifest if r["fetched_at"]}),
            "edge_types": "homoeolog_one2one primary; homoeolog_many2many sensitivity",
        },
        "members": {"n": len(members), "n_lc": n_lc, "n_non_lc": n_non_lc,
                    "n_with_ensembl": sum(1 for m in members if m["ensembl_gene_id"])},
        "mapping": {
            "status_counts": dict(status_counts),
            "complete_all": status_counts["mapped_complete"],
            "complete_rate_all": round(status_counts["mapped_complete"] / len(members), 4),
            "complete_non_lc": complete_non_lc,
            "complete_rate_non_lc": round(complete_non_lc / n_non_lc, 4),
            "any_all": status_counts["mapped_complete"] + status_counts["mapped_partial"] + status_counts["mapped_partial_single"],
            "any_rate_all": round((status_counts["mapped_complete"] + status_counts["mapped_partial"] + status_counts["mapped_partial_single"]) / len(members), 4),
            "any_non_lc": any_non_lc,
            "any_rate_non_lc": round(any_non_lc / n_non_lc, 4),
        },
        "triads": {
            "n_base_triads_with_frozen": len(triads),
            "n_frozen_triads": len(frozen_triads),
            "n_chrom_consistent": sum(1 for t in triads if t["chrom_consistent"]),
            "n_cross_group": sum(1 for t in triads if not t["chrom_consistent"]),
            "frozen_by_type": dict(type_counts),
            "n_many2many_sensitivity_triads": len(triads_many),
        },
    }
    json_dump(summary, TABLES / "base_summary.json")
    print(json.dumps(summary, indent=1, ensure_ascii=False))


def status_of(rows, mid):
    for r in rows:
        if r["member_id"] == mid:
            return r["status"]
    return None


if __name__ == "__main__":
    main()
