# MaizeGDB fixtures（本地索引型，非 JSON 回放）

这组 fixture 是**官方批量文件的裁剪文本**，不是 HTTP JSON 响应。MaizeGDB 的主站 / `/api` /
MaizeMine / qTeller 在 2026-11-24 实测全部 Cloudflare 403；本仓只接官方静态数据面
`https://download.maizegdb.org/`，三个工具运行时只读本地索引（不联网）。

## 文件与来源

| 文件 | 真实来源 | 裁剪方式 | 用途 |
|---|---|---|---|
| `gff-excerpt.gff3` | `Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.gff3.gz`（12,251,264 B，sha256 `6f45edc7…6f8a`） | 保留 2 个 protein_coding gene 的 `gene/mRNA/exon/CDS` 行；坐标保持在 chr1 的 100–2500 区间 | 测基因结构/位置解析 |
| `nc-excerpt.gff3` | `Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.nc.gff3.gz`（257,316 B，sha256 `b170c3f0…6c94`） | 保留 1 个 non_coding gene；保留上游 `chr##gff-version` / `chr#` 注释行以测跳过逻辑 | 测非编码结构解析 |
| `go-excerpt.csv` | `Zm-B73-REFERENCE-NAM-5.0-GMs-GOTerms.csv.gz`（3,556,105 B，sha256 `8cb667c5…fad9`） | 保留 4 行：2 个同 locus 的 coding gene、1 个 non_coding、1 个只有 GO CSV 坐标的 gene | 测坐标/locus/symbol/GO 与“无 GFF 结构”分支 |
| `locus-v5-excerpt.tsv` | `Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.genemodel_locus.txt.gz`（125,651 B，sha256 `da37e3ab…45ff`） | 保留 3 行 + 上游 `(N rows)` 统计尾行 | 测 v5 gene→locus 与尾部统计行跳过 |
| `locus-v4-excerpt.tsv` | `Zm-B73-REFERENCE-GRAMENE-4.0_Zm00001d.1.genemodel_locus.txt.gz`（151,969 B，sha256 `df2db2cc…4124`） | 保留 3 行 + 统计尾行 | 测 v4 gene→locus（表达映射） |
| `walley-fpkm-excerpt.tsv` | `GeneFunction_and_Expression/Sekon_expression_atlas/B73_RefGen_v4/walley_fpkm.txt`（7,269,343 B，sha256 `f74e6c16…844b`） | 保留表头 + 3 个 v4 gene、2 个组织/条件；含 `NA` | 测表达解析、tissue 过滤、v4 直查 |

## 口径

- 完整文件不入仓；下载用 `plantomics-download`（curl/aria2c + manifest.json + download-log.md），
  落 `~/.cache/plantomics/downloads/maizegdb/<日期>/`，由 `npm run maizegdb:index` 建本地索引。
- 坐标是 GFF3 1-based；表达是 Walley et al. 2016（B73 **v4**，Zm00001d.2）的 FPKM，
  不是 raw counts/TPM，也不是 v5 自产。v5↔v4 经 locus 映射，一对多时不自动合并/平均。
- fixture 不含 token、cookie、个人信息；许可 terms/data policy 页 403，**未核实**；
  这些裁剪件只用于离线测试，不再分发。
