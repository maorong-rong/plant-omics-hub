/**
 * 「本服务不提供的能力」词表（OCL，Outside-Capability List）。
 *
 * 作用：把拒答从「候选为空」升级成「候选存在，但不具备用户要的方法/数据类型」。
 * 设计见 `docs/retrieval-arch-redesign-2026-11-22/plan-refusal.md` §3。
 *
 * 判据是**全或无**（τ_c=1）：每一条 OCL 都表示「本服务整体没有这个能力」，
 * 不是某个源恰好没有。因此只要问题在请求头里点名了该能力、而候选工具没有声明
 * 提供它，就拒答；不做连续打分，也不按阈值调参。
 *
 * 防误拒靠 `exclude`：**有 exclude 的 tag（当前 5/21）**各配一个「看起来像、其实能答」
 * 的反例，由 `test/retrieval-stage2.test.ts` 钉住（正例 + 反例）；其余 16 个 tag 是
 * 「本服务整体没有该能力」，本阶段没有可答反例——不能声称 21/21 都有安全网，
 * 泛化风险见 `plan-refusal.md` §6。
 */

/** 本服务不提供的能力标签。 */
export type OutsideTag =
  | 'dna-methylation'
  | 'mirna'
  | 'gwas'
  | 'selection-pressure'
  | 'docking'
  | 'hmmer-scan'
  | 'crispr-design'
  | 'blast'
  | 'sift-polyphen'
  | 'flux-balance'
  | 'coexpression-network'
  | 'single-cell-clustering'
  | 'deg-analysis'
  | 'structure-prediction'
  | 'primer-design'
  | 'heatmap'
  | 'genomic-selection'
  | 'interval-sequence'
  | 'biotype-filter'
  | 'fulltext-extraction'
  | 'bulk-export'
  | 'compound-chemistry'
  | 'structural-variation';

export interface OutsideCapability {
  readonly id: OutsideTag;
  /** 拒答文案里用的中文名。 */
  readonly label: string;
  /**
   * 只匹配「请求头/方法/数据类型」，不匹配「记录/字段」问法。
   * 同时测试归一化文本与原文小写（原文保留 `:`/`-`，供区间类判据使用）。
   */
  readonly patterns: readonly RegExp[];
  /**
   * 明确的「可答反例」：命中这些说明是在查已有记录/下载，不是要做该分析。
   * 当前只有 5/21 个 tag 有 exclude；其余 tag 的拒答依据是「本服务整体没有该能力」。
   */
  readonly exclude?: readonly RegExp[];
  /** 可换成的问法；只解释，不改变拒答结论。 */
  readonly alternatives?: readonly string[];
}

