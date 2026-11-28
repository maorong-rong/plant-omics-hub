import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../src/core/errors.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { clearLiftoverMetaCache, liftover } from '../src/sources/wheatpanref/liftover.js';
import { geneIdConvert } from '../src/sources/wheatpanref/gene-id.js';

/**
 * WheatPanRef A 组离线回放测试（不联网）。
 *
 * fixture 都是 2026-11-18 对上游的真实采集件（`rawBody` + `sourceSha256`），
 * provenance 由 `test/fixtures-provenance.test.ts` 统一核对。
 */

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'sources', 'wheatpanref', 'fixtures');

interface Fixture { payload: unknown; rawBody?: string; capture?: { status?: number } }

function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8')) as Fixture;
}

interface Response {
  payload?: unknown;
  status?: number;
  rawBody?: string;
  contentType?: string;
}

function contextFrom(responses: Response[]): { ctx: ToolContext; calls: Array<{ url: string; method?: string; body?: string }> } {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  let index = 0;
  const http = (async (url: string, options?: { method?: 'GET' | 'POST'; body?: string }) => {
    calls.push({ url, ...(options?.method === undefined ? {} : { method: options.method }), ...(options?.body === undefined ? {} : { body: options.body }) });
    const response = responses[index];
    index += 1;
    if (!response) throw new Error(`测试未预期第 ${index} 个请求：${url}`);
    if (response.status !== undefined && response.status >= 400) {
      throw new UpstreamError(`上游返回 HTTP ${response.status}`, {
        url,
        status: response.status,
        attempts: 1,
        contentType: response.contentType ?? 'application/json',
        ...(response.rawBody === undefined ? {} : { rawBody: response.rawBody }),
        request: options?.method === 'POST' ? `POST ${url}；body=${options?.body ?? ''}` : `GET ${url}`,
      });
    }
    const bodyBytes = response.rawBody === undefined ? undefined : new TextEncoder().encode(response.rawBody).length;
    return {
      data: response.payload,
      url,
      status: response.status ?? 200,
      durationMs: 5,
      attempts: 1,
      bodyKind: 'json',
      ...(bodyBytes === undefined ? {} : { bodyBytes }),
    } as HttpResult;
  }) as Fetcher;
  return { ctx: { http }, calls };
}

const metaFixture = (): Fixture => fixture('gene-meta.json');

beforeEach(() => {
  clearLiftoverMetaCache();
});

