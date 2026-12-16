import { describe, expect, it, vi } from 'vitest';
import { InvalidArgumentError, UpstreamError, UpstreamShapeError, describeError } from '../src/core/errors.js';
import { provenance, utf8Bytes } from '../src/core/format.js';
import {
  fetchPrepared,
  finishResult,
  MAX_RENDER_BYTES_CAP,
  MAX_REQUEST_BYTES,
  MIN_RENDER_BYTES,
  prepareRequest,
  resolveBodyBudget,
  resolveMaxBytes,
  withRequestEvidence,
} from '../src/core/request.js';
import { invokeTool } from '../src/core/invoke.js';
import type { Fetcher, ToolDefinition } from '../src/core/types.js';

const url = 'https://example.org/a?q=x';
const prepared = () => prepareRequest({ url, sourceName: '源', presentation: { top: 8 } });
const response = () => ({ data: {}, url, status: 200, durationMs: 3, attempts: 1 });

describe('完整请求预算', () => {
  it('300字符以上的请求在provenance中保持原样', () => {
    const request = `GET https://example.org/?q=${'a'.repeat(700)}`;
    expect(provenance({ sourceName: 'S', request, status: 200, durationMs: 0 })).toContain(request);
  });
  it('按最终URL编码字节预检，不按原始中文字符数', () => {
    const u = new URL(url); u.searchParams.set('q', '中'.repeat(200));
    expect(() => prepareRequest({ url: u.href, sourceName: 'S' })).toThrow(InvalidArgumentError);
  });
  it('精确边界可过，多1字节失败', () => {
    const prefix = 'GET https://example.org/?q=';
    const u = `https://example.org/?q=${'a'.repeat(MAX_REQUEST_BYTES - utf8Bytes(prefix))}`;
    expect(utf8Bytes(prepareRequest({ url: u, sourceName: 'S' }).request)).toBe(MAX_REQUEST_BYTES);
    expect(() => prepareRequest({ url: u + 'a', sourceName: 'S' })).toThrow(/尚未联网/);
  });
  it('本地呈现参数也完整计预算，不静默丢掉', () => {
    const p = prepareRequest({ url, sourceName: 'S', presentation: { keyword: '中文', top: 30 } });
    expect(p.request).toContain('"keyword":"中文"');
    expect(p.request).toContain('"top":30');
    expect(Object.isFrozen(p)).toBe(true);
    expect(() => prepareRequest({ url, sourceName: 'S', presentation: { q: '文'.repeat(600) } })).toThrow();
  });
  it('拒绝URL凭据及fragment，不能把秘密或未发送片段写入证据', () => {
    expect(() => prepareRequest({ url: 'https://u:p@example.org/', sourceName: 'S' })).toThrow();
    expect(() => prepareRequest({ url: url + '#x', sourceName: 'S' })).toThrow();
  });
  it('完整错误证据可见，不把HTML响应正文带进模型', async () => {
    const http = vi.fn(async () => { throw new UpstreamError('HTML兜底', { url, status: 404,
      contentType: 'text/html', bodySnippet: '<html>private</html>' }); });
    const p = prepared();
    try { await fetchPrepared({ http: http as Fetcher }, p); throw new Error('should fail'); }
    catch (e) {
      const shown = describeError(e);
      expect(shown).toContain(p.request); expect(shown).toContain('text/html');
      expect(shown).not.toContain('<html>');
    }
  });
  it('正文可截，完整尾注与本地参数不可截，总字节<=4096', () => {
    const p = prepared();
    const out = finishResult({ body: '中'.repeat(5000), res: response(), prepared: p, sourceId: 's', extra: '版本未知' });
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect(out.text).toContain(p.request); expect(out.meta.request).toBe(p.request);
    expect(out.text).toContain('已按 4 KB 上限截断');
  });
  it('异常版本元数据明确失败，不删版本或请求凑预算', () => {
    expect(() => finishResult({ body: 'ok', res: response(), prepared: prepared(), sourceId: 's',
      extra: '文'.repeat(1000) })).toThrow(/出处超过/);
  });
  it('响应URL与预检不一致明确失败', () => {
    expect(() => finishResult({ body: 'x', res: { ...response(), url: url + 'y' },
      prepared: prepared(), sourceId: 's' })).toThrow(/不一致/);
  });
  it('短尾注下不再被 1408 B 死锁：默认 4 KB 可放 ~2.8 KB 正文且总字节<=4096', () => {
    const p = prepared();
    const body = 'a'.repeat(2800);
    const out = finishResult({ body, res: response(), prepared: p, sourceId: 's' });
    expect(out.text).toContain(body);
    expect(out.text).not.toContain('上限截断');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect(resolveBodyBudget(300, 4096)).toBeGreaterThan(3000);
  });
  it('扩展 maxBytes（如 16 KB）放行中等正文并在超限时标出实际上限；非法 maxBytes 拒绝', () => {
    const p = prepared();
    const medium = 'm'.repeat(10_000);
    const ok = finishResult({ body: medium, res: response(), prepared: p, sourceId: 's', maxBytes: 16384 });
    expect(ok.text).toContain(medium);
    expect(ok.text).not.toContain('上限截断');
    expect(utf8Bytes(ok.text)).toBeLessThanOrEqual(16384);

    const clipped = finishResult({ body: 'b'.repeat(20_000), res: response(), prepared: p, sourceId: 's', maxBytes: 16384 });
    expect(utf8Bytes(clipped.text)).toBeLessThanOrEqual(16384);
    expect(clipped.text).toContain('已按 16 KB 上限截断');
    expect(clipped.text).toContain(p.request);

    expect(() => resolveMaxBytes(MIN_RENDER_BYTES - 1)).toThrow(InvalidArgumentError);
    expect(() => resolveMaxBytes(MAX_RENDER_BYTES_CAP + 1)).toThrow(InvalidArgumentError);
    expect(() => resolveMaxBytes(4096.5)).toThrow(InvalidArgumentError);
  });
});

