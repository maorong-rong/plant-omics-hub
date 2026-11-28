import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { POST_ENDPOINTS, prepareRequest } from '../src/core/request.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/gprofiler/manifest.js';
import { validateProbe } from '../src/sources/gprofiler/probe.js';
import {
  createGprofilerTools,
  normaliseOrganism,
  parseConvertResponse,
  parseEnrichResponse,
  parseOrthResponse,
} from '../src/sources/gprofiler/tools.js';

const FIXTURE_DIR = path.join(process.cwd(), 'src', 'sources', 'gprofiler', 'fixtures');
const fixture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), 'utf8')) as {
  capture: { url: string; status: number; bodyBytes: number; sourceSha256: string };
  payload: unknown;
  rawBody: string;
};

const ENRICH = 'https://biit.cs.ut.ee/gprofiler/api/gost/profile/';
const CONVERT = 'https://biit.cs.ut.ee/gprofiler/api/convert/convert/';
const ORTH = 'https://biit.cs.ut.ee/gprofiler/api/orth/orth/';
const ORGANISMS = 'https://biit.cs.ut.ee/gprofiler/api/util/organisms_list?organism=athaliana&extra_data=True';

const PHOTO_GENES = [
  'AT1G67090', 'AT5G38420', 'AT5G38430', 'AT1G29930', 'AT1G29920',
  'AT1G29910', 'AT2G34430', 'AT2G34420', 'AT1G76570', 'AT1G76560',
  'AT1G76550', 'AT3G27690', 'AT3G27680', 'AT5G54270', 'AT3G54890',
  'AT1G61520', 'AT3G61470', 'AT1G45474', 'AT2G05100', 'AT2G05070',
];

interface Route {
  data: unknown;
  status?: number;
  bodyBytes?: number;
}

interface SeenRequest {
  url: string;
  method?: string;
  body?: string;
}

