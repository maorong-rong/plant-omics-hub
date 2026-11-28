import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError, describeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { SpeciesNormalizer, orthofinderLookup } from '../src/sources/wheatomics/orthofinder.js';

/**
 * OrthoFinder 出口的离线回放测试。
 *
 * 全部 fixture 都是 2026-11-16 对上游的真采集（rawBody + sha256 见
 * `src/sources/wheatomics/fixtures/orthofinder-*.json`），这里只按 URL 路由，不联网。
 */

const FIXTURE_DIR = new URL('../src/sources/wheatomics/fixtures/', import.meta.url);

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`orthofinder-${name}.json`, FIXTURE_DIR), 'utf8')).payload;
}

function rawFixture(name: string): string {
  return readFileSync(new URL(`orthofinder-${name}.json`, FIXTURE_DIR), 'utf8');
}

function textFixture(name: string): string {
  return JSON.parse(rawFixture(name)).payload as string;
}

const SEARCH_GENE = fixture('search-gene');
const CATALOG = fixture('catalog') as { species: string[] };
const MEMBERS: Record<string, unknown> = {
  A: fixture('members-a'),
  B: fixture('members-b'),
  D: fixture('members-d'),
  Other: fixture('members-other'),
};
const ERROR_GENE = fixture('error-gene');
const ERROR_OG = fixture('error-og');

interface Recorded {
  urls: string[];
  expectText: Array<boolean | undefined>;
}

function makeContext(): { ctx: ToolContext; recorded: Recorded } {
  const recorded: Recorded = { urls: [], expectText: [] };
  const http = (async (url: string, opts?: { expectText?: boolean }): Promise<HttpResult> => {
    recorded.urls.push(url);
    recorded.expectText.push(opts?.expectText);
    const parsed = new URL(url);
    const base: Omit<HttpResult, 'data'> = {
      url,
      status: 200,
      durationMs: 5,
      attempts: 1,
      contentType: parsed.pathname.endsWith('/download') ? 'text/plain; charset=utf-8' : 'application/json',
      bodyKind: parsed.pathname.endsWith('/download') ? 'text' : 'json',
    };
    if (parsed.pathname === '/api/orthofinder/download') {
      const type = parsed.searchParams.get('type');
      const data = textFixture(type === 'tree' ? 'tree-og0022445' : 'alignment-og0022445');
      return { ...base, data };
    }
    const action = parsed.searchParams.get('action');
    if (action === 'species_catalog') return { ...base, data: CATALOG };
    if (action === 'search') {
      const q = parsed.searchParams.get('q') ?? '';
      return { ...base, data: q === 'TraesCS1A02G013100' ? SEARCH_GENE : ERROR_GENE };
    }
    if (action === 'members') {
      const og = parsed.searchParams.get('og');
      if (og === 'OG9999999') return { ...base, data: ERROR_OG };
      const sub = parsed.searchParams.get('sub');
      if (sub === null || !(sub in MEMBERS)) throw new Error(`unexpected sub ${String(sub)}`);
      return { ...base, data: MEMBERS[sub] };
    }
    throw new Error(`unexpected URL ${url}`);
  }) as Fetcher;
  return { ctx: { http }, recorded };
}

function dataStateSize(out: { structured?: Record<string, unknown> }): number {
  return utf8Bytes(JSON.stringify(out.structured ?? {}));
}

function bodyWithoutTail(text: string): string {
  return text.split('\n——\n')[0]!;
}

/** 极简 Newick 解析：返回叶子数。只用于断言「文本可解析」，不实现完整生物学语义。 */
function parseNewick(input: string): number {
  const text = input.trim();
  if (!text.endsWith(';')) throw new Error('Newick 缺少结尾分号');
  let index = 0;
  const skipSpace = (): void => { while (/\s/.test(text[index] ?? '')) index += 1; };
  const label = (): string => {
    skipSpace();
    const start = index;
    while (index < text.length && !/[(),:;]/.test(text[index]!)) index += 1;
    return text.slice(start, index).trim();
  };
  const node = (): number => {
    skipSpace();
    let leaves = 0;
    if (text[index] === '(') {
      index += 1;
      leaves += node();
      skipSpace();
      while (text[index] === ',') {
        index += 1;
        leaves += node();
        skipSpace();
      }
      if (text[index] !== ')') throw new Error(`Newick 期望 )，实际 ${String(text[index])}`);
      index += 1;
      label();
    } else {
      if (!label()) throw new Error('Newick 叶子缺少标签');
      leaves = 1;
    }
    skipSpace();
    if (text[index] === ':') {
      index += 1;
      skipSpace();
      const start = index;
      while (index < text.length && !/[(),;]/.test(text[index]!)) index += 1;
      if (!text.slice(start, index).trim()) throw new Error('Newick 分支长度为空');
    }
    return leaves;
  };
  const leaves = node();
  skipSpace();
  if (text[index] !== ';') throw new Error('Newick 解析后仍有未消费内容');
  return leaves;
}

