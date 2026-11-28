# Phytozome fixtures

抓取日期：**2026-11-23**（UTC 14:32；Asia/Shanghai 22:32）。全部为匿名只读 GET，不含 token / cookie / 个人信息。
每份 JSON 都存 `capture`（真实 URL / 状态 / 字节 / 耗时 / content-type / UTC 时刻 / `sourceSha256` /
`rawBodySource=re-collected`）+ `rawBody`（上游原体逐字）+ `payload`（`JSON.parse(rawBody)`）。
`sourceSha256` 是对 `rawBody` 的 UTF-8 字节算的 sha256，可离线复算。

| 文件 | 真实 URL | 状态 / 字节 / 耗时 | 保留了什么 |
|---|---|---|---|
| `search-triticum.json` | `https://files.jgi.doe.gov/phytozome_file_list/?api_version=2&d=asc&q=Triticum%20aestivum&x=1` | 200 / 32,927 B / 1,846 ms | 原体全文：`total=3`、`file_total=75`，首条 `Triticum aestivum cv. Thatcher V1`（genome_id 991，17 文件） |
| `genome-oryza-323.json` | `https://files.jgi.doe.gov/phytozome_file_list/?api_version=2&d=asc&genome_id=323&x=1` | 200 / 68,301 B / 877 ms | 原体全文：`Oryza sativa v7.0`（genome_id 323，24 文件），含 3 个 GFF3（`gene.gff3.gz` 状态 `BACKUP_COMPLETE`、`gene_exons.gff3.gz` 状态 `RESTORED`） |
| `empty.json` | `https://files.jgi.doe.gov/phytozome_file_list/?api_version=2&d=asc&genome_id=999999&x=1` | 200 / 2,848 B / 548 ms | 原体全文：`total=0`、`file_total=0` 的合法空信封（用于“0 条不写成不存在”断言） |

原体均未裁剪（`payloadRelation=verbatim`）；JSON 里每个 genome 都带全部文件，所以 323 一份就有 68 KB。

## 端点 → fixture 对照

| 端点 | fixture |
|---|---|
| `GET /phytozome_file_list/?…&q=<species>&x=1`（正例） | `search-triticum.json` |
| `GET /phytozome_file_list/?…&genome_id=323&x=1`（genome + 文件清单） | `genome-oryza-323.json` |
| `GET /phytozome_file_list/?…&genome_id=999999&x=1`（0 命中） | `empty.json` |

## 失败路径的 fixture 口径

- **5xx / 200 HTML / 200 空正文**：不能按需让上游返回这些状态，仓库里**不伪造“已采集”的 fixture**；
  `test/phytozome.test.ts` 用 `createFetcher` + `Response` 桩构造，走共享层真实分类，断言
  `data_state` 与可读错误。证据是测试输出，不冒充上游采集件。
- **BioMart/PhytoMine 维护页**：2026-11-23 实测 89,418 B，不是本源的任何工具会请求的 URL；
  记录在 `manifest.caveats` 与此前的变更，不进 fixture。

## 关键事实（写进 `manifest.caveats`）

1. **BioMart/PhytoMine 停服**：`/biomart/martservice?type=registry` 与 `/phytomine/service/query/results`
   均 HTTP 200 + 89,418 B 维护公告（2026-11-09 起，无恢复时间表）；不是端点不存在。
2. **这是文件目录**：返回 genome / 文件元数据与下载路径，不解析 GFF3、不返回基因记录或序列。
3. **`genome_id` 是 JGI `phytozome_genome_id`**（323 = 水稻 v7.0），不是 NCBI taxid。
4. **文件状态不是有/无**：`gene.gff3.gz` 实测 `BACKUP_COMPLETE`（需申请恢复），
   `gene_exons.gff3.gz` 为 `RESTORED`；非 RESTORED 不能写成“文件不存在”。
5. **数据使用状态**：`Oryza sativa v7.0` 的 genome 与文件均为 `Unrestricted`；
   许可按 JGI Data Policy（embargo 结束后 “unrestricted for use”）。
