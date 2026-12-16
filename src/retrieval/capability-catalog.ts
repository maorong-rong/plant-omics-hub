/**
 * 检索层能力目录（`hub_find_sources` 的唯一数据源）。
 *
 * 设计要点（见 `记录/20261029-hub_find_sources实现契约.md`）：
 *   - **语义放源级**（`SOURCE_SEMANTICS`），范围放工具级——防止逐工具乱标语义；
 *   - 意图用**封闭词表**，加意图必须同时改这里与契约记录；
 *   - 目录与注册表必须双向一致，由 `test/catalog-consistency.test.ts` 盯住。
 *
 * 这里只描述"哪个工具能干什么、覆盖什么"，**不描述上游是否可用**。
 */

import { STEP_CONTRACTS, type StepContract } from './step-contracts.js';

/** 意图封闭词表。加一项 = 改这里 + 改契约记录 + 补双一致测试。 */
export type IntentId =
  | 'singlecell' | 'gene-search' | 'gene-detail' | 'expression' | 'variant' | 'homolog' | 'orthogroup'
  | 'sequence' | 'annotation' | 'enrichment' | 'tf' | 'synteny' | 'literature'
  | 'taxonomy' | 'assembly' | 'download' | 'sample' | 'id-convert' | 'reference-gene'
  | 'interaction'
  | 'catalog' | 'circrna' | 'lncrna';

export interface IntentSpec {
  readonly id: IntentId;
  /** 中文标签，直接进输出 */
  readonly label: string;
  /** 归一化后的子串匹配词（中英都收） */
  readonly keywords: readonly string[];
  /**
   * 形态规则：关键词表表达不了「动词 + 宾语」的组合语义时才用它。
   *
   * 例：`在 UniProt 搜拟南芥 MYB 蛋白` 里 `搜` 与 `蛋白` 之间隔着十几个字，
   * 任何单词子串都装不下这种问法；而裸 `搜`/`蛋白` 又会把无关问法带进来。
   * 规则只描述**检索动作 + 对象**这一通用句式，不绑定库名或题号。
   */
  readonly patterns?: readonly RegExp[];
}

export const INTENTS: readonly IntentSpec[] = [
  {
    id: 'gene-search',
    label: '基因搜索',
    keywords: ['基因搜索', '搜基因', '查找基因', '已知基因', '已克隆', '克隆基因', '基因列表', '哪些基因', '几个基因', '基因数', '相关基因', '基因符号', '蛋白条目', 'uniprot 条目', 'reviewed', 'unreviewed', 'known gene', 'search gene', 'gene list'],
    /**
     * 「检索动作 + 对象」是通用句式，词表装不下中间隔着的物种/性状词。
     * 只认动作与对象的组合，不认裸 `搜`/裸 `蛋白`：后者会把「搜索文献」也带成基因搜索。
     */
    patterns: [
      /(?:搜|检索|搜索|查找|查询|search(?:es|ed)?)[^，。；;基同]{0,24}(?:基因(?!的同源)(?!.*同源)|蛋白|gene|protein|转录因子|motif|矩阵|study)/i,
      /(?:列出|列表|分页|浏览|list)[^，。；;]{0,24}(?:locus|染色体|基因)/i,
    ],
  },
  /**
   * 基因详情：单条记录的取回问法。`gene model`/`基因模型`（B73 等命名体系）、
   * `accession`（"取 UniProt accession 的条目"是取一条记录，不是按名检索）都收。
   * 不收裸 `条目`/`记录`：它们是量词，会把"蛋白条目检索"从按名检索带偏到单条取值。
   */
  {
    id: 'gene-detail',
    label: '基因详情',
    keywords: ['基因详情', '基因记录', '基因信息', '这个基因', '查详情', '详情', 'gene detail', 'gene info', 'gene model', '基因模型', 'accession', '记录号', '亚细胞定位', 'localization', '基因类型', '生信类型', '详细位置', '基因位置', '别名'],
    /**
     * 「按符号/按名称定位该基因」是取单条记录（不是按关键词检索）。
     * 只认"定/找 + 基因"这一组合，裸 `定位` 会把"变异位点定位"也带进来。
     */
    patterns: [
      /(?:定位|找到|确定)[^，。；;]{0,10}(?:该|这个|其)?基因/,
      /按\s*(?:符号|名称|别名)[^，。；;]{0,12}(?:查|取|定位)/,
    ],
  },
  { id: 'singlecell', label: '单细胞图谱', keywords: ['单细胞', 'singlecell', '细胞类型组成', '细胞群表达', '细胞类型分布', 'umap'],
    patterns: [/single[-\s]*cell|sc[-\s]*rna[-\s]*seq/] },
  { id: 'expression', label: '表达', keywords: ['表达', '表达量', '表达谱', 'fpkm', 'tpm', '组织表达', 'expression'] },
  { id: 'variant', label: '变异', keywords: ['变异', '变异位点', 'snp', '多态', '突变', 'variant', 'variation', 'association', '关联'] },
  // `g:orth` 是 g:Profiler 的跨物种映射入口；归一化会把冒号吃掉（`g:orth` → `g orth`），
  // 所以词表里收空格形态。只收专用写法，不收裸 `ortho`（会与 orthofinder/orthogroup 误撞）。
  { id: 'homolog', label: '同源', keywords: ['同源', '直系同源', '旁系同源', '对应基因', '跨物种', 'g orth', 'homolog', 'ortholog', 'paralog', 'blastn', 'blastp', 'blast', 'blast 比对'] },
  /**
   * 直系同源组/基因树：与 `homolog` 的**成对 BLAST 同源**不是同一件事。
   *
   * `homolog` 的语义是「X 物种的基因 → Y 物种的哪个基因」，有明确方向与目标物种域；
   * `orthogroup` 是「这个基因/OG 属于哪个组、组里覆盖哪些物种、树/比对长什么样」，
   * 没有目标物种方向。混成一个意图会让「水稻基因对应小麦哪个同源」被一个更宽的工具
   * 抢先命中（检索方向的既有验收会红），也会让同源工具的目标域说明失真。
   */
  { id: 'orthogroup', label: '直系同源组/基因树', keywords: ['直系同源组', '同源组', '同源分组', 'orthogroup', 'orthofinder', 'gene tree', '基因树', '系统发育树'] },
  { id: 'sequence', label: '序列', keywords: ['序列', '核酸', '蛋白序列', 'cds', '氨基酸', 'sequence', 'fasta', '蛋白组', '蛋白质组', '参考蛋白组', '整文件', '下载'] },
  /**
   * 注释/结构域：除了"注释/结构域"，也收**结构模型的记录级问法**
   * （`预测模型`、`pLDDT`、`残基`、`实验结构`、`PDB 条目`）。
   *
   * 这些词指向"取回并描述一条已有记录"（AlphaFold/PDBe 的工具就是 annotation），
   * 不是"做结构预测"——后者由 OCL 的 `structure-prediction` 硬门单独拦，
   * 两者不能共用一条判据（2026-11-25 审计 §5.2：AF 的记录题被判成 0 候选）。
   * `accession` 归到 `gene-detail`（单条记录检索），不并进这里。
   */
  { id: 'annotation', label: '注释/结构域', keywords: ['注释', '结构域', '功能注释', 'pfam', 'hmm', 'domain', 'annotation', '预测模型', '结构模型', '结构条目', '实验结构', 'plddt', '残基', 'pdb', 'generif', 'ontology', '本体', 'family id', '亚家族', '分子功能', 'go term'] },
  /**
   * 富集分析：GO / KEGG 超几何 + BH，是 `wheatomics_enrichment` 的真实能力（上游 POST 代算）。
   *
   * 不能并进 `annotation`：单基因注释与"一组基因的富集"问法不同，
   * 并进去会让 `wheatomics_gene_annotation` 与 `wheatomics_enrichment` 在
   * "GO 富集"问题上同分、由注册顺序决定首推（检索评测 C07）。
   */
  { id: 'enrichment', label: '富集分析', keywords: ['富集', 'go富集', 'kegg', 'enrichment'] },
  { id: 'tf', label: '转录因子', keywords: ['转录因子', '家族', '转录调控', '调控区', 'motif', 'transcription factor', 'tf', '结合矩阵', 'matrix'] },
  { id: 'synteny', label: '共线', keywords: ['共线', '共线性', 'synteny', 'collinearity'] },
  { id: 'literature', label: '文献', keywords: ['文献', '论文', 'paper', 'publication', 'pubmed', 'doi', 'isopenaccess', 'openaccess', 'license', 'citedbycount', 'citedby'] },
  { id: 'taxonomy', label: '分类', keywords: ['分类', '分类单元', 'taxid', 'taxon', 'taxonomy', '哪个目', '哪个科', '属于哪个目', '属于哪个科'] },
  { id: 'assembly', label: '组装', keywords: ['组装', '装配', '基因组', 'contig', 'scaffold', 'assembly', 'genome', '整文件', '参考蛋白组', '蛋白组', '下载', '坐标转换', '坐标映射', '坐标换算', '区间换算', '换算', 'liftover'] },
  /**
   * 整文件下载：批量落盘（参考蛋白组、GFF/CDS 全量）与"按基因取一条序列"是两种访问方式。
   *
   * 单列一个意图，是为了让"下载…整文件"能压过"取…序列"（检索评测 C28），
   * 同时不把"某个基因的基因组序列"（C22）也带偏到批量下载工具上。
   */
  { id: 'download', label: '整文件下载', keywords: ['下载', '整文件', '批量下载', 'bulk download', 'download', '文件'] },
  { id: 'sample', label: '样本/项目', keywords: ['样本', '项目', 'biosample', 'bioproject', 'sample', 'project', 'study', 'assay', '生物学重复', 'accessions', 'admixture'] },
  { id: 'id-convert', label: 'ID 转换', keywords: ['id转换', '转换id', '映射', '解析', '同义id', '编号', '编号转换', '代次', 'msu', 'rap-db', 'rapdb', 'convert', 'id convert', '转成', '换成', '换为', '对应哪个'] },
  { id: 'reference-gene', label: '内参基因', keywords: ['内参', '管家基因', '引物', 'primer', 'reference gene'] },
  { id: 'catalog', label: '目录/发现', keywords: ['目录', '有哪些', '数据集', '概览', '库容', '库存', '更新日志', '列表', 'browse', 'catalog', 'dataset', '通路', 'pathway'] },
  /**
   * 蛋白互作：**只指"实验或预测的蛋白-蛋白互作伙伴"**（STRING 的 interaction_partners 那种）。
   *
   * 不算互作的三类，必须另找意图，别并进来：
   *   - 同源/直系旁系 → homolog（同源 ≠ 互作，这是两类完全不同的生物学关系）；
   *   - 通路上下游、共表达 → 各自意图，STRING 这个端点不给通路方向；
   *   - 转录因子调控 → tf。
   *
   * 新意图上线时最容易出的事：别的源描述里恰好有"互作/相互作用"字样，被误判成能接。
   * 所以配套断言（test/interaction-intent.test.ts）要求：**只有真正做 PPI 的源（STRING / WheatOmics / BAR）声明这个意图**，
   * 且其它源的工具描述/盲区里不出现这些命中词。
   */
  { id: 'interaction', label: '蛋白互作', keywords: ['互作', '相互作用', '蛋白互作', '互作网络', 'ppi', 'interaction', 'partner'] },
  { id: 'circrna', label: 'circRNA', keywords: ['circrna', '环状rna'] },
  { id: 'lncrna', label: 'lncRNA', keywords: ['lncrna', '长链非编码'] },
];

export const INTENT_BY_ID = new Map(INTENTS.map((intent) => [intent.id, intent]));

/** 物种门策略：决定 `speciesScope.query` 怎么和问题里的物种比对 */
export type SpeciesPolicy = 'coverage' | 'example-only' | 'any-by-id';
/** 语义等级，用于排序（数字越小越优先） */
export type Semantics = '承诺' | '实测' | '示例非承诺';

export interface SourceSemantics {
  readonly semantics: Semantics;
  readonly policy: SpeciesPolicy;
  /** policy=example-only 时必填：已实测的物种 */
  readonly example?: readonly string[];
}

/**
 * 源级语义（单一真相）。
 * `semantics` 描述该源目录的**承诺强度**，不是"上游此刻可用"。
 */
