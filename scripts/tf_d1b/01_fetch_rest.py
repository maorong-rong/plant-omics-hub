#!/usr/bin/env python3
"""Fetch Ensembl Plants (Compara 116) homoeolog pairs for the frozen MADS members.

Base candidate 2 of docs/steps/TF-D1B.md: Ensembl Plants REST `homology`
(`compara=plants`, release 63 / Compara 116), one request per member at <=1 req/s,
cached verbatim as JSON so every downstream number has a sha256-able input.

Candidate 1 (an official IWGSC/URGI A-B-D triad table) was checked first: the
URGI IWGSC_RefSeq_Annotations v1.0/v1.1/v1.2/v2.1 directory listings contain
annotation, correspondence and marker-mapping archives only, no triad table
(see docs/tribe-evo/D1B-gate.md, "底版选择"). We therefore fall back to the
REST homoeolog route as the step prescribes.

Outputs (under $D1B_BASE/data/tf_d1b/):
  rest_homology/<ensembl_gene_id>.json   verbatim condensed REST responses
  rest_manifest.tsv                       one row per fetched gene with sha256
  rest_release.json                       /info/software + /info/compara/plants
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib_d1b import (DATA, REST, ensure_dirs, load_members, sha256_file, write_tsv)

REST_ROOT = "https://rest.ensembl.org"
HOMOLOGY_URL = (REST_ROOT + "/homology/id/triticum_aestivum/{gene}"
                "?compara=plants;content-type=application/json;type=all;format=condensed")
SLEEP = 1.1
MAX_ATTEMPTS = 6
RETRY_CODES = {429, 500, 502, 503, 504}


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def http_get(url, timeout=90):
    req = urllib.request.Request(url, headers={
        "Content-Type": "application/json",
        "User-Agent": "plant-omics-tf-d1b/1.0 (mailto:plantomics-agent@users.noreply.github.com)",
    })
    last = None
    for attempt in range(MAX_ATTEMPTS):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read()
                return (resp.status, resp.headers.get("Date", ""), body)
        except urllib.error.HTTPError as exc:
            last = exc
            if exc.code not in RETRY_CODES:
                return (exc.code, exc.headers.get("Date", ""), exc.read())
            retry_after = exc.headers.get("Retry-After")
            wait = int(retry_after) if (retry_after or "").isdigit() else 2 ** (attempt + 1)
            print(f"  HTTP {exc.code}; retry in {wait}s ({url})", flush=True)
            time.sleep(wait)
        except Exception as exc:  # timeout, connection reset, ...
            last = exc
            wait = 2 ** (attempt + 1)
            print(f"  {type(exc).__name__}: {exc}; retry in {wait}s", flush=True)
            time.sleep(wait)
    raise RuntimeError(f"giving up on {url}: {last}")


def parse_homoeologs(body, _gene):
    """Return (n_records, n_homologies, homoeolog list, type counts)."""
    try:
        doc = json.loads(body)
    except Exception:
        return 0, 0, [], {}
    recs = doc.get("data") or []
    if not recs:
        return 0, 0, [], {}
    rec = recs[0]
    hs = rec.get("homologies") or []
    types = {}
    for h in hs:
        t = h.get("type", "?")
        types[t] = types.get(t, 0) + 1
    hom = [h for h in hs if "homoeolog" in h.get("type", "") and h.get("id")]
    return len(recs), len(hs), hom, types


def fetch_release_info():
    info = {"fetched_at": now(), "source": REST_ROOT}
    for key, path in (("software", "/info/software?content-type=application/json"),
                      ("compara_plants", "/info/compara/plants?content-type=application/json")):
        try:
            status, hdate, body = http_get(REST_ROOT + path, timeout=60)
            info[key] = {"status": status, "http_date": hdate,
                         "body": json.loads(body) if status == 200 else body.decode("utf-8", "replace")[:500]}
        except Exception as exc:
            info[key] = {"error": str(exc)}
        time.sleep(SLEEP)
    return info


def main():
    ensure_dirs()
    REST.mkdir(parents=True, exist_ok=True)
    members = [m for m in load_members() if m["ensembl_gene_id"]]
    limit = int(os.environ.get("D1B_FETCH_LIMIT", "0") or 0)
    if limit:
        members = members[:limit]
    print(f"members with Ensembl gene: {len(members)}", flush=True)

    manifest = DATA / "rest_manifest.tsv"
    rows = []
    for i, m in enumerate(members, 1):
        gene = m["ensembl_gene_id"]
        path = REST / f"{gene}.json"
        url = HOMOLOGY_URL.format(gene=gene)
        status = hdate = fetched_at = ""
        if path.exists():
            body = path.read_bytes()
            status, hdate = "cached", ""
            fetched_at = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        else:
            status_code, hdate, body = http_get(url)
            status = str(status_code)
            fetched_at = now()
            path.write_bytes(body)
            time.sleep(SLEEP)
        nrec, nhom, hom, types = parse_homoeologs(body, gene)
        rows.append({
            "member_id": m["member_id"],
            "ensembl_gene_id": gene,
            "url": url,
            "http_status": status,
            "http_date": hdate,
            "fetched_at": fetched_at,
            "bytes": len(body),
            "sha256": sha256_file(path),
            "n_records": nrec,
            "n_homologies": nhom,
            "n_homoeolog": len(hom),
            "homology_types": ";".join(f"{k}={v}" for k, v in sorted(types.items())),
        })
        if i % 10 == 0 or i == len(members):
            write_tsv(manifest, list(rows[0].keys()), rows)
            print(f"  {i}/{len(members)} {gene} status={status} homoeolog={len(hom)}", flush=True)

    write_tsv(manifest, list(rows[0].keys()), rows)
    release = fetch_release_info()
    (DATA / "rest_release.json").write_text(json.dumps(release, indent=1) + "\n")
    n404 = sum(1 for r in rows if r["http_status"] == "404")
    n_empty = sum(1 for r in rows if r["n_homoeolog"] == 0)
    print(f"done: {len(rows)} genes, 404={n404}, no_homoeolog={n_empty}", flush=True)
    print(f"software: {release.get('software', {}).get('body')}", flush=True)


if __name__ == "__main__":
    main()
