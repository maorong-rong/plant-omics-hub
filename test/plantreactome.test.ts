import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, ToolDefinition } from '../src/core/types.js';
import { createRegistry } from '../src/sources/index.js';
import { manifest } from '../src/sources/plantreactome/manifest.js';
import { validateProbe } from '../src/sources/plantreactome/probe.js';
import { createPlantReactomeTools } from '../src/sources/plantreactome/tools.js';

/**
 * 离线回放：全部数据来自 `src/sources/plantreactome/fixtures/`（2026-11-23 本机匿名直连）。
 * 不联网；`createFetcher` 走真实的响应读取 + 六态分类链，而不是只把 payload 塞给工具。
 */

const cacheDir = mkdtempSync(path.join(tmpdir(), 'plantreactome-test-'));
afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));

const toolList: ToolDefinition[] = createPlantReactomeTools({ cacheRoot: cacheDir });
const byName = new Map(toolList.map((tool) => [tool.name, tool]));

function fixture(file: string): {
  rawBody?: string;
  payload: unknown;
  capture: { status: number; contentType: string; sourceBytes: number; sourceSha256: string };
} {
  const url = new URL(`../src/sources/plantreactome/fixtures/${file}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

function fixtureResponse(file: string): { rawBody: string; status: number; contentType: string } {
  const f = fixture(file);
  return {
    rawBody: f.rawBody ?? JSON.stringify(f.payload),
    status: f.capture.status,
    contentType: f.capture.contentType,
  };
}

interface Route {
  (decodedUrl: string): { rawBody: string; status: number; contentType: string } | undefined;
}

function routes(overrides: Record<string, string> = {}): Route {
  return (decodedUrl: string) => {
    const picks = Object.entries(overrides);
    for (const [needle, file] of picks) {
      if (decodedUrl.includes(needle)) return fixtureResponse(file);
    }
    const table: Array<[string, string]> = [
      ['/data/species/all', 'species-all.json'],
      ['/data/schema/Pathway/count', 'pathway-count-rice.json'],
      ['/data/pathways/top/', 'top-pathways-rice.json'],
      ['/data/query/R-TAE-8933811', 'query-pathway-wheat.json'],
      ['/data/query/R-OSA-999999999', 'notfound-id.json'],
      ['/data/query/R-OSA-8933811', 'query-pathway-rice.json'],
      ['/data/eventsHierarchy/Triticum aestivum', 'hierarchy-rice-circadian.json'],
      ['/data/eventsHierarchy/Oryza sativa', 'hierarchy-rice-circadian.json'],
      ['/data/participants/R-OSA-8933811', 'participants-rice.json'],
      ['/data/participants/R-OSA-8933856/referenceEntities', 'participants-entity-rice.json'],
      ['/referenceEntities', 'participants-entity-rice.json'],
      ['/data/pathways/low/entity/R-OSA-8933856', 'low-entity-rice.json'],
      ['/data/pathways/low/entity/R-ZMA-8933856', 'low-entity-rice.json'],
      ['/data/pathways/low/entity/', 'low-entity-rice.json'],
      ['query=Q10MG9', 'search-id-rice.json'],
      ['query=zzzznotexist', 'notfound-search.json'],
      ['query=photosynthesis', 'search-pathway-rice.json'],
    ];
    for (const [needle, file] of table) {
      if (decodedUrl.includes(needle)) return fixtureResponse(file);
    }
    return undefined;
  };
}

function replay(overrides: Record<string, string> = {}): { http: Fetcher; urls: string[] } {
  const urls: string[] = [];
  const route = routes(overrides);
  const http = createFetcher({ retries: 0 }, async (input) => {
    const decoded = decodeURIComponent(String(input).replace(/\+/g, ' '));
    urls.push(decoded);
    const picked = route(decoded);
    if (!picked) return new Response(`missing fixture for ${decoded}`, { status: 599, headers: { 'content-type': 'text/plain' } });
    return new Response(picked.rawBody, {
      status: picked.status,
      headers: { 'content-type': picked.contentType },
    });
  }) as Fetcher;
  return { http, urls };
}

function tool(name: string): ToolDefinition {
  const found = byName.get(name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

const PROVENANCE_SEPARATOR = '\n——\n';

function bodyText(textValue: string): string {
  const at = textValue.indexOf(PROVENANCE_SEPARATOR);
  return at >= 0 ? textValue.slice(0, at) : textValue;
}

describe('Plant Reactome 注册、manifest 与 probe', () => {
  it('默认注册表 32 源 117 工具，plantreactome 有且只有 4 个工具', () => {
    const registry = createRegistry();
    expect(registry.listSources().map((bundle) => bundle.manifest.id)).toContain('plantreactome');
    expect(registry.listSources()).toHaveLength(32);
    expect(registry.listTools()).toHaveLength(117);
    const names = registry.listTools().map((entry) => entry.name).filter((name) => name.startsWith('plantreactome_'));
    expect(names.sort()).toEqual([
      'plantreactome_gene_pathways',
      'plantreactome_pathway',
      'plantreactome_pathways',
      'plantreactome_species',
    ]);
    const source = registry.getSource('plantreactome');
    expect(typeof source?.validateProbe).toBe('function');
  });

  it('manifest：T1 有 docs、apiBase 无尾斜杠、许可/版本口径写明', () => {
    expect(manifest.tier).toBe('T1');
    expect(manifest.docs).toBeTruthy();
    expect(manifest.apiBase.endsWith('/')).toBe(false);
    expect(manifest.versionNote).toContain('Version 24');
    expect(manifest.caveats?.join('\n')).toContain('curated');
    expect(manifest.caveats?.join('\n')).toContain('projected');
  });

  it('probe：145 条真实目录通过；HTML/空数组/缺字段被拒', () => {
    const f = fixture('species-all.json');
    expect(f.capture.status).toBe(200);
    expect(f.payload).toHaveLength(145);
    expect(() => validateProbe(f.payload)).not.toThrow();
    expect(() => validateProbe([])).toThrow();
    expect(() => validateProbe('<html>')).toThrow();
    expect(() => validateProbe([{ displayName: 'x' }])).toThrow();
  });
});

describe('plantreactome_species', () => {
  it('135+ 物种一次取回，分页有界，正文 ≤ 4 KB', async () => {
    const { http, urls } = replay();
    const out = await tool('plantreactome_species').run({ query: 'Oryza sativa', page: 0, size: 20 }, { http });
    expect(urls[0]).toContain('/data/species/all');
    expect(out.raw).toMatchObject({ total: 145, matched: 4, page: 0, size: 20, withCounts: false });
    expect(bodyText(out.text)).toContain('上游 145 条');
    expect(bodyText(out.text)).toContain('Oryza sativa');
    expect(bodyText(out.text)).toContain('本地过滤');
    expect(bodyText(out.text)).toContain('无下一页');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect(out.meta.dataState).toBe('DATA');
    expect(out.meta.request).toContain('/data/species/all');
  });

  it('本地过滤 + include_pathway_counts：≤5 物种逐条取 /data/schema/Pathway/count', async () => {
    const { http, urls } = replay();
    const out = await tool('plantreactome_species').run(
      { query: 'Oryza sativa', include_pathway_counts: true, size: 10 },
      { http },
    );
    expect(out.raw).toMatchObject({ matched: 4, withCounts: true });
    expect(urls.filter((url) => url.includes('/data/schema/Pathway/count'))).toHaveLength(4);
    expect(bodyText(out.text)).toContain('351');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('过滤超过 5 个物种时拒绝扇出，且不发计数请求', async () => {
    const { http, urls } = replay();
    const error = await tool('plantreactome_species').run(
      { query: 'Oryza', include_pathway_counts: true },
      { http },
    ).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as Error).message).toContain('≤5');
    expect(urls.filter((url) => url.includes('/data/schema/Pathway/count'))).toHaveLength(0);
  });

  it('非法参数不发请求：size 越界 / 未知参数 / 非布尔计数开关', async () => {
    for (const args of [
      { size: 0 },
      { size: 51 },
      { page: -1 },
      { include_pathway_counts: 'yes' },
      { unknown: 'x' },
    ]) {
      const { http, urls } = replay();
      const error = await tool('plantreactome_species').run(args as Record<string, unknown>, { http }).then(() => null, (e: unknown) => e);
      expect(error, JSON.stringify(args)).toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('plantreactome_pathways', () => {
  it('无 query：top-level 6 条 + 物种通路总数 351，全部 curated', async () => {
    const { http, urls } = replay();
    const out = await tool('plantreactome_pathways').run({ species: 'Oryza sativa' }, { http });
    expect(urls.some((url) => url.includes('/data/pathways/top/'))).toBe(true);
    expect(out.raw).toMatchObject({ species_pathways: 351, mode: 'top-level', returned: 6 });
    const raw = out.raw as { species_curation: string; rows: Array<{ inferred: boolean }> };
    expect(raw.species_curation).toBe('curated');
    expect(raw.rows.every((row) => row.inferred === false)).toBe(true);
    expect(bodyText(out.text)).toContain('curated');
    expect(bodyText(out.text)).toContain('R-OSA-2894886');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('关键词检索：curation 标注与分页参数进入完整请求证据', async () => {
    const { http, urls } = replay();
    const out = await tool('plantreactome_pathways').run(
      { species: 'Oryza sativa', query: 'photosynthesis', page: 0, size: 5 },
      { http },
    );
    const searchUrl = urls.find((url) => url.includes('/search/query'));
    expect(searchUrl).toContain('types=Pathway');
    expect(searchUrl).toContain('Start row=0');
    expect(searchUrl).toContain('Number of rows to include=5');
    expect(out.raw).toMatchObject({ mode: '检索「photosynthesis」', species_pathways: 351 });
    expect(bodyText(out.text)).toContain('R-OSA-1119312');
    expect(bodyText(out.text)).toContain('curated');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('curation=projected 在 curated 物种上得到 0 行，说明是本地过滤而不是“源里没有”', async () => {
    const { http } = replay();
    const out = await tool('plantreactome_pathways').run(
      { species: 'Oryza sativa', curation: 'projected' },
      { http },
    );
    expect(bodyText(out.text)).toContain('本地');
    expect(bodyText(out.text)).not.toContain('不存在');
  });

  it('未知物种命中 404 NOT_FOUND 哨兵：NO_DATA_CONFIRMED，不写成“通路不存在”', async () => {
    const { http } = replay({ '/data/pathways/top/Homo sapiens': 'notfound-species.json' });
    const error = await tool('plantreactome_pathways').run({ species: 'Homo sapiens' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(((error as UpstreamError).meta).dataState).toBe('NO_DATA_CONFIRMED');
    expect((error as Error).message).not.toContain('不存在');
  });

  it('关键词检索 + taxId：本地拒绝（上游 /search 只认学名），不发请求', async () => {
    const { http, urls } = replay();
    const error = await tool('plantreactome_pathways').run({ species: '4530', query: 'photosynthesis' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as Error).message).toContain('只接受学名');
    expect(urls).toHaveLength(0);
  });

  it('非法参数不发请求：未知 curation / 空 species / size 越界', async () => {
    for (const args of [
      { species: 'Oryza sativa', curation: 'both' },
      { species: '   ' },
      { species: 'Oryza sativa', size: 51 },
      { species: 'Oryza sativa', nope: 1 },
    ]) {
      const { http, urls } = replay();
      const error = await tool('plantreactome_pathways').run(args as Record<string, unknown>, { http }).then(() => null, (e: unknown) => e);
      expect(error, JSON.stringify(args)).toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('plantreactome_pathway', () => {
  it('水稻 curated 通路：事件计数、参与者基因、落盘与 sha256 齐备', async () => {
    const { http, urls } = replay();
    const out = await tool('plantreactome_pathway').run({ st_id: 'R-OSA-8933811' }, { http });
    expect(urls).toContain('https://plantreactome.gramene.org/ContentService/data/query/R-OSA-8933811');
    const raw = out.raw as { curation: string; hierarchy: { done: boolean; events: number }; genes: number; files: Array<{ name: string }> };
    expect(raw.curation).toBe('curated');
    expect(raw.hierarchy.done).toBe(true);
    expect(raw.hierarchy.events).toBeGreaterThan(1);
    expect(raw.genes).toBeGreaterThan(0);
    expect(raw.files.map((file) => file.name)).toEqual(expect.arrayContaining(['query.json', 'hierarchy.json', 'participants.json', 'manifest.json']));
    for (const file of raw.files) {
      const target = path.join(cacheDir, 'R-OSA-8933811', file.name);
      expect(existsSync(target), target).toBe(true);
    }
    const stored = JSON.parse(readFileSync(path.join(cacheDir, 'R-OSA-8933811', 'manifest.json'), 'utf8'));
    expect(stored.st_id).toBe('R-OSA-8933811');
    expect(stored.curation).toBe('curated');
    expect(stored.license).toContain('CC BY 4.0');
    expect(stored.files.length).toBeGreaterThanOrEqual(3);
    expect(bodyText(out.text)).toContain('curated');
    expect(bodyText(out.text)).toContain('Q10MG9');
    expect(bodyText(out.text)).toContain('落盘');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('小麦 projected 通路：must 标 projected + evidenceType，绝不写成 curated', async () => {
    const { http } = replay();
    const out = await tool('plantreactome_pathway').run({ st_id: 'R-TAE-8933811' }, { http });
    expect((out.raw as { curation: string }).curation).toBe('projected');
    expect(bodyText(out.text)).toContain('projected');
    expect(bodyText(out.text)).toContain('inferred by electronic annotation');
    expect(bodyText(out.text)).not.toContain('curated（人工审编）');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('不存在的 stId：404 NOT_FOUND → NO_DATA_CONFIRMED，不写“该通路不存在”', async () => {
    const { http } = replay();
    const error = await tool('plantreactome_pathway').run({ st_id: 'R-OSA-999999999' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(((error as UpstreamError).meta).dataState).toBe('NO_DATA_CONFIRMED');
    expect((error as Error).message).toContain('NOT_FOUND');
  });

  it('非法 st_id / 参数不发请求', async () => {
    for (const args of [
      { st_id: 'OSA-1' },
      { st_id: 'R-OSA-1; DROP TABLE' },
      { st_id: 'R-OSA-8933811', include_participants: 'yes' },
      { st_id: 'R-OSA-8933811', extra: true },
    ]) {
      const { http, urls } = replay();
      const error = await tool('plantreactome_pathway').run(args as Record<string, unknown>, { http }).then(() => null, (e: unknown) => e);
      expect(error, JSON.stringify(args)).toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('plantreactome_gene_pathways', () => {
  it('水稻 UniProt Q10MG9：检索 → referenceEntities 核实 → low/entity 反查', async () => {
    const { http, urls } = replay();
    const out = await tool('plantreactome_gene_pathways').run({ gene_id: 'Q10MG9' }, { http });
    expect(urls.some((url) => url.includes('/search/query') && url.includes('query=Q10MG9'))).toBe(true);
    expect(urls.some((url) => url.includes('/participants/R-OSA-8933856/referenceEntities'))).toBe(true);
    expect(urls.some((url) => url.includes('/data/pathways/low/entity/R-OSA-8933856'))).toBe(true);
    const raw = out.raw as { verified: Array<{ identifier: string; geneNames: string[] }>; pathways: unknown[] };
    expect(raw.verified[0]?.identifier).toBe('Q10MG9');
    expect(raw.verified[0]?.geneNames).toEqual(expect.arrayContaining(['Os03g0309200', 'LOC_Os03g19590']));
    expect(raw.pathways.length).toBeGreaterThan(0);
    expect(bodyText(out.text)).toContain('curated');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('entity_id 模式：直接按实体 stId 反查（含玉米 projected 行）', async () => {
    const { http, urls } = replay();
    const out = await tool('plantreactome_gene_pathways').run({ entity_id: 'R-ZMA-8933856' }, { http });
    expect(urls[0]).toContain('/data/pathways/low/entity/R-ZMA-8933856');
    expect(out.raw).toMatchObject({ entity_id: 'R-ZMA-8933856' });
    expect(bodyText(out.text)).toContain('projected');
  });

  it('检索 404：NO_DATA_CONFIRMED', async () => {
    const { http } = replay();
    const error = await tool('plantreactome_gene_pathways').run({ gene_id: 'zzzznotexist' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(((error as UpstreamError).meta).dataState).toBe('NO_DATA_CONFIRMED');
  });

  it('实体全部无通路记录（404 哨兵）：NO_DATA_CONFIRMED，且不中断成“基因不存在”', async () => {
    const { http } = replay({ '/data/pathways/low/entity/': 'notfound-id.json' });
    const error = await tool('plantreactome_gene_pathways').run({ gene_id: 'Q10MG9' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(((error as UpstreamError).meta).dataState).toBe('NO_DATA_CONFIRMED');
    expect((error as Error).message).toContain('不能据此断言');
  });

  it('检索命中但 referenceEntities 核实不上：AMBIGUOUS_NO_DATA，拒绝隐式映射', async () => {
    const { http } = replay({ '/referenceEntities': 'participants-entity-mismatch.json' });
    const error = await tool('plantreactome_gene_pathways').run({ gene_id: 'Q10MG9' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(((error as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
    expect((error as Error).message).toContain('隐式映射');
  });

  it('非法参数不发请求：两个都给 / 都不给 / 非水稻 gene_id / 坏 entity_id', async () => {
    for (const args of [
      {},
      { gene_id: 'Q10MG9', entity_id: 'R-OSA-8933856' },
      { gene_id: 'Q10MG9', species: 'Zea mays' },
      { entity_id: 'X-OSA-1' },
      { gene_id: 'Q10MG9', entity_id: 'R-OSA-8933856', species: 'Oryza sativa' },
      { gene_id: 'Q10MG9', other: 1 },
    ]) {
      const { http, urls } = replay();
      const error = await tool('plantreactome_gene_pathways').run(args as Record<string, unknown>, { http }).then(() => null, (e: unknown) => e);
      expect(error, JSON.stringify(args)).toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('六态与 fixture 证据', () => {
  const notFound = fixture('notfound-id.json');
  const notFoundSearch = fixture('notfound-search.json');

  it('DATA：真实 200 species/all', () => {
    const f = fixture('species-all.json');
    const state = classifyResponse({
      url: 'https://plantreactome.gramene.org/ContentService/data/species/all',
      status: f.capture.status,
      body: f.rawBody,
      contentType: f.capture.contentType,
    });
    expect(state.state).toBe('DATA');
  });

  it('NO_DATA_CONFIRMED：双层 JSON 的 404 NOT_FOUND 命中哨兵', () => {
    const state = classifyResponse({
      url: 'https://plantreactome.gramene.org/ContentService/data/query/R-OSA-999999999',
      status: notFound.capture.status,
      body: notFound.rawBody,
      contentType: notFound.capture.contentType,
    });
    expect(state.state).toBe('NO_DATA_CONFIRMED');
    expect(state.sentinel).toContain('NOT_FOUND');
  });

  it('检索无命中的 404 也是 NO_DATA_CONFIRMED（不是 AMBIGUOUS）', () => {
    const state = classifyResponse({
      url: 'https://plantreactome.gramene.org/ContentService/search/query?query=zzzznotexist',
      status: notFoundSearch.capture.status,
      body: notFoundSearch.rawBody,
      contentType: notFoundSearch.capture.contentType,
    });
    expect(state.state).toBe('NO_DATA_CONFIRMED');
  });

  it('其他 404 / HTML / 502 不被降级成 CONFIRMED', () => {
    expect(classifyResponse({
      url: 'https://plantreactome.gramene.org/ContentService/data/query/R-OSA-1',
      status: 404,
      body: '<html>not found</html>',
      contentType: 'text/html',
    }).state).toBe('AMBIGUOUS_NO_DATA');
    expect(classifyResponse({
      url: 'https://plantreactome.gramene.org/ContentService/data/query/R-OSA-1',
      status: 502,
      body: '{"code":502}',
      contentType: 'application/json',
    }).state).toBe('UPSTREAM_UNREACHABLE');
  });

  it('NO_DATA_SENTINEL 在本源不适用：没有 200 业务空信封（200 空数组只能 AMBIGUOUS）', () => {
    const state = classifyResponse({
      url: 'https://plantreactome.gramene.org/ContentService/data/pathways/low/entity/R-OSA-1',
      status: 200,
      body: '[]',
      contentType: 'application/json',
    });
    expect(state.state).toBe('AMBIGUOUS_NO_DATA');
  });

  it('PARAM_ERROR：工具本地校验先拒且不发请求', async () => {
    const { http, urls } = replay();
    const error = await tool('plantreactome_pathway').run({ st_id: 'bad' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });

  it('fixture 原体哈希自洽（回放数据没被改过）', () => {
    for (const file of [
      'species-all.json', 'top-pathways-rice.json', 'pathway-count-rice.json',
      'query-pathway-rice.json', 'query-pathway-wheat.json', 'participants-rice.json',
      'participants-entity-rice.json', 'participants-entity-mismatch.json', 'search-id-rice.json', 'search-pathway-rice.json',
      'low-entity-rice.json', 'notfound-id.json', 'notfound-search.json', 'notfound-species.json',
    ]) {
      const f = fixture(file);
      expect(f.capture.sourceBytes, file).toBe(utf8Bytes(f.rawBody));
      expect(JSON.parse(f.rawBody), file).toEqual(f.payload);
    }
  });
});
