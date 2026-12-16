/**
 * 入口与工具数量预算（**AGENTS.md v2.3「源市场制」口径，2026-10-31**）。
 *
 * 口径变了，语义也跟着变——不是"把 40 改成 80"：
 *
 * - **全库不设上限**：源数、工具总数只统计、**不拦截**。库房可以一直加源。
 * - **唯一硬阈值是单次订阅集：≤ 80 工具**（约 2.2 万 token，128K 上下文的 17%）。
 *   它只对**指定了订阅集**（`PLANTOMICS_SOURCES`）的进程生效；默认集不触发硬上限。
 * - **默认推荐集 ≤ 40 是软建议**：超了**只警示、不拒绝**。
 * - 服务层下线后本文件只保留计数锚点与订阅集校验，不再承担启动门禁。
 *
 * 旧口径（源 ≤ 20、工具 ≤ 40、超了拒绝启动）已废止；规则、`stats` 与本文件三处必须同源。
 */

import type { ToolRegistry } from './registry.js';
import { PlantOmicsError } from './errors.js';

/** 单次订阅集的工具数硬上限（v2.3 唯一硬阈值）。 */
export const SUBSET_TOOLS_HARD_MAX = 80;
/** 默认推荐集的工具数软建议（超过只警示）。 */
export const DEFAULT_SET_TOOLS_SOFT_MAX = 40;

/**
 * **默认推荐集的源清单**（默认集口径的唯一来源）。
 *
 * 清单必须列出全部默认源——清单外的源会被 `defaultSetToolCount()` 排除，
 * 那样回退口径的默认集会与注册表再次分叉。0.3.1 的插件默认已改为 static3；
 * 本清单只用于 `--mode default` 回退与 `counts` / `stats` 的展示口径。
 */
export const DEFAULT_SET_SOURCES: readonly string[] = [
  'wheatomics', 'gramene', 'ensemblplants', 'ic4r', 'strawberry', 'gwh', 'icg', 'scod', 'string', 'uniprot', 'interpro',
  // 第 12 源：WheatPanRef（39 基因组 ID 同行映射 / 组装↔泛参考坐标 / 大文件下载）。
  'wheatpanref',
  // 第 13 源：Expression Atlas（GXA，实验检索 / 矩阵落盘 / assay 分组）。
  'gxa',
  // 第 14 源：Kew Tree of Life（PAFTOL，树目录 / 整树落盘 / release+许可注释 / 基因树-物种树 tip 对照）。
  'kewpaftol',
  // 第 15 源：Plant Reactome（物种目录 / 通路分层 / 单通路层级+参与者落盘 / 基因反查通路）。
  'plantreactome',
  // 第 16 源：JASPAR（植物组 motif 检索 / 单矩阵详情落盘 / TF 家族成员）。
  'jaspar',
  // 第 17 源：AlphaFold DB（预测结构元数据 / pLDDT 分段 / PDB-mmCIF 落盘）。
  'alphafold',
  // 第 18 源：QuickGO（跨物种 GO 注释 / GO term 本体 / term→基因产物）。
  'quickgo',
  // 第 19 源：BAR（Gaia 检索 / eFP 数据集目录 / 单数据集表达值 / rice 互作 / 拟南芥 SUBA 定位）。
  'bar',
  // 第 20 源：OrthoDB（跨物种直系同源组 OG；查询级检索 / 单 OG 成员与物种分布 / 物种目录与版本）。
  'orthodb',
  // 第 21 源：Planteome（PO/TO 本体术语检索 / 单术语层级与 xref / 基因-QTL 本体注释汇总）。
  'planteome',
  // 第 22 源：Europe PMC（题录/摘要检索 / 单条记录 / 引用与被引；B 档逐条许可，只回元数据）。
  'europepmc',
  // 第 23 源：Phytozome（JGI 植物基因组文件目录；目录检索 / genome 摘要 / 文件清单与下载路径）。
  'phytozome',
  // 第 24 源：PANTHER（基因→家族/亚家族 / 家族→成员 / 家族→GO；GO 走本地 PAINT 缓存）。
  'panther',
  // 第 25 源：PDBe（实验结构检索 / 单条目摘要+实验 / UniProt→实验结构映射）。
  'pdbe',
  // 第 26 源：g:Profiler（g:GOSt 富集 / g:Convert 基因 ID 转换 / g:Orth 同源映射）。
  'gprofiler',
  // 第 27 源：PlantCyc/PMN（database 目录 / 通路检索 / 单通路；只查询级，不碰注册整库包）。
  'plantcyc',
  // 第 28 源：AraGWAS（拟南芥 GWAS 搜索 / study 关联 / 基因区关联；只做查询级）。
  'aragwas',
  // 第 29 源：NCBI BLAST（提交比对 / RID 状态 / 结果；默认只搜植物，异步 + 严格限流）。
  'ncbiblast',
  // 第 30 源：ThaleMine（拟南芥 TAIR 注释 / 策展互作 / GeneRIF；无表达量）。
  'thalemine',
  // 第 31 源：MaizeGDB（B73 v5 基因结构/位置 / Walley 2016 表达 / locus 关联；官方批量文件 + 本地索引）。
  'maizegdb',
  // 第 32 源：1001 Genomes（拟南芥自然变异；本地 imputed SNP 矩阵 + accession 元数据）。
  'onekg',
  'plantomicsdb',
];

