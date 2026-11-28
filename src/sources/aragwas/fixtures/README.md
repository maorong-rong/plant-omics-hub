# AraGWAS fixture 说明

采集时间：**2026-11-23 18:53–19:07 UTC**（北京时间 2026-11-24 02:53–03:07）；`api-version` 与主表在 18:53–18:56，`api-study-1-associations-p-empty` 在 19:06 补采。
采集方式：本机 Linux、匿名 GET、固定 UA `plant-omics-source-probe/1.0 (+https://github.com/maorong-rong/plant-omics)`；
未登录、未带 cookie/token、未下载整包。每份 JSON 同时保存 `rawBody`（上游原体）与
`capture.sourceSha256`（对原体字节的 SHA-256，大写），`payload` 是原体的 `JSON.parse` 结果，
`capture.payloadRelation = "verbatim"`（未裁剪字段）。

| 文件 | 请求 | HTTP | 原体字节 | 用途 |
|---|---|---:|---:|---|
| `api-version.json` | `GET /api/version/` | 200 | 263 | probe：version/build/githash |
| `api-study-1.json` | `GET /api/studies/1/` | 200 | 847 | study 详情：表型、样本、阈值、DOI |
| `api-study-1-associations.json` | `GET /api/studies/1/associations/?limit=3` | 200 | 3,931 | study 前 3 条关联（默认 permutation 过滤） |
| `api-study-1-associations-empty.json` | `GET /api/studies/1/associations/?limit=3&maf=10&significant=p` | 200 | 92 | 0 条关联的 200 空分页信封 |
| `api-study-1-associations-p-empty.json` | `GET /api/studies/1/associations/?limit=3&significant=p` | 200 | 92 | study 1 显式 permutation 阈值的 0 条（其 top associations 均低于该阈值） |
| `api-gene-at1g01010.json` | `GET /api/genes/AT1G01010/` | 200 | 1,663 | AGI 基因详情（isoform/坐标/描述） |
| `api-gene-at1g01010-associations.json` | `GET /api/genes/AT1G01010/associations/?limit=3&significant=p` | 200 | 5,174 | 基因区前 3 条 permutation 显著关联 |
| `api-search-flc.json` | `GET /api/search/search_results/FLC/` | 200 | 6,724 | 全局搜索三组结果 |
| `api-search-empty.json` | `GET /api/search/search_results/zzzznotfound/` | 200 | 145 | 搜索无命中（三组空数组） |
| `api-study-99999.json` | `GET /api/studies/99999/` | **404** | 23 | DRF 通用 404（不是 not-found 哨兵） |
| `api-study-99999-associations.json` | `GET /api/studies/99999/associations/?limit=3` | 200 | 92 | 不存在的 study 也回 200 空分页，不据此写“不存在” |

## 未做的事

- **没有整包下载**：`/api/genotypes/download`、`/api/koassociations/bulk_download`、整库 HDF5 均未请求。
- **没有裁剪**：上述原体都是上游返回的完整 JSON；关联页只请求 `limit=3`，不是本地裁剪。
- **没有凭据**：fixture 内不含账号、cookie、token 或个人信息。
- **许可边界**：代码仓 MIT、2020 论文 CC BY 4.0、FAQ 说 all data public；但单 study 的 DataCite
  `rightsList` 为空，数据条目没有单独的数据许可。fixture 只用于离线解析回归，不构成再分发许可；
  本仓不把 fixture 当数据发布物，也不在工具里回传整包。