describe('wheatpanref_gene_id_convert', () => {
  it('mapped：三态计数正确，正文带 built_at / source_sha256 版本锚', async () => {
    const { ctx } = contextFrom([
      { payload: metaFixture().payload },
      { payload: fixture('convert-mapped.json').payload },
    ]);
    const result = await geneIdConvert.run({ source: 'IWGSC_v1', target: 'IWGSC_v2', gene_ids: ['TraesCS1A02G001400'] }, ctx);
    expect(result.text).toContain('mapped 1 / unmapped 0 / not_found 0');
    expect(result.text).toContain('built_at=2026-10-26T14:28:13.161671+00:00');
    expect(result.text).toContain('source_sha256=79832757bb80b3072d9d1392871316fe23e5d38b8cf3680d99269e01e7fc059d');
    expect(result.meta.dataState).toBe('DATA');
    const structured = result.structured as Record<string, unknown>;
    expect(structured.anchor_drift).toBe(false);
    expect((structured.counts as Record<string, number>).mapped).toBe(1);
  });

  it('mixed：mapped / unmapped / not_found 分开报，not_found 不写成“基因不存在”', async () => {
    const { ctx } = contextFrom([
      { payload: metaFixture().payload },
      { payload: fixture('convert-mixed.json').payload },
    ]);
    const result = await geneIdConvert.run({
      source: 'WheatPanRef_ID',
      target: 'IWGSC_v1',
      gene_ids: ['TraesCSNP1A01G0000001', 'TraesCSNP1A01G0000003', 'TraesCSNP1A99G9999999'],
    }, ctx);
    expect(result.text).toContain('mapped 1 / unmapped 1 / not_found 1');
    expect(result.text).toContain('不是“基因不存在”');
    const counts = (result.structured as Record<string, unknown>).counts as Record<string, number>;
    expect(counts).toEqual({ mapped: 1, unmapped: 1, not_found: 1 });
    const results = (result.structured as Record<string, unknown>).results as Array<Record<string, unknown>>;
    expect(results.map((entry) => entry.status)).toEqual(['unmapped', 'mapped', 'not_found']);
    expect(result.meta.dataState).toBe('DATA');
  });

  it('本地拒绝：source==target、未知参数、空列表都不发请求', async () => {
    for (const args of [
      { source: 'IWGSC_v1', target: 'IWGSC_v1', gene_ids: ['TraesCS1A02G001400'] },
      { source: 'IWGSC_v1', target: 'IWGSC_v2', gene_ids: [] },
      { source: 'IWGSC_v1', target: 'IWGSC_v2', gene_ids: ['TraesCS1A02G001400'], extra: 1 },
    ]) {
      const { ctx, calls } = contextFrom([]);
      await expect(geneIdConvert.run(args as Record<string, unknown>, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(calls).toHaveLength(0);
    }
  });

  it('本地拒绝：201 个 ID、超 200 字符、含分隔符都零请求', async () => {
    for (const ids of [
      Array.from({ length: 201 }, (_, i) => `TraesCS1A02G${String(i).padStart(7, '0')}`),
      [`${'A'.repeat(201)}`],
      ['TraesCS1A02G001400,TraesCS1A02G001401'],
      ['NA'],
      [' TraesCS1A02G001400'],
    ]) {
      const { ctx, calls } = contextFrom([]);
      await expect(geneIdConvert.run({ source: 'IWGSC_v1', target: 'IWGSC_v2', gene_ids: ids }, ctx))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(calls).toHaveLength(0);
    }
  });

  it('D2=A1-a：完整请求证据超 1536 B 时本地拒绝，并算出本批最多几个、提示拆批', async () => {
    const ids = Array.from({ length: 80 }, (_, i) => `TraesCS1A02G${String(1000000 + i).padStart(7, '0')}`);
    const { ctx, calls } = contextFrom([]);
    const error = await geneIdConvert.run({ source: 'IWGSC_v1', target: 'IWGSC_v2', gene_ids: ids }, ctx)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as Error).message).toContain('超过 1536 字节上限');
    expect((error as Error).message).toMatch(/本批最多 \d+ 个/);
    expect((error as Error).message).toMatch(/拆成约 \d+ 批/);
    expect(calls).toHaveLength(0);
  });

  it('未知 source 只发 meta，不发业务请求，并提示两套命名', async () => {
    const { ctx, calls } = contextFrom([{ payload: metaFixture().payload }]);
    const error = await geneIdConvert.run({ source: 'iwgsc_refseq_v1', target: 'IWGSC_v2', gene_ids: ['TraesCS1A02G001400'] }, ctx)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as Error).message).toContain('不是 WheatPanRef 基因 ID 工具的基因组标识');
    expect((error as Error).message).toContain('iwgsc_refseq_v1');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('GET');
  });

  it('上游 422 按 allow-list 翻译，不写成“源里没有数据”', async () => {
    const raw = fixture('convert-422-invalid-genome.json');
    const { ctx } = contextFrom([
      { payload: metaFixture().payload },
      { status: 422, rawBody: raw.rawBody },
    ]);
    const error = await geneIdConvert.run({ source: 'IWGSC_v1', target: 'IWGSC_v2', gene_ids: ['TraesCS1A02G001400'] }, ctx)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toContain('code=invalid_genome');
    expect((error as Error).message).toContain('不是“源里没有这条数据”');
    expect((error as UpstreamError).meta.dataState).toBeUndefined();
  });

  it('上游 503 不冒充无数据', async () => {
    const { ctx } = contextFrom([{ status: 503, rawBody: '<html>503</html>', contentType: 'text/html' }]);
    const error = await geneIdConvert.run({ source: 'IWGSC_v1', target: 'IWGSC_v2', gene_ids: ['TraesCS1A02G001400'] }, ctx)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toContain('元数据请求失败');
    expect((error as Error).message).toContain('不能把本次结果当作查无数据');
    expect((error as Error).message).not.toContain('NO_DATA_CONFIRMED');
    expect((error as UpstreamError).meta.dataState).toBeUndefined();
  });

  it('回显漂移（结果条数≠请求条数）抛结构错误，不静默截断', async () => {
    const payload = structuredClone(fixture('convert-mixed.json').payload) as { results: unknown[] };
    payload.results = payload.results.slice(0, 1);
    const { ctx } = contextFrom([{ payload: metaFixture().payload }, { payload }]);
    await expect(geneIdConvert.run({
      source: 'WheatPanRef_ID',
      target: 'IWGSC_v1',
      gene_ids: ['TraesCSNP1A01G0000001', 'TraesCSNP1A01G0000003', 'TraesCSNP1A99G9999999'],
    }, ctx)).rejects.toBeInstanceOf(UpstreamShapeError);
  });

  it('meta 与响应 source_sha256 不一致时标 anchor_drift，以响应为准', async () => {
    const meta = structuredClone(metaFixture().payload) as { source_sha256: string };
    meta.source_sha256 = 'f'.repeat(64);
    const { ctx } = contextFrom([
      { payload: meta },
      { payload: fixture('convert-mapped.json').payload },
    ]);
    const result = await geneIdConvert.run({ source: 'IWGSC_v1', target: 'IWGSC_v2', gene_ids: ['TraesCS1A02G001400'] }, ctx);
    const structured = result.structured as Record<string, unknown>;
    expect(structured.anchor_drift).toBe(true);
    expect(result.text).toContain('anchor_drift');
  });
});

