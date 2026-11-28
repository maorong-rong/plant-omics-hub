import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/planteome/manifest.js';
import { validateProbe } from '../src/sources/planteome/probe.js';
import { tools } from '../src/sources/planteome/tools.js';

interface Fixture {
  capture: { request: string; status: number; contentType: string; sourceBytes: number; sourceSha256: string };
  payload: unknown;
  rawBody: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(`src/sources/planteome/fixtures/${name}.json`, 'utf8')) as Fixture;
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

const TERMS_ROUTES: Route[] = [
  { match: (url) => url.includes('document_category%3Aontology_class') && url.includes('idspace%3ATO'), fixture: 'solr-terms-leaf-to' },
  { match: (url) => url.includes('q=zzzznotaterm'), fixture: 'solr-terms-empty' },
];
const TERM_ROUTES: Route[] = [
  { match: (url) => url.includes('entity=PO%3A0009012'), fixture: 'api-term-po0009012' },
  { match: (url) => url.includes('entity=GO%3A0002740'), fixture: 'api-term-go0002740' },
  { match: (url) => url.includes('entity=PO%3A9999999'), fixture: 'api-term-unknown' },
];
const ANNOTATION_ROUTES: Route[] = [
  { match: (url) => url.includes('annotation_class%3A%22TO%3A0000396%22'), fixture: 'solr-annotations-to0000396' },
  { match: (url) => url.includes('q=AT4G32150'), fixture: 'solr-annotations-at4g32150' },
  { match: (url) => url.includes('annotation_class%3A%22PO%3A9999999%22'), fixture: 'solr-annotations-empty' },
];

function stub(status: number, body: string, contentType: string): ToolContext {
  const http = createFetcher({ retries: 0 }, async () => new Response(body, {
    status,
    headers: { 'content-type': contentType },
  })) as Fetcher;
  return { http };
}

const calls: Array<[string, Record<string, unknown>, Route[]]> = [
  ['planteome_terms', { q: 'leaf', ontology: 'TO' }, TERMS_ROUTES],
  ['planteome_term', { term_id: 'PO:0009012' }, TERM_ROUTES],
  ['planteome_annotations', { term_id: 'TO:0000396' }, ANNOTATION_ROUTES],
];

describe('Planteome 工具 schema 与 manifest', () => {
  it('三个工具都以 planteome_ 开头，parameters 是 object 且禁止额外参数', () => {
    expect(tools.map((tool) => tool.name)).toEqual(['planteome_terms', 'planteome_term', 'planteome_annotations']);
    for (const tool of tools) {
      expect(tool.name.startsWith('planteome_')).toBe(true);
      expect(tool.name.length).toBeLessThanOrEqual(43);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(80);
    }
  });

  it('manifest：T1、官方 JSON 文档、无鉴权、版本 6.0、CC BY 4.0、不把本体写成表达', () => {
    expect(manifest.id).toBe('planteome');
    expect(manifest.tier).toBe('T1');
    expect(manifest.docs).toBe('https://planteome.org/web_services');
    expect(manifest.apiBase).toBe('https://browser.planteome.org');
    expect(manifest.auth).toBe('none');
    expect(manifest.probe.path).toBe('/api/entity/terms?entity=PO:0009012');
    expect(manifest.versionNote).toContain('6.0');
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('CC BY 4.0');
    expect(caveats).toContain('本体 ≠ 基因注释');
    expect(caveats).toContain('不是表达量');
  });

  it('三个工具的成功输出都 ≤ 4096 UTF-8 字节', async () => {
    for (const [name, args, routes] of calls) {
      const { ctx } = replay(routes);
      const result = await invokeTool(def(name), args, { http: ctx.http });
      expect(utf8Bytes(result.text), name).toBeLessThanOrEqual(4096);
    }
  });
});

