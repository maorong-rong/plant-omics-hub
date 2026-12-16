import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * fixture 证据层级闸门（2026-11-01，负责人裁定）。
 *
 * 背景：93 份 fixture 里只有 STRING 的 17 份存了**原体**（`rawBody`）。其余 76 份存的是
 * 重排版 `payload`——`sourceSha256` 记的是上游原体字节，所以任何人拿库里内容复算都对不上。
 * 那 76 份**不假装可核**：在这里显式登记（`UNPROVEN`），并因此**不计入「已实测覆盖」**。
 *
 * 三条闸门：
 *   ① 有 `rawBody`：`sha256(rawBody) === sourceSha256` **且** 派生数据与原件一致——
 *      非裁剪件要求 `JSON.parse(rawBody)` 与 `payload` 深度相等；裁剪件（`capture.cropping` 声明了字段白名单）
 *      要求 payload 是原件的**投影**（键都存在、值逐层相等）。这条防「原体正确、回放数据却被改写」——审查 2026-11-01 补的要求；
 *   ② 无 `rawBody`：必须在 `UNPROVEN` 里显式声明；新出现的未声明的件直接红；
 *   ③ `simulated: true`：必须在 `SIMULATED` 里显式登记，且**不参与**实测覆盖计数。
 *
 * 为什么用「显式清单」而不是「自动跳过」：清单可被审阅、可被 diff，**新增缺口必须有人写一行**；
 * 自动跳过则任何新件都会悄悄溜进「已实测」。清单同时断言「没有过期条目」，防止修好后忘了删。
 */

// `FIXTURES_ROOT` 仅用于**隔离副本的变异验证**（把 fixtures 拷到 %TEMP% 改坏再跑），正常跑用仓库路径。
const FIXTURES = process.env.FIXTURES_ROOT ?? join(process.cwd(), 'src', 'sources');

/**
 * 未留存原体的 fixture。按后端负责人 2026-11-01 定的三态写法，这一档的准确含义是
 * **「来源未核实，仅供解析回归」**——既不能声称为已实测，也不能断言是假。
 * 清空一项 = 该件已补 `rawBody`（补完它会落进 SELF_CONSISTENT_COUNT）。
 *
 * 三态对照（全仓 93 份当前分布）：
 *   有 rawBody + 哈希自洽   → 内部自洽（21 份：文件没被改过；不等于「采集可证」）
 *   无 rawBody / 无哈希     → 来源未核实，仅供解析回归（67 份）
 *   有 sourceSha256 无原体  → 声明而非证据，必须补（7 份，见第四条断言）
 *   simulated: true         → 合成件，仅回放（5 份）
 */
