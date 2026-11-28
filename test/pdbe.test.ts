import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/pdbe/manifest.js';
import { validateProbe } from '../src/sources/pdbe/probe.js';
import { createPdbeTools, normalizeAccession, normalizePdbId, parseSearch } from '../src/sources/pdbe/tools.js';

const FIXTURE_DIR = path.join(process.cwd(), 'src', 'sources', 'pdbe', 'fixtures');
const fixture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), 'utf8')) as {
  capture: { url: string; status: number; contentType: string; sourceSha256: string };
  payload: unknown;
  rawBody: string;
};

interface Route {
  data: unknown;
  status?: number;
  contentType?: string;
  bodyKind?: 'json' | 'text' | 'empty';
}

function replay(routes: Record<string, Route>): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const hit = routes[url] ?? routes['*'];
    if (!hit) throw new Error(`测试没有登记这个 URL：${url}`);
    const status = hit.status ?? 200;
    const parsed = hit.bodyKind === 'text' || hit.bodyKind === 'empty' ? undefined : hit.data;
    const evidence = classifyResponse({
      url,
      status,
      ...(parsed === undefined ? {} : { parsed }),
      ...(hit.bodyKind === undefined ? {} : { bodyKind: hit.bodyKind }),
      ...(hit.contentType === undefined ? {} : { contentType: hit.contentType }),
    });
    return {
      data: hit.data,
      url,
      status,
      durationMs: 15,
      attempts: 1,
      contentType: hit.contentType ?? 'application/json',
      ...(hit.bodyKind === undefined ? {} : { bodyKind: hit.bodyKind }),
      bodyBytes: utf8Bytes(JSON.stringify(hit.data)),
      dataState: evidence.state,
      dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

function tools() {
  return createPdbeTools();
}

function tool(name: string) {
  return tools().find((item) => item.name === name)!;
}

describe('PDBe 工具 schema 与命名', () => {
  it('三个工具都以 pdbe_ 开头，parameters 是 object 且禁止额外参数', () => {
    const list = tools();
    expect(list.map((item) => item.name).sort()).toEqual([
      'pdbe_entry_details', 'pdbe_search_structures', 'pdbe_uniprot_structures',
    ]);
    for (const item of list) {
      expect(item.name.startsWith('pdbe_')).toBe(true);
      expect(item.parameters.type).toBe('object');
      expect(item.parameters.additionalProperties).toBe(false);
      expect(item.description.length).toBeGreaterThan(40);
    }
  });

  it('manifest：T1 必须给 docs；apiBase 不带尾斜杠；只声明实测过 PDB 条目的四个物种', () => {
    expect(manifest.id).toBe('pdbe');
    expect(manifest.tier).toBe('T1');
    expect(manifest.docs).toBeTruthy();
    expect(manifest.apiBase.endsWith('/')).toBe(false);
    expect(manifest.services).toContain('sequence');
    expect(manifest.species).toEqual([
      'Arabidopsis thaliana', 'Oryza sativa', 'Triticum aestivum', 'Zea mays',
    ]);
    expect(manifest.caveats?.join('\n')).toContain('实验结构 ≠ 预测结构');
  });
});

describe('标识符本地校验（联网前）', () => {
  it('PDB ID：4 字符、首位数字、统一小写', () => {
    expect(normalizePdbId('1RWT')).toBe('1rwt');
    expect(normalizePdbId(' 4hhb ')).toBe('4hhb');
    expect(() => normalizePdbId('P17839')).toThrow(InvalidArgumentError);
    expect(() => normalizePdbId('1rw')).toThrow(/4 字符 PDB ID/);
  });

  it('UniProt accession：canonical 形态，isoform 与基因名拒绝', () => {
    expect(normalizeAccession('p78348')).toBe('P78348');
    expect(normalizeAccession('Q10MG9')).toBe('Q10MG9');
    expect(() => normalizeAccession('P78348-2')).toThrow(/isoform/);
    expect(() => normalizeAccession('AGAMOUS')).toThrow(InvalidArgumentError);
    expect(() => normalizeAccession('1rwt')).toThrow(InvalidArgumentError);
  });
});

describe('pdbe_search_structures', () => {
  it('拟南芥检索：按 pdb_id 分组、同时报实体文档数与去重条目数，输出有界', async () => {
    const search = fixture('search-arabidopsis.json');
    const { ctx, urls } = replay({ [search.capture.url]: { data: search.payload, contentType: search.capture.contentType } });
    const out = await tool('pdbe_search_structures').run({ organism: 'Arabidopsis thaliana', rows: 5 }, ctx);
    expect(urls).toEqual([search.capture.url]);
    expect(out.text).toContain('命中 2852 个条目');
    expect(out.text).toContain('实体文档 4906 条');
    expect(out.text).toContain('9ped');
    expect(out.text).toContain('Arabidopsis thaliana');
    expect(out.text).toContain('实验解析结构');
    expect(out.text).toContain('分辨率 未给');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect((out.raw as { matches: number }).matches).toBe(4906);
    expect((out.raw as { ngroups: number }).ngroups).toBe(2852);
  });

  it('UniProt 检索：URL 带 uniprot_accession，结果含 coverage 语义提示', async () => {
    const search = fixture('search-uniprot-p17839.json');
    const { ctx, urls } = replay({ [search.capture.url]: { data: search.payload, contentType: search.capture.contentType } });
    const out = await tool('pdbe_search_structures').run({ uniprot_accession: 'p17839', rows: 5 }, ctx);
    expect(urls).toEqual([search.capture.url]);
    expect(out.text).toContain('8cra');
    expect(out.text).toContain('UniProt=P17839');
    expect(out.text).toContain('预测结构请用 AlphaFold 源');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('0 命中：报“0 个条目”并说明不等于 PDB 没有该对象', async () => {
    const search = fixture('search-empty.json');
    const { ctx } = replay({ [search.capture.url]: { data: search.payload, contentType: search.capture.contentType } });
    const out = await tool('pdbe_search_structures').run({ organism: 'Nonexistent plantzzz', rows: 5 }, ctx);
    expect(out.text).toContain('本次查询 0 个条目');
    expect(out.text).toContain('0 条不等于');
    expect(out.text).not.toContain('从未');
  });

  it('start 越过本页末尾：报“不是 0 条命中”', async () => {
    const search = fixture('search-arabidopsis.json');
    const { ctx, urls } = replay({ [search.capture.url]: { data: search.payload, contentType: search.capture.contentType } });
    // 同一份原体、不同的 start：把 fixture 的 groups 清空模拟分页越过末尾
    const page = JSON.parse(JSON.stringify(search.payload)) as {
      grouped: { pdb_id: { matches: number; ngroups: number; groups: unknown[] } };
    };
    page.grouped.pdb_id.groups = [];
    const rerouted = replay({ [search.capture.url.replace('start=0', 'start=99999')]: { data: page, contentType: search.capture.contentType } });
    const out = await tool('pdbe_search_structures').run({ organism: 'Arabidopsis thaliana', rows: 5, start: 99999 }, rerouted.ctx);
    expect(rerouted.urls[0]).toContain('start=99999');
    expect(out.text).toContain('越过本页末尾');
    expect(out.text).toContain('不是 0 条命中');
  });

  it('method + max_resolution 走 fq 过滤，sort=resolution 带排序参数', async () => {
    const search = fixture('search-arabidopsis.json');
    const { ctx, urls } = replay({ '*': { data: search.payload, contentType: search.capture.contentType } });
    const out = await tool('pdbe_search_structures').run({
      organism: 'Arabidopsis thaliana', rows: 5, method: 'X-ray diffraction', max_resolution: 2, sort: 'resolution',
    }, ctx);
    const decoded = decodeURIComponent((urls[0] as string).replaceAll('+', ' '));
    expect(decoded).toContain('fq=experimental_method:"X-ray diffraction"');
    expect(decoded).toContain('fq=resolution:[0 TO 2]');
    expect(decoded).toContain('sort=resolution asc');
    void out;
  });

  it('缺少过滤条件 / 未知参数 / 越界 max_resolution：本地拒绝且零请求', async () => {
    const { ctx, urls } = replay({});
    await expect(tool('pdbe_search_structures').run({ rows: 5 }, ctx)).rejects.toThrow(InvalidArgumentError);
    await expect(tool('pdbe_search_structures').run({ organism: 'Arabidopsis thaliana', bogus: 1 }, ctx))
      .rejects.toThrow(/不认识的参数/);
    await expect(tool('pdbe_search_structures').run({ organism: 'Arabidopsis thaliana', max_resolution: 0 }))
      .rejects.toThrow(/max_resolution/);
    expect(urls).toHaveLength(0);
  });

  it('上游缺少 group.ngroups → 结构错误，不把实体数冒充条目数', () => {
    expect(() => parseSearch({
      responseHeader: { status: 0 },
      grouped: { pdb_id: { matches: 10, groups: [] } },
    }, 'https://www.ebi.ac.uk/pdbe/search/pdb/select')).toThrow(/ngroups/);
  });
});

describe('pdbe_entry_details', () => {
  const summary = fixture('entry-summary-1rwt.json');
  const experiment = fixture('entry-experiment-1rwt.json');

  it('摘要 + 实验两次请求：标题、分辨率、R 因子、日期与组装齐全，输出有界', async () => {
    const { ctx, urls } = replay({
      [summary.capture.url]: { data: summary.payload },
      [experiment.capture.url]: { data: experiment.payload },
    });
    const out = await tool('pdbe_entry_details').run({ pdb_id: '1RWT' }, ctx);
    expect(urls).toEqual([summary.capture.url, experiment.capture.url]);
    expect(out.text).toContain('PDB 条目 1rwt');
    expect(out.text).toContain('2.72 Å');
    expect(out.text).toContain('0.194');
    expect(out.text).toContain('0.221');
    expect(out.text).toContain('H 3 2');
    expect(out.text).toContain('60-mer');
    expect(out.text).toContain('不等于结构一定正确');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('无此条目（404 + 无数据消息）：说明是“本次没有数据”，不写“从未收录”', async () => {
    const missing = fixture('entry-summary-0abc-404.json');
    const { ctx } = replay({
      [missing.capture.url]: { data: missing.payload, status: 404 },
    });
    await expect(tool('pdbe_entry_details').run({ pdb_id: '0abc' }, ctx)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(UpstreamError);
      const upstream = error as UpstreamError;
      expect(upstream.message).toContain('本次没有数据');
      expect(upstream.message).toContain('不是「PDB 从未收录过该对象」');
      expect(upstream.meta.dataState).toBe('NO_DATA_CONFIRMED');
      return true;
    });
  });

  it('路由错 404（detail 形态）与无数据 404 分开报', async () => {
    const summaryUrl = 'https://www.ebi.ac.uk/pdbe/api/pdb/entry/summary/1rwt';
    const { ctx } = replay({ [summaryUrl]: { data: { detail: 'Not Found' }, status: 404 } });
    await expect(tool('pdbe_entry_details').run({ pdb_id: '1rwt' }, ctx)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(UpstreamError);
      expect((error as UpstreamError).message).toContain('请求路径不存在');
      expect((error as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
      return true;
    });
  });

  it('缺 pdb_id / 未知参数：本地拒绝且零请求', async () => {
    const { ctx, urls } = replay({});
    await expect(tool('pdbe_entry_details').run({}, ctx)).rejects.toThrow(InvalidArgumentError);
    await expect(tool('pdbe_entry_details').run({ pdb_id: '1rwt', extra: true }, ctx)).rejects.toThrow(/不认识的参数/);
    expect(urls).toHaveLength(0);
  });
});

describe('pdbe_uniprot_structures', () => {
  const mapping = fixture('best-structures-p78348.json');

  it('UniProt → 实验结构：报条目数/链级映射数、coverage 语义，输出有界', async () => {
    const { ctx, urls } = replay({ [mapping.capture.url]: { data: mapping.payload } });
    const out = await tool('pdbe_uniprot_structures').run({ uniprot_accession: 'p78348', limit: 5 }, ctx);
    expect(urls).toEqual([mapping.capture.url]);
    expect(out.text).toContain('46 条链级映射');
    expect(out.text).toContain('9e4i');
    expect(out.text).toContain('100.0%');
    expect(out.text).toContain('不是结构质量');
    expect(out.text).toContain('预测模型见 AlphaFold 源');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect((out.raw as { links: number }).links).toBe(46);
    expect((out.raw as { entries: number }).entries).toBe(16);
  });

  it('合法 accession 但 PDB 无条目（404 + 无数据消息）：如实报没有数据', async () => {
    const missing = fixture('best-structures-p43247-404.json');
    const { ctx } = replay({ [missing.capture.url]: { data: missing.payload, status: 404 } });
    await expect(tool('pdbe_uniprot_structures').run({ uniprot_accession: 'P43247' }, ctx)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(UpstreamError);
      expect((error as UpstreamError).message).toContain('本次没有数据');
      expect((error as UpstreamError).meta.dataState).toBe('NO_DATA_CONFIRMED');
      return true;
    });
  });

  it('未知参数 / limit 越界：本地拒绝且零请求', async () => {
    const { ctx, urls } = replay({});
    await expect(tool('pdbe_uniprot_structures').run({ uniprot_accession: 'P78348', limit: 0 }, ctx))
      .rejects.toThrow(/limit/);
    await expect(tool('pdbe_uniprot_structures').run({ uniprot_accession: 'P78348', page: 1 }, ctx))
      .rejects.toThrow(/不认识的参数/);
    expect(urls).toHaveLength(0);
  });
});

describe('源级探活断言', () => {
  it('真实 1rwt 摘要通过；缺 title / 方法变化时抛', () => {
    const summary = fixture('entry-summary-1rwt.json');
    expect(() => validateProbe(summary.payload)).not.toThrow();

    const broken = JSON.parse(JSON.stringify(summary.payload)) as { '1rwt': Array<Record<string, unknown>> };
    broken['1rwt'][0]!.title = '';
    expect(() => validateProbe(broken)).toThrow(/title/);

    const changed = JSON.parse(JSON.stringify(summary.payload)) as { '1rwt': Array<Record<string, unknown>> };
    changed['1rwt'][0]!.experimental_method = ['Neutron diffraction'];
    expect(() => validateProbe(changed)).toThrow(/X-ray diffraction/);
  });
});