/**
 * 默认推荐集工具数的**唯一算法**：清单内各源的工具 + 元工具（元工具不属于任何源，随默认集一起下发）。
 *
 * 抽成纯函数是为了让 `hub_status` 用同一套算法（它手里只有快照，没有注册表实例），
 * 而不是各自再把「清单 ∩ 源 + 元工具」写一遍——两套算法必然漂。
 */
export function countDefaultSetTools(
  sources: readonly { readonly id: string; readonly toolCount: number }[],
  metaToolCount: number,
): number {
  const wanted = new Set(DEFAULT_SET_SOURCES);
  return sources
    .filter((source) => wanted.has(source.id))
    .reduce((sum, source) => sum + source.toolCount, 0) + metaToolCount;
}

/** 默认推荐集的工具数 = 清单内各源的工具 + 元工具。 */
export function defaultSetToolCount(registry: ToolRegistry): number {
  return countDefaultSetTools(
    registry.listSources().map((bundle) => ({ id: bundle.manifest.id, toolCount: bundle.tools.length })),
    registry.listMetaTools().length,
  );
}
/** 历史值：v2.3 起**不再作为拦截条件**，仅保留导出供统计/展示对照。 */
export const HISTORICAL_SOURCE_LIMIT = 20;
export const HISTORICAL_TOOL_LIMIT = 40;

/**
 * 兼容别名：**只供既有展示代码（如 `src/retrieval/status.ts`）与
 * `scripts/counts.mjs` 的三处常量一致性检查编译，不参与任何拦截**。
 *
 * v2.3 已废止"全库 20/40"这套阈值；这两个名字若被当成门禁用，就是规则回潮。
 * 真正的阈值只有两个，见上方 `SUBSET_TOOLS_HARD_MAX`（硬）与 `DEFAULT_SET_TOOLS_SOFT_MAX`（软）。
 */
export const MAX_SOURCES = 20;
export const MAX_TOOLS = 40;

/** 单次订阅集的**唯一硬阈值**校验：> 80 拒绝。 */
export function assertSubsetBudget(toolCount: number): void {
  if (toolCount > SUBSET_TOOLS_HARD_MAX) {
    throw new PlantOmicsError(
      `订阅集 ${toolCount} 个工具，超过硬上限 ${SUBSET_TOOLS_HARD_MAX}。`
      + `按实测折算约 ${Math.round((toolCount * 10_274) / 37 / 100) * 100} token，`
      + '会把 32K 级上下文挤爆；请减少订阅的源，或改用默认集只取常用的几个',
    );
  }
}