describe('取数后结构错误证据', () => {
  it('完整边界保留同一错误实例和UpstreamShapeError类型', async () => {
    const p = prepared();
    const failure = new UpstreamShapeError('模拟字段漂移', { url });
    const http = (async () => response()) as Fetcher;
    await expect(withRequestEvidence({ http }, async scoped => {
      await fetchPrepared(scoped, p); throw failure;
    })).rejects.toBe(failure);
    expect(failure).toBeInstanceOf(UpstreamShapeError);
    expect(failure.meta.request).toBe(p.request);
    expect(describeError(failure)).toContain('"top":8');
  });
  it('并发复用调用方ctx时两份呈现参数不串用', async () => {
    const ctx = { http: (async () => response()) as Fetcher };
    const run = (top: number) => withRequestEvidence(ctx, async scoped => {
      const p = prepareRequest({ url, sourceName: 'S', presentation: { top } });
      await fetchPrepared(scoped, p);
      await Promise.resolve();
      throw new UpstreamShapeError('模拟并发漂移', { url });
    });
    const outcomes = await Promise.allSettled([run(3), run(19)]);
    outcomes.forEach((outcome, i) => {
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(outcome.reason.meta.request).toContain(`"top":${i === 0 ? 3 : 19}`);
      }
    });
  });
  it('未取数的参数错误不附旧证据，异URL错误不错误归因', async () => {
    const ctx = { http: (async () => response()) as Fetcher };
    const unrelated = new UpstreamShapeError('其他URL', { url: url + 'other' });
    await expect(withRequestEvidence(ctx, async scoped => {
      await fetchPrepared(scoped, prepared()); throw unrelated;
    })).rejects.toBe(unrelated);
    expect(unrelated.meta.request).toBeUndefined();
    const noRequest = new UpstreamShapeError('无请求', { url });
    await expect(withRequestEvidence(ctx, async () => { throw noRequest; })).rejects.toBe(noRequest);
    expect(noRequest.meta.request).toBeUndefined();
  });
});

