# ThaleMine fixtures

抓取日期：**2026-11-24**（UTC 01:1x；Asia/Shanghai 09:1x）。全部为匿名只读 `GET`，带项目 UA
`plant-omics-source-probe/1.0 (+https://github.com/maorong-rong/plant-omics)`，不含 token / cookie / 个人信息。
完整命令与耗时见 `runs/thalemine/probe.jsonl`；本目录每份文件都带 `rawBody` + `sourceSha256`（CAPTURED）。

上游是 BAR / 多伦多大学的 InterMine 5.1 实例 `https://bar.utoronto.ca/thalemine`。
工具只读 `/service/query/results`（JSON 查询，GET，`query` 为 URL 编码的 JSON + `size`）。
**每个 `where` 约束必须带 `code`**：同一条查询去掉 `code` 时上游返回 HTTP 500
`{"wasSuccessful":false,"error":"Service failed."}`（2026-11-24 实测）；补 `code:"A"` 即 200。
这不是“数据不存在”，工具层不会把它当空结果。

| 文件 | 真实 URL（要点） | 状态 / 字节 | 保留了什么 |
|---|---|---|---|
| `version.json` | `GET /service/version?format=json` | 200 / 106 B | `version=35`、`wasSuccessful=true` |
| `gene-abi3.json` | `query/results`，`Gene.primaryIdentifier = AT3G24650` | 200 / 2,135 B | 单行：symbol/name/TAIR 短描述/curator summary/别名/Chr3/3,816 bp |
| `gene-symbol-abi3.json` | `query/results`，`Gene.symbol = ABI3` | 200 / 2,135 B | 与上同字段，验证 symbol 入口 |
| `resolve-abi3.json` | `query/results`，`Gene.symbol = ABI3`，select 只有 3 列 | 200 / 329 B | 符号解析到 `AT3G24650` |
| `resolve-unknown.json` | `query/results`，`Gene.symbol = NOTAGENE` | 200 / 288 B | `results=[]` 的真实空结果 |
| `interactions-abi3.json` | `query/results`，`participant1 = AT3G24650 OR participant2 = AT3G24650`，`size=200` | 200 / 10,065 B | 68 行证据 / 18 个伙伴；BioGRID、IntAct、检测方法、关系、PubMed |
| `interactions-empty.json` | 同上，`AT9G99999` | 200 / 1,008 B | `results=[]` 的真实空结果 |
| `generif-abi3.json` | `query/results`，`Gene.primaryIdentifier = AT3G24650`，按 `timeStamp` 倒序，`size=8` | 200 / 2,777 B | 8 条 NCBI GeneRIF（annotation / 更新时间 / PubMed / 标题） |
| `generif-empty.json` | 同上，`AT9G99999` | 200 / 524 B | `results=[]` 的真实空结果 |

## 端点 → fixture 对照

| 工具 / 请求 | fixture |
|---|---|
| `thalemine_gene(gene="AT3G24650")` | `gene-abi3.json` |
| `thalemine_gene(gene="ABI3")` | `gene-symbol-abi3.json` |
| `thalemine_interactions` / `thalemine_generif` 的 symbol → AGI 解析 | `resolve-abi3.json` / `resolve-unknown.json` |
| `thalemine_interactions(gene="AT3G24650")` | `interactions-abi3.json` |
| `thalemine_interactions(gene="AT9G99999")` | `interactions-empty.json` |
| `thalemine_generif(gene="AT3G24650")` | `generif-abi3.json` |
| `thalemine_generif(gene="AT9G99999")` | `generif-empty.json` |
| `npm run probe -- --source thalemine` | `version.json` |

## 失败路径的 fixture 口径

- **502 / 429 / 200 空正文 / HTML 错误页 / 404**：不伪造“已采集”的上游故障件；在
  `test/thalemine.test.ts` 里用 `createFetcher` + `Response` 桩走真实共享 HTTP 层，断言
  `data_state` 与可读错误。
- **`wasSuccessful:false`**：HTTP 200 的业务失败（如 query JSON 缺 `code`），按
  `UpstreamError` + `AMBIGUOUS_NO_DATA` 抛，不落成“0 条结果”。
- **空结果**：`results:[]` 是 200 + 真空，统一记 `AMBIGUOUS_NO_DATA`；本源没有有文档的
  not-found 哨兵，所以不产生 `NO_DATA_CONFIRMED`，也不写“基因不存在”。

## 关键事实（写进 manifest.caveats）

1. **没有表达量**：v35 model 的 class 列表里没有 `Expression` / `MicroArrayAtlas`；
   `DataSet` 只有 BioGRID / IntAct / GeneRIF / GO / TAIR / UniProt / InterPro / Panther / PSI。
   主页的 “gene expression” 指向已接入的 BAR eFP（`bar` 源），本源不重复造表达工具。
2. **许可 B 档**：BAR About 页 Open Data Policy 原文是 CC BY 4.0；ThaleMine 列在
   “Additional BAR resources”里；但 ThaleMine 自身没有独立许可页（`license.do` / `terms.do` /
   `about.do` 实测 500），`DataSet.licence` 逐数据集混合：BioGRID=MIT、IntAct=Apache-2.0、
   GO/UniProt/PSI=CC BY 4.0、Panther=GPL；TAIR / NCBI / InterPro 为 null（字段未填，不等于没有许可）。
   只做查询级元数据/注释，不整包下载。
3. **版本**：页脚 `BAR ThaleMine v5.1.0-20250704`；BAR About 页写 `v5.1.0-20230710`，两处不一致；
   API 自报 `35`，无全局 release 日期。
4. **物种**：`Organism` 只有 Arabidopsis thaliana / Homo sapiens / Saccharomyces cerevisiae；
   后两个是互作实验宿主/来源，不是基因覆盖；本源只承诺拟南芥。
