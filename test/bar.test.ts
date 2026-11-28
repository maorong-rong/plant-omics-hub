import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { invokeTool } from '../src/core/invoke.js';
import { POST_ENDPOINTS, prepareRequest } from '../src/core/request.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolDefinition } from '../src/core/types.js';
import { manifest } from '../src/sources/bar/manifest.js';
import { validateProbe } from '../src/sources/bar/probe.js';
import { tools } from '../src/sources/bar/tools.js';

/**
 * BAR 工具契约（离线回放，不联网）。
 *
 * 回放器刻意模拟 `core/http.ts` 的错误路径：状态码 ≥400 时抛 UpstreamError，
 * 并用真实的 `classifyResponse` 判定六态——否则测试会绕过 404 哨兵，把
 * `NO_DATA_CONFIRMED` 测成 `AMBIGUOUS_NO_DATA`。
 */
type Obj = Record<string, unknown>;

interface Fixture {
  capture: { status: number; contentType?: string; sourceBytes?: number; sourceSha256?: string };
  rawBody: string;
  payload: unknown;
}

function fixture(name: string): Fixture {
  return JSON.parse(
    readFileSync(new URL(`../src/sources/bar/fixtures/${name}.json`, import.meta.url), 'utf8'),
  ) as Fixture;
}

interface ReplayCall {
  url: string;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}

interface ReplayOptions {
  status?: number;
  mutate?: (payload: unknown) => void;
}

function replay(name: string, options: ReplayOptions = {}): { http: Fetcher; calls: ReplayCall[] } {
  const data = fixture(name);
  const payload = JSON.parse(JSON.stringify(data.payload)) as unknown;
  if (options.mutate) options.mutate(payload);
  const calls: ReplayCall[] = [];
  const status = options.status ?? data.capture.status;
  const contentType = data.capture.contentType ?? 'application/json';
  const http: Fetcher = async <T>(url: string, opts): Promise<HttpResult<T>> => {
    calls.push({ url, ...(opts?.method === undefined ? {} : { method: opts.method }), ...(opts?.body === undefined ? {} : { body: opts.body }), ...(opts?.headers === undefined ? {} : { headers: opts.headers }) });
    if (status >= 400) {
      const evidence = classifyResponse({ url, status, body: data.rawBody, contentType });
      throw new UpstreamError(`上游 HTTP ${status}`, {
        url,
        status,
        rawBody: data.rawBody,
        contentType,
        dataState: evidence.state,
        dataStateEvidence: evidence as unknown as Record<string, unknown>,
      });
    }
    return {
      data: payload as T,
      url,
      status,
      contentType,
      durationMs: 7,
      attempts: 1,
      bodyKind: 'json',
      bodyBytes: utf8Bytes(data.rawBody),
    };
  };
  return { http, calls };
}