export const SOURCE_SEMANTICS: Readonly<Record<string, SourceSemantics>> = {
  wheatomics: { semantics: '承诺', policy: 'coverage' },
  ic4r: { semantics: '承诺', policy: 'coverage' },
  strawberry: { semantics: '承诺', policy: 'coverage' },
  gramene: { semantics: '实测', policy: 'coverage' },
  icg: { semantics: '示例非承诺', policy: 'example-only', example: ['玉米'] },
  gwh: { semantics: '示例非承诺', policy: 'any-by-id', example: ['蒲公英'] },
  scod: { semantics: '实测', policy: 'coverage' },
  // 实测口径：四物种（拟南芥 TAIR10 / 水稻 IRGSP-1.0 / 小麦 IWGSC / 玉米 NAM-5.0）的
  // lookup/id 均 200（release 116）。只承诺这四物种，不按"267 物种目录"声称覆盖。
  ensemblplants: { semantics: '实测', policy: 'coverage' },
  // STRING：实测拟南芥（3702）与水稻（39947 / 4530）两组，其余物种未测，不按目录声称覆盖。
  string: { semantics: '实测', policy: 'coverage' },
  // uniprot：实测四物种、按物种覆盖（policy 只用 'coverage'、semantics 只用 '实测'，两枚举已核）
  uniprot: { semantics: '实测', policy: 'coverage' },
  // interpro：参考数据集源，按 Pfam 编号取 HMM，不按物种查询；不能声称覆盖任何物种。
  interpro: { semantics: '实测', policy: 'any-by-id' },
  // WheatPanRef：39 个基因 ID 基因组与 41 个坐标组装都是实测清单；按物种只承诺小麦，
  // 不按“39 个品种”声称覆盖 39 个物种。
  wheatpanref: { semantics: '实测', policy: 'coverage' },
  // Expression Atlas：只实测小麦（18 个实验，2026-11-22）；目录规模不代表本仓覆盖。
  gxa: { semantics: '实测', policy: 'coverage' },
  // Kew Tree of Life：release 4.0 覆盖 20,375 species，但本仓只核了六种作物出现在物种树里；
  // 按实测物种承诺，不按 release notes 的规模声称覆盖全部被子植物。
  kewpaftol: { semantics: '实测', policy: 'coverage' },
  // Plant Reactome：145 物种目录（release 页写 139），但只有水稻是人工 curated；
  // 本仓实测水稻 curated、玉米/拟南芥/小麦 projected，按这 4 个物种承诺，不把 145 物种全算覆盖。
  plantreactome: { semantics: '实测', policy: 'coverage' },
  // JASPAR：植物组 26 个物种有矩阵（实测），但本仓目录只按四种主粮/模式作物声明 scope；
  // 1,745 是含历史版本的矩阵数，不代表覆盖全部植物。
  jaspar: { semantics: '实测', policy: 'coverage' },
  // AlphaFold DB：只实测四个物种有预测（拟南芥 P17839 / 水稻 Q10MG9 / 小麦 P12299 / 玉米 Q41899）；
  // 上游覆盖 UniProt 参考蛋白质组 + Swiss-Prot，不按目录规模声称覆盖全部植物。
  alphafold: { semantics: '实测', policy: 'coverage' },
  // QuickGO：四个物种（拟南芥 3702 / 水稻 39947 / 小麦 4565 / 玉米 4577）都有 2026-11-23 实测注释；
  // 不按“GOA 覆盖所有物种”声称覆盖全部。注释是 gene product × GO term × evidence，不是富集。
  quickgo: { semantics: '实测', policy: 'coverage' },
  // BAR：表达数据集目录实测 14 个物种，但检索层只按拟南芥/水稻/玉米/小麦 4 个物种承诺；
  // 互作/定位 JSON 端点只有水稻，拟南芥走 AIV legacy CGI。不按论文 29–33 物种声称覆盖。
  bar: { semantics: '实测', policy: 'coverage' },
  // OrthoDB：v13 的 Viridiplantae 目录有 413 个物种，但本仓只核了四种作物的 taxon_id；
  // 按四种作物承诺，不按目录规模声称覆盖全部植物。
  orthodb: { semantics: '实测', policy: 'coverage' },
  // Planteome：本体术语按 accession 取、注释按术语/实体查；不按物种覆盖口径承诺。
  // 术语是物种中立的，注释只逐项核了五个物种（见 blindSpots），因此用 any-by-id。
  planteome: { semantics: '实测', policy: 'any-by-id' },
  // Europe PMC：文献库跨物种，按关键词/PMID/DOI 查，不按物种覆盖口径承诺；不声明 species。
  europepmc: { semantics: '实测', policy: 'any-by-id' },
  // ThaleMine：拟南芥单物种（v35 Organism 里的 human/yeast 是互作实验宿主，不是基因覆盖）；
  // 三个工具都按 AGI/symbol 查，按拟南芥承诺覆盖。
  thalemine: { semantics: '实测', policy: 'coverage' },
  // Phytozome：JGI 文件目录，本仓逐物种核过 8 个物种的 genome 命中（水稻/玉米/小麦/高粱/
  // 大豆/毛果杨/番茄/拟南芥）；目录 total=632 不是都已逐物种验证。只给文件目录与下载路径，
  // 不做基因级查询，故按 species coverage 承诺，不用 any-by-id。
  phytozome: { semantics: '实测', policy: 'coverage' },
  // PANTHER：家族是进化分类（HMM+树），GO 来自 PAINT 本地缓存；本仓只核了四个物种的
  // geneinfo/treeinfo，按四物种覆盖承诺，不按 PANTHER 的 100+ 基因组目录声称覆盖。
  panther: { semantics: '实测', policy: 'coverage' },
  // PDBe：实验结构条目按物种精确匹配（2026-11-23 实测拟南芥 2,852 / 水稻 114 / 小麦 118 / 玉米 287 个条目）；
  // 只按这四个物种承诺，不按 PDB 全库规模声称覆盖全部植物。
  pdbe: { semantics: '实测', policy: 'coverage' },
  // g:Profiler：1,113 个物种目录，但本仓只核了六种作物（拟南芥/水稻/玉米/小麦/高粱/大麦）；
  // 按实测物种承诺，不按目录规模声称覆盖全部植物。g:GOSt 是统计富集，不是注释列表。
  gprofiler: { semantics: '实测', policy: 'coverage' },
  // PlantCyc/PMN：PMN 目录有 581 个 pathway database，但本仓只核了四种作物的 database 能查；
  // 按这四个物种承诺覆盖，不按目录规模声称覆盖全部植物。只查询级，不碰注册整库包。
  plantcyc: { semantics: '实测', policy: 'coverage' },
  // AraGWAS：只有拟南芥单物种；查询按 study/AGI ID 进入，不是按物种目录承诺覆盖。
  aragwas: { semantics: '实测', policy: 'any-by-id' },
  // NCBI BLAST：计算服务不是数据库，按序列/accession 提交查询；不按物种覆盖口径承诺。
  // 「含植物」由库（core_nt/nr 等）与默认 taxid=33090 过滤共同成立，见 manifest 注释。
  ncbiblast: { semantics: '实测', policy: 'any-by-id' },
  // MaizeGDB：官方批量面只有 B73 NAM v5 结构/位置与 Walley 2016 B73 v4 表达；
  // 主站/API/qTeller/MaizeMine 全部 Cloudflare 403，本仓按玉米单物种覆盖承诺，
  // 不按 MaizeGDB 的多组装/泛基因组目录声称覆盖。
  maizegdb: { semantics: '实测', policy: 'coverage' },
  // 1001G：只覆盖拟南芥（Arabidopsis thaliana）单物种；矩阵是 1,135 个 accession 的 imputed SNP，
  // 不按“所有拟南芥/所有植物”声称覆盖，也不把 accession 元数据当成物种覆盖。
  plantomicsdb: { semantics: '示例非承诺', policy: 'example-only', example: ['拟南芥', '水稻', '大豆', '芹菜'] },
  onekg: { semantics: '实测', policy: 'coverage' },
};

/**
 * 物种别名：规范名 → 归一化后的匹配词。
 *
 * 分两类，**判据不同，别混**：
 *   - 本服务**覆盖**的物种：见 `SPECIES_SATISFIES`，它们的 scope 会真的放行候选；
 *   - 已知但**不覆盖**的物种（`SPECIES_WITHOUT_COVERAGE`）：进这张表的唯一目的是
 *     **能识别、从而能精确拒答**（"大豆不在本服务目录"），而不是回落成全库候选。
 *     识别不出来时宁可说"未识别出物种"，也不许拿不相干的源凑数。
 *
 * 粳稻与籼稻各自成项，**都不并进「水稻」**：IC4R 只收粳稻，gramene 实测的是 Indica。
 * 合并成一个「水稻」的后果不是拒答，而是**看起来合规的错答**——比拒答危险得多。
 */
export const SPECIES_ALIASES: Readonly<Record<string, readonly string[]>> = {
  水稻: ['水稻', 'oryza sativa', 'oryza', 'rice'],
  /**
   * `osj` 是 IC4R / 粳稻 locus 编号前缀（`IC4R-OSJ01G000600`），收进**粳稻**而不是水稻：
   * 前缀本身就是 japonica（粳稻）的证据，按更精确的亚种记；`SPECIES_SATISFIES` 里
   * 粳稻→满足「水稻」，所以 ic4r / gramene 声明 `query:['水稻']` 的工具照旧放行
   * （24 题实测两种记法排名逐题相同）。
   *
   * 反例（2026-11-24 检索调优第 1 轮，D011/D045/D052）：题面只给 `IC4R-OSJ01G000600`、
   * 不写「水稻」，`detectSpecies` 返回空 → `hub_find_sources` 判成"物种未知"，
   * identifier-keyed 分支把按物种覆盖的源整段跳过，三题全部 0 候选。
   * 只收 `osj` 这个组合前缀，不把两位的 `os` 收进来（会误撞普通词）。
   */
  粳稻: ['粳稻', 'japonica', 'osj'],
  籼稻: ['籼稻', 'indica'],
  小麦: ['小麦', '普通小麦', 'triticum aestivum', 'triticum', '中国春', 'chinese spring', 'wheat'],
  /**
   * 节节麦（Aegilops tauschii）：WheatOmics 的 `manifest.species` 里就写着它
   * （该源盲区原文是「只覆盖小麦族（Triticum/Aegilops）」），但别名表此前没有这一项，
   * 于是 `hub_status` 声称覆盖、`hub_find_sources` 认不出该物种——被
   * `test/species-consistency.test.ts` 抓成口径漂移。补齐别名让两处一致，
   * 同时不夸大：它只落在「小麦族」这一个 scope 里。
   */
  节节麦: ['节节麦', 'aegilops tauschii', 'aegilops'],
  玉米: ['玉米', '苞米', 'zea mays', 'zea', 'maize', 'corn'],
  拟南芥: ['拟南芥', 'arabidopsis thaliana', 'arabidopsis', 'thale cress'],
  /**
   * 草莓：属名、两个野生/栽培种的**缩写写法**（`F. vesca`、`F. × ananassa`）与中文种名都收。
   *
   * 反例（2026-11-25 检索调优第 2 轮，审计 §5.2 的空召回题）：题面写 `F. vesca`、
   * `F. × ananassa` 时只收 `fragaria` 会认不出物种 → 判成"物种未知" → 草莓源整段不召回。
   * `normalize()` 把 `.`/`×` 归成空格，所以缩写形态按 `f vesca`/`f ananassa` 入表；
   * 只在缩写后面确实跟着种加词时才成立，不把裸 `f` 收进来。
   */
  草莓: ['草莓', 'fragaria', 'strawberry', '野草莓', '栽培草莓', 'f vesca', 'f ananassa', 'fragaria vesca', 'fragaria ananassa'],
  灰霉: ['灰霉', 'botrytis'],
  蒲公英: ['蒲公英', 'taraxacum', '橡胶草', 'kok-saghyz'],
  油菜: ['油菜', 'brassica napus', '甘蓝型油菜', 'rape'],
  甘蔗: ['甘蔗', 'saccharum', 'sugarcane'],
  高粱: ['高粱', 'sorghum'],
  燕麦: ['燕麦', 'avena'],
  大麦: ['大麦', 'hordeum'],
  芹菜: ['芹菜', 'apium graveolens', 'celery'],
  大豆: ['大豆', '黄豆', 'glycine max', 'soybean', 'soy'],
  番茄: ['番茄', '西红柿', 'solanum lycopersicum', 'tomato'],
  毛果杨: ['毛果杨', '杨树', 'populus trichocarpa', 'populus'],
  人类: ['人类', '智人', 'homo sapiens', 'human'],
};

/**
 * 已知、但本服务**没有任何源按物种覆盖**的物种。
 *
 * 用途有二：① 拒答时能点名（"不覆盖大豆"），而不是笼统说"未识别"；
 * ② `test/hub-status-catalog.test.ts` 据此豁免"表里有、目录查不到"的一致性断言——
 * 这张表是**唯一真相**，测试不许另写一份名单。
 */
export const SPECIES_WITHOUT_COVERAGE: readonly string[] = ['油菜', '人类'];

/**
 * 源名别名：归一化后的匹配词 → sourceId。
 *
 * 为什么必须有：`WheatOmics`、`Strawberry` 里含物种别名（wheat / strawberry），
 * 不先把源名从文本里摘掉，`WheatOmics 查玉米的变异位点` 会被识别成"小麦+玉米"，
 * 于是拿小麦的变异工具去答玉米——用错物种作答比答不出来严重得多。
 */
export const SOURCE_NAME_ALIASES: Readonly<Record<string, readonly string[]>> = {
  wheatomics: ['wheatomics', 'wheat omics', '小麦组学'],
  strawberry: ['strawberry', '草莓数据库'],
  gwh: ['gwh'],
  icg: ['icg'],
  ic4r: ['ic4r'],
  gramene: ['gramene'],
  scod: ['scod'],
  ensemblplants: ['ensemblplants', 'ensembl plants'],
  // 裸 'string' 是常见英文词，会把 'a string of' 之类误判成源名，所以只认带连字符/中文的写法。
  string: ['string-db', 'string db', 'string数据库', 'string 数据库'],
  // 'pfam' 故意不作源名别名：它在意图词表里是结构域/注释的命中词，收进来会把
  // 「Pfam 家族成员」误判成「点名 interpro」，从而挡掉 wheatomics 的 Pfam 注释入口。
  interpro: ['interpro', 'interpro数据库'],
  // Kew 用长短两种写法；不把裸 'tree of life' 之外再加 '树'——「树」会与「决策树/树图」等误撞。
  kewpaftol: ['kewpaftol', 'kew paftol', 'kew', 'paftol', 'tree of life', '生命之树', '邱园'],
  // Plant Reactome 用连写与空格两种；不加裸 'reactome'——人类 Reactome 不是同一份数据。
  plantreactome: ['plantreactome', 'plant reactome', 'plantreactome数据库', '植物通路数据库'],
  // AlphaFold：连写/空格/中文名都收；不加裸 'af'（太短，会误撞）。
  alphafold: ['alphafold', 'alphafold db', 'alphafold数据库', '蛋白结构预测库'],
  // QuickGO：不把裸 'go' 收进来（会把「GO 富集」误判成源名）；只认带 quickgo 或「GO 注释」的写法。
  quickgo: ['quickgo', 'quick go', 'quickgo数据库', 'go注释', 'go annotation'],
  // BAR 的官方名是 Bio-Analytic Resource；'bar' 是常见英文词，只认全称/中文名/域名写法。
  bar: ['bar', 'bar.utoronto.ca', 'bio-analytic resource', 'bio analytic resource', '植物生物学分析资源'],
  // OrthoDB 的源名不与 orthogroup 意图词共用：裸 'ortho' 会与 orthofinder/ortholog 误撞。
  orthodb: ['orthodb', 'ortho db', '直系同源组数据库'],
  // 不把裸 'po' / 'to' 收进来：它们是最短英文停用词/拼音，会误伤普通问句。
  planteome: ['planteome', 'planteome 本体', '植物本体库', '植物本体'],
  // Europe PMC：连写/空格/中文名；不加裸 'pmc'（PMC 是全文库，不是同一入口）。
  europepmc: ['europepmc', 'europe pmc', 'europepmc数据库', '欧洲文献库', '生命科学文献库'],
  // PDBe：不把裸 'pdb' 收进来（'pdb' 也出现在结构文件格式/坐标文件名里，会误判成点名本源）。
  pdbe: ['pdbe', 'protein data bank', '蛋白结构数据库'],
  // g:Profiler 只认带 gprofiler/g:profiler/g:orth 的写法；裸 '富集' 是意图词，不是源名。
  // `g:orth` 是它的跨物种同源入口（X007 题面直接写 "在 g:Orth 里映射"）；归一化会把冒号
  // 换成空格，所以只收 `g orth `（带尾空格）。尾空格是刻意的：源名别名走子串匹配，
  // 裸 `g orth` 会误命中 `catalog ortholog` 这类普通英文词组的结尾。
  gprofiler: ['gprofiler', 'g:profiler', 'g profiler', 'g orth '],
  // PlantCyc 的官方名是 PlantCyc / PMN（Plant Metabolic Network）；不把裸 'pmn' 之外再加 MetaCyc，
  // 二者是不同数据库（MetaCyc 是多物种参考库，本仓没接）。
  plantcyc: ['plantcyc', 'plant cyc', 'pmn', 'plant metabolic network', '植物代谢通路数据库', '植物代谢网络'],
  // AraGWAS：只认带源名/拟南芥限定的写法；不把裸 'gwas' 收进来（联盟/其它 GWAS 资源会误撞）。
  aragwas: ['aragwas', 'ara gwas', 'aragwas catalog', '拟南芥gwas', '拟南芥 gwas', '拟南芥关联'],
  // NCBI BLAST：连写/空格/中文名 + 常用程序名。'blast' 是专用词，不会像 'bar'/'go' 那样误撞。
  ncbiblast: ['ncbiblast', 'ncbi blast', 'blast', 'blastn', 'blastp', '序列比对', '序列相似性检索', 'ncbi比对'],
  // ThaleMine：连写/空格/中文名；不把裸 'thale' 收进来（会误伤普通词）。
  thalemine: ['thalemine', 'thale mine', 'thalemine数据库', '拟南芥数据仓库', '拟南芥整合数据仓库'],
  /**
   * 下面 8 个源此前**一个别名都没有**：题面写 `UniProt P17839`、`用 Phytozome 查…`、
   * `PANTHER 家族 PTHR31989` 时点名识别不到，`hub_find_sources` 会按"没点名"处理，
   * 结果要么被别的源顶替（把 `用 maizegdb_gene 取蛋白序列` 答成 ensemblplants），
   * 要么整题 0 候选。补的是源名，不是新能力；别名只收该源的官方名/常用缩写。
   */
  // UniProt：连写/空格/旧名；不把裸 'uniprot' 之外的 'prot' 收进来（会误撞 protein 的缩写）。
  uniprot: ['uniprot', 'uni prot', 'uniprotkb', 'swiss-prot', 'swissprot', 'swiss prot'],
  // WheatPanRef：本仓对 WheatOmics 泛基因组/坐标组装入口的命名；全称与 iwgsc refseq 组装名都收。
  wheatpanref: ['wheatpanref', 'wheat panref', 'wheat pan ref', 'iwgsc refseq', 'iwgsc refseq v2', 'iwgsc_refseq_v2'],
  // Expression Atlas：本仓的 GXA 入口；连写/空格/中文名。
  gxa: ['gxa', 'expression atlas', 'expressionatlas', '表达图谱'],
  // JASPAR：TF 结合矩阵库，名称是专用词，不会误撞普通问句。
  jaspar: ['jaspar'],
  // Phytozome：JGI 基因组目录；连写/中文名。
  phytozome: ['phytozome', 'phytozome数据库', '植物基因组数据库'],
  // PANTHER：家族/亚家族分类库；'panther' 是专用词。
  panther: ['panther', 'panther数据库', 'pantherdb'],
  // MaizeGDB：玉米单物种库；连写/空格/中文名。
  maizegdb: ['maizegdb', 'maize gdb', '玉米遗传学数据库'],
  // 1001 Genomes：拟南芥自然变异库；数字写法、缩写与中文名都收。
  // `1kg`/`1001g` 是常见缩写：只写缩写时原先认不出源，物种未知 + `accession` 关键词
  // 会触发「按精确 ID 为键」的覆盖门，把 onekg 整段跳过（OKG-Q03 退化）。
  plantomicsdb: ['plantomicsdb', 'api.moilab.net', 'moilab'],
  onekg: ['onekg', '1001 genomes', '1001genomes', '1kg', '1001g', '一千基因组', '1001 基因组'],
};

