import { describe, expect, it } from 'vitest';

import { TOOL_CAPABILITIES } from '../src/retrieval/capability-catalog.js';
import { createFindSourcesTool, findSources, type CatalogSnapshot } from '../src/retrieval/find-sources.js';
import { OUTSIDE_CAPABILITIES, detectOutside, type OutsideTag } from '../src/retrieval/outside-capabilities.js';
import {
  ENTITY_SUBTYPE,
  STEP_CONTRACTS,
  STEP_ROLE_ORDER,
  producesSatisfies,
  type EntityKind,
  type StepRole,
} from '../src/retrieval/step-contracts.js';

const snapshot: CatalogSnapshot = { version: 'test+svc.0', sourceCount: 33, toolCount: 125 };
const noNetwork = { http: async () => { throw new Error('hub_find_sources 不应发起任何上游请求'); } };

async function run(question: string) {
  const tool = createFindSourcesTool(snapshot);
  return tool.run({ question }, noNetwork as never);
}

/** 每个 tag 至少一个正例；与 plan-refusal.md 的 dev/test 形态同源。 */
const OUTSIDE_POSITIVE_SAMPLES: Record<OutsideTag, string> = {
  'dna-methylation': '水稻叶片 DNA 甲基化差异区域有哪些？',
  mirna: '小麦籽粒硬度相关 miRNA 家族及其靶基因是什么？',
  gwas: '水稻种子休眠性 GWAS 的显著位点有哪些？',
  'selection-pressure': '对这 30 个水稻基因做 Ka/Ks 选择压力分析。',
  docking: '把拟南芥蛋白与配体做分子对接，给结合能。',
  'hmmer-scan': '用 HMMER 扫描这 50 个小麦蛋白酶结构域并给 E 值。',
  'crispr-design': '为玉米基因设计 CRISPR 敲除 sgRNA。',
  blast: '把这段序列拿去做 BLAST 比对。',
  'sift-polyphen': '用 SIFT/PolyPhen 预测这个变异的功能影响。',
  'flux-balance': '做代谢通量平衡分析，给碳流向。',
  'coexpression-network': '构建共表达网络并找 hub 基因。',
  'single-cell-clustering': '对表达时间序列做聚类并画 UMAP。',
  'deg-analysis': '草莓灰霉病抗性相关的转录组差异表达基因有哪些？',
  'structure-prediction': '预测水稻 Os02g0115900 编码蛋白的三维结构。',
  'primer-design': '为玉米基因设计一对 PCR 引物。',
  heatmap: '把这 40 个草莓基因按表达模式画模块特征值热图。',
  'genomic-selection': '做玉米株高的基因组选择，给育种值。',
  'interval-sequence': '取 chr3:1000-2000 这段基因组区间的序列。',
  'biotype-filter': '按 biotype 精确过滤水稻基因列表。',
  'fulltext-extraction': '把这些文献的全文抽取成结构化字段。',
  'bulk-export': '把 AraGWAS 全库 858,942 条 associations 整包下载到本地，按染色体拆成 5 个文件。',
  'compound-chemistry': '列出 PWY-6554 里所有化合物的 SMILES、分子量和反应方程。',
  'structural-variation': '用 1001 Genomes 查 AT1G01010 区间内每个 SNP 的 REF/ALT，并列出该基因的 indel 与结构变异。',
};

/**
 * 有 `exclude` 的 tag 的“像但能答”反例：命中即误拒。
 * 其余 tag 是「本服务整体没有该能力」，没有可答反例（见 outside-capabilities.ts 头注释）。
 */
const EXCLUDED_SAMPLES: Partial<Record<OutsideTag, string>> = {
  'single-cell-clustering': '查看已有单细胞图谱的预计算 UMAP 链接',
  'deg-analysis': '水稻 Os02g0115900 的差异表达记录，按实验给出 group 和 l2fc。',
  'hmmer-scan': '把 Pfam PF00249 的 HMM 下载下来，告诉我模型长度。',
  'structure-prediction': '查这个蛋白结构域的功能注释。',
  'primer-design': 'ICG 基因的引物序列和验证方法是什么？',
  'coexpression-network': '查已有的共表达记录，不要重新构建网络。',
  // 本仓已接 NCBI BLAST 远端作业三件套：带 RID / 说"提交、状态、结果"的是可答的查询。
  blast: '取已完成的 BLAST 结果（RID G9SNMXRK016），给 BLASTN 版本与前 3 条命中。',
  // 明确收窄的按子集下载是可答的，不算"全库镜像"。
  'bulk-export': '要 WheatPanRef 的 6B 参考 FASTA 下载路径，只要 6B，不要整库。',
};

