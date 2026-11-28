# BAR fixtures

采集日期：**2026-11-23**（Asia/Shanghai 15:5x–16:0x；UTC 07:5x–08:0x）。
采集方式：本机 Python `urllib` 匿名直连 `https://bar.utoronto.ca`，无 token / cookie / 个人信息。
上游版本：about 页「BAR Version 23-09」；API Swagger `info.version=0.0.1`。

共 **22 份**，全部带 `rawBody` 真采集件（`rawBodySource: re-collected`），
每份 `.json` 是 `{capture, rawBody, payload}` 包装：`rawBody` 是上游原体（逐字节），
`payload = JSON.parse(rawBody)`（`api-404-html.json` 不是 JSON，`payload` 就是原体原文）；
`sourceSha256` 对 `rawBody` 的 UTF-8 字节计算。除 `api-404-html.json` 外均为 `application/json`。

| 文件 | 真实请求 | HTTP | 字节 | 说明 |
|---|---|---|---|---|
| `efp-species.json` | `GET /api/efp_image/` | 200 | 152 | 8 个 eFP 图像物种 |
| `datasets-arabidopsis.json` | `GET /api/microarray_gene_expression/arabidopsis/databases` | 200 | 901 | 22 个 view→database |
| `datasets-rice.json` | `GET /api/microarray_gene_expression/rice/databases` | 200 | 446 | 水稻 11 个 view→database |
| `datasets-invalid-species.json` | `GET /api/microarray_gene_expression/sorghum/databases` | 200 | 53 | 业务错误 `wasSuccessful=false` + `Invalid species`（200 非成功） |
| `expression-abi3-embryo.json` | `GET /api/gene_expression/expression/embryo/AT3G24650` | 200 | 1,056 | ABI3 胚数据集 25 条值 |
| `expression-not-found.json` | `GET /api/gene_expression/expression/embryo/AT5G99999` | 404 | 106 | not-found 哨兵 `No expression data found for …` |
| `expression-unknown-database.json` | `GET /api/gene_expression/expression/notadb/AT3G24650` | 400 | 63 | `Unknown database` 业务错误 |
| `expression-upstream-500.json` | `GET /api/gene_expression/expression/atgenexp/AT1G01010` | 500 | 37 | 用 AGI 查微阵列 dataset 触发的真实 500（`Internal Server Error`） |
| `gaia-abi3.json` | `GET /api/gaia/aliases/ABI3` | 200 | 659 | 跨物种别名命中 |
| `gaia-not-found.json` | `GET /api/gaia/aliases/zzzznotexist` | 404 | 51 | not-found 哨兵 `Nothing found` |
| `interactions-rice.json` | `GET /api/interactions/rice/LOC_Os03g19590` | 200 | 1,561 | 12 条互作；含自互作 |
| `interactions-rice-invalid.json` | `GET /api/interactions/rice/AT3G24650` | 400 | 64 | 非水稻 ID：`Invalid species or gene ID` |
| `loc-rice.json` | `GET /api/loc/rice/LOC_Os03g19590.1` | 200 | 95 | `predicted_location=Nucleus` |
| `loc-rice-invalid.json` | `GET /api/loc/rice/LOC_Os03g19590` | 400 | 64 | 无转录本后缀：`Invalid species or gene ID` |
| `suba-abi3-all.json` | `POST /interactions2/cgi-bin/suba4.php` `{"AGI_IDs":["AT3G24650"],"include_predicted":true}` | 200 | 190 | SUBA4：`includes_predicted=yes`、`includes_experimental=yes`、nucleus 40 |
| `suba-abi3-experimental.json` | 同上 `include_predicted:false` | 200 | 95 | SUBA4：`includes_predicted=no`、nucleus 20 |
| `suba-empty.json` | `POST …/suba4.php` `{"AGI_IDs":["AT5G99999"],…}` | 200 | 80 | 合法 AGI 无记录：两个 flags=no、`data:[]` |
| `suba-fail.json` | `POST …/suba4.php` `{"AGI_IDs":["NOTAGENE"],…}` | 200 | 95 | 业务错误 `{"status":"fail","result":"Array of AGI IDs were not properly formatted…"}` |
| `aiv-interactions-abi3.json` | `POST /interactions2/cgi-bin/get_interactions_dapseq.php` `{"loci":"AT3G24650","recursive":false,"published":true,"querydna":false}` | 200 | 3,521 | AIV 2.0 文献互作（reference + MI + pcc） |
| `aiv-interactions-empty.json` | 同上 `loci=AT1G01020` | 200 | 16 | `{"AT1G01020":[]}`，本次无记录 |
| `aiv-interactions-fail.json` | 同上 `loci=NOTAGENE` | 200 | 49 | 业务错误 `{"status":"fail","error":"Gene ID is not valid."}` |
| `api-404-html.json` | `GET /api/definitely-not-a-route` | 404 | 207 | Flask 默认 HTML 错误页（非 JSON；`payload`=原体原文） |

## 已知限制 / 口径

- **CAPTCHA**：网页 eFP CGI `POST /efp_arabidopsis/cgi-bin/efpWeb.cgi` 实测返回
  `An error has occurred: Captcha failed`，页面要求算术题；本仓不使用该 CGI，未尝试绕过。
  上述 `/api/` 与 `interactions2/cgi-bin/` 端点本次均未出现 CAPTCHA。
- **WAF/UA**：共享默认 UA `plant-omics-mcp/0.1 (research aggregation; see README)` 实测被 BAR 返回
  **403 HTML**（`Request forbidden by administrative rules`）；换成
  `plant-omics-agent/1.0 (+https://github.com/maorong-rong/plant-omics)` 后同一 URL 200 JSON。
  本仓只在 BAR 请求上覆盖 user-agent，不改全局 UA。上述 fixture 用后一个 UA 采集。
- **legacy CGI 不在 OpenAPI**：`suba4.php` 与 `get_interactions_dapseq.php` 是 AIV 2.0 前端
  （`https://bar.utoronto.ca/interactions2/`，源码 `https://github.com/VinLau/AIV-v2-cytoscapeJS`）
  实际调用的端点；Swagger 未收录。本仓按 T2 证据处理，真实请求与响应见上表。
- **200 也可能是业务错误**：`datasets-invalid-species.json`、`suba-fail.json`、`aiv-interactions-fail.json`
  都是 HTTP 200 + 业务失败；工具层必须查 `wasSuccessful` / `status=fail`。
- **not-found 语义**：`expression-not-found.json` 与 `gaia-not-found.json` 是 404 + 明确 error 文本，
  只表示“本次查询无记录”；不据此写“该基因不存在”。
- **rice 互作/定位证据**：`interactions-rice.json` 只有 `total_hits/Num_species/Quality/pcc`，
  `loc-rice.json` 只有 `predicted_location`；两者都没有实验/预测/同源分类。字段语义未在 BAR 文档中
  对 rice 端点声明，本仓不推断。
- **定量口径**：`expression-abi3-embryo.json` 的值（6.08–72.55）是 eFP 数据集内处理后信号；
  eFP 帮助页说明 Absolute 模式按阈值缩放，API 不暴露 mode/归一化；不是 raw counts。
