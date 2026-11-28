import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/kewpaftol/manifest.js';
import { validateProbe } from '../src/sources/kewpaftol/probe.js';
import {
  createKewTools,
  parseGeneManifest,
  parseIndexListing,
  parseNewickTips,
  parseTipLabel,
  summarizeTree,
} from '../src/sources/kewpaftol/tools.js';

const FIXTURE_DIR = path.join(process.cwd(), 'src', 'sources', 'kewpaftol', 'fixtures');
const fixture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), 'utf8')) as {
  capture?: Record<string, unknown>;
  payload: unknown;
  rawBody?: string;
};

const BASE = 'https://sftp.kew.org/pub/treeoflife';
const SPECIES_DIR = `${BASE}/current_release/tree/species/`;
const GENE_DIR = `${BASE}/current_release/tree/gene/`;
const GENE_MANIFEST = `${BASE}/current_release/gene_manifest.txt`;
const RELEASE_NOTES = `${BASE}/current_release/kew_tree_of_life_release_notes_4.0.txt`;
const SPECIES_MAIN = `${SPECIES_DIR}treeoflife.4.0.tree`;
const ORDER_TREE = `${SPECIES_DIR}treeoflife.4.0.order.tree`;
const FAMILY_TREE = `${SPECIES_DIR}treeoflife.4.0.family.tree`;
const GENE_4471 = `${GENE_DIR}4471.tree`;

const tmpDirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'kew-test-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function replay(routes: Record<string, string>): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const hit = routes[url];
    if (hit === undefined) throw new Error(`测试没有登记这个 URL：${url}`);
    const evidence = classifyResponse({
      url,
      status: 200,
      body: hit,
      bodyKind: hit.length === 0 ? 'empty' : 'text',
      contentType: 'text/plain; charset=UTF-8',
    });
    return {
      data: hit,
      url,
      status: 200,
      durationMs: 12,
      attempts: 1,
      contentType: 'text/plain; charset=UTF-8',
      bodyKind: hit.length === 0 ? 'empty' : 'text',
      bodyBytes: utf8Bytes(hit),
      dataState: evidence.state,
      dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

function tools() {
  return createKewTools({ cacheRoot: tempRoot(), now: () => 1_700_000_000_000 });
}

const SMALL_SPECIES_TREE =
  '((Poales_Poaceae_Triticum_aestivum_A,Poales_Poaceae_Oryza_sativa_B)1,'
  + '(Poales_Poaceae_Zea_mays_C,Rosales_Rosaceae_Prunus_persica_D)0.98,Vitales_Vitaceae_Vitis_vinifera_F);';
const SMALL_GENE_TREE =
  '((Poales_Poaceae_Triticum_aestivum_A:0.1,Poales_Poaceae_Oryza_sativa_B:0.2)1,'
  + 'Poales_Poaceae_Zea_mays_C:0.3,(Rosales_Rosaceae_Prunus_persica_D,Rosales_Rosaceae_Malus_domestica_E)0.7);';

describe('Kew 工具 schema 与注册名', () => {
  it('四个工具都以 kewpaftol_ 开头，parameters 是 object 且禁止额外参数', () => {
    const list = tools();
    expect(list.map((tool) => tool.name).sort()).toEqual([
      'kewpaftol_tree_annotate',
      'kewpaftol_tree_get',
      'kewpaftol_tree_list',
      'kewpaftol_tree_taxon_overlap',
    ]);
    for (const tool of list) {
      expect(tool.name.startsWith('kewpaftol_')).toBe(true);
      expect(tool.name.length).toBeLessThanOrEqual(43);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(60);
    }
  });

  it('manifest：T2、无鉴权、六种已实测作物、版本口径写 release 4.0', () => {
    expect(manifest.id).toBe('kewpaftol');
    expect(manifest.tier).toBe('T2');
    expect(manifest.auth).toBe('none');
    expect(manifest.species).toEqual([
      'Triticum aestivum', 'Oryza sativa', 'Zea mays', 'Arabidopsis thaliana',
      'Saccharum spontaneum', 'Aegilops tauschii',
    ]);
    expect(manifest.versionNote).toContain('release 4.0');
    expect(manifest.caveats.join('\n')).toContain('CC BY 4.0');
    expect(manifest.caveats.join('\n')).toContain('Baker et al. 2022');
  });
});

describe('Newick / 目录 / gene_manifest 解析', () => {
  it('tip 只取叶标签：剥分支长度、排除内部支持值', () => {
    const tips = parseNewickTips(SMALL_GENE_TREE, 'memory://gene');
    expect(tips).toEqual([
      'Poales_Poaceae_Triticum_aestivum_A',
      'Poales_Poaceae_Oryza_sativa_B',
      'Poales_Poaceae_Zea_mays_C',
      'Rosales_Rosaceae_Prunus_persica_D',
      'Rosales_Rosaceae_Malus_domestica_E',
    ]);
  });

  it('tip 标签拆四级；序列 ID 可含下划线；短标签只给能确定的层级', () => {
    expect(parseTipLabel('Poales_Poaceae_Triticum_aestivum_ERR1_ERR2')).toEqual({
      order: 'Poales', family: 'Poaceae', genus: 'Triticum', species: 'aestivum', sequenceId: 'ERR1_ERR2',
    });
    expect(parseTipLabel('Gnetales_Gnetaceae')).toEqual({ order: 'Gnetales', family: 'Gnetaceae' });
    expect(parseTipLabel('Gnetales')).toEqual({ order: 'Gnetales' });
  });

  it('order 树真实 fixture：69 tips / 69 orders / 支持值可统计', () => {
    const text = String(fixture('order-tree.json').payload);
    const { tips, stats } = summarizeTree(text, ORDER_TREE);
    expect(tips.length).toBe(69);
    expect(stats.orders).toBe(69);
    expect(stats.tips).toBe(69);
    expect(stats.supportCount).toBeGreaterThan(0);
    expect(stats.supportMin).toBeGreaterThanOrEqual(0);
  });

  it('family 树真实 fixture：424 个 order_family tips', () => {
    const text = String(fixture('family-tree.json').payload);
    const { stats } = summarizeTree(text, FAMILY_TREE);
    expect(stats.tips).toBe(424);
    expect(stats.families).toBe(424);
    expect(stats.species).toBe(0);
  });

  it('目录索引真实 fixture：species 目录 6 个文件、gene 目录 353 个 .tree', () => {
    const species = parseIndexListing(String(fixture('species-dir.html.json').payload), SPECIES_DIR);
    expect(species.map((entry) => entry.name).sort()).toEqual([
      'treeoflife.4.0.family.tree',
      'treeoflife.4.0.order.tree',
      'treeoflife.4.0.tree',
      'treeoflife.all_support_values.4.0.tree',
      'treeoflife.all_support_values.current.tree',
      'treeoflife.current.tree',
      'treeoflife.wastral.4.0.tree',
    ]);
    expect(species.every((entry) => entry.modified !== undefined)).toBe(true);
    const genes = parseIndexListing(String(fixture('gene-dir.html.json').payload), GENE_DIR);
    expect(genes.filter((entry) => /^\d+\.tree$/.test(entry.name))).toHaveLength(353);
  });

  it('gene_manifest 真实 fixture：353 行，4471 = D2HGDH / Arabidopsis / 有 record', () => {
    const rows = parseGeneManifest(String(fixture('gene-manifest.json').payload), GENE_MANIFEST);
    expect(rows).toHaveLength(353);
    const row = rows.find((item) => item.geneId === '4471');
    expect(row).toMatchObject({
      exemplarGene: 'D2HGDH',
      exemplarSpecies: 'Arabidopsis thaliana',
      database: 'UniProtKB',
      recordId: 'A0A654FW45',
      inTree: true,
    });
  });

  it('结构漂移：目录不是 HTML / 表头缺列 → 抛错，不返回空数组', () => {
    expect(() => parseIndexListing('<html>oops</html>', SPECIES_DIR)).toThrow(/目录索引/);
    expect(() => parseGeneManifest('Gene_ID\tExemplar_gene\n4471\tD2HGDH', GENE_MANIFEST)).toThrow(/缺少列/);
    expect(() => parseNewickTips('((a,b)', 'memory://x')).toThrow(/分号/);
  });
});

describe('kewpaftol_tree_list', () => {
  it('species 级：列 3 个（主树/支持值/wastral），排除 current 符号链接', async () => {
    const { ctx, urls } = replay({ [SPECIES_DIR]: String(fixture('species-dir.html.json').payload) });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_list')!;
    const out = await tool.run({ level: 'species' }, ctx);
    expect(urls).toEqual([SPECIES_DIR]);
    expect(out.text).toContain('treeoflife.4.0.tree');
    expect(out.text).toContain('treeoflife.all_support_values.4.0.tree');
    expect(out.text).toContain('treeoflife.wastral.4.0.tree');
    expect(out.text).not.toContain('treeoflife.current.tree');
    expect(out.text).toContain('目录共 3 个');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('family / order 级各返回对应文件', async () => {
    const { ctx } = replay({ [SPECIES_DIR]: String(fixture('species-dir.html.json').payload) });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_list')!;
    expect((await tool.run({ level: 'family' }, ctx)).text).toContain('treeoflife.4.0.family.tree');
    expect((await tool.run({ level: 'order' }, ctx)).text).toContain('treeoflife.4.0.order.tree');
  });

  it('gene 级：353 个基因树，4471 带 exemplar D2HGDH / Arabidopsis', async () => {
    const { ctx, urls } = replay({
      [GENE_DIR]: String(fixture('gene-dir.html.json').payload),
      [GENE_MANIFEST]: String(fixture('gene-manifest.json').payload),
    });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_list')!;
    const out = await tool.run({ level: 'gene', keyword: '4471' }, ctx);
    expect(urls).toContain(GENE_DIR);
    expect(urls).toContain(GENE_MANIFEST);
    expect(out.text).toContain('目录共 353 个');
    expect(out.text).toContain('D2HGDH');
    expect(out.text).toContain('Arabidopsis thaliana');
    expect(out.text).toContain('Angiosperms353');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('keyword 0 命中：说“没命中”，不写“不存在”', async () => {
    const { ctx } = replay({
      [GENE_DIR]: String(fixture('gene-dir.html.json').payload),
      [GENE_MANIFEST]: String(fixture('gene-manifest.json').payload),
    });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_list')!;
    const out = await tool.run({ level: 'gene', keyword: 'NO_SUCH_GENE_XYZ' }, ctx);
    expect(out.text).toContain('0 条匹配');
    expect(out.text).toContain('不等于该基因不在 release 里');
    expect(out.text).not.toContain('不存在');
  });

  it('非法 level / limit / 未知参数：本地拒绝且零请求', async () => {
    const { ctx, urls } = replay({});
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_list')!;
    await expect(tool.run({ level: 'clade' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ limit: 0 }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ nope: 1 }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});

describe('kewpaftol_tree_get', () => {
  it('order 树：落盘 + manifest + 摘要（69 tips / 支持值范围），正文不含 Newick', async () => {
    const order = String(fixture('order-tree.json').payload);
    const { ctx, urls } = replay({ [ORDER_TREE]: order });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_get')!;
    const out = await tool.run({ level: 'order' }, ctx);
    expect(urls).toEqual([ORDER_TREE]);
    expect(out.meta.dataState).toBe('DATA');
    expect(out.text).toContain('tips=69');
    expect(out.text).toContain('order=69');
    expect(out.text).not.toContain('Gnetales,Ephedrales');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    const raw = out.raw as { file: string; body_sha256: string; body_bytes: number; tips: number };
    expect(raw.tips).toBe(69);
    expect(raw.body_bytes).toBe(utf8Bytes(order));
    expect(raw.body_sha256).toMatch(/^[0-9a-f]{64}$/);
    const manifestJson = JSON.parse(readFileSync(`${raw.file}.manifest.json`, 'utf8')) as {
      source: string; release: string; level: string; body_bytes: number; body_sha256: string;
      url: string; license: string; tip_label_scheme: string; retrieved_at: string;
    };
    expect(manifestJson.source).toBe('kewpaftol');
    expect(manifestJson.release).toBe('4.0');
    expect(manifestJson.level).toBe('order');
    expect(manifestJson.body_bytes).toBe(utf8Bytes(order));
    expect(manifestJson.body_sha256).toBe(raw.body_sha256);
    expect(manifestJson.url).toBe(ORDER_TREE);
    expect(manifestJson.license).toContain('CC BY 4.0');
    expect(manifestJson.tip_label_scheme).toContain('<Order>_<Family>');
    expect(Number.isNaN(Date.parse(manifestJson.retrieved_at))).toBe(false);
  });

  it('contains：物种树里按 tip 标签定位 Triticum_aestivum', async () => {
    const { ctx } = replay({ [SPECIES_MAIN]: SMALL_SPECIES_TREE });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_get')!;
    const out = await tool.run({ level: 'species', contains: 'Triticum aestivum' }, ctx);
    expect(out.text).toContain('命中 1 个 tip');
    expect(out.text).toContain('Poales_Poaceae_Triticum_aestivum_A');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('contains 0 命中：明说“不等于不存在”', async () => {
    const { ctx } = replay({ [SPECIES_MAIN]: SMALL_SPECIES_TREE });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_get')!;
    const out = await tool.run({ level: 'species', contains: 'Fragaria_vesca' }, ctx);
    expect(out.text).toContain('命中 0 个 tip');
    expect(out.text).toContain('不等于该物种/序列在 Kew 数据里不存在');
  });

  it('gene：给 gene_id 时带 exemplar 注释，并说明不是物种基因模型 ID', async () => {
    const { ctx, urls } = replay({
      [GENE_4471]: SMALL_GENE_TREE,
      [GENE_MANIFEST]: String(fixture('gene-manifest.json').payload),
    });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_get')!;
    const out = await tool.run({ level: 'gene', gene_id: '4471' }, ctx);
    expect(urls).toContain(GENE_4471);
    expect(out.text).toContain('D2HGDH');
    expect(out.text).toContain('A0A654FW45');
    expect(out.text).toContain('Angiosperms353');
    expect(out.text).toContain('不是物种基因模型 ID');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('缓存命中不重新联网；refresh=true 重新请求', async () => {
    const order = String(fixture('order-tree.json').payload);
    const list = tools();
    const tool = list.find((item) => item.name === 'kewpaftol_tree_get')!;
    await tool.run({ level: 'order' }, replay({ [ORDER_TREE]: order }).ctx);
    const second = replay({});
    const cached = await tool.run({ level: 'order' }, second.ctx);
    expect(second.urls).toHaveLength(0);
    expect(cached.text).toContain('命中本地缓存');
    const third = replay({ [ORDER_TREE]: order });
    await tool.run({ level: 'order', refresh: true }, third.ctx);
    expect(third.urls).toEqual([ORDER_TREE]);
  });

  it('非法参数：gene 缺 gene_id / 非 gene 带 gene_id / 非法 variant / 非法 gene_id 均零请求', async () => {
    const { ctx, urls } = replay({});
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_get')!;
    await expect(tool.run({ level: 'gene' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ level: 'species', gene_id: '4471' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ level: 'family', variant: 'main' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ level: 'gene', gene_id: 'abc' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ level: 'gene', gene_id: '4471', contains: '' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});

describe('kewpaftol_tree_annotate', () => {
  it('release / 许可 / 署名 / tip 标签从 release notes 读出；发布日期写未声明', async () => {
    const { ctx, urls } = replay({ [RELEASE_NOTES]: String(fixture('release-notes-4.0.json').payload) });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_annotate')!;
    const out = await tool.run({}, ctx);
    expect(urls).toEqual([RELEASE_NOTES]);
    expect(out.text).toContain('release 4.0');
    expect(out.text).toContain('CC BY 4.0');
    expect(out.text).toContain('Baker et al. 2022');
    expect(out.text).toContain('10.1093/sysbio/syab035');
    expect(out.text).toContain('发布日期：未声明');
    expect(out.text).toContain('<Order>_<Family>_<Genus>_<Species>_<Sequence_ID>');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    const raw = out.raw as { release: string; release_declared_date: unknown };
    expect(raw.release).toBe('4.0');
    expect(raw.release_declared_date).toBeNull();
  });

  it('指定 level=gene 时附目录 Size / Last modified，并说明不是发布日期', async () => {
    const { ctx } = replay({
      [RELEASE_NOTES]: String(fixture('release-notes-4.0.json').payload),
      [GENE_DIR]: String(fixture('gene-dir.html.json').payload),
    });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_annotate')!;
    const out = await tool.run({ level: 'gene', gene_id: '4471' }, ctx);
    expect(out.text).toContain('4471.tree');
    expect(out.text).toContain('不是发布日期');
  });

  it('release notes 不再声明 CC BY 4.0 时抛结构错，不自动署名', async () => {
    const { ctx } = replay({ [RELEASE_NOTES]: 'Release 4.0\n\nCiting us\nBaker et al. 2022\n' });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_annotate')!;
    await expect(tool.run({}, ctx)).rejects.toThrow(/CC BY 4\.0/);
  });

  it('非法参数零请求', async () => {
    const { ctx, urls } = replay({});
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_annotate')!;
    await expect(tool.run({ level: 'gene' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ gene_id: '4471' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});

describe('kewpaftol_tree_taxon_overlap', () => {
  it('按完整 tip 标签对齐：matched / gene_only / species_only 守恒', async () => {
    const { ctx, urls } = replay({ [GENE_4471]: SMALL_GENE_TREE, [SPECIES_MAIN]: SMALL_SPECIES_TREE });
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_taxon_overlap')!;
    const out = await tool.run({ gene_id: '4471' }, ctx);
    expect(urls).toContain(GENE_4471);
    expect(urls).toContain(SPECIES_MAIN);
    const raw = out.raw as {
      gene_tips: number; species_tips: number; matched: number; gene_only: number; species_only: number;
      label_in_gene_tree: number; label_in_species_tree: number;
    };
    expect(raw.gene_tips).toBe(5);
    expect(raw.species_tips).toBe(5);
    expect(raw.matched).toBe(4);
    expect(raw.gene_only).toBe(1);
    expect(raw.species_only).toBe(1);
    expect(raw.matched + raw.gene_only).toBe(raw.gene_tips);
    expect(raw.label_in_gene_tree).toBe(1);
    expect(raw.label_in_species_tree).toBe(1);
    expect(out.text).toContain('matched=4');
    expect(out.text).toContain('gene_only=1');
    expect(out.text).toContain('Malus_domestica');
    expect(out.text).toContain('按标本/序列级对齐');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('非法 gene_id / species_label：本地拒绝零请求', async () => {
    const { ctx, urls } = replay({});
    const tool = tools().find((item) => item.name === 'kewpaftol_tree_taxon_overlap')!;
    await expect(tool.run({ gene_id: 'x' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ gene_id: '4471', species_label: 'wheat' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});

describe('失败路径（六态；共享层真实分类）', () => {
  const getTool = () => tools().find((item) => item.name === 'kewpaftol_tree_get')!;

  it('502：UPSTREAM_UNREACHABLE，错误含状态码；不吞异常', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('bad gateway', {
      status: 502, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await getTool().run({ level: 'order' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('502');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('429：报限流并透出 Retry-After；不当成空结果', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('slow down', {
      status: 429, headers: { 'content-type': 'text/plain', 'retry-after': '1' },
    })) as Fetcher;
    const err = await getTool().run({ level: 'order' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('429');
    expect(((err as UpstreamError).meta).retryAfter).toBe('1');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('200 空正文：AMBIGUOUS_NO_DATA；不写“不存在”', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('', {
      status: 200, headers: { 'content-type': 'application/octet-stream' },
    })) as Fetcher;
    const err = await getTool().run({ level: 'order' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('正文为空');
    expect((err as Error).message).not.toContain('不存在');
    expect(((err as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('200 HTML：不把 HTML 当树；UPSTREAM_UNREACHABLE', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('<!doctype html><html>oops</html>', {
      status: 200, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await getTool().run({ level: 'order' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('不是以 ( 开头的 Newick');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('404：没有文档化 not-found 哨兵 → AMBIGUOUS_NO_DATA，不写“树不存在”', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('<html>404</html>', {
      status: 404, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await getTool().run({ level: 'gene', gene_id: '999999' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('404');
    expect(((err as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('树正文超过 8 MB 上限：拒收，不截断后当完整树', async () => {
    const http = (async (url: string) => ({
      data: 'x', url, status: 200, durationMs: 1, attempts: 1, bodyKind: 'text' as const,
      bodyBytes: 8 * 1024 * 1024 + 1, dataState: 'DATA' as const,
    })) as Fetcher;
    const err = await getTool().run({ level: 'order' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('超过本仓单棵树');
  });

  it('六态覆盖说明：NO_DATA_CONFIRMED / NO_DATA_SENTINEL 在本源不适用', () => {
    // 本源没有文档化的 not-found 哨兵，也没有业务空信封；按 §4.3 铁律，404/空形态只能是 AMBIGUOUS。
    const notFound = classifyResponse({ url: GENE_4471, status: 404, body: 'missing', contentType: 'text/html' });
    expect(notFound.state).toBe('AMBIGUOUS_NO_DATA');
    const empty = classifyResponse({ url: ORDER_TREE, status: 200, body: '', bodyKind: 'empty' });
    expect(empty.state).toBe('AMBIGUOUS_NO_DATA');
    const html = classifyResponse({ url: ORDER_TREE, status: 200, body: '<html>x</html>', contentType: 'text/html' });
    expect(html.state).toBe('UPSTREAM_UNREACHABLE');
    const param = classifyResponse({ url: ORDER_TREE, status: 200, parsed: { a: 1 } });
    expect(param.state).toBe('DATA');
  });
});

describe('probe 与 fixture 证据', () => {
  it('probe：order 树是 Newick；HTML / 空文本被拒', () => {
    const order = String(fixture('order-tree.json').payload);
    expect(() => validateProbe(order)).not.toThrow();
    expect(() => validateProbe('<html></html>')).toThrow();
    expect(() => validateProbe('')).toThrow();
  });

  it('真采集 fixture 带 rawBody + sourceSha256；两份大树前缀件不带假哈希', () => {
    for (const name of ['family-tree.json', 'order-tree.json', 'release-notes-4.0.json', 'gene-manifest.json', 'species-dir.html.json', 'gene-dir.html.json']) {
      const entry = fixture(name);
      expect(entry.capture?.sourceSha256, name).toMatch(/^[0-9A-F]{64}$/);
      expect(entry.capture?.rawBodySource, name).toBe('re-collected');
      expect(entry.rawBody, name).toBeTruthy();
    }
    for (const name of ['species-tree-head.json', 'gene-tree-4471-head.json']) {
      const entry = fixture(name);
      expect(entry.capture?.sourceSha256, name).toBeUndefined();
      expect(entry.rawBody, name).toBeUndefined();
      expect(entry.capture?.sourceBytes, name).toBeGreaterThan(1_000_000);
      expect(String(entry.payload).length).toBe(8192);
    }
  });
});
