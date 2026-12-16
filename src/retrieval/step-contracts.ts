/**
 * 工具级步骤契约（方案 ② 的候选生成基础）。
 *
 * 只描述「这个工具在一次多步查询里接在谁后面、答完能交给下一步什么」，
 * **不描述上游是否可用、也不替代意图识别**。设计见
 * `docs/retrieval-arch-redesign-2026-11-22/plan-multistep.md` §2.1。
 *
 * 约定：
 *   - `consumes/produces` 只列实体类型，不列工具名——否则会退化成
 *     「A 工具必须接 B 工具」的硬编码，同源/跨源的同角色工具不能互换；
 *   - `role` 只用于兜底排序与「缺前件」判断，不替代用户写的分句顺序；
 *   - `ENTITY_SUBTYPE` 只登记「同一命名空间的不同代次」（02G 是 gene-id 的子类型）。
 *     wheatpanref ID、gene-record 都**不是** gene-id 的子类型，不能互相满足。
 */

/** 工具在一次查询里扮演的角色。 */
export type StepRole = 'discover' | 'resolve' | 'convert' | 'fetch' | 'aggregate';

/** 步骤之间传递的实体类型；只列会影响先后顺序的，不追求完整本体。 */
export type EntityKind =
  | 'gene-id'
  | 'gene-record'
  | 'gene-id-02g'
  | 'wheatpanref-id'
  | 'project-id'
  | 'dataset-id'
  | 'doc-id'
  | 'assembly-id'
  | 'locus'
  | 'pfam-id'
  | 'protein-id'
  | 'coords'
  | 'expression-matrix'
  | 'variant-set';

/** 子类型：`produces` 的值可以满足 `consumes` 的父类型。 */
export const ENTITY_SUBTYPE: Readonly<Partial<Record<EntityKind, readonly EntityKind[]>>> = {
  'gene-id-02g': ['gene-id'],
};

export interface StepContract {
  /** 该工具在流水线里的角色。 */
  readonly role: StepRole;
  /** 必须先拿到的实体；空 = 不依赖前步。 */
  readonly consumes?: readonly EntityKind[];
  /** 答完后能交给下一步的实体。 */
  readonly produces?: readonly EntityKind[];
  /** 同 role 内的稳定次序；只在同一分句、无依赖边时兜底使用。 */
  readonly order?: number;
}

/** 兜底排序：仅用于「同一分句、无依赖边」的情形，不能覆盖用户写的分句顺序。 */
export const STEP_ROLE_ORDER: Readonly<Record<StepRole, number>> = {
  discover: 0,
  resolve: 1,
  convert: 2,
  fetch: 3,
  aggregate: 4,
};

/**
 * 123 个业务工具的步骤契约。
 *
 * 每条都按「工具声明的真实能力」登记，不按题号登记；新增工具时必须同时补这里，
 * 由 `test/retrieval-stage2.test.ts` 的目录一致性断言盯住（缺一条就红）。
 */