describe('wheatpanref_liftover', () => {
  it('mapped：目标区间 + bed 坐标 + manifest_id，且不声称输入覆盖率', async () => {
    const { ctx, calls } = contextFrom([
      { payload: fixture('liftover-meta.json').payload },
      { payload: fixture('liftover-interval-mapped.json').payload },
    ]);
    const result = await liftover.run({
      source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 1_000_000, end: 1_001_000,
    }, ctx);
    expect(result.text).toContain('status：mapped（mappings 1 段）');
    expect(result.text).toContain('manifest_id=a133bada643b266eb5567ed56af9a2c4f1b2fb3dda8b441b8b5d7d7d67d015d2');
    expect(result.text).toContain('不能计算输入覆盖率');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.method).toBe('POST');
    const structured = result.structured as Record<string, unknown>;
    expect((structured.coverage as Record<string, unknown>).known).toBe(false);
    const mapping = (structured.mappings as Array<Record<string, number>>)[0]!;
    expect(mapping).toMatchObject({ start: 995370, end: 996370, bed_start: 995369, bed_end: 996370 });
  });

  it('reverse mapped（wheatpanref → iwgsc_refseq_v1）方向可用', async () => {
    const { ctx } = contextFrom([
      { payload: fixture('liftover-meta.json').payload },
      { payload: fixture('liftover-interval-reverse.json').payload },
    ]);
    const result = await liftover.run({
      source: 'wheatpanref', target: 'iwgsc_refseq_v1', chromosome: 'chr1A', start: 1_000_000, end: 1_001_000,
    }, ctx);
    expect(result.text).toContain('status：mapped');
  });

  it('unmapped：200 正常结果，原因码原样报，不是“目标没有该区间”', async () => {
    const { ctx } = contextFrom([
      { payload: fixture('liftover-meta.json').payload },
      { payload: fixture('liftover-interval-crossmap.json').payload },
    ]);
    const result = await liftover.run({
      source: 'wheatpanref', target: 'iwgsc_refseq_v1', chromosome: 'NCP-chr1A', start: 1, end: 1_000,
    }, ctx);
    expect(result.text).toContain('status：unmapped（unmapped 原因 unmapped_by_crossmap）');
    expect(result.text).toContain('status=unmapped 是 200 正常结果');
    const structured = result.structured as Record<string, unknown>;
    expect(structured.status).toBe('unmapped');
    expect(structured.unmapped).toEqual(['unmapped_by_crossmap']);
  });

  it('1 Mb 区间多段：完整 mappings 进 structuredContent，正文只列表前 N 段', async () => {
    const { ctx } = contextFrom([
      { payload: fixture('liftover-meta.json').payload },
      { payload: fixture('liftover-interval-1mb.json').payload },
    ]);
    const result = await liftover.run({
      source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 1_000_000, end: 1_999_999,
    }, ctx);
    const structured = result.structured as Record<string, unknown>;
    expect((structured.mappings as unknown[]).length).toBe(110);
    expect(result.text).toMatch(/表中仅列前 \d+ 段，共 110 段/);
  });

  it('本地拒绝：source==target、浮点/字符串坐标、end<start、>1 Mb、Mt/Pt 都零请求', async () => {
    const cases: Array<Record<string, unknown>> = [
      { source: 'wheatpanref', target: 'wheatpanref', chromosome: 'chr1A', start: 1, end: 10 },
      { source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 1_000_000.5, end: 1_001_000 },
      { source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: '1000000', end: 1_001_000 },
      { source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 2_000_000, end: 1_000_000 },
      { source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 1, end: 1_000_001 },
      { source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'Mt', start: 1, end: 1_000 },
    ];
    for (const args of cases) {
      const { ctx, calls } = contextFrom([]);
      await expect(liftover.run(args, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(calls).toHaveLength(0);
    }
  });

  it('非法方向：本地先拒 source==target；未知方向只发 meta 并提示两套命名', async () => {
    const first = contextFrom([]);
    await expect(liftover.run({ source: 'wheatpanref', target: 'wheatpanref', chromosome: 'chr1A', start: 1, end: 10 }, first.ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(first.calls).toHaveLength(0);

    const second = contextFrom([{ payload: fixture('liftover-meta.json').payload }]);
    const error = await liftover.run({
      source: 'IWGSC_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 1_000_000, end: 1_001_000,
    }, second.ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as Error).message).toContain('不是 liftover 的组装标识');
    expect(second.calls).toHaveLength(1);
  });

  it('end 超出源染色体长度：只发 meta，本地拒绝，不发业务请求', async () => {
    const { ctx, calls } = contextFrom([{ payload: fixture('liftover-meta.json').payload }]);
    const error = await liftover.run({
      source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 900_000_000, end: 900_001_000,
    }, ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect((error as Error).message).toContain('超过源组装');
    expect(calls).toHaveLength(1);
  });

  it('上游 422 unsupported_direction 翻译成可读原因', async () => {
    const raw = fixture('liftover-422-direction.json');
    const { ctx } = contextFrom([
      { payload: fixture('liftover-meta.json').payload },
      { status: 422, rawBody: raw.rawBody },
    ]);
    const error = await liftover.run({
      source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 1_000_000, end: 1_001_000,
    }, ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as Error).message).toContain('code=unsupported_direction');
    expect((error as UpstreamError).meta.dataState).toBeUndefined();
  });

  it('meta TTL 缓存：同一进程第二次调用不再拉 meta；refresh=true 强制重取', async () => {
    const { ctx, calls } = contextFrom([
      { payload: fixture('liftover-meta.json').payload },
      { payload: fixture('liftover-interval-mapped.json').payload },
      { payload: fixture('liftover-interval-mapped.json').payload },
      { payload: fixture('liftover-meta.json').payload },
      { payload: fixture('liftover-interval-mapped.json').payload },
    ]);
    const args = { source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 1_000_000, end: 1_001_000 };
    await liftover.run(args, ctx);
    const second = await liftover.run(args, ctx);
    expect(calls).toHaveLength(3);
    expect(second.text).toContain('TTL 5 分钟');
    await liftover.run({ ...args, refresh: true }, ctx);
    expect(calls).toHaveLength(5);
  });

  it('mappings 的 bed 坐标与 start/end 不自洽 → 结构错误', async () => {
    const payload = structuredClone(fixture('liftover-interval-mapped.json').payload) as {
      mappings: Array<Record<string, unknown>>;
    };
    payload.mappings[0]!.bed_start = 1;
    const { ctx } = contextFrom([
      { payload: fixture('liftover-meta.json').payload },
      { payload },
    ]);
    await expect(liftover.run({
      source: 'iwgsc_refseq_v1', target: 'wheatpanref', chromosome: 'chr1A', start: 1_000_000, end: 1_001_000,
    }, ctx)).rejects.toBeInstanceOf(UpstreamShapeError);
  });
});
