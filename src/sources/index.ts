/**
 * 默认注册表 —— 新源在这里登记一行。
 *
 * 保持「一个文件说清现在有哪些源」，是刻意的：源清单必须能一眼看完，
 * 散在各处的 import 会让「到底支持了什么」变成考古。
 *
 * 支持**只启用一部分源**，便于按需加载：
 * 别人 fork 这个仓库时，通常只想装自己关心的那几个库，不该被迫全量加载。
 */

import { PlantOmicsError } from '../core/errors.js';
import { ToolRegistry } from '../core/registry.js';
import type { SourceBundle } from '../core/types.js';
import { manifest as wheatomicsManifest } from './wheatomics/manifest.js';
import { tools as wheatomicsTools } from './wheatomics/tools.js';
import { validateProbe as validateWheatomicsProbe } from './wheatomics/probe.js';
import { manifest as strawberryManifest } from './strawberry/manifest.js';
import { tools as strawberryTools } from './strawberry/tools.js';
import { validateProbe as validateStrawberryProbe } from './strawberry/probe.js';

import { manifest as gwhManifest } from './gwh/manifest.js';
import { tools as gwhTools } from './gwh/tools.js';
import { validateProbe as validateGwhProbe } from './gwh/probe.js';
import { manifest as icgManifest } from './icg/manifest.js';
import { tools as icgTools } from './icg/tools.js';
import { validateProbe as validateIcgProbe } from './icg/probe.js';
import { manifest as ic4rManifest } from './ic4r/manifest.js';
import { tools as ic4rTools } from './ic4r/tools.js';
import { validateProbe as validateIc4rProbe } from './ic4r/probe.js';
import { manifest as grameneManifest } from './gramene/manifest.js';
import { tools as grameneTools } from './gramene/tools.js';
import { validateProbe as validateGrameneProbe } from './gramene/probe.js';
import { manifest as scodManifest } from './scod/manifest.js';
import { tools as scodTools } from './scod/tools.js';
import { validateProbe as validateScodProbe } from './scod/probe.js';
import { manifest as ensemblPlantsManifest } from './ensemblplants/manifest.js';
import { tools as ensemblPlantsTools } from './ensemblplants/tools.js';
import { validateProbe as validateEnsemblPlantsProbe } from './ensemblplants/probe.js';
import { manifest as stringManifest } from './string/manifest.js';
import { tools as stringTools } from './string/tools.js';
import { validateProbe as validateStringProbe } from './string/probe.js';
import { manifest as wheatpanrefManifest } from './wheatpanref/manifest.js';
import { tools as wheatpanrefTools } from './wheatpanref/tools.js';
import { validateProbe as validateWheatpanrefProbe } from './wheatpanref/probe.js';
import { manifest as gxaManifest } from './gxa/manifest.js';
import { tools as gxaTools } from './gxa/tools.js';
import { validateProbe as validateGxaProbe } from './gxa/probe.js';
import { manifest as kewpaftolManifest } from './kewpaftol/manifest.js';
import { tools as kewpaftolTools } from './kewpaftol/tools.js';
import { validateProbe as validateKewpaftolProbe } from './kewpaftol/probe.js';
import { manifest as interproManifest } from './interpro/manifest.js';
import { tools as interproTools } from './interpro/tools.js';
import { validateProbe as validateInterproProbe } from './interpro/probe.js';
import { manifest as uniprotManifest } from './uniprot/manifest.js';
import { tools as uniprotTools } from './uniprot/tools.js';
import { validateProbe as validateUniprotProbe } from './uniprot/probe.js';
import { manifest as plantreactomeManifest } from './plantreactome/manifest.js';
import { tools as plantreactomeTools } from './plantreactome/tools.js';
import { validateProbe as validatePlantreactomeProbe } from './plantreactome/probe.js';
import { manifest as jasparManifest } from './jaspar/manifest.js';
import { tools as jasparTools } from './jaspar/tools.js';
import { validateProbe as validateJasparProbe } from './jaspar/probe.js';
import { manifest as alphafoldManifest } from './alphafold/manifest.js';
import { tools as alphafoldTools } from './alphafold/tools.js';
import { validateProbe as validateAlphafoldProbe } from './alphafold/probe.js';
import { manifest as quickgoManifest } from './quickgo/manifest.js';
import { tools as quickgoTools } from './quickgo/tools.js';
import { validateProbe as validateQuickgoProbe } from './quickgo/probe.js';
import { manifest as barManifest } from './bar/manifest.js';
import { tools as barTools } from './bar/tools.js';
import { validateProbe as validateBarProbe } from './bar/probe.js';
import { manifest as orthodbManifest } from './orthodb/manifest.js';
import { tools as orthodbTools } from './orthodb/tools.js';
import { validateProbe as validateOrthodbProbe } from './orthodb/probe.js';
import { manifest as pantherManifest } from './panther/manifest.js';
import { tools as pantherTools } from './panther/tools.js';
import { validateProbe as validatePantherProbe } from './panther/probe.js';
import { manifest as pdbeManifest } from './pdbe/manifest.js';
import { tools as pdbeTools } from './pdbe/tools.js';
import { validateProbe as validatePdbeProbe } from './pdbe/probe.js';
import { manifest as maizegdbManifest } from './maizegdb/manifest.js';
import { tools as maizegdbTools } from './maizegdb/tools.js';
import { manifest as plantomicsdbManifest } from './plantomicsdb/manifest.js';
import { createPlantomicsdbTools } from './plantomicsdb/tools.js';
import { validateProbe as validatePlantomicsdbProbe } from './plantomicsdb/probe.js';
import { manifest as onekgManifest } from './onekg/manifest.js';
import { createOnekgTools } from './onekg/tools.js';
import { validateProbe as validateOnekgProbe } from './onekg/probe.js';
import { manifest as planteomeManifest } from './planteome/manifest.js';
import { tools as planteomeTools } from './planteome/tools.js';
import { validateProbe as validatePlanteomeProbe } from './planteome/probe.js';
import { manifest as europepmcManifest } from './europepmc/manifest.js';
import { tools as europepmcTools } from './europepmc/tools.js';
import { validateProbe as validateEuropepmcProbe } from './europepmc/probe.js';
import { manifest as thalemineManifest } from './thalemine/manifest.js';
import { tools as thalemineTools } from './thalemine/tools.js';
import { validateProbe as validateThalemineProbe } from './thalemine/probe.js';
import { manifest as phytozomeManifest } from './phytozome/manifest.js';
import { tools as phytozomeTools } from './phytozome/tools.js';
import { validateProbe as validatePhytozomeProbe } from './phytozome/probe.js';
import { manifest as gprofilerManifest } from './gprofiler/manifest.js';
import { tools as gprofilerTools } from './gprofiler/tools.js';
import { validateProbe as validateGprofilerProbe } from './gprofiler/probe.js';
import { manifest as plantcycManifest } from './plantcyc/manifest.js';
import { tools as plantcycTools } from './plantcyc/tools.js';
import { validateProbe as validatePlantcycProbe } from './plantcyc/probe.js';
import { manifest as aragwasManifest } from './aragwas/manifest.js';
import { tools as aragwasTools } from './aragwas/tools.js';
import { validateProbe as validateAragwasProbe } from './aragwas/probe.js';
import { manifest as ncbiblastManifest } from './ncbiblast/manifest.js';
import { tools as ncbiblastTools } from './ncbiblast/tools.js';
import { validateProbe as validateNcbiblastProbe } from './ncbiblast/probe.js';
import { createHubTools } from '../retrieval/index.js';
import { assertSubsetBudget } from '../core/budget.js';
import { speciesNameZh } from '../core/species-names.js';

