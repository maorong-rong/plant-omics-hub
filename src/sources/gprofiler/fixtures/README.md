# g:Profiler fixtures

抓取日期：**2026-11-24**（UTC 00:48；Asia/Shanghai 08:48）。全部为匿名只读请求，不含 token / cookie / 个人信息。
每份 JSON 都存 `capture`（真实 URL / 状态 / 字节 / 耗时 / content-type / UTC 时刻 / `sourceSha256` /
`rawBodySource=re-collected`）+ `rawBody`（上游原体逐字）+ `payload`（`JSON.parse(rawBody)`）。
`sourceSha256` 是对 `rawBody` 的 UTF-8 字节算的 sha256，可离线复算；完整实测记录见 `runs/gprofiler/probe.jsonl`。

| 文件 | 真实 URL | 状态 / 字节 / 耗时 | 保留了什么 / 裁掉了什么 |
|---|---|---|---|
| `enrich-photosynthesis-go-bp.json` | `POST https://biit.cs.ut.ee/gprofiler/api/gost/profile/`（body 见下） | 200 / 26,039 B / 1.55 s | 原体全文：拟南芥 20 个光合基因 / GO:BP / gSCS 0.05，33 条显著；首条 GO:0009765 / photosynthesis, light harvesting / p=1.66e-33 |
| `enrich-empty.json` | `POST …/api/gost/profile/`（10 个 AT1G01010–AT1G01100） | 200 / 1,260 B / 1.41 s | 原体全文：同一物种/数据源/阈值，`result=[]`；用于「0 条显著 ≠ 没有功能」断言 |
| `convert-athaliana-ensg.json` | `POST …/api/convert/convert/`（`{"organism":"athaliana","target":"ENSG","query":["AT1G01010","AT1G01020","AT1G01030"]}`） | 200 / 992 B / 1.44 s | 原体全文：3 行；NAC001 / ARV1 / NGA3，`n_converted=1` |
| `convert-none.json` | `POST …/api/convert/convert/`（`target="NOPE"`） | 200 / 184 B / 2.22 s | 原体全文：`converted="None"`，用于「占位串 ≠ ID 不存在」断言 |
| `orth-athaliana-osativa.json` | `POST …/api/orth/orth/`（`{"organism":"athaliana","target":"osativa","query":["AT1G01020","AT1G01030"]}`） | 200 / 2,221 B / 1.07 s | 原体全文：7 行；AT1G01020→Os03g0784300（1 行），AT1G01030→6 行（n_result 1–6） |
| `organisms-athaliana-extra.json` | `GET …/api/util/organisms_list?organism=athaliana&extra_data=True` | 200 / 1,120 B / 1.10 s | 原体全文：单个物种对象，含 `nonnumeric_namespaces`（ENSG 等）与 `version=TAIR10`；用于探活断言 |

## 富集 fixture 的请求体

```json
{"organism":"athaliana","query":["AT1G67090","AT5G38420","AT5G38430","AT1G29930","AT1G29920","AT1G29910","AT2G34430","AT2G34420","AT1G76570","AT1G76560","AT1G76550","AT3G27690","AT3G27680","AT5G54270","AT3G54890","AT1G61520","AT3G61470","AT1G45474","AT2G05100","AT2G05070"],"sources":["GO:BP"],"user_threshold":0.05,"significance_threshold_method":"gSCS","all_results":false,"no_iea":false,"domain_scope":"annotated","no_evidences":true}
```

工具默认 `include_evidence=false` → 请求里 `no_evidences=true`；打开 `include_evidence` 时上游会多回 `intersections`（本仓只汇总证据码计数，IEA 是电子推断，不是实验证据）。

## 端点 → fixture 对照

| 端点 | fixture |
|---|---|
| `POST /api/gost/profile/`（正例） | `enrich-photosynthesis-go-bp.json` |
| `POST /api/gost/profile/`（0 条显著） | `enrich-empty.json` |
| `POST /api/convert/convert/`（正例） | `convert-athaliana-ensg.json` |
| `POST /api/convert/convert/`（`converted=None`） | `convert-none.json` |
| `POST /api/orth/orth/`（多行 `n_result`） | `orth-athaliana-osativa.json` |
| `GET /api/util/organisms_list?…&extra_data=True` | `organisms-athaliana-extra.json` |

## 失败路径的 fixture 口径

- **400 / 405 / 5xx / 429**：不伪造“已采集”的 fixture；测试里用 `UpstreamError` 或 `createFetcher` + `Response` 桩构造，走共享层真实分类。
  实测 `GET /api/gost/profile/` 是 **405 / 153 B**（分析端点只接受 POST），记录在 `runs/gprofiler/probe.jsonl`，不进 fixture。
- **g:Convert / g:Orth 的 content-type 是 `text/html; charset=utf-8`**：正文仍是合法 JSON；共享层按正文解析，不按 content-type 分流。
  这个“标错 content-type”的事实写进 `manifest.caveats` 与本文，不靠 fixture 的 content-type 判 JSON。
- **`converted=None` / `ortholog_ensg=N/A`** 是上游 200 响应里的占位串，已按原体采集；工具不把它当“不存在”。

## 关键事实（写进 `manifest.caveats` 与源登记表）

1. **许可**：ToS §2 明确允许 “download, publish, share and reuse the results g:Profiler returns”，需引用 g:Profiler 并遵守底层源条款（§4）；
   §4 同时写 “some sources restrict commercial use or redistribution of their data”，所以默认只查 GO:BP，不把 KEGG/TRANSFAC 当成可自由再分发。
2. **分析端点只接受 POST JSON**：`GET /api/gost/profile/` 405；三个工具都走 `POST_ENDPOINTS` 精确白名单。
3. **富集是统计结果，不是因果**：p 值依赖 gene list / source / background_scope / 阈值；0 条显著 ≠ 没有功能注释或没有富集。
4. **版本**：g:GOSt 响应 `meta.version=e114_eg62_p19_9dc92ac8`；同批 `data_versions?organism=athaliana` 返回 `eg59`，
   两处不一致，原样引用响应版本，不替上游统一。
5. **物种 ID**：API 没有裸 `oryza sativa` / `hordeum vulgare`；水稻用 `osativa`（粳稻）或 `oindica`（籼稻），
   大麦用 `hvgoldenpromise`（Hordeum vulgare subsp. vulgare）。
