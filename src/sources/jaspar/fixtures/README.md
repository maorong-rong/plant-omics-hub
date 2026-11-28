# JASPAR fixtures

抓取日期：**2026-11-23**（UTC）。全部为匿名只读请求（仅带本仓 UA），不含 token / cookie / 个人信息。
完整实测记录见 `runs/jaspar/` 与 PR 描述；本次抓取用 `curl -sS -m 60`。

| 文件 | 真实 URL | 状态 / 字节 | 保留了什么 | 裁掉了什么 |
|---|---|---|---|---|
| `matrix-list-plants-latest.json` | `https://jaspar.elixir.no/api/v1/matrix/?tax_group=plants&version=latest&page_size=5` | 200 / 1,252 B | 原体全文进 `rawBody`，`payload=JSON.parse(rawBody)`；第 1 页 5 条，`count=1100`，`next` 指向第 2 页 | 无（verbatim） |
| `matrix-list-mads.json` | `…/matrix/?tax_group=plants&version=latest&tf_class=MADS&page_size=5` | 200 / 1,265 B | 原体全文；`tf_class=MADS` 第 1 页 5 条，`count=28` | 无（verbatim） |
| `matrix-list-mads-full.json` | `…/matrix/?tax_group=plants&version=latest&tf_class=MADS&page=1&page_size=100` | 200 / 6,313 B | 原体全文；28 条正好一页（AG/AGL1/…/TAGL1），`count=28` | 无（verbatim） |
| `matrix-list-wheat.json` | `…/matrix/?tax_group=plants&version=latest&tax_id=4565&page_size=5` | 200 / 1,320 B | 原体全文；小麦（tax_id 4565）第 1 页 5 条，`count=58` | 无（verbatim） |
| `matrix-list-empty.json` | `…/matrix/?tax_group=plants&version=latest&name=NO_SUCH_TF_XYZ` | 200 / 52 B | 原体全文；`count=0` + `results=[]`（200 空分页形态） | 无（verbatim） |
| `matrix-detail-MA0570.3.json` | `https://jaspar.elixir.no/api/v1/matrix/MA0570.3/` | 200 / 849 B | 原体全文；PFM 10 列、`class=Basic leucine zipper factors (bZIP)`、`family=Group A`、拟南芥 3702、PubMed 10636868、UniProt Q9M7Q5 | 无（verbatim） |
| `matrix-detail-MA0005.1.json` | `…/matrix/MA0005.1/` | 200 / 811 B | 原体全文；MADS box factors / Type II 的 AG 矩阵，PFM 11 列 | 无（verbatim） |
| `matrix-detail-notfound-404.json` | `…/matrix/MA9999.9/` | **404** / 23 B | 原体 `{"detail":"Not found."}`；用于核验「通用 404 不注册 not-found 哨兵」 | 无（verbatim） |
| `releases.json` | `…/releases/` | 200 / 1,735 B | 原体全文；release 11 / 2026 / release_date 2025-12-31 / PubMed 41325984 / doi 10.1093/nar/gkaf1209 | 无（verbatim） |

## 端点 → fixture 对照（AC-16）

| 端点 | fixture |
|---|---|
| `GET /api/v1/matrix/`（列表） | `matrix-list-plants-latest.json`、`matrix-list-mads.json`、`matrix-list-mads-full.json`、`matrix-list-wheat.json`、`matrix-list-empty.json` |
| `GET /api/v1/matrix/<matrix_id>/`（详情） | `matrix-detail-MA0570.3.json`、`matrix-detail-MA0005.1.json`；404 分支 `matrix-detail-notfound-404.json` |
| `GET /api/v1/releases/` | `releases.json` |

## 失败路径的 fixture 口径

- **502 / 429 / 200 空正文 / 200 HTML**：不能按需让上游返回这些状态，仓库里**不伪造“已采集”的 fixture**。
  这些状态在 `test/jaspar.test.ts` 里用 `createFetcher` + `Response` 桩构造（真实共享层分类），
  断言 `data_state` 与可读错误；证据是测试输出，不冒充上游采集件。
- **404 通用 not-found** 是能稳定复现的错误分支，已按原体采集（`matrix-detail-notfound-404.json`）；
  它**不**是「该 motif 不存在」的有文档哨兵，六态只能到 `AMBIGUOUS_NO_DATA`。

## 关键事实（写进 manifest.caveats）

1. **两种计数不能混用**：`tax_group=plants` 默认含每个 base_id 的历史版本（`count=1745`）；
   加 `version=latest` 后每个 base_id 只留最新版（`count=1100`）。1,745 不代表覆盖全部植物。
2. **植物覆盖按实测**：`/api/v1/species/` 返回 59 个物种但不带分类组（传 `tax_group` 被忽略）；
   本仓对 59 个物种逐个 `tax_group=plants&tax_id=…` 实测，26 个物种有矩阵，合计正好 1,745
   （明细见 `runs/jaspar/plant-species.tsv`）。
3. **矩阵 ID 有两种前缀**：`MA…`（CORE 等）与 `UN…`（UNVALIDATED，如 `UN1280.1`）；
   base ID（`MA0570`）详情端点返回该 base 的最新版本（实测返回 `MA0570.3`）。
4. **列表端点不含 class/family/species/长度**：只回 `matrix_id/name/collection/base_id/version`；
   这三类信息必须对单条取详情。
5. **不存在的编号是通用 404**：DRF 的 `{"detail":"Not found."}` 与路径写错同形，不能据此断言「不存在」。
6. **口径**：motif 是 TF 结合矩阵（PFM/PWM），不是「某 TF 调控某基因」的实测关系；矩阵按 TF 名组织、
   不带物种基因模型 ID（TraesCS…/Os…/AT…），本仓不做隐式映射。
7. **许可**：`https://jaspar.elixir.no/about/` 可见原文 “licensed under the Creative Commons Attribution 4.0 International License”（2026-11-23 200 / 41,313 B；JSON-LD 写 `"license": "CC BY 4.0"`）；
   再分发/商用需署名，数据集之外的条款未逐项核实、不推断。