/**
 * 编号命名空间：**编号本身**能证明什么。
 *
 * 为什么需要它（2026-11-25 检索调优第 2 轮）：题面常常**不写物种、只给编号**
 * （`TraesCS6B02G342500.1`、`Os02g0115900`、`AT1G01010`、`PF00319`、`PTHR31989`），
 * 而 `SPECIES_ALIASES` 只收文字写法。结果检索层判成"物种未知"、按物种覆盖的源整段
 * 不参与召回 —— 这不是"数据不存在"，是**命名空间没识别**。
 *
 * 三类证据，逐条都可核对，不按题号登记：
 *   - `species`：该命名空间只存在于一个物种的编号体系里（Traes → 小麦、AGI → 拟南芥）；
 *   - `sources`：该编号由哪个源定义/服务（PF → InterPro、PTHR → PANTHER）；
 *     只在**编号属于该源独有命名空间**时登记；像 `Traes` 这种多源共用的只给物种，
 *     否则会把候选错误地收窄到一个源；
 *   - `intents`：编号代表的**记录类型**（Pfam 号是结构域注释、GO 号是本体术语、
 *     E-MTAB 是实验/样本），用来补题面没写出来的意图——比"有哪些"这类弱词更硬。
 *
 * 正则对**原文小写**测试（不经过 `normalize()`）：归一化会把 `:`/`-`/`.` 吃掉，
 * `GO:0003677`、`E-MTAB-2137`、`MA0005.3` 这类形态只有在保留标点的原文里才认得出。
 */
export interface IdentifierNamespace {
  /** 稳定 id（审计/测试用）。 */
  readonly id: string;
  /** 对原文小写测试的形态。 */
  readonly test: RegExp;
  /** 编号只能属于哪个物种（可多项，如并列编号）。 */
  readonly species?: readonly string[];
  /** 编号由哪个源定义/服务；只在独有命名空间登记。 */
  readonly sources?: readonly string[];
  /** 编号代表的记录类型，补题面没写出来的意图。 */
  readonly intents?: readonly IntentId[];
  /** 给人看的说明（进注释与测试失败信息，不进用户输出）。 */
  readonly note: string;
}

export const IDENTIFIER_NAMESPACES: readonly IdentifierNamespace[] = [
  {
    id: 'ic4r-locus',
    test: /\bic4r[-_ ]?osj\d{2}g\d+\b|\bosj\d{2}g\d+\b/,
    species: ['粳稻'],
    sources: ['ic4r'],
    intents: ['gene-detail'],
    note: 'IC4R 粳稻 locus 号（IC4R-OSJ01G000600）',
  },
  {
    id: 'ic4r-circrna',
    test: /\b\d{2}circ\d{5,}\b/,
    species: ['粳稻'],
    sources: ['ic4r'],
    intents: ['circrna'],
    note: 'IC4R circRNA 编号（01Circ058200）',
  },
  {
    id: 'wheat-traes',
    test: /\btraes[a-z]{2}\d[a-z]\d{2}g\d+\b/,
    species: ['小麦'],
    intents: ['gene-detail'],
    note: 'IWGSC 小麦基因号（TraesCS6B02G342500.1）',
  },
  {
    id: 'wheat-wec',
    test: /\bwec_[a-z0-9_]+\b/,
    species: ['小麦'],
    sources: ['wheatomics'],
    intents: ['variant'],
    note: 'WheatOmics 变异数据集名（WEC_filtered_SNPs）',
  },
  {
    id: 'maize-zm',
    test: /\bzm00001[a-z0-9]+\b/,
    species: ['玉米'],
    intents: ['gene-detail'],
    note: 'B73 玉米 gene model 号（Zm00001eb000010）',
  },
  {
    id: 'arabidopsis-agi',
    test: /\bat[1-5]g\d{5}\b/,
    species: ['拟南芥'],
    intents: ['gene-detail'],
    note: 'TAIR AGI 号（AT1G01010）',
  },
  {
    id: 'rice-msu',
    test: /\bloc_os\d{2}g\d+\b|\bos\d{2}g\d{5,}\b/,
    species: ['水稻'],
    intents: ['gene-detail'],
    note: 'MSU/RAP 水稻 locus 号（Os02g0115900）',
  },
  {
    id: 'strawberry-gene',
    test: /\bfveschr[0-9a-z._]+\b/,
    species: ['草莓'],
    intents: ['gene-detail'],
    note: '草莓 Fves 基因号（FvesChr3G00279070.1）',
  },
  {
    id: 'uniprot-accession',
    test: /\b(?:[opq][0-9][a-z0-9]{3}[0-9]|[a-nr-z][0-9](?:[a-z][a-z0-9]{2}[0-9]){1,2})\b/,
    sources: ['uniprot'],
    intents: ['gene-detail'],
    note: 'UniProt accession（P17839）',
  },
  {
    id: 'pfam',
    test: /\bpf\d{5}\b/,
    sources: ['interpro'],
    intents: ['annotation'],
    note: 'Pfam 家族号（PF00319）',
  },
  {
    id: 'panther-family',
    test: /\bpthr\d{5}\b/,
    sources: ['panther'],
    intents: ['annotation'],
    note: 'PANTHER 家族号（PTHR31989）',
  },
  {
    id: 'go-term',
    test: /\bgo:\d{7}\b/,
    sources: ['quickgo'],
    intents: ['annotation'],
    note: 'GO 术语号（GO:0003677）',
  },
  {
    id: 'jaspar-matrix',
    test: /\bma\d{4}\.\d\b/,
    sources: ['jaspar'],
    intents: ['tf'],
    note: 'JASPAR matrix id（MA0005.3）',
  },
  {
    id: 'gxa-experiment',
    test: /\be-mtab-\d+\b/,
    sources: ['gxa'],
    intents: ['expression', 'sample'],
    note: 'ArrayExpress/Expression Atlas 实验号（E-MTAB-2137）',
  },
  {
    id: 'plantcyc-pathway',
    test: /\bpwy-[a-z0-9]+\b/,
    sources: ['plantcyc'],
    intents: ['catalog'],
    note: 'PlantCyc 通路号（PWY-6554）',
  },
  {
    id: 'reactome-pathway',
    test: /\br-[a-z]{3}-\d+\b/,
    sources: ['plantreactome'],
    intents: ['catalog'],
    note: 'Plant Reactome 通路号（R-OSA-8933811）',
  },
  {
    id: 'doi',
    test: /\b10\.\d{4,9}\/[^\s]+/,
    sources: ['europepmc'],
    intents: ['literature'],
    note: 'DOI（10.1038/ng.740）',
  },
  {
    id: 'pmid',
    test: /pmid\s*:?\s*\d{6,}|\bpmid\s*\d{6,}/,
    sources: ['europepmc'],
    intents: ['literature'],
    note: 'PubMed ID（PMID 21186353）',
  },
  {
    id: 'gwh-sample',
    test: /\bsam[a-z]\d{5,}\b/,
    sources: ['gwh'],
    intents: ['sample'],
    note: 'GWH 样本/组装号（SAMC012933）',
  },
  {
    id: 'taxid-3702',
    test: /\b3702\b/,
    species: ['拟南芥'],
    intents: ['taxonomy'],
    note: 'NCBI taxid 3702（Arabidopsis thaliana）',
  },
  {
    id: 'taxid-39947',
    test: /\b39947\b/,
    species: ['水稻'],
    intents: ['taxonomy'],
    note: 'NCBI taxid 39947（Oryza sativa Japonica Group）',
  },
  {
    id: 'taxid-4577',
    test: /\b4577\b/,
    species: ['玉米'],
    intents: ['taxonomy'],
    note: 'NCBI taxid 4577（Zea mays）',
  },
  {
    id: 'orthodb-og',
    test: /(^|\s)og\s*\d+at\d+/,
    sources: ['orthodb'],
    intents: ['orthogroup'],
    note: 'OrthoDB 直系同源组号（OG 1000254at33090）',
  },
  {
    id: 'planteome-po',
    test: /\bpo:\d{7}\b/,
    sources: ['planteome'],
    intents: ['annotation'],
    note: 'Plant Ontology 术语号（PO:0009012）',
  },
  {
    id: 'planteome-to',
    test: /\bto:\d{7}\b/,
    sources: ['planteome'],
    intents: ['annotation'],
    note: 'Plant Trait Ontology 术语号（TO:0000069）',
  },
  {
    // PDB 条目号是 4 位「数字+字母数字」；排除纯 4 位数字（年份/坐标），否则 2026、1135 都会误撞。
    id: 'pdb-entry',
    test: /\b(?!\d{4}\b)[0-9][a-z0-9]{3}\b/,
    sources: ['pdbe'],
    intents: ['annotation'],
    note: 'PDB 条目号（1rwt / 4hhb）',
  },
  {
    id: 'agi-token',
    test: /(^|[^a-z0-9])agi([^a-z0-9]|$)/,
    species: ['拟南芥'],
    intents: ['gene-detail'],
    note: 'AGI（Arabidopsis Gene Identifier）这个词本身说明是拟南芥编号体系',
  },
  {
    id: 'aracyc',
    test: /(^|\s)aracyc(\s|$)/,
    species: ['拟南芥'],
    sources: ['plantcyc'],
    intents: ['catalog'],
    note: 'AraCyc 是 PlantCyc 的拟南芥子库，库名自带物种',
  },
  {
    id: 'oryzacyc',
    test: /(^|\s)oryzacyc(\s|$)/,
    species: ['水稻'],
    sources: ['plantcyc'],
    intents: ['catalog'],
    note: 'Oryzacyc 是 PlantCyc 的水稻子库，库名自带物种',
  },
  {
    id: 'icg-gene',
    test: /\bicg\d{3,}-[0-9a-z-]+\b/,
    species: ['玉米'],
    sources: ['icg'],
    intents: ['reference-gene'],
    note: 'ICG 内参基因号（ICG00256-1-EF1a）',
  },
  {
    /*
     * 小麦注释版本号（01G/02G/03G）。
     *
     * IWGSC 的 `TraesCS…01G…` / `…02G…` 是同一基因在不同注释版本里的编号，
     * 「把 03G 换成 02G」只可能是小麦的基因版本换算（WheatOmics 的 gene_version 表）。
     * 只给物种 + 该源 + id-convert 意图；没写 species 时它也是物种证据。
     * 不匹配裸 `2g/3g`（网络代际等），必须带前导 0 的词边界。
     */
    id: 'wheat-gene-version',
    test: /(^|[^a-z0-9])0[1-9]g([^a-z0-9]|$)/,
    species: ['小麦'],
    sources: ['wheatomics'],
    intents: ['id-convert'],
    note: 'IWGSC 注释版本号（01G/02G/03G）',
  },
  {
    /*
     * AlphaFold 模型号 `AF-<UniProt accession>-F1`。
     *
     * 只给源与记录类型，**不给物种**：模型号里的 accession 属于哪个物种是数据事实，
     * 不能由编号外观推断（同一条 accession 也可能有多个物种的同源模型）。
     * 只登记独有源 alphafold；UniProt accession 本身另有命名空间。
     */
    id: 'alphafold-model',
    test: /\baf-[opq][0-9][a-z0-9]{3}[0-9]-f\d+\b|\baf-[a-nr-z][0-9](?:[a-z][a-z0-9]{2}[0-9]){1,2}-f\d+\b/,
    sources: ['alphafold'],
    intents: ['annotation'],
    note: 'AlphaFold 模型 ID（AF-P17839-F1）',
  },
  {
    /*
     * NCBI BLAST 的 RID（`G9SNMXRK016`）。
     *
     * 必须以 `RID` 字样为锚：裸的 10–12 位大写串会撞上各种编号/哈希，
     * 而 RID 的语义就是「这次远端作业的句柄」，指向 BLAST 状态/结果三件套。
     */
    id: 'ncbiblast-rid',
    test: /(^|[^a-z0-9])rid\s*[:：]?\s*[a-z0-9]{8,16}\b/i,
    sources: ['ncbiblast'],
    intents: ['homolog'],
    note: 'NCBI BLAST RID（RID G9SNMXRK016）',
  },
];

/**
 * 在原文里认出命中的编号命名空间。
 *
 * 返回**去重后的物种/源/意图**，调用方各自并入自己的识别结果；不在这里做任何
 * 覆盖判定——那由 `selectCandidates` 的物种门/意图门统一判，避免两套规则打架。
 */
export function detectIdentifierNamespaces(raw: string): {
  species: string[];
  sources: string[];
  intents: IntentId[];
} {
  const text = raw.toLowerCase();
  const species: string[] = [];
  const sources: string[] = [];
  const intents: IntentId[] = [];
  for (const entry of IDENTIFIER_NAMESPACES) {
    if (!entry.test.test(text)) continue;
    for (const sp of entry.species ?? []) if (!species.includes(sp)) species.push(sp);
    for (const id of entry.sources ?? []) if (!sources.includes(id)) sources.push(id);
    for (const id of entry.intents ?? []) if (!intents.includes(id)) intents.push(id);
  }
  return { species, sources, intents };
}

