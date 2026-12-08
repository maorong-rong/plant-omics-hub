"""Shared paths and helpers for TF-D1B (external wheat triad base + three-source vote).

Heavy assets live on the experiment disk (D1B_BASE, default /home/yh/ybt/tribe-evo);
the repository only carries scripts, small tables and the gate report.
"""
import csv
import hashlib
import json
import os
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
BASE = Path(os.environ.get("D1B_BASE", "/home/yh/ybt/tribe-evo"))
DATA = BASE / "data" / "tf_d1b"
REST = DATA / "rest_homology"
TABLES = BASE / "tables"
REPORTS = BASE / "REPORTS"
WORK = BASE / "work"
D1_WORK = WORK  # D1 intermediates (compara_trees.json, orthodb_membership.tsv, clusters.json)

REPO_TABLES = REPO / "analysis" / "tribe-evo-D1B" / "tables"
REPO_REPORTS = REPO / "docs" / "tribe-evo"

IDMAP = TABLES / "id_map.tsv"
FAMILY = REPO / "analysis" / "wheat-mads" / "results" / "family.members.tsv"
SUBFAM = REPO / "analysis" / "wheat-mads" / "m5-subfamily-2026-11-14" / "subfamily_final.tsv"

COMPARA_TREES = D1_WORK / "compara_trees.json"
ORTHODB_MEMBERSHIP = D1_WORK / "orthodb_membership.tsv"
GENETRIBE_CLUSTERS = D1_WORK / "clusters.json"

BASE_COLUMNS = ["triad_id", "member_a", "member_b", "member_d",
                "base_source", "base_version", "sha256"]


def ensure_dirs():
    for d in (DATA, REST, TABLES, REPORTS, REPO_TABLES, REPO_REPORTS):
        d.mkdir(parents=True, exist_ok=True)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_sha256_manifest(paths, out_path):
    lines = []
    for p in paths:
        p = Path(p)
        if p.exists():
            lines.append(f"{sha256_file(p)}  {p}")
    Path(out_path).write_text("\n".join(lines) + "\n")
    return lines


def read_tsv(path):
    with open(path, newline="") as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


def subgenome(gene_id):
    m = re.match(r"TraesCS\d([ABD])", gene_id or "")
    return m.group(1) if m else None


def chrom_group(gene_id):
    m = re.match(r"TraesCS(\d[ABD])", gene_id or "")
    return m.group(1) if m else None


def mads_type(subfamily):
    if subfamily == "MIKC":
        return "MIKC"
    if subfamily in {"Mα", "Mβ", "Mδ", "Type I (unclassified)"}:
        return "TypeI"
    return "undetermined"


def load_members():
    """Frozen 302 members with low-confidence flag, 02G/Ensembl id and subfamily."""
    fam = {r["gene_id"]: r for r in read_tsv(FAMILY)}
    sub = {r["gene_id"]: r for r in read_tsv(SUBFAM)}
    idmap = {r["member_id"]: r for r in read_tsv(IDMAP)}
    rows = []
    for gid in sorted(fam):
        f = fam[gid]
        r = idmap.get(gid, {})
        s = sub.get(gid, {})
        rows.append({
            "member_id": gid,
            "low_confidence": f.get("low_confidence", ""),
            "subfamily": s.get("subfamily", "undetermined"),
            "mads_type": mads_type(s.get("subfamily", "undetermined")),
            "subgenome": subgenome(gid),
            "chrom_group": chrom_group(gid),
            "gene_02G": (r.get("gene_02G") or "").strip(),
            "ensembl_gene_id": (r.get("ensembl_gene_id") or "").strip(),
        })
    return rows


def json_dump(obj, path):
    Path(path).write_text(json.dumps(obj, indent=1, ensure_ascii=False, sort_keys=True) + "\n")


def write_tsv(path, columns, rows):
    with open(path, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=columns, delimiter="\t", extrasaction="ignore",
                           lineterminator="\n")
        w.writeheader()
        for r in rows:
            w.writerow(r)