const UNPROVEN: readonly string[] = [
  // plantomicsdb 的原始信封含内部绝对路径，仅留脱敏投影，不声明原体哈希。
  'plantomicsdb/annotations.json',
  'plantomicsdb/assets.json',
  'plantomicsdb/atlas.json',
  'plantomicsdb/atlas-expression.json',
  'plantomicsdb/atlas-genes.json',
  'plantomicsdb/atlas-unannotated.json',
  'plantomicsdb/atlases.json',
  'plantomicsdb/celltypes.json',
  'plantomicsdb/composition.json',
  'plantomicsdb/dataset.json',
  'plantomicsdb/dataset-samples.json',
  'plantomicsdb/datasets.json',
  'plantomicsdb/datasets-empty.json',
  'plantomicsdb/expression.json',
  'plantomicsdb/expression-page.json',
  'plantomicsdb/gene.json',
  'plantomicsdb/genes.json',
  'plantomicsdb/genome.json',
  'plantomicsdb/genomes.json',
  'plantomicsdb/health.json',
  'plantomicsdb/invalid-query.json',
  'plantomicsdb/latest.json',
  'plantomicsdb/meta.json',
  'plantomicsdb/not-found.json',
  'plantomicsdb/sample.json',
  'plantomicsdb/samples.json',
  'plantomicsdb/umap-error.json',
  'plantomicsdb/variants.json',
  'plantomicsdb/variants-gene.json',
  'gramene/expression-empty.json',
  'gramene/expression.json',
  'gramene/genes-empty.json',
  'gramene/genes-msu-zero.json',
  'gramene/genes-rapdb-osmads1.json',
  'gramene/genes-structure-wheat.json',
  'gramene/genes-structure.json',
  'gramene/genes.json',
  'gramene/search-empty.json',
  'gramene/search.json',
  'gramene/taxonomy-dup-single.json',
  'gramene/taxonomy-single-numeric-error.json',
  'gramene/taxonomy.json',
  'gwh/assembly-missing.json',
  'gwh/assembly-not-an-accession.json',
  'gwh/assembly-with-contact.json',
  'gwh/assembly.json',
  'gwh/bioproject-missing.json',
  'gwh/bioproject.json',
  'gwh/biosample-missing.json',
  'gwh/biosample.json',
  'gwh/genome-missing.json',
  'gwh/genome.json',
  'ic4r/annotation-empty.json',
  'ic4r/annotation-object.json',
  'ic4r/annotation.json',
  'ic4r/circrna.json',
  'ic4r/gene-empty-object.json',
  'ic4r/gene-empty.json',
  'ic4r/gene-list-array-wrap.json',
  'ic4r/gene-list-empty.json',
  'ic4r/gene-list-sy.json',
  'ic4r/gene-list.json',
  'ic4r/gene.json',
  'ic4r/id-conversion.json',
  'ic4r/lncrna.json',
  'icg/gene.json',
  'icg/not-found.json',
  'icg/project-with-contact.json',
  'icg/project.json',
  'icg/publication.json',
  'icg/species-list.json',
  'icg/species.json',
  'kewpaftol/gene-tree-4471-head.json',
  'plantreactome/hierarchy-rice-circadian.json',
  'kewpaftol/species-tree-head.json',
  'strawberry/catalog.json',
  'strawberry/expression-ananassa.json',
  'strawberry/expression-empty.json',
  'strawberry/expression.json',
  'strawberry/gene-lookup-404.json',
  'strawberry/gene-lookup.json',
  'strawberry/genes-status.json',
  'strawberry/synteny-empty.json',
  'strawberry/synteny.json',
  'strawberry/tf-empty.json',
  'strawberry/tf-matches.json',
  'strawberry/tf-status.json',
  'strawberry/tf-summary.json',
  'wheatomics/expression-projects.json',
  'wheatomics/expression-query.json',
  'wheatomics/gene-detail.json',
  'wheatomics/homologs-empty.json',
  'wheatomics/homologs.json',
  'wheatomics/id-conversion.json',
  'wheatomics/known-search.json',
  'wheatomics/papers.json',
  'wheatomics/pfam-neg.json',
  'wheatomics/pfam-pos.json',
  'wheatomics/sequence-neg.json',
  'wheatomics/sequence-pos.json',
  'wheatomics/variant-datasets.json',
  'wheatomics/variant-query-empty.json',
  'wheatomics/variant-query.json',
  'wheatomics/synteny-interval.json',
  'wheatomics/synteny-gene-empty.json',
  'wheatomics/synteny-gene-01g.json',
  'wheatomics/ppi-poppin.json',
  'wheatomics/ppi-empty.json',
  'wheatomics/regulatory-gene.json',
  'wheatomics/go-enrichment.json',
  'wheatomics/kegg-enrichment.json',
  'ensemblplants/homology-oryza-os01.json',
  'ensemblplants/homology-oryza-zea-ta.json',
  'ensemblplants/homology-wheat-homoeolog.json',
  'ensemblplants/lookup-traescs1a02g0000300.json',
  'ensemblplants/lookup-traescs5a02g391700.json',
  'ensemblplants/sequence-genomic-expand-neg.json',
  'ensemblplants/sequence-genomic-expand-pos.json',
  'gxa/experiments-wheat.json',
];

/** `simulated: true` 的合成件：不参与任何「已实测覆盖」统计。 */
const SIMULATED: readonly string[] = [
  'gwh/assembly-with-contact.json',
  'ic4r/annotation-object.json',
  'ic4r/gene-empty-object.json',
  'ic4r/gene-list-array-wrap.json',
  'icg/project-with-contact.json',
];

/**
 * **按"原体怎么来的"分类计数**——两类不是同一个证据等级，**不得相加成"有原体的件数"**
 * （后端负责人 2026-11-01：把"能自圆其说"记成"采集过"，是这类闸门最容易犯的错）。
 *
 *   CAPTURED_COUNT        真采集：rawBody 来自对上游的一次实际请求（rawBodySource: re-collected）
 *   RECONSTRUCTED_COUNT   重建：rawBody 由 payload 反向序列化得到（rawBodySource: reconstructed-from-payload）
 *                         ——它只证明"payload 能还原成那个字节串"，**不证明上游当初返回过它**，
 *                         因为还原用的就是它自己算出来的哈希。
 *   UNDECLARED            有 rawBody 但没声明来源：既不能算采集，也不能算重建，**必须显式列出**，
 *                         新增一件就红（这就是"分类不全"的闸门，不是"可以跳过"的出口）。
 *
 * 闸门仍然要求：每一份有 rawBody 的件都落进上述三类之一（分别是"有 rawBody 的件"那条断言的完备性）。
 * 统计口径上，**实测覆盖只取 CAPTURED**；重建件只到"内部自洽"。
 */
