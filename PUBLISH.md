# 发布快照说明

本仓由**私有开发仓导出**，不是手工维护的第二份源码。每次发布是把本地白名单树整体写成一次快照提交，
因此历史是连续快进的一条线，不做逐提交移植。

| 项 | 值 |
|---|---|
| 对应本地提交 | `62c4fabfd9c3d101410b4115f52bdfaae4da38af` — fix(publish): 只导出发布必需文件，排除 docs/ 与 ops/（NPM031 / 0.3.1） |
| 导出时间 | 2026-12-08 15:34:24 UTC |
| 文件数 | 704 |
| 快照基线 | `0999aa846a5adc909e9db88750351c9cb85e3eaa`（首个快照之后的提交都在此之上快进） |

## 导出范围

- 包含：源码（`src/`）、测试（`test/`）、脚本（`scripts/`）、文档（`README.md`、`CHANGELOG.md`、`CITATION.cff`）、
  评测判分器与说明（`eval-public/`，只含判分逻辑与示例，不含题面与期望值）、
  两个出口配置、市场素材（`market/`）、站点与 Web 应用（`site/`、`web/`）。
- 不含：团队内部分工（`docs/协作分工.md`）、内部任务看板（`docs/任务看板.md`，含内部卡点与 Bot 分工）、
  过程记录（`记录/`）、论文与评测私有产物（`论文/`、`eval/` 的题面与期望值）、
  `.archify/`、内部规则文件与工作区总览、运维物料（`deploy/`：内网拓扑、主机地址与部署手册）。
- 2026-11-14 起另不含：未发表研究与论文物料（`analysis/`、`explore/`、`docs/paper/`、`docs/figures/`、
  `docs/competitive/`、`docs/architecture/`、`docs/capability/`、`docs/species/`）、内部截图（`web/screenshots/`、`site/screenshots/`）
  与过程规划文档；公开仓是插件分发，不是研究记录镜像。
- 2026-11-28 起另不含：内部 QA 与评测产物（`runs/`、`audit/`）、按日期沉淀的评测/探针/论文素材
  （`docs/retrieval-*`、`docs/results/`、`docs/baseline/`、`docs/steps/`、`docs/novel-family-*`、
  `docs/paper-*` 等）与内部规划文档；工程产物（源码、测试、构建/校验脚本、公开使用文档、
  市场素材、站点与前端演示）继续发布。
- 2026-12-08 起另不含：研究文档与内部流程物料（`docs/`、`ops/`）整类；按作者授权「只推需要推的部分」，
  本快照只保证 `npm install plantomics-hub` 可用，公仓文档完整性不在发布范围内。

导出时会把 `package.json` 的 `repository` / `homepage` / `bugs` 重写为公开仓并在最终树上读回断言：
npm provenance 会核对 `repository.url` 与构建来源仓库，沿用私有仓字段会被 422 拒绝。

## 本次相对基线移除 / 迁移的路径

这些路径在上一次快照里还有、这次快照里没有了（或换了位置）——**是有意为之，不是误删**。
找文件先看这张表：迁移过的在新路径，下线的已从公开树移除。