const bundles: SourceBundle[] = [
  { manifest: wheatomicsManifest, tools: wheatomicsTools, validateProbe: validateWheatomicsProbe },
  { manifest: strawberryManifest, tools: strawberryTools, validateProbe: validateStrawberryProbe },
  { manifest: gwhManifest, tools: gwhTools, validateProbe: validateGwhProbe },
  { manifest: icgManifest, tools: icgTools, validateProbe: validateIcgProbe },
  { manifest: ic4rManifest, tools: ic4rTools, validateProbe: validateIc4rProbe },
  { manifest: grameneManifest, tools: grameneTools, validateProbe: validateGrameneProbe },
  { manifest: scodManifest, tools: scodTools, validateProbe: validateScodProbe },
  // Ensembl Plants：本批只接 3 个（lookup / sequence / xrefs）。
  // 批量 `POST /lookup/id` 未接——公共层目前只发 GET，需要先开非 GET 的口子，
  // 详见 manifest.caveats 与「已知缺口」。
  { manifest: ensemblPlantsManifest, tools: ensemblPlantsTools, validateProbe: validateEnsemblPlantsProbe },
  // STRING：T1，probe 用 /json/version；只接 resolve_ids 与 interaction_partners 两个入口。
  // 未接 interactions（/api/json/interactions 只处理 1 个标识符、1 个物种），见 manifest.caveats。
  { manifest: stringManifest, tools: stringTools, validateProbe: validateStringProbe },
  // UniProt：T1，probe 用 /rest/.../search 的固定查询。首批两个工具
  // （uniprot_search_proteins / uniprot_get_entry）；R11 审查通过，绑定 tools.ts `0115D15F…`。
  { manifest: uniprotManifest, tools: uniprotTools, validateProbe: validateUniprotProbe },
  // InterPro/Pfam：**参考数据集源（第 11 源）**，不提供物种组学数据，只给域模型 HMM。
  { manifest: interproManifest, tools: interproTools, validateProbe: validateInterproProbe },
  // WheatPanRef（第 12 源）：39 基因组基因 ID 同行映射 + 41 组装 ↔ WheatPanRef 单跳坐标 +
  // 3 个大文件的异步下载。T2（上游无 API 文档），实测事实见 docs/wheatpanref-probe-2026-11-17。
  { manifest: wheatpanrefManifest, tools: wheatpanrefTools, validateProbe: validateWheatpanrefProbe },
  // Expression Atlas（第 13 源）：T1；实验检索 / 矩阵落盘 / assay 分组。只实测小麦，
  // 目录的 species 参数被忽略，本地过滤并缓存；详见 manifest.caveats。
  { manifest: gxaManifest, tools: gxaTools, validateProbe: validateGxaProbe },
  // Kew Tree of Life（第 14 源）：T2；目录 / 整树落盘 / release+许可注释 / 基因树-物种树 tip 对照。
  // id 用 `kewpaftol` 而不是 ticket 里的 `kew-paftol`：注册表硬校验 /^[a-z][a-z0-9]*$/ 不允许连字符。
  { manifest: kewpaftolManifest, tools: kewpaftolTools, validateProbe: validateKewpaftolProbe },
  // Plant Reactome（第 15 源）：T1；物种目录 / top-level 与关键词通路 / 单通路层级+参与者落盘 / 基因反查通路。
  // curated vs projected：只有水稻是 curated；其余物种 isInferred=true，工具正文必须标明，投影不当实验证据。
  { manifest: plantreactomeManifest, tools: plantreactomeTools, validateProbe: validatePlantreactomeProbe },
  // JASPAR（第 16 源）：T1；植物组 motif 检索 / 单矩阵详情落盘 / TF 家族成员。
  // motif 是结合矩阵，不是调控关系；矩阵不带物种基因模型 ID，详见 manifest.caveats。
  { manifest: jasparManifest, tools: jasparTools, validateProbe: validateJasparProbe },
  // AlphaFold DB：T1，probe 用 /prediction/P17839；结构元数据 + pLDDT 分段 + 文件落盘。
  // 「结构」不在 /catalog 的封闭服务词表里，未新增 key（见 manifest.services 注释）。
  { manifest: alphafoldManifest, tools: alphafoldTools, validateProbe: validateAlphafoldProbe },
  // QuickGO（第 18 源）：T1；跨物种 GO 注释 / GO term 本体 / term→基因产物。
  // 注释 ≠ 富集；IEA 不是实验证据；qualifier 原样保留；geneProductId 只认 UniProt accession，不做隐式映射。
  { manifest: quickgoManifest, tools: quickgoTools, validateProbe: validateQuickgoProbe },
  // BAR（第 19 源）：T1；Gaia 检索 / eFP 表达数据集目录 / 单数据集表达值 / rice 互作 / rice+拟南芥定位。
  // 拟南芥的文献互作与 SUBA 定位走 AIV 2.0 legacy CGI（不在 OpenAPI），见 manifest.caveats 与 fixtures/README.md。
  { manifest: barManifest, tools: barTools, validateProbe: validateBarProbe },
  // OrthoDB（第 20 源）：T1；跨物种直系同源组（OG）查询级检索 / 单 OG 成员与物种分布 /
  // 物种目录与版本。只做查询级——整包下载 403，不假装有 bulk；v12/v13 的 OG ID 不保证继承。
  { manifest: orthodbManifest, tools: orthodbTools, validateProbe: validateOrthodbProbe },
  // Planteome（第 21 源）：T1；PO/TO/GO 术语检索 / 单术语层级+xref / 注释汇总。
  // 官方 /api/* 每次只回 10 条、无 numFound；总数与按物种计数走同一浏览器的 /solr/select。
  { manifest: planteomeManifest, tools: planteomeTools, validateProbe: validatePlanteomeProbe },
  // Europe PMC（第 22 源）：T1；题录/摘要检索 / 单条记录 / 引用与被引。B 档逐条许可（此前的变更定案），
  // 只回元数据+摘要，逐条透传 license/isOpenAccess，不取全文。
  { manifest: europepmcManifest, tools: europepmcTools, validateProbe: validateEuropepmcProbe },
  // Phytozome（第 23 源）：T2；JGI 植物基因组文件目录（GFF3/FASTA 下载路径）。
  // 自有 BioMart/PhytoMine 2026-11-23 停服，改走 JGI Data Portal 自用目录；只做查询级，不解析 GFF3。
  { manifest: phytozomeManifest, tools: phytozomeTools, validateProbe: validatePhytozomeProbe },
  // PANTHER（第 24 源）：T1；基因→家族/亚家族 / 家族→成员 / 家族→GO（本地 PAINT 缓存）。
  // 官网 HTML 403 是 Cloudflare 云防护；REST 与静态数据主机可达，实测见 manifest.ts。
  { manifest: pantherManifest, tools: pantherTools, validateProbe: validatePantherProbe },
  // PDBe（第 25 源）：T1；实验结构检索（Solr，按 pdb_id 分组）/ 单条目摘要+实验 / UniProt→实验结构映射。
  // 实验结构 ≠ AlphaFold 预测结构；检索 numFound 按链计，条目数取 group.ngroups；两种 404 已分清（见 manifest.caveats）。
  { manifest: pdbeManifest, tools: pdbeTools, validateProbe: validatePdbeProbe },
  // g:Profiler（第 26 源）：T1；g:GOSt 富集 / g:Convert 基因 ID 转换 / g:Orth 同源映射。
  // 三个分析端点都只接受 POST JSON；默认只查 GO:BP，避免不传 sources 时带上 KEGG/TRANSFAC 等底层源。
  { manifest: gprofilerManifest, tools: gprofilerTools, validateProbe: validateGprofilerProbe },
  // PlantCyc/PMN（第 27 源）：T2；目录 / 通路检索 / 单通路。只读 PMN 文件服务的 tab 分隔 dump，
  // 不碰需注册的整库包；`ftp.plantcyc.org` 证书过期，工具走同一 bucket 的 GCS 后端。
  { manifest: plantcycManifest, tools: plantcycTools, validateProbe: validatePlantcycProbe },
  // AraGWAS Catalog（第 28 源）：T1；拟南芥单物种 GWAS。搜索 / study 关联 / 基因区关联。
  // 数据条目没有单独数据许可（代码 MIT、论文 CC BY 4.0），只做查询级摘要，不整包下载/不再分发。
  { manifest: aragwasManifest, tools: aragwasTools, validateProbe: validateAragwasProbe },
  // NCBI BLAST（第 29 源）：T1；提交比对 / 查 RID 状态 / 取比对结果三个查询级工具。
  // 异步 + 严格限流（请求间隔 ≥10 s、同一 RID 轮询 ≥60 s，100 次/24h 进慢队列）；
  // 默认 taxid=33090（Viridiplantae）只搜植物；不做批量、不下载整库。
  { manifest: ncbiblastManifest, tools: ncbiblastTools, validateProbe: validateNcbiblastProbe },
  // ThaleMine（第 30 源）：T1；拟南芥 TAIR 注释 / BioGRID-IntAct 策展互作 / NCBI GeneRIF。
  // v35 没有表达量 class（主页 “gene expression” 指向 BAR eFP），所以不接表达工具；
  // 许可 B 档：BAR 站点级 CC BY 4.0 + 逐数据集混合（见 manifest.caveats）。
  { manifest: thalemineManifest, tools: thalemineTools, validateProbe: validateThalemineProbe },
  // MaizeGDB（main 第 31 源；工单标注第 31 源）：T2；官方静态数据面 download.maizegdb.org 批量文件 + 本地索引。
  // 主站 / REST / qTeller / MaizeMine 全部 Cloudflare 403，不绕过；三个工具运行时只读本地索引。
  { manifest: maizegdbManifest, tools: maizegdbTools },
  // 1001 Genomes（第 32 源）：T2；拟南芥自然变异。三个工具只读本地索引
  // （imputed SNP 矩阵 + accession 表 + TAIR10 基因坐标），不联网；数据许可只记录、不作门槛，
  // 但只本地研究用、不再分发（MPI Data Usage Policy），且与 AraGWAS 不是互相独立证据。
  { manifest: onekgManifest, tools: createOnekgTools(), validateProbe: validateOnekgProbe },
  { manifest: plantomicsdbManifest, tools: createPlantomicsdbTools(), validateProbe: validatePlantomicsdbProbe },
];

