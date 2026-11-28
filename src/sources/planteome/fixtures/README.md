# Planteome fixtures

抓取日期：**2026-11-23**（UTC 04:5x；Asia/Shanghai 12:5x）。全部为匿名只读 `GET`，不含 token / cookie / 个人信息。
完整实测记录见 `runs/planteome/` 与 PR 描述；抓取命令为 `curl -sS`。

上游接口两层：

1. **官方文档化 JSON API**（`https://planteome.org/web_services`）：
   `/api/search/ontology?q=…`、`/api/entity/terms?entity=…`、`/api/search/annotation?q=…`、`/api/entity/bioentity/…`。
   返回 `application/json`，信封为 `{service,status,arguments,comments,data,time,date}`；每次只回 10 条，无 numFound/facet。
2. **GOlr/Solr 后端**（`https://browser.planteome.org/solr/select`，即 AmiGO 2 前端的数据源）：
   返回 JSON 正文但 content-type 是 `text/plain; charset=utf-8`，支持 `fq` 过滤、`rows` 分页、`facet` 与 `numFound`。

本仓工具：`planteome_terms` / `planteome_annotations` 用 `/solr/select`（要 numFound/facet/本体过滤）；
`planteome_term` 用官方 `/api/entity/terms`（单术语权威 JSON 信封）。两层的字段名一致（同一 Solr 文档）。

| 文件 | 真实 URL | 状态 / 字节 | 保留了什么 | 裁掉了什么 |
|---|---|---|---|---|
| `solr-terms-leaf-to.json` | `…/solr/select?q=leaf&defType=edismax&qf=…&fq=document_category:ontology_class&fq=idspace:TO&rows=10&fl=id,annotation_class_label,description,idspace,is_obsolete,replaced_by` | 200 / 2,583 B | 工具实际请求的 10 条 TO 术语 + numFound=171（含 `TO:0000069 variegated leaf` 与 `TO:1000001 OBSOLETE cotyledon size`） | 未请求其它 `fl` 字段；行数=10 是请求参数 |
| `api-term-po0009012.json` | `…/api/entity/terms?entity=PO%3A0009012` | 200 / 6,038 B | 官方 JSON 信封原体全文：定义、同义名、xref、topology 边、闭包 | 无（verbatim） |
| `api-term-go0002740.json` | `…/api/entity/terms?entity=GO%3A0002740` | 200 / 833 B | 官方 JSON 信封原体全文：obsolete=true + `replaced_by` | 无（verbatim） |
| `api-term-unknown.json` | `…/api/entity/terms?entity=PO%3A9999999` | 200 / 170 B | 官方 JSON 信封原体全文：`status:"failure"`、`data:[]`、“All IDs unknown: 1” | 无（verbatim） |
| `solr-annotations-to0000396.json` | `…/solr/select?q=annotation_class:"TO:0000396"&fq=document_category:annotation&rows=10&facet.field=taxon_label…` | 200 / 3,511 B | 10 条注释 + numFound=614 + taxon_label facet（Zea mays 198 / Sorghum bicolor 178 / Oryza sativa 120 / Avena sativa 79 / Cenchrus americanus 19 / Hordeum vulgare 13） | 未请求其它 `fl` 字段 |
| `solr-annotations-at4g32150.json` | `…/solr/select?q=AT4G32150&defType=edismax&qf=bioentity_label_searchable^3…&fq=document_category:annotation` | 200 / 3,878 B | 10 条注释 + numFound=51 + taxon facet（Arabidopsis thaliana 51） | 未请求其它 `fl` 字段 |
| `solr-terms-empty.json` | `…/solr/select?q=zzzznotaterm&defType=edismax&fq=document_category:ontology_class` | 200 / 367 B | numFound=0、docs=[] 的真实空结果 | 无（verbatim） |
| `solr-annotations-empty.json` | `…/solr/select?q=annotation_class:"PO:9999999"&fq=document_category:annotation` | 200 / 515 B | numFound=0、docs=[] 的真实空结果 | 无（verbatim） |

以上 8 份都带 `rawBody` + `sourceSha256`（`rawBodySource: re-collected`），计入 fixture 证据闸门的 CAPTURED。

## 端点 → fixture 对照（AC-16）

| 端点 | fixture |
|---|---|
| `GET /solr/select`（ontology_class + idspace:TO） | `solr-terms-leaf-to.json` |
| `GET /api/entity/terms?entity=PO:0009012` | `api-term-po0009012.json` |
| `GET /api/entity/terms?entity=GO:0002740`（obsolete） | `api-term-go0002740.json` |
| `GET /api/entity/terms?entity=PO:9999999`（业务失败信封） | `api-term-unknown.json` |
| `GET /solr/select`（annotation + annotation_class:TO:0000396） | `solr-annotations-to0000396.json` |
| `GET /solr/select`（annotation + bioentity 文本检索） | `solr-annotations-at4g32150.json` |
| `GET /solr/select`（ontology_class 空结果） | `solr-terms-empty.json` |
| `GET /solr/select`（annotation 空结果） | `solr-annotations-empty.json` |

## 失败路径的 fixture 口径

- **502 / 429 / 200 空正文 / HTML 错误页 / 404**：不伪造“已采集”的上游故障件；在 `test/planteome.test.ts` 里用
  `createFetcher` + `Response` 桩走真实共享 HTTP 层，断言 `data_state` 与可读错误（与 Kew/GXA 的做法一致）。
- **NO_DATA_CONFIRMED**：本源没有有文档的 not-found 哨兵（官方 API 的未知 ID 是 `status:"failure"` + `data:[]`，
  不是 404 哨兵），所以不产生 `NO_DATA_CONFIRMED`；未知 ID 记 `NO_DATA_SENTINEL`，空结果记 `AMBIGUOUS_NO_DATA`。
- **NO_DATA_SENTINEL**：`api-term-unknown.json` 是真实业务失败信封，不是伪造件。

## 关键事实（写进 manifest.caveats）

1. **本体 ≠ 注释 ≠ 表达**：术语页给定义/父子/同义名/xref；`annotation` 文档给 gene/QTL↔术语的注释关联；
   两层都没有表达量。`assigned_by` 实测常见 Gramene（注释来源），不是 Planteome 自己重算的表达。
2. **版本**：JSON 响应不含 release 号；release 6.0（2026-01）来自浏览器页脚与
   `documents/release_notes/Planteome_Version_6.0_January_2026`，且 `/solr/select` 的 annotation numFound
   25,863,090 与 release notes 的 associations 数一致（2026-11-23）。
3. **注释规模**：`ontology_class` 69,705 条（idspace：GO 51,842 / NCBITaxon 4,146 / ECO 2,236 / PO 1,996 /
   TO 1,722 / CHEBI 1,621 / PSO 754 / PECO 575 / EO 574 / PATO 147 / ENVO 136 / BFO 17 …）。
   注释按物种只逐项核了五个物种有数据（facet 另见 Cenchrus americanus 19 条，未纳入清单），不按 125 taxa 外推。
4. **许可**：CC BY 4.0（`/about`、`/web_services`、`/tools` 页脚原文）；引用数据集用 release notes 的 DOI。