export const STEP_CONTRACTS: Readonly<Record<string, StepContract>> = {
  // ---- wheatomics（小麦族）----
  wheatomics_search_known_genes: { role: 'discover', produces: ['gene-id'] },
  wheatomics_gene_detail: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-record', 'coords'] },
  wheatomics_expression_projects: { role: 'discover', produces: ['project-id'] },
  wheatomics_expression_query: {
    role: 'fetch',
    consumes: ['project-id', 'gene-id'],
    produces: ['expression-matrix'],
  },
  wheatomics_search_papers: { role: 'discover' },
  wheatomics_convert_gene_ids: { role: 'convert', consumes: ['gene-id'], produces: ['gene-id-02g'] },
  wheatomics_cross_species_homologs: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-id'] },
  wheatomics_variant_datasets: { role: 'discover', produces: ['dataset-id'] },
  wheatomics_variant_query: {
    role: 'fetch',
    consumes: ['dataset-id', 'coords'],
    produces: ['variant-set'],
  },
  wheatomics_synteny: { role: 'fetch', consumes: ['gene-id', 'assembly-id'], produces: ['coords'] },
  wheatomics_ppi: { role: 'fetch', consumes: ['gene-id', 'protein-id'], produces: ['protein-id'] },
  wheatomics_regulatory: { role: 'fetch', consumes: ['gene-id'] },
  wheatomics_enrichment: { role: 'aggregate', consumes: ['gene-id'] },
  wheatomics_gene_annotation: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-record'] },
  wheatomics_sequence: { role: 'fetch', consumes: ['gene-id'] },
  wheatomics_orthofinder_lookup: { role: 'resolve', consumes: ['gene-id'], produces: ['gene-record'] },

  // ---- strawberry（草莓及相关病原）----
  strawberry_catalog: { role: 'discover', produces: ['assembly-id'] },
  strawberry_gene_lookup: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-record'] },
  strawberry_expression: { role: 'fetch', consumes: ['gene-id'], produces: ['expression-matrix'] },
  strawberry_synteny: { role: 'fetch', consumes: ['gene-id', 'assembly-id'], produces: ['coords'] },
  strawberry_tf_members: { role: 'discover', produces: ['gene-id'] },

  // ---- gwh（按精确 ID）----
  gwh_assembly_lookup: { role: 'resolve', consumes: ['assembly-id'], produces: ['assembly-id'] },
  gwh_project_sample_lookup: { role: 'resolve', consumes: ['project-id'], produces: ['project-id'] },

  // ---- icg（示例非承诺：仅实测玉米）----
  icg_lookup: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-record'] },
  icg_species_list: { role: 'discover' },

  // ---- ic4r（粳稻）----
  ic4r_gene: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-record', 'coords'] },
  ic4r_annotation: { role: 'fetch', consumes: ['gene-id'] },
  ic4r_circrna: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-record'] },
  ic4r_lncrna: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-record'] },
  ic4r_id_convert: { role: 'convert', consumes: ['gene-id'], produces: ['gene-id'] },
  ic4r_gene_list: { role: 'discover', produces: ['locus'] },
  ic4r_bulk_download: { role: 'aggregate' },

  // ---- gramene（实测水稻）----
  gramene_search: { role: 'discover', produces: ['doc-id'] },
  gramene_gene: { role: 'fetch', consumes: ['doc-id'], produces: ['gene-record'] },
  gramene_expression: {
    role: 'fetch',
    consumes: ['doc-id', 'gene-id'],
    produces: ['expression-matrix'],
  },
  gramene_taxonomy: { role: 'resolve' },

  // ---- scod（甘蔗）----
  scod_genome_list: { role: 'discover', produces: ['assembly-id'] },
  scod_gene_region: { role: 'fetch', consumes: ['assembly-id', 'coords'], produces: ['gene-id'] },

  // ---- ensemblplants（实测四物种）----
  ensemblplants_lookup_gene: { role: 'resolve', consumes: ['gene-id'], produces: ['gene-record'] },
  ensemblplants_sequence: { role: 'fetch', consumes: ['gene-record', 'gene-id'] },
  ensemblplants_xrefs: { role: 'convert', consumes: ['gene-record', 'gene-id'], produces: ['protein-id'] },
  ensemblplants_homology: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-id'] },
  ensemblplants_reference_proteome: { role: 'aggregate' },

  // ---- string（蛋白互作）----
  string_resolve_ids: { role: 'convert', consumes: ['gene-id', 'protein-id'], produces: ['protein-id'] },
  string_interaction_partners: { role: 'fetch', consumes: ['protein-id'], produces: ['protein-id'] },

  // ---- uniprot ----
  uniprot_search_proteins: { role: 'discover', produces: ['protein-id'] },
  uniprot_get_entry: { role: 'fetch', consumes: ['protein-id'], produces: ['gene-record'] },

  // ---- interpro（参考数据集）----
  interpro_get_hmm: { role: 'fetch', consumes: ['pfam-id'] },

  // ---- wheatpanref ----
  wheatpanref_gene_id_convert: { role: 'convert', consumes: ['gene-id'], produces: ['wheatpanref-id'] },
  wheatpanref_liftover: { role: 'convert', consumes: ['coords', 'assembly-id'], produces: ['coords'] },
  wheatpanref_bulk_download: { role: 'aggregate' },

  // ---- gxa（Expression Atlas）----
  gxa_list_experiments: { role: 'discover', produces: ['dataset-id'] },
  gxa_expression_matrix: { role: 'fetch', consumes: ['dataset-id'], produces: ['expression-matrix'] },
  gxa_annotate_samples: { role: 'fetch', consumes: ['dataset-id'] },

  // ---- kewpaftol（Kew Tree of Life；树文件与物种树/基因树对照，不接本仓其它源的实体链）----
  // 不声明 produces：树的 tip 是 Order_Family_Genus_Species_Sequence_ID / Angiosperms353 gene ID，
  // 都不是这里的实体类型（gene-id 特指物种基因模型 ID），不能冒充下一步的输入。
  kewpaftol_tree_list: { role: 'discover' },
  kewpaftol_tree_get: { role: 'fetch' },
  kewpaftol_tree_annotate: { role: 'fetch' },
  kewpaftol_tree_taxon_overlap: { role: 'aggregate' },

  // ---- plantreactome（第 15 源；通路 stId 借用 doc-id，不新增实体类型）----
  plantreactome_species: { role: 'discover' },
  plantreactome_pathways: { role: 'discover', produces: ['doc-id'] },
  plantreactome_pathway: { role: 'fetch', consumes: ['doc-id'] },
  plantreactome_gene_pathways: { role: 'convert', consumes: ['gene-id'], produces: ['doc-id'] },

  // ---- jaspar（TF 结合矩阵；matrix_id 不是本仓其它源的实体类型，故不声明 produces/consumes）----
  jaspar_motifs: { role: 'discover' },
  jaspar_motif: { role: 'fetch' },
  jaspar_tf_family: { role: 'discover' },
  // ---- alphafold（第 17 源；按 UniProt protein-id 取预测结构；不产生本仓其它实体）----
  alphafold_model: { role: 'fetch', consumes: ['protein-id'] },
  alphafold_confidence: { role: 'fetch', consumes: ['protein-id'] },
  alphafold_file: { role: 'fetch', consumes: ['protein-id'] },

  // ---- quickgo（第 18 源；GO 注释/term；不新增实体类型）----
  // annotations 可按 geneProductId 或 taxonId 起步，geneProductId 不是必填前件，故不声明 consumes；
  // term 本体不接任何实体；term_genes 的输出是 UniProt accession 列表，可交给 protein-id 类工具。
  quickgo_annotations: { role: 'fetch' },
  quickgo_term: { role: 'fetch' },
  quickgo_term_genes: { role: 'aggregate', produces: ['protein-id'] },

  // ---- bar（第 19 源；名称→locus / dataset 目录 / 表达值 / 互作 / 定位）----
  bar_search: { role: 'convert', produces: ['gene-id', 'locus'] },
  bar_expression_datasets: { role: 'discover', produces: ['dataset-id'] },
  bar_expression: { role: 'fetch', consumes: ['gene-id', 'dataset-id'], produces: ['expression-matrix'] },
  bar_interactions: { role: 'fetch', consumes: ['gene-id'], produces: ['protein-id'] },
  bar_localization: { role: 'fetch', consumes: ['gene-id'] },

  // ---- orthodb（跨物种直系同源组；OG ID 不是本仓已有的实体类型）----
  // 不声明 consumes/produces：OG ID 是 OrthoDB 自己的 <cluster>at<taxid>，既不是 gene-id，
  // 也不保证与其它源的基因模型 ID 对齐；按 Kew 的先例只登记角色，不冒充实体链。
  orthodb_search: { role: 'discover' },
  orthodb_og: { role: 'fetch' },
  orthodb_species: { role: 'discover' },

  // ---- planteome（本体术语与注释；术语 accession / 实体名都不是本仓登记的实体类型）----
  // 不声明 produces：term ID 与 bioentity 名都不属于 EntityKind，不能冒充 gene-id/protein-id。
  planteome_terms: { role: 'discover' },
  planteome_term: { role: 'fetch' },
  planteome_annotations: { role: 'aggregate' },

  // ---- europepmc（文献证据层；PMID/PMCID/DOI 统一借用 doc-id，不新增实体类型）----
  // 检索产生 doc-id，记录/引用消费 doc-id；被引列表里的条目仍是文献，可再交给 record。
  europepmc_search: { role: 'discover', produces: ['doc-id'] },
  europepmc_record: { role: 'fetch', consumes: ['doc-id'] },
  europepmc_cite: { role: 'fetch', consumes: ['doc-id'], produces: ['doc-id'] },

  // ---- thalemine（拟南芥；AGI/symbol 查询，互作伙伴仍是基因级 AGI）----
  thalemine_gene: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-record'] },
  thalemine_interactions: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-id'] },
  thalemine_generif: { role: 'fetch', consumes: ['gene-id'] },
  // ---- phytozome（JGI 文件目录）----
  phytozome_search_genomes: { role: 'discover', produces: ['assembly-id'] },
  phytozome_genome: { role: 'fetch', consumes: ['assembly-id'], produces: ['assembly-id'] },
  phytozome_files: { role: 'fetch', consumes: ['assembly-id'] },
  // ---- panther（基因→家族/亚家族；家族→成员；家族→GO；family ID 不是本仓实体）----
  // classify 接 gene-id；family/go 以 PTHR family 为入参，不声明 consumes/produces，
  // 避免把 family ID 冒充成 gene-id/protein-id。
  panther_classify: { role: 'fetch', consumes: ['gene-id'] },
  panther_family: { role: 'discover' },
  panther_go: { role: 'aggregate' },

  // ---- pdbe（实验结构条目；PDB ID 不是本仓登记的实体类型）----
  // 检索/映射都从物种名或 UniProt accession 起步；UniProt→结构映射把 protein-id 当输入，
  // 但不 produce 新的 EntityKind（PDB ID 不在词表里），不冒充实体链。
  pdbe_search_structures: { role: 'discover' },
  pdbe_entry_details: { role: 'fetch' },
  pdbe_uniprot_structures: { role: 'fetch', consumes: ['protein-id'] },
  // ---- gprofiler（第 26 源；g:GOSt 富集 / g:Convert ID 转换 / g:Orth 同源映射）----
  // 富集需要一组 gene-id 起步；转换与同源映射都产出 gene-id 类实体（不区分物种命名空间）。
  gprofiler_enrich: { role: 'aggregate', consumes: ['gene-id'] },
  gprofiler_convert: { role: 'convert', consumes: ['gene-id'], produces: ['gene-id'] },
  gprofiler_orth: { role: 'fetch', consumes: ['gene-id'], produces: ['gene-id'] },
  // ---- plantcyc（PlantCyc/PMN 代谢通路；database id 与 pathway id 都不是本仓登记的实体类型）----
  // 不声明 consumes/produces：database id 是 PMN 目录里的文件名前缀，pathway ID 是 Pathway Tools frame ID，
  // 既不是 dataset-id 也不是 gene-id；按 Kew/OrthoDB 的先例只登记角色，不冒充实体链。
  plantcyc_databases: { role: 'discover' },
  plantcyc_pathways: { role: 'discover' },
  plantcyc_pathway: { role: 'fetch' },
  // ---- aragwas（拟南芥 GWAS；study ID 不是 EntityKind，基因侧只声明 consumes gene-id）----
  aragwas_search: { role: 'discover' },
  aragwas_study_associations: { role: 'fetch' },
  aragwas_gene_associations: { role: 'fetch', consumes: ['gene-id'] },

  // ---- ncbiblast（序列相似性比对；RID 不是本仓登记的实体类型）----
  // submit 起一条异步链（RID 是上游自己的句柄，不是 gene-id/protein-id），status/results 只消费 RID；
  // 命中 accession 可能是核酸或蛋白 accession，不能无条件冒充 gene-id/protein-id，故不声明 produces。
  ncbiblast_submit: { role: 'discover' },
  ncbiblast_status: { role: 'fetch' },
  ncbiblast_results: { role: 'fetch' },
  // ---- maizegdb（B73 v5 结构/位置；locus 关联；Walley 2016 v4 表达）----
  // locus 名不是本仓登记的实体类型：locus 工具可从 gene-id 出发，也接受文本 locus 名。
  maizegdb_gene: { role: 'fetch', consumes: ['gene-id'] },
  maizegdb_expression: { role: 'fetch', consumes: ['gene-id'] },
  maizegdb_locus: { role: 'discover', consumes: ['gene-id'], produces: ['gene-id'] },
  plantomicsdb_overview: { role: 'discover' },
  plantomicsdb_search_datasets: { role: 'discover', produces: ['dataset-id', 'assembly-id'] },
  plantomicsdb_search_samples: { role: 'discover' },
  plantomicsdb_search_genes: { role: 'discover', consumes: ['assembly-id'], produces: ['gene-id', 'coords'] },
  plantomicsdb_get_gene_info: { role: 'fetch', consumes: ['assembly-id', 'gene-id'], produces: ['gene-record', 'coords'] },
  plantomicsdb_query_expression: { role: 'fetch', consumes: ['dataset-id', 'gene-id'], produces: ['expression-matrix'] },
  plantomicsdb_query_variants: { role: 'fetch', consumes: ['dataset-id'], produces: ['variant-set'] },
  // list 自身可以发现 dataset_id，不要求前一步。
  plantomicsdb_query_singlecell: { role: 'fetch', produces: ['dataset-id', 'expression-matrix'] },
  // ---- onekg（拟南芥自然变异；区间或 TAIR10 基因 ID → variant-set；accession 元数据）----
  // onekg_variants 两种入参都能独立使用（gene 或 chrom/start/end），不声明 consumes，
  // 避免把“按区间查”误判成必须先有 gene-id；产出的是位点集合，不是 gene-record。
  onekg_variants: { role: 'fetch', produces: ['variant-set'] },
  onekg_accessions: { role: 'discover' },
  onekg_accession: { role: 'fetch' },
};

/** `produces` 是否满足 `consumes`（含已登记的子类型）。 */
export function producesSatisfies(
  produced: EntityKind | undefined,
  consumed: EntityKind | undefined,
): boolean {
  if (!produced || !consumed) return false;
  if (produced === consumed) return true;
  return (ENTITY_SUBTYPE[produced] ?? []).includes(consumed);
}

/** 该工具登记的步骤契约；查不到时返回 undefined（调用方决定如何降级）。 */
export function stepContractOf(tool: string): StepContract | undefined {
  return STEP_CONTRACTS[tool];
}