| 处理 | 原路径 | 现路径 |
|---|---|---|
| 下线 | `docs/catalog契约.md` | — |
| 下线 | `docs/安装验证.md` | — |
| 下线 | `docs/新增一个源.md` | — |
| 下线 | `docs/机制说明.md` | — |
| 下线 | `docs/架构-按需展开-2026-11-08.md` | — |
| 下线 | `docs/架构.md` | — |
| 下线 | `docs/架构解读.md` | — |
| 下线 | `docs/源登记表.md` | — |
| 下线 | `scripts/check-contracts.mjs` | — |
| 下线 | `scripts/check-on-demand.mjs` | — |
| 下线 | `scripts/e2e-dsh-on-demand.mjs` | — |
| 下线 | `scripts/measure-on-demand-payload.mjs` | — |
| 下线 | `scripts/retrieval-selftest.mjs` | — |
| 下线 | `scripts/serve.mjs` | — |
| 下线 | `scripts/start-service.ps1` | — |
| 下线 | `scripts/status-report.mjs` | — |
| 下线 | `site/README.md` | — |
| 下线 | `site/favicon.svg` | — |
| 迁移 | `src/service/version.ts` | `src/core/service-version.ts` |
| 迁移 | `src/service/species-names.ts` | `src/core/species-names.ts` |
| 下线 | `src/mcp/cli.ts` | — |
| 下线 | `src/mcp/server.ts` | — |
| 下线 | `src/on-demand/config.ts` | — |
| 下线 | `src/on-demand/session.ts` | — |
| 下线 | `src/service/budget.ts` | — |
| 下线 | `src/service/catalog.ts` | — |
| 下线 | `src/service/cli.ts` | — |
| 下线 | `src/service/config.ts` | — |
| 下线 | `src/service/evidence.ts` | — |
| 下线 | `src/service/http.ts` | — |
| 下线 | `src/service/sessions.ts` | — |
| 下线 | `src/service/subset.ts` | — |
| 下线 | `test/catalog-unit.test.ts` | — |
| 下线 | `test/catalog-v12.test.ts` | — |
| 下线 | `test/catalog.test.ts` | — |
| 下线 | `test/contract-default-set.test.ts` | — |
| 下线 | `test/http.test.ts` | — |
| 下线 | `test/mcp.test.ts` | — |
| 下线 | `test/on-demand-http.test.ts` | — |
| 下线 | `test/on-demand-session.test.ts` | — |
| 下线 | `test/service-sources.test.ts` | — |
| 下线 | `test/service-subset.test.ts` | — |
| 下线 | `test/service.test.ts` | — |
| 下线 | `test/session-store.test.ts` | — |
| 下线 | `test/status-report.test.ts` | — |
| 下线 | `test/subset-budget-symmetry.test.ts` | — |

## 本次导出对内部链接的降级

公开仓不含私有仓的 `记录/`。本次导出把 13 处指向它的相对链接降级为纯文本
「（私有仓记录，未公开）」，因此下列段落的措辞与私有仓不同（其余内容一致）：

| 文件 | 行 | 原链接 |
|---|---|---|
| `CHANGELOG.md` | 409 | `[`docs/architecture/按需展开-2026-11-13/`](docs/architecture/按需展开-2026-11-13/)` |
| `PUBLISH.md` | 29 | `[实测记录](../记录/20261030-调研-WheatOmics-VariantHub实测.md)` |
| `PUBLISH.md` | 30 | `[实测记录](../记录/20261030-调研-EnsemblPlants拟南芥实测.md)` |
| `PUBLISH.md` | 31 | `[str 自检记录](../记录/20261101-自检-STR-01三条契约阻塞.md)` |
| `PUBLISH.md` | 32 | `[实测记录](../记录/20261031-调研-EBIExpressionAtlas契约前置.md)` |
| `PUBLISH.md` | 33 | `[实测记录](../记录/20261030-调研-EnsemblPlants拟南芥实测.md)` |
| `PUBLISH.md` | 34 | `[实测记录](../记录/20261030-调研-WheatOmics-VariantHub实测.md)` |
| `PUBLISH.md` | 35 | `[VariantHub 两工具契约](../记录/20261030-契约-WheatOmics-VariantHub两工具.md)` |
| `PUBLISH.md` | 36 | `[更正记录](../../../../记录/20261030-更正-Ensembl序列两次抓取内容不一致.md)` |
| `PUBLISH.md` | 37 | `[T2定级](../../../../记录/20261029-调研-SCOD甘蔗源T2定级证据.md)` |
| `PUBLISH.md` | 38 | `[分页上限](../../../../记录/20261029-调研-SCOD区间上限与匹配规则实测.md)` |
| `PUBLISH.md` | 39 | `[区间语义终局](../../../../记录/20261029-调研-SCOD区间语义终局-完全包含.md)` |
| `PUBLISH.md` | 40 | `[原始响应交接](../../../../记录/20261029-调研-SCOD原始响应交接清单.md)` |

## 注意

- 本仓的提交历史与私有仓**没有共同祖先**；比对内容请以时间点对应的快照提交为准，不要指望 `git log` 互通。
- `market/index.json` 与 `site/`、`web/` 的发布数据按公仓基线保留：它们属于发版环节，本快照不更新。
- 发布前会跑敏感审查（私钥、token、个人路径、内部主机、失效内部链接）；命中即不导出。
