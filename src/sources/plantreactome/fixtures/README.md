# Plant Reactome fixtures

采集日期：**2026-11-23**（Asia/Shanghai 12:26–13:xx；UTC 04:26–05:xx）。
采集方式：本机 `curl -sS` 匿名直连 `https://plantreactome.gramene.org/ContentService`，无 token / cookie。

共 **15 份**：14 份带 `rawBody` 的真采集件 + 1 份 hierarchy 子树裁剪件（见下表最后一行）。
上游版本：`/data/database/version` = `24`；release 页「Version 24 (Gramene r68) - April 2025」。

每份 `.json` 是 `{capture, rawBody, payload}` 包装：`rawBody` 是上游原体（逐字节），
`payload = JSON.parse(rawBody)`；`sourceSha256` 对 `rawBody` 的 UTF-8 字节计算。

| 文件 | 真实 URL | HTTP | 字节 | 说明 |
|---|---|---|---|---|
| `species-all.json` | `/data/species/all` | 200 | 24,179 | 145 个物种；原体完整保留 |
| `top-pathways-rice.json` | `/data/pathways/top/Oryza%20sativa/` | 200 | 1,765 | 水稻 6 条 top-level；原体完整 |
| `pathway-count-rice.json` | `/data/schema/Pathway/count?species=Oryza%20sativa` | 200 | 3 | 水稻通路总数 `351`；content-type 为 text/plain，正文仍是 JSON 数字 |
| `query-pathway-rice.json` | `/data/query/R-OSA-8933811` | 200 | 58,800 | Circadian rhythm（curated，isInferred=false）；含 hasEvent / literatureReference；原体完整 |
| `query-pathway-wheat.json` | `/data/query/R-TAE-8933811` | 200 | 8,680 | 小麦 Circadian rhythm（projected，isInferred=true，evidenceType=inferred by electronic annotation）；原体完整 |
| `participants-rice.json` | `/data/participants/R-OSA-8933749` | 200 | 667 | 反应参与者；Q10MG9 / PHYB / Os03g0309200 / LOC_Os03g19590；原体完整 |
| `participants-entity-rice.json` | `/data/participants/R-OSA-8933856/referenceEntities` | 200 | 1,484 | 水稻实体 R-OSA-8933856 的参考实体：UniProt Q10MG9 + geneName（含 RAP/MSU）；原体完整 |
| `participants-entity-mismatch.json` | `/data/participants/R-ATH-8933856/referenceEntities` | 200 | 235 | 拟南芥 AT2G18790；作为「检索命中但 ID 核实不上」的反例；原体完整 |
| `search-id-rice.json` | `/search/query?query=Q10MG9&species=Oryza%20sativa` | 200 | 1,070 | 水稻基因 ID 检索命中 3 个实体；原体完整 |
| `search-pathway-rice.json` | `/search/query?query=photosynthesis&species=Oryza%20sativa&types=Pathway` | 200 | 9,491 | 通路关键词检索；原体完整 |
| `low-entity-rice.json` | `/data/pathways/low/entity/R-OSA-8933856` | 200 | 1,260 | 实体 R-OSA-8933856 所在通路（含 curated 与 projected 行）；原体完整 |
| `notfound-id.json` | `/data/query/R-OSA-999999999` | 404 | 189 | 双层 JSON 信封 `code=404 reason=NOT_FOUND`；原体完整 |
| `notfound-search.json` | `/search/query?query=zzzznotexist&species=Oryza%20sativa` | 404 | 163 | 同上；检索无命中 |
| `notfound-species.json` | `/data/pathways/top/Homo%20sapiens/` | 404 | 200 | 同上；物种无 top-level 通路 |
| `hierarchy-rice-circadian.json` | `/data/eventsHierarchy/Oryza%20sativa` | 200 | 349,766（原体） | **裁剪件**：只保留 R-OSA-8933811 子树（3,538 B）；未存原体，按 `UNPROVEN` 登记 |

## 没保留原体的件 / 已知限制

- `hierarchy-rice-circadian.json` 是 349,766 B 整物种 hierarchy 的子树投影；原体太大，未入库。
  它只用于解析/计数回归，**不当作采集证据**（`test/fixtures-provenance.test.ts` 的 `UNPROVEN`）。
- 404 空体是**双层 JSON**：外层是 JSON 字符串，内层才是 `{code,reason,messages}`；
  回放时必须先 `JSON.parse` 一次，否则会把错误信封当成普通字符串。
- `/data/participants/{top-level}` 可能非常慢/很大（2026-11-23 对 R-OSA-2894886 实测 >60 s 未返回），
  未采 top-level participants；工具对直接子事件 >40 的通路直接跳过参与者并写明原因。
- 版本/物种数两套口径：release 页写 139 species，`/data/species/all` 实测 145 条；
  两个数字都记录，不合并。