/**
 * 只服务一个物种的源：点了它的名，就等于给了物种。
 *
 * 为什么需要这层（2026-11-25）：源名里常常**含有**物种词，`stripSourceNames` 必须把它们
 * 摘掉（否则 `WheatOmics 查玉米` 会被读成"小麦+玉米"）。但摘掉之后，`WheatPanRef 的 6B
 * 参考 FASTA` 就丢了唯一的物种线索（`wheat`），按物种覆盖的源整段不召回。
 *
 * 判据是硬的、可从目录核对：该源**所有**工具声明的 `speciesScope` 只落在一个物种上。
 * 只在问题**没写物种**时兜底（写了就以用户为准），所以它不会覆盖用户的显式说法。
 * 不登记多物种源（jaspar 4 种、phytozome 8 种、kewpaftol 6 种…）——那种源名不构成物种证据。
 *
 * `ic4r` 记「水稻」而不是「粳稻」：它的 scope 就是「水稻」，记粳稻属于替用户升级精度。
 */
export const SOURCE_ONLY_SPECIES: Readonly<Record<string, string>> = {
  wheatomics: '小麦',
  wheatpanref: '小麦',
  ic4r: '水稻',
  scod: '甘蔗',
  maizegdb: '玉米',
  icg: '玉米',
  strawberry: '草莓',
  thalemine: '拟南芥',
  aragwas: '拟南芥',
  onekg: '拟南芥',
  gxa: '小麦',
};

/** 从「问题点名的源」推出物种；只对 `SOURCE_ONLY_SPECIES` 里的源成立。 */
export function inferSpeciesFromSources(sources: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of sources) {
    const sp = SOURCE_ONLY_SPECIES[id];
    if (sp && !out.includes(sp)) out.push(sp);
  }
  return out;
}

/**
 * 一个物种能满足哪些 `speciesScope` 写法。
 * 目录里的 scope 是"覆盖口径"，不是物种名，必须显式映射，否则会静默漏召回。
 */
const SPECIES_SATISFIES: Readonly<Record<string, readonly string[]>> = {
  水稻: ['水稻'],
  // 粳稻满足"水稻"（IC4R 就是粳稻单物种、gramene 的 Oryza sativa 也含粳稻），
  // 籼稻**不满足**"水稻"——它是另一个亚种，合并进水稻会产生"看起来合规的错答"。
  粳稻: ['水稻'],
  籼稻: ['籼稻'],
  // 小麦同时承接两种口径：「小麦族」= 小麦族整族（WheatOmics 的覆盖口径），
  // 「小麦」= 仅普通小麦 Triticum aestivum 单物种（Ensembl Plants 实测口径）。
  // 两者不能合并：把单物种源写成"小麦族"是夸大覆盖，把整族源写成"小麦"会漏召回。
  小麦: ['小麦族', '小麦'],
  // 节节麦是小麦族的一员（WheatOmics 覆盖 Triticum/Aegilops），只承接「小麦族」这一种口径。
  节节麦: ['小麦族'],
  玉米: ['玉米'],
  高粱: ['高粱'],
  燕麦: ['燕麦'],
  大麦: ['大麦'],
  拟南芥: ['拟南芥'],
  草莓: ['草莓', '草莓及相关病原', '草莓属（Fragaria）', '草莓属'],
  灰霉: ['草莓及相关病原'],
  蒲公英: ['蒲公英'],
  油菜: ['油菜'],
  甘蔗: ['甘蔗'],
  // 已知但不覆盖：声明为空数组，表示"任何 scope 都不接"。
  // 不能省成 undefined——省了会被读成"没登记"，与"登记为不覆盖"混为一谈。
  芹菜: ['芹菜'],
  大豆: ['大豆'],
  番茄: ['番茄'],
  毛果杨: ['毛果杨'],
  人类: [],
};

export interface ToolCapability {
  readonly tool: string;
  readonly sourceId: string;
  readonly intents: readonly IntentId[];
  readonly speciesScope: {
    readonly query?: readonly string[];
    readonly target?: readonly string[];
  };
  /**
   * 意图级"明确不做"。
   *
   * 必须是**结构化**的：`blocks` 明确列出被挡住的意图，而不是靠规则文本里出现
   * "检索/区间"这类词去猜——猜法会漏（换种说法就失效）也会误伤（无关意图被牵连）。
   *
   * `when` 再限定"只有问题确实在问这种模式时才挡"：否则「按基因 ID 取序列」
   * 会被「按区间取序列」的禁令误杀（审查 RETR-04 反例）。
   */
  readonly hardExcludes?: ReadonlyArray<{
    readonly rule: string;
    readonly blocks: readonly IntentId[];
    readonly when?: RegExp;
  }>;
  readonly blindSpots: readonly string[];
  /**
   * 该工具是否**必须**拿到一个精确编号才能作答。
   *
   * `any-by-id` 是**源级**策略，但同一个源里可能同时有关键词检索工具与按 ID 取记录工具
   * （Europe PMC 的 `europepmc_search` vs `europepmc_record`、BLAST 的 `submit` vs
   * `status/results`）。源级一个策略会把"关键词检索"误判成"没给 ID 就不能答"，
   * 于是 Europe PMC 的关键词题在意图/源都识别正确时仍然 0 候选（审计 §7）。
   * 缺省 true（= 旧行为）；只有真正接受关键词/序列输入的工具登记 false。
   */
  readonly identifierRequired?: boolean;
  /**
   * 关键词/序列型工具的**输入形态**：问题里必须出现这类内容才算它的输入。
   *
   * `identifierRequired: false` 只说明"不要求编号"，不说明"任何问题都能答"：
   * BLAST 提交需要一条序列/accession，没有序列时它不是候选（否则
   * 「水稻基因对应小麦哪个同源」会被一个"提交 BLAST"的工具顶上，方向门也就失效了）。
   * 未登记 = 接受任意关键词（文献检索、study 检索）。
   */
  readonly inputHint?: RegExp;
  /**
   * 步骤契约（方案 ②）：role / consumes / produces。
   *
   * 数据登记在 `step-contracts.ts`，这里由 `BASE_TOOL_CAPABILITIES` 装配时挂上；
   * 拆开是为了让 54 条契约能一眼看完、且新增工具漏登记时能在模块加载时直接报错。
   */
  readonly step: StepContract;
}

const WHEAT_BLIND = ['只覆盖小麦族（Triticum/Aegilops），不代表网站全部模块已接入'];
const GXA_BLIND = [
  '只实测小麦（Triticum aestivum）18 个实验；不按 GXA 4,562 个目录实验声称其他物种覆盖',
  'GXA 目录的 species 查询参数被上游忽略，本仓本地过滤；首次调用要拉 2.6 MB 目录',
  '只给表达实验/矩阵/分组，不做差异表达、共表达、变异或基因查询',
];
const WHEATPANREF_BLIND = [
  '39 个基因 ID 基因组与 41 个坐标组装不是同一个集合：基因 ID 映射不能推坐标转换，反之亦然',
  'ID 工具用 IWGSC_v1 这类名称，liftover 用 iwgsc_refseq_v1；两套命名不能互推',
];
const KEWPAFTOL_BLIND = [
  '只覆盖 release 4.0 的整树文件；current_release 是上游当前版本指针，换版后同名文件内容会变',
  'tip 标签是 Order_Family_Genus_Species_Sequence_ID，Sequence_ID 不是 taxon ID；基因 ID 是 Angiosperms353 泛物种基因概念，不是物种基因模型 ID',
  '只做目录/整树落盘摘要/许可与版本注释/两树 tip 重叠；无序列、比对、分歧时间、子树裁剪或 Newick 导出',
  '只实测六种作物（小麦/水稻/玉米/拟南芥/甘蔗/节节麦）在物种树里出现；不按 20,375 species 声称覆盖全部被子植物',
];
const PLANTREACTOME_BLIND = [
  '只有水稻是人工 curated；玉米/拟南芥/小麦等其余物种是 orthology 投影（isInferred=true、evidenceType=inferred by electronic annotation），不能当实验证据',
  'gene_id 反查只实测水稻 UniProt / RAP-DB / MSU / 基因名；玉米 Zm00001d…、拟南芥 AT…、小麦 TraesCS… 实测不被上游检索索引，其他物种只能用实体 stId',
  '物种数两套口径：release 页写 139，/data/species/all 实测 145；两个数字都记录，不合并成“145 个已覆盖物种”',
];
const JASPAR_BLIND = [
  'motif 是结合矩阵，不是调控关系；不做靶基因预测/序列扫描',
  '矩阵不带物种基因模型 ID，本仓不做隐式映射',
  '1,745 是含历史版本的植物组计数，不代表覆盖全部植物',
];
const ALPHAFOLD_BLIND = [
  'AlphaFold DB 是计算预测，不是 PDB 实验解析结构；没有 PDB ID、分辨率或实验方法',
  'pLDDT 是模型置信度，不是结构正确性；低置信区段不等于结构一定错',
  '只按 UniProt accession 查；没有 UniProt 条目的基因查不到，不等于该蛋白无结构；isoform 未实测可用',
  '只实测四个物种有预测（拟南芥/水稻/小麦/玉米）；不按上游参考蛋白质组规模声称覆盖全部植物',
  '不做结构叠合、比对、RMSD/TM-score 或结构域自动切分',
];
const QUICKGO_BLIND = [
  'GO 注释 ≠ 富集结果：只有「基因产物 × GO term × 证据码」，没有背景集、超几何/BH 或 p 值',
  'evidence code 原样保留并分列；IEA 是电子推断，不是实验证据；qualifier（NOT / contributes_to）不被过滤',
  'geneProductId 是 UniProt accession（可带 UniProtKB: 前缀），GO term 是 GO:xxxxxxx，taxon 是 NCBI taxid；不做隐式跨库映射',
  '物种覆盖不均：注释量按物种与 GOA 收录程度差异很大；0 条不等于该基因产物没有功能',
];
const GRAMENE_BLIND = ['实测物种只有 Oryza sativa / Indica Group，不声称覆盖禾本科'];
const BAR_BLIND = [
  'eFP 值是数据集内处理后信号（Absolute 模式按阈值缩放的归一化信号），不是 raw counts；API 不暴露 mode/归一化，跨数据集/物种不可直接比较',
  '物种覆盖不均：表达数据集目录实测 14 个物种，但检索层只按拟南芥/水稻/玉米/小麦承诺；rice 互作与 rice 定位是 JSON 端点，拟南芥互作/SUBA 定位走 AIV legacy CGI',
  'rice 互作只返回 total_hits/Num_species/Quality/pcc，没有证据类型/实验方法/文献字段；不能称实验验证或预测',
  'rice 定位只有 predicted_location 字段，没有实验/预测/同源分类，也不是 SUBA（SUBA 是拟南芥库）',
  '不返回 PDI（蛋白-DNA 互作）；不做跨物种标准化矩阵、差异表达或富集分析',
];

const INTERPRO_BLIND = [
  '参考数据集：只给 Pfam/InterPro 域模型 HMM，不返回任何物种的基因、蛋白、表达或变异数据；不按物种查询',
  '一次只取一个 Pfam accession；上游没有批量 HMM 打包出口，多家族要逐个调用',
  'HMM 正文在 structuredContent.hmm，不在正文；不跑 HMMER、不返回成员蛋白清单',
];
const ENSEMBL_BLIND = [
  '只覆盖已实测四物种（拟南芥/水稻/小麦/玉米）；该 REST 跨分区、也服务非植物对象，按物种白名单与响应侧 species 双重拦截',
  '基因 ID 分代次：玉米 B73 v4 旧编号（Zm00001d…）当前查无，且与"基因不存在"同形',
  '查无是 HTTP 400 而非 404，与参数错误同码；未知形态一律报错，不归空',
];
const IC4R_BLIND = ['仅粳稻单物种；文档为 2018 版；不支持按基因名或区间检索'];
const ICG_BLIND = ['实为物种目录（约 540 物种），仅实测玉米；不提供按名称搜索'];
const GWH_BLIND = ['按精确 ID 查，不提供物种或关键词检索；不保证该 ID 有记录'];
const STRAW_BLIND = ['表达仅已证实的草莓数据集；TF 仅 Fragaria；共线仅已证实装配'];
const ORTHODB_BLIND = [
  '只查询级：不提供整包下载/全库镜像；/v12/download/ 与 /v13/download/ 实测 403，不能写成“数据不存在”',
  'OG 是直系同源组，不等于 Pfam/InterPro 结构域家族，也不等于 MADS-box 这类基因家族',
  'OG ID 是 v10+ 的 <cluster>at<taxid>；v12/v13 不保证继承，EOG 旧编号不静默映射',
  '只核了小麦/水稻/玉米/拟南芥四种作物的 taxon_id；413 个 Viridiplantae 物种不是都已逐物种验证',
];
const EUROPEPMC_BLIND = [
  '只做检索/元数据：不下载 PDF、不返回全文，也不声称拿到全文；不做事实断言或元分析',
  'license/isOpenAccess 原样透传上游字段，不解释成可用/不可用；逐条许可不同（实测含 CC BY-NC-SA），不得写成整库 CC BY',
  '0 条 / 查无是 HTTP 200 + hitCount=0，不是 404；不写「该文献不存在」',
  'citedByCount 与 /citations 的 hitCount 可能因更新时刻不同而不等；两个都原样列出',
];
const PLANTCYC_BLIND = [
  '只查询级：不碰需要 license agreement form 的 Complete Databases 整库包，也不批量拉全部 581 个 database 文件',
  '目录 581 个 pathway 文件不等于 581 个物种；本仓只按拟南芥/水稻/玉米/小麦四个 database 承诺覆盖',
  '通路表只有 pathway→reaction→protein→gene 的 8 列，不含化合物；一行是一组元组，不是“一个基因一条记录”',
  'pathway ID / 基因 ID 是 Pathway Tools frame ID，不做 KEGG / Plant Reactome 的编号映射',
  'release 目录名 PMN17_December2025 与文件日期 20261021 不一致时都记录，不推断发布日期',
];
const ARAGWAS_BLIND = [
  '只覆盖拟南芥（Arabidopsis thaliana）：AGI 基因模型 + 公开表型 GWAS，不做跨物种 ID 映射',
  'GWAS 关联是统计关联，不是因果；score=-log10(p)，阈值按 study 各自算，overFDR/Bonferroni/Permutation 只是该 study 的标记',
  '不返回原始基因型/表型值/序列/表达矩阵；不下载整包 HDF5 或 KO 全量',
  '数据条目没有单独的数据许可（代码 MIT、2020 论文 CC BY 4.0）；只做查询级摘要、不再分发数据',
  '不存在的 study 是 404 通用 detail、不存在的 AGI 实测 500；都不能写成“该对象不存在”',
];

const THALEMINE_BLIND = [
  '只承诺拟南芥（Arabidopsis thaliana）；v35 Organism 里的 human/yeast 是互作实验宿主，不是基因覆盖',
  'v35 model 没有表达量 class（无 Expression/MicroArrayAtlas）；主页 “gene expression” 指向 BAR eFP，本源不返回表达量',
  '互作是 BioGRID/IntAct 策展条目（一行一条证据，含检测方法与 PubMed），不是 STRING 置信网络；不返回 PDI',
  'GeneRIF 是 NCBI 策展的一句话功能语句，不是表达量/表型；历史语句可能被后续工作修正',
  '许可 B 档：BAR 站点级 CC BY 4.0 + 逐数据集混合（TAIR/NCBI/InterPro 的 licence 字段为 null）；只做查询级，不整包下载',
];
const PLANTEOME_BLIND = [
  '本体术语（PO/TO/GO）与注释关联都不是表达量/表型测量值；不提供表达矩阵、TPM/FPKM 或差异表达',
  '术语父/子来自 topology 边；is_a/part_of 闭包不是直接父子；database_xref 是外部数据库 xref，不是 term↔term 等价映射',
  '官方 /api/* 每次只回 10 条、无 numFound/facet；总数与按物种计数走同一浏览器的 /solr/select（JSON 正文，text/plain）',
  '只逐项核了五个物种有注释数据（水稻/玉米/高粱/燕麦/大麦；facet 另见 Cenchrus americanus 19 条，未纳入清单），不按 125 taxa 声称覆盖全部植物',
  '不下载 OBO/OWL 整文件，不提供子树裁剪或本体文件导出',
];
const GPROFILER_BLIND = [
  '富集是统计结果，不是因果；p 值依赖基因列表、数据源、背景集与阈值；0 条显著不等于没有功能注释或没有富集',
  '默认只查 GO:BP；不传 sources 的上游默认是全部数据源（会带 KEGG/TRANSFAC 等底层源），本仓不允许空数组',
  'converted=None / ortholog_ensg=N/A 只表示本次未转换/未给出映射，不等于 ID 不存在或没有同源基因',
  '一个输入可对应多行（n_converted>1 / n_result>1），逐行保留、不替用户挑一个',
  '只做查询级：不下载 GMT/注释整包、不做全库镜像；g:Profiler 的条款不等于 KEGG/TRANSFAC 等底层源的商业再分发授权',
];

