#!/usr/bin/env python3
"""Dump the 1001 Genomes imputed binary SNP matrix into flat little-endian arrays.

This helper is **only** used at index-build time (`npm run onekg:index`).  It needs
`h5py` + numpy and reads a local file; it never touches the network.

Input : 1001_SNP_MATRIX/imputed_snps_binary.hdf5 (from the official 1001G v3.1 release)
Output: positions.i32          int32 little-endian, one row per imputed SNP
        alt_counts.u16         uint16 little-endian, number of accessions with value 1
        hdf5-meta.json         row counts / chromosome regions / accession IDs

The HDF5 layout (from the release's own h5m2csv.py):
  positions (N,) int32                 positions sorted within each chromosome
  positions.attrs['chr_regions']       [[start,end], ...] for Chr1..Chr5
  snps (N, 1135) int8                  0/1 binary calls
  accessions (1135,) bytes             numeric accession IDs

The matrix does not carry REF/ALT alleles; `alt_counts` is literally "how many
accessions have value 1 at this row", not a validated ALT allele count.
"""

import argparse
import json
import os
import sys
import time


def fail(message: str, code: int = 2) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(code)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--hdf5", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--chunk", type=int, default=200_000)
    args = parser.parse_args()

    try:
        import h5py  # noqa: WPS433 (deliberate optional dependency)
        import numpy as np
    except ImportError as exc:  # pragma: no cover - environment dependent
        print(
            "缺少 python3 依赖 h5py/numpy；建 1001G 索引需要它们（只在建索引时用，运行时不依赖）：\n"
            "  python3 -m pip install --user h5py\n"
            f"原始错误：{exc}",
            file=sys.stderr,
        )
        raise SystemExit(3)

    if not os.path.isfile(args.hdf5):
        fail(f"找不到 HDF5 文件：{args.hdf5}")
    os.makedirs(args.out, exist_ok=True)

    started = time.time()
    tmp_pos = os.path.join(args.out, "positions.i32.tmp")
    tmp_cnt = os.path.join(args.out, "alt_counts.u16.tmp")
    tmp_meta = os.path.join(args.out, "hdf5-meta.json.tmp")

    with h5py.File(args.hdf5, "r") as handle:
        positions = handle["positions"]
        snps = handle["snps"]
        accessions = handle["accessions"]
        n_variants = int(positions.shape[0])
        n_accessions = int(snps.shape[1])
        if int(accessions.shape[0]) != n_accessions:
            fail(f"accessions 数量 {accessions.shape[0]} 与 snps 列数 {n_accessions} 不一致")
        chr_regions = [[int(a), int(b)] for a, b in positions.attrs["chr_regions"]]
        if len(chr_regions) != 5:
            fail(f"chr_regions 应有 5 条染色体，实际 {len(chr_regions)}")
        expected = 0
        for index, (start, end) in enumerate(chr_regions):
            if start != expected or end < start:
                fail(f"chr_regions[{index}] 不连续：{start}-{end}，期望从 {expected} 开始")
            expected = end
        if expected != n_variants:
            fail(f"chr_regions 覆盖 {expected} 行，与 positions 的 {n_variants} 行不一致")

        accession_ids = []
        for raw in accessions[:]:
            if isinstance(raw, bytes):
                accession_ids.append(raw.decode("ascii"))
            else:
                accession_ids.append(str(raw))

        with open(tmp_pos, "wb") as pos_out, open(tmp_cnt, "wb") as cnt_out:
            pos_out.write(np.asarray(positions[:], dtype="<i4").tobytes())
            total_ones = 0
            bad_values = 0
            for start in range(0, n_variants, args.chunk):
                chunk = snps[start:start + args.chunk]
                ones = (chunk == 1).sum(axis=1)
                zeros = (chunk == 0).sum(axis=1)
                bad = int(chunk.size - int(ones.sum()) - int(zeros.sum()))
                bad_values += bad
                total_ones += int(ones.sum())
                cnt_out.write(np.asarray(ones, dtype="<u2").tobytes())

    meta = {
        "n_variants": n_variants,
        "n_accessions": n_accessions,
        "chr_regions": chr_regions,
        "accessions": accession_ids,
        "total_ones": total_ones,
        "mean_alt_count": (total_ones / n_variants) if n_variants else 0,
        "non_binary_cells": bad_values,
        "positions_bytes": os.path.getsize(tmp_pos),
        "alt_counts_bytes": os.path.getsize(tmp_cnt),
        "elapsed_s": round(time.time() - started, 2),
    }
    with open(tmp_meta, "w", encoding="utf-8") as meta_out:
        json.dump(meta, meta_out, ensure_ascii=False, indent=2)
        meta_out.write("\n")

    os.replace(tmp_pos, os.path.join(args.out, "positions.i32"))
    os.replace(tmp_cnt, os.path.join(args.out, "alt_counts.u16"))
    os.replace(tmp_meta, os.path.join(args.out, "hdf5-meta.json"))
    print(json.dumps({k: meta[k] for k in (
        "n_variants", "n_accessions", "total_ones", "mean_alt_count",
        "non_binary_cells", "positions_bytes", "alt_counts_bytes", "elapsed_s",
    )}, ensure_ascii=False))


if __name__ == "__main__":
    main()