export interface RegistryOptions {
  /**
   * 只启用这些源 id（不传 = 全部启用）。
   * 传了未知 id 直接抛错——不然拼错一个字母会静默得到零工具，
   * 这种「装上了但什么都没有」是最难查的失效。
   */
  enabled?: readonly string[];
}

export function createRegistry(options: RegistryOptions = {}): ToolRegistry {
  const wanted = (options.enabled ?? []).map((id) => id.trim()).filter(Boolean);
  const known = knownSourceIds();

  if (wanted.length > 0) {
    const unknown = wanted.filter((id) => !known.includes(id));
    if (unknown.length > 0) {
      throw new PlantOmicsError(
        `未知的源 id：${unknown.join(', ')}。已登记的源：${known.join(', ')}`,
      );
    }
  }

  const enabled = wanted.length > 0 ? new Set(wanted) : null;
  const registry = new ToolRegistry();
  for (const bundle of bundles) {
    if (enabled && !enabled.has(bundle.manifest.id)) continue;
    registry.register(bundle);
  }

  /**
   * 物种中文名门禁（契约 v1.2 §三.1 规则 3）：任何一个已注册源的物种缺中文映射，就拒绝启动。
   *
   * 为什么放在**启动**而不是请求期：请求期抛会把 500 甩给用户，而且只在他们正好问到这个源时
   * 才暴露；启动就红，接源的人在本地第一次跑就看见。宁可起不来，也不许页面中英混排。
   */
  for (const bundle of registry.listSources()) {
    for (const latin of bundle.manifest.species) speciesNameZh(latin);
  }
  // 检索层入口（`hub_*`）：不属于任何源，走 registerMetaTool——
  // 计入工具预算、不计入源数。装配点放这里，是因为 `src/sources/index.ts`
  // 是"有哪些源"的唯一清单，元工具由它统一挂上，避免两处都能注册。
  for (const tool of createHubTools(registry)) registry.registerMetaTool(tool);
  /**
   * v2.3 唯一硬阈值：**单次订阅集 ≤ 80 工具**，在这里做、而且只在这里做。
   *
   * 为什么在 createRegistry 而不是各个入口：订阅集有两条入口——环境变量
   * `PLANTOMICS_SOURCES`（MCP / DSH 出口）与请求头 `x-plantomics-sources`（HTTP 出口）。
   * 之前只有请求头那条调 assertSubsetBudget，于是**同一个 81 工具的集合**，
   * 走环境变量能起、走请求头被 400 拒绝——同一件事两条路两种结果，用户只会以为是个别入口的问题。
   * 摆在这个共同汇合点以后，两条入口对称生效；加断言钉住"同一组源、两条入口结果一致"。
   *
   * 未指定 enabled（用全库默认集）时不经过这里：默认集是软建议 ≤40，只警示不拦截。
   */
  if (enabled) assertSubsetBudget(registry.listTools().length);
  // 创建后不可变（契约 v1.2）：generatedAt 因此天然稳定，不需要失效机制。
  // **必须放在全部 register/registerMetaTool 之后**——否则 seal 之后挂元工具会直接抛。
  registry.seal();
  return registry;
}

/**
 * 解析一串源 id（逗号 / 分号 / 空白分隔）。
 *
 * 环境变量 `PLANTOMICS_SOURCES` 与 HTTP 服务层的请求头 `x-plantomics-sources`
 * **共用这一个解析**：同一件事只许有一种切法，否则 `a,b` 与 `a b` 会得出不同结果。
 * 空串、只有分隔符、只有空白 → undefined（表示"没有指定"，不是"空集合"）。
 */
export function parseSourceList(raw: string | undefined): string[] | undefined {
  const text = (raw ?? '').trim();
  if (!text) return undefined;
  const ids = text
    .split(/[,;\s]+/)
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length > 0 ? ids : undefined;
}

/** 已登记的源 id（报错信息用；不构造注册表）。 */
export function knownSourceIds(): string[] {
  return bundles.map((bundle) => bundle.manifest.id);
}

/** 从环境变量读启用清单（逗号/分号/空白分隔）。MCP 与 dsh 两条出口都用它。 */
export function enabledSourcesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  return parseSourceList(env.PLANTOMICS_SOURCES);
}

export const registry = createRegistry({ enabled: enabledSourcesFromEnv() });
export default registry;
