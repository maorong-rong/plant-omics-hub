# OrthoDB fixtures

抓取日期：**2026-11-23**（UTC 04:50；Asia/Shanghai 12:50）。全部为匿名只读请求，不含 token / cookie / 个人信息。
每份 JSON 都存 `capture`（真实 URL / 状态 / 字节 / 耗时 / content-type / UTC 时刻 / `sourceSha256` /
`rawBodySource=re-collected`）+ `rawBody`（上游原体逐字）+ `payload`（`JSON.parse(rawBody)`）。
`sourceSha256` 是对 `rawBody` 的 UTF-8 字节算的 sha256，可离线复算；完整实测记录见 `runs/orthodb/probe.jsonl`。

| 文件 | 真实 URL | 状态 / 字节 | 保留了什么 / 裁掉了什么 |
|---|---|---|---|
| `search-arabidopsis-v13.json` | `https://data.orthodb.org/v13/search?query=Arabidopsis&level=33090&take=5` | 200 / 1,094 B | 原体全文：`count=23357`，5 条 `bigdata` 全为 `at33090`；无裁剪 |
| `search-empty-v13.json` | `https://data.orthodb.org/v13/search?query=zzzz_no_such_term_orthodb_xyz&level=33090&take=5` | 200 / 78 B | 原体全文：`{"data":null,"count":"0","status":"ok","bigdata":null}`；用于 `NO_DATA_SENTINEL` 断言 |
| `group-1000254at33090.json` | `https://data.orthodb.org/v13/group?id=1000254at33090` | 200 / 1,202 B | 原体全文：`EF-hand domain`，`present_in=3`、`species_count=413`；无裁剪 |
| `group-null-v13.json` | `https://data.orthodb.org/v13/group?id=643341at33090` | 200 / 4 B | 原体全文 `null`；这是 **v12 的 ID 在 v13 查不到**时的形态，不是 404 |
| `og-404-v13.json` | `https://data.orthodb.org/v13/og?id=1000254at33090` | 404 / 190 B | 原体全文：`api.og(id) function` 不在 schema cache；**404 是端点不存在**，不是 OG 不存在 |
| `species-viridiplantae-v13.json` | `https://data.orthodb.org/v13/species?clade=33090` | 200 / 61,686 B | 原体全文：413 个 Viridiplantae 物种；无裁剪 |
| `tab-1000254at33090.tsv` | `https://data.orthodb.org/v13/tab?id=1000254at33090` | 200 / 409 B / `text/plain` | 原体全文：7 列 TSV / 3 行（Gossypium trilobum / G. lobatum / G. aridum）；不是 JSON，故不受 `fixtures-provenance` 的 JSON 计数 |

## 端点 → fixture 对照

| 端点 | fixture |
|---|---|
| `GET /v13/search`（正例） | `search-arabidopsis-v13.json` |
| `GET /v13/search`（0 命中） | `search-empty-v13.json` |
| `GET /v13/group`（正例） | `group-1000254at33090.json` |
| `GET /v13/group`（200 + null） | `group-null-v13.json` |
| `GET /v13/og`（端点 404） | `og-404-v13.json` |
| `GET /v13/species` | `species-viridiplantae-v13.json` |
| `GET /v13/tab` | `tab-1000254at33090.tsv` |

## 失败路径的 fixture 口径

- **502 / 429 / 200 空正文 / 200 HTML / 403 整包**：不能按需让上游返回这些状态，仓库里**不伪造“已采集”的 fixture**；
  这些状态在 `test/orthodb.test.ts` 里用 `createFetcher` + `Response` 桩构造（走共享层真实分类），
  断言 `data_state` 与可读错误。证据是测试输出，不冒充上游采集件。
- **404 端点不存在**是可稳定复现的响应，已按原体采集（`og-404-v13.json`）。
- **403 bulk** 的实测记录在 `runs/orthodb/README.md`（`/v12/download/` 与 `/v13/download/`，153 B nginx 页），
  不进 fixture，因为本仓没有任何 bulk 工具会请求它。

## 关键事实（写进 `manifest.caveats`）

1. **OG ≠ 基因家族/结构域家族**：`1000254at33090` 的名称是 `EF-hand domain`，成员是 3 个 Gossypium 基因；
   名称只是功能描述，不代表它是 Pfam/InterPro 家族。
2. **`present_in` ≠ `species_count`**：前者是组内实际物种数（3），后者是层级总物种数（413）。
3. **版本**：`/v13` = v13.0，`/current` = v13.0，`/v12` = v12.2；上游没有发布日期。
4. **ID 不跨版本继承**：`643341at33090` 在 v12 有 group、在 v13 返回 `null`；工具不把 v12 ID 映射到 v13。
5. **成员 ID 是物种内公共编号/符号**：`Gotri_022497` 是 Gossypium trilobum 的组装编号，但大组里 `LRIT1` 是基因符号、同一物种内可对应多行；`pub_gene_id` 不保证唯一，也不是拟南芥 TAIR/小麦 TraesCS。