const PHYTOZOME_BLIND = [
  '只提供 JGI 文件目录与下载路径：不解析 GFF3、不返回基因记录/外显子坐标/序列本体，也不做区间查询',
  '自有 BioMart/PhytoMine 2026-11-23 停服（89,418 B 维护页，无恢复时间表）；不能把停服写成“端点不存在”',
  'genome_id 是 JGI phytozome_genome_id（如 323），不是 NCBI taxid；同物种多个组装有多个 ID',
  '文件状态不是有/无：BACKUP_COMPLETE 等需上游恢复；0 条目录命中不等于物种不存在',
  '只给单文件下载路径，不提供批量打包/全库镜像；数据使用状态按 JGI Data Policy，Use-Restriction 只给链接',
];

const PANTHER_BLIND = [
  '官网 HTML 是 Cloudflare 403（Chrome/curl/Googlebot 三种 UA 都 403），不是缺 UA；REST /services/oai/pantherdb/* 与静态 data.pantherdb.org 可达',
  'PANTHER 家族是 HMM + 系统发育树的进化分类，不是实验验证的基因家族',
  'GO 证据码按 PAINT 方法统一标 IBA；家族注释缓存文件不逐行给证据码，不能写成实验验证',
  '数据层许可未核实；只按本地研究用途缓存、不再分发，不声称已获再分发许可',
];

const PDBE_BLIND = [
  'PDBe 是实验解析结构；AlphaFold 是计算预测。两库按 UniProt accession 可以对上，但不能互相替代',
  '检索的 numFound 按实体（链）计数；本仓按 pdb_id 分组，条目数取 group.ngroups，两个数不混用',
  '分辨率不写入时是上游没有值（NMR/部分 cryo-EM），不是 0；R-free 低不等于结构一定正确',
  'best_structures 的 coverage 是该链覆盖 UniProt 序列的比例，不是结构质量或置信度',
  '只做查询级，不下载 PDB/mmCIF 坐标文件；不做结构叠合、比对、RMSD/TM-score',
];
const NCBIBLAST_BLIND = [
  'BLAST 是计算服务不是数据库；「含植物」取决于所选库的实际收录，不按 core_nt 规模声称覆盖全部植物',
  '相似性命中 ≠ 直系/旁系同源判定，也不是 OrthoDB 的 curated OG；E 值/一致性原样来自上游',
  '异步任务：提交后要等 RTOE；NCBI 要求同一 RID 轮询 ≥60 秒、请求间隔 ≥10 秒，工具不自动轮询',
  'RID 结果只保留有限时间，过期后 Status=UNKNOWN（不等于没有命中）；>100 次/24h 会进慢队列或被封',
  '不下载数据库、不返回受试序列、不做批量提交',
];

const MAIZEGDB_BLIND = [
  '主站 /api / MaizeMine / qTeller 均 Cloudflare 403；本仓只走官方静态批量面 download.maizegdb.org，不绕过、不猜 API',
  '表达是 B73 v4 的 Walley et al. 2016 数据集（FPKM），不是 v5 自产；FPKM 不是 raw counts/TPM',
  'v5 gene 经 locus 名映射到 v4；一个 locus 多个 v4 基因时列候选，不自动合并/平均',
  'locus 是 MaizeGDB 的关联单位（数字或 symbol），不是跨库通用基因 ID；同 locus 可有多个 gene model',
  '只提供结构/位置、locus、表达；不提供序列、变异、表型、蛋白结构或 qTeller 网页抓取',
  '许可 terms/data policy 页 403、未核实；缓存仅本地研究用途、不再分发',
];
const ONEKG_BLIND = [
  '只覆盖拟南芥（Arabidopsis thaliana）单物种；不按 1001G 的 1,135 个 accession 或 10.7M 位点声称覆盖其他物种',
  '本地索引只含 imputed SNP 矩阵（0/1 二值），不含 REF/ALT 碱基、indel/SV、表达量或表型',
  '按基因查变异依赖 Ensembl Plants release 57 的 TAIR10 GFF3 坐标；1001G 矩阵本身没有基因注释',
  'MPI Data Usage Policy 要求未经 MPI 许可不得再分发/重打包；只本地研究使用，不做镜像/转售/随仓库分发',
  '与 AraGWAS 同属拟南芥群体遗传，不是互相独立的证据',
];