function replay(routes: Record<string, Route | (() => never)>): { ctx: ToolContext; requests: SeenRequest[] } {
  const requests: SeenRequest[] = [];
  const http = (async (url: string, opts: { method?: string; body?: string } = {}): Promise<HttpResult> => {
    requests.push({ url, ...(opts.method === undefined ? {} : { method: opts.method }), ...(opts.body === undefined ? {} : { body: opts.body }) });
    const hit = routes[url];
    if (!hit) throw new Error(`测试没有登记这个 URL：${url}`);
    if (typeof hit === 'function') hit();
    const route = hit as Route;
    const status = route.status ?? 200;
    const parsed = route.data;
    const evidence = classifyResponse({ url, status, parsed, bodyBytes: utf8Bytes(JSON.stringify(parsed)) });
    return {
      data: parsed,
      url,
      status,
      durationMs: 12,
      attempts: 1,
      contentType: 'application/json',
      bodyKind: 'json',
      bodyBytes: route.bodyBytes ?? utf8Bytes(JSON.stringify(parsed)),
      dataState: evidence.state,
      dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, requests };
}

function tools() {
  return createGprofilerTools();
}

function tool(name: string) {
  return tools().find((item) => item.name === name)!;
}

describe('g:Profiler 工具 schema 与注册名', () => {
  it('三个工具都以 gprofiler_ 开头，parameters 是 object 且禁止额外参数', () => {
    const list = tools();
    expect(list.map((item) => item.name).sort()).toEqual([
      'gprofiler_convert', 'gprofiler_enrich', 'gprofiler_orth',
    ]);
    for (const item of list) {
      expect(item.name.startsWith('gprofiler_')).toBe(true);
      expect(item.parameters.type).toBe('object');
      expect(item.parameters.additionalProperties).toBe(false);
      expect(item.description.length).toBeGreaterThan(40);
    }
  });

  it('物种别名只映射已核六种作物；未知自由文本被本地拒绝', () => {
    expect(normaliseOrganism('Arabidopsis thaliana')).toBe('athaliana');
    expect(normaliseOrganism('Oryza sativa Japonica Group')).toBe('osativa');
    expect(normaliseOrganism('Hordeum vulgare')).toBe('hvgoldenpromise');
    expect(normaliseOrganism(' Athaliana ')).toBe('athaliana');
    expect(() => normaliseOrganism('not a species')).toThrow(InvalidArgumentError);
    expect(() => normaliseOrganism('')).toThrow(InvalidArgumentError);
  });
});

describe('gprofiler_enrich', () => {
  it('拟南芥 20 个光合基因 GO:BP：POST body、33 条显著、版本与阈值齐全，输出有界', async () => {
    const enrich = fixture('enrich-photosynthesis-go-bp.json');
    const { ctx, requests } = replay({ [ENRICH]: { data: enrich.payload, bodyBytes: enrich.capture.bodyBytes } });
    const out = await tool('gprofiler_enrich').run({ organism: 'Arabidopsis thaliana', query: PHOTO_GENES }, ctx);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(ENRICH);
    expect(requests[0]!.method).toBe('POST');
    const body = JSON.parse(requests[0]!.body as string) as Record<string, unknown>;
    expect(body.organism).toBe('athaliana');
    expect(body.sources).toEqual(['GO:BP']);
    expect(body.no_evidences).toBe(true);
    expect(body.user_threshold).toBe(0.05);
    expect(body.significance_threshold_method).toBe('gSCS');

    expect(out.text).toContain('g:Profiler g:GOSt');
    expect(out.text).toContain('显著条目：33 条');
    expect(out.text).toContain('GO:0009765');
    expect(out.text).toContain('photosynthesis, light harvesting');
    expect(out.text).toContain('1.66e-33');
    expect(out.text).toContain('e114_eg62_p19_9dc92ac8');
    expect(out.text).toContain('GO:BP 校正后阈值');
    expect(out.text).toContain('统计富集，不是因果');
    // 正文声称“前 N 条”必须等于实际表格行数（fitBody 减行后不能还写原始上限）。
    const claimed = /本表列 p 值最小的前 (\d+) 条/.exec(out.text);
    const tableRows = out.text.split('\n').filter((line) => line.startsWith('| GO:')).length;
    expect(claimed).not.toBeNull();
    expect(tableRows).toBe(Number(claimed![1]));
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect((out.raw as { total_significant: number }).total_significant).toBe(33);
  });

  it('0 条显著：写“0 条显著”，不写成“没有功能/不存在”', async () => {
    const empty = fixture('enrich-empty.json');
    const { ctx } = replay({ [ENRICH]: { data: empty.payload, bodyBytes: empty.capture.bodyBytes } });
    const out = await tool('gprofiler_enrich').run({
      organism: 'athaliana',
      query: ['AT1G01010', 'AT1G01020', 'AT1G01030', 'AT1G01040', 'AT1G01050'],
    }, ctx);
    expect(out.text).toContain('0 rows（已查询，无命中）');
    expect(out.text).toContain('工具=gprofiler_enrich');
    expect(out.text).toContain('"organism":"athaliana"');
    expect(out.text).toContain('"sources":["GO:BP"]');
    expect(out.text).toContain('"query_count":5');
    expect(out.text).toContain('显著条目 0 条：查了、没命中显著项');
    expect(out.text).toContain('不等于这些基因没有功能注释');
    expect(out.text).not.toContain('不存在');
    expect(out.meta.dataState).toBe('DATA');
  });

  it('all_results=true 时不显著条目被过滤，只展示显著条目', async () => {
    const payload = {
      result: [
        { source: 'GO:BP', native: 'GO:0000001', name: 'sig', p_value: 0.001, term_size: 10, intersection_size: 2, query_size: 3, effective_domain_size: 100, significant: true },
        { source: 'GO:BP', native: 'GO:0000002', name: 'not-sig', p_value: 0.9, term_size: 10, intersection_size: 1, query_size: 3, effective_domain_size: 100, significant: false },
      ],
      meta: { version: 'test' },
    };
    const { ctx } = replay({ [ENRICH]: { data: payload } });
    const out = await tool('gprofiler_enrich').run({ organism: 'athaliana', query: ['AT1G01010'], all_results: true }, ctx);
    expect(out.text).toContain('GO:0000001');
    expect(out.text).not.toContain('GO:0000002');
    expect((out.raw as { total_significant: number }).total_significant).toBe(1);
  });

  it('参数错误在联网前拒绝：空 query / 非法 source / custom 无 background / background 越界 / 未知参数', async () => {
    const { ctx, requests } = replay({});
    await expect(tool('gprofiler_enrich').run({ organism: 'athaliana', query: [] }, ctx))
      .rejects.toThrow(InvalidArgumentError);
    await expect(tool('gprofiler_enrich').run({ organism: 'athaliana', query: ['AT1G01010'], sources: ['NOPE'] }, ctx))
      .rejects.toThrow(/不认识的 ID/);
    await expect(tool('gprofiler_enrich').run({ organism: 'athaliana', query: ['AT1G01010'], domain_scope: 'custom' }, ctx))
      .rejects.toThrow(/background/);
    await expect(tool('gprofiler_enrich').run({ organism: 'athaliana', query: ['AT1G01010'], background: ['AT1G01010'] }, ctx))
      .rejects.toThrow(/background/);
    await expect(tool('gprofiler_enrich').run({ organism: 'athaliana', query: ['AT1G01010'], nope: 1 }, ctx))
      .rejects.toThrow(/不认识的参数/);
    expect(requests).toHaveLength(0);
  });

  it('上游 400：给本地提示，不回显上游 message，不当“没有结果”', async () => {
    const { ctx } = replay({
      [ENRICH]: () => {
        throw new UpstreamError('上游返回 HTTP 400', {
          url: ENRICH,
          status: 400,
          rawBody: '{"message":"Invalid organism: nope"}',
          contentType: 'application/json',
        });
      },
    });
    await expect(tool('gprofiler_enrich').run({ organism: 'athaliana', query: ['AT1G01010'] }, ctx))
      .rejects.toThrow(/不能当作“没有结果”/);
  });

  it('result 缺字段是结构漂移，不降级成空表', () => {
    expect(() => parseEnrichResponse({ meta: {} }, ENRICH)).toThrow(UpstreamShapeError);
    expect(() => parseEnrichResponse({
      result: [{ source: 'GO:BP', native: 'GO:0000001', name: 'x', p_value: 'oops', term_size: 1, intersection_size: 1, query_size: 1, effective_domain_size: 1 }],
      meta: {},
    }, ENRICH)).toThrow(/p_value/);
  });
});

describe('gprofiler_convert', () => {
  it('拟南芥 TAIR → ENSG：POST body、逐行转换结果与描述，输出有界', async () => {
    const convert = fixture('convert-athaliana-ensg.json');
    const { ctx, requests } = replay({ [CONVERT]: { data: convert.payload, bodyBytes: convert.capture.bodyBytes } });
    const out = await tool('gprofiler_convert').run({
      organism: 'athaliana', target: 'ENSG', query: ['AT1G01010', 'AT1G01020', 'AT1G01030'],
    }, ctx);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(CONVERT);
    expect(requests[0]!.method).toBe('POST');
    const body = JSON.parse(requests[0]!.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ organism: 'athaliana', target: 'ENSG', query: ['AT1G01010', 'AT1G01020', 'AT1G01030'] });

    expect(out.text).toContain('g:Profiler g:Convert');
    expect(out.text).toContain('NAC001');
    expect(out.text).toContain('ARV1');
    expect(out.text).toContain('converted=None 0 行');
    expect(out.text).not.toContain('不存在');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('target=NOPE：200 + converted=None 被标成本次未转换，不写成 ID 不存在', async () => {
    const none = fixture('convert-none.json');
    const { ctx } = replay({ [CONVERT]: { data: none.payload, bodyBytes: none.capture.bodyBytes } });
    const out = await tool('gprofiler_convert').run({ organism: 'athaliana', target: 'NOPE', query: ['AT1G01010'] }, ctx);
    expect(out.text).toContain('converted=None 1 行');
    expect(out.text).toContain('本次未转换');
    expect(out.text).toContain('不能据此判定该 ID 不存在');
  });

  it('target 是命名空间不是物种；非法 target 与未知参数不发请求', async () => {
    const { ctx, requests } = replay({});
    await expect(tool('gprofiler_convert').run({ organism: 'athaliana', target: 'not a namespace', query: ['AT1G01010'] }, ctx))
      .rejects.toThrow(InvalidArgumentError);
    await expect(tool('gprofiler_convert').run({ organism: 'athaliana', query: ['AT1G01010'] }, ctx))
      .rejects.toThrow(/target/);
    expect(requests).toHaveLength(0);
  });

  it('converted 缺失是结构漂移，不降级成 None', () => {
    expect(() => parseConvertResponse({ result: [{ incoming: 'AT1G01010' }], meta: {} }, CONVERT))
      .toThrow(/converted/);
  });
});

describe('gprofiler_orth', () => {
  it('拟南芥 → 水稻：POST body、多行 n_result、N/A 计数，输出有界', async () => {
    const orth = fixture('orth-athaliana-osativa.json');
    const { ctx, requests } = replay({ [ORTH]: { data: orth.payload, bodyBytes: orth.capture.bodyBytes } });
    const out = await tool('gprofiler_orth').run({
      organism: 'Arabidopsis thaliana', target: 'Oryza sativa', query: ['AT1G01020', 'AT1G01030'],
    }, ctx);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(ORTH);
    expect(requests[0]!.method).toBe('POST');
    const body = JSON.parse(requests[0]!.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ organism: 'athaliana', target: 'osativa', query: ['AT1G01020', 'AT1G01030'] });

    expect(out.text).toContain('g:Profiler g:Orth');
    expect(out.text).toContain('Os03g0784300');
    expect(out.text).toContain('RAV6');
    expect(out.text).toContain('n_result');
    expect(out.text).toContain('一个输入可对应多行');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect((out.raw as { total: number }).total).toBeGreaterThanOrEqual(3);
  });

  it('ortholog_ensg=N/A：只表示本次未给出映射，不写成没有同源基因', async () => {
    const payload = {
      result: [{
        converted: 'AT1G01010', description: null, incoming: 'AT1G01010', n_converted: 1, n_incoming: 1,
        name: 'N/A', namespaces: '', disambiguate: true, ortholog_ensg: 'N/A', n_result: 0, query: 'query_1',
      }],
      meta: {},
    };
    const { ctx } = replay({ [ORTH]: { data: payload } });
    const out = await tool('gprofiler_orth').run({ organism: 'athaliana', target: 'osativa', query: ['AT1G01010'] }, ctx);
    expect(out.text).toContain('N/A 1 行');
    expect(out.text).toContain('不能据此说没有同源基因');
    expect(out.text).not.toContain('不存在');
  });

  it('organism 与 target 相同：本地拒绝，零请求', async () => {
    const { ctx, requests } = replay({});
    await expect(tool('gprofiler_orth').run({ organism: 'athaliana', target: 'athaliana', query: ['AT1G01010'] }, ctx))
      .rejects.toThrow(/跨物种/);
    expect(requests).toHaveLength(0);
  });

  it('ortholog_ensg 缺失是结构漂移，不降级成 N/A', () => {
    expect(() => parseOrthResponse({ result: [{ incoming: 'AT1G01010' }], meta: {} }, ORTH))
      .toThrow(/ortholog_ensg/);
  });
});

describe('POST 白名单与探活', () => {
  it('三个 g:Profiler 端点都登记在 POST_ENDPOINTS；未登记端点联网前拒绝', () => {
    expect(POST_ENDPOINTS.has(ENRICH)).toBe(true);
    expect(POST_ENDPOINTS.has(CONVERT)).toBe(true);
    expect(POST_ENDPOINTS.has(ORTH)).toBe(true);
    expect(() => prepareRequest({
      url: 'https://biit.cs.ut.ee/gprofiler/api/gost/other/',
      sourceName: manifest.displayName,
      method: 'POST',
      jsonBody: {},
    })).toThrow(/未登记为 POST 出口/);
  });

  it('organisms_list 探活：核 athaliana / 学名 / version / ENSG 命名空间', () => {
    const organisms = fixture('organisms-athaliana-extra.json');
    expect(() => validateProbe(organisms.payload)).not.toThrow();
    expect(() => validateProbe([])).toThrow(/数组长度/);
    expect(() => validateProbe([{ id: 'osativa', scientific_name: 'Oryza sativa Japonica Group', version: 'x', nonnumeric_namespaces: ['ENSG'] }]))
      .toThrow(/athaliana/);
  });
});
