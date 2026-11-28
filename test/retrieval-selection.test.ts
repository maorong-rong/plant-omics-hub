import { describe, expect, it } from 'vitest';

import { TOOL_CAPABILITIES } from '../src/retrieval/capability-catalog.js';
import { createFindSourcesTool, type CatalogSnapshot } from '../src/retrieval/find-sources.js';
import { DISAMBIGUATION_PAIRS, DISAMBIGUATION_BY_TOOL } from '../src/retrieval/disambiguation.js';
import { bridgeBetween } from '../src/retrieval/selection.js';

/**
 * 选型层（2026-11-26）：本地 rerank + top-3 卡 + P0 重叠消歧 + 跨源桥接。
 *
 * 这一组不重复候选生成的用例，只钉住"选型输出"的契约：
 *   - 卡的结构（工具/源/为什么/何时用别的）；
 *   - 19 对 P0 的成对文案存在且两侧都写；
 *   - 跨源题 top-3 至少覆盖 2 个源；
 *   - 多步题默认候选覆盖链的每一步；
 *   - 桥接表离线 build，且桥接实体能对上。
 */

const snapshot: CatalogSnapshot = { version: 'test+svc.0', sourceCount: 32, toolCount: 117 };
const noNetwork = { http: async () => { throw new Error('hub_find_sources 不应发起任何上游请求'); } };

async function run(question: string) {
  const tool = createFindSourcesTool(snapshot);
  return tool.run({ question }, noNetwork as never);
}

const toolNames = new Set(TOOL_CAPABILITIES.map((capability) => capability.tool));

describe('19 对 P0 重叠：表完整、工具真实、两侧都写', () => {
  it('恰好 19 对，且每对的工具都在能力目录里', () => {
    expect(DISAMBIGUATION_PAIRS).toHaveLength(19);
    for (const pair of DISAMBIGUATION_PAIRS) {
      expect(toolNames.has(pair.a), `${pair.a} 不在能力目录`).toBe(true);
      expect(toolNames.has(pair.b), `${pair.b} 不在能力目录`).toBe(true);
    }
  });

  it('成对文案两侧都点名各自工具与用途，不是"选 A 不选 B"', () => {
    for (const pair of DISAMBIGUATION_PAIRS) {
      expect(pair.aUse).toContain(pair.a);
      expect(pair.bUse).toContain(pair.b);
      expect(pair.aUse).not.toBe(pair.bUse);
    }
    expect(DISAMBIGUATION_BY_TOOL.get('jaspar_motifs')?.[0]?.a === 'jaspar_motifs'
      || DISAMBIGUATION_BY_TOOL.get('jaspar_motifs')?.[0]?.b === 'jaspar_motifs').toBe(true);
  });
});

describe('top-3 选型卡', () => {
  it('有候选就出卡：≤3 条，每条带工具/源/一句为什么', async () => {
    const result = await run('小麦里抗白粉病的 Pm 基因有哪些已经克隆？给我基因名和育种来源。');
    const cards = result.raw.selection?.cards ?? [];
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.length).toBeLessThanOrEqual(3);
    for (const card of cards) {
      expect(card.tool).toBeTruthy();
      expect(card.sourceId).toBeTruthy();
      expect(card.why.length).toBeGreaterThan(0);
    }
    expect(cards[0]!.tool).toBe('wheatomics_search_known_genes');
  });

  it('P0 重叠工具上卡、且另一半也在候选里时带成对消歧', async () => {
    const result = await run('拟南芥 JASPAR 里 MADS box factors（Type II）有哪些 TF 成员？');
    const card = result.raw.selection?.cards?.find((entry) => entry.tool === 'jaspar_motifs');
    expect(card).toBeDefined();
    expect(card!.disambiguation?.some((entry) => entry.withTool === 'jaspar_tf_family')).toBe(true);
  });

  it('fallback（规则判不了）也给出最佳猜测卡，但不填默认 tools', async () => {
    const result = await run('小麦有哪些数据集？');
    expect(result.raw.selection?.mode).toBe('fallback');
    expect(result.raw.selection?.tools).toEqual([]);
    expect((result.raw.selection?.cards ?? []).length).toBeGreaterThan(0);
  });

  it('点名源优先：JASPAR 的 TF 成员题首卡落在 jaspar', async () => {
    const result = await run('拟南芥 JASPAR 里 MADS box factors（Type II）有哪些 TF 成员？');
    expect(result.raw.selection?.cards?.[0]?.sourceId).toBe('jaspar');
  });
});

