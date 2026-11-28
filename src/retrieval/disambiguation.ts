/**
 * 19 对 P0 工具重叠的成对消歧文案（2026-11-26）。
 *
 * 数据来源：`audit/tool-confusability.jsonl` 的 `tier=P0`（43 对里的前 19 对，
 * 由 `audit/harness/build-confusability.py` 按「输入槽位相同/对象同名」分级）。
 * 这里**不改工具描述、不改工具入参**（issue 边界），只把区分信息放进检索输出：
 * 两两成对写「A 用于 X / B 用于 Y」，供选型卡的 `disambiguation` 字段使用。
 *
 * 登记口径：
 *   - `aUse`/`bUse` 必须能从工具声明的真实能力（参数/返回/盲区）核对；
 *   - 同一对里两侧都写，不写"选 A 不选 B"这类无语义的结论；
 *   - 顺序按审计 rank（P0 内 1–19），不按题号。
 */
export interface DisambiguationPair {
  readonly a: string;
  readonly b: string;
  readonly aUse: string;
  readonly bUse: string;
  /** 审计里的混淆诱因（仅供维护与文档引用，不进正文）。 */
  readonly risk: string;
}

export const DISAMBIGUATION_PAIRS: readonly DisambiguationPair[] = [
  {
    a: 'ic4r_circrna',
    b: 'ic4r_lncrna',
    aUse: 'ic4r_circrna 用于环状 RNA 记录（编号含 Circ，或问题明确说环状/circRNA）',
    bUse: 'ic4r_lncrna 用于长链非编码 RNA 记录（编号含 Lnc，或问题明确说 lncRNA）',
    risk: '两者都只按 accession 取水稻记录，ID 里的 Circ/Lnc 是唯一区分',
  },
  {
    a: 'aragwas_study_associations',
    b: 'aragwas_gene_associations',
    aUse: 'aragwas_study_associations 用于按 study_id 取整个 study 的元数据/阈值/顶层关联',
    bUse: 'aragwas_gene_associations 用于按基因 ID（AGI）取该基因附近的显著关联位点',
    risk: '两者共享关联/显著/MAF 等 7 个同名筛选参数，区别只在 study_id vs gene_id',
  },
  {
    a: 'onekg_accessions',
    b: 'onekg_accession',
    aUse: 'onekg_accessions 用于按生态型/admixture 组筛出一**组** accession',
    bUse: 'onekg_accession 用于取**单个** accession 的元数据',
    risk: '单复数只差一个 s，两者都接受生态型名',
  },
  {
    a: 'gprofiler_convert',
    b: 'gprofiler_orth',
    aUse: 'gprofiler_convert 用于**同一物种内**的 ID 命名空间转换',
    bUse: 'gprofiler_orth 用于**跨物种**直系同源映射（g:Orth）',
    risk: '必填参数完全相同（organism/target/query），target 的含义不同',
  },
  {
    a: 'quickgo_annotations',
    b: 'quickgo_term_genes',
    aUse: 'quickgo_annotations 用于「基因产物 → 它被注释到哪些 GO term」',
    bUse: 'quickgo_term_genes 用于「GO term → 被注释到它的基因清单」',
    risk: '都围绕 GO term + taxonId，方向相反',
  },
  {
    a: 'ensemblplants_sequence',
    b: 'ensemblplants_xrefs',
    aUse: 'ensemblplants_sequence 用于取基因/转录本/蛋白**序列**（FASTA）',
    bUse: 'ensemblplants_xrefs 用于取到 UniProt/Entrez 等**外部库编号的映射**',
    risk: '都必填 species、都先查 lookup，问题里的 accession 指代不同',
  },
  {
    a: 'jaspar_motifs',
    b: 'jaspar_tf_family',
    aUse: 'jaspar_motifs 用于列家族下的 **motif 矩阵**清单',
    bUse: 'jaspar_tf_family 用于列家族**成员**（TF 名 + matrix_id）',
    risk: '都接受 tf_class/tf_family/species/version，返回物不同',
  },
  {
    a: 'alphafold_model',
    b: 'pdbe_uniprot_structures',
    aUse: 'alphafold_model 用于 **AlphaFold 预测模型**（pLDDT/模型版本/残基）',
    bUse: 'pdbe_uniprot_structures 用于 **PDB 实验解析结构**（条目/链覆盖）',
    risk: '都只吃一个 UniProt accession、都讲结构与覆盖残基',
  },
  {
    a: 'bar_interactions',
    b: 'thalemine_interactions',
    aUse: 'bar_interactions 用于 BAR 收录的互作（含检测方法，locus/AGI 入口）',
    bUse: 'thalemine_interactions 用于 ThaleMine 的拟南芥策展互作（AGI 入口）',
    risk: '都支持拟南芥、都返回策展互作/检测方法/PubMed',
  },
  {
    a: 'string_resolve_ids',
    b: 'string_interaction_partners',
    aUse: 'string_resolve_ids 用于把蛋白/基因 ID **解析成 STRING id**',
    bUse: 'string_interaction_partners 用于按 STRING id 取**互作伙伴与分数**',
    risk: '都必填 species、都围绕 stringId，一步是解析、一步是取边',
  },
  {
    a: 'maizegdb_locus',
    b: 'maizegdb_gene',
    aUse: 'maizegdb_locus 用于按 gene model/locus 名取 **locus 包含的 gene model**',
    bUse: 'maizegdb_gene 用于取**单个 gene model** 的结构与位置',
    risk: '都接受 B73 v5 gene model ID',
  },
  {
    a: 'plantcyc_pathways',
    b: 'plantcyc_pathway',
    aUse: 'plantcyc_pathways 用于在指定 database 里按**关键词检索**通路',
    bUse: 'plantcyc_pathway 用于按 **pathway_id** 取单条通路明细',
    risk: '都必填 database、都讲通路 ID/名称/反应数',
  },
  {
    a: 'wheatomics_convert_gene_ids',
    b: 'wheatpanref_gene_id_convert',
    aUse: 'wheatomics_convert_gene_ids 用于**同一基因注释版本**（03G/02G）换算',
    bUse: 'wheatpanref_gene_id_convert 用于 **39 个基因组之间的同行映射**（必须给 source/target）',
    risk: '都叫小麦 ID 转换，入口参数不同',
  },
  {
    a: 'plantreactome_pathways',
    b: 'plantcyc_pathways',
    aUse: 'plantreactome_pathways 用于 **Plant Reactome** 物种的通路清单',
    bUse: 'plantcyc_pathways 用于 **PlantCyc/PMN 指定 database**（aracyc/oryzacyc）的通路清单',
    risk: '都返回"物种的通路清单"，都支持关键词 query',
  },
  {
    a: 'wheatomics_cross_species_homologs',
    b: 'ensemblplants_homology',
    aUse: 'wheatomics_cross_species_homologs 用于**小麦基因**到目标物种的同源（BLAST）',
    bUse: 'ensemblplants_homology 用于 Ensembl Plants 的 ortholog/paralog（输入 Ensembl 基因 ID）',
    risk: '都回答"某基因在目标物种的同源基因"',
  },
  {
    a: 'wheatomics_search_papers',
    b: 'europepmc_search',
    aUse: 'wheatomics_search_papers 用于 WheatOmics **平台精选的小麦族文献**',
    bUse: 'europepmc_search 用于 **Europe PMC 全库**文献检索',
    risk: '都是关键词文献检索，库的覆盖范围不同',
  },
  {
    a: 'wheatomics_enrichment',
    b: 'gprofiler_enrich',
    aUse: 'wheatomics_enrichment 用于**小麦**基因列表 + 固定小麦背景的富集',
    bUse: 'gprofiler_enrich 用于 g:Profiler 支持物种（拟南芥/水稻/玉米/小麦/高粱/大麦）的 g:GOSt 富集',
    risk: '都是超几何 + BH 富集，背景与支持物种不同',
  },
  {
    a: 'wheatomics_expression_query',
    b: 'maizegdb_expression',
    aUse: 'wheatomics_expression_query 用于**小麦**基因的组织/处理表达量',
    bUse: 'maizegdb_expression 用于**玉米 B73** 基因的表达（Walley 2016 v4）',
    risk: '都是"单基因组织表达"，物种与 ID 命名空间不同',
  },
  {
    a: 'pdbe_search_structures',
    b: 'pdbe_uniprot_structures',
    aUse: 'pdbe_search_structures 用于按关键词/物种/方法**通用检索** PDB 条目',
    bUse: 'pdbe_uniprot_structures 用于按 **UniProt accession** 取链级覆盖映射',
    risk: '都是 PDBe 实验结构检索，入口不同',
  },
];

/** 按工具名索引参与的 P0 对（一个工具可能出现在多对里）。 */
export const DISAMBIGUATION_BY_TOOL: ReadonlyMap<string, readonly DisambiguationPair[]> = (() => {
  const map = new Map<string, DisambiguationPair[]>();
  for (const pair of DISAMBIGUATION_PAIRS) {
    for (const tool of [pair.a, pair.b]) {
      const list = map.get(tool) ?? [];
      list.push(pair);
      map.set(tool, list);
    }
  }
  return map;
})();
