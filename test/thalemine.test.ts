import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/thalemine/manifest.js';
import { validateProbe } from '../src/sources/thalemine/probe.js';
import { tools } from '../src/sources/thalemine/tools.js';

interface Fixture {
  capture: { request: string; status: number; contentType: string; sourceBytes: number; sourceSha256: string };
  payload: unknown;
  rawBody: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(`src/sources/thalemine/fixtures/${name}.json`, 'utf8')) as Fixture;
}

function def(name: string) {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new Error(`missing ${name}`);
  return tool;
}

/** 按解码后的 query JSON 选 fixture（不依赖 URL 编码细节）。 */
function fixtureForUrl(url: string): string {
  const decoded = decodeURIComponent(url);
  if (!decoded.includes('https://bar.utoronto.ca/thalemine/service/query/results?')) {
    throw new Error(`测试没有登记这个 URL：${url}`);
  }
  if (decoded.includes('"from":"Interaction"')) {
    return decoded.includes('AT3G24650') ? 'interactions-abi3' : 'interactions-empty';
  }
  if (decoded.includes('"Gene.geneRifs.annotation"')) {
    return decoded.includes('AT3G24650') ? 'generif-abi3' : 'generif-empty';
  }
  if (decoded.includes('"select":["Gene.primaryIdentifier","Gene.symbol","Gene.name"]')) {
    return decoded.includes('"value":"ABI3"') ? 'resolve-abi3' : 'resolve-unknown';
  }
  if (decoded.includes('"path":"Gene.symbol"')) return 'gene-symbol-abi3';
  if (decoded.includes('"path":"Gene.primaryIdentifier"')) return 'gene-abi3';
  throw new Error(`测试没有登记这个查询：${decoded}`);
}

function replay(): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const file = fixture(fixtureForUrl(url));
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

const SUCCESS_CALLS: Array<[string, Record<string, unknown>]> = [
  ['thalemine_gene', { gene: 'AT3G24650' }],
  ['thalemine_gene', { gene: 'ABI3' }],
  ['thalemine_interactions', { gene: 'AT3G24650', limit: 8 }],
  ['thalemine_interactions', { gene: 'ABI3', limit: 8 }],
  ['thalemine_generif', { gene: 'AT3G24650', limit: 8 }],
  ['thalemine_generif', { gene: 'ABI3', limit: 8 }],
];

describe('ThaleMine 工具 schema 与 manifest', () => {
  it('三个工具都以 thalemine_ 开头，parameters 是 object 且禁止额外参数', () => {
    expect(tools.map((tool) => tool.name)).toEqual([
      'thalemine_gene',
      'thalemine_interactions',
      'thalemine_generif',
    ]);
    for (const tool of tools) {
      expect(tool.name.startsWith('thalemine_')).toBe(true);
      expect(tool.name.length).toBeLessThanOrEqual(43);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(80);
    }
  });

  it('manifest：T1、无鉴权、拟南芥、版本 35、B 档许可、明确没有表达量', () => {
    expect(manifest.id).toBe('thalemine');
    expect(manifest.tier).toBe('T1');
    expect(manifest.apiBase).toBe('https://bar.utoronto.ca/thalemine');
    expect(manifest.docs).toBe('https://bar.utoronto.ca/thalemine/api.do');
    expect(manifest.auth).toBe('none');
    expect(manifest.species).toEqual(['Arabidopsis thaliana']);
    expect(manifest.services).toEqual(['gene', 'interaction']);
    expect(manifest.probe.path).toBe('/service/version?format=json');
    expect(manifest.versionNote).toContain('35');
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('CC BY 4.0');
    expect(caveats).toContain('没有表达量');
    expect(caveats).toContain('code');
    expect(caveats).toContain('TAIR');
  });

  it('三个工具的成功输出都 ≤ 4096 UTF-8 字节', async () => {
    for (const [name, args] of SUCCESS_CALLS) {
      const { ctx } = replay();
      const result = await invokeTool(def(name), args, { http: ctx.http });
      expect(utf8Bytes(result.text), name).toBeLessThanOrEqual(4096);
    }
  });
});

