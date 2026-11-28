# QuickGO fixtures

采集日期：**2026-11-23**（Asia/Shanghai 15:38–15:43；UTC 07:38–07:43）。
采集方式：本机 Node `fetch` 匿名直连 `https://www.ebi.ac.uk/QuickGO/services`，无 token / cookie / 个人信息。
上游版本：`/ontology/go/about` → `{"go":{"version":"http://purl.obolibrary.org/obo/go/releases/2026-11-21/extensions/go-plus.owl","timestamp":"2026-11-21"}}`。

共 **19 份**，全部带 `rawBody` + `sourceSha256`（`rawBodySource: re-collected`），
`payload = JSON.parse(rawBody)`；`sourceSha256` 对 `rawBody` 的 UTF-8 字节计算。
非 JSON 的 3 份（API 文档 HTML / 404 HTML）`payload = rawBody` 原文。

| 文件 | 真实 URL（相对 `https://www.ebi.ac.uk/QuickGO`） | HTTP | 字节 | content-type |
|---|---|---|---:|---|
| `annotation-taxon-3702.json` | `/services/annotation/search?taxonId=3702&limit=2` | 200 | 1,037 | application/json |
| `annotation-taxon-wheat.json` | `/services/annotation/search?taxonId=4565&limit=2` | 200 | 1,095 | application/json |
| `annotation-taxon-maize.json` | `/services/annotation/search?taxonId=4577&limit=2` | 200 | 1,416 | application/json |
| `annotation-gene-q10mg9.json` | `/services/annotation/search?geneProductId=Q10MG9&limit=5` | 200 | 3,066 | application/json |
| `annotation-go-3677-taxon-3702.json` | `/services/annotation/search?goId=GO:0003677&taxonId=3702&limit=100&page=1` | 200 | 51,952 | application/json |
| `annotation-go-empty.json` | `/services/annotation/search?goId=GO:9999999&limit=5` | 200 | 85 | application/json |
| `annotation-bad-taxon.json` | `/services/annotation/search?taxonId=abc&limit=2` | 400 | 146 | application/json |
| `annotation-qualifier-contributes.json` | `/services/annotation/search?taxonId=3702&qualifier=contributes_to&limit=3` | 200 | 1,809 | application/json |
| `term-3677.json` | `/services/ontology/go/terms/GO:0003677` | 200 | 1,407 | application/json |
| `term-3677-complete.json` | `/services/ontology/go/terms/GO:0003677/complete` | 200 | 20,180 | application/json |
| `term-graph-3677.json` | `/services/ontology/go/terms/graph?startIds=GO:0003677&stopIds=GO:0003674` | 200 | 449 | application/json |
| `term-obsolete-0016915.json` | `/services/ontology/go/terms/GO:0016915/complete` | 200 | 2,589 | application/json |
| `term-not-found.json` | `/services/ontology/go/terms/GO:9999999` | 200 | 47 | application/json |
| `term-names-3702.json` | `/services/ontology/go/terms/GO:0003729,GO:0005634` | 200 | 2,894 | application/json |
| `term-names-q10mg9.json` | `/services/ontology/go/terms/GO:0000155,GO:0009881,GO:0031516,GO:0042803` | 200 | 2,414 | application/json |
| `term-names-contributes.json` | `/services/ontology/go/terms/GO:0001181,GO:0005085,GO:0051011` | 200 | 3,829 | application/json |
| `go-about.json` | `/services/ontology/go/about` | 200 | 122 | application/json |
| `api-docs-html.json` | `/api/index.html` | 200 | 15,610 | text/html |
| `route-404-html.json` | `/services/annotation/nope` | 404 | 275 | text/html |

## 每份的用途

- **注释正例**：`annotation-taxon-3702`（QGO3-01 原值 1,037 B）、`annotation-taxon-wheat`、`annotation-taxon-maize`、
  `annotation-gene-q10mg9`（taxon 39947）、`annotation-go-3677-taxon-3702`（一页 100 条 / 72 个基因产物 / 79 页）、
  `annotation-qualifier-contributes`（qualifier 原样保留）。
- **200 空**：`annotation-go-empty`（无效 GO id，`results:[]`）、`term-not-found`（无效 GO id，`results:[]`）。
- **400**：`annotation-bad-taxon`（`{"url","messages"}`；不把 messages 拼进模型可见文本）。
- **term 本体**：`term-3677`（基础）、`term-3677-complete`（replaces / secondaryIds / history）、
  `term-graph-3677`（直接父级边）、`term-obsolete-0016915`（obsolete / replacements / comment）。
- **名称补取**：三份 `term-names-*` 覆盖注释工具会补的 GO id（`goName` 在 annotation/search 里实测为 null）。
- **版本锚**：`go-about`（GO release 2026-11-21）。
- **失败路径**：`api-docs-html`（200 HTML → `UPSTREAM_UNREACHABLE`）、`route-404-html`（404 HTML → `AMBIGUOUS_NO_DATA`）。

## 没保留的件 / 已知限制

- **429 / 503 没有真实触发**：不主动制造限流；共享层行为由 `test/quickgo.test.ts` 的离线 429/503 响应与
  `test/six-state.test.ts` 覆盖，正文如实写「未真实触发」。
- **注释数量随 GOA 每日更新**：本目录的数字是 2026-11-23 快照；探活断言只核结构/taxon，不钉精确命中数。
- **`annotation/search` 的 `goName` / `taxonName` 实测为 null**：工具另取 `terms` 补名称；补不到就只给 GO id。
- **`/annotation/api.json` 200 / 0 字节**：OpenAPI 规范页坏；定级依据是官方 REST 文档页 + 实测参数，见
  `docs/quickgo-probe-2026-11-23/README.md` §3.4。
- **不含私人内容**：全部是公开的 GO/GOA 注释与本体元数据；无 token / cookie / 个人信息。
