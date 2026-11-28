# GXA（Expression Atlas）fixtures

抓取日期：**2026-11-22**（Asia/Shanghai）。全部为匿名只读请求，不含 token / cookie / 个人信息。
完整实测记录见 `runs/gxa/` 与 PR 描述；抓取命令都用 `curl --compressed`（JSON）或 `curl`（FTP 文本）。

| 文件 | 真实 URL | 状态 / 字节 | 保留了什么 | 裁掉了什么 |
|---|---|---|---|---|
| `experiment-E-MTAB-2137.json` | `https://www.ebi.ac.uk/gxa/json/experiments/E-MTAB-2137` | 200 / 12,435 B | 原体全文进 `rawBody`，`payload=JSON.parse(rawBody)`；`columnHeaders` 7 个 assay group 与 `assayGroupSummary.replicates` | 无（verbatim） |
| `configuration-E-MTAB-2137.json` | `https://ftp.ebi.ac.uk/pub/databases/microarray/data/atlas/experiments/E-MTAB-2137/E-MTAB-2137-configuration.xml` | 200 / 2,310 B | 原体全文（XML 文本）同时作为 `rawBody` 与 `payload`；30 个 assay、7 个 `<assay_group>`、g2 的 t1/t2 技术重复 | 无（verbatim） |
| `experiment-notfound-400.json` | `https://www.ebi.ac.uk/gxa/json/experiments/E-MTAB-9999999` | **400** / 72 B | 原体 `{"error":"Experiment with accession E-MTAB-9999999 could not be found"}`；用于核验有文档的 not-found 哨兵 | 无（verbatim） |
| `experiments-wheat.json` | `https://www.ebi.ac.uk/gxa/json/experiments` | 200 / 2,610,109 B | 只保留 18 个 `Triticum aestivum` 目录条目的原字段（accession/description/species/kingdom/loadDate/lastUpdate/rawExperimentType/technologyType/numberOfAssays/experimentalFactors/experimentProjects/experimentType） | 未保留其他 4,544 个实验；**未存 rawBody**（完整原体 2.6 MB 不入库），按 `UNPROVEN` 登记，仅作解析回归 |
| `matrix-raw-counts-head.txt` | `https://ftp.ebi.ac.uk/pub/databases/microarray/data/atlas/experiments/E-MTAB-2137/E-MTAB-2137-raw-counts.tsv.undecorated` | 200 / 13,081,586 B（HEAD） | 完整首行 + 前 4,096 B 真实正文（30 个 ERR 样本列 + TGACv1 基因行） | 完整矩阵 13.1 MB 不入库；此文件是**真实响应切片**，不是完整正文，测试只用于解析与表头校验 |

## 端点 → fixture 对照（AC-16）

| 端点 | fixture |
|---|---|
| `GET /gxa/json/experiments` | `experiments-wheat.json`（payload 投影） |
| `GET /gxa/json/experiments/<accession>` | `experiment-E-MTAB-2137.json`（原体）；`experiment-notfound-400.json`（404/400 分支） |
| `GET …/<accession>-configuration.xml` | `configuration-E-MTAB-2137.json`（原体） |
| `GET …/<accession>-raw-counts.tsv.undecorated` | `matrix-raw-counts-head.txt`（真实切片） |

## 失败路径的 fixture 口径

- **502 / 429 / 200 空正文 / HTML 错误页**：不能按需让上游返回这些状态，仓库里**不伪造“已采集”的 fixture**。
  这些状态在 `test/gxa.test.ts` 里用 `createFetcher` + `Response` 桩构造（真实共享层分类），
  断言 `data_state` 与可读错误；证据是测试输出，不冒充上游采集件。
- **400 not-found** 是唯一能稳定复现的错误分支，已按原体采集（`experiment-notfound-400.json`）。

## 关键事实（写进 manifest.caveats）

1. **raw counts 与 tpm/fpkm 的 ID 不是一套**：raw counts 首列实测 `TRIAE_CS42_…`（TGACv1）；
   heatmap/TPM 的基因行是 `TraesCS…02G…`（IWGSC 02G 代次）。两者不能按行直接对齐。
2. **TPM 文件首列是混合的**：开头 2,575 行是 `ENSRNA…`（Ensembl non-coding RNA），后面才出现其他体系；
   本仓只报“首列样例 + 是否混合”，不假定单一体系。
3. **7 组 × 4 重复 = 28 个生物学重复 / 30 个 assay**：g2（20 DPA aleurone layer）有 6 个 assay，
   其中 `t1`（ERR392082/ERR392078）与 `t2`（ERR392059/ERR392084）各 2 个技术重复，合并后为 4 个生物学重复。
4. **上游目录忽略 `species` 参数**：实测 `?species=Triticum aestivum` 仍返回 4,562 条；本仓本地过滤。
5. **许可**：copyrightable material 为 CC BY 4.0；软件 Apache 2.0（`https://www.ebi.ac.uk/gxa/licence.html`，2026-11-22 200 / 15,010 B）。