/** 123 个源工具的基础登记（33 源；每个工具至少 1 个意图）。步骤契约在 step-contracts.ts。 */
const BASE_TOOL_CAPABILITIES: readonly Omit<ToolCapability, 'step'>[] = [
  // ---- wheatomics（小麦族）----
  { tool: 'wheatomics_search_known_genes', sourceId: 'wheatomics', intents: ['gene-search'], speciesScope: { query: ['小麦族'] }, blindSpots: WHEAT_BLIND },
  { tool: 'wheatomics_gene_detail', sourceId: 'wheatomics', intents: ['gene-detail'], speciesScope: { query: ['小麦族'] }, blindSpots: WHEAT_BLIND },
  { tool: 'wheatomics_expression_projects', sourceId: 'wheatomics', intents: ['expression', 'catalog'], speciesScope: { query: ['小麦族'] }, blindSpots: WHEAT_BLIND },
  { tool: 'wheatomics_expression_query', sourceId: 'wheatomics', intents: ['expression'], speciesScope: { query: ['小麦族'] }, blindSpots: [...WHEAT_BLIND, '表达值单位随项目而定，跨项目不可直接比大小'] },
  { tool: 'wheatomics_search_papers', sourceId: 'wheatomics', intents: ['literature'], speciesScope: { query: ['小麦族'] }, blindSpots: ['只收小麦族文献，不是 PubMed 全量'] },
  { tool: 'wheatomics_convert_gene_ids', sourceId: 'wheatomics', intents: ['id-convert'], speciesScope: { query: ['小麦族'] }, blindSpots: WHEAT_BLIND },
  {
    tool: 'wheatomics_cross_species_homologs',
    sourceId: 'wheatomics',
    intents: ['homolog'],
    speciesScope: { query: ['小麦族'], target: ['水稻', '拟南芥'] },
    blindSpots: ['目标域只有水稻与拟南芥，不含玉米', '不区分直系/旁系同源（上游无该字段）'],
  },
  {
    tool: 'wheatomics_orthofinder_lookup',
    sourceId: 'wheatomics',
    intents: ['orthogroup'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: [
      '106 装配 ≠ 每 OG 覆盖 106 物种；物种计数是该组实际覆盖',
      '无 ortholog/paralog 分类字段；members 每键基因数不代表直系/旁系判定',
      'neighborhood 只给 ±5 邻居，不是全基因组锚点表；不补 P-05',
    ],
  },
  { tool: 'wheatomics_variant_datasets', sourceId: 'wheatomics', intents: ['variant', 'catalog'], speciesScope: { query: ['小麦族'] }, blindSpots: ['genome_concordant 未知的数据集，0 条结果不可解读为"无变异"'] },
  {
    tool: 'wheatomics_variant_query',
    sourceId: 'wheatomics',
    intents: ['variant'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: ['total=0 不等于该区间没有变异', '等端点区间（start==end）本地拒绝', '不支持按变异 ID 查'],
  },
  { tool: 'wheatomics_gene_annotation', sourceId: 'wheatomics', intents: ['annotation'], speciesScope: { query: ['小麦族'] }, blindSpots: [...WHEAT_BLIND, '坐标字段是 Mb 浮点，不是 bp'] },
  {
    tool: 'wheatomics_sequence',
    sourceId: 'wheatomics',
    intents: ['sequence'],
    speciesScope: { query: ['小麦族'] },
    hardExcludes: [{ rule: '按基因组区间取序列', blocks: ['sequence'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i }],
    blindSpots: ['只支持按基因 ID 取序列', '上游可能重复返回同名序列，已去重并注明'],
  },
  {
    tool: 'wheatomics_synteny',
    sourceId: 'wheatomics',
    intents: ['synteny'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: [
      '只覆盖默认表 CSsymaptbl（IWGSC RefSeq v1.1 / 01G 编号）；02G 单基因在该表查不到（实测），不是必须用区间',
      '坐标为 Mb（上游 start_mb/end_mb），不是 bp',
      '共线不等于同源或功能等价；0 条只表示该表本次无记录',
    ],
  },
  {
    tool: 'wheatomics_ppi',
    sourceId: 'wheatomics',
    intents: ['interaction'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: [
      '只给上游已有的 PPI 边；不推断方向、不把同源关系当互作',
      'PPI_poppin（水稻网络转移）与 PPI_result（CF-MS 复合物图）收录范围不同；0 条不等于没有互作',
    ],
  },
  {
    tool: 'wheatomics_regulatory',
    sourceId: 'wheatomics',
    intents: ['tf'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: ['只给调控区汇总（motif 命中数/最小 p 值），不展开逐条 motif 命中', '坐标字段是上游 0-based 命名'],
  },
  {
    tool: 'wheatomics_enrichment',
    sourceId: 'wheatomics',
    intents: ['enrichment'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: [
      '需要一组基因（1–50 个），不是单基因注释查询；也不做表达或变异富集',
      'GO 实测约 23.5–26.0 s（POST 单次，不自动重试）；0 条显著不等于没有功能富集',
    ],
  },

  // ---- string（蛋白互作；实测拟南芥 + 水稻）----
  {
    tool: 'string_resolve_ids',
    sourceId: 'string',
    intents: ['id-convert', 'gene-detail'],
    speciesScope: { query: ['水稻', '拟南芥'] },
    hardExcludes: [{ rule: '按基因名/性状检索', blocks: ['gene-search'], when: /按基因名|按基因名称|按名称|按性状|模糊/ }],
    blindSpots: ['只把标识符解析成 STRING ID，不做注释或表达查询', '不传 species 时上游会跨物种乱解析，本工具强制要求 species'],
  },
  {
    tool: 'string_interaction_partners',
    sourceId: 'string',
    intents: ['interaction'],
    speciesScope: { query: ['水稻', '拟南芥'] },
    blindSpots: [
      '只给"实验或预测的蛋白互作伙伴"；**不含**同源家族成员、通路上下游方向、共表达关系与转录因子调控',
      'score 缺失显示"未提供"，不倒成 0',
      '不接 /api/json/interactions（只处理单标识符单物种）',
    ],
  },

  // ---- strawberry（草莓及相关病原）----
  // 目录工具列的就是各装配的基因组大小/组装级别，`assembly` 是它真实能答的口径。
  { tool: 'strawberry_catalog', sourceId: 'strawberry', intents: ['catalog', 'assembly'], speciesScope: { query: ['草莓及相关病原'] }, blindSpots: STRAW_BLIND },
  { tool: 'strawberry_gene_lookup', sourceId: 'strawberry', intents: ['gene-detail'], speciesScope: { query: ['草莓及相关病原'] }, hardExcludes: [{ rule: '模糊搜索', blocks: ['gene-search', 'catalog'], when: /模糊/ }], blindSpots: ['按精确 geneId 查，不做模糊搜索'] },
  { tool: 'strawberry_expression', sourceId: 'strawberry', intents: ['expression'], speciesScope: { query: ['草莓'] }, blindSpots: STRAW_BLIND },
  { tool: 'strawberry_synteny', sourceId: 'strawberry', intents: ['synteny'], speciesScope: { query: ['草莓'] }, blindSpots: ['共线不等于同源；仅已证实装配'] },
  { tool: 'strawberry_tf_members', sourceId: 'strawberry', intents: ['tf'], speciesScope: { query: ['草莓属（Fragaria）'] }, blindSpots: ['TF 成员仅覆盖 Fragaria'] },

  // ---- gwh（按精确 ID）----
  { tool: 'gwh_assembly_lookup', sourceId: 'gwh', intents: ['assembly'], speciesScope: { query: ['不限物种（按精确 ID）'] }, hardExcludes: [
      { rule: '按物种/关键词检索', blocks: ['gene-search', 'catalog'], when: /按物种|按关键词|关键词|搜索|检索|按名称/ },
      { rule: '按基因区间检索', blocks: ['variant', 'annotation'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i },
    ], blindSpots: GWH_BLIND },
  { tool: 'gwh_project_sample_lookup', sourceId: 'gwh', intents: ['sample'], speciesScope: { query: ['不限物种（按精确 ID）'] }, hardExcludes: [
      { rule: '按物种/关键词检索', blocks: ['gene-search', 'catalog'], when: /按物种|按关键词|关键词|搜索|检索|按名称/ },
      { rule: '按基因区间检索', blocks: ['variant', 'annotation'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i },
    ], blindSpots: GWH_BLIND },

  // ---- icg（示例非承诺：仅实测玉米）----
  { tool: 'icg_lookup', sourceId: 'icg', intents: ['reference-gene'], speciesScope: { query: ['玉米'] }, hardExcludes: [{ rule: '按基因名/性状检索', blocks: ['gene-search', 'gene-detail', 'catalog'], when: /按基因名|按基因名称|按名称|按性状|模糊/ }], blindSpots: [...ICG_BLIND, '不作通用推荐'] },
  { tool: 'icg_species_list', sourceId: 'icg', intents: ['catalog'], speciesScope: { query: ['玉米'] }, hardExcludes: [{ rule: '按基因名/性状检索', blocks: ['gene-search', 'gene-detail', 'catalog'], when: /按基因名|按基因名称|按名称|按性状|模糊/ }], blindSpots: ICG_BLIND },

  // ---- ic4r（粳稻）----
  { tool: 'ic4r_gene', sourceId: 'ic4r', intents: ['gene-detail'], speciesScope: { query: ['水稻'] }, hardExcludes: [
      { rule: '按基因名检索', blocks: ['gene-search'], when: /按基因名|按基因名称|按名称|按性状|模糊/ },
      { rule: '按基因组区间检索', blocks: ['variant', 'annotation', 'sequence'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i },
    ], blindSpots: IC4R_BLIND },
  { tool: 'ic4r_annotation', sourceId: 'ic4r', intents: ['annotation'], speciesScope: { query: ['水稻'] }, hardExcludes: [
      { rule: '按基因名检索', blocks: ['gene-search'], when: /按基因名|按基因名称|按名称|按性状|模糊/ },
      { rule: '按基因组区间检索', blocks: ['variant', 'annotation', 'sequence'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i },
    ], blindSpots: IC4R_BLIND },
  { tool: 'ic4r_circrna', sourceId: 'ic4r', intents: ['circrna'], speciesScope: { query: ['水稻'] }, hardExcludes: [
      { rule: '按基因名检索', blocks: ['gene-search'], when: /按基因名|按基因名称|按名称|按性状|模糊/ },
      { rule: '按基因组区间检索', blocks: ['variant', 'annotation', 'sequence'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i },
    ], blindSpots: IC4R_BLIND },
  { tool: 'ic4r_lncrna', sourceId: 'ic4r', intents: ['lncrna'], speciesScope: { query: ['水稻'] }, hardExcludes: [
      { rule: '按基因名检索', blocks: ['gene-search'], when: /按基因名|按基因名称|按名称|按性状|模糊/ },
      { rule: '按基因组区间检索', blocks: ['variant', 'annotation', 'sequence'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i },
    ], blindSpots: IC4R_BLIND },
  { tool: 'ic4r_id_convert', sourceId: 'ic4r', intents: ['id-convert'], speciesScope: { query: ['水稻'] }, hardExcludes: [
      { rule: '按基因名检索', blocks: ['gene-search'], when: /按基因名|按基因名称|按名称|按性状|模糊/ },
      { rule: '按基因组区间检索', blocks: ['variant', 'annotation', 'sequence'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i },
    ], blindSpots: [...IC4R_BLIND, 'ID 映射只承诺已测方向（IC4R locus → MSU/RAP-DB）'] },
  { tool: 'ic4r_gene_list', sourceId: 'ic4r', intents: ['gene-search', 'catalog'], speciesScope: { query: ['水稻'] }, hardExcludes: [
      { rule: '按基因名检索', blocks: ['gene-search'], when: /按基因名|按基因名称|按名称|按性状|模糊/ },
      { rule: '按基因组区间检索', blocks: ['variant', 'annotation', 'sequence'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i },
    ], blindSpots: [...IC4R_BLIND, '按染色体分页列 locus，不是按名称搜索'] },

  { tool: 'ic4r_bulk_download', sourceId: 'ic4r', intents: ['sequence', 'annotation', 'download'], speciesScope: { query: ['水稻'] }, blindSpots: [
      ...IC4R_BLIND,
      '整文件下载到本地缓存，正文只回 manifest，不把序列放进上下文；需要本地读取落盘文件',
      '只提供官方整文件（蛋白 / GFF / CDS），不是按基因或区间检索',
    ] },

  // ---- scod（甘蔗，T2 实测两端点）----
  // 目录工具列的就是各基因组的组装信息（genome_id → 物种/基因组名），`assembly` 是它真实能答的口径。
  { tool: 'scod_genome_list', sourceId: 'scod', intents: ['catalog', 'assembly'], speciesScope: { query: ['甘蔗'] }, blindSpots: ['只覆盖甘蔗（Saccharum spontaneum）及相关材料，不是主粮'] },
  {
    tool: 'scod_gene_region',
    sourceId: 'scod',
    intents: ['gene-search'],
    speciesScope: { query: ['甘蔗'] },
    blindSpots: ['区间要覆盖整个基因才返回；0 条不等于该位置没有基因', '本地限制 length ≤ 50'],
  },

  // ---- gramene（实测水稻）----
  { tool: 'gramene_search', sourceId: 'gramene', intents: ['gene-search'], speciesScope: { query: ['水稻', '籼稻'] }, hardExcludes: [{ rule: '按字段精确过滤', blocks: ['variant'], when: /按字段|精确过滤|字段过滤/ }], blindSpots: GRAMENE_BLIND },
  { tool: 'gramene_gene', sourceId: 'gramene', intents: ['gene-detail'], speciesScope: { query: ['水稻', '籼稻'] }, hardExcludes: [{ rule: '按字段精确过滤', blocks: ['variant'], when: /按字段|精确过滤|字段过滤/ }], blindSpots: GRAMENE_BLIND },
  { tool: 'gramene_expression', sourceId: 'gramene', intents: ['expression'], speciesScope: { query: ['水稻', '籼稻'] }, hardExcludes: [{ rule: '按字段精确过滤', blocks: ['variant'], when: /按字段|精确过滤|字段过滤/ }], blindSpots: GRAMENE_BLIND },
  { tool: 'gramene_taxonomy', sourceId: 'gramene', intents: ['taxonomy'], speciesScope: { query: ['水稻', '籼稻'] }, hardExcludes: [{ rule: '按字段精确过滤', blocks: ['variant'], when: /按字段|精确过滤|字段过滤/ }], blindSpots: GRAMENE_BLIND },

  // ---- ensemblplants（实测四物种：拟南芥/水稻/小麦/玉米）----
  {
    tool: 'ensemblplants_lookup_gene',
    sourceId: 'ensemblplants',
    intents: ['gene-detail'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    blindSpots: [...ENSEMBL_BLIND, '按符号或基因 ID 精确查单个基因，不做模糊/批量搜索，也不返回序列或外链 ID'],
  },
  {
    tool: 'ensemblplants_sequence',
    sourceId: 'ensemblplants',
    intents: ['sequence'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    hardExcludes: [{ rule: '按基因组区间取序列', blocks: ['sequence'], when: /区间|interval|坐标|chr\w*\s*[:：]\s*\d+\s*[-–~]\s*\d+/i }],
    blindSpots: [
      ...ENSEMBL_BLIND,
      '只接 genomic（bp）与 protein（aa）；cdna/cds 未开放，不拼接多条转录本',
      '`expand_5prime` 仅 genomic（1–10000 bp），上游按链向把 5\' 侧放在返回序列头/尾，工具按 lookup 链向给 upstream 切片',
      '序列接口无 species 字段，转录本物种靠前置 lookup 核验，属已知残余风险',
    ],
  },
  {
    tool: 'ensemblplants_xrefs',
    sourceId: 'ensemblplants',
    intents: ['id-convert'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    blindSpots: [...ENSEMBL_BLIND, '映射接口既无物种也无组装字段，靠前置 lookup 核验；不按数据库过滤，不保证某库一定有条目'],
  },
  {
    tool: 'ensemblplants_homology',
    sourceId: 'ensemblplants',
    intents: ['homolog'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'], target: ['拟南芥', '小麦', '玉米'] },
    blindSpots: [
      ...ENSEMBL_BLIND,
      '跨物种目标已开放四物种白名单；同种 homoeologues 只能走 same_species=true（仅小麦）',
      '同种 homoeolog_one2one 上游不接受单独 type（实测 HTTP 400），需拉 type=all 整包后本地过滤',
      '正文每个目标物种最多 10 条，完整记录在 structuredContent',
      '不返回比对序列（align_seq 已裁剪），也不按基因符号查',
    ],
  },
  {
    tool: 'ensemblplants_reference_proteome',
    sourceId: 'ensemblplants',
    intents: ['sequence', 'assembly', 'download'],
    // 显式给 species+assembly 时可以取任何 Ensembl Plants 物种的整文件（工具说明里
    // 以 zea_mays 为例），所以玉米是有依据的覆盖口径，不是按目录规模声称全物种。
    speciesScope: { query: ['拟南芥', '水稻', '玉米'] },
    blindSpots: [
      ...ENSEMBL_BLIND,
      '参考蛋白整文件只覆盖 release 57 的拟南芥 TAIR10 与水稻 IRGSP-1.0 基线；其它物种要显式给 assembly，且没有条数基线',
      '只落盘整文件并返回 manifest，不把序列放进正文，也不按基因 ID 查单条序列',
    ],
  },
  // ---- interpro（参考数据集：域模型 HMM，不按物种覆盖）----
  {
    tool: 'interpro_get_hmm',
    sourceId: 'interpro',
    intents: ['annotation'],
    speciesScope: {},
    blindSpots: INTERPRO_BLIND,
  },

  // ---- uniprot（实测四物种；口径 2026-11-03 由 plantomics后端负责人定，检索负责人转达）----
  // 注意：`speciesScope` 用 `speciesSatisfies` 认得的**中文规范名**（同 ensemblplants），
  // 不要抄 `manifest.species` 里的拉丁串（Arabidopsis thaliana / …），否则正好造成"物种口径漂移"。
  // 不新增意图 id：按名找=gene-search、按 ID 取=gene-detail、注释=annotation；
  // **不声明 interaction**——互作只属 STRING（`test/interaction-intent.test.ts` 会拦）。
  {
    tool: 'uniprot_search_proteins',
    sourceId: 'uniprot',
    intents: ['gene-search'],
    speciesScope: { query: ['拟南芥', '小麦', '水稻', '玉米'] },
    blindSpots: ['只按蛋白名/基因名与关键词全文检索', '不按基因组区间、不按物种全库浏览', '命中数受上游分页限制'],
  },
  {
    tool: 'uniprot_get_entry',
    sourceId: 'uniprot',
    intents: ['gene-detail', 'annotation'],
    speciesScope: { query: ['拟南芥', '小麦', '水稻', '玉米'] },
    blindSpots: ['按 accession 精确取，不做模糊匹配', '注释以 UniProt 条目为准，不与源库注释合并'],
  },

  // ---- wheatpanref（小麦泛参考：39 基因组 ID / 41 组装坐标单跳 / 大文件下载）----
  {
    tool: 'wheatpanref_gene_id_convert',
    sourceId: 'wheatpanref',
    intents: ['id-convert'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: [
      ...WHEAT_BLIND,
      ...WHEATPANREF_BLIND,
      'not_found 只说明输入不在所选源基因组索引里，不是“基因不存在”；unmapped 时 panref_ids 仍可能非空',
      '单次名义 200 个 ID，但受 1536 B 请求证据预算限制（约 60 个小麦 ID/次），超了要拆批',
    ],
  },
  {
    tool: 'wheatpanref_liftover',
    sourceId: 'wheatpanref',
    intents: ['assembly'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: [
      ...WHEAT_BLIND,
      ...WHEATPANREF_BLIND,
      '只做 41 个组装 ↔ wheatpanref 的单跳坐标转换；两组装互转（如 v1→v2）不支持，Mt/Pt 不参与',
      '入参/返回 start/end 是 1-based closed，区间上限 1 Mb；mappings 不含输入子区间，不能计算输入覆盖率',
    ],
  },
  {
    tool: 'wheatpanref_bulk_download',
    sourceId: 'wheatpanref',
    intents: ['download', 'assembly'],
    speciesScope: { query: ['小麦族'] },
    blindSpots: [
      ...WHEAT_BLIND,
      '默认只下 GFF3（38.6 MB）；两个参考 FASTA（5.47/4.30 GB）需显式指定，不会自动整库下载',
      '只做文件获取与 MD5 核对，不解析文件内容（GFF3 不含基因组序列）',
      '站点未找到 licence/terms 声明；大流量下载前需先确认，本仓不把“未禁止”写成“允许”',
    ],
  },

  // ---- gxa（Expression Atlas：实验检索 / 矩阵 / assay 分组；只实测小麦）----
  {
    tool: 'gxa_list_experiments',
    sourceId: 'gxa',
    intents: ['catalog', 'expression'],
    speciesScope: { query: ['小麦'] },
    blindSpots: [
      ...GXA_BLIND,
      '列表的 numberOfAssays 不是重复数；重复要看 assay group 摘要（技术重复另注）',
      'include_groups=true 时每个命中实验多取一次详情；最多 12 个，其余标“未查”',
    ],
  },
  {
    tool: 'gxa_expression_matrix',
    sourceId: 'gxa',
    intents: ['expression', 'download'],
    speciesScope: { query: ['小麦'] },
    blindSpots: [
      ...GXA_BLIND,
      'raw_counts 是 sample-level；tpm/fpkm 是 assay-group 级（g1…g7），不是 per-sample',
      'raw counts 与 tpm/fpkm 可能不是同一套 ID（E-MTAB-2137：TGACv1 vs IWGSC 02G），不能直接按行对齐',
      '不计算表达量、不做标准化/批次校正/差异分析',
    ],
  },
  {
    tool: 'gxa_annotate_samples',
    sourceId: 'gxa',
    intents: ['sample', 'expression'],
    speciesScope: { query: ['小麦'] },
    blindSpots: [
      ...GXA_BLIND,
      '分组只采信 configuration.xml 的 assay_groups，不按 SDRF 因子值猜',
      '返回 assay→group/重复，不返回表达值；样本元数据只到组织/时期/技术重复',
    ],
  },

  // ---- kewpaftol（Kew Tree of Life / PAFTOL release 4.0；实测六种作物在物种树里出现）----
  {
    tool: 'kewpaftol_tree_list',
    sourceId: 'kewpaftol',
    // 不登记 catalog：`catalog` 是弱意图，宽物种覆盖会让「拟南芥 …有哪些互作伙伴」这类问题
    // 也多出一个 Kew 候选（test/interaction-intent 的独占性），而树目录并不是互作答案。
    intents: ['taxonomy', 'orthogroup'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥', '甘蔗', '小麦族'] },
    blindSpots: [
      ...KEWPAFTOL_BLIND,
      'keyword 只在本地文件名/gene_manifest 字段里做子串过滤，不是上游检索',
      '目录 Size 是 Apache 列表的 1K 取整值，不是 Content-Length',
    ],
  },
  {
    tool: 'kewpaftol_tree_get',
    sourceId: 'kewpaftol',
    intents: ['orthogroup', 'taxonomy'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥', '甘蔗', '小麦族'] },
    blindSpots: [
      ...KEWPAFTOL_BLIND,
      '树正文只落盘，不回正文；contains 只在 tip 标签里做本地子串匹配',
      '物种级 variant 只开放 main / support_values / wastral 三个文件',
    ],
  },
  {
    tool: 'kewpaftol_tree_annotate',
    sourceId: 'kewpaftol',
    intents: ['orthogroup', 'taxonomy'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥', '甘蔗', '小麦族'] },
    blindSpots: [
      ...KEWPAFTOL_BLIND,
      '只给 release/许可/署名/tip 标签/支持值口径；发布日期上游未声明，目录时间不是发布日期',
    ],
  },
  {
    tool: 'kewpaftol_tree_taxon_overlap',
    sourceId: 'kewpaftol',
    intents: ['orthogroup'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥', '甘蔗', '小麦族'] },
    blindSpots: [
      ...KEWPAFTOL_BLIND,
      '只按完整 tip 标签对齐，不做拓扑比较（RF/quartet），也不等于基因模型级对应',
    ],
  },
  // ---- plantreactome（第 15 源；水稻 curated + 玉米/拟南芥/小麦 projected）----
  {
    tool: 'plantreactome_species',
    sourceId: 'plantreactome',
    intents: ['taxonomy'],
    speciesScope: { query: ['水稻', '拟南芥', '玉米', '小麦'] },
    blindSpots: PLANTREACTOME_BLIND,
  },
  {
    tool: 'plantreactome_pathways',
    sourceId: 'plantreactome',
    intents: ['catalog'],
    speciesScope: { query: ['水稻', '拟南芥', '玉米', '小麦'] },
    hardExcludes: [{ rule: '通路成员/通路列表不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] }],
    blindSpots: PLANTREACTOME_BLIND,
  },
  {
    tool: 'plantreactome_pathway',
    sourceId: 'plantreactome',
    intents: ['catalog'],
    speciesScope: { query: ['水稻', '拟南芥', '玉米', '小麦'] },
    hardExcludes: [{ rule: '通路成员/反应不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] }],
    blindSpots: [
      ...PLANTREACTOME_BLIND,
      '只给上游已收录的事件/反应/参与者；不计算富集、不做差异表达、不推断通路方向或因果',
    ],
  },
  {
    tool: 'plantreactome_gene_pathways',
    sourceId: 'plantreactome',
    intents: ['catalog', 'gene-detail'],
    speciesScope: { query: ['水稻'] },
    hardExcludes: [{ rule: '基因-通路成员不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] }],
    blindSpots: [
      ...PLANTREACTOME_BLIND,
      '只反查已收录的基因-通路成员关系；0 条不等于该基因不参与任何通路，也不等于通路不存在',
    ],
  },

  // ---- jaspar（JASPAR 植物组 TF 结合矩阵；实测 26 个物种，按四种作物声明 scope）----
  {
    tool: 'jaspar_motifs',
    sourceId: 'jaspar',
    intents: ['tf'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥'] },
    blindSpots: [
      ...JASPAR_BLIND,
      'version=latest 每个 base_id 只留一条；两种计数不能混用',
    ],
  },
  {
    tool: 'jaspar_motif',
    sourceId: 'jaspar',
    intents: ['tf'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥'] },
    blindSpots: [
      ...JASPAR_BLIND,
      '不存在的编号是通用 404，不能当作「该 motif 不存在」',
    ],
  },
  {
    tool: 'jaspar_tf_family',
    sourceId: 'jaspar',
    intents: ['tf'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥'] },
    blindSpots: [
      ...JASPAR_BLIND,
      '成员 = 有矩阵的 TF 名，不代表该家族全部基因',
    ],
  },

  // ---- alphafold（第 17 源；预测结构 + pLDDT；服务词表无「结构」，按 annotation/download 登记）----
  {
    tool: 'alphafold_model',
    sourceId: 'alphafold',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    hardExcludes: [
      { rule: '预测模型不是实验解析结构，也不是蛋白互作/同源关系', blocks: ['interaction', 'homolog'] },
    ],
    blindSpots: ALPHAFOLD_BLIND,
  },
  {
    tool: 'alphafold_confidence',
    sourceId: 'alphafold',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    blindSpots: [...ALPHAFOLD_BLIND, '只做窗口/阈值分段统计，不做结构域自动切分或结构比对'],
  },
  {
    tool: 'alphafold_file',
    sourceId: 'alphafold',
    intents: ['download'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    blindSpots: [...ALPHAFOLD_BLIND, '只落盘 PDB/mmCIF 文本；不接 bcif，也不把结构正文送进上下文'],
  },

  // ---- quickgo（第 18 源；跨物种 GO 注释 / term 本体；实测拟南芥/水稻/小麦/玉米）----
  {
    tool: 'quickgo_annotations',
    sourceId: 'quickgo',
    intents: ['annotation', 'gene-detail'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    hardExcludes: [
      { rule: 'GO 注释不是富集统计（没有背景集/超几何/BH/p 值）', blocks: ['enrichment'] },
      { rule: 'GO 注释不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] },
    ],
    blindSpots: [
      ...QUICKGO_BLIND,
      'geneProductId 只接受 UniProt accession；不把基因名/TAIR/RAP/MSU 号隐式映射成 accession',
      '0 条只表示本次查询无记录，不等于该基因产物没有任何 GO 注释',
    ],
  },
  {
    tool: 'quickgo_term',
    sourceId: 'quickgo',
    intents: ['annotation'],
    speciesScope: {},
    hardExcludes: [
      { rule: 'GO term 本体不是富集统计，也不是某物种的注释列表', blocks: ['enrichment'] },
      { rule: 'GO term 本体不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] },
    ],
    blindSpots: [
      ...QUICKGO_BLIND,
      '只给 term 本体（定义/父子/替代）；该 term 下被注释的基因产物要用 quickgo_term_genes',
      '无效 GO id 实测是 200 + 空 results，不写成“该 term 不存在”',
    ],
  },
  {
    tool: 'quickgo_term_genes',
    sourceId: 'quickgo',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    hardExcludes: [
      { rule: 'GO 注释不是富集统计（没有背景集/超几何/BH/p 值）', blocks: ['enrichment'] },
      { rule: 'GO 注释不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] },
    ],
    blindSpots: [
      ...QUICKGO_BLIND,
      '只列“谁被标注到该 term”，不证明该 term 是该基因产物的唯一或主要功能；0 条不等于该 term 无注释',
    ],
  },
  // ---- bar（第 19 源；表达 14 物种目录 / 检索层 4 物种 / 互作+定位 拟南芥+水稻）----
  {
    tool: 'bar_search',
    sourceId: 'bar',
    // Gaia 做的是“名称/别名 → locus”的解析，不是已知基因目录检索；
    // 归 id-convert，靠"解析/别名/locus"这类问法进候选（X012），
    // 不登记 gene-search：否则「小麦已知基因」这类目录题会把它当同义候选列出来。
    intents: ['id-convert'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦'] },
    blindSpots: [
      ...BAR_BLIND,
      'Gaia 是别名索引，不保证覆盖全部物种；404 "Nothing found" 只表示本次无别名匹配，不是“该基因不存在”',
    ],
  },
  {
    tool: 'bar_expression_datasets',
    sourceId: 'bar',
    intents: ['catalog'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦'] },
    blindSpots: [
      ...BAR_BLIND,
      '只给 view→database 目录；非拟南芥微阵列数据集多要求探针号，BAR 没有公开的 gene→probe API',
    ],
  },
  {
    tool: 'bar_expression',
    sourceId: 'bar',
    intents: ['expression'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦'] },
    hardExcludes: [{ rule: '单数据集表达值不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] }],
    blindSpots: [
      ...BAR_BLIND,
      '一次只取一个 dataset 的样本级值；不返回样本分组元数据，也不做标准化/差异表达',
    ],
  },
  {
    tool: 'bar_interactions',
    sourceId: 'bar',
    intents: ['interaction'],
    speciesScope: { query: ['拟南芥', '水稻'] },
    hardExcludes: [{ rule: '互作伙伴不是同源、转录调控或表达量关系', blocks: ['homolog', 'tf', 'expression'] }],
    blindSpots: [
      ...BAR_BLIND,
      '拟南芥只按 reference+MI 字段标“有文献+MI/无文献”，不额外推断实验方法；水稻互作没有证据字段',
    ],
  },
  {
    tool: 'bar_localization',
    sourceId: 'bar',
    intents: ['gene-detail'],
    speciesScope: { query: ['拟南芥', '水稻'] },
    hardExcludes: [{ rule: '亚细胞定位不是表达量、互作或同源关系', blocks: ['expression', 'interaction', 'homolog'] }],
    blindSpots: [
      ...BAR_BLIND,
      '拟南芥 SUBA 只给基因级 includes_experimental/includes_predicted flags 与位置分数；没有逐位置证据类型与 homolog 分类',
    ],
  },

  // ---- orthodb（跨物种直系同源组 OG；只查询级）----
  {
    tool: 'orthodb_search',
    sourceId: 'orthodb',
    intents: ['orthogroup'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥'] },
    blindSpots: [
      ...ORTHODB_BLIND,
      '按关键词搜 OG 时不传 level 会混入 Eukaryota（2759）等更高层级；Viridiplantae 必须 level=33090',
      '`count` 是命中总数，`bigdata`/本页条数受 take 限制；0 条只在本次查询/过滤下成立',
    ],
  },
  {
    tool: 'orthodb_og',
    sourceId: 'orthodb',
    intents: ['orthogroup'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥'] },
    blindSpots: [
      ...ORTHODB_BLIND,
      '成员 pub_gene_id 是物种内公共编号/符号（不保证唯一，可能是 LRIT1 这类符号），不能跨物种当同一套模型 ID',
      '完整成员表落本地缓存，正文只给物种分布与少量样例；不返回序列本体',
      'group 的 present_in 是组内物种数，species_count 是该层级总物种数，两者不混用',
    ],
  },
  {
    tool: 'orthodb_species',
    sourceId: 'orthodb',
    // 不登记 catalog：`catalog` 是弱意图，"有哪些互作伙伴" 这类问题会把它带进候选；
    // 物种目录是 taxonomy 能力，不该抢 STRING 的互作独占性。
    intents: ['taxonomy'],
    speciesScope: { query: ['小麦', '水稻', '玉米', '拟南芥'] },
    blindSpots: [
      ...ORTHODB_BLIND,
      '只报 release_id（当前 v13.0 / 旧版 v12.2）与物种目录；上游没有发布日期，不推断',
      'taxon_id 是 taxid_version（如 3702_0），不是裸 NCBI taxid，也不是基因 ID',
      '目录列表不等于本仓已逐物种验证；不返回基因、序列或整包下载',
    ],
  },

  // ---- planteome（植物本体与注释；术语/注释按 accession 与实体名查，不按物种覆盖承诺）----
  {
    tool: 'planteome_terms',
    sourceId: 'planteome',
    intents: ['annotation'],
    speciesScope: {},
    blindSpots: [
      ...PLANTEOME_BLIND,
      '关键词检索是名称/定义/同义名的文本检索；0 条不等于术语不存在，obsolete 术语默认原样返回并标注',
    ],
  },
  {
    tool: 'planteome_term',
    sourceId: 'planteome',
    intents: ['annotation'],
    speciesScope: {},
    blindSpots: [
      ...PLANTEOME_BLIND,
      '未知 accession 是 200 + status=failure + data={}；按 NO_DATA_SENTINEL 呈现，不写“该术语不存在”',
    ],
  },
  {
    tool: 'planteome_annotations',
    sourceId: 'planteome',
    intents: ['annotation'],
    speciesScope: { query: ['水稻', '玉米', '高粱', '燕麦', '大麦'] },
    blindSpots: [
      ...PLANTEOME_BLIND,
      '注释总数/物种分布来自 Solr facet；按实体名查是文本检索，不是精确 ID 解析',
    ],
  },


  // ---- europepmc（文献证据层；题录/摘要/引用，不按物种覆盖承诺）----
  {
    tool: 'europepmc_search',
    sourceId: 'europepmc',
    intents: ['literature'],
    // 关键词检索不需要精确 ID；源级 any-by-id 只适用于按 PMID/DOI 取记录的工具。
    identifierRequired: false,
    speciesScope: {},
    blindSpots: [
      ...EUROPEPMC_BLIND,
      '关键词检索走 Europe PMC 查询语法（TITLE:/AUTH:/DOI: 等）；0 条不等于没有相关文献',
    ],
  },
  {
    tool: 'europepmc_record',
    sourceId: 'europepmc',
    intents: ['literature'],
    speciesScope: {},
    blindSpots: [
      ...EUROPEPMC_BLIND,
      '只接受 PMID/PMCID/DOI 三种 ID；摘要字段上游未给时如实写未给，不补造',
    ],
  },
  {
    tool: 'europepmc_cite',
    sourceId: 'europepmc',
    intents: ['literature'],
    speciesScope: {},
    blindSpots: [
      ...EUROPEPMC_BLIND,
      '只给引用/参考文献题录，不给引用强度、研究质量或事实结论',
    ],
  },

  // ---- thalemine（拟南芥整合；基因注释 / 策展互作 / GeneRIF）----
  {
    tool: 'thalemine_gene',
    sourceId: 'thalemine',
    intents: ['gene-detail', 'annotation'],
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [
      ...THALEMINE_BLIND,
      '输入是 AGI 或精确 symbol；symbol 精确匹配，不支持模糊/别名检索；0 条不等于基因不存在',
    ],
  },
  {
    tool: 'thalemine_interactions',
    sourceId: 'thalemine',
    intents: ['interaction'],
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [
      ...THALEMINE_BLIND,
      '查询覆盖 participant1/participant2 两个方向；同一伙伴可有多条证据，单次最多取 200 行',
    ],
  },
  {
    tool: 'thalemine_generif',
    sourceId: 'thalemine',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [
      ...THALEMINE_BLIND,
      '按更新时间倒序返回，limit 为本次条数；0 条不等于没有 GeneRIF',
    ],
  },

  // ---- phytozome（JGI 植物基因组文件目录；8 个物种已核）----
  {
    tool: 'phytozome_search_genomes',
    sourceId: 'phytozome',
    intents: ['assembly'],
    speciesScope: { query: ['水稻', '玉米', '小麦', '高粱', '大豆', '毛果杨', '番茄', '拟南芥'] },
    blindSpots: [...PHYTOZOME_BLIND, 'q 是文件目录文本检索，不是精确物种名匹配；一次可能带出同物种多个组装'],
  },
  {
    tool: 'phytozome_genome',
    sourceId: 'phytozome',
    intents: ['assembly'],
    speciesScope: { query: ['水稻', '玉米', '小麦', '高粱', '大豆', '毛果杨', '番茄', '拟南芥'] },
    blindSpots: [...PHYTOZOME_BLIND, '摘要里的文件类型计数来自目录，不代表已下载或已解析'],
  },
  {
    tool: 'phytozome_files',
    sourceId: 'phytozome',
    intents: ['download', 'assembly'],
    speciesScope: { query: ['水稻', '玉米', '小麦', '高粱', '大豆', '毛果杨', '番茄', '拟南芥'] },
    blindSpots: [...PHYTOZOME_BLIND, '只返回文件名/大小/状态/md5/下载路径；不下载、不校验文件内容'],
  },
  // ---- panther（蛋白家族分类 + GO；家族 ID 不是本仓登记的实体类型）----
  {
    tool: 'panther_classify',
    sourceId: 'panther',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    blindSpots: [
      ...PANTHER_BLIND,
      'geneinfo 的 annotation_list 只有 GO id/name，没有 evidence 字段；证据码请用 panther_go 或 QuickGO',
      'unmapped_list 是「未映射」，不等于基因不存在；taxon ID 必填',
    ],
  },
  {
    tool: 'panther_family',
    sourceId: 'panther',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    blindSpots: [
      ...PANTHER_BLIND,
      'treeinfo 不带家族名；不带 taxonFltr 时 PTHR31989 是 7.03 MB，大家族可能 45 s 超时',
      '家族成员是树上的叶节点，不等于实验验证的家族成员',
    ],
  },
  {
    tool: 'panther_go',
    sourceId: 'panther',
    intents: ['annotation'],
    speciesScope: {},
    blindSpots: [
      ...PANTHER_BLIND,
      '缓存未就位时明确报错并给下载/建索引命令，不返回空结果',
      '家族注释缓存只有 GO/PC 列表，不逐行给证据码，也没有文献列',
    ],
  },

  // ---- pdbe（第 25 源；实验结构条目检索 / 单条目摘要+实验 / UniProt→实验结构映射）----
  {
    tool: 'pdbe_search_structures',
    sourceId: 'pdbe',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    hardExcludes: [
      { rule: '实验结构条目不是互作关系，也不是跨物种同源映射', blocks: ['interaction', 'homolog'] },
    ],
    blindSpots: [
      ...PDBE_BLIND,
      '关键词/物种/UniProt 至少要给一个；method 与 max_resolution 会排除无分辨率的 NMR/部分 cryo-EM 条目',
      '0 条只在本次查询/过滤下成立，不等于 PDB 没有该蛋白或该物种的结构',
    ],
  },
  {
    tool: 'pdbe_entry_details',
    sourceId: 'pdbe',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    blindSpots: [
      ...PDBE_BLIND,
      'PDB ID 是 4 字符（首位数字）；不接受 UniProt accession 或基因名',
      '两类 404 分开：路由不存在是 {"detail":"Not Found"}，该 ID 无数据才是 {"message":"Requested endpoint does not contain any data"}',
    ],
  },
  {
    tool: 'pdbe_uniprot_structures',
    sourceId: 'pdbe',
    intents: ['annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '小麦', '玉米'] },
    blindSpots: [
      ...PDBE_BLIND,
      '只接受 canonical UniProt accession；isoform（P17839-2）与基因名本地拒绝',
      '合法 accession 但 PDB 无条目时上游 404 + 明确 no-data 消息，如实报“本次没有数据”，不写“从未收录”',
      '只列链级映射与序列覆盖比例，不返回坐标文件或结构正文',
    ],
  },
  // ---- gprofiler（第 26 源；g:GOSt 富集 / g:Convert ID 转换 / g:Orth 同源映射；实测六种作物）----
  {
    tool: 'gprofiler_enrich',
    sourceId: 'gprofiler',
    intents: ['enrichment'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦', '高粱', '大麦'] },
    hardExcludes: [{ rule: '富集不是单基因注释列表，也不是互作或同源关系', blocks: ['annotation', 'interaction', 'homolog'] }],
    blindSpots: [...GPROFILER_BLIND, '只展示显著条目；all_results=true 时上游可能带回不显著条目，工具仍不展示'],
  },
  {
    tool: 'gprofiler_convert',
    sourceId: 'gprofiler',
    intents: ['id-convert'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦', '高粱', '大麦'] },
    blindSpots: [...GPROFILER_BLIND, 'target 是命名空间（ENSG/UNIPROTSWISSPROT/…），不是物种名；不保证所有命名空间对该物种可用'],
  },
  {
    tool: 'gprofiler_orth',
    sourceId: 'gprofiler',
    // 检索意图按 id-convert 登记，**不登记 homolog**：本仓的同源方向门以 WheatOmics 的
    // “小麦→水稻/拟南芥”单向关系为基准；g:Orth 支持任意物种对的双向映射，若登记成 homolog，
    // 方向门会把「水稻→小麦」误判成可执行、把「小麦→玉米」误判成目标不覆盖。
    // 工具本身仍按同源映射使用（描述与正文都写明），只是检索层不拿它当同源首推。
    intents: ['id-convert'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦', '高粱', '大麦'] },
    hardExcludes: [{ rule: '直系同源映射不是共线关系，也不是功能等价或表达关系', blocks: ['synteny', 'expression', 'annotation'] }],
    blindSpots: [...GPROFILER_BLIND, '同源映射不等于功能等价或共线关系；target 必须是 g:Profiler 物种 ID'],
  },
  // ---- plantcyc（PlantCyc/PMN 代谢通路；按 database 查，不按物种全覆盖承诺）----
  {
    tool: 'plantcyc_databases',
    sourceId: 'plantcyc',
    intents: ['taxonomy', 'catalog'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦'] },
    hardExcludes: [{ rule: 'database 目录不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] }],
    blindSpots: [
      ...PLANTCYC_BLIND,
      '列的是当前 release 的 database 目录与文件大小，不代表本仓已逐 database 验证',
    ],
  },
  {
    tool: 'plantcyc_pathways',
    sourceId: 'plantcyc',
    intents: ['catalog'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦'] },
    hardExcludes: [{ rule: '通路列表不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] }],
    blindSpots: [
      ...PLANTCYC_BLIND,
      '关键词是 pathway 名称/ID 的子串匹配；0 条只表示本次文件里没有匹配，不是“该物种没有通路”',
    ],
  },
  {
    tool: 'plantcyc_pathway',
    sourceId: 'plantcyc',
    intents: ['catalog'],
    speciesScope: { query: ['拟南芥', '水稻', '玉米', '小麦'] },
    hardExcludes: [{ rule: '通路反应/酶-基因成员不是互作、同源或转录调控关系', blocks: ['interaction', 'homolog', 'tf'] }],
    blindSpots: [
      ...PLANTCYC_BLIND,
      '单通路明细只有反应/EC/蛋白/基因；不含化合物、表达量、反应方向或通量',
    ],
  },
  // ---- aragwas（拟南芥单物种 GWAS；study/AGI ID 进入，关联是统计关联）----
  {
    tool: 'aragwas_search',
    sourceId: 'aragwas',
    // 按关键词搜 study；study 是样本/实验实体，不是基因记录。
    intents: ['variant', 'gene-search', 'sample'],
    identifierRequired: false,
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [...ARAGWAS_BLIND, 'search 的上游 count 与返回条数可能不一致（实测 flowering：count=[0,16,43]，本页 study 25 条）；按返回条数呈现'],
  },
  {
    tool: 'aragwas_study_associations',
    sourceId: 'aragwas',
    intents: ['variant', 'sample'],
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [...ARAGWAS_BLIND, 'significant=p/b/0 的阈值按 study 各自算，跨 study 的 score 不能直接比大小'],
  },
  {
    tool: 'aragwas_gene_associations',
    sourceId: 'aragwas',
    intents: ['variant', 'gene-detail'],
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [...ARAGWAS_BLIND, '基因区关联来自上游按 AGI 基因模型聚合；不接受 .1 isoform 后缀，也不做基因名/别名隐式映射'],
  },
  // ---- maizegdb（B73 v5 结构/位置 + Walley 2016 v4 表达；本地索引）----
  {
    tool: 'maizegdb_gene',
    sourceId: 'maizegdb',
    intents: ['gene-detail'],
    speciesScope: { query: ['玉米'] },
    blindSpots: [...MAIZEGDB_BLIND, 'v4 ID 经 locus 映射到 v5；一对多时列候选，不自动挑一个'],
  },
  {
    tool: 'maizegdb_expression',
    sourceId: 'maizegdb',
    intents: ['expression'],
    speciesScope: { query: ['玉米'] },
    blindSpots: [...MAIZEGDB_BLIND, '没有 locus 映射时明确说「没有映射」，不写成「不表达」'],
  },
  {
    tool: 'maizegdb_locus',
    sourceId: 'maizegdb',
    intents: ['gene-detail'],
    speciesScope: { query: ['玉米'] },
    blindSpots: [...MAIZEGDB_BLIND, '同 locus 的多个 gene model 原样列出，不合成一条'],
  },
  {
    tool: 'plantomicsdb_overview', sourceId: 'plantomicsdb', intents: ['catalog'],
    speciesScope: { query: ['拟南芥', '水稻', '大豆', '芹菜'] },
    blindSpots: ['实时库存与更新摘要，不代表每个域都能做数值查询'],
  },
  {
    tool: 'plantomicsdb_search_datasets', sourceId: 'plantomicsdb', intents: ['catalog', 'assembly'],
    speciesScope: { query: ['拟南芥', '水稻', '大豆', '芹菜'] },
    blindSpots: ['登记目录与可查询索引分开，species_id 可能为空，用 q 补搜'],
  },
  {
    tool: 'plantomicsdb_search_samples', sourceId: 'plantomicsdb', intents: ['sample'],
    speciesScope: { query: ['拟南芥', '水稻', '大豆', '芹菜'] },
    blindSpots: ['样本描述字段可能缺失，单样本请用完整 sample_id'],
  },
  {
    tool: 'plantomicsdb_search_genes', sourceId: 'plantomicsdb', intents: ['gene-search'],
    speciesScope: { query: ['拟南芥', '水稻', '大豆', '芹菜'] },
    blindSpots: ['要先选 has_db=1 的组装，坐标仅筛当前候选页'],
  },
  {
    tool: 'plantomicsdb_get_gene_info', sourceId: 'plantomicsdb', intents: ['gene-detail', 'annotation'],
    speciesScope: { query: ['拟南芥', '水稻', '大豆', '芹菜'] },
    blindSpots: ['需 genome_id 和 gene_id，结构及功能注释只给摘要'],
  },
  {
    tool: 'plantomicsdb_query_expression', sourceId: 'plantomicsdb', intents: ['expression'],
    speciesScope: { query: ['拟南芥', '水稻', '大豆', '芹菜'] },
    blindSpots: ['仅查已登记 bulk 表达矩阵，需要 dataset_id 和基因 ID'],
  },
  {
    tool: 'plantomicsdb_query_variants', sourceId: 'plantomicsdb', intents: ['variant'],
    speciesScope: { query: ['水稻', '大豆', '芹菜'] },
    blindSpots: ['需面板 ID 和区间，按基因还需可用注释库，水稻 PRJNA656900 请用区间，不提供关联计算'],
  },
  {
    tool: 'plantomicsdb_query_singlecell', sourceId: 'plantomicsdb', intents: ['singlecell'],
    speciesScope: {},
    blindSpots: ['先列已建索引图谱核实物种与注释，仅查现有结果，UMAP 限预计算 panel'],
  },
  // ---- onekg（拟南芥自然变异；本地 imputed SNP 矩阵 + accession 表）----
  {
    tool: 'onekg_variants',
    sourceId: 'onekg',
    intents: ['variant'],
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [
      ...ONEKG_BLIND,
      '只返回位点 + value=1 计数/频率；不返回逐 accession 基因型、不做 GWAS、不返回 REF/ALT',
      '19.2 GB 全量 VCF 与 132 GB with-tair10 VCF 未整包下载；indel/SV 不在本地索引里',
    ],
  },
  /**
   * accession 表两件套按**实际入参**分开登记（2026-11-26，OKG-Q03 回归）：
   *   - `onekg_accessions` 是集合形态（name/admixture_group/collector/seq_by 过滤）→ `sample`；
   *   - `onekg_accession` 是单条形态（accession ID 或名称）→ `gene-detail`。
   *
   * 为什么 `onekg_accession` 不能再只登记 `sample`：问法里的 `accession`/`记录号`
   * 在意图词表里归 `gene-detail`（"按编号取一条记录"），只登记 `sample` 时
   * 「先按名称 LDV-18 取 1001 Genomes 的 accession 元数据」命中不了它，覆盖门
   * 就把 onekg 判成只能查变异（`onekg_variants`），模型据此不再调 accession 工具。
   * 反过来，给集合工具补 `gene-detail` 会让它在"单条记录"题上与单条工具同分，
   * 靠注册顺序抢到首推（OKG-Q02：`admixture group ... 的 accession 有多少个`
   * 会被导向只接受 id/name 的 `onekg_accession`）。两件套各按入参登记，排序才不被带偏。
   */
  {
    tool: 'onekg_accessions',
    sourceId: 'onekg',
    intents: ['sample'],
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [
      ...ONEKG_BLIND,
      'accession 表没有国家字段；admixture group 是群体遗传分组，不是国家/地理来源',
      '只返回元数据，不含该生态型的基因型/表型/变异集合',
    ],
  },
  {
    tool: 'onekg_accession',
    sourceId: 'onekg',
    intents: ['gene-detail'],
    speciesScope: { query: ['拟南芥'] },
    blindSpots: [
      ...ONEKG_BLIND,
      '未收录的 accession 只说明「不在 1,135 表里」，不等于该生态型不存在',
    ],
  },
  // ---- ncbiblast（序列相似性比对；计算服务，不按物种覆盖承诺）----
  {
    tool: 'ncbiblast_submit',
    sourceId: 'ncbiblast',
    intents: ['homolog'],
    // 输入是一条序列/accession，不要求问题里另有编号；但**必须真的有序列/accession**。
    identifierRequired: false,
    inputHint: /序列|seq\b|fasta|[acgt]{20,}|accession|片段/,
    speciesScope: {},
    blindSpots: [
      ...NCBIBLAST_BLIND,
      '一次只提交一条 FASTA/accession/纯序列（≤1000 残基）；默认 taxid=33090 只搜植物，taxid=0 才全库',
    ],
  },
  {
    tool: 'ncbiblast_status',
    sourceId: 'ncbiblast',
    intents: ['homolog'],
    speciesScope: {},
    blindSpots: [
      ...NCBIBLAST_BLIND,
      '只查一个 RID 的当前状态，不自动轮询；UNKNOWN 是结果不可取，不是没有命中',
    ],
  },
  {
    tool: 'ncbiblast_results',
    sourceId: 'ncbiblast',
    intents: ['homolog'],
    speciesScope: {},
    blindSpots: [
      ...NCBIBLAST_BLIND,
      '只回命中摘要（accession/描述/bits/E 值/一致性），不返回受试序列或比对正文全文',
    ],
  },
];

/**
 * 能力目录 = 基础登记 + 步骤契约（115/115）。
 *
 * 装配时**强制**每个工具都有契约：漏登记就让模块加载失败，而不是在候选集里
 * 静默地把它当成「无角色、无前后件」——那会让「缺前件」的兜底判断悄悄失效。
 */

export const TOOL_CAPABILITIES: readonly ToolCapability[] = BASE_TOOL_CAPABILITIES.map((capability) => {
  const step = STEP_CONTRACTS[capability.tool];
  if (!step) {
    throw new Error(`能力目录里的工具缺少 step 契约：${capability.tool}（见 src/retrieval/step-contracts.ts）`);
  }
  return { ...capability, step };
});

/** 该物种能否满足某个 scope 写法（如 小麦 满足 小麦族）。 */
export function speciesSatisfies(species: string, scope: string): boolean {
  if (scope === '不限物种（按精确 ID）') return true;
  return (SPECIES_SATISFIES[species] ?? []).includes(scope);
}

/** 在归一化文本里找出所有物种，按出现位置升序。`end` 用于判断它后面的方向标记。 */
export function detectSpecies(normalized: string): Array<{ species: string; index: number; end: number }> {
  const found: Array<{ species: string; index: number; end: number }> = [];
  for (const [species, aliases] of Object.entries(SPECIES_ALIASES)) {
    let best: { index: number; end: number } | undefined;
    for (const alias of aliases) {
      const at = normalized.indexOf(alias);
      if (at >= 0 && (!best || at < best.index)) best = { index: at, end: at + alias.length };
    }
    if (best) found.push({ species, ...best });
  }
  return found.sort((a, b) => a.index - b.index);
}

/**
 * 单个意图关键词是否命中。
 *
 * 中文（含中英混写）按**子串**匹配——中文没有词边界，`表达`/`通路`本来就不该被切开；
 * 纯 ASCII 词按**词边界**匹配（允许英语复数 `-s/-es`）。
 *
 * 为什么 ASCII 必须加边界（2026-11-25 审计 §5.2 的 0 候选题）：
 * `project` 会命中 `projected`，于是「这些 top-level 通路是 curated 还是 projected」
 * 被识别成 `sample`（样本/项目）意图，把真正的意图（目录/通路）盖掉，整题 0 候选。
 * 同类风险还有 `sample`/`paper`/`go`/`id` 这些短词，统一按边界处理最省心。
 */
function keywordHit(haystack: string, word: string): boolean {
  if (!/[a-z0-9]/.test(word)) return haystack.includes(word);
  const escaped = escapeRegExp(word);
  // 只对不以 s 结尾的英文词接受复数形态，避免 `cds`+`s` 这类自造词。
  const plural = /[^s]$/.test(word) ? '(?:e?s)?' : '';
  return new RegExp(`(?<![a-z0-9])${escaped}${plural}(?![a-z0-9])`).test(haystack);
}

/** 正则转义（`detectSourceNames` 的别名与意图词共用同一份实现）。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 在归一化文本里命中哪些意图。 */
export function detectIntents(normalized: string): IntentId[] {
  const hit: IntentId[] = [];
  for (const spec of INTENTS) {
    if (spec.keywords.some((word) => keywordHit(normalized, word))
      || (spec.patterns ?? []).some((pattern) => pattern.test(normalized))) hit.push(spec.id);
  }
  // 单细胞群表达由图谱入口处理，避免误推 bulk 表达矩阵。
  if (hit.includes('singlecell') && !/bulk|批量转录组/.test(normalized)) {
    return hit.filter(id => id !== 'expression');
  }
  return hit;
}