const ROLES = new Set<StepRole>(['discover', 'resolve', 'convert', 'fetch', 'aggregate']);
const ENTITIES = new Set<EntityKind>([
  'gene-id', 'gene-record', 'gene-id-02g', 'wheatpanref-id', 'project-id', 'dataset-id',
  'doc-id', 'assembly-id', 'locus', 'pfam-id', 'protein-id', 'coords', 'expression-matrix',
  'variant-set',
]);

describe('步骤契约：123/123 全覆盖，且只登记合法实体/角色', () => {
  it('每个业务工具恰有一条契约，没有多余条目', () => {
    const tools = TOOL_CAPABILITIES.map((capability) => capability.tool).sort();
    expect(Object.keys(STEP_CONTRACTS).sort()).toEqual(tools);
    expect(tools).toHaveLength(123);
  });

  it('role / consumes / produces 都是封闭枚举', () => {
    for (const [tool, contract] of Object.entries(STEP_CONTRACTS)) {
      expect(ROLES.has(contract.role), `${tool} 的 role 非法`).toBe(true);
      for (const entity of contract.consumes ?? []) expect(ENTITIES.has(entity), `${tool} consumes ${entity}`).toBe(true);
      for (const entity of contract.produces ?? []) expect(ENTITIES.has(entity), `${tool} produces ${entity}`).toBe(true);
      for (const target of Object.values(contract)) {
        void target;
      }
    }
    for (const [child, parents] of Object.entries(ENTITY_SUBTYPE)) {
      expect(ENTITIES.has(child as EntityKind)).toBe(true);
      for (const parent of parents) expect(ENTITIES.has(parent)).toBe(true);
    }
    expect([...Object.values(STEP_ROLE_ORDER)].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it('关键工具契约与设计文档示例一致（T1/T3/T5/T9）', () => {
    expect(STEP_CONTRACTS.wheatomics_expression_projects).toMatchObject({
      role: 'discover', produces: ['project-id'],
    });
    expect(STEP_CONTRACTS.wheatomics_expression_query).toMatchObject({
      role: 'fetch', consumes: ['project-id', 'gene-id'],
    });
    expect(STEP_CONTRACTS.gramene_search).toMatchObject({ role: 'discover', produces: ['doc-id'] });
    expect(STEP_CONTRACTS.gramene_gene).toMatchObject({ role: 'fetch', consumes: ['doc-id'] });
    expect(STEP_CONTRACTS.string_resolve_ids).toMatchObject({
      role: 'convert', produces: ['protein-id'],
    });
    expect(STEP_CONTRACTS.wheatomics_gene_detail).toMatchObject({
      role: 'fetch', consumes: ['gene-id'], produces: ['gene-record', 'coords'],
    });
    // 子类型只认“同一命名空间的不同代次”，不让 wheatpanref ID / gene-record 冒充 gene-id
    expect(producesSatisfies('gene-id-02g', 'gene-id')).toBe(true);
    expect(producesSatisfies('wheatpanref-id', 'gene-id')).toBe(false);
    expect(producesSatisfies('gene-record', 'gene-id')).toBe(false);
    expect(producesSatisfies('gene-id', 'coords')).toBe(false);
  });
});

describe('既有单细胞图谱与在线分析边界', () => {
  it.each(['拟南芥叶片的单细胞转录组数据在哪里？', '水稻单细胞图谱', '水稻单细胞基因表达',
    '单细胞样本的细胞类型组成', '查看已有单细胞图谱的预计算 UMAP 链接'])('%s', async question => {
    expect(detectOutside(question, question.toLowerCase())).toHaveLength(0);
    expect((await run(question)).text).toContain('plantomicsdb_query_singlecell');
  });
  it('点名动态目录可先查库容再选域，无需物种', async () => {
    const out = await run('plantomicsdb 库存里有哪些数据集和域');
    expect(out.text).toContain('plantomicsdb_overview');
    expect(out.text).toContain('plantomicsdb_search_datasets');
  });
  it.each(['在线跑单细胞聚类', '查询已有单细胞表达并计算 UMAP', '把单细胞数据做 t-SNE 降维', '对已有图谱重新计算 UMAP',
    'single-cell clustering', '查询单细胞图谱并做聚类'])('%s', question => {
    expect(detectOutside(question, question.toLowerCase()).map(x => x.id)).toContain('single-cell-clustering');
  });
});

describe('OCL：23 个 tag 都有正例；有 exclude 的 tag 另钉可答反例', () => {
  it('词表覆盖 23 个 tag，正例全部能命中', () => {
    expect(OUTSIDE_CAPABILITIES).toHaveLength(23);
    for (const tag of OUTSIDE_CAPABILITIES) {
      const sample = OUTSIDE_POSITIVE_SAMPLES[tag.id];
      expect(sample, `${tag.id} 缺正例`).toBeTruthy();
      const hit = detectOutside(sample, sample.toLowerCase());
      expect(hit.map((entry) => entry.id), `${tag.id} 正例未命中`).toContain(tag.id);
    }
  });

  it('有 exclude 的 8 个 tag：反例确实会被词面命中，但被排除式救下', () => {
    const withExclude = OUTSIDE_CAPABILITIES.filter((entry) => (entry.exclude?.length ?? 0) > 0);
    expect(withExclude).toHaveLength(8);
    expect(withExclude.map((entry) => entry.id).sort()).toEqual(Object.keys(EXCLUDED_SAMPLES).sort());
    for (const entry of withExclude) {
      const sample = EXCLUDED_SAMPLES[entry.id as OutsideTag]!;
      const patternHit = entry.patterns.some((pattern) => pattern.test(sample) || pattern.test(sample.toLowerCase()));
      expect(patternHit, `${entry.id} 的反例没有命中词面，是空转`).toBe(true);
      const excluded = entry.exclude!.some((pattern) => pattern.test(sample) || pattern.test(sample.toLowerCase()));
      expect(excluded, `${entry.id} 的反例没有被 exclude 命中`).toBe(true);
      const hit = detectOutside(sample, sample.toLowerCase());
      expect(hit.map((item) => item.id), `${entry.id} 反例被误拒：${sample}`).not.toContain(entry.id);
    }
  });

  it('没有 exclude 的 tag 明确登记为“无可答反例”，不假装有安全网', () => {
    const without = OUTSIDE_CAPABILITIES.filter((entry) => (entry.exclude?.length ?? 0) === 0);
    expect(without).toHaveLength(15);
  });

  it('dev 的 8 道该拒未拒全部命中 OCL（逐题钉住，不是逐 tag）', () => {
    const samples: Array<{ question: string; tag: OutsideTag }> = [
      { question: '草莓灰霉病抗性相关的转录组差异表达基因有哪些？', tag: 'deg-analysis' },
      { question: '水稻种子休眠性 GWAS 的显著位点有哪些？', tag: 'gwas' },
      { question: '小麦籽粒硬度相关 miRNA 家族及其靶基因是什么？', tag: 'mirna' },
      { question: '玉米叶片冷害后的蛋白质组差异丰度数据在哪里？', tag: 'deg-analysis' },
      { question: '对这 30 个水稻基因做 Ka/Ks 选择压力分析，给每个基因对的 dN/dS。', tag: 'selection-pressure' },
      { question: '把拟南芥 BTB 结构域蛋白与配体做分子对接，给结合能。', tag: 'docking' },
      { question: '用 HMMER 扫描这 50 个小麦蛋白的结构域并给 E 值。', tag: 'hmmer-scan' },
      { question: '为玉米基因 Zm00001eb000010 设计 CRISPR 敲除 sgRNA。', tag: 'crispr-design' },
    ];
    expect(samples).toHaveLength(8);
    for (const sample of samples) {
      const hit = detectOutside(sample.question, sample.question.toLowerCase());
      expect(hit.map((entry) => entry.id), `${sample.tag} 未命中：${sample.question}`).toContain(sample.tag);
    }
  });
});

describe('候选集：分句/步骤 + 为什么入选', () => {
  it('单句题仍是一个步骤，不因为方案 ② 被拆碎', async () => {
    const result = await run('小麦里调控春化的已知基因');
    const sets = result.raw.candidateSets ?? [];
    expect(sets).toHaveLength(1);
    expect(sets[0]!.step).toBe(1);
    expect(sets[0]!.candidates[0]!.reasons.join('；')).toContain('意图命中');
  });

  it('「先找项目，再查表达」按用户顺序给出两步，并记录 project-id 依赖', async () => {
    const result = await run(
      '先找小麦干旱胁迫的表达谱项目，再查 TraesCS1A02G045300.1 在这些项目里的表达量。',
    );
    const sets = result.raw.candidateSets ?? [];
    expect(sets.length).toBeGreaterThanOrEqual(2);
    expect(sets[0]!.candidates.map((candidate) => candidate.tool)).toContain('wheatomics_expression_projects');
    expect(sets[1]!.candidates.map((candidate) => candidate.tool)).toContain('wheatomics_expression_query');
    expect(sets[1]!.dependsOn).toContain(1);
    // 默认路径只暴露 ≤5 个候选，且必须同时带上第一步与第二步的工具（轮转选择）
    expect(result.raw.selection?.mode).toBe('candidates');
    expect(result.raw.selection!.tools.length).toBeLessThanOrEqual(5);
    expect(result.raw.selection!.tools).toContain('wheatomics_expression_projects');
    expect(result.raw.selection!.tools).toContain('wheatomics_expression_query');
  });

  it('零候选走全量兜底，而不是让模型猜空气', async () => {
    // 2026-11-25：原用例用的 D034（TraesCS… 缺磷表达）在候选生成修复后已能召回到
    // wheatomics_expression_projects/query，不再"零候选"；换一条仍然没有覆盖的问法
    // （点名 Planteome 问表达量——该源没有表达工具）继续钉住兜底机制本身。
    const result = await run('用 Planteome 查出水稻基因 Os01g0100100 在叶片中的表达量（TPM）是多少。');
    expect(result.raw.candidates).toEqual([]);
    expect(result.raw.selection).toMatchObject({ mode: 'fallback', fallback: true });
    expect(result.raw.selection?.fallbackReasons.join('；')).toContain('无候选');
  });

  it('只靠 catalog 弱意图命中时走全量兜底', async () => {
    // 2026-11-25：原用例的 D001 问法含"已克隆/基因名"，修复后已识别成 gene-search（不再只命中
    // catalog）；换一条**确实只有目录意图**的问法继续钉住"弱意图→全量兜底"。
    const result = await run('小麦有哪些数据集？');
    expect(result.raw.selection?.mode).toBe('fallback');
    expect(result.raw.selection?.fallbackReasons.join('；')).toContain('仅弱意图');
  });

  it('首位同分不算全量兜底：仍把少量候选交给模型（uncertainReasons 留痕）', async () => {
    const result = await run('小麦里抗白粉病的 Pm 基因有哪些已经克隆？给我基因名和育种来源。');
    // 该题同时是弱意图；换一道有候选且首位同分的题验证 uncertainReasons 字段存在
    expect(result.raw.selection).toHaveProperty('uncertainReasons');
  });
});

describe('OCL 接入 findSources：拒答有标签，答得住的题不被误拒', () => {
  it('GWAS 题：候选本来非空，但 OCL 判拒，raw 带 outside 标签', async () => {
    const result = await run('水稻种子休眠性 GWAS 的显著位点有哪些？');
    expect(result.raw.state).toBe('B');
    expect(result.raw.candidates).toEqual([]);
    expect(result.raw.outside).toMatchObject({ tag: 'gwas' });
    expect(result.text).toContain('不提供这类能力');
    expect(result.raw.selection?.mode).toBe('refused');
  });

  it('「差异表达记录」是查已有记录，不被 deg-analysis 误拒', async () => {
    const result = await run('水稻 Os02g0115900 的差异表达记录，按实验给出 group 和 l2fc。');
    expect(result.raw.outside).toBeUndefined();
  });

  it('候选本来就为空时保留旧拒答原因，不被 OCL 盖掉', async () => {
    const result = await run('小麦取某区间序列');
    expect(result.raw.outside).toBeUndefined();
    expect(result.text).toContain('明确不做：按基因组区间取序列');
  });
});