const CAPTURED_COUNT = 221;

const RECONSTRUCTED_COUNT = 5;

/** 有 rawBody 但没声明 rawBodySource 的件（当前只有未接线的 UniProt）。补声明后从这里删掉。 */
const UNDECLARED_SOURCE: readonly string[] = [
  // 2026-11-01：UniProt 的 5 份已补 rawBodySource（re-collected），这里清空。
  // 以后再有"有 rawBody 没声明来源"的件，加进来并写清为什么；不许为了变绿直接放宽成"允许未声明"。
];

interface Entry { rel: string; simulated: boolean; cropped: boolean; payloadRelation?: string; rawBody?: string; rawBodySource?: string; capturedAt?: unknown; rawBodyCollectedAt?: unknown; sha?: string; contentType?: string; payload: unknown }

/**
 * 全仓 fixture 份数（按**已接线源**统计，见下方 REGISTERED_SOURCES）。增减要在这里写明理由。
 *
 * 2026-11-02 曾由 101 回退到 93：当时 UniProt 属 R11 未过审、未提交的源，干净检出只有 93 份。
 * 2026-11-03 R11 通过、uniprot 接线，恢复 101（+8 份 fixture）；同一批 CAPTURED_COUNT 23 → 31。
 * 2026-11-10 gramene_gene 透传基因结构，补采水稻/小麦 2 份未裁剪原体的结构快照：101 → 103（均无 rawBody，见 UNPROVEN）。
 * 2026-11-10 G4–G7 四出口补采 9 份 fixture（小麦共线 3 / PPI 2 / regulatory 1 / GO 1 / KEGG 1 / 水稻同源 1）：103 → 112；
 * 均无 rawBody（同源件为裁剪件），见 UNPROVEN。
 * 2026-11-10 第 11 源 InterPro 接线，补 1 份 PF00319 HMM 真采集件（rawBody 为解压后正文）：112 → 113；CAPTURED_COUNT 31 → 32。
 * 2026-11-10 此前的变更封装层补齐，补采 5 份真采集件（regulatory hits / go genes / kegg genes / genes resolve 03G / resolve 01G 空），
 * 都存了 rawBody + sourceSha256：113 → 118；CAPTURED_COUNT 32 → 37。
 * 2026-11-11 此前的变更零值诊断，补采 3 份真采集件（01G 同源空 / 03G regulatory 404 / 03G GO 空）：
 * 118 → 121；CAPTURED_COUNT 37 → 40。
 * 2026-11-11 此前的变更草莓空共线块与混合 geneOntology，补采 3 份真采集件（2x/8x 空块 / 2x 混合注释）：
 * 121 → 124；CAPTURED_COUNT 40 → 43。
 * 2026-11-11 RC-04 gramene ID 空间零值诊断，补采 2 份真采集件
 * （3 个 MSU LOC_Os… 空数组原样 / 同一基因的 RAP-DB Os… 阳性对照裁剪 xrefs）：124 → 126；均无 rawBody，见 UNPROVEN。
 * 2026-11-11 此前的变更（SB-10）STRING 输出上限可对账，补采 3 份真采集件
 * （草莓 2x / 8x 真跑同参数 limit=50 各一份 + 同一基因取全对照一份；带 rawBody + sourceSha256，计入 CAPTURED）：
 * 基线 126（含此前的已合入件）→ 129；CAPTURED_COUNT 43 → 46。
 * 2026-11-16 此前的变更 OrthoFinder 接线，补采 10 份真采集件（目录 / 按基因 search / 4 个亚基因组 members /
 * tree / alignment / 2 个 200-error 反例），全部带 rawBody + sourceSha256：129 → 139；CAPTURED_COUNT 46 → 56。
 * 2026-11-18 此前的变更 WheatPanRef 接线（第 12 源），补采 11 份真采集件（gene-id meta/mapped/三态混合/422 +
 * liftover meta/mapped/reverse/crossmap/1Mb/2 个 422），全部带 rawBody + sourceSha256：139 → 150；CAPTURED_COUNT 56 → 67。
 * 2026-11-22 此前的变更 Expression Atlas 接线（第 13 源），补 4 份 fixture：E-MTAB-2137 实验详情 / configuration.xml /
 * not-found 400 三份带 rawBody（captured），实验目录小麦投影一份仅 payload（见 UNPROVEN）：150 → 154；CAPTURED_COUNT 67 → 70。
 * 2026-11-22 此前的变更 Kew Tree of Life 接线（第 14 源），补 8 份 fixture：species 目录 / gene 目录 / release notes /
 * family 树 / order 树 / gene_manifest 六份带 rawBody（captured）；1.2 MB 物种树与 1.28 MB 基因树各存 8,192 B
 * 真实前缀切片、无全文原体（见 UNPROVEN）：154 → 162；CAPTURED_COUNT 70 → 76。
 * 2026-11-23 此前的变更 Plant Reactome 接线（第 15 源），补 15 份 fixture：物种目录 / top-level / 通路计数 /
 * 水稻与小麦通路详情 / 反应参与者 / 实体 referenceEntities（含一份 ID 对不上的反例）/ 基因检索 / 通路检索 / 实体反查 / 三种 404 共 14 份
 * 带 rawBody（captured）；349,766 B 整物种 hierarchy 只保留 R-OSA-8933811 子树（见 UNPROVEN）：
 * 162 → 177；CAPTURED_COUNT 76 → 90。
 * 2026-11-23 此前的变更 JASPAR 接线（第 16 源），补 9 份真采集件（植物组 latest / MADS×2 / 小麦 / 空分页 /
 * MA0570.3 / MA0005.1 / 通用 404 / releases），全部带 rawBody + sourceSha256：177 → 186；CAPTURED_COUNT 90 → 99。
 * 2026-11-23 此前的变更 AlphaFold DB 接线（第 17 源），补 6 份 fixture：模型元数据 P17839/P46290、
 * 404 + {}、400 非法格式、逐残基 pLDDT P17839/P46290，全部带 rawBody + sourceSha256：
 * 186 → 192；CAPTURED_COUNT 99 → 105。PDB/mmCIF 的裁剪前缀件是 .txt，不参与 JSON fixture 计数。
 * 2026-11-23 此前的变更 QuickGO 接线（第 18 源），补 19 份 fixture（注释 / term / graph / obsolete / 400 / 200 空 / 200 HTML / 404 HTML / OpenAPI 名称补取），
 * 全部带 rawBody + sourceSha256（captured）：192 → 211；CAPTURED_COUNT 105 → 124。
 * 2026-11-23 此前的变更 PANTHER 接线（第 24 源），补 5 份真采集件（supportedgenomes / geneinfo 正例+未映射 /
 * treeinfo taxonFltr=3702 + 无效 family），全部带 rawBody + sourceSha256：260 → 265；CAPTURED_COUNT 173 → 178。
 * 2026-11-23 此前的变更 BAR 接线（第 19 源），补 22 份真采集件（eFP 物种 / 数据集目录 / 表达值 /
 * Gaia / rice 互作与定位 / SUBA4 / AIV 互作 / 404 HTML 等），全部带 rawBody + sourceSha256：
 * 211 → 233；CAPTURED_COUNT 124 → 146。
 * 2026-11-23 此前的变更 Planteome 接线（第 21 源），补 8 份真采集件：TO leaf 检索 / PO:0009012 术语 /
 * GO:0002740 obsolete / PO:9999999 业务失败 / TO:0000396 注释 / AT4G32150 注释 / 两个空结果；
 * 全部带 rawBody + sourceSha256：239 → 247；CAPTURED_COUNT 152 → 160。
 * 2026-11-23 此前的变更 Europe PMC 接线（第 22 源），补 10 份真采集件（core 检索 / 空检索 / PMID / DOI / PMCID / 零被引 PMID 记录 /
 * 未知 ID / 被引 / 参考文献 / 空被引），全部带 rawBody + sourceSha256（captured）：247 → 257；CAPTURED_COUNT 160 → 170。
 * 2026-11-23 此前的变更 Phytozome 接线（第 23 源），补 3 份真采集件（Triticum 目录检索 / 水稻 323 genome+文件清单 /
 * total=0 空信封），全部带 rawBody + sourceSha256：257 → 260；CAPTURED_COUNT 170 → 173。
 * 2026-11-24 此前的变更 ThaleMine 接线（第 25 源），补 9 份真采集件（version / AGI 基因 / symbol 基因 /
 * 符号解析正例与空 / 双向互作与空 / GeneRIF 与空），全部带 rawBody + sourceSha256（captured）：
 * 265 → 274；CAPTURED_COUNT 178 → 187。
 * 2026-11-23 此前的变更 OrthoDB 接线（第 20 源），补 6 份 JSON fixture（search 正例/空、group 正例/null、og 404、
 * species 目录），均带 rawBody + sourceSha256（captured）；成员表 tab 是 .tsv 原文，不参与 JSON 计数：233 → 239；CAPTURED_COUNT 146 → 152。
 * 2026-11-23 此前的变更 PDBe 接线（第 25 源），补 8 份真采集件：拟南芥检索（分组）/ P17839 检索 / 0 命中检索 /
 * 1rwt 摘要与实验 / 0abc 无数据 404 / P78348 与 P43247 的 best_structures 映射，
 * 全部带 rawBody + sourceSha256：265 → 273；CAPTURED_COUNT 178 → 186。
 *
 * 2026-11-24 此前的变更七源合一（集成分支）追加 35 份 fixture，计数一次对齐：
 *   g:Profiler 6 份（富集正例/空、convert 正例/None、orth 正例、organisms_list）：273 → 279；CAPTURED 186 → 192。
 *   PlantCyc/PMN 1 份 JSON（Data Downloads 页面 WP REST 原体）：279 → 280；CAPTURED 192 → 193。
 *   AraGWAS 10 份（version / study / 关联信封 / AGI / 基因区 / search / 404 等）：280 → 291；CAPTURED 193 → 204。
 *   NCBI BLAST 6 份（提交回执 / RID 状态 / Text 与 HTML 结果页；原体非 JSON）：291 → 297；CAPTURED 204 → 210。
 *   ThaleMine 9 份（version / 基因 / 符号解析 / 互作 / GeneRIF 及空信封）：297 → 306；CAPTURED 210 → 219。
 *   MaizeGDB 0 份 JSON（只补官方批量文件的裁剪文本，见 NON_JSON_FIXTURE_SOURCES）：306 → 306。
 *   1001 Genomes 1 份（v3.1 release README 原文 569 B）：306 → 307；CAPTURED 219 → 220。
 * 2026-11-25 此前的变更工具层契约单：草莓 `/synteny/status` 真采集 1 份（24 个装配；rawBody + sourceSha256），
 *   用于 strawberry_synteny 的装配 ID 校验：307 → 308；CAPTURED 220 → 221。
 * 合计：JSON fixture 273 → 308，真采集 186 → 221；PDB/mmCIF/tree/FASTA 等非 JSON 前缀件仍不计入。
 * 2026-11-30 v0.3.1 spike 补 6 份无 rawBody 的回放件（homology 跨物种/同种 2 份 + sequence expand 正负链 2 份 +
 *   两个真实 lookup 2 份）：308 → 314；CAPTURED_COUNT 不变（均无原体，见 UNPROVEN）。
 * 2026-12-08 SDH 新契约止血：补 2 份回放件（`tf/status` 动态 family 枚举、八倍体表达响应）：314 → 316；
 *   CAPTURED_COUNT 不变（均无 rawBody，见 UNPROVEN）。
 */
