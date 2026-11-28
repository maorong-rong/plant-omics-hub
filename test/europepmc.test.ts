import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { createRegistry } from '../src/sources/index.js';
import { manifest } from '../src/sources/europepmc/manifest.js';
import { validateProbe } from '../src/sources/europepmc/probe.js';
import { tools } from '../src/sources/europepmc/tools.js';

/**
 * 离线回放：全部数据来自 `src/sources/europepmc/fixtures/`（2026-11-23 本机 curl 直连）。
 * 不联网；`createFetcher` 走真实的响应读取 + 六态分类链，而不是只把 payload 塞给工具。
 */

interface Fixture {
  capture: { request: string; status: number; contentType: string; sourceBytes: number; sourceSha256: string };
  payload: unknown;
  rawBody: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(
    readFileSync(`src/sources/europepmc/fixtures/${name}.json`, 'utf8'),
  ) as Fixture;
}

function def(name: string) {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new Error(`missing ${name}`);
  return tool;
}

interface Route {
  match: (url: string) => boolean;
  fixture: string;
}

function replay(routes: Route[]): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    const decoded = decodeURIComponent(url.replace(/\+/g, ' '));
    urls.push(decoded);
    const route = routes.find((item) => item.match(decoded));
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

const SEARCH_ROUTES: Route[] = [
  { match: (url) => url.includes('query=Arabidopsis thaliana drought'), fixture: 'search-core-arabidopsis-drought' },
  { match: (url) => url.includes('query=zzzznotarealtermqqq'), fixture: 'search-empty' },
];
const RECORD_ROUTES: Route[] = [
  { match: (url) => url.includes('EXT_ID:21186353'), fixture: 'record-pmid-21186353' },
  { match: (url) => url.includes('EXT_ID:41980393'), fixture: 'record-pmid-41980393' },
  { match: (url) => url.includes('DOI:"10.1038/ng.740"'), fixture: 'record-doi-ng740' },
  { match: (url) => url.includes('PMCID:PMC3326587'), fixture: 'record-pmcid-pmc3326587' },
  { match: (url) => url.includes('EXT_ID:999999999'), fixture: 'record-missing' },
];
const CITE_ROUTES: Route[] = [
  ...RECORD_ROUTES,
  { match: (url) => url.includes('/MED/21186353/citations'), fixture: 'citations-med-21186353' },
  { match: (url) => url.includes('/MED/21186353/references'), fixture: 'references-med-21186353' },
  { match: (url) => url.includes('/MED/99999999/citations'), fixture: 'citations-empty' },
];

describe('Europe PMC 注册、manifest 与 probe', () => {
  it('默认注册表 32 源 117 工具，europepmc 有且只有 3 个工具', () => {
    const registry = createRegistry();
    expect(registry.listSources().map((bundle) => bundle.manifest.id)).toContain('europepmc');
    expect(registry.listSources()).toHaveLength(32);
    expect(registry.listTools()).toHaveLength(117);
    const names = registry.listTools().map((entry) => entry.name).filter((name) => name.startsWith('europepmc_'));
    expect(names.sort()).toEqual(['europepmc_cite', 'europepmc_record', 'europepmc_search']);
  });

  it('manifest：T1、EBI REST、无鉴权、B 档逐条许可、只做元数据', () => {
    expect(manifest.id).toBe('europepmc');
    expect(manifest.tier).toBe('T1');
    expect(manifest.apiBase).toBe('https://www.ebi.ac.uk/europepmc/webservices/rest');
    expect(manifest.docs).toBe('https://europepmc.org/RestfulWebService');
    expect(manifest.auth).toBe('none');
    expect(manifest.probe.path).toBe('/search?query=Arabidopsis&format=json&pageSize=1');
    expect(manifest.versionNote).toContain('6.9');
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('许可逐条');
    expect(caveats).toContain('不返回全文');
    expect(caveats).toContain('CC BY-NC-SA');
    expect(caveats).toContain('403');
  });

  it('三个工具都以 europepmc_ 开头，parameters 是 object 且禁止额外参数', () => {
    expect(tools.map((tool) => tool.name)).toEqual(['europepmc_search', 'europepmc_record', 'europepmc_cite']);
    for (const tool of tools) {
      expect(tool.name.startsWith('europepmc_')).toBe(true);
      expect(tool.name.length).toBeLessThanOrEqual(43);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(80);
    }
  });

  it('probe 只核验结构：正例通过，空结果/缺 version 失败', () => {
    expect(() => validateProbe(fixture('search-core-arabidopsis-drought').payload)).not.toThrow();
    expect(() => validateProbe(fixture('search-empty').payload)).toThrow(/hitCount/);
    expect(() => validateProbe({ hitCount: 1, resultList: { result: [] } })).toThrow(/version/);
    expect(() => validateProbe({ version: '6.9', hitCount: 1, resultList: { result: [{}] } })).toThrow(/id/);
  });

  it('三个工具的成功输出都 ≤ 4096 UTF-8 字节', async () => {
    const calls: Array<[string, Record<string, unknown>, Route[]]> = [
      ['europepmc_search', { q: 'Arabidopsis thaliana drought', limit: 2 }, SEARCH_ROUTES],
      ['europepmc_record', { id: '21186353' }, RECORD_ROUTES],
      ['europepmc_cite', { id: '21186353', limit: 3 }, CITE_ROUTES],
    ];
    for (const [name, args, routes] of calls) {
      const { ctx } = replay(routes);
      const result = await invokeTool(def(name), args, { http: ctx.http });
      expect(utf8Bytes(result.text), name).toBeLessThanOrEqual(4096);
    }
  });
});