describe('thalemine_gene：基因注释', () => {
  it('AGI 精确查询：TAIR 字段、染色体、长度都来自上游', async () => {
    const { ctx, urls } = replay();
    const result = await invokeTool(def('thalemine_gene'), { gene: 'at3g24650' }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(decodeURIComponent(urls[0]!)).toContain('"path":"Gene.primaryIdentifier","op":"=","value":"AT3G24650"');
    expect(result.text).toContain('基因 AT3G24650（ABI3）');
    expect(result.text).toContain('ABA INSENSITIVE 3');
    expect(result.text).toContain('Chr3');
    expect(result.text).toContain('3,816 bp');
    expect(result.text).toContain('TAIR curator summary');
    expect(result.text).toContain('SIS10');
    expect(result.text).toContain('不是表达量');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('symbol 精确查询：URL 用 Gene.symbol，不是 AGI', async () => {
    const { ctx, urls } = replay();
    const result = await invokeTool(def('thalemine_gene'), { gene: 'ABI3' }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(decodeURIComponent(urls[0]!)).toContain('"path":"Gene.symbol","op":"=","value":"ABI3"');
    expect(result.text).toContain('基因 AT3G24650（ABI3）');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('200 + results=[] 落 AMBIGUOUS_NO_DATA，不写“不存在”', async () => {
    const stubCtx = stub(200, JSON.stringify({
      wasSuccessful: true,
      results: [],
      columnHeaders: [],
      views: [],
    }), 'application/json');
    const result = await invokeTool(def('thalemine_gene'), { gene: 'AT9G99999' }, { http: stubCtx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('不等于');
  });

  it('wasSuccessful=false 是业务失败，不落成 0 条', async () => {
    const stubCtx = stub(200, JSON.stringify({ wasSuccessful: false, error: 'Service failed.' }), 'application/json');
    await expect(invokeTool(def('thalemine_gene'), { gene: 'AT3G24650' }, { http: stubCtx.http }))
      .rejects.toBeInstanceOf(UpstreamError);
  });

  it('results 结构漂移抛 UpstreamShapeError，不静默当空', async () => {
    const stubCtx = stub(200, JSON.stringify({ wasSuccessful: true, results: {} }), 'application/json');
    await expect(invokeTool(def('thalemine_gene'), { gene: 'AT3G24650' }, { http: stubCtx.http }))
      .rejects.toBeInstanceOf(UpstreamShapeError);
  });

  it('0 字节正文抛 UpstreamError（不判成数据缺失）', async () => {
    const stubCtx = stub(200, '', 'application/json');
    await expect(invokeTool(def('thalemine_gene'), { gene: 'AT3G24650' }, { http: stubCtx.http }))
      .rejects.toBeInstanceOf(UpstreamError);
  });

  it('非法参数在联网前拒绝（空 gene、未知参数）', async () => {
    for (const args of [{ gene: '' }, { gene: 'ABI3', unknown: true }]) {
      const { ctx, urls } = replay();
      await expect(invokeTool(def('thalemine_gene'), args, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('thalemine_interactions：策展互作', () => {
  it('AGI 查询覆盖 participant1/participant2 两个方向，输出按伙伴聚合', async () => {
    const { ctx, urls } = replay();
    const result = await invokeTool(def('thalemine_interactions'), { gene: 'AT3G24650' }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    const decoded = decodeURIComponent(urls[0]!);
    expect(decoded).toContain('"from":"Interaction"');
    expect(decoded).toContain('"path":"Interaction.participant1.primaryIdentifier"');
    expect(decoded).toContain('"path":"Interaction.participant2.primaryIdentifier"');
    const query = JSON.parse(new URL(urls[0]!).searchParams.get('query') ?? '{}') as Record<string, unknown>;
    expect(query.constraintLogic).toBe('A or B');
    expect(new URL(urls[0]!).searchParams.get('size')).toBe('200');
    expect(result.text).toContain('68 条证据');
    expect(result.text).toContain('18 个伙伴');
    expect(result.text).toContain('AT1G08780');
    expect(result.text).toContain('AIP3');
    expect(result.text).toContain('BioGRID');
    expect(result.text).toContain('IntAct');
    expect(result.text).toContain('two hybrid');
    expect(result.text).toContain('PMID 10743655');
    expect(result.text).toContain('不是 STRING 置信网络');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('symbol 先解析成 AGI，再发互作查询（2 个请求）', async () => {
    const { ctx, urls } = replay();
    const result = await invokeTool(def('thalemine_interactions'), { gene: 'ABI3' }, { http: ctx.http });
    expect(urls).toHaveLength(2);
    expect(decodeURIComponent(urls[0]!)).toContain('"path":"Gene.symbol","op":"=","value":"ABI3"');
    expect(decodeURIComponent(urls[1]!)).toContain('"from":"Interaction"');
    expect(result.text).toContain('互作：AT3G24650（ABI3）');
  });

  it('200 + results=[] 落 AMBIGUOUS_NO_DATA，不写“没有互作”', async () => {
    const stubCtx = stub(200, JSON.stringify({ wasSuccessful: true, results: [] }), 'application/json');
    const result = await invokeTool(def('thalemine_interactions'), { gene: 'AT3G24650' }, { http: stubCtx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('不等于');
    expect(result.text).toContain('没有互作');
  });

  it('非法 limit 在联网前拒绝', async () => {
    for (const limit of [0, 31, 1.5]) {
      const { ctx, urls } = replay();
      await expect(invokeTool(def('thalemine_interactions'), { gene: 'AT3G24650', limit }, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });

  it('offset 翻页：正文给本页范围与下一页 offset，越界在本地拒绝', async () => {
    const first = replay();
    const page1 = await invokeTool(def('thalemine_interactions'), { gene: 'AT3G24650' }, { http: first.ctx.http });
    expect(page1.text).toContain('18 个伙伴');
    expect(page1.text).toMatch(/本页从第 1 个起/);
    // 默认 limit=8 时正文装不下 8 个伙伴，页脚必须给出可继续的 offset（不是只说"未展示"）。
    expect(page1.text).toMatch(/offset=\d+ 继续/);

    const second = replay();
    const page2 = await invokeTool(def('thalemine_interactions'), { gene: 'AT3G24650', offset: 12, limit: 6 }, { http: second.ctx.http });
    expect(page2.text).toMatch(/本页从第 13 个起/);
    expect(page2.text).toContain('18 个伙伴');
    expect(page2.text).not.toContain('在下一页');

    const over = replay();
    const beyond = await invokeTool(def('thalemine_interactions'), { gene: 'AT3G24650', offset: 18 }, { http: over.ctx.http });
    expect(beyond.text).toContain('超出范围');
    expect(beyond.text).toContain('offset 取值 0–17');

    const bad = replay();
    await expect(invokeTool(def('thalemine_interactions'), { gene: 'AT3G24650', offset: -1 }, { http: bad.ctx.http }))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(bad.urls).toHaveLength(0);
  });
});

describe('thalemine_generif：GeneRIF 功能语句', () => {
  it('按时间倒序、size=limit，返回 annotation/PubMed', async () => {
    const { ctx, urls } = replay();
    const result = await invokeTool(def('thalemine_generif'), { gene: 'AT3G24650', limit: 5 }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    const decoded = decodeURIComponent(urls[0]!);
    expect(decoded).toContain('"Gene.geneRifs.annotation"');
    expect(decoded).toContain('"orderBy":[{"Gene.geneRifs.timeStamp":"DESC"}]');
    expect(new URL(urls[0]!).searchParams.get('size')).toBe('5');
    expect(result.text).toContain('GeneRIF：AT3G24650（ABI3）');
    expect(result.text).toContain('38770693');
    expect(result.text).toContain('ABSCISIC ACID INSENSITIVE 3 promotes auxin signalling');
    expect(result.text).toContain('不是表达量');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('symbol 先解析成 AGI（2 个请求）', async () => {
    const { ctx, urls } = replay();
    const result = await invokeTool(def('thalemine_generif'), { gene: 'ABI3' }, { http: ctx.http });
    expect(urls).toHaveLength(2);
    expect(decodeURIComponent(urls[0]!)).toContain('"path":"Gene.symbol","op":"=","value":"ABI3"');
    expect(decodeURIComponent(urls[1]!)).toContain('"Gene.geneRifs.annotation"');
    expect(result.text).toContain('GeneRIF：AT3G24650（ABI3）');
  });

  it('200 + results=[] 落 AMBIGUOUS_NO_DATA，不写“没有 GeneRIF”', async () => {
    const stubCtx = stub(200, JSON.stringify({ wasSuccessful: true, results: [] }), 'application/json');
    const result = await invokeTool(def('thalemine_generif'), { gene: 'AT3G24650' }, { http: stubCtx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('不等于');
    expect(result.text).toContain('没有功能注释');
  });

  it('非常规 GeneRIF 行（少于 6 列）抛 UpstreamShapeError', async () => {
    const stubCtx = stub(200, JSON.stringify({ wasSuccessful: true, results: [['AT3G24650']] }), 'application/json');
    await expect(invokeTool(def('thalemine_generif'), { gene: 'AT3G24650' }, { http: stubCtx.http }))
      .rejects.toBeInstanceOf(UpstreamShapeError);
  });
});

describe('ThaleMine 请求头与 WAF', () => {
  it('每个请求都带项目 UA（共享默认 UA 会被 BAR WAF 返回 403 HTML）', async () => {
    let ua: string | undefined;
    const http = (async (url: string, opts?: { headers?: Record<string, string> }): Promise<HttpResult> => {
      ua = opts?.headers?.['user-agent'];
      const file = fixture(fixtureForUrl(url));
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
        durationMs: 1,
        attempts: 1,
        contentType: file.capture.contentType,
        bodyKind: 'json',
        bodyBytes: utf8Bytes(file.rawBody),
        dataState: evidence.state,
        dataStateEvidence: evidence,
      };
    }) as Fetcher;
    await invokeTool(def('thalemine_gene'), { gene: 'AT3G24650' }, { http });
    expect(ua).toBe('plant-omics-agent/1.0 (+https://github.com/maorong-rong/plant-omics)');
  });
});

describe('ThaleMine probe', () => {
  it('version 响应通过；缺 version / wasSuccessful 失败', () => {
    expect(() => validateProbe(fixture('version').payload)).not.toThrow();
    expect(() => validateProbe({ wasSuccessful: true })).toThrow();
    expect(() => validateProbe({ version: 35 })).toThrow();
    expect(() => validateProbe([])).toThrow();
  });
});