// 2026-12-14 plantomicsdb 新增 29 份脱敏投影。
const FIXTURE_TOTAL = 345;

/**
 * 扫描集合**按接线派生**：源 id 来自 `src/sources/index.ts` 的注册表，而不是"src/sources 下有哪些目录"。
 *
 * 为什么（后端负责人 2026-11-03 裁定）：未接线的源目录（如 R11 未过审的 uniprot）不是产品的一部分，
 * 不构成任何工具，把它们算进"实测覆盖"只会让工作区天天红、让公开树必红。反过来，
 * 用手写白名单排除它们（PENDING_READERS 那种）又是个会过期的人工同步点——所以改成从接线派生。
 *
 * 这不是"自动跳过"：FIXTURE_TOTAL / CAPTURED_COUNT 仍然钉死。把某个已接线的源从注册表摘掉，
 * 它的 fixture 立刻从计数里消失 → 总份数与钉死值不符 → 测试红（2026-11-03 已用摘 string 复现）。
 */
const { registry } = await import('../src/sources/index.js');
const REGISTERED_SOURCES: string[] = registry
  .listSources()
  .map((bundle) => bundle.manifest.id as string)
  .sort();

/**
 * 枚举**已接线源**的全部 fixture。
 *
 * **不做静默跳过**（后端负责人 2026-11-01 的规矩：校验函数里不许条件跳过）。
 * 某个已接线的源目录里 fixtures/ 消失或被改名，会被收进 SOURCES_WITHOUT_FIXTURES 并由断言要求为空；
 * 总份数另有 FIXTURE_TOTAL 钉着：少一份就红。
 */
