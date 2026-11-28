import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/jaspar/manifest.js';
import { validateProbe } from '../src/sources/jaspar/probe.js';
import {
  consensusFromPfm,
  createJasparTools,
  normalizeMatrixId,
  parseMatrixDetail,
  resolveSpecies,
} from '../src/sources/jaspar/tools.js';
import { SPECIES_NAMES_ZH } from '../src/service/species-names.js';

const FIXTURE_DIR = path.join(process.cwd(), 'src', 'sources', 'jaspar', 'fixtures');
const fixture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), 'utf8')) as {
  capture?: Record<string, unknown>;
  payload: unknown;
  rawBody?: string;
};

const API = 'https://jaspar.elixir.no/api/v1';
const LIST = `${API}/matrix/`;
const RELEASES = `${API}/releases/`;
const detailUrl = (id: string) => `${API}/matrix/${id}/`;

function listUrl(params: Record<string, string | number>): string {
  const url = new URL(LIST);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url.href;
}

const tmpDirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'jaspar-test-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Route {
  data: unknown;
  status?: number;
  contentType?: string;
  bodyKind?: 'json' | 'text' | 'empty';
}

/** 离线回放：按完整 URL 命中登记的路由，并用共享层 classifyResponse 给出六态。 */
function replay(routes: Record<string, Route>): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const hit = routes[url];
    if (!hit) throw new Error(`测试没有登记这个 URL：${url}`);
    const status = hit.status ?? 200;
    const parsed = hit.bodyKind === 'text' || hit.bodyKind === 'empty' ? undefined : hit.data;
    const evidence = classifyResponse({
      url,
      status,
      ...(hit.bodyKind === 'text'
        ? { body: String(hit.data), bodyKind: 'text' as const }
        : hit.bodyKind === 'empty'
          ? { bodyKind: 'empty' as const }
          : { body: JSON.stringify(hit.data), parsed: hit.data }),
      ...(hit.contentType === undefined ? {} : { contentType: hit.contentType }),
    });
    return {
      data: hit.data,
      url,
      status,
      durationMs: 12,
      attempts: 1,
      contentType: hit.contentType ?? 'application/json',
      ...(hit.bodyKind === undefined ? {} : { bodyKind: hit.bodyKind }),
      bodyBytes: typeof hit.data === 'string' ? utf8Bytes(hit.data) : 2048,
      dataState: evidence.state,
      dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

function tools() {
  return createJasparTools({ cacheRoot: tempRoot() });
}

const releaseRoute = (): Route => {
  const releases = fixture('releases.json');
  return { data: releases.payload, contentType: 'application/json' };
};

describe('JASPAR 工具 schema 与注册名', () => {
  it('三个工具都以 jaspar_ 开头，parameters 是 object 且禁止额外参数', () => {
    const list = tools();
    expect(list.map((tool) => tool.name).sort()).toEqual(['jaspar_motif', 'jaspar_motifs', 'jaspar_tf_family']);
    for (const tool of list) {
      expect(tool.name.startsWith('jaspar_')).toBe(true);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(40);
      // 口径必须写进描述：motif ≠ 调控关系。
      expect(tool.description).toContain('不是');
    }
  });

  it('matrix_id 形状校验：本地拒绝且不联网', () => {
    expect(normalizeMatrixId('MA0570')).toBe('MA0570');
    expect(normalizeMatrixId(' ma0570.3 ')).toBe('MA0570.3');
    for (const bad of ['TraesCS5A02G391700', 'MA570', 'MA0570 3', 'MA0570.12345', '']) {
      expect(() => normalizeMatrixId(bad)).toThrow(InvalidArgumentError);
    }
  });

  it('物种解析：拉丁名与 tax_id 同源；未知物种本地拒绝', () => {
    expect(resolveSpecies('Triticum aestivum')).toMatchObject({ taxId: 4565, species: 'Triticum aestivum' });
    expect(resolveSpecies('4565')).toMatchObject({ taxId: 4565, species: 'Triticum aestivum' });
    expect(resolveSpecies('Arabidopsis thaliana').matrices).toBeGreaterThan(1000);
    expect(() => resolveSpecies('Drosophila melanogaster')).toThrow(InvalidArgumentError);
    expect(() => resolveSpecies('999999')).toThrow(InvalidArgumentError);
  });

  it('IUPAC 共识：并列最高写简并码，全 0 列写 N', () => {
    expect(consensusFromPfm({ A: [10, 0], C: [0, 0], G: [0, 5], T: [0, 5] })).toBe('AK');
    expect(consensusFromPfm({ A: [0], C: [0], G: [0], T: [0] })).toBe('N');
    expect(() => consensusFromPfm({ A: [1, 2], C: [1], G: [1], T: [1] })).toThrow();
  });
});

describe('jaspar_motifs', () => {
  const tool = () => tools().find((item) => item.name === 'jaspar_motifs')!;

  it('按物种列小麦矩阵：URL 参数、总数、分页与正文预算', async () => {
    const wheat = fixture('matrix-list-wheat.json');
    const url = listUrl({ tax_group: 'plants', tax_id: 4565, version: 'latest', page: 1, page_size: 5 });
    const { ctx, urls } = replay({ [url]: { data: wheat.payload } });
    const out = await tool().run({ species: 'Triticum aestivum', page_size: 5 }, ctx);
    expect(urls).toEqual([url]);
    expect(out.text).toContain('命中 58 条');
    expect(out.text).toContain('Triticum aestivum');
    expect(out.text).toContain('下一页 page=2');
    expect(out.meta.dataState).toBe('DATA');
    expect(out.meta.request).toContain('tax_id=4565');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('按 TF class 过滤 + version=latest：计数不是「不同 TF 数」', async () => {
    const mads = fixture('matrix-list-mads.json');
    const url = listUrl({ tax_group: 'plants', tf_class: 'MADS', version: 'latest', page: 1, page_size: 5 });
    const { ctx } = replay({ [url]: { data: mads.payload } });
    const out = await tool().run({ tf_class: 'MADS', page_size: 5 }, ctx);
    expect(out.text).toContain('命中 28 条');
    expect(out.text).toContain('class≈MADS');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('200 + count=0：AMBIGUOUS_NO_DATA，正文不写「不存在」', async () => {
    const empty = fixture('matrix-list-empty.json');
    const url = listUrl({ tax_group: 'plants', name: 'NO_SUCH_TF_XYZ', version: 'latest', page: 1, page_size: 10 });
    const { ctx } = replay({ [url]: { data: empty.payload } });
    const out = await tool().run({ name: 'NO_SUCH_TF_XYZ' }, ctx);
    expect(out.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(out.text).toContain('列表为空');
    expect(out.text).toContain('不等于');
    expect(out.text).not.toContain('不存在');
  });

  it('include_details=true：补家族/物种/长度（每条一次详情请求）', async () => {
    const mads = fixture('matrix-list-mads.json');
    const mb = fixture('matrix-list-plants-latest.json');
    const madsRows = (mads.payload as { results: Array<Record<string, unknown>> }).results;
    const abf = (mb.payload as { results: Array<Record<string, unknown>> }).results[0]!;
    // 用两条真实矩阵行组一个 2 条的分页信封：MA0005.1（MADS）与 MA0570.3（bZIP）
    const agRow = { ...madsRows[0]!, matrix_id: 'MA0005.1', base_id: 'MA0005', name: 'AG' };
    const payload = { count: 2, next: null, previous: null, results: [agRow, abf] };
    const url = listUrl({ tax_group: 'plants', version: 'latest', page: 1, page_size: 2 });
    const { ctx } = replay({
      [url]: { data: payload },
      [detailUrl('MA0005.1')]: { data: fixture('matrix-detail-MA0005.1.json').payload },
      [detailUrl('MA0570.3')]: { data: fixture('matrix-detail-MA0570.3.json').payload },
    });
    const out = await tool().run({ page_size: 2, include_details: true }, ctx);
    expect(out.text).toContain('MADS box factors');
    expect(out.text).toContain('Arabidopsis thaliana');
    expect(out.text).toContain('11 bp');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('超预算裁剪：固定尾行（只展示前 N 条 / 下一页 / 工具版本）仍完整', async () => {
    const rows = Array.from({ length: 30 }, (_, index) => {
      const base = `MA${String(1000 + index).padStart(4, '0')}`;
      return { matrix_id: `${base}.1`, base_id: base, name: `LONG_TF_NAME_${index}_${'X'.repeat(24)}`, collection: 'CORE', version: '1' };
    });
    const payload = { count: 60, next: `${LIST}?page=2`, previous: null, results: rows };
    const url = listUrl({ tax_group: 'plants', version: 'latest', page: 1, page_size: 30 });
    const { ctx } = replay({ [url]: { data: payload } });
    const out = await tool().run({ page_size: 30 }, ctx);
    expect(out.text).toContain('只展示前');
    expect(out.text).toContain('下一页 page=2');
    expect(out.text).toContain('JASPAR=转录因子结合矩阵库（JASPAR）｜工具 1.0.0');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('include_details 取满 10 条触发裁剪：尾行与口径不被截掉', async () => {
    const detail = fixture('matrix-detail-MA0005.1.json');
    const rows = Array.from({ length: 10 }, (_, index) => {
      const base = `MA${String(2000 + index).padStart(4, '0')}`;
      return { matrix_id: `${base}.1`, base_id: base, name: `TF_${index}_${'Y'.repeat(22)}`, collection: 'CORE', version: '1' };
    });
    const payload = { count: 40, next: `${LIST}?page=2`, previous: null, results: rows };
    const url = listUrl({ tax_group: 'plants', version: 'latest', page: 1, page_size: 10 });
    const routes: Record<string, Route> = { [url]: { data: payload } };
    for (const row of rows) routes[detailUrl(row.matrix_id)] = { data: detail.payload };
    const { ctx } = replay(routes);
    const out = await tool().run({ page_size: 10, include_details: true }, ctx);
    expect(out.text).toContain('只展示前');
    expect(out.text).toContain('motif ≠ 已验证的调控关系');
    expect(out.text).toContain('下一页 page=2');
    expect(out.text).toContain('JASPAR=转录因子结合矩阵库（JASPAR）｜工具 1.0.0');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('非法参数：本地拒绝且零请求', async () => {
    const http = (async (url: string) => { throw new Error(`不应联网：${url}`); }) as Fetcher;
    for (const args of [
      { collection: 'CNE' },
      { tf_class: 'x', unknown: 1 },
      { page_size: 101 },
      { page: 0 },
      { species: 'Drosophila melanogaster' },
      { include_details: true, page_size: 11 },
    ]) {
      const err = await tool().run(args, { http }).then(() => null, (error: unknown) => error);
      expect(err).toBeInstanceOf(InvalidArgumentError);
    }
  });
});

describe('jaspar_motif', () => {
  const tool = () => tools().find((item) => item.name === 'jaspar_motif')!;

  it('取 MA0570.3：共识、长度、家族、物种、PubMed；上游 JSON 落盘', async () => {
    const detail = fixture('matrix-detail-MA0570.3.json');
    const route = detailUrl('MA0570.3');
    const root = tempRoot();
    const { ctx, urls } = replay({ [route]: { data: detail.payload }, [RELEASES]: releaseRoute() });
    const out = await createJasparTools({ cacheRoot: root }).find((item) => item.name === 'jaspar_motif')!.run({ matrix_id: 'MA0570.3' }, ctx);
    expect(urls[0]).toBe(route);
    expect(out.text).toContain('ACACGTGGCA');
    expect(out.text).toContain('10 bp');
    expect(out.text).toContain('Basic leucine zipper factors (bZIP)');
    expect(out.text).toContain('Arabidopsis thaliana (tax_id 3702)');
    expect(out.text).toContain('10636868');
    expect(out.text).toContain('release 11');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    const files = readdirSync(path.join(root, 'matrix'));
    expect(files).toEqual(['MA0570.3.json']);
    const dumped = JSON.parse(readFileSync(path.join(root, 'matrix', 'MA0570.3.json'), 'utf8')) as Record<string, unknown>;
    expect(dumped.matrix_id).toBe('MA0570.3');
    expect(String(dumped.upstream_body_sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof dumped.upstream_body_bytes).toBe('number');
    expect(out.raw).toMatchObject({ matrix_id: 'MA0570.3', length: 10, consensus: 'ACACGTGGCA' });
  });

  it('base ID（MA0570）由上游解析成最新版本 MA0570.3', async () => {
    const detail = fixture('matrix-detail-MA0570.3.json');
    const { ctx, urls } = replay({ [detailUrl('MA0570')]: { data: detail.payload }, [RELEASES]: releaseRoute() });
    const out = await tool().run({ matrix_id: 'MA0570' }, ctx);
    expect(urls[0]).toBe(detailUrl('MA0570'));
    expect(out.text).toContain('MA0570.3');
    expect(out.text).toContain('版本=3（base MA0570）');
  });

  it('404：可读错误、不落盘、六态按 AMBIGUOUS_NO_DATA', async () => {
    const notfound = fixture('matrix-detail-notfound-404.json');
    const root = tempRoot();
    const http = createFetcher({ retries: 0 }, async () => new Response(String(notfound.rawBody), {
      status: 404, headers: { 'content-type': 'application/json' },
    })) as Fetcher;
    const err = await createJasparTools({ cacheRoot: root }).find((item) => item.name === 'jaspar_motif')!
      .run({ matrix_id: 'MA9999.9' }, { http }).then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('404');
    expect((err as Error).message).toContain('不能当作');
    expect(((err as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(readdirSync(root)).toEqual([]);
  });

  it('非法 matrix_id：本地拒绝且零请求', async () => {
    const http = (async (url: string) => { throw new Error(`不应联网：${url}`); }) as Fetcher;
    const err = await tool().run({ matrix_id: 'TraesCS5A02G391700' }, { http }).then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(InvalidArgumentError);
  });
});

describe('jaspar_tf_family', () => {
  const tool = () => tools().find((item) => item.name === 'jaspar_tf_family')!;

  it('MADS：28 个矩阵 / 不同 TF 名 / 成员与 matrix_id', async () => {
    const full = fixture('matrix-list-mads-full.json');
    const url = listUrl({ tax_group: 'plants', tf_class: 'MADS', version: 'latest', page: 1, page_size: 100 });
    const { ctx } = replay({ [url]: { data: full.payload } });
    const out = await tool().run({ tf_class: 'MADS' }, ctx);
    expect(out.text).toContain('命中 28 个矩阵');
    expect(out.text).toContain('不同 TF 名：28 个');
    expect(out.text).toContain('MA0005.3');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('聚合上限与分页：达到 max_matrices 时只统计已取部分并明说', async () => {
    const page1 = {
      count: 120,
      next: `${LIST}?page=2`,
      previous: null,
      results: [
        { matrix_id: 'MA0005.1', base_id: 'MA0005', name: 'AG', collection: 'CORE', version: '1' },
        { matrix_id: 'MA0005.2', base_id: 'MA0005', name: 'AG', collection: 'CORE', version: '2' },
      ],
    };
    const page2 = {
      count: 120,
      next: `${LIST}?page=3`,
      previous: `${LIST}?page=1`,
      results: [
        { matrix_id: 'MA0585.1', base_id: 'MA0585', name: 'AGL1', collection: 'CORE', version: '1' },
        { matrix_id: 'MA0585.2', base_id: 'MA0585', name: 'AGL1', collection: 'CORE', version: '2' },
      ],
    };
    const first = listUrl({ tax_group: 'plants', tf_class: 'MADS', version: 'latest', page: 1, page_size: 100 });
    const second = listUrl({ tax_group: 'plants', tf_class: 'MADS', version: 'latest', page: 2, page_size: 100 });
    const third = listUrl({ tax_group: 'plants', tf_class: 'MADS', version: 'latest', page: 3, page_size: 100 });
    const page3 = { count: 120, next: null, previous: `${LIST}?page=2`, results: [] };
    const { ctx, urls } = replay({ [first]: { data: page1 }, [second]: { data: page2 }, [third]: { data: page3 } });
    const out = await tool().run({ tf_class: 'MADS', max_matrices: 50 }, ctx);
    expect(urls).toHaveLength(3);
    expect(out.text).toContain('命中 120 个矩阵');
    expect(out.text).toContain('本次只聚合前 4 个');
    expect(out.text).toContain('不同 TF 名：2 个');
    expect((out.raw as { capped: boolean }).capped).toBe(true);
  });

  it('tf_class 与 tf_family 都不给：本地拒绝且零请求', async () => {
    const http = (async (url: string) => { throw new Error(`不应联网：${url}`); }) as Fetcher;
    const err = await tool().run({}, { http }).then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(InvalidArgumentError);
  });
});

describe('失败路径（六态；共享层真实分类）', () => {
  const listTool = () => tools().find((item) => item.name === 'jaspar_motifs')!;
  const args = { species: 'Triticum aestivum' };

  it('502：UPSTREAM_UNREACHABLE，错误含状态码；不吞异常', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('bad gateway', {
      status: 502, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await listTool().run(args, { http }).then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('502');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('429：报限流并透出 Retry-After；不当成空结果', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('slow down', {
      status: 429, headers: { 'content-type': 'text/plain', 'retry-after': '1' },
    })) as Fetcher;
    const err = await listTool().run(args, { http }).then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('429');
    expect(((err as UpstreamError).meta).retryAfter).toBe('1');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('200 空正文：AMBIGUOUS_NO_DATA；不写「不存在」', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('', {
      status: 200, headers: { 'content-type': 'application/json' },
    })) as Fetcher;
    const err = await listTool().run(args, { http }).then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('空正文');
    expect((err as Error).message).not.toContain('不存在');
    expect(((err as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('200 HTML：不把 HTML 当 JSON；UPSTREAM_UNREACHABLE', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('<html>oops</html>', {
      status: 200, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await listTool().run(args, { http }).then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('不是合法 JSON');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('404 不匹配该源哨兵：AMBIGUOUS_NO_DATA（不是 NO_DATA_CONFIRMED）', () => {
    const notfound = fixture('matrix-detail-notfound-404.json');
    const evidence = classifyResponse({
      url: detailUrl('MA9999.9'),
      status: 404,
      parsed: notfound.payload,
      contentType: 'application/json',
    });
    expect(evidence.state).toBe('AMBIGUOUS_NO_DATA');
    expect(evidence.sentinel).toBeUndefined();
  });

  it('非法参数不发请求：PARAM_ERROR 语义（urls 为空）', async () => {
    const urls: string[] = [];
    const http = (async (url: string) => { urls.push(url); throw new Error('不应联网'); }) as Fetcher;
    const err = await listTool().run({ page_size: 0 }, { http }).then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});

describe('probe 与 fixture 证据', () => {
  it('probe：矩阵详情的 base_id/tax_group/pfm/species 结构齐全', () => {
    const detail = fixture('matrix-detail-MA0570.3.json');
    expect(() => validateProbe(detail.payload)).not.toThrow();
    expect(() => validateProbe({})).toThrow(/base_id/);
    expect(() => validateProbe({ ...(detail.payload as Record<string, unknown>), pfm: { A: [1], C: [1], G: [1] } })).toThrow(/pfm\.T/);
    expect(() => validateProbe({ ...(detail.payload as Record<string, unknown>), species: [] })).toThrow(/species/);
  });

  it('fixture 声明了真实请求、状态码与原体哈希；JSON 可以按原文重放', () => {
    for (const name of [
      'matrix-list-plants-latest.json',
      'matrix-list-mads.json',
      'matrix-list-mads-full.json',
      'matrix-list-wheat.json',
      'matrix-list-empty.json',
      'matrix-detail-MA0570.3.json',
      'matrix-detail-MA0005.1.json',
      'matrix-detail-notfound-404.json',
      'releases.json',
    ]) {
      const item = fixture(name);
      expect(item.capture, name).toBeTruthy();
      expect(item.capture?.simulated, name).toBe(false);
      expect(String(item.capture?.request), name).toMatch(/^GET https:\/\/jaspar\.elixir\.no\//);
      expect(typeof item.capture?.status, name).toBe('number');
      if (name !== 'matrix-detail-notfound-404.json') {
        expect(typeof item.rawBody, name).toBe('string');
        expect(JSON.parse(String(item.rawBody)), name).toEqual(item.payload);
      }
    }
  });

  it('parseMatrixDetail 字段缺失时抛错，不返回空矩阵兜底', () => {
    const detail = fixture('matrix-detail-MA0570.3.json');
    const payload = detail.payload as Record<string, unknown>;
    expect(() => parseMatrixDetail({ ...payload, pfm: undefined }, 'https://x')).toThrow();
    expect(() => parseMatrixDetail({ ...payload, species: [] }, 'https://x')).toThrow(/species/);
  });

  it('manifest：T1 / 许可与版本口径 / 物种都有中文映射 / 明确写 motif≠调控', () => {
    expect(manifest.id).toBe('jaspar');
    expect(manifest.tier).toBe('T1');
    expect(manifest.docs).toContain('/api/v1/docs/');
    expect(manifest.apiBase.endsWith('/')).toBe(false);
    for (const latin of manifest.species) expect(SPECIES_NAMES_ZH[latin], latin).toBeTruthy();
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('motif ≠ 调控关系');
    expect(caveats).toContain('CC BY 4.0');
    expect(String(manifest.versionNote)).toContain('release 11');
  });
});

