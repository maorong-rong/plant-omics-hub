import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, ToolDefinition } from '../src/core/types.js';
import { createRegistry } from '../src/sources/index.js';
import { manifest } from '../src/sources/quickgo/manifest.js';
import { validateProbe } from '../src/sources/quickgo/probe.js';
import { createQuickGoTools } from '../src/sources/quickgo/tools.js';

/**
 * 离线回放：全部数据来自 `src/sources/quickgo/fixtures/`（2026-11-23 本机匿名直连）。
 * 不联网；`createFetcher` 走真实的响应读取 + 六态分类链，而不是只把 payload 塞给工具。
 */

const cacheDir = mkdtempSync(path.join(tmpdir(), 'quickgo-test-'));
afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));

const toolList: ToolDefinition[] = createQuickGoTools({ cacheRoot: cacheDir });
const byName = new Map(toolList.map((tool) => [tool.name, tool]));

function fixture(file: string): {
  rawBody?: string;
  payload: unknown;
  capture: { status: number; contentType: string; sourceBytes: number; sourceSha256: string };
} {
  const url = new URL(`../src/sources/quickgo/fixtures/${file}`, import.meta.url);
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

type Route = (decodedUrl: string) => { rawBody: string; status: number; contentType: string } | undefined;

function routes(overrides: Record<string, string> = {}): Route {
  return (decodedUrl: string) => {
    for (const [needle, file] of Object.entries(overrides)) {
      if (decodedUrl.includes(needle)) return fixtureResponse(file);
    }
    const table: Array<[string, string]> = [
      ['annotation/search?taxonId=abc', 'annotation-bad-taxon.json'],
      ['qualifier=contributes_to', 'annotation-qualifier-contributes.json'],
      ['geneProductId=Q10MG9', 'annotation-gene-q10mg9.json'],
      ['goId=GO:9999999', 'annotation-go-empty.json'],
      ['goId=GO:0003677&taxonId=3702', 'annotation-go-3677-taxon-3702.json'],
      ['taxonId=3702', 'annotation-taxon-3702.json'],
      ['/ontology/go/terms/graph', 'term-graph-3677.json'],
      ['GO:0003677/complete', 'term-3677-complete.json'],
      ['GO:0016915/complete', 'term-obsolete-0016915.json'],
      ['/ontology/go/terms/GO:9999999', 'term-not-found.json'],
      ['terms/GO:0003729,GO:0005634', 'term-names-3702.json'],
      ['terms/GO:0000155,GO:0009881,GO:0031516,GO:0042803', 'term-names-q10mg9.json'],
      ['terms/GO:0001181,GO:0005085,GO:0051011', 'term-names-contributes.json'],
      ['/ontology/go/terms/GO:0003677', 'term-3677.json'],
      ['/ontology/go/about', 'go-about.json'],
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

function sha256Upper(textValue: string): string {
  return createHash('sha256').update(Buffer.from(textValue, 'utf8')).digest('hex').toUpperCase();
}

describe('QuickGO 注册、manifest 与 probe', () => {
  it('默认注册表 32 源 117 工具，quickgo 有且只有 3 个工具', () => {
    const registry = createRegistry();
    expect(registry.listSources().map((bundle) => bundle.manifest.id)).toContain('quickgo');
    expect(registry.listSources()).toHaveLength(32);
    expect(registry.listTools()).toHaveLength(117);
    const names = registry.listTools().map((entry) => entry.name).filter((name) => name.startsWith('quickgo_'));
    expect(names.sort()).toEqual([
      'quickgo_annotations',
      'quickgo_term',
      'quickgo_term_genes',
    ]);
    const source = registry.getSource('quickgo');
    expect(typeof source?.validateProbe).toBe('function');
  });

  it('manifest：T1 有 docs、apiBase 无尾斜杠、许可/版本/口径写明', () => {
    expect(manifest.tier).toBe('T1');
    expect(manifest.docs).toBeTruthy();
    expect(manifest.apiBase.endsWith('/')).toBe(false);
    expect(manifest.versionNote).toContain('GO release 2026-11-21');
    const caveats = manifest.caveats?.join('\n') ?? '';
    expect(caveats).toContain('注释 ≠ 富集');
    expect(caveats).toContain('IEA');
    expect(caveats).toContain('qualifier');
    expect(caveats).toContain('UniProt accession');
  });

  it('probe：3702 真实注释通过；HTML/空 results/缺字段被拒', () => {
    const f = fixture('annotation-taxon-3702.json');
    expect(f.capture.status).toBe(200);
    expect(() => validateProbe(f.payload)).not.toThrow();
    expect(() => validateProbe('<html>')).toThrow();
    expect(() => validateProbe({ numberOfHits: 0, results: [] })).toThrow();
    expect(() => validateProbe({ numberOfHits: 1, results: [{ taxonId: 3702 }] })).toThrow();
  });
});

describe('quickgo_annotations', () => {
  it('按 taxonId 查：URL/分页/证据码分列/补 GO 名称/正文有界', async () => {
    const { http, urls } = replay();
    const out = await tool('quickgo_annotations').run({ taxonId: 3702, limit: 2, page: 1 }, { http });
    expect(urls.some((url) => url.includes('taxonId=3702') && url.includes('limit=2') && url.includes('page=1'))).toBe(true);
    expect(out.raw).toMatchObject({ hits: 341057, total_pages: 170529 });
    const body = bodyText(out.text);
    expect(body).toContain('GO:0003729 mRNA binding');
    expect(body).toContain('GO:0005634');
    expect(body).toContain('IEA');
    expect(body).toContain('不是实验证据');
    expect(body).toContain('aspect（本页）：MF 1 / BP 0 / CC 1');
    expect(body).toContain('下一页 page=2');
    expect(body).toContain('落盘');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect(out.meta.dataState).toBe('DATA');
    expect(out.meta.request).toContain('annotation/search');
  });

  it('按 UniProt geneProductId 查：保留 taxon 39947 / symbol / reference / assignedBy', async () => {
    const { http } = replay();
    const out = await tool('quickgo_annotations').run({ geneProductId: 'Q10MG9', limit: 5 }, { http });
    const body = bodyText(out.text);
    expect(body).toContain('geneProductId Q10MG9');
    expect(body).toContain('taxon 39947');
    expect(body).toContain('PHYB');
    expect(body).toContain('GO:0000155');
    expect(body).toContain('GO_REF:');
    expect(body).toContain('InterPro');
    expect(body).toContain('GO_Central');
    expect(body).toContain('本页 5 条注释 / 1 个基因产物');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect(out.meta.dataState).toBe('DATA');
  });

  it('qualifier=contributes_to 原样保留；IBA 归「其它计算」而不是实验', async () => {
    const { http } = replay();
    const out = await tool('quickgo_annotations').run({ taxonId: 3702, qualifier: 'contributes_to', limit: 3 }, { http });
    const body = bodyText(out.text);
    expect(body).toContain('qualifier=contributes_to');
    expect(body).toContain('其它计算 3');
    expect(body).toContain('实验 0');
    expect(body).toContain('GO:0051011');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('200 + 空 results：AMBIGUOUS_NO_DATA，不写成“没有注释”', async () => {
    const { http } = replay();
    const out = await tool('quickgo_annotations').run({ goId: 'GO:9999999', taxonId: 3702 }, { http });
    const body = bodyText(out.text);
    expect(body).toContain('不能据此断言');
    expect(body).not.toContain('不存在');
    expect(out.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('上游 400（合法 taxid 但上游拒绝）不发第二请求并保留六态', async () => {
    const { http } = replay({ 'taxonId=3702': 'annotation-bad-taxon.json' });
    const error = await tool('quickgo_annotations').run({ taxonId: 3702, limit: 2 }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect((error as Error).message).toContain('HTTP 400');
    expect((error as Error).message).not.toContain('invalid values');
  });

  it('非法参数不发请求：两个都不给 / 坏 goId / 坏 taxid / limit 越界 / 未知参数', async () => {
    for (const args of [
      {},
      { goId: 'GO:0003677' },
      { taxonId: 3702, goId: 'GO:1' },
      { taxonId: '3702' },
      { taxonId: 3702, limit: 101 },
      { taxonId: 3702, page: 0 },
      { taxonId: 3702, unknown: 'x' },
    ]) {
      const { http, urls } = replay();
      const error = await tool('quickgo_annotations').run(args as Record<string, unknown>, { http }).then(() => null, (e: unknown) => e);
      expect(error, JSON.stringify(args)).toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });

  it('PARAM_ERROR：本地校验失败、未发请求（invokeTool 打标）', async () => {
    const { http, urls } = replay();
    const error = await invokeTool(tool('quickgo_annotations'), {}, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as InvalidArgumentError).dataState).toBe('PARAM_ERROR');
    expect(urls).toHaveLength(0);
  });

  it('落盘 manifest 带许可 / GO 版本 / body sha256，并可在临时目录复核', async () => {
    const { http } = replay();
    const out = await tool('quickgo_annotations').run({ taxonId: 3702, limit: 2 }, { http });
    const directory = (out.raw as { directory: string }).directory;
    expect(existsSync(path.join(directory, 'response.json'))).toBe(true);
    expect(existsSync(path.join(directory, 'manifest.json'))).toBe(true);
    const stored = JSON.parse(readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    expect(stored.source).toBe('quickgo');
    expect(stored.license).toContain('CC BY 4.0');
    expect(stored.source_version).toContain('GO release 2026-11-21');
    expect(stored.body_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.files.map((file: { name: string }) => file.name)).toContain('response.json');
  });

  it('版本端点失败不拖垮主查询：正文写「响应未带版本」', async () => {
    const { http } = replay({ '/ontology/go/about': 'annotation-bad-taxon.json' });
    const out = await tool('quickgo_annotations').run({ taxonId: 3702, limit: 2 }, { http });
    expect(out.text).toContain('GO release 未取到');
    expect(out.meta.dataState).toBe('DATA');
  });
});

describe('quickgo_term', () => {
  it('GO:0003677：定义、直接父级、直接子级、secondaryIds、版本', async () => {
    const { http, urls } = replay();
    const out = await tool('quickgo_term').run({ id: 'GO:0003677' }, { http });
    expect(urls.some((url) => url.includes('/complete') && url.includes('GO:0003677'))).toBe(true);
    expect(urls.some((url) => url.includes('/graph') && url.includes('startIds=GO:0003677'))).toBe(true);
    const body = bodyText(out.text);
    expect(body).toContain('DNA binding（GO:0003677）');
    expect(body).toContain('molecular_function');
    expect(body).toContain('未废弃');
    expect(body).toContain('父级（直接）');
    expect(body).toContain('GO:0003676');
    expect(body).toContain('子级（直接，21）');
    expect(body).toContain('GO:0070336');
    expect(body).toContain('GO:0043566');
    expect(body).toContain('GO release 2026-11-21');
    expect(body).toContain('落盘');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect(out.meta.dataState).toBe('DATA');
  });

  it('obsolete term：标已废弃并给 replacements，不展开父级', async () => {
    const { http } = replay();
    const out = await tool('quickgo_term').run({ id: 'GO:0016915' }, { http });
    const body = bodyText(out.text);
    expect(body).toContain('已废弃（isObsolete=true）');
    expect(body).toContain('GO:0005160');
    expect(body).toContain('consider');
    expect(body).not.toContain('父级（直接）');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('200 + 空 results：AMBIGUOUS_NO_DATA，不写成“该 term 不存在”', async () => {
    const { http } = replay();
    const error = await tool('quickgo_term').run({ id: 'GO:9999999' }, { http }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect((error as Error).message).toContain('不能据此断言');
  });

  it('200 HTML：UPSTREAM_UNREACHABLE；404 HTML：AMBIGUOUS_NO_DATA', async () => {
    const html = replay({ 'GO:0003677/complete': 'api-docs-html.json' });
    const first = await tool('quickgo_term').run({ id: 'GO:0003677' }, { http: html.http }).then(() => null, (e: unknown) => e);
    expect(first).toBeInstanceOf(UpstreamError);
    expect((first as UpstreamError).meta.dataState).toBe('UPSTREAM_UNREACHABLE');

    const notFound = replay({ 'GO:0003677/complete': 'route-404-html.json' });
    const second = await tool('quickgo_term').run({ id: 'GO:0003677' }, { http: notFound.http }).then(() => null, (e: unknown) => e);
    expect(second).toBeInstanceOf(UpstreamError);
    expect((second as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('非法 id / 未知参数不发请求', async () => {
    for (const args of [{}, { id: 'GO:1' }, { id: 'NOTAGO' }, { id: 'GO:0003677', extra: true }]) {
      const { http, urls } = replay();
      const error = await tool('quickgo_term').run(args as Record<string, unknown>, { http }).then(() => null, (e: unknown) => e);
      expect(error, JSON.stringify(args)).toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('quickgo_term_genes', () => {
  it('GO:0003677 + 3702：本页 100 条 / 72 个基因产物，证据码分列', async () => {
    const { http, urls } = replay();
    const out = await tool('quickgo_term_genes').run({ goId: 'GO:0003677', taxonId: 3702, limit: 100, page: 1 }, { http });
    expect(urls.some((url) => url.includes('goId=GO:0003677') && url.includes('taxonId=3702') && url.includes('limit=100'))).toBe(true);
    expect(out.raw).toMatchObject({ hits: 7897, total_pages: 79, goName: 'DNA binding' });
    const raw = out.raw as { genes: Array<{ geneProductId: string; annotations: number; evidence: Record<string, number> }>; evidence_counts: Record<string, number> };
    expect(raw.genes).toHaveLength(72);
    expect(raw.evidence_counts).toMatchObject({ experimental: 1, iea: 98, computational: 1, author: 0 });
    const body = bodyText(out.text);
    expect(body).toContain('本页 100 条注释 / 72 个基因产物');
    expect(body).toContain('电子推断 IEA 98');
    expect(body).toContain('实验 1');
    expect(body).toContain('AGL15');
    expect(raw.genes.some((gene) => gene.geneProductId === 'UniProtKB:A0A023T4L8')).toBe(true);
    expect(body).toContain('IEA 是电子推断，不是实验证据');
    expect(body).toContain('注释 ≠ 富集');
    expect(body).toContain('下一页 page=2');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect(out.meta.dataState).toBe('DATA');
  });

  it('200 + 空 results：0 条摘要 + AMBIGUOUS_NO_DATA', async () => {
    const { http } = replay({ 'goId=GO:0003677&taxonId=3702': 'annotation-go-empty.json' });
    const out = await tool('quickgo_term_genes').run({ goId: 'GO:0003677', taxonId: 3702 }, { http });
    const body = bodyText(out.text);
    expect(body).toContain('本页 0 条注释');
    expect(body).toContain('不能据此断言');
    expect(out.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('非法参数不发请求：缺 taxonId / 坏 goId / limit 越界 / 未知参数', async () => {
    for (const args of [
      { goId: 'GO:0003677' },
      { goId: 'GO:1', taxonId: 3702 },
      { goId: 'GO:0003677', taxonId: 3702, limit: 101 },
      { goId: 'GO:0003677', taxonId: 3702, page: 0 },
      { goId: 'GO:0003677', taxonId: 3702, extra: 1 },
    ]) {
      const { http, urls } = replay();
      const error = await tool('quickgo_term_genes').run(args as Record<string, unknown>, { http }).then(() => null, (e: unknown) => e);
      expect(error, JSON.stringify(args)).toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('六态与 fixture 证据', () => {
  it('DATA：真实 200 annotation/search', () => {
    const f = fixture('annotation-taxon-3702.json');
    const state = classifyResponse({
      url: 'https://www.ebi.ac.uk/QuickGO/services/annotation/search?taxonId=3702&limit=2',
      status: f.capture.status,
      body: f.rawBody,
      contentType: f.capture.contentType,
    });
    expect(state.state).toBe('DATA');
  });

  it('AMBIGUOUS_NO_DATA：200 空 results / 404 HTML / 400 参数（无 not-found 哨兵）', () => {
    const empty = fixture('annotation-go-empty.json');
    expect(classifyResponse({
      url: 'https://www.ebi.ac.uk/QuickGO/services/annotation/search?goId=GO:9999999',
      status: empty.capture.status,
      body: empty.rawBody,
      contentType: empty.capture.contentType,
    }).state).toBe('AMBIGUOUS_NO_DATA');

    const html404 = fixture('route-404-html.json');
    expect(classifyResponse({
      url: 'https://www.ebi.ac.uk/QuickGO/services/annotation/nope',
      status: html404.capture.status,
      body: html404.rawBody,
      contentType: html404.capture.contentType,
    }).state).toBe('AMBIGUOUS_NO_DATA');

    const bad = fixture('annotation-bad-taxon.json');
    expect(classifyResponse({
      url: 'https://www.ebi.ac.uk/QuickGO/services/annotation/search?taxonId=abc',
      status: bad.capture.status,
      body: bad.rawBody,
      contentType: bad.capture.contentType,
    }).state).toBe('AMBIGUOUS_NO_DATA');
  });

  it('UPSTREAM_UNREACHABLE：200 HTML / 429 / 503', () => {
    const html = fixture('api-docs-html.json');
    expect(classifyResponse({
      url: 'https://www.ebi.ac.uk/QuickGO/services/annotation/search',
      status: html.capture.status,
      body: html.rawBody,
      contentType: html.capture.contentType,
    }).state).toBe('UPSTREAM_UNREACHABLE');

    for (const status of [429, 503]) {
      expect(classifyResponse({
        url: 'https://www.ebi.ac.uk/QuickGO/services/annotation/search',
        status,
        body: '{"error":"temporarily unavailable"}',
        contentType: 'application/json',
      }).state).toBe('UPSTREAM_UNREACHABLE');
    }
  });

  it('NO_DATA_SENTINEL 在本源不适用：200 空 results 只能 AMBIGUOUS', () => {
    const empty = fixture('annotation-go-empty.json');
    const state = classifyResponse({
      url: 'https://www.ebi.ac.uk/QuickGO/services/annotation/search?goId=GO:9999999',
      status: empty.capture.status,
      body: empty.rawBody,
      contentType: empty.capture.contentType,
    });
    expect(state.state).toBe('AMBIGUOUS_NO_DATA');
    expect(state.state).not.toBe('NO_DATA_SENTINEL');
  });

  it('真实 429/503 由共享层重试后仍失败时抛 UPSTREAM_UNREACHABLE（离线构造响应）', async () => {
    for (const status of [429, 503]) {
      const http = createFetcher({ retries: 0 }, async () => new Response('{"error":"busy"}', {
        status,
        headers: { 'content-type': 'application/json' },
      })) as Fetcher;
      const error = await tool('quickgo_annotations').run({ taxonId: 3702 }, { http }).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(UpstreamError);
      expect((error as UpstreamError).meta.dataState).toBe('UPSTREAM_UNREACHABLE');
    }
  });

  it('fixture 原体哈希自洽（回放数据没被改过）', () => {
    for (const file of [
      'annotation-taxon-3702.json', 'annotation-taxon-wheat.json', 'annotation-taxon-maize.json',
      'annotation-gene-q10mg9.json', 'annotation-go-3677-taxon-3702.json', 'annotation-go-empty.json',
      'annotation-bad-taxon.json', 'annotation-qualifier-contributes.json',
      'term-3677.json', 'term-3677-complete.json', 'term-graph-3677.json', 'term-obsolete-0016915.json',
      'term-not-found.json', 'go-about.json', 'api-docs-html.json', 'route-404-html.json',
      'term-names-3702.json', 'term-names-q10mg9.json', 'term-names-contributes.json',
    ]) {
      const f = fixture(file);
      expect(f.rawBody, file).toBeTruthy();
      expect(f.capture.sourceBytes, file).toBe(utf8Bytes(f.rawBody ?? ''));
      expect(f.capture.sourceSha256, file).toBe(sha256Upper(f.rawBody ?? ''));
      if (f.capture.contentType.toLowerCase().includes('json') && (f.rawBody ?? '').trim() !== '') {
        expect(JSON.parse(f.rawBody ?? ''), file).toEqual(f.payload);
      } else {
        expect(f.payload, file).toEqual(f.rawBody);
      }
    }
  });
});
