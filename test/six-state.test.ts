import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { describeError, InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { createFetcher } from '../src/core/http.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse, classifyTransportFailure } from '../src/core/state.js';
import type { DataState } from '../src/core/state.js';
import { tools as grameneTools } from '../src/sources/gramene/tools.js';
import { tools as wheatomicsTools } from '../src/sources/wheatomics/tools.js';

/**
 * 六态单测：每个态至少 1 条用例，body 全部来自 `test/fixtures/six-state/`
 * 的真实响应原体（复制自 `analysis/source-failure-modes-2026-11-14/raw/`）。
 * 不手搓假响应；唯一没有 fixture 的是 PARAM_ERROR —— 它的定义就是「不发请求」。
 */
const read = (name: string): string => readFileSync(new URL(`./fixtures/six-state/${name}`, import.meta.url)).toString('utf8');

interface Case {
  name: string;
  url: string;
  status: number;
  fixture: string;
  expected: DataState;
}

const CASES: readonly Case[] = [
  { name: 'DATA：WheatOmics 详情正常记录', url: 'https://wheatomics.sdau.edu.cn/api/genes/detail/TraesCS5A02G391700', status: 200, fixture: 'data-wheatomics-detail.bin', expected: 'DATA' },
  { name: 'NO_DATA_CONFIRMED：UniProt documented "Resource not found"', url: 'https://rest.uniprot.org/uniprotkb/A0A0A0A0A0?format=json', status: 404, fixture: 'confirmed-uniprot-entry.bin', expected: 'NO_DATA_CONFIRMED' },
  { name: 'NO_DATA_CONFIRMED：STRING documented Error="not found"', url: 'https://string-db.org/api/json/interaction_partners?identifiers=3702.AT9G99999&species=3702', status: 404, fixture: 'confirmed-string-partners.bin', expected: 'NO_DATA_CONFIRMED' },
  { name: 'NO_DATA_SENTINEL：GWH 全 null 记录', url: 'https://ngdc.cncb.ac.cn/gwh/api/public/genome/999999999', status: 200, fixture: 'sentinel-gwh-assembly-all-null.bin', expected: 'NO_DATA_SENTINEL' },
  { name: 'NO_DATA_SENTINEL：ICG 业务码 code=300 + result=null', url: 'https://ngdc.cncb.ac.cn/icg/api/json/species/ICG999999', status: 200, fixture: 'sentinel-icg-species-code.bin', expected: 'NO_DATA_SENTINEL' },
  { name: 'NO_DATA_SENTINEL：WheatOmics success:true 且 total=0', url: 'https://wheatomics.sdau.edu.cn/api/genes/known/search?searchid=TraesCS5A02G999999', status: 200, fixture: 'sentinel-wheatomics-total-zero.bin', expected: 'NO_DATA_SENTINEL' },
  { name: 'AMBIGUOUS_NO_DATA：IC4R HTTP 200 + 0 字节', url: 'https://ngdc.cncb.ac.cn/ic4r/api/json/gene/IC4R-OSJ01G999999', status: 200, fixture: 'ambiguous-ic4r-gene-zero-bytes.bin', expected: 'AMBIGUOUS_NO_DATA' },
  { name: 'AMBIGUOUS_NO_DATA：Gramene HTTP 200 + 空数组', url: 'https://data.gramene.org/v69/genes?idList=NOT_A_REAL_ID', status: 200, fixture: 'ambiguous-gramene-empty-array.bin', expected: 'AMBIGUOUS_NO_DATA' },
  { name: 'AMBIGUOUS_NO_DATA：SCOD HTTP 200 + 空分页信封', url: 'https://ngdc.cncb.ac.cn/scod/api/gene/gene_list?genomeId=1&chrom=Chr1A&posStart=1&posEnd=100', status: 200, fixture: 'ambiguous-scod-empty-page.bin', expected: 'AMBIGUOUS_NO_DATA' },
  { name: 'AMBIGUOUS_NO_DATA：404 未命中哨兵（GWH HTML）', url: 'https://ngdc.cncb.ac.cn/gwh/api/public/genome/', status: 404, fixture: 'ambiguous-unmatched-404-html.bin', expected: 'AMBIGUOUS_NO_DATA' },
  { name: 'AMBIGUOUS_NO_DATA：WheatOmics 404 "Not Found" 不是 not-found 哨兵', url: 'https://wheatomics.sdau.edu.cn/api/genes/detail/', status: 404, fixture: 'ambiguous-wheatomics-not-found.bin', expected: 'AMBIGUOUS_NO_DATA' },
  { name: 'AMBIGUOUS_NO_DATA：UniProt Spring 404 信封不是 "Resource not found"', url: 'https://rest.uniprot.org/uniprotkb/', status: 404, fixture: 'ambiguous-uniprot-spring-404.bin', expected: 'AMBIGUOUS_NO_DATA' },
  { name: 'UPSTREAM_UNREACHABLE：Strawberry 502 网关错误', url: 'https://sci.hainanu.edu.cn/strawberry/api/v1/genes/search?geneId=NOT_A_REAL_GENE_164', status: 502, fixture: 'unreachable-strawberry-502.bin', expected: 'UPSTREAM_UNREACHABLE' },
];

const byName = (name: string) => {
  const tool = [...wheatomicsTools, ...grameneTools].find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`找不到工具 ${name}`);
  return tool;
};

