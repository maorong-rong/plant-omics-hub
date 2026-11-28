import { describe, expect, it } from 'vitest';

import {
  SOURCE_NAME_ALIASES,
  SOURCE_ONLY_SPECIES,
  TOOL_CAPABILITIES,
  detectIdentifierNamespaces,
  detectIntents,
} from '../src/retrieval/capability-catalog.js';
import { createFindSourcesTool, type CatalogSnapshot } from '../src/retrieval/find-sources.js';

/**
 * 候选生成（2026-11-25 第 2 轮）：编号命名空间 / 单物种源 / 意图词边界。
 *
 * 审计（此前的审计 §5.2）的 65 道 0 候选题里，绝大多数**不是排太后，而是源没进候选**。
 * 这一组用例钉住"让源进候选"的三条通用规则的效果，不按题号写分支：
 *   ① 编号本身能证明物种/源/记录类型（`TraesCS…`、`Pfam`、`GO:`、`MA…`、`E-MTAB…`）；
 *   ② 点名单物种源时，源名就是物种证据（`WheatPanRef 的 6B …` → 小麦）；
 *   ③ ASCII 意图词按词边界匹配（`projected` 不得命中 `project`）。
 */

const snapshot: CatalogSnapshot = { version: 'test+svc.0', sourceCount: 32, toolCount: 117 };
const noNetwork = { http: async () => { throw new Error('hub_find_sources 不应发起任何上游请求'); } };

async function run(question: string) {
  const tool = createFindSourcesTool(snapshot);
  return tool.run({ question }, noNetwork as never);
}

const toolNames = (result: Awaited<ReturnType<typeof run>>): string[] =>
  result.raw.candidates.flatMap((group) => group.tools);

describe('编号命名空间：编号能证明物种与源', () => {
  it('TraesCS 编号 → 小麦；点名单物种源即使摘掉源名也认得物种', () => {
    const namespaced = detectIdentifierNamespaces('TraesCS6B02G342500.1 在缺磷条件下的表达');
    expect(namespaced.species).toContain('小麦');

    // `WheatPanRef` 里的 `wheat` 会被 stripSourceNames 摘掉；点名单物种源要补回来
    expect(SOURCE_ONLY_SPECIES.wheatpanref).toBe('小麦');
  });

  it('命名空间只登记独有源：Pfam→InterPro、GO:→QuickGO、MA…→JASPAR、E-MTAB→GXA', () => {
    expect(detectIdentifierNamespaces('PF00319 的 HMM').sources).toEqual(['interpro']);
    expect(detectIdentifierNamespaces('GO:0003677 的定义').sources).toEqual(['quickgo']);
    expect(detectIdentifierNamespaces('AG（MA0005.3）的 IUPAC').sources).toEqual(['jaspar']);
    expect(detectIdentifierNamespaces('E-MTAB-2137 的样本').sources).toEqual(['gxa']);
    // 多源共用的编号（Traes 同时属于 wheatomics/ensemblplants/wheatpanref）只给物种，不收窄源
    expect(detectIdentifierNamespaces('TraesCS6B02G342500.1').sources).toEqual([]);
  });

  it('编号里的记录类型补进意图，但不冒充用户明确要的能力（排序见下一条）', () => {
    expect(detectIdentifierNamespaces('PTHR31989 的成员').intents).toContain('annotation');
    expect(detectIdentifierNamespaces('PWY-6554 的反应数').intents).toContain('catalog');
    expect(detectIdentifierNamespaces('SAMC012933 来自什么物种').intents).toContain('sample');
  });

  it('草莓的缩写种名（F. vesca / F. × ananassa）认得出', async () => {
    const italic = await run('F. vesca 的基因组组装有哪些');
    expect(italic.raw.recognized.species).toContain('草莓');
    const hybrid = await run('F. × ananassa 的装配目录');
    expect(hybrid.raw.recognized.species).toContain('草莓');
  });
});

describe('意图词边界与词表', () => {
  it('ASCII 词按词边界匹配：projected 不得命中 project（sample）', () => {
    const intents = detectIntents('这些 top level 通路是 curated 还是 projected');
    expect(intents).not.toContain('sample');
  });

  it('词边界不误伤复数：samples / pathways 仍命中', () => {
    expect(detectIntents('30 samples 的 assay')).toContain('sample');
    expect(detectIntents('top level pathways 有哪些')).toContain('catalog');
  });
});

