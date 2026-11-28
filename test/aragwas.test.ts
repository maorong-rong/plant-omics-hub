import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/aragwas/manifest.js';
import { validateProbe } from '../src/sources/aragwas/probe.js';
import { normalizeGeneId, tools } from '../src/sources/aragwas/tools.js';

interface Fixture {
  capture: { request: string; status: number; contentType: string; sourceBytes: number; sourceSha256: string };
  payload: unknown;
  rawBody: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(`src/sources/aragwas/fixtures/${name}.json`, 'utf8')) as Fixture;
}

function def(name: string) {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new Error(`missing ${name}`);
  return tool;
}

interface Route { match: (url: string) => boolean; fixture: string }

function replay(routes: Route[]): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const route = routes.find((item) => item.match(url));
    if (!route) throw new Error(`测试没有登记这个 URL：${url}`);
    const file = fixture(route.fixture);
    const evidence = classifyResponse({
      url,
      status: file.capture.status,
      body: file.rawBody,
      parsed: file.payload,
      contentType: file.capture.contentType,
    });
    return {
      data: file.payload,
      url,
      status: file.capture.status,
      durationMs: 11,
      attempts: 1,
      contentType: file.capture.contentType,
      bodyKind: 'json',
      bodyBytes: utf8Bytes(file.rawBody),
      dataState: evidence.state,
      dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

function stub(status: number, body: string, contentType: string): ToolContext {
  const http = createFetcher({ retries: 0 }, async () => new Response(body, {
    status,
    headers: { 'content-type': contentType },
  })) as Fetcher;
  return { http };
}

const SEARCH_ROUTES: Route[] = [
  { match: (url) => url.includes('/search/search_results/FLC/'), fixture: 'api-search-flc' },
  { match: (url) => url.includes('/search/search_results/zzzznotfound/'), fixture: 'api-search-empty' },
];

const STUDY_ROUTES: Route[] = [
  { match: (url) => url.includes('/studies/1/associations/') && url.includes('maf=10'), fixture: 'api-study-1-associations-empty' },
  { match: (url) => url.includes('/studies/1/associations/') && url.includes('significant=p'), fixture: 'api-study-1-associations-p-empty' },
  { match: (url) => url.includes('/studies/1/associations/') && url.includes('significant=b'), fixture: 'api-study-1-associations-empty' },
  { match: (url) => url.includes('/studies/1/associations/'), fixture: 'api-study-1-associations' },
  { match: (url) => /\/studies\/1\/$/.test(url), fixture: 'api-study-1' },
  { match: (url) => /\/studies\/99999\/$/.test(url), fixture: 'api-study-99999' },
];

const GENE_ROUTES: Route[] = [
  { match: (url) => url.includes('/genes/AT1G01010/associations/'), fixture: 'api-gene-at1g01010-associations' },
  { match: (url) => /\/genes\/AT1G01010\/$/.test(url), fixture: 'api-gene-at1g01010' },
];

const calls: Array<[string, Record<string, unknown>, Route[]]> = [
  ['aragwas_search', { query: 'FLC' }, SEARCH_ROUTES],
  ['aragwas_study_associations', { study_id: 1 }, STUDY_ROUTES],
  ['aragwas_gene_associations', { gene_id: 'AT1G01010' }, GENE_ROUTES],
];

describe('AraGWAS schema 与 manifest', () => {
  it('三个工具都以 aragwas_ 开头，parameters 是 object 且禁止额外参数', () => {
    expect(tools.map((tool) => tool.name)).toEqual([
      'aragwas_search', 'aragwas_study_associations', 'aragwas_gene_associations',
    ]);
    for (const tool of tools) {
      expect(tool.name.startsWith('aragwas_')).toBe(true);
      expect(tool.name.length).toBeLessThanOrEqual(43);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(80);
    }
  });

  it('manifest：T1、单物种拟南芥、无鉴权、B 档许可边界、不整包', () => {
    expect(manifest.id).toBe('aragwas');
    expect(manifest.tier).toBe('T1');
    expect(manifest.docs).toBe('https://aragwas.1001genomes.org/docs/');
    expect(manifest.apiBase).toBe('https://aragwas.1001genomes.org/api');
    expect(manifest.auth).toBe('none');
    expect(manifest.species).toEqual(['Arabidopsis thaliana']);
    expect(manifest.services).toEqual(['gene', 'variant']);
    expect(manifest.probe.path).toBe('/version/');
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('MIT');
    expect(caveats).toContain('CC BY 4.0');
    expect(caveats).toContain('数据条目没有单独的数据许可');
    expect(caveats).toContain('不整包下载');
    expect(caveats).toContain('只有拟南芥');
  });

  it('三个工具的成功输出都 ≤ 4096 UTF-8 字节', async () => {
    for (const [name, args, routes] of calls) {
      const { ctx } = replay(routes);
      const result = await invokeTool(def(name), args, { http: ctx.http });
      expect(utf8Bytes(result.text), name).toBeLessThanOrEqual(4096);
    }
  });
});

describe('aragwas_search：study / phenotype / gene 三组搜索', () => {
  it('FLC：URL 正确，三组结果、DOI 与口径都在正文里', async () => {
    const { ctx, urls } = replay(SEARCH_ROUTES);
    const result = await invokeTool(def('aragwas_search'), { query: 'FLC' }, { http: ctx.http });
    expect(urls).toEqual(['https://aragwas.1001genomes.org/api/search/search_results/FLC/']);
    expect(result.text).toContain('AraGWAS 搜索「FLC」');
    expect(result.text).toContain('study 1 / phenotype 1 / gene 1');
    expect(result.text).toContain('FLC');
    expect(result.text).toContain('AT5G10140');
    expect(result.text).toContain('10.21958/gwas:29');
    expect(result.text).toContain('10.21958/gwas:29');
    expect(result.text).toContain('统计关联');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('无命中：200 空三组，写“0 条不等于不存在”', async () => {
    const { ctx } = replay(SEARCH_ROUTES);
    const result = await invokeTool(def('aragwas_search'), { query: 'zzzznotfound' }, { http: ctx.http });
    expect(result.text).toContain('没有命中');
    expect(result.text).toContain('0 条不等于该对象不存在');
  });

  it('非法 query 在联网前拒绝（空、带路径分隔、..）', async () => {
    for (const query of ['', 'FLC/AT1G01010', '..', 'a?b']) {
      const { ctx, urls } = replay(SEARCH_ROUTES);
      await expect(invokeTool(def('aragwas_search'), { query }, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls, query).toHaveLength(0);
    }
  });
});

describe('aragwas_study_associations：study 元数据 + top 关联', () => {
  it('study 1：两次请求、阈值/样本/DOI/SNP 都在正文里', async () => {
    const { ctx, urls } = replay(STUDY_ROUTES);
    const result = await invokeTool(def('aragwas_study_associations'), { study_id: 1, significant: '0' }, { http: ctx.http });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe('https://aragwas.1001genomes.org/api/studies/1/');
    expect(urls[1]).toContain('/studies/1/associations/');
    expect(urls[1]).toContain('limit=5');
    expect(urls[1]).toContain('page=1');
    expect(urls[1]).toContain('significant=0');
    expect(result.text).toContain('AraGWAS study #1');
    expect(result.text).toContain('FT Diameter Field');
    expect(result.text).toContain('10.21958/gwas:1');
    expect(result.text).toContain('Bonferroni');
    expect(result.text).toContain('chr1');
    expect(result.text).toContain('统计关联');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('默认 significant=p：显式 permutation 阈值可返回 0 条（study 1 的 top 都低于阈值）', async () => {
    const { ctx, urls } = replay(STUDY_ROUTES);
    const result = await invokeTool(def('aragwas_study_associations'), { study_id: 1 }, { http: ctx.http });
    expect(urls[1]).toContain('significant=p');
    expect(result.text).toContain('本次筛选下 0 条关联');
    expect(result.text).toContain('significant=0');
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('过滤参数进入 URL：significant=b / chr / maf / annotation / type', async () => {
    const { ctx, urls } = replay(STUDY_ROUTES);
    await invokeTool(def('aragwas_study_associations'), {
      study_id: 1, significant: 'b', limit: 3, page: 2, chr: 2, maf: '1-5', annotation: 'ns', type: 'genic',
    }, { http: ctx.http });
    expect(urls[1]).toContain('significant=b');
    expect(urls[1]).toContain('chr=2');
    expect(urls[1]).toContain('maf=1-5');
    expect(urls[1]).toContain('annotation=ns');
    expect(urls[1]).toContain('type=genic');
    expect(urls[1]).toContain('page=2');
  });

  it('0 条关联：不写“没有关联”，落 AMBIGUOUS_NO_DATA', async () => {
    const { ctx } = replay(STUDY_ROUTES);
    const result = await invokeTool(def('aragwas_study_associations'), { study_id: 1, maf: '10' }, { http: ctx.http });
    expect(result.text).toContain('本次筛选下 0 条关联');
    expect(result.text).toContain('0 条不等于');
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('非法 study_id / 参数在联网前拒绝', async () => {
    for (const args of [
      { study_id: 0 },
      { study_id: '1' },
      { study_id: 1, significant: 'x' },
      { study_id: 1, limit: 26 },
      { study_id: 1, chr: 6 },
      { study_id: 1, unknown: true },
    ]) {
      const { ctx, urls } = replay(STUDY_ROUTES);
      await expect(invokeTool(def('aragwas_study_associations'), args, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls, JSON.stringify(args)).toHaveLength(0);
    }
  });

  it('不存在的 study：404 落 AMBIGUOUS_NO_DATA，不写“不存在”', async () => {
    const { ctx } = replay(STUDY_ROUTES);
    const error = await invokeTool(def('aragwas_study_associations'), { study_id: 99999 }, { http: ctx.http })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect((error as Error).message).toContain('不能据此判定对象不存在');
  });
});

describe('aragwas_gene_associations：AGI 基因 + 基因区关联', () => {
  it('AT1G01010：两次请求、isoform/坐标/关联数都在正文里', async () => {
    const { ctx, urls } = replay(GENE_ROUTES);
    const result = await invokeTool(def('aragwas_gene_associations'), { gene_id: 'AT1G01010' }, { http: ctx.http });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe('https://aragwas.1001genomes.org/api/genes/AT1G01010/');
    expect(urls[1]).toContain('/genes/AT1G01010/associations/');
    expect(urls[1]).toContain('significant=p');
    expect(result.text).toContain('AT1G01010');
    expect(result.text).toContain('AT1G01010.1');
    expect(result.text).toContain('筛选后共 28 条');
    expect(result.text).toContain('chr1');
    expect(result.text).toContain('统计关联');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('小写 AGI 归一化为大写；offset 与过滤参数进入 URL', async () => {
    const { ctx, urls } = replay(GENE_ROUTES);
    await invokeTool(def('aragwas_gene_associations'), {
      gene_id: 'at1g01010', significant: '0', limit: 3, offset: 3, maf: '10', annotation: 's', type: 'non-genic',
    }, { http: ctx.http });
    expect(urls[0]).toContain('/genes/AT1G01010/');
    expect(urls[1]).toContain('offset=3');
    expect(urls[1]).toContain('significant=0');
    expect(urls[1]).toContain('maf=10');
    expect(urls[1]).toContain('annotation=s');
    expect(urls[1]).toContain('type=non-genic');
  });

  it('非法 AGI 在联网前拒绝（空、isoform、非拟南芥格式）', async () => {
    for (const geneId of ['', 'AT1G01010.1', 'AT9G99999', 'Os01g0100100', '../AT1G01010']) {
      const { ctx, urls } = replay(GENE_ROUTES);
      await expect(invokeTool(def('aragwas_gene_associations'), { gene_id: geneId }, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls, geneId).toHaveLength(0);
    }
    expect(() => normalizeGeneId('at5g10140')).not.toThrow();
    expect(normalizeGeneId('at5g10140')).toBe('AT5G10140');
  });

  it('不存在的 AGI：上游 500 → UPSTREAM_UNREACHABLE，不伪装成 404', async () => {
    const ctx = stub(500, '<h1>Server Error (500)</h1>', 'text/html');
    const error = await invokeTool(def('aragwas_gene_associations'), { gene_id: 'AT1G01010' }, { http: ctx.http })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('UPSTREAM_UNREACHABLE');
  });
});

describe('probe', () => {
  it('接受 /version/ 信封；拒绝缺字段 / 坏 githash', () => {
    expect(() => validateProbe(fixture('api-version').payload)).not.toThrow();
    expect(() => validateProbe({ version: 'master', build: '3' })).toThrow();
    expect(() => validateProbe({ version: 'master', build: '3', githash: 'not-a-sha' })).toThrow();
    expect(() => validateProbe([])).toThrow();
  });
});