const SOURCES_WITHOUT_FIXTURES: string[] = [];

/**
 * 本地索引型源的 fixture 是真实官方批量文件的裁剪文本（GFF3/TSV/CSV），不是 JSON 回放件。
 * 它们没有 `rawBody`/`payload` 可做哈希比对，不能塞进下面的 JSON 证据分级；单独登记，
 * 但目录必须存在且至少有一份 fixture（防“静默少扫”）。
 */
const NON_JSON_FIXTURE_SOURCES = new Set(['maizegdb']);
const NON_JSON_FIXTURE_DIRS: string[] = [];

function allFixtures(): Entry[] {
  const out: Entry[] = [];
  for (const src of REGISTERED_SOURCES) {
    const dir = join(FIXTURES, src, 'fixtures');
    if (!existsSync(dir)) { SOURCES_WITHOUT_FIXTURES.push(src); continue; }
    const files = readdirSync(dir);
    const jsonFiles = files.filter((n) => n.endsWith('.json')).sort();
    if (jsonFiles.length === 0 && NON_JSON_FIXTURE_SOURCES.has(src)) {
      if (files.length === 0) throw new Error(`${src}/fixtures 是空的；本地索引型源也要留裁剪 fixture`);
      NON_JSON_FIXTURE_DIRS.push(src);
      continue;
    }
    for (const f of jsonFiles) {
      const j = JSON.parse(readFileSync(join(dir, f), 'utf8')) as {
        capture?: {
          sourceSha256?: string; simulated?: boolean; cropping?: unknown;
          rawBodySource?: string; capturedAt?: unknown; rawBodyCollectedAt?: unknown; payloadRelation?: string;
        };
        payload?: unknown; rawBody?: string;
      };
      out.push({
        rel: `${src}/${f}`,
        simulated: j.capture?.simulated === true,
        // 不能拿 `capture.cropping` 有没有值来判：ensembl 那 7 份写的是
        // "verbatim; no fields removed"，是**没有裁剪**的声明。裁剪与否由显式字段决定。
        cropped: j.capture?.payloadRelation === 'projection',
        rawBody: typeof j.rawBody === 'string' ? j.rawBody : undefined,
        rawBodySource: j.capture?.rawBodySource,
        payloadRelation: j.capture?.payloadRelation,
        capturedAt: j.capture?.capturedAt,
        rawBodyCollectedAt: j.capture?.rawBodyCollectedAt,
        sha: j.capture?.sourceSha256,
        contentType: (j.capture as { contentType?: string } | undefined)?.contentType,
        payload: j.payload,
      });
    }
  }
  return out;
}