describe('europepmc_search：题录检索', () => {
  it('URL 用 core + pageSize，命中数与逐条 license/isOpenAccess 原样透传', async () => {
    const { ctx, urls } = replay(SEARCH_ROUTES);
    const result = await invokeTool(def('europepmc_search'), { q: 'Arabidopsis thaliana drought', limit: 2 }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('https://www.ebi.ac.uk/europepmc/webservices/rest/search?');
    expect(urls[0]).toContain('resultType=core');
    expect(urls[0]).toContain('pageSize=2');
    expect(result.text).toContain('命中 32292 条');
    expect(result.text).toContain('cc by-nc-nd');
    expect(result.text).toContain('上游未给');
    expect(result.text).toContain('不取全文');
    expect(result.text).toContain('source: EuropePMC');
    const raw = result.raw as { hitCount: number; records: Array<{ license: string | null; isOpenAccess: string | null }> };
    expect(raw.hitCount).toBe(32292);
    expect(raw.records.map((record) => record.license)).toEqual([null, 'cc by-nc-nd']);
    expect(raw.records.map((record) => record.isOpenAccess)).toEqual(['N', 'Y']);
  });

  it('0 条按 AMBIGUOUS_NO_DATA 呈现，不写成不存在', async () => {
    const { ctx } = replay(SEARCH_ROUTES);
    const result = await invokeTool(def('europepmc_search'), { q: 'zzzznotarealtermqqq' }, { http: ctx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('0 条');
    expect(result.text).toContain('不等于该文献不存在');
    expect(result.text).toContain('source: EuropePMC');
  });

  it('q 为空/超长、limit 越界、未知参数都在联网前拒绝', async () => {
    const { ctx, urls } = replay(SEARCH_ROUTES);
    for (const args of [{ q: '' }, { q: 'x'.repeat(301) }, { q: 'leaf', limit: 0 }, { q: 'leaf', limit: 26 }, { q: 'leaf', foo: 1 }]) {
      await expect(invokeTool(def('europepmc_search'), args, { http: ctx.http })).rejects.toBeInstanceOf(InvalidArgumentError);
    }
    expect(urls).toHaveLength(0);
  });
});

describe('europepmc_record：单条元数据与摘要', () => {
  it('PMID 路由正确，逐条透传 license/isOpenAccess，摘要与题录齐全', async () => {
    const { ctx, urls } = replay(RECORD_ROUTES);
    const result = await invokeTool(def('europepmc_record'), { id: '21186353' }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('EXT_ID:21186353');
    expect(urls[0]).toContain('SRC:MED');
    expect(result.text).toContain('PMID 21186353');
    expect(result.text).toContain('PMCID PMC3326587');
    expect(result.text).toContain('DOI 10.1038/ng.740');
    expect(result.text).toContain('license：cc by-nc-sa');
    expect(result.text).toContain('isOpenAccess：N');
    expect(result.text).toContain('摘要：');
    expect(result.text).toContain('逐条许可，是否可再分发由使用者判断');
    const raw = result.raw as { license: string; isOpenAccess: string; has_abstract: boolean };
    expect(raw.license).toBe('cc by-nc-sa');
    expect(raw.isOpenAccess).toBe('N');
    expect(raw.has_abstract).toBe(true);
  });

  it('DOI / PMCID 路由到同一记录的 core 查询', async () => {
    for (const id of ['10.1038/ng.740', 'PMC3326587', 'PMID:21186353'] as const) {
      const { ctx, urls } = replay(RECORD_ROUTES);
      const result = await invokeTool(def('europepmc_record'), { id }, { http: ctx.http });
      expect(urls, id).toHaveLength(1);
      expect(result.text).toContain('PMID 21186353');
      expect(result.meta.dataState).not.toBe('AMBIGUOUS_NO_DATA');
    }
  });

  it('未知 ID 是 200 + hitCount=0：写「本次未取到」，不写「不存在」', async () => {
    const { ctx, urls } = replay(RECORD_ROUTES);
    const result = await invokeTool(def('europepmc_record'), { id: '999999999' }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('本次未取到');
    expect(result.text).toContain('不等于该文献不存在');
    expect(result.text).toContain('license=上游未给');
  });

  it('非法 ID 形态在联网前拒绝', async () => {
    const { ctx, urls } = replay(RECORD_ROUTES);
    for (const id of ['', 'abc', 'PMID:abc', '10.1038/ng.740"']) {
      await expect(invokeTool(def('europepmc_record'), { id }, { http: ctx.http })).rejects.toBeInstanceOf(InvalidArgumentError);
    }
    expect(urls).toHaveLength(0);
  });
});

describe('europepmc_cite：引用与被引', () => {
  it('默认被引：先取记录再取 /MED/<pmid>/citations，两个计数都原样列出', async () => {
    const { ctx, urls } = replay(CITE_ROUTES);
    const result = await invokeTool(def('europepmc_cite'), { id: '21186353', limit: 3 }, { http: ctx.http });
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('EXT_ID:21186353');
    expect(urls[1]).toContain('/MED/21186353/citations?');
    expect(result.text).toContain('citedByCount=780');
    expect(result.text).toContain('引用列表命中 777 条');
    expect(result.text).toContain('MED:42688785');
    expect(result.text).toContain('cc by-nc-sa');
    const raw = result.raw as { direction: string; hitCount: number; citedByCount: number; returned: number };
    expect(raw.direction).toBe('cited_by');
    expect(raw.hitCount).toBe(777);
    expect(raw.citedByCount).toBe(780);
    expect(raw.returned).toBe(3);
  });

  it('references 方向走 /references 并返回参考文献命中数', async () => {
    const { ctx, urls } = replay(CITE_ROUTES);
    const result = await invokeTool(def('europepmc_cite'), { id: '21186353', direction: 'references', limit: 3 }, { http: ctx.http });
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('/MED/21186353/references?');
    expect(result.text).toContain('方向：参考文献（references）');
    expect(result.text).toContain('参考文献列表命中 35 条');
    expect(result.text).toContain('MED:17996110');
  });

  it('citedByCount=0 时不拉引用明细，如实写 0 不等于从未被引用', async () => {
    const { ctx, urls } = replay(CITE_ROUTES);
    const result = await invokeTool(def('europepmc_cite'), { id: '41980393' }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(result.text).toContain('citedByCount=0');
    expect(result.text).toContain('不等于该文献从未被引用');
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('未知 ID 与空引用列表都按 AMBIGUOUS_NO_DATA 呈现', async () => {
    const missing = replay(CITE_ROUTES);
    const missingResult = await invokeTool(def('europepmc_cite'), { id: '999999999' }, { http: missing.ctx.http });
    expect(missingResult.text).toContain('本次未取到');
    expect(missingResult.meta.dataState).toBe('AMBIGUOUS_NO_DATA');

    // 记录存在但引用列表为空：用 21186353 的 citations 路由换成空列表件。
    const emptyRoutes: Route[] = [
      ...RECORD_ROUTES,
      { match: (url) => url.includes('/MED/21186353/citations'), fixture: 'citations-empty' },
    ];
    const empty = replay(emptyRoutes);
    const emptyResult = await invokeTool(def('europepmc_cite'), { id: '21186353' }, { http: empty.ctx.http });
    expect(emptyResult.text).toContain('（0 条）');
    expect(emptyResult.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('direction 非法在联网前拒绝', async () => {
    const { ctx, urls } = replay(CITE_ROUTES);
    await expect(invokeTool(def('europepmc_cite'), { id: '21186353', direction: 'forward' }, { http: ctx.http }))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});