/** 用真实 fetch 语义（Response）回放 fixture；retries=0，避免 502 用例白等退避。 */
function replay(fixture: string, status: number) {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(read(fixture), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  return { http: createFetcher({ retries: 0 }, fetchImpl), calls };
}

describe('六态分类：每个态至少一条真实响应用例', () => {
  it.each(CASES)('$name → $expected', ({ url, status, fixture, expected }) => {
    const evidence = classifyResponse({ url, status, body: read(fixture) });
    expect(evidence.state).toBe(expected);
    expect(evidence.bodyBytes).toBe(Buffer.byteLength(read(fixture), 'utf8'));
    expect(evidence.bodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('PARAM_ERROR：必填参数缺失时本地拒绝，fetcher 一次都没被调用', async () => {
    const { http, calls } = replay('data-wheatomics-detail.bin', 200);
    const tool = byName('wheatomics_gene_detail');
    let caught: unknown;
    try {
      await invokeTool(tool, {}, { http });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InvalidArgumentError);
    expect((caught as InvalidArgumentError).dataState).toBe('PARAM_ERROR');
    expect(describeError(caught)).toContain('data_state=PARAM_ERROR');
    expect(calls).toHaveLength(0);
  });

  it('UPSTREAM_UNREACHABLE：传输失败（没有 HTTP 响应）也归此态', () => {
    expect(classifyTransportFailure({ url: 'https://example.invalid/x', message: '上游请求超时' }).state)
      .toBe('UPSTREAM_UNREACHABLE');
  });
});

describe('六态与返回体：data_state 必须出现在正文尾注里', () => {
  it('成功返回 DATA：尾注带 data_state/bytes/body_sha256', async () => {
    const { http } = replay('data-wheatomics-detail.bin', 200);
    const result = await invokeTool(byName('wheatomics_gene_detail'), { gene_id: 'TraesCS5A02G391700' }, { http });
    expect(result.meta.dataState).toBe('DATA');
    expect(result.text).toContain('data_state=DATA');
    expect(result.text).toContain('bytes=2430');
    expect(result.text).toMatch(/body_sha256=[0-9a-f]{64}/);
    // 判定证据也要能被程序化读取（不只模型可见文本）
    expect(result.meta.dataStateEvidence?.bodyBytes).toBe(2430);
    expect(result.meta.dataStateEvidence?.bodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('成功返回 AMBIGUOUS_NO_DATA：空数组不带「不存在」结论', async () => {
    const { http } = replay('ambiguous-gramene-empty-array.bin', 200);
    const result = await invokeTool(byName('gramene_gene'), { ids: 'NOT_A_REAL_ID' }, { http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('data_state=AMBIGUOUS_NO_DATA');
    expect(result.text).not.toContain('data_state=NO_DATA_CONFIRMED');
  });

  it('成功返回 NO_DATA_SENTINEL：业务 0 条是「本次无记录」，不是「不存在」', async () => {
    const { http } = replay('sentinel-wheatomics-total-zero.bin', 200);
    const result = await invokeTool(byName('wheatomics_search_known_genes'), { searchid: 'TraesCS5A02G999999' }, { http });
    expect(result.meta.dataState).toBe('NO_DATA_SENTINEL');
    expect(result.meta.dataStateEvidence?.sentinel).toContain('total=0');
  });

  it('错误返回也带 data_state：404 未命中哨兵 → AMBIGUOUS，不是 CONFIRMED', async () => {
    const { http } = replay('ambiguous-wheatomics-not-found.bin', 404);
    let caught: unknown;
    try {
      await invokeTool(byName('wheatomics_gene_detail'), { gene_id: 'TraesCS5A02G391700' }, { http });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    expect((caught as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(describeError(caught)).toContain('data_state=AMBIGUOUS_NO_DATA');
  });
});

describe('铁律：AMBIGUOUS_NO_DATA 不许降级成 NO_DATA_CONFIRMED', () => {
  const ambiguousFixtures = CASES.filter((item) => item.expected === 'AMBIGUOUS_NO_DATA');

  it.each(ambiguousFixtures)('$name 的所有空形态都不判 CONFIRMED', ({ url, status, fixture }) => {
    expect(classifyResponse({ url, status, body: read(fixture) }).state).not.toBe('NO_DATA_CONFIRMED');
  });

  it('NO_DATA_CONFIRMED 必须带哨兵名，且只可能来自有文档的 not-found 哨兵表', () => {
    for (const item of CASES.filter((entry) => entry.expected === 'NO_DATA_CONFIRMED')) {
      const evidence = classifyResponse({ url: item.url, status: item.status, body: read(item.fixture) });
      expect(evidence.sentinel).toBeTruthy();
    }
  });

  it('同一个 404 换到没有该哨兵的源，只能 AMBIGUOUS', () => {
    const body = JSON.stringify({ messages: ['Resource not found'] });
    expect(classifyResponse({ url: 'https://rest.uniprot.org/uniprotkb/A0A0A0A0A0', status: 404, body }).state)
      .toBe('NO_DATA_CONFIRMED');
    // 相同 body 放到 Gramene 主机：没有 UniProt 的文档哨兵 → 不许 CONFIRMED
    expect(classifyResponse({ url: 'https://data.gramene.org/v69/genes?idList=X', status: 404, body }).state)
      .toBe('AMBIGUOUS_NO_DATA');
    // WheatOmics 的 404 只认 "Gene detail not found:"，不认 "Not Found"
    expect(classifyResponse({
      url: 'https://wheatomics.sdau.edu.cn/api/genes/detail/',
      status: 404,
      body: JSON.stringify({ detail: 'Not Found' }),
    }).state).toBe('AMBIGUOUS_NO_DATA');
  });

  it('200 + 0 字节 / 空数组 / 空分页信封在无哨兵时永远不会 CONFIRMED', () => {
    const bodies: Array<[string, string]> = [
      ['https://ngdc.cncb.ac.cn/ic4r/api/json/gene/IC4R-OSJ01G999999', ''],
      ['https://data.gramene.org/v69/genes?idList=X', '[\n\n]\n'],
      ['https://ngdc.cncb.ac.cn/scod/api/gene/gene_list?genomeId=1', '{"draw":1,"recordsTotal":0,"recordsFiltered":0,"data":[],"error":null}'],
    ];
    for (const [url, body] of bodies) {
      const evidence = classifyResponse({ url, status: 200, body });
      expect(evidence.state).toBe('AMBIGUOUS_NO_DATA');
      expect(evidence.sentinel).toBeUndefined();
    }
  });

  it('143 条历史真实响应重放：空形态与未命中哨兵的 4xx 没有一条被判 CONFIRMED', () => {
    // 直接读论文材料里的 2026-11-14 原始字节（已入库，不是本单生成）。
    const dir = fileURLToPath(new URL('../analysis/source-failure-modes-2026-11-14/', import.meta.url));
    const rows = readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    let ambiguous = 0;
    let confirmed = 0;
    for (const row of rows) {
      const body = readFileSync(join(dir, row.raw_file), 'utf8');
      const evidence = classifyResponse({ url: row.url, status: row.http_status, body });
      if (evidence.state === 'AMBIGUOUS_NO_DATA') ambiguous += 1;
      if (evidence.state === 'NO_DATA_CONFIRMED') {
        confirmed += 1;
        expect(evidence.sentinel).toBeTruthy();
      }
      const trimmed = body.trim();
      // 结构性的空形态：0 字节 / 顶层空数组 / 空分页信封
      const empty = trimmed === '' || trimmed === '[]'
        || (trimmed.startsWith('{') && /"recordsTotal"\s*:\s*0/.test(trimmed) && /"data"\s*:\s*\[\s*\]/.test(trimmed));
      if (empty && row.http_status === 200) expect(evidence.state).toBe('AMBIGUOUS_NO_DATA');
      // 4xx 未命中哨兵的源（不在白名单里的）只能是 AMBIGUOUS
      if ((row.http_status === 404 || row.http_status === 400) && !['string', 'uniprot', 'wheatomics'].includes(row.source)) {
        expect(evidence.state).not.toBe('NO_DATA_CONFIRMED');
      }
    }
    expect(rows).toHaveLength(143);
    expect(ambiguous).toBeGreaterThan(0);
    expect(confirmed).toBeGreaterThan(0);
  });
});