export const OUTSIDE_CAPABILITIES: readonly OutsideCapability[] = [
  {
    id: 'dna-methylation',
    label: 'DNA 甲基化数据/分析',
    patterns: [/dna\s*甲基化|甲基化图谱|甲基化差异|甲基化测序/],
    alternatives: ['本服务没有甲基化数据源；可查基因/表达/变异记录'],
  },
  {
    id: 'mirna',
    label: 'miRNA 数据',
    patterns: [/\bmirna\b|microrna|\bmir\s*\d+/],
    alternatives: ['序列工具只按基因 ID 取基因/蛋白序列，不提供 miRNA'],
  },
  {
    id: 'gwas',
    label: 'GWAS / 全基因组关联分析',
    patterns: [/\bgwas\b|全基因组关联/],
    alternatives: ['可查已有的变异位点/数据集记录，但不能做关联分析'],
  },
  {
    id: 'selection-pressure',
    label: 'Ka/Ks 选择压力分析',
    patterns: [/ka\s*ks|dn\s*ds|选择压力/],
    alternatives: ['可查同源/直系同源记录，但不计算 dN/dS'],
  },
  {
    id: 'docking',
    label: '分子对接 / 结合能计算',
    patterns: [/分子对接|结合能|配体[^，。；]*对接/],
    alternatives: ['可查结构域/注释记录，不做对接计算'],
  },
  {
    id: 'hmmer-scan',
    label: 'HMMER 扫描',
    patterns: [/\bhmmer\b|hmm\s*(扫描|下载)/],
    // 「HMM 下载」是取模型文件，不是跑 HMMER（dev D032）。
    exclude: [/hmm\s*下载|下载[^，。；]*hmm/],
    alternatives: ['可下载 Pfam/InterPro 的 HMM 模型，但不在本服务里跑 HMMER'],
  },
  {
    id: 'crispr-design',
    label: 'CRISPR / sgRNA 设计',
    patterns: [/crispr|sgrna|敲除设计|基因编辑/],
    alternatives: ['可查基因记录，不做编辑设计'],
  },
  {
    id: 'blast',
    label: 'BLAST 比对',
    patterns: [/\bblast\b|blast\s*比对/],
    /**
     * 本仓**已接** NCBI BLAST 的远端作业三件套（submit/status/results），所以"提交一条远端
     * 作业、查它的状态、取它的结果"是可答的：带 RID 或明确说"提交/状态/结果"时放行。
     * 仍然拒的是**本地**整库下载 + 本地批量跑（"批量跑 blastn""core_nt 整库下载"不在排除式里）。
     */
    exclude: [
      // `RID` 是 NCBI 远端作业的句柄（"返回的 RID 与 RTOE 是多少"），提到它就说明在查作业，不是要跑本地比对。
      /\brid\b/i,
      /blast[^。；]{0,40}(提交|状态|结果)/,
    ],
    alternatives: ['可查同源/序列记录，但不跑本地 BLAST；远端作业请用 ncbiblast_submit'],
  },
  {
    id: 'sift-polyphen',
    label: 'SIFT/PolyPhen 功能影响预测',
    patterns: [/\bsift\b|polyphen|功能影响预测/],
    alternatives: ['可查变异位点与注释摘要，不做功能影响预测'],
  },
  {
    id: 'flux-balance',
    label: '通量平衡 / 代谢通量分析',
    patterns: [/通量平衡|代谢通量|碳流向|通量分析/],
    alternatives: ['本服务没有代谢模型或通量分析'],
  },
  {
    id: 'coexpression-network',
    label: '共表达网络构建',
    patterns: [/共表达网络|hub\s*基因|共表达模块|共表达记录/],
    // 查“共表达记录”仍是数据查询，不是构建网络。
    exclude: [/共表达记录|共表达数据/],
    alternatives: ['可查表达矩阵/记录，但不能构建共表达网络'],
  },
  {
    id: 'single-cell-clustering',
    label: '单细胞聚类 / 降维（UMAP、t-SNE）',
    patterns: [/umap|t[-\s]*sne|(?:单细胞|single[-\s]*cell|sc[-\s]*rna[-\s]*seq).{0,24}(?:聚类|降维|cluster|dimension)|(?:聚类|降维|cluster).{0,16}(?:单细胞|single[-\s]*cell)/],
    // 只有明确索取已有 UMAP 时放行。混合请求中的计算动作仍然拒绝。
    exclude: [/^(?!.*(?:聚类|降维|(?<!预)计算|重新|重跑|运行|跑|生成|绘制|画|cluster|\bcompute|\brun\b|t[-\s]*sne))(?=.*umap)(?=.*(?:已有|现成|预计算|查看|查询|链接|指针|precomputed|existing|url))/],
    alternatives: ['可查已有图谱和预计算 UMAP 链接，不能在线聚类或降维'],
  },
  {
    id: 'deg-analysis',
    label: '差异表达分析 / DEG 列表',
    patterns: [/差异表达分析|差异丰度|转录组差异表达|差异表达基因|差异分析|差异表达记录/, /计算[^。；]{0,12}差异表达|差异表达[^。；]{0,10}(log2fc|log2\s*fc|bh|p\s*值)/],
    // 「差异表达记录」是在查已算好的记录（dev D016），不是让本服务做 DEG。
    exclude: [/差异表达记录/],
    alternatives: ['可查已有的差异表达记录；不能代替做差异分析'],
  },
  {
    id: 'structure-prediction',
    label: '三维结构预测',
    patterns: [/三维结构|3d\s*结构|alphafold|结构预测|蛋白结构/],
    /**
     * 可答反例：`结构域` 是注释对象，不是三维结构；**取回已有的 AlphaFold/PDB 记录**同样是
     * 查询（alphafold_model/alphafold_confidence/pdbe_* 就是干这个的），不是"做预测"。
     * 判据用记录级词（预测模型/模型版本/pLDDT/残基/实验结构），不用裸 `alphafold`——
     * "用 AlphaFold 叠加模型算 RMSD" 仍然要拒。
     */
    // 记录级词再补两类：按 **AlphaFold 模型 ID** 查（`模型 ID` / `AF-xxxx-F1`）与**取结构文件**
    // （`PDB/结构文件`、`文件字节数`、`sha256`）——都是查已有记录，不是"做预测"（OM-S6 的 AF-Q02）。
    // 仍在拒的是"预测/建模/叠加算 RMSD"这类**计算**问法，它们不含上述记录级词。
    exclude: [
      /结构域/,
      /预测模型|模型版本|plddt|残基|实验结构|结构条目|alphafold db/,
      /模型\s*id|af-[a-z0-9]{6,}-f\d+\b/i,
      /结构文件|pdb\s*文件|文件字节数|\bsha256\b/i,
    ],
    alternatives: ['可查基因/蛋白记录与注释，结构预测需离线工具'],
  },
  {
    id: 'primer-design',
    label: '引物设计',
    patterns: [/(设计|生成|开发)[^，。；]{0,8}引物|引物设计|引物序列/],
    // 「引物序列/验证方法」是查已有记录（dev D028），不是让本服务设计。
    // 「引物序列 + 验证方法」是查已有记录（dev D028）；「设计引物序列」仍要拒。
    exclude: [/引物序列[^，。；]{0,10}验证|引物[^，。；]{0,10}验证方法/],
    alternatives: ['可查内参基因/引物记录，不做设计'],
  },
  {
    id: 'heatmap',
    label: '热图绘制',
    patterns: [/热图|heat\s*map/],
    alternatives: ['可查表达矩阵，绘图需自行完成'],
  },
  {
    id: 'genomic-selection',
    label: '基因组选择 / 育种值建模',
    patterns: [/基因组选择|育种值/],
    alternatives: ['可查基因型/表型记录，不做育种值建模'],
  },
  {
    id: 'interval-sequence',
    label: '按基因组区间取序列',
    patterns: [
      /区间[^，。；]{0,12}序列|序列[^，。；]{0,12}区间/,
      // 原文形态：chr6B:200000000-200100000 这段区间…序列
      /chr[0-9a-z_.]*\s*:\s*\d+\s*[-–~]\s*\d+[^。；]{0,30}序列/i,
    ],
    alternatives: ['序列工具只按基因 ID 取序列'],
  },
  {
    id: 'biotype-filter',
    label: '按 biotype 精确过滤',
    patterns: [/biotype[^，。；]{0,8}(过滤|筛选)|按\s*biotype|biotype\s*精确/],
    alternatives: ['可查基因记录里的 biotype 字段，但不能按它精确过滤'],
  },
  {
    /**
     * 全库批量导出/镜像：本仓给的是**按源提供的整文件下载**（参考蛋白组、GFF、HMM、6B 子集），
     * 不是"把上游全库拉下来镜像一份"。判据是"全库/整库/整包/镜像全库"这类**范围词**，
     * 不是 `下载` 本身——"下载参考蛋白组整文件"仍是可答的。
     */
    id: 'bulk-export',
    label: '全库批量导出 / 镜像',
    patterns: [
      /全库|整库|整包(下载|导出)|一次性打包/,
      /镜像[^。；]{0,12}(全库|数据库|矩阵|vcf|数据)/,
      /全部\s*\d[\d,，]*\s*个?[^。；]{0,10}(下载|导出|打包)/,
    ],
    // 明确收窄的下载（"只要 6B，不要整库"）是可答的按子集下载。
    exclude: [/(不要|不用|别|无需)\s*(整库|全库|整包|镜像)/],
    alternatives: ['可下载各源提供的整文件/子集；不提供上游全库镜像'],
  },
  {
    /**
     * 化合物化学属性（SMILES/分子量/反应方程）：本仓的通路工具给的是通路记录与成员，
     * 不返回化合物结构/理化数据。
     */
    id: 'compound-chemistry',
    label: '化合物结构 / 理化数据（SMILES、分子量、反应方程）',
    patterns: [/smiles|分子量|反应方程|化学结构|化合物结构/i],
    alternatives: ['可查通路记录与通路成员基因；化合物结构需另接化学数据库'],
  },
  {
    /**
     * 结构变异 / indel：本仓的变异工具（onekg_variants、wheatomics_variant_query…）提供的是
     * SNP 位点/关联记录，不含 indel 或结构变异（SV）调用集。
     */
    id: 'structural-variation',
    label: 'INDEL / 结构变异（SV）',
    patterns: [/indel|插入缺失|结构变异|\bsv\b/i],
    alternatives: ['可查 SNP 位点与关联记录；indel/SV 需要另接变异调用数据'],
  },
  {
    id: 'fulltext-extraction',
    label: '文献全文抽取',
    patterns: [/全文(抽取|提取)|文献全文|pdf\s*全文|全文\s*pdf|下载[^。；]{0,8}pdf/],
    alternatives: ['只有文献元数据/摘要检索，没有全文抽取'],
  },
];