describe('wheatomics_orthofinder_lookup（离线真采集 fixture）', () => {
  it('目录 + 4 个亚基因组 members 回放：summary 默认、190 成员、sub_counts 完整、query_cluster=null', async () => {
    const { ctx, recorded } = makeContext();
    const out = await orthofinderLookup.run({ query: 'OG0022445' }, ctx);
    expect(recorded.urls).toHaveLength(5); // catalog + A/B/D/Other
    expect(recorded.urls.filter((url) => url.includes('action=members'))).toHaveLength(4);
    expect(recorded.urls.some((url) => url.includes('action=search&'))).toBe(false);
    expect(out.meta.dataState).toBe('DATA');
    expect(out.structured).toMatchObject({
      query: 'OG0022445',
      query_type: 'orthogroup',
      orthogroup: 'OG0022445',
      gene_count: 190,
      sub_counts: { A: 89, B: 29, D: 18, Other: 54 },
      query_cluster: null,
    });
    const coverage = out.structured?.species_coverage as Record<string, unknown>;
    expect(coverage.catalog_total).toBe(106);
    expect(coverage.species_count).toBeGreaterThan(0);
    expect(coverage.species_count).toBeLessThan(106);
    expect(Array.isArray(coverage.species)).toBe(true);
    // OG0022445 的 119 个亚基因组标签全部能映射到目录物种（84 个），没有静默丢弃。
    expect(coverage.species_count).toBe(84);
    expect(coverage.genome_type_count).toBe(119);
    expect(coverage.species).toContain('AK58');
    expect(coverage.species).toContain('Leymus_chinensis_Ns_hap1');
    expect(coverage.species).toContain('Leymus_chinensis_Xm_hap1');
    expect((coverage.unmapped_genome_types as string[]).length).toBe(0);
    expect(JSON.stringify(out.structured)).not.toContain('tree_label_map');
    expect(dataStateSize(out)).toBeLessThan(20 * 1024);
    expect(out.text).toContain('物种覆盖');
    expect(out.text).not.toContain('正文已按');
    expect(utf8Bytes(bodyWithoutTail(out.text))).toBeLessThanOrEqual(1408);
  });

  it('按基因解析：TraesCS1A02G013100 → OG0022445、query_cluster=1', async () => {
    const { ctx, recorded } = makeContext();
    const out = await orthofinderLookup.run({ query: 'TraesCS1A02G013100' }, ctx);
    expect(recorded.urls.some((url) => url.includes('action=search&q=TraesCS1A02G013100'))).toBe(true);
    expect(out.structured).toMatchObject({
      query_type: 'gene',
      orthogroup: 'OG0022445',
      gene_count: 190,
      query_cluster: 1,
    });
    expect(out.text).toContain('TraesCS1A02G013100');
    expect(out.text).toContain('OG0022445');
  });

  it('大组 tree 直接拒绝：先数成员，不请求树，错误信息给 N/M 与替代方案', async () => {
    const { ctx, recorded } = makeContext();
    const run = orthofinderLookup.run({ query: 'OG0022445', include: 'tree', max_genes: 100 }, ctx);
    await expect(run).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(run).rejects.toMatchObject({ dataState: 'PARAM_ERROR' });
    await expect(run).rejects.toThrow(/190 个成员/);
    await expect(run).rejects.toThrow(/M=100/);
    await expect(run).rejects.toThrow(/include=summary/);
    expect(recorded.urls.some((url) => url.includes('/download'))).toBe(false);
    expect(recorded.urls.filter((url) => url.includes('action=members'))).toHaveLength(4);
  });

  it('members 不给 sub：A/B/D/Other 四次合并，带 sub_counts 与 truncated=false', async () => {
    const { ctx, recorded } = makeContext();
    const out = await orthofinderLookup.run({ query: 'OG0022445', include: 'members' }, ctx);
    expect(recorded.urls.filter((url) => url.includes('action=members'))).toHaveLength(4);
    const structured = out.structured as Record<string, unknown>;
    expect(structured).toMatchObject({
      orthogroup: 'OG0022445',
      gene_count: 190,
      sub_counts: { A: 89, B: 29, D: 18, Other: 54 },
      sub_counts_complete: true,
      truncated: false,
      total_returned: 190,
    });
    const members = structured.members as Record<string, string[]>;
    expect(Object.keys(members)).toHaveLength(119);
    expect(Object.values(members).flat()).toHaveLength(190);
    expect(out.text).toContain('truncated=false');
    expect(out.text).toContain('A 89');
    expect(out.meta.dataState).toBe('DATA');
  });

  it('members 超过 max_genes：截断并置 truncated=true，计数仍给全量', async () => {
    const { ctx, recorded } = makeContext();
    const out = await orthofinderLookup.run({ query: 'OG0022445', include: 'members', max_genes: 100 }, ctx);
    // 仍要四次取全才知道 sub_counts/全量总数；截断只发生在返回体。
    expect(recorded.urls.filter((url) => url.includes('action=members'))).toHaveLength(4);
    const structured = out.structured as Record<string, unknown>;
    expect(structured).toMatchObject({
      gene_count: 190,
      total_returned: 100,
      truncated: true,
      sub_counts_complete: true,
      sub_counts: { A: 89, B: 29, D: 18, Other: 54 },
    });
    const returned = Object.values(structured.members as Record<string, string[]>).flat();
    expect(returned).toHaveLength(100);
    expect(out.text).toContain('truncated=true');
    expect(out.text).toContain('已按 max_genes=100 截断');
    expect(out.text).toContain('完整成员数 190');
  });

  it('members 给 sub=A：只发一个 members 请求，sub_counts 不冒充完整', async () => {
    const { ctx, recorded } = makeContext();
    const out = await orthofinderLookup.run({ query: 'OG0022445', include: 'members', sub: 'A' }, ctx);
    expect(recorded.urls.filter((url) => url.includes('action=members'))).toHaveLength(1);
    expect(recorded.urls.some((url) => url.includes('sub=A'))).toBe(true);
    expect(out.structured).toMatchObject({
      requested_sub: 'A',
      sub_counts: { A: 89 },
      sub_counts_complete: false,
      total_returned: 89,
      truncated: false,
    });
    expect(out.text).toContain('其余三个未请求，不能当成 0');
  });

  it('tree：≤ max_genes 时返回可解析的 Newick 全文（structuredContent.tree）', async () => {
    const { ctx, recorded } = makeContext();
    const out = await orthofinderLookup.run({ query: 'OG0022445', include: 'tree', max_genes: 200 }, ctx);
    const download = recorded.urls.find((url) => url.includes('/download'));
    expect(download).toBeDefined();
    expect(download).toContain('type=tree');
    expect(recorded.expectText.some(Boolean)).toBe(true);
    const structured = out.structured as Record<string, unknown>;
    expect(structured.format).toBe('newick');
    expect(structured.gene_count).toBe(190);
    const tree = String(structured.tree);
    expect(parseNewick(tree)).toBe(190);
    expect(out.text).toContain('structuredContent.tree');
    expect(out.text).not.toContain('正文已按');
    expect(utf8Bytes(bodyWithoutTail(out.text))).toBeLessThanOrEqual(1408);
    expect(out.meta.dataState).toBe('DATA');
  });

  it('alignment：≤ max_genes 时返回 190 条 FASTA（structuredContent.alignment）', async () => {
    const { ctx, recorded } = makeContext();
    const out = await orthofinderLookup.run({ query: 'OG0022445', include: 'alignment' }, ctx);
    expect(recorded.urls.some((url) => url.includes('type=alignment'))).toBe(true);
    const structured = out.structured as Record<string, unknown>;
    expect(structured.format).toBe('fasta');
    expect(structured.alignment_records).toBe(190);
    expect(structured.alignment_columns).toBeGreaterThan(0);
    expect(String(structured.alignment).startsWith('>')).toBe(true);
    expect(out.meta.dataState).toBe('DATA');
  });

  it('查询不存在的基因：明确「索引里不存在」且提醒不代表基因不存在，状态落 NO_DATA_SENTINEL', async () => {
    const { ctx, recorded } = makeContext();
    const run = orthofinderLookup.run({ query: '不存在的基因' }, ctx);
    await expect(run).rejects.toBeInstanceOf(UpstreamError);
    await expect(run).rejects.toMatchObject({ meta: { dataState: 'NO_DATA_SENTINEL', status: 200 } });
    await expect(run).rejects.toThrow(/该基因 ID 在 OrthoFinder 索引里不存在/);
    await expect(run).rejects.toThrow(/不代表该基因不存在/);
    await expect(run).rejects.toThrow(/Orthogroup was not found/);
    expect(recorded.urls.some((url) => url.includes('action=search'))).toBe(true);
    try {
      await orthofinderLookup.run({ query: '不存在的基因' }, makeContext().ctx);
    } catch (error) {
      expect(describeError(error)).toContain('data_state=NO_DATA_SENTINEL');
    }
  });

  it('查询不存在的 OG：OG 分支错误，不冒充基因错误', async () => {
    const { ctx } = makeContext();
    const run = orthofinderLookup.run({ query: 'OG9999999' }, ctx);
    await expect(run).rejects.toMatchObject({ meta: { dataState: 'NO_DATA_SENTINEL' } });
    await expect(run).rejects.toThrow(/OG 编号 OG9999999 在 OrthoFinder 索引里不存在/);
    await expect(run).rejects.toThrow(/Orthogroup not found/);
  });

  it('cluster 只对 tree/alignment 生效：members+cluster 本地拒绝且零请求', async () => {
    const { ctx, recorded } = makeContext();
    await expect(orthofinderLookup.run({ query: 'OG0022445', include: 'members', cluster: 2 }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(recorded.urls).toHaveLength(0);
  });

  it('sub 只对 members 生效：summary+sub 本地拒绝且零请求', async () => {
    const { ctx, recorded } = makeContext();
    await expect(orthofinderLookup.run({ query: 'OG0022445', sub: 'A' }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(recorded.urls).toHaveLength(0);
  });

  it('max_genes 上限 1000 本地硬挡，不放宽', async () => {
    const { ctx, recorded } = makeContext();
    await expect(orthofinderLookup.run({ query: 'OG0022445', include: 'members', max_genes: 1001 }, ctx))
      .rejects.toThrow(/超过上限 1000/);
    expect(recorded.urls).toHaveLength(0);
  });

  it('tree 的 cluster=3 透传到 download URL，并记录在 structured.cluster', async () => {
    const { ctx, recorded } = makeContext();
    const out = await orthofinderLookup.run({ query: 'OG0022445', include: 'tree', cluster: 3 }, ctx);
    const download = recorded.urls.find((url) => url.includes('/download'));
    expect(download).toContain('cluster=3');
    expect(out.structured).toMatchObject({ cluster: 3, format: 'newick' });
  });

  it('物种归一化：去亚基因组后缀、PGSB 别名、Leymus 词序互换；映射不出返回 undefined', () => {
    const normalizer = new SpeciesNormalizer(CATALOG.species);
    expect(normalizer.catalogTotal).toBe(106);
    expect(normalizer.normalize('AK58_A_subgenome')).toBe('AK58');
    expect(normalizer.normalize('jagger_A_subgenome')).toBe('jagger_PGSBv2');
    expect(normalizer.normalize('norin61_B_subgenome')).toBe('norin61_PGSBv2.1');
    expect(normalizer.normalize('Renan_A_subgenome')).toBe('Renan_v2');
    expect(normalizer.normalize('Leymus_chinensis_hap1_Ns_subgenome')).toBe('Leymus_chinensis_Ns_hap1');
    expect(normalizer.normalize('Leymus_chinensis_hap2_Xm_subgenome')).toBe('Leymus_chinensis_Xm_hap2');
    expect(normalizer.normalize('not_a_real_genome_XYZ_subgenome')).toBeUndefined();
    const coverage = normalizer.coverage([
      'AK58_A_subgenome',
      'not_a_real_genome_XYZ_subgenome',
    ]);
    expect(coverage).toMatchObject({ species_count: 1, catalog_total: 106, genome_type_count: 2, unmapped: true });
    expect(coverage.unmapped_genome_types).toEqual(['not_a_real_genome_XYZ_subgenome']);
  });

  it('小写 og 归一化成大写，并保持描述与 schema 的归一化规则可读', () => {
    expect(orthofinderLookup.name).toBe('wheatomics_orthofinder_lookup');
    expect(orthofinderLookup.parameters.additionalProperties).toBe(false);
    expect(orthofinderLookup.parameters.properties?.include?.enum).toEqual(['summary', 'members', 'tree', 'alignment']);
    expect(orthofinderLookup.parameters.properties?.include?.default).toBe('summary');
    expect(orthofinderLookup.parameters.properties?.max_genes?.default).toBe(200);
    expect(orthofinderLookup.parameters.properties?.max_genes?.maximum).toBe(1000);
    const description = orthofinderLookup.description;
    expect(description).toContain('jagger→jagger_PGSBv2');
    expect(description).toContain('Leymus_chinensis_hap1/2');
    expect(description).toContain('unmapped=true');
    expect(description).toContain('不补 P-05');
    expect(description).toContain('±5 邻居');
  });
});
