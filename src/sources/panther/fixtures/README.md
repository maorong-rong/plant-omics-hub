# PANTHER fixtures（2026-11-23 抓取）

本目录只放**离线测试用**的小样本；PANTHER 的家族 GO 正文（283 MB 解压文本）不在仓库里，
走本地缓存 `~/.cache/plantomics/downloads/panther/<日期>/`。

## 抓取记录

| 文件 | 真实请求 | HTTP | 字节 | 抓取时刻（UTC） |
|---|---|---|---:|---|
| `supportedgenomes.json` | `GET https://pantherdb.org/services/oai/pantherdb/supportedgenomes` | 200 | 32,016 | 2026-11-23T14:53Z |
| `geneinfo-at1g01010.json` | `GET …/geneinfo?organism=3702&geneInputList=AT1G01010` | 200 | 1,907 | 2026-11-23T14:53Z |
| `geneinfo-unmapped.json` | `GET …/geneinfo?organism=3702&geneInputList=NOTAGENE` | 200 | 170 | 2026-11-23T14:53Z |
| `treeinfo-pthr31989-arabidopsis.json` | `GET …/treeinfo?family=PTHR31989&taxonFltr=3702` | 200 | 70,128 | 2026-11-23T14:53Z |
| `treeinfo-invalid-family.json` | `GET …/treeinfo?family=PTHR99999` | 200 | 106 | 2026-11-23T14:53Z |
| `paint-pthr31989-excerpt.txt` | 本地缓存 `PAINT_TreeGrafter_Annotations_TOTAL.txt` 的 PTHR31989 前 40 行 | — | 3,692 | 2026-11-23T14:50Z |

JSON fixture 用 `{capture, payload, rawBody}` 包一层：`capture` 记完整请求、状态、content-type、
原始字节数与 sha256；`payload` 是解析后的 JSON；`rawBody` 是原始正文。**没有裁剪字段**
（treeinfo 只取了 taxonFltr=3702 的 70 KB 版本；全物种版本 7,031,655 B 不进 fixture）。

`paint-pthr31989-excerpt.txt` 只截了 PTHR31989 的前 40 行，用于解析/索引测试；
真实缓存文件有 3,564,945 行 / 15,683 个 family / 283,120,583 B（解压后）。

## 关键上游事实

- `geneinfo` 的 `annotation_list.annotation` 只有 `id` / `name`，**没有 evidence 字段**；
  `unmapped_list.unmapped` 是「未映射」，不是「基因不存在」。
- `treeinfo` 不带 `taxonFltr` 时 PTHR31989 是 7,031,655 B（实测 5.90 s）；带 `taxonFltr=3702`
  是 70,128 B（4.02 s）。`treeinfo?family=PTHR99999` 回 200 + `search.error:
  "Invalid book id specified"`，**不是 404**。
- 官网 HTML（首页 / about.jsp / downloads/index.jsp / family.do）是 **Cloudflare 403**，
  Chrome / curl / Googlebot 三种 UA 都 403（`server: cloudflare`）；REST `/services/oai/pantherdb/*`
  能穿过同一 Cloudflare。静态主机 `data.pantherdb.org` 不走 Cloudflare。

## 家族 GO 缓存（不入仓）

数据集：`PAINT_TreeGrafter_Annotations_TOTAL.txt.gz`

- URL：`https://data.pantherdb.org/ftp/downloads/paint/current/PAINT_TreeGrafter_Annotations_TOTAL.txt.gz`
- 字节：`23,980,614`
- sha256：`03ad195b42a48ff2fb0caadd337bf2c98464382855618c1f14fe2869b3d6bf3f`
- 解压后：`283,120,583 B` / `3,564,945` 行 / `15,683` 个 family（按 PTHR 升序）
- 版本锚：文件 Last-Modified 2026-08-28；PAINT GAF 头写 `PANTHER version: v.19.0`、
  `GO version: 2026-08-05`

本地命令（缓存只在本机，**不要提交**）：

```bash
npm run download -- \
  'https://data.pantherdb.org/ftp/downloads/paint/current/PAINT_TreeGrafter_Annotations_TOTAL.txt.gz' \
  --source panther \
  --expect-sha256 03ad195b42a48ff2fb0caadd337bf2c98464382855618c1f14fe2869b3d6bf3f

npm run build && npm run panther:index
# 指定目录：npm run panther:index -- --dir ~/.cache/plantomics/downloads/panther/2026-11-23
```

索引 `index.json` 的结构：

```json
{
  "version": 1,
  "dataset": "PAINT_TreeGrafter_Annotations_TOTAL",
  "source_url": "…",
  "source_sha256": "03ad…",
  "source_bytes": 23980614,
  "text_file": "PAINT_TreeGrafter_Annotations_TOTAL.txt",
  "text_bytes": 283120583,
  "built_at": "…",
  "line_count": 3564945,
  "family_count": 15683,
  "families": { "PTHR31989": [283090000, 283095000] }
}
```

`panther_go` 只按 family 读 `[start,end)` 字节区间，不扫描 283 MB，也不把正文放进上下文。

## 许可（必须按未核实写）

- 官网 about/downloads 是 403，**当前数据层许可原文未读到**。
- 旧版 README 有字样：`panther_library/14.1/README`（200 / 4,210 B）说 HMM 可按 InterPro
  Copyright agreement 自由再分发、商用无需特别许可但需引用，并受 GPL v2；
  `sequence_classifications/17.0/README`（200 / 6,570 B）只有 GPL v2 代码头，没有数据条款。
- 本仓判据：**代码 GPL 不能代替数据许可**。因此 family/tree/GO 的数据层许可是
  「未核实」；本项目只按**本地研究用途缓存、不再分发**使用，不声称已获再分发许可。

## 证据码

`panther_go` 的家族注释来自 PAINT 祖先节点注释文件，文件逐行只有 GO/PC 列表与 `PTN` 节点，
**不逐行给证据码**。PAINT 的注释方法对应 **IBA**，工具正文按 IBA 标注并明说
「文件未逐行给证据码」；要逐条证据码的 gene→GO 数据在
`gene_association.paint_uniprot.gaf.gz`（401,856,535 B，首 5,000 行全为 IBA）与
`Pthr_GO_19.0.tsv.tar.gz`（237,704,095 B，解压 16,543,712,665 B）里，属 gene 级批量数据，
不作为本单 3 个查询工具的数据底座。