describe('候选生成：源真的进候选（审计 65 道 0 候选的通用形态）', () => {
  it('UniProt accession 取单条记录 → uniprot_get_entry', async () => {
    const result = await run('UniProt accession Q9ZUI6 是 reviewed 还是 unreviewed？给蛋白名和序列长度。');
    expect(toolNames(result)).toContain('uniprot_get_entry');
  });

  it('Ontology 术语号 → 本体单条记录工具', async () => {
    const go = await run('GO term GO:0003677（DNA binding）的定义是什么？');
    expect(toolNames(go)).toContain('quickgo_term');
    const po = await run('取 Planteome 里 PO:0009012 这个术语的定义与直接父术语');
    expect(toolNames(po)).toContain('planteome_term');
  });

  it('PDB 条目号 → PDBe 条目详情（4 位纯数字如年份不得误当条目号）', async () => {
    const entry = await run('PDB 条目 1rwt 用什么实验方法解析的？分辨率是多少？');
    expect(toolNames(entry)).toContain('pdbe_entry_details');
    expect(detectIdentifierNamespaces('2026 年 11 月的快照').sources).not.toContain('pdbe');
  });

  it('点名单物种源 + 编号：物种由源推出，不再整题 0 候选', async () => {
    const result = await run('WheatPanRef 的 6B 参考 FASTA 下载路径和 MD5 是什么？只要 6B，不要整库。');
    expect(result.raw.recognized.species).toContain('小麦');
    expect(toolNames(result)).toContain('wheatpanref_bulk_download');
  });

  it('编号隐含的意图不能把用户明确问的能力挤出排序首位', async () => {
    const result = await run(
      '先找小麦干旱胁迫的表达谱项目，再查 TraesCS1A02G045300.1 在这些项目里的表达量。',
    );
    // 题面要的是"表达量"；`TraesCS…` 推出的 gene-detail 只说明记录类型，不该压过 expression
    expect(result.raw.selection?.tools).toContain('wheatomics_expression_query');
  });

  it('跨源链：多分句各自点名源时，前一步的源不被整句点名集挡掉', async () => {
    const result = await run('先把一个 wheatpanref 基因 ID 映射回 jagger_PGSBv2，再用映射到的 IWGSC 01G ID 查基因详情。');
    const names = toolNames(result);
    expect(names).toContain('wheatpanref_gene_id_convert');
  });

  /**
   * OKG-Q03 回归（2026-11-26，此前的合并后 f-fast 退化）。
   *
   * 题面按名称取 1001G accession 元数据、再查区间 imputed SNP。`onekg_accession`
   * 原只登记 `sample`，而 `accession` 在意图词表里是 `gene-detail`，于是覆盖门
   * 只留下 `onekg_variants`，模型据此不再调 accession 工具（答对→答错一半）。
   * 这里钉住：候选里必须同时有单条 accession 工具，且 onekg 回到 top-3。
   */
  it('onekg accession 类问法必须让 onekg_accession 进候选（OKG-Q03 回归）', async () => {
    const result = await run(
      '先按名称 LDV-18 取 1001 Genomes 的 accession 元数据，再查 Chr1:1-20000 有多少个 imputed SNP；'
        + '给出该 accession 的 ID、经纬度、collector，以及区间位点数。',
    );
    const names = toolNames(result);
    expect(names).toContain('onekg_accession');
    expect(names.indexOf('onekg_accession')).toBeLessThan(3);
    // onekg 必须因点名/物种证据回到候选首位源（不是只混在候选池里）
    expect(result.raw.candidates[0]?.sourceId).toBe('onekg');
  });

  /**
   * 同一回归的排序面：集合型问法（admixture group 过滤 + "有多少个"）不能被
   * 单条工具抢首推——`onekg_accession` 只接受 id/name，不接受 admixture_group。
   */
  it('1001G 的集合型 accession 问法仍首推 onekg_accessions', async () => {
    const result = await run(
      '1001 Genomes 里 admixture group 为 Western Europe 的 accession 有多少个？'
        + '按表顺序给出前 3 个的 ID、名称与经纬度。',
    );
    expect(toolNames(result)[0]).toBe('onekg_accessions');
  });

  it('onekg 的 1kG / 1001g 缩写也是源与物种证据', async () => {
    for (const question of ['1kG accession LDV-18 的经纬度', '1001g accession LDV-18 的经纬度']) {
      const result = await run(question);
      expect(result.raw.recognized.species, question).toContain('拟南芥');
      expect(result.raw.recognized.sources, question).toContain('onekg');
      expect(toolNames(result), question).toContain('onekg_accession');
    }
  });
});

describe('目录一致性：新表只登记目录里真实存在的源', () => {
  it('SOURCE_ONLY_SPECIES / 命名空间登记的源都在能力目录里', () => {
    const sourceIds = new Set(TOOL_CAPABILITIES.map((capability) => capability.sourceId));
    for (const id of Object.keys(SOURCE_ONLY_SPECIES)) expect(sourceIds.has(id), id).toBe(true);
    for (const id of detectIdentifierNamespaces('PF00001 GO:0000001 MA0001.1 E-MTAB-1 PWY-1 R-OSA-1 SAMC000001 OG 1at1 ICG001-1 01Circ00001 FvesChr1').sources) {
      expect(sourceIds.has(id), id).toBe(true);
    }
  });

  it('源别名表里每个源都在目录里', () => {
    const sourceIds = new Set(TOOL_CAPABILITIES.map((capability) => capability.sourceId));
    for (const id of Object.keys(SOURCE_NAME_ALIASES)) expect(sourceIds.has(id), id).toBe(true);
  });
});