describe('POST 出口（G7）', () => {
  const goUrl = 'https://wheatomics.sdau.edu.cn/api/go';

  it('GET 请求证据逐字不变（仍以 GET 开头，且不带 body）', () => {
    const p = prepared();
    expect(p.method).toBe('GET');
    expect(p.body).toBeUndefined();
    expect(p.request).toBe(`GET ${url}；呈现参数={"top":8}`);
  });

  it('POST 只对显式声明的端点开放；未登记端点在联网前拒绝', () => {
    expect(() => prepareRequest({
      url: 'https://example.org/post', sourceName: 'S', method: 'POST', jsonBody: { a: 1 },
    })).toThrow(/未登记为 POST 出口/);
    expect(() => prepareRequest({
      url: goUrl, sourceName: 'S', method: 'POST', jsonBody: { genes: ['x'] },
    })).not.toThrow();
  });

  it('POST body 只序列化一次，请求证据同时含方法与 body', () => {
    const p = prepareRequest({
      url: goUrl, sourceName: 'S', method: 'POST',
      jsonBody: { genes: ['TraesCS1A02G045300.1'], padj_threshold: 0.05 },
      presentation: { mode: 'go' },
    });
    expect(p.method).toBe('POST');
    expect(p.body).toBe('{"genes":["TraesCS1A02G045300.1"],"padj_threshold":0.05}');
    expect(p.request).toBe(`POST ${goUrl}；呈现参数={"mode":"go"}；body=${p.body}`);
    expect(Object.isFrozen(p)).toBe(true);
  });

  it('GET 带 body、POST 缺 body 都被拒绝', () => {
    expect(() => prepareRequest({ url, sourceName: 'S', jsonBody: { a: 1 } })).toThrow(/GET 请求不能携带请求体/);
    expect(() => prepareRequest({ url: goUrl, sourceName: 'S', method: 'POST' })).toThrow(/必须提供 jsonBody/);
  });

  it('POST body 也计入完整请求预算，超限在联网前拒绝', () => {
    expect(() => prepareRequest({
      url: goUrl, sourceName: 'S', method: 'POST', jsonBody: { genes: ['a'.repeat(2_000)] },
    })).toThrow(/超过 1536 字节上限/);
  });

  it('fetchPrepared 把 method/body/超时选项交给共享层，并保留同一份请求证据', async () => {
    const seen: Array<{ url: string; opts: unknown }> = [];
    const http = (async (u: string, opts: unknown) => {
      seen.push({ url: u, opts });
      return { data: {}, url: u, status: 200, durationMs: 1, attempts: 1 };
    }) as Fetcher;
    const p = prepareRequest({
      url: goUrl, sourceName: 'S', method: 'POST', jsonBody: { genes: ['x'] },
    });
    await fetchPrepared({ http }, p, { timeoutMs: 45_000, retries: 0, maxTotalMs: 50_000 });
    expect(seen[0].url).toBe(goUrl);
    expect(seen[0].opts).toMatchObject({
      method: 'POST', body: '{"genes":["x"]}', timeoutMs: 45_000, retries: 0, maxTotalMs: 50_000,
    });
  });

  it('POST 错误经共享层保留完整请求证据', async () => {
    const p = prepareRequest({ url: goUrl, sourceName: 'S', method: 'POST', jsonBody: { genes: ['x'] } });
    const http = (async () => {
      throw new UpstreamError('上游返回 HTTP 500', { url: goUrl, status: 500, attempts: 1 });
    }) as Fetcher;
    try {
      await fetchPrepared({ http }, p);
      throw new Error('should fail');
    } catch (error) {
      expect(describeError(error)).toContain(p.request);
      expect((error as UpstreamError).meta.status).toBe(500);
    }
  });
});

describe('调用作用域内的预算', () => {
  const tool: ToolDefinition = {
    name: 'test_budget', description: '预算回放',
    parameters: { type: 'object', properties: {} },
    async run(args) {
      await new Promise(resolve => setTimeout(resolve, 1));
      if (args.nested) return invokeTool(tool, { explicit: true }, { maxBytes: 16384 });
      return finishResult({ body: '数'.repeat(3000), sourceId: 'demo', prepared: prepared(),
        res: response(), maxBytes: args.explicit ? 16384 : undefined });
    },
  };

  it('并发、嵌套和显式预算彼此隔离，旧工具不传 maxBytes 也保留尾注', async () => {
    const results = await Promise.all([
      invokeTool(tool, {}, { maxBytes: 3000 }),
      invokeTool(tool, {}, { maxBytes: 16384 }),
      invokeTool(tool, { nested: true }, { maxBytes: 3200 }),
    ]);
    for (const [i, limit] of [3000, 16384, 3200].entries()) {
      const text = results[i]!.text;
      expect(utf8Bytes(text)).toBeLessThanOrEqual(limit);
      expect(text).toContain(prepared().request);
      if (limit === 16384) expect(text).toContain('数'.repeat(3000));
      else expect(text).toContain(String(limit) + ' B 上限截断');
    }
    expect((await invokeTool(tool, {})).text).toContain('4 KB 上限截断');
    await expect(invokeTool(tool, {}, { maxBytes: 1 })).rejects.toThrow(/maxBytes/);
  });
});