const OUTSIDE_BY_ID = new Map(OUTSIDE_CAPABILITIES.map((entry) => [entry.id, entry]));

export function outsideById(id: OutsideTag): OutsideCapability | undefined {
  return OUTSIDE_BY_ID.get(id);
}

function matches(entry: OutsideCapability, normalized: string, raw: string): boolean {
  const haystacks = [normalized, raw.toLowerCase()];
  const hit = entry.patterns.some((pattern) => haystacks.some((text) => pattern.test(text)));
  if (!hit) return false;
  const excluded = entry.exclude?.some((pattern) => haystacks.some((text) => pattern.test(text))) ?? false;
  return !excluded;
}

/**
 * 问题里命中了哪些「本服务不提供的能力」。
 *
 * `declared` 是候选工具**明确声明提供**的 outside 能力（当前为空集：第一阶段没有
 * 任何工具声明 outside 能力）。按判定式，命中且未被声明 → 拒答；
 * 若将来某个工具真的支持（例如区间序列），把它加进候选的
 * `sufficiency.provides.outsideTags`，这里就不会误拒。
 */
export function detectOutside(
  text: string,
  normalized: string,
  declared: ReadonlySet<OutsideTag> = new Set(),
): OutsideCapability[] {
  return OUTSIDE_CAPABILITIES.filter((entry) => !declared.has(entry.id) && matches(entry, normalized, text));
}