describe('planteome_terms：术语检索', () => {
  it('按本体过滤的 URL 正确，返回 numFound 与 obsolete 标记', async () => {
    const { ctx, urls } = replay(TERMS_ROUTES);
    const result = await invokeTool(def('planteome_terms'), { q: 'leaf', ontology: 'TO' }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('https://browser.planteome.org/solr/select?');
    expect(urls[0]).toContain('q=leaf');
    expect(urls[0]).toContain('defType=edismax');
    expect(urls[0]).toContain('fq=document_category%3Aontology_class');
    expect(urls[0]).toContain('fq=idspace%3ATO');
    expect(urls[0]).toContain('rows=10');
    expect(result.text).toContain('numFound=171');
    expect(result.text).toContain('TO:0000069');
    expect(result.text).toContain('variegated leaf');
    expect(result.text).toContain('TO:1000001');
    expect(result.text).toContain('OBSOLETE cotyledon size');
    expect(result.text).toContain('obsolete');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('offset 翻页：start 发上游、正文报区间与 numFound（T2）', async () => {
    const { ctx, urls } = replay(TERMS_ROUTES);
    const result = await invokeTool(def('planteome_terms'), { q: 'leaf', ontology: 'TO', limit: 10, offset: 10 }, { http: ctx.http });
    expect(urls[0]).toContain('start=10');
    expect(result.text).toContain('本次 offset=10、limit=10');
    expect(result.text).toContain('第 11–20 条');
    expect(result.text).toContain('numFound=171');
    expect(result.raw).toMatchObject({ offset: 10, limit: 10, numFound: 171, total: 171 });
  });

  it('include_obsolete=false 会加过滤条件；默认不加', async () => {
    const withDefault = replay(TERMS_ROUTES);
    await invokeTool(def('planteome_terms'), { q: 'leaf', ontology: 'TO' }, { http: withDefault.ctx.http });
    expect(withDefault.urls[0]).not.toContain('fq=is_obsolete');
    const filtered = replay(TERMS_ROUTES);
    await invokeTool(def('planteome_terms'), { q: 'leaf', ontology: 'TO', include_obsolete: false }, { http: filtered.ctx.http });
    expect(filtered.urls[0]).toContain('is_obsolete%3Afalse');
  });

  it('非法参数在联网前拒绝（空 q、坏 ontology、越界 limit、未知参数）', async () => {
    for (const args of [
      { q: '' },
      { q: 'leaf', ontology: 'TO;DROP' },
      { q: 'leaf', limit: 100 },
      { q: 'leaf', offset: -1 },
      { q: 'leaf', unknown: true },
    ]) {
      const { ctx, urls } = replay(TERMS_ROUTES);
      await expect(invokeTool(def('planteome_terms'), args, { http: ctx.http })).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls, JSON.stringify(args)).toHaveLength(0);
    }
  });

  it('200 + numFound=0 落 AMBIGUOUS_NO_DATA，不写“不存在”', async () => {
    const { ctx } = replay(TERMS_ROUTES);
    const result = await invokeTool(def('planteome_terms'), { q: 'zzzznotaterm' }, { http: ctx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('本次关键词没有命中任何术语');
    expect(result.text).toContain('不等于');
  });
});

describe('planteome_term：单术语层级与映射', () => {
  it('PO:0009012：定义、父/子、xref、obsolete 状态都来自术语文档', async () => {
    const { ctx, urls } = replay(TERM_ROUTES);
    const result = await invokeTool(def('planteome_term'), { term_id: 'PO:0009012' }, { http: ctx.http });
    expect(urls).toEqual(['https://browser.planteome.org/api/entity/terms?entity=PO%3A0009012']);
    expect(result.text).toContain('PO:0009012 plant structure development stage（本体 PO）');
    expect(result.text).toContain('A stage in the life of a plant structure (PO:0009011)');
    expect(result.text).toContain('状态：现行');
    expect(result.text).toContain('直接父（1）：BFO:0000015 process');
    expect(result.text).toContain('直接子（5）：');
    for (const child of ['PO:0007033', 'PO:0025368', 'PO:0025423', 'PO:0025338', 'PO:0025571']) {
      expect(result.text).toContain(child);
    }
    expect(result.text).toContain('TAIR:0000205');
    expect(result.text).toContain('不是 term↔term 等价映射');
    expect(result.text).not.toContain('BFO:0000003 occurrent［is_a］');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('obsolete 术语原样标出 replaced_by，不静默丢弃', async () => {
    const { ctx } = replay(TERM_ROUTES);
    const result = await invokeTool(def('planteome_term'), { term_id: 'GO:0002740' }, { http: ctx.http });
    expect(result.text).toContain('GO:0002740');
    expect(result.text).toContain('状态：obsolete');
    expect(result.text).toContain('GO:0002719');
  });

  it('未知 ID：业务失败信封落 NO_DATA_SENTINEL，写“本次未取到”不写“不存在”', async () => {
    const { ctx } = replay(TERM_ROUTES);
    const result = await invokeTool(def('planteome_term'), { term_id: 'PO:9999999' }, { http: ctx.http });
    expect(result.meta.dataState).toBe('NO_DATA_SENTINEL');
    expect(result.text).toContain('本次未取到');
    expect(result.text).toContain('不等于');
    expect(result.text).toContain('All IDs unknown');
  });

  it('非法 term_id 不发请求', async () => {
    for (const value of ['', 'PO0009012', 'PO:abc', '../etc/passwd']) {
      const { ctx, urls } = replay(TERM_ROUTES);
      await expect(invokeTool(def('planteome_term'), { term_id: value }, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('planteome_annotations：注释汇总', () => {
  it('按术语：numFound、按物种计数、样例与口径都在正文里', async () => {
    const { ctx, urls } = replay(ANNOTATION_ROUTES);
    const result = await invokeTool(def('planteome_annotations'), { term_id: 'TO:0000396' }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('q=annotation_class%3A%22TO%3A0000396%22');
    expect(urls[0]).toContain('facet.field=taxon_label');
    expect(result.text).toContain('numFound=614');
    expect(result.text).toContain('Zea mays 198');
    expect(result.text).toContain('Sorghum bicolor 178');
    expect(result.text).toContain('Oryza sativa 120');
    expect(result.text).toContain('不是表达量或表型测量值');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('按实体名检索走 edismax，返回注释记录', async () => {
    const { ctx, urls } = replay(ANNOTATION_ROUTES);
    const result = await invokeTool(def('planteome_annotations'), { bioentity: 'AT4G32150' }, { http: ctx.http });
    expect(urls[0]).toContain('q=AT4G32150');
    expect(urls[0]).toContain('defType=edismax');
    expect(result.text).toContain('numFound=51');
    expect(result.text).toContain('vesicle-mediated transport');
    expect(result.text).toContain('Arabidopsis thaliana');
  });

  it('taxon 过滤：NCBITaxon ID 用 taxon 字段，物种名用 taxon_label 字段', async () => {
    const byId = replay(ANNOTATION_ROUTES);
    await invokeTool(def('planteome_annotations'), { term_id: 'TO:0000396', taxon: 'NCBITaxon:4530' }, { http: byId.ctx.http });
    expect(byId.urls[0]).toContain('fq=taxon%3A%22NCBITaxon%3A4530%22');
    const byLabel = replay(ANNOTATION_ROUTES);
    await invokeTool(def('planteome_annotations'), { term_id: 'TO:0000396', taxon: 'Oryza sativa' }, { http: byLabel.ctx.http });
    expect(byLabel.urls[0]).toContain('fq=taxon_label%3A%22Oryza+sativa%22');
  });

  it('term_id 与 bioentity 必须二选一；非法组合不发请求', async () => {
    for (const args of [
      {},
      { term_id: 'TO:0000396', bioentity: 'AT4G32150' },
      { bioentity: 'AT4G32150', taxon: '<script>' },
      { term_id: 'TO:0000396', limit: 31 },
    ]) {
      const { ctx, urls } = replay(ANNOTATION_ROUTES);
      await expect(invokeTool(def('planteome_annotations'), args, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls, JSON.stringify(args)).toHaveLength(0);
    }
  });

  it('200 + numFound=0 落 AMBIGUOUS_NO_DATA', async () => {
    const { ctx } = replay(ANNOTATION_ROUTES);
    const result = await invokeTool(def('planteome_annotations'), { term_id: 'PO:9999999' }, { http: ctx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('本次没有取到注释');
    expect(result.text).toContain('不等于');
  });
});

describe('六态与真实共享 HTTP 链路', () => {
  it('502 → UPSTREAM_UNREACHABLE', async () => {
    const ctx = stub(502, 'bad gateway', 'text/plain');
    const error = await invokeTool(def('planteome_terms'), { q: 'leaf' }, { http: ctx.http }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('429 → UPSTREAM_UNREACHABLE 且透出 Retry-After', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('slow down', {
      status: 429,
      headers: { 'content-type': 'text/plain', 'retry-after': '1' },
    })) as Fetcher;
    const error = await invokeTool(def('planteome_terms'), { q: 'leaf' }, { http }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('UPSTREAM_UNREACHABLE');
    expect((error as UpstreamError).meta.retryAfter).toBe('1');
  });

  it('200 HTML → UPSTREAM_UNREACHABLE（不把 HTML 当 JSON 解析）', async () => {
    const ctx = stub(200, '<html><body>error</body></html>', 'text/html');
    const error = await invokeTool(def('planteome_term'), { term_id: 'PO:0009012' }, { http: ctx.http }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('200 空正文 → AMBIGUOUS_NO_DATA', async () => {
    const ctx = stub(200, '', 'text/plain');
    const error = await invokeTool(def('planteome_terms'), { q: 'leaf' }, { http: ctx.http }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('404 → AMBIGUOUS_NO_DATA（本源无有文档的 not-found 哨兵，不落 NO_DATA_CONFIRMED）', async () => {
    const ctx = stub(404, 'not found', 'text/plain');
    const error = await invokeTool(def('planteome_term'), { term_id: 'PO:0009012' }, { http: ctx.http }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect((error as UpstreamError).meta.dataState).not.toBe('NO_DATA_CONFIRMED');
  });
});

describe('probe', () => {
  it('接受官方术语信封；拒绝非 success / 空 data / 身份不符', () => {
    const good = fixture('api-term-po0009012').payload;
    expect(() => validateProbe(good)).not.toThrow();
    expect(() => validateProbe({ status: 'failure', data: [] })).toThrow();
    expect(() => validateProbe({ status: 'success', data: [] })).toThrow();
    expect(() => validateProbe({ status: 'success', data: [{ id: 'TO:0000396', annotation_class_label: 'x' }] })).toThrow();
  });
});
