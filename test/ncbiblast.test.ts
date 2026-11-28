import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamShapeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { createRegistry } from '../src/sources/index.js';
import { manifest } from '../src/sources/ncbiblast/manifest.js';
import { validateProbe } from '../src/sources/ncbiblast/probe.js';
import { tools } from '../src/sources/ncbiblast/tools.js';

/**
 * 离线回放：全部数据来自 `src/sources/ncbiblast/fixtures/`（2026-11-24 本机 curl 直连）。
 * 不联网；fetcher 走真实的响应读取 + 六态分类链，而不是把 payload 塞给工具。
 *
 * BLAST 的 URL API 不是 JSON：`FORMAT_TYPE=Text` 返回的正文也常包在 HTML 里，
 * 所以回放时显式 `bodyKind: 'text'`，与真实 `expectText: true` 路径一致。
 */

interface Fixture {
  capture: { request: string; status: number; contentType: string; sourceBytes: number; sourceSha256: string };
  rawBody: string;
  payload: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(
    readFileSync(`src/sources/ncbiblast/fixtures/${name}.json`, 'utf8'),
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
      bodyKind: 'text',
      contentType: file.capture.contentType,
    });
    return {
      data: file.rawBody,
      url,
      status: file.capture.status,
      durationMs: 11,
      attempts: 1,
      contentType: file.capture.contentType,
      bodyKind: 'text',
      bodyBytes: utf8Bytes(file.rawBody),
      dataState: evidence.state,
      dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

const RID_READY = 'G9SNMXRK016';
const RID_WAITING = 'G9SZY7M9016';
const RID_UNKNOWN = 'NCBIBLASTPROBE';

const SUBMIT_ROUTE: Route = { match: (url) => url.includes('CMD=Put'), fixture: 'submit-blastn-corent' };
const STATUS_READY_ROUTE: Route = {
  match: (url) => url.includes('FORMAT_OBJECT=SearchInfo') && url.includes(`RID=${RID_READY}`),
  fixture: 'status-ready',
};
const STATUS_WAITING_ROUTE: Route = {
  match: (url) => url.includes('FORMAT_OBJECT=SearchInfo') && url.includes(`RID=${RID_WAITING}`),
  fixture: 'status-waiting',
};
const STATUS_UNKNOWN_ROUTE: Route = {
  match: (url) => url.includes('FORMAT_OBJECT=SearchInfo') && url.includes(`RID=${RID_UNKNOWN}`),
  fixture: 'status-unknown',
};
const RESULTS_READY_ROUTE: Route = {
  match: (url) => url.includes('FORMAT_TYPE=Text') && url.includes(`RID=${RID_READY}`),
  fixture: 'results-blastn-ready',
};
const RESULTS_WAITING_ROUTE: Route = {
  match: (url) => url.includes('FORMAT_TYPE=Text') && url.includes(`RID=${RID_WAITING}`),
  fixture: 'results-waiting',
};

/** 合成响应：只用于 fixture 里没有的分支（0 命中 / 结构漂移），不是冒充采集件。 */
function synthetic(text: string, contentType = 'text/html'): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const evidence = classifyResponse({ url, status: 200, body: text, bodyKind: 'text', contentType });
    return {
      data: text, url, status: 200, durationMs: 5, attempts: 1, contentType,
      bodyKind: 'text', bodyBytes: utf8Bytes(text), dataState: evidence.state, dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

describe('NCBI BLAST 注册、manifest 与 probe', () => {
  it('默认注册表 32 源 117 工具，ncbiblast 有且只有 3 个工具', () => {
    const registry = createRegistry();
    expect(registry.listSources().map((bundle) => bundle.manifest.id)).toContain('ncbiblast');
    expect(registry.listSources()).toHaveLength(32);
    expect(registry.listTools()).toHaveLength(117);
    const names = registry.listTools().map((entry) => entry.name).filter((name) => name.startsWith('ncbiblast_'));
    expect(names.sort()).toEqual(['ncbiblast_results', 'ncbiblast_status', 'ncbiblast_submit']);
  });

  it('manifest：T1、Blast.cgi、无鉴权、B 档、默认只搜植物、探活不消耗配额', () => {
    expect(manifest.id).toBe('ncbiblast');
    expect(manifest.tier).toBe('T1');
    expect(manifest.apiBase).toBe('https://blast.ncbi.nlm.nih.gov/Blast.cgi');
    expect(manifest.docs).toBe('https://blast.ncbi.nlm.nih.gov/doc/blast-help/urlapi.html');
    expect(manifest.auth).toBe('none');
    expect(manifest.probe.expect).toBe('any');
    expect(manifest.probe.path).toContain('FORMAT_OBJECT=SearchInfo');
    expect(manifest.probe.path).toContain('NCBIBLASTPROBE');
    expect(manifest.services).toEqual(['homology']);
    expect(manifest.species).toEqual([]);
    const caveats = (manifest.caveats ?? []).join('\n');
    for (const phrase of ['默认只搜植物', '相似性 ≠ 同源判定', 'once a minute', '100 次/24 小时', 'AMBIGUOUS_NO_DATA', 'ENTREZ_QUERY']) {
      expect(caveats, phrase).toContain(phrase);
    }
  });

  it('三个工具都以 ncbiblast_ 开头，parameters 是 object 且禁止额外参数', () => {
    expect(tools.map((tool) => tool.name)).toEqual(['ncbiblast_submit', 'ncbiblast_status', 'ncbiblast_results']);
    for (const tool of tools) {
      expect(tool.name.startsWith('ncbiblast_')).toBe(true);
      expect(tool.name.length).toBeLessThanOrEqual(43);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(80);
    }
  });

  it('probe 只核身份：UNKNOWN 正例通过；空/无 Status/未知 Status/缺 BLAST 标识失败', () => {
    expect(() => validateProbe(fixture('status-unknown').rawBody)).not.toThrow();
    expect(() => validateProbe(fixture('status-ready').rawBody)).not.toThrow();
    expect(() => validateProbe('')).toThrow(/不是文本|没有 Status/);
    expect(() => validateProbe({})).toThrow(/不是文本/);
    expect(() => validateProbe('hello')).toThrow(/Status/);
    expect(() => validateProbe('Status=WEIRD')).toThrow(/Status/);
    expect(() => validateProbe('Status=READY')).toThrow(/Blast\.cgi/);
  });

  it('三个工具的成功输出都 ≤ 4096 UTF-8 字节', async () => {
    const calls: Array<[string, Record<string, unknown>, Route[]]> = [
      ['ncbiblast_submit', { query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG' }, [SUBMIT_ROUTE]],
      ['ncbiblast_status', { rid: RID_READY }, [STATUS_READY_ROUTE]],
      ['ncbiblast_results', { rid: RID_READY, max_hits: 10 }, [RESULTS_READY_ROUTE]],
    ];
    for (const [name, args, routes] of calls) {
      const { ctx } = replay(routes);
      const result = await invokeTool(def(name), args, { http: ctx.http });
      expect(utf8Bytes(result.text), name).toBeLessThanOrEqual(4096);
    }
  });
});

describe('ncbiblast_submit：异步提交', () => {
  it('默认 blastn/core_nt/植物 taxid：URL 参数正确，回执给 RID/RTOE', async () => {
    const { ctx, urls } = replay([SUBMIT_ROUTE]);
    const result = await invokeTool(
      def('ncbiblast_submit'),
      { query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG' },
      { http: ctx.http },
    );
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('CMD=Put');
    expect(urls[0]).toContain('PROGRAM=blastn');
    expect(urls[0]).toContain('DATABASE=core_nt');
    expect(urls[0]).toContain('ENTREZ_QUERY=txid33090[ORGN]');
    expect(urls[0]).toContain('HITLIST_SIZE=10');
    expect(urls[0]).toContain('FORMAT_TYPE=Text');
    expect(urls[0]).toContain('tool=plantomics');
    expect(result.text).toContain('RID：G9SNMXRK016');
    expect(result.text).toContain('RTOE=30');
    expect(result.text).toContain('60 秒');
    expect(result.raw).toMatchObject({ rid: RID_READY, program: 'blastn', database: 'core_nt', taxid: 33090 });
  });

  it('taxid=0 取消过滤；blastp 显式 swissprot 被接受；默认库按程序切换', async () => {
    const { ctx, urls } = replay([SUBMIT_ROUTE]);
    await invokeTool(
      def('ncbiblast_submit'),
      { program: 'blastp', database: 'swissprot', query: 'MAEADDIQPIVCDNGTGMVKAGFAGDDAPRAVFPSVVGRPRHHGVMVGMNQKDAYVGDEAQ', taxid: 0 },
      { http: ctx.http },
    );
    expect(urls[0]).toContain('PROGRAM=blastp');
    expect(urls[0]).toContain('DATABASE=swissprot');
    expect(urls[0]).not.toContain('ENTREZ_QUERY');

    const second = replay([SUBMIT_ROUTE]);
    await invokeTool(
      def('ncbiblast_submit'),
      { program: 'blastp', query: 'MAEADDIQPIVCDNGTGMVKAGFAGDDAPRAVFPSVVGRPRHHGVMVGMNQKDAYVGDEAQ' },
      { http: second.ctx.http },
    );
    expect(second.urls[0]).toContain('DATABASE=nr');
  });

  it('FASTA 单条、accession 都被接受；多条 FASTA/短序列/超长/坏字符/库与程序不匹配在联网前拒绝', async () => {
    const { ctx } = replay([SUBMIT_ROUTE]);
    const fasta = '>act2\nATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG\n';
    const accession = await invokeTool(def('ncbiblast_submit'), { query: 'NM_112764.4' }, { http: ctx.http });
    expect(accession.text).toContain('accession NM_112764.4');
    const fastaResult = await invokeTool(def('ncbiblast_submit'), { query: fasta }, { http: ctx.http });
    expect(fastaResult.text).toContain('60 残基');

    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ query: '>a\nATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG\n>b\nATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG' }, /一次只能提交一条/],
      [{ query: 'ATGG' }, /少于 10/],
      [{ query: 'A'.repeat(1001) }, /超过 1000/],
      [{ query: 'ATGGCTGAG1' }, /不允许的字符/],
      [{ program: 'blastn', database: 'swissprot', query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG' }, /不适用于 blastn/],
      [{ program: 'blastn', database: 'bogus', query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG' }, /只接受/],
      [{ query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG', taxid: -1 }, /taxid/],
      [{ query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG', evalue: 0 }, /evalue/],
      [{ query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG', hitlist_size: 51 }, /hitlist_size/],
      [{ query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG', unknown: 1 }, /未知参数/],
    ];
    for (const [args, pattern] of bad) {
      const one = replay([SUBMIT_ROUTE]);
      await expect(invokeTool(def('ncbiblast_submit'), args, { http: one.ctx.http })).rejects.toThrow(pattern);
      expect(one.urls, JSON.stringify(args)).toHaveLength(0);
    }
  });

  it('1000 残基是上限且完整 GET 请求仍在共享层 1536 字节预算内', async () => {
    const { ctx, urls } = replay([SUBMIT_ROUTE]);
    await invokeTool(def('ncbiblast_submit'), { query: 'A'.repeat(1000) }, { http: ctx.http });
    const request = `GET ${urls[0]}`;
    expect(utf8Bytes(request)).toBeLessThanOrEqual(1536);
  });

  it('上游回执里没有 RID → 结构漂移，不写成提交成功', async () => {
    const { ctx } = synthetic('<html><strong>Job submitted.</strong> but no rid</html>');
    await expect(invokeTool(def('ncbiblast_submit'), { query: 'ATGGCTGAGGCTGATGATATTCAACCAATCGTGTGTGACAATGGTACCGGTATGGTGAAG' }, { http: ctx.http }))
      .rejects.toThrow(UpstreamShapeError);
  });
});

describe('ncbiblast_status：一次调用只查一次', () => {
  it('READY + ThereAreHits=yes：给下一步，不自动取结果', async () => {
    const { ctx, urls } = replay([STATUS_READY_ROUTE]);
    const result = await invokeTool(def('ncbiblast_status'), { rid: RID_READY }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('FORMAT_OBJECT=SearchInfo');
    expect(result.text).toContain('Status=READY');
    expect(result.text).toContain('ThereAreHits=yes');
    expect(result.text).toContain('ncbiblast_results');
    expect(result.raw).toMatchObject({ rid: RID_READY, status: 'READY', there_are_hits: true });
  });

  it('WAITING：允许没有 RTOE，要求 ≥60 秒后再查；不伪造命中数', async () => {
    const { ctx } = replay([STATUS_WAITING_ROUTE]);
    const result = await invokeTool(def('ncbiblast_status'), { rid: RID_WAITING }, { http: ctx.http });
    expect(result.text).toContain('Status=WAITING');
    expect(result.text).toContain('至少 60 秒');
    expect(result.text).not.toContain('ThereAreHits=yes');
    expect(result.raw).toMatchObject({ rid: RID_WAITING, status: 'WAITING', rtoe: null });
  });

  it('UNKNOWN：RID 过期/写错不是「没有命中」，按 AMBIGUOUS_NO_DATA', async () => {
    const { ctx } = replay([STATUS_UNKNOWN_ROUTE]);
    const result = await invokeTool(def('ncbiblast_status'), { rid: RID_UNKNOWN }, { http: ctx.http });
    expect(result.text).toContain('Status=UNKNOWN');
    expect(result.text).toContain('不是「没有命中」');
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('非法 RID 在联网前拒绝', async () => {
    const { ctx, urls } = replay([STATUS_READY_ROUTE]);
    for (const rid of ['', 'abc', 'G9SNMXRK016!', 'x'.repeat(25)]) {
      await expect(invokeTool(def('ncbiblast_status'), { rid }, { http: ctx.http })).rejects.toThrow(InvalidArgumentError);
    }
    expect(urls).toHaveLength(0);
  });
});

describe('ncbiblast_results：READY 才解析命中表', () => {
  it('READY：解析 10 条拟南芥 ACT2 命中，保留 bits/E 值/一致性', async () => {
    const { ctx, urls } = replay([RESULTS_READY_ROUTE]);
    const result = await invokeTool(def('ncbiblast_results'), { rid: RID_READY, max_hits: 10 }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('FORMAT_TYPE=Text');
    expect(urls[0]).toContain('DESCRIPTIONS=10');
    expect(result.text).toContain('NM_001338359.1');
    expect(result.text).toContain('542');
    expect(result.text).toContain('7e-153');
    expect(result.text).toContain('100%');
    const raw = result.raw as { hits: Array<Record<string, unknown>>; database: string; program: string };
    expect(raw.hits).toHaveLength(10);
    expect(raw.hits[0]).toMatchObject({
      accession: 'NM_001338359.1',
      bitscore: 542,
      evalue: '7e-153',
      identity: 100,
    });
    expect(raw.database).toContain('Core nucleotide BLAST database');
    expect(raw.program).toContain('BLASTN 2.17.0+');
  });

  it('WAITING：只回状态，不把未完成写成 0 命中', async () => {
    const { ctx } = replay([RESULTS_WAITING_ROUTE]);
    const result = await invokeTool(def('ncbiblast_results'), { rid: RID_WAITING }, { http: ctx.http });
    expect(result.text).toContain('Status=WAITING');
    expect(result.text).toContain('没有取到命中表');
    expect(result.text).not.toContain('0 条显著命中');
    expect(result.raw).toMatchObject({ returned: 0, hits: [] });
  });

  it('上游明确 No hits found → 0 条显著命中（NO_DATA_SENTINEL），不写「不存在」', async () => {
    const text = [
      '<p><!--', 'QBlastInfoBegin', '\tStatus=READY', 'QBlastInfoEnd', '--><p>',
      '<PRE>', 'BLASTN 2.17.0+', 'RID: G9SNMXRK016',
      'Database: Core nucleotide BLAST database',
      '           133,279,179 sequences; 1,097,069,599,176 total letters',
      '', 'No hits found', '', '</PRE>',
    ].join('\n');
    const { ctx } = synthetic(text);
    const result = await invokeTool(def('ncbiblast_results'), { rid: RID_READY }, { http: ctx.http });
    expect(result.text).toContain('0 条显著命中');
    expect(result.text).toContain('不能外推成');
    expect(result.meta.dataState).toBe('NO_DATA_SENTINEL');
    expect(result.raw).toMatchObject({ no_hits: true, returned: 0, hits: [] });
  });

  it('READY 但既无命中表也无 No hits found → 结构漂移，不当成 0 命中', async () => {
    const text = '<p><!--\nQBlastInfoBegin\n\tStatus=READY\nQBlastInfoEnd\n--><p><PRE>BLASTN 2.17.0+\n</PRE>';
    const { ctx } = synthetic(text);
    await expect(invokeTool(def('ncbiblast_results'), { rid: RID_READY }, { http: ctx.http }))
      .rejects.toThrow(UpstreamShapeError);
  });

  it('未知参数/非法 max_hits 在联网前拒绝', async () => {
    const { ctx, urls } = replay([RESULTS_READY_ROUTE]);
    await expect(invokeTool(def('ncbiblast_results'), { rid: RID_READY, max_hits: 51 }, { http: ctx.http }))
      .rejects.toThrow(InvalidArgumentError);
    await expect(invokeTool(def('ncbiblast_results'), { rid: RID_READY, limit: 5 }, { http: ctx.http }))
      .rejects.toThrow(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});