describe('跨源与多步', () => {
  it('跨源题 top-3 至少覆盖 2 个源，并标记 crossSource', async () => {
    const result = await run('Gramene 里搜水稻 cold stress 基因，取一个文档 ID 查基因记录，再到 Ensembl Plants 取它的 EntrezGene 编号。');
    expect(result.raw.selection?.crossSource).toBe(true);
    const cards = result.raw.selection?.cards ?? [];
    expect(cards.length).toBeGreaterThanOrEqual(2);
    expect(new Set(cards.map((card) => card.sourceId)).size).toBeGreaterThanOrEqual(2);
  });

  it('多步题的默认候选覆盖链的每一步（先项目、再表达）', async () => {
    const result = await run('先找小麦干旱胁迫的表达谱项目，再查 TraesCS1A02G045300.1 在这些项目里的表达量。');
    const tools = result.raw.selection?.tools ?? [];
    expect(tools).toContain('wheatomics_expression_projects');
    expect(tools).toContain('wheatomics_expression_query');
  });
});

describe('桥接表：离线 build、只描述实体衔接', () => {
  it('wheatomics 的 protein-id 能接到 uniprot；gene-id 能接到 ensemblplants', () => {
    expect(bridgeBetween('wheatomics', 'uniprot')).toContain('protein-id');
    expect(bridgeBetween('wheatomics', 'ensemblplants')).toContain('gene-id');
  });

  it('同一输入两次重排结果一致（纯函数、无随机/网络）', async () => {
    const first = await run('拟南芥 AT1G65480 这个蛋白有哪些互作伙伴');
    const second = await run('拟南芥 AT1G65480 这个蛋白有哪些互作伙伴');
    expect(second.raw.selection?.ranked).toEqual(first.raw.selection?.ranked);
  });
});

describe('R3：别名与点名步骤（tool_recall 缺口的两处检索根因）', () => {
  it('g:Orth 识别为 g:Profiler 源名与同源意图，gprofiler_orth 进前 5', async () => {
    const result = await run('拟南芥 AT1G01020 在 g:Orth 里映射到哪个水稻基因？再用 Ensembl Plants 按这个 RAP-DB 编号查基因符号/生信类型，并取它的蛋白序列长度。');
    expect(result.raw.recognized?.sources).toContain('gprofiler');
    expect(result.raw.recognized?.intents).toContain('homolog');
    expect((result.raw.selection?.ranked ?? []).slice(0, 5)).toContain('gprofiler_orth');
  });

  it('多步题的后置点名源不抢前面步骤：lookup 排在 uniprot_get_entry 之前', async () => {
    const result = await run('拟南芥 AT2G37640 先查组装与位置，再查与水稻的直系同源，取水稻同源基因的蛋白序列，最后用该蛋白在 UniProt 找条目。');
    const ranked = result.raw.selection?.ranked ?? [];
    expect(ranked.indexOf('ensemblplants_lookup_gene')).toBeGreaterThanOrEqual(0);
    expect(ranked.indexOf('ensemblplants_lookup_gene')).toBeLessThan(ranked.indexOf('uniprot_get_entry'));
  });

  it('普通英文词 catalog ortholog 不会被当成 g:Orth 点名', async () => {
    const result = await run('这个小麦基因在 catalog ortholog 里对应哪个水稻基因？');
    expect(result.raw.recognized?.sources ?? []).not.toContain('gprofiler');
  });
});
