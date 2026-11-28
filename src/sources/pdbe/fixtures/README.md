# PDBe fixtures

抓取日期：**2026-11-23**（UTC 15:47；Asia/Shanghai 23:47）。全部为匿名只读 `GET`，不含 token / cookie / 个人信息。
每份 JSON 都存 `capture`（真实 URL / 状态 / 字节 / 耗时 / content-type / UTC 时刻 / `sourceSha256` /
`rawBodySource=re-collected`）+ `rawBody`（上游原体逐字）+ `payload`（`JSON.parse(rawBody)`）。
`sourceSha256` 是对 `rawBody` 的 UTF-8 字节算的 sha256，可离线复算；完整实测记录见 `runs/pdbe/probe.tsv`。

| 文件 | 真实 URL | 状态 / 字节 | 保留了什么 / 裁掉了什么 |
|---|---|---|---|
| `search-arabidopsis.json` | `https://www.ebi.ac.uk/pdbe/search/pdb/select?q=organism_scientific_name:"Arabidopsis thaliana"&wt=json&rows=5&start=0&group=true&group.field=pdb_id&group.limit=1&group.ngroups=true&fl=pdb_id,title,experimental_method,resolution,organism_scientific_name,release_date,uniprot_coverage` | 200 / 3,075 B（正文 JSON，content-type `text/plain;charset=utf-8`） | 原体全文：`matches=4906`、`ngroups=2852`、5 个分组；无裁剪 |
| `search-uniprot-p17839.json` | `…/search/pdb/select?q=uniprot_accession:P17839&…&rows=5` | 200 / 999 B | 原体全文：`matches=1`、`ngroups=1`，唯一命中 `8cra`（拟南芥 SEPALLATA3 keratin-like 域，2.4 Å，coverage 0.373）；无裁剪 |
| `search-empty.json` | `…/search/pdb/select?q=organism_scientific_name:"Nonexistent plantzzz"&…&rows=5` | 200 / 498 B | 原体全文：`matches=0`、`ngroups=0`、`groups=[]`；真实空结果，不是伪造 |
| `entry-summary-1rwt.json` | `https://www.ebi.ac.uk/pdbe/api/pdb/entry/summary/1rwt` | 200 / 735 B | 原体全文：菠菜（Spinacia oleracea）捕光复合体 LHCII，X-ray diffraction，9 个配体，60-mer 组装；无裁剪 |
| `entry-experiment-1rwt.json` | `https://www.ebi.ac.uk/pdbe/api/pdb/entry/experiment/1rwt` | 200 / 1,305 B | 原体全文：resolution 2.72 / resolution_low 10 / r_work 0.194 / r_free 0.221 / 空间群 H 3 2；无裁剪 |
| `entry-summary-0abc-404.json` | `https://www.ebi.ac.uk/pdbe/api/pdb/entry/summary/0abc` | 404 / 58 B | 原体全文：`{"message":"Requested endpoint does not contain any data"}`（**no-data 哨兵**；`0abc` 是形态合法但不存在的 ID） |
| `best-structures-p78348.json` | `https://www.ebi.ac.uk/pdbe/api/mappings/best_structures/P78348` | 200 / 7,948 B | 原体全文：46 条链级映射、去重后 16 个 PDB 条目（9e4i / 9e4f / 9e4j …）；无裁剪 |
| `best-structures-p43247-404.json` | `https://www.ebi.ac.uk/pdbe/api/mappings/best_structures/P43247` | 404 / 58 B | 原体全文：同一条 no-data 消息（合法 accession、PDB 无条目） |

## 端点 → fixture 对照

| 端点 | fixture |
|---|---|
| `GET /search/pdb/select`（物种精确匹配，按 pdb_id 分组） | `search-arabidopsis.json` |
| `GET /search/pdb/select`（UniProt accession） | `search-uniprot-p17839.json` |
| `GET /search/pdb/select`（0 命中） | `search-empty.json` |
| `GET /api/pdb/entry/summary/<id>` | `entry-summary-1rwt.json`、`entry-summary-0abc-404.json` |
| `GET /api/pdb/entry/experiment/<id>` | `entry-experiment-1rwt.json` |
| `GET /api/mappings/best_structures/<acc>` | `best-structures-p78348.json`、`best-structures-p43247-404.json` |

## 失败路径的 fixture 口径

- **404 两种形态**：路由错是 `{"detail":"Not Found"}`（22 B），无数据是
  `{"message":"Requested endpoint does not contain any data"}`（58 B）。仓库只采集后者（可稳定复现的 no-data）；
  前者用 `createFetcher` + `Response` 桩在 `test/pdbe.test.ts` 构造，不冒充上游采集件。
- **5xx / 429 / 200 空正文 / 200 HTML**：不伪造“已采集”，同样用 `createFetcher` 桩测数据态与可读错误。

## 关键事实（写进 `manifest.caveats`）

1. **检索按实体（链）计数**：拟南芥 `matches=4906` 但 `ngroups=2852`；同一个 `8igd` 在 3 条 rows 里出现两次。
   工具固定 `group=true&group.field=pdb_id&group.ngroups=true`，两个数分别报。
2. **正文是 JSON 但 content-type 是 `text/plain`**：共享层按 JSON 解析（不按 content-type 推断）；
   本源不设 `expectText`。
3. **分辨率不是质量评分**：`1rwt` 2.72 Å；NMR / 部分 cryo-EM 条目 `resolution` 为 null，
   工具写「未给」而不是 0。
4. **coverage 是序列覆盖比例**：`P17839` 唯一命中 `8cra` 的 coverage 是 0.373（只解析了 97–190 区间），
   不代表结构“只有 37% 对”。
5. **两类 404 不可混用**：只有 `message` 形态进 `NO_DATA_CONFIRMED`；`detail` 形态仍是路由问题。