function tool(name: string): ToolDefinition {
  const found = tools.find((item) => item.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

async function run(name: string, args: Obj, replayName: string, options: ReplayOptions = {}) {
  const { http, calls } = replay(replayName, options);
  const result = await invokeTool(tool(name), args, { http });
  expect(utf8Bytes(result.text), `${name} 输出超过 4 KB`).toBeLessThanOrEqual(4096);
  return { result, calls };
}

describe('BAR manifest / 注册契约', () => {
  it('5 个工具名、前缀、schema、T1 文档地址', () => {
    expect(tools.map((item) => item.name)).toEqual([
      'bar_search',
      'bar_expression_datasets',
      'bar_expression',
      'bar_interactions',
      'bar_localization',
    ]);
    for (const item of tools) {
      expect(item.name.startsWith('bar_')).toBe(true);
      expect(item.parameters.type).toBe('object');
      expect(item.parameters.additionalProperties).toBe(false);
      expect(item.description.length).toBeGreaterThan(50);
    }
    expect(manifest.id).toBe('bar');
    expect(manifest.tier).toBe('T1');
    expect(manifest.apiBase).toBe('https://bar.utoronto.ca/api');
    expect(manifest.docs).toBe('https://bar.utoronto.ca/api/');
    expect(manifest.auth).toBe('none');
    expect(manifest.probe.path).toBe('/efp_image/');
    expect(manifest.species).toEqual(['Arabidopsis thaliana', 'Oryza sativa', 'Zea mays', 'Triticum aestivum']);
  });

  it('manifest caveats 写清 CAPTCHA、raw counts、证据类型三条红线', () => {
    const text = (manifest.caveats ?? []).join('\n');
    expect(text).toMatch(/Captcha failed/);
    expect(text).toMatch(/不是 raw counts/);
    expect(text).toMatch(/未给证据类型/);
    expect(text).toMatch(/SUBA 是拟南芥数据库/);
    expect(text).toMatch(/32 物种.*未在/);
  });

  it('probe：8 个 efp_ 物种通过；空数组 / 非对象 / wasSuccessful=false 被拒', () => {
    expect(() => validateProbe(fixture('efp-species').payload)).not.toThrow();
    expect(() => validateProbe([])).toThrow();
    expect(() => validateProbe({ wasSuccessful: true, data: [] })).toThrow();
    expect(() => validateProbe({ wasSuccessful: false, data: ['efp_x'] })).toThrow();
    expect(() => validateProbe({ wasSuccessful: true, data: ['arabidopsis'] })).toThrow();
  });

  it('两个 AIV legacy CGI 已在 POST 白名单；普通 GET 端点不在白名单', () => {
    const body = { AGI_IDs: ['AT3G24650'], include_predicted: true };
    expect(() => prepareRequest({
      url: 'https://bar.utoronto.ca/interactions2/cgi-bin/suba4.php',
      sourceName: 'x',
      method: 'POST',
      jsonBody: body,
    })).not.toThrow();
    expect(() => prepareRequest({
      url: 'https://bar.utoronto.ca/interactions2/cgi-bin/get_interactions_dapseq.php',
      sourceName: 'x',
      method: 'POST',
      jsonBody: { loci: 'AT3G24650' },
    })).not.toThrow();
    expect(POST_ENDPOINTS.has('https://bar.utoronto.ca/interactions2/cgi-bin/suba4.php')).toBe(true);
    expect(POST_ENDPOINTS.has('https://bar.utoronto.ca/interactions2/cgi-bin/get_interactions_dapseq.php')).toBe(true);
    expect(() => prepareRequest({
      url: 'https://bar.utoronto.ca/api/efp_image/',
      sourceName: 'x',
      method: 'POST',
      jsonBody: {},
    })).toThrow(InvalidArgumentError);
  });
});

describe('bar_search（Gaia）', () => {
  it('ABI3 → At3g24650；URL 编码正确；输出有界', async () => {
    const { result, calls } = await run('bar_search', { query: 'ABI3' }, 'gaia-abi3');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://bar.utoronto.ca/api/gaia/aliases/ABI3');
    // BAR 的 WAF 对共享默认 UA 返回 403；源层必须显式覆盖 user-agent。
    expect(calls[0]?.headers?.['user-agent']).toContain('plant-omics-agent/1.0');
    expect(result.text).toContain('At3g24650');
    expect(result.text).toContain('ABI3');
    expect(result.text).toContain('别名索引');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('404 Nothing found 命中哨兵：返回结构化 0 命中（NO_DATA_CONFIRMED），不写成“不存在”', async () => {
    const { http } = replay('gaia-not-found');
    const result = await invokeTool(tool('bar_search'), { query: 'zzzznotexist' }, { http });
    expect(result.meta.dataState).toBe('NO_DATA_CONFIRMED');
    expect(result.text).toContain('0 rows（已查询，无命中）');
    expect(result.text).toContain('Nothing found');
    expect(result.text).toContain('不是“该基因不存在”');
    expect(result.raw).toMatchObject({ query: 'zzzznotexist', matches: 0, code: 'no_match' });
  });

  it('aliases 不再静默丢：正文给总数，structuredContent 保留完整列表（X012）', async () => {
    const { http } = replay('gaia-abi3');
    const result = await invokeTool(tool('bar_search'), { query: 'ABI3' }, { http });
    const structured = result.structured as { hits: Array<{ locus: string; aliases: string[] }>; alias_total: number };
    const arabidopsis = structured.hits.find((hit) => hit.locus === 'At3g24650');
    expect(arabidopsis?.aliases).toContain('AtABI3');
    expect(arabidopsis?.aliases).toContain('SIS10');
    expect(arabidopsis?.aliases).toContain('Q01593');
    expect(structured.alias_total).toBe(18);
    expect(result.text).toContain('别名共 18 个');
    expect(result.text).toContain('另有 5 个');
  });

  it('非法 query 本地拒、不发请求', async () => {
    const { http, calls } = replay('gaia-abi3');
    await expect(invokeTool(tool('bar_search'), { query: 'A<B' }, { http })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });
});

describe('bar_expression_datasets', () => {
  it('拟南芥 view→database 目录；输出有界；提示探针号边界', async () => {
    const { result, calls } = await run('bar_expression_datasets', { species: 'Arabidopsis thaliana' }, 'datasets-arabidopsis');
    expect(calls[0]?.url).toBe('https://bar.utoronto.ca/api/microarray_gene_expression/arabidopsis/databases');
    expect(result.text).toContain('Developmental_Map');
    expect(result.text).toContain('atgenexp_plus');
    expect(result.text).toContain('探针号');
    expect(result.raw).toMatchObject({ species: 'arabidopsis' });
  });

  it('未知物种本地拒、不发请求', async () => {
    const { http, calls } = replay('datasets-arabidopsis');
    await expect(invokeTool(tool('bar_expression_datasets'), { species: 'sorghum' }, { http }))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });

  it('200 + wasSuccessful=false 是业务失败：AMBIGUOUS_NO_DATA', async () => {
    const { http } = replay('datasets-arabidopsis', {
      mutate: (payload) => {
        (payload as Obj).wasSuccessful = false;
        (payload as Obj).error = 'Invalid species';
      },
    });
    await expect(invokeTool(tool('bar_expression_datasets'), { species: 'arabidopsis' }, { http }))
      .rejects.toMatchObject({ meta: expect.objectContaining({ dataState: 'AMBIGUOUS_NO_DATA' }) });
  });
});

describe('bar_expression', () => {
  it('ABI3/embryo：25 条、max 72.55、min 6.08、明确不是 raw counts', async () => {
    const { result, calls } = await run(
      'bar_expression',
      { species: 'arabidopsis', gene: 'AT3G24650', dataset: 'embryo' },
      'expression-abi3-embryo',
    );
    expect(calls[0]?.url).toBe('https://bar.utoronto.ca/api/gene_expression/expression/embryo/AT3G24650');
    expect(result.text).toContain('record_count=25');
    expect(result.text).toContain('72.55');
    expect(result.text).toContain('6.08');
    expect(result.text).toContain('不是 raw counts');
    expect(result.text).toContain('不可直接比较');
    expect((result.raw as Obj | undefined)?.values).toHaveLength(25);
  });

  it('404 No expression data found 命中哨兵：NO_DATA_CONFIRMED', async () => {
    const { http } = replay('expression-not-found');
    await expect(invokeTool(tool('bar_expression'), {
      species: 'arabidopsis', gene: 'AT5G99999', dataset: 'embryo',
    }, { http })).rejects.toMatchObject({
      meta: expect.objectContaining({ dataState: 'NO_DATA_CONFIRMED' }),
    });
  });

  it('400 未知 database：AMBIGUOUS_NO_DATA，不写成“没有表达”', async () => {
    const { http } = replay('expression-unknown-database');
    await expect(invokeTool(tool('bar_expression'), {
      species: 'arabidopsis', gene: 'AT3G24650', dataset: 'notadb',
    }, { http })).rejects.toMatchObject({
      meta: expect.objectContaining({ dataState: 'AMBIGUOUS_NO_DATA' }),
    });
  });

  it('500：UPSTREAM_UNREACHABLE', async () => {
    const { http } = replay('expression-upstream-500');
    await expect(invokeTool(tool('bar_expression'), {
      species: 'arabidopsis', gene: 'AT1G01010', dataset: 'atgenexp',
    }, { http })).rejects.toMatchObject({
      meta: expect.objectContaining({ dataState: 'UPSTREAM_UNREACHABLE' }),
    });
  });

  it('空 data 数组：AMBIGUOUS_NO_DATA，不写成“不表达”', async () => {
    const { http } = replay('expression-abi3-embryo', {
      mutate: (payload) => {
        ((payload as Obj).data as Obj).data = [];
      },
    });
    const result = await invokeTool(tool('bar_expression'), {
      species: 'arabidopsis', gene: 'AT3G24650', dataset: 'embryo',
    }, { http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('不等于该基因在所有组织都不表达');
  });

  it('非法 dataset 字符：PARAM_ERROR 且不发请求', async () => {
    const { http, calls } = replay('expression-abi3-embryo');
    await expect(invokeTool(tool('bar_expression'), {
      species: 'arabidopsis', gene: 'AT3G24650', dataset: '../etc/passwd',
    }, { http })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });
});

describe('bar_interactions', () => {
  it('rice：12 条、Quality 最高 32、含自互作、明确无证据类型字段', async () => {
    const { result, calls } = await run(
      'bar_interactions',
      { species: 'rice', gene: 'LOC_Os03g19590.1' },
      'interactions-rice',
    );
    expect(calls[0]?.url).toBe('https://bar.utoronto.ca/api/interactions/rice/LOC_Os03g19590');
    expect(result.text).toContain('共 12 条');
    expect(result.text).toContain('LOC_Os01g38530');
    expect(result.text).toContain('自互作：有');
    expect(result.text).toContain('未给证据类型');
    expect(result.text).toContain('不能称为实验验证');
    expect(result.raw).toMatchObject({ gene: 'LOC_Os03g19590' });
  });

  it('rice 空数组：AMBIGUOUS_NO_DATA，不等于无互作', async () => {
    const { http } = replay('interactions-rice', {
      mutate: (payload) => { (payload as Obj).data = []; },
    });
    const result = await invokeTool(tool('bar_interactions'), {
      species: 'rice', gene: 'LOC_Os03g19590',
    }, { http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('不等于该蛋白没有互作伙伴');
  });

  it('rice 不接受拟南芥 AGI（本地拒、不发请求）', async () => {
    const { http, calls } = replay('interactions-rice');
    await expect(invokeTool(tool('bar_interactions'), {
      species: 'rice', gene: 'AT3G24650',
    }, { http })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });

  it('arabidopsis：POST AIV、按 reference+MI 标注、输出有界', async () => {
    const { result, calls } = await run(
      'bar_interactions',
      { species: 'Arabidopsis thaliana', gene: 'AT3G24650' },
      'aiv-interactions-abi3',
    );
    expect(calls[0]?.url).toBe('https://bar.utoronto.ca/interactions2/cgi-bin/get_interactions_dapseq.php');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      loci: 'AT3G24650', recursive: false, published: true, querydna: false,
    });
    expect(result.text).toContain('有文献+MI');
    expect(result.text).toContain('不返回 PDI');
    expect(result.text).toContain('AIV 2.0');
  });

  it('arabidopsis 空数组：AMBIGUOUS_NO_DATA', async () => {
    const { http } = replay('aiv-interactions-empty');
    const result = await invokeTool(tool('bar_interactions'), {
      species: 'arabidopsis', gene: 'AT1G01020',
    }, { http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('不等于该蛋白没有互作');
  });

  it('arabidopsis status=fail：AMBIGUOUS_NO_DATA', async () => {
    const { http } = replay('aiv-interactions-fail', {
      mutate: (payload) => {
        const box = payload as Obj;
        box.status = 'fail';
        box.error = 'Gene ID is not valid.';
      },
    });
    await expect(invokeTool(tool('bar_interactions'), {
      species: 'arabidopsis', gene: 'AT3G24650',
    }, { http })).rejects.toMatchObject({
      meta: expect.objectContaining({ dataState: 'AMBIGUOUS_NO_DATA' }),
    });
  });

  it('arabidopsis 非 AGI 本地拒、不发请求', async () => {
    const { http, calls } = replay('aiv-interactions-abi3');
    await expect(invokeTool(tool('bar_interactions'), {
      species: 'arabidopsis', gene: 'ABI3',
    }, { http })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });
});

describe('bar_localization', () => {
  it('rice：predicted_location=Nucleus，明确不是 SUBA、无证据分类', async () => {
    const { result, calls } = await run(
      'bar_localization',
      { species: 'rice', gene: 'LOC_Os03g19590.1' },
      'loc-rice',
    );
    expect(calls[0]?.url).toBe('https://bar.utoronto.ca/api/loc/rice/LOC_Os03g19590.1');
    expect(result.text).toContain('Nucleus');
    expect(result.text).toContain('没有实验/预测/同源分类');
    expect(result.text).toContain('SUBA 是拟南芥数据库');
  });

  it('rice 无转录本后缀：PARAM_ERROR 且不发请求（不猜 .1）', async () => {
    const { http, calls } = replay('loc-rice');
    await expect(invokeTool(tool('bar_localization'), {
      species: 'rice', gene: 'LOC_Os03g19590',
    }, { http })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });

  it('arabidopsis：SUBA4 POST、includes_experimental=yes、nucleus 40、占比可复核', async () => {
    const { result, calls } = await run(
      'bar_localization',
      { species: 'arabidopsis', gene: 'AT3G24650' },
      'suba-abi3-all',
    );
    expect(calls[0]?.url).toBe('https://bar.utoronto.ca/interactions2/cgi-bin/suba4.php');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ AGI_IDs: ['AT3G24650'], include_predicted: true });
    expect(result.text).toContain('includes_experimental=yes');
    expect(result.text).toContain('nucleus');
    expect(result.text).toContain('40');
    expect(result.text).toContain('80.0%');
  });

  it('arabidopsis include_predicted=false：只看实验证据', async () => {
    const { result, calls } = await run(
      'bar_localization',
      { species: 'arabidopsis', gene: 'AT3G24650', include_predicted: false },
      'suba-abi3-experimental',
    );
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ AGI_IDs: ['AT3G24650'], include_predicted: false });
    expect(result.text).toContain('includes_predicted=no');
  });

  it('arabidopsis 无 SUBA 记录：AMBIGUOUS_NO_DATA，不写“不存在”', async () => {
    const { http } = replay('suba-empty');
    const result = await invokeTool(tool('bar_localization'), {
      species: 'arabidopsis', gene: 'AT5G99999',
    }, { http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('不是“该蛋白没有定位”');
  });

  it('arabidopsis status=fail：AMBIGUOUS_NO_DATA', async () => {
    const { http } = replay('suba-fail', {
      mutate: (payload) => {
        (payload as Obj).status = 'fail';
        (payload as Obj).result = 'Array of AGI IDs were not properly formatted';
      },
    });
    await expect(invokeTool(tool('bar_localization'), {
      species: 'arabidopsis', gene: 'AT3G24650',
    }, { http })).rejects.toMatchObject({
      meta: expect.objectContaining({ dataState: 'AMBIGUOUS_NO_DATA' }),
    });
  });

  it('include_predicted 非布尔：PARAM_ERROR 且不发请求', async () => {
    const { http, calls } = replay('suba-abi3-all');
    await expect(invokeTool(tool('bar_localization'), {
      species: 'arabidopsis', gene: 'AT3G24650', include_predicted: 'yes',
    }, { http })).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });
});

describe('BAR 六态与出处分层', () => {
  it('404 两个自描述哨兵 → NO_DATA_CONFIRMED；400 → AMBIGUOUS；500/HTML → UPSTREAM', () => {
    const gaia = classifyResponse({
      url: 'https://bar.utoronto.ca/api/gaia/aliases/zzzz',
      status: 404,
      parsed: { wasSuccessful: false, error: 'Nothing found' },
    });
    expect(gaia.state).toBe('NO_DATA_CONFIRMED');
    expect(gaia.sentinel).toContain('Nothing found');

    const expression = classifyResponse({
      url: 'https://bar.utoronto.ca/api/gene_expression/expression/embryo/AT5G99999',
      status: 404,
      parsed: { wasSuccessful: false, error: 'No expression data found for AT5G99999 (query identifier: AT5G99999)' },
    });
    expect(expression.state).toBe('NO_DATA_CONFIRMED');

    const invalid = classifyResponse({
      url: 'https://bar.utoronto.ca/api/loc/rice/LOC_Os03g19590',
      status: 400,
      parsed: { wasSuccessful: false, error: 'Invalid species or gene ID' },
    });
    expect(invalid.state).toBe('AMBIGUOUS_NO_DATA');
    expect(invalid.sentinel).toBeUndefined();

    expect(classifyResponse({
      url: 'https://bar.utoronto.ca/api/gene_expression/expression/atgenexp/AT1G01010',
      status: 500,
      body: '{"message":"Internal Server Error"}',
    }).state).toBe('UPSTREAM_UNREACHABLE');

    expect(classifyResponse({
      url: 'https://bar.utoronto.ca/api/definitely-not-a-route',
      status: 200,
      body: '<!doctype html><html>Not Found</html>',
      contentType: 'text/html',
    }).state).toBe('UPSTREAM_UNREACHABLE');
  });

  it('每条成功返回都带源名、完整请求、状态、时刻与 data_state', async () => {
    const { result } = await run(
      'bar_expression',
      { species: 'arabidopsis', gene: 'AT3G24650', dataset: 'embryo' },
      'expression-abi3-embryo',
    );
    expect(result.text).toMatch(/源：植物生物学分析资源（BAR）/);
    expect(result.text).toMatch(/GET https:\/\/bar\.utoronto\.ca\/api\/gene_expression\/expression\/embryo\/AT3G24650/);
    expect(result.text).toMatch(/HTTP 200/);
    expect(result.text).toMatch(/data_state=DATA/);
    expect(result.text).toMatch(/许可=CC BY 4\.0/);
    expect(result.meta.request).toContain('GET https://bar.utoronto.ca/api/');
  });

  it('NO_DATA_SENTINEL 在本源不适用：200 空形态一律 AMBIGUOUS（有测试钉住）', async () => {
    // BAR 没有“200 + 业务空信封”的文档化语义；SUBA/AIV 的 200 空数组由工具层标 AMBIGUOUS。
    const state = classifyResponse({
      url: 'https://bar.utoronto.ca/api/gaia/aliases/ABI3',
      status: 200,
      parsed: { wasSuccessful: true, data: [] },
    });
    // 200 + 顶层空集合信封：通用分类器已经落 AMBIGUOUS（不是 NO_DATA_SENTINEL）。
    expect(state.state).toBe('AMBIGUOUS_NO_DATA');
    expect(state.sentinel).toBeUndefined();
  });
});