const entries = allFixtures();

/**
 * payload 是否为 original 的**投影**：对象只要求键存在且值投影一致（允许少键），
 * 数组要求等长、逐元素投影，叶子要求完全相等。
 * 裁剪件用这条代替深度相等——它同样能发现"回放数据被改过"。
 */
function expectProjection(payload: unknown, original: unknown, where: string): void {
  if (Array.isArray(payload)) {
    expect(Array.isArray(original), `${where}：原体对应位置不是数组`).toBe(true);
    expect((original as unknown[]).length, `${where}：数组长度与原体不一致`).toBe(payload.length);
    payload.forEach((item, i) => expectProjection(item, (original as unknown[])[i], `${where}[${i}]`));
    return;
  }
  if (payload && typeof payload === 'object') {
    const from = (original ?? {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      expect(Object.prototype.hasOwnProperty.call(from, key), `${where}.${key}：原体里没有这个键`).toBe(true);
      expectProjection(value, from[key], `${where}.${key}`);
    }
    return;
  }
  expect(payload, `${where}：值与原体不同`).toEqual(original);
}

describe('fixture 证据层级（原体 / 派生 / 合成）', () => {
  it('有 rawBody 的件：哈希等于 sourceSha256，且派生数据与原件一致（非裁剪件深度相等、裁剪件投影相等）', () => {
    const proven = entries.filter((e) => e.rawBody !== undefined);
    // 完备性：每一份有原体的件都必须落进三类之一（这个"和"是分类覆盖，不是证据等级）
    expect(proven.length).toBe(CAPTURED_COUNT + RECONSTRUCTED_COUNT + UNDECLARED_SOURCE.length);
    const captured = proven.filter((e) => e.rawBodySource === 're-collected');
    const reconstructed = proven.filter((e) => e.rawBodySource === 'reconstructed-from-payload');
    const undeclared = proven.filter((e) => e.rawBodySource === undefined);
    expect(captured.length, '真采集件数').toBe(CAPTURED_COUNT);
    expect(reconstructed.length, '重建件数（不得计入采集）').toBe(RECONSTRUCTED_COUNT);
    expect(undeclared.map((e) => e.rel).sort(), '未声明来源的件必须显式登记，新增即红').toEqual([...UNDECLARED_SOURCE].sort());
    for (const e of proven) {
      expect(e.sha, `${e.rel} 缺 sourceSha256`).toBeTruthy();
      const actual = createHash('sha256').update(Buffer.from(e.rawBody as string, 'utf8')).digest('hex').toUpperCase();
      expect(actual, `${e.rel} 原体哈希与 sourceSha256 不符`).toBe(String(e.sha).toUpperCase());
      // 防「原体正确、回放 payload 被改写」：**能解析成 JSON 的原体**，派生结构必须与解析结果一致。
      // 原体允许不是 JSON（实测有 109 B 的 HTML 转发桩）：这时不比对派生结构，但必须不是 JSON 类型。
      let parsed: unknown;
      let parsedOk = true;
      try {
        parsed = JSON.parse(e.rawBody as string);
      } catch {
        parsedOk = false;
      }
      if (parsedOk) {
        if (e.cropped) {
          // 裁剪件：payload 是按 capture.cropping 声明的字段白名单**投影**出的子集，不是重排版。
          // 不能要求深度相等，但必须逐层投影一致——照样能抓住"原体没动、回放数据被改写"。
          expectProjection(e.payload, parsed, `${e.rel} 的 payload（裁剪件）`);
        } else {
          expect(parsed, `${e.rel} 的 payload 与原件不一致`).toEqual(e.payload);
        }
      } else {
        // 非 JSON 原体（实测有 109 B 的 HTML 转发桩）：只核 content-type 不够——
        // 那只说明"允许它不是 JSON"，不能说明派生的 payload 没被改过。
        // 这一档的 payload 就是原体原文，必须逐字相等（对抗审查者 2026-11-01 补）。
        expect(String(e.contentType ?? '').toLowerCase(), `${e.rel} 原体不是 JSON，但 content-type 声称是 JSON`)
          .not.toContain('json');
        expect(e.payload, `${e.rel} 非 JSON 原体：payload 必须与原体原文逐字相等`).toEqual(e.rawBody);
      }
    }
  });

  it('扫描不留暗格：没有 fixtures 目录的源必须为空，总份数等于 FIXTURE_TOTAL', () => {
    expect(SOURCES_WITHOUT_FIXTURES, '这些源目录下没有 fixtures/，扫描会静默少算；补目录或把它登记进清单').toEqual([]);
    expect(entries.length, `fixture 总份数与 FIXTURE_TOTAL(${FIXTURE_TOTAL}) 不符——少算就是漏扫`).toBe(FIXTURE_TOTAL);
  });

  /**
   * 「按接线派生」不是「自动跳过」的证明。
   *
   * 扫描集合必须**恰好等于**注册表：未接线的目录（如 R11 未过审的 uniprot）不计数，
   * 而已接线源一份 fixture 都不能少。后者由 FIXTURE_TOTAL/CAPTURED_COUNT 钉着——
   * 把一个已接线的源从 `src/sources/index.ts` 摘掉，它的 fixture 立刻从计数里消失，
   * 总份数对不上 → 这条和上一条都会红（2026-11-03 用摘 string 实测复现）。
   */
  it('扫描集合恰好等于注册表：未接线目录不计数，已接线源一份都不能少', () => {
    const scanned = [...new Set([...entries.map((e) => e.rel.split('/')[0]), ...NON_JSON_FIXTURE_DIRS])].sort();
    expect(scanned, '扫到的源必须与 src/sources/index.ts 的注册表逐项相等').toEqual(REGISTERED_SOURCES);
    expect(NON_JSON_FIXTURE_DIRS.sort(), '非 JSON fixture 源也必须在册').toEqual([...NON_JSON_FIXTURE_SOURCES].sort());
    expect(REGISTERED_SOURCES.length, '注册表为空：先看 src/sources/index.ts').toBeGreaterThan(0);
  });

  it('注册表里的源不得还有未声明来源的件（这条才真正卡住「先声明再接线」）', async () => {
    // 2026-11-01 对抗审查者指出：本文件遍历的是**源目录**，不查注册表——
    // 所以"某源已接进 index.ts、但 fixture 还没声明来源"这件事，光靠 UNDECLARED 清单自洽拦不住。
    // 这条把注册表接进来：已注册的源，其 fixture 一律不许留在未声明清单里。
    const { registry } = await import('../src/sources/index.js');
    const registered = new Set(registry.listSources().map((bundle) => bundle.manifest.id));
    const offenders = UNDECLARED_SOURCE.filter((rel) => registered.has(rel.split('/')[0]));
    expect(offenders, '这些源已经进注册表，但仍有未声明来源的 fixture：先补 rawBodySource，再接线').toEqual([]);
    // 反向：清单里如果出现一个**根本不存在**的源目录，说明清单过期了
    const stale = UNDECLARED_SOURCE.filter((rel) => !entries.some((e) => e.rel === rel));
    expect(stale, '清单里有不存在的 fixture（过期条目）').toEqual([]);
  });

  it('无 rawBody 的件必须在 UNPROVEN 里显式声明（新增未声明即红、过期条目也红）', () => {
    const unproven = entries.filter((e) => e.rawBody === undefined).map((e) => e.rel).sort();
    expect(unproven, '有未声明的无原体件；补 rawBody 或加入 UNPROVEN 并写理由').toEqual([...UNPROVEN].sort());
  });

  it('声明了 sourceSha256 的件必须同时存 rawBody 且哈希相等（没有原体的哈希不算证据）', () => {
    // 2026-11-01 后端负责人推广的全仓规则：`sourceSha256` 是对 `rawBody` 原始字节算的，
    // 不是对序列化后的 payload 算的。只记哈希不存原体 = 任何人都无法离线复算，
    // 等于「声明」而不是「证据」——这种件必须补 rawBody，或者删掉哈希降为「来源未核实」。
    const offenders = entries.filter((e) => e.sha && e.rawBody === undefined).map((e) => e.rel).sort();
    expect(offenders, '以下 fixture 声称有原体哈希却没有 rawBody：补原体，或删掉 sourceSha256').toEqual([]);
  });

  it('rawBody 是重建件的，必须标 reconstructed-from-payload，且不得带任何采集时刻字段', () => {
    // 重建（JSON.stringify(payload)）能让哈希自洽，但**重建不等于采集**。
    // 这条防的是：把重建件悄悄写成"重抓件"，用重建出来的字节冒充"当时抓过"。
    const rebuilt = entries.filter((e) => e.rawBodySource === 'reconstructed-from-payload');
    expect(rebuilt.length, '重建件应显式登记（当前 ensemblplants 5 份）').toBeGreaterThan(0);
    for (const e of rebuilt) {
      expect(e.capturedAt, `${e.rel} 是重建件，不得写 capturedAt`).toBeUndefined();
      expect(e.rawBodyCollectedAt, `${e.rel} 是重建件，不得写 rawBodyCollectedAt（那是重抓件的字段）`).toBeUndefined();
      expect(e.payloadRelation, `${e.rel} 是重建件，payload 应为 verbatim（重建能逐字节还原说明没裁剪）`).toBe('verbatim');
    }
  });

  it('simulated 件必须在 SIMULATED 里显式登记，且不参与实测覆盖计数', () => {
    const simulated = entries.filter((e) => e.simulated).map((e) => e.rel).sort();
    expect(simulated).toEqual([...SIMULATED].sort());
    // 实测覆盖 = 有原体 且 非合成；合成件即使伪造了 rawBody 也要被排除
    // 实测覆盖只取**真采集**：重建件不进这个数（后端负责人 2026-11-01 裁定）
    const measured = entries.filter((e) => e.rawBodySource === 're-collected' && !e.simulated);
    expect(measured.length).toBe(CAPTURED_COUNT);
    for (const rel of SIMULATED) expect(measured.map((e) => e.rel)).not.toContain(rel);
  });
});
