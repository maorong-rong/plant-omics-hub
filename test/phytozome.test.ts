import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/phytozome/manifest.js';
import { validateProbe } from '../src/sources/phytozome/probe.js';
import { tools } from '../src/sources/phytozome/tools.js';

interface Fixture {
  capture: { request?: string; url?: string; status: number; contentType: string; sourceBytes?: number; sourceSha256: string };
  payload: unknown;
  rawBody: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(`src/sources/phytozome/fixtures/${name}.json`, 'utf8')) as Fixture;
}

function def(name: string) {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new Error(`missing ${name}`);
  return tool;
}

interface Route { match: (url: string) => boolean; fixture: string }

function replay(routes: Route[]): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const route = routes.find((item) => item.match(url));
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

const ROUTES: Route[] = [
  { match: (url) => url.includes('q=Triticum'), fixture: 'search-triticum' },
  { match: (url) => url.includes('genome_id=323'), fixture: 'genome-oryza-323' },
  { match: (url) => url.includes('genome_id=999999'), fixture: 'empty' },
];

function stub(status: number, body: string, contentType: string): ToolContext {
  const http = createFetcher({ retries: 0 }, async () => new Response(body, {
    status,
    headers: { 'content-type': contentType },
  })) as Fetcher;
  return { http };
}

describe('Phytozome 工具 schema 与 manifest', () => {
  it('三个工具都以 phytozome_ 开头，parameters 是 object 且禁止额外参数', () => {
    expect(tools.map((tool) => tool.name)).toEqual(['phytozome_search_genomes', 'phytozome_genome', 'phytozome_files']);
    for (const tool of tools) {
      expect(tool.name.startsWith('phytozome_')).toBe(true);
      expect(tool.name.length).toBeLessThanOrEqual(43);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(80);
    }
  });

  it('manifest：T2、JGI Data Portal、无鉴权、8 个已核物种、写明停服与 JGI Data Policy', () => {
    expect(manifest.id).toBe('phytozome');
    expect(manifest.tier).toBe('T2');
    expect(manifest.apiBase).toBe('https://files.jgi.doe.gov');
    expect(manifest.docs).toBe('https://data.jgi.doe.gov/refine-download/phytozome');
    expect(manifest.auth).toBe('none');
    expect(manifest.probe.path).toContain('/phytozome_file_list/');
    expect(manifest.species).toEqual([
      'Arabidopsis thaliana', 'Oryza sativa', 'Zea mays', 'Triticum aestivum',
      'Sorghum bicolor', 'Glycine max', 'Populus trichocarpa', 'Solanum lycopersicum',
    ]);
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('BioMart');
    expect(caveats).toContain('JGI Data Policy');
    expect(caveats).toContain('Unrestricted');
    expect(caveats).toContain('不解析 GFF3');
    expect(caveats).toContain('BACKUP_COMPLETE');
  });

  it('probe 只接受合法目录信封', () => {
    expect(() => validateProbe(fixture('search-triticum').payload)).not.toThrow();
    expect(() => validateProbe({ total: 0, organisms: [] })).toThrow(/total=0/);
    expect(() => validateProbe({ total: 1, organisms: [{ agg_id: 1, name: 'x', files: [] }] })).toThrow(/files/);
  });
});

describe('phytozome_search_genomes：目录检索', () => {
  it('URL 带 q/x，正文给出 genome_id、注释版本、文件数与数据使用状态', async () => {
    const { ctx, urls } = replay(ROUTES);
    const result = await invokeTool(def('phytozome_search_genomes'), { q: 'Triticum aestivum', limit: 3 }, { http: ctx.http });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('https://files.jgi.doe.gov/phytozome_file_list/?');
    expect(urls[0]).toContain('api_version=2');
    expect(urls[0]).toContain('q=Triticum+aestivum');
    expect(urls[0]).toContain('x=3');
    expect(result.text).toContain('上游 total=3');
    expect(result.text).toContain('991');
    expect(result.text).toContain('Triticum aestivum cv. Thatcher V1');
    expect(result.text).toContain('Unrestricted（允许使用）');
    expect(result.text).toContain('JGI phytozome_genome_id');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('0 命中 → AMBIGUOUS_NO_DATA，且不写“物种不存在”', async () => {
    const { ctx } = replay([{ match: (url) => url.includes('q=zzzz'), fixture: 'empty' }]);
    const result = await invokeTool(def('phytozome_search_genomes'), { q: 'zzzz' }, { http: ctx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('0 条不等于该物种不存在');
  });

  it('非法参数在联网前拒绝（空 q、越界 limit、未知参数）', async () => {
    for (const args of [
      { q: '' },
      { q: 'x', limit: 0 },
      { q: 'x', limit: 21 },
      { q: 'x', unexpected: true },
    ]) {
      const { ctx, urls } = replay(ROUTES);
      await expect(invokeTool(def('phytozome_search_genomes'), args, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('phytozome_genome：单 genome 摘要', () => {
  it('返回注释/组装版本、文件类型计数、GFF3 数与非 RESTORED 提醒', async () => {
    const { ctx, urls } = replay(ROUTES);
    const result = await invokeTool(def('phytozome_genome'), { genome_id: 323 }, { http: ctx.http });
    expect(urls[0]).toContain('genome_id=323');
    expect(urls[0]).toContain('x=1');
    expect(result.text).toContain('Oryza sativa v7.0');
    expect(result.text).toContain('genome_id=323');
    expect(result.text).toContain('24 个');
    expect(result.text).toContain('gff 3');
    expect(result.text).toContain('GFF3 基因结构：3 个');
    expect(result.text).toContain('非 RESTORED：5 个');
    expect(result.text).toContain('Unrestricted（允许使用）');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('未知 genome_id 的 200 + total=0 是 AMBIGUOUS_NO_DATA', async () => {
    const { ctx } = replay(ROUTES);
    const result = await invokeTool(def('phytozome_genome'), { genome_id: 999999 }, { http: ctx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('0 条不等于该 genome 不存在');
  });

  it('非法 genome_id 在联网前拒绝', async () => {
    for (const args of [{ genome_id: 0 }, { genome_id: '323' }, { genome_id: 1.5 }, { genome_id: 323, x: 1 }]) {
      const { ctx, urls } = replay(ROUTES);
      await expect(invokeTool(def('phytozome_genome'), args, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('phytozome_files：文件目录与下载路径', () => {
  it('按 file_type=gff 过滤，给文件名/大小/状态/下载路径', async () => {
    const { ctx } = replay(ROUTES);
    const result = await invokeTool(def('phytozome_files'), { genome_id: 323, file_type: 'gff' }, { http: ctx.http });
    expect(result.text).toContain('Osativa_323_v7.0.gene.gff3.gz');
    expect(result.text).toContain('Osativa_323_v7.0.gene_exons.gff3.gz');
    expect(result.text).toContain('BACKUP_COMPLETE');
    expect(result.text).toContain('/filedownload/5693356b0d87851ee9726af5/');
    expect(result.text).toContain('md5 3fc84f21ffe04d67fa1382b3bc9f5ee6');
    expect(result.text).toContain('Unrestricted（允许使用）');
    expect(result.text).toContain('命中 3 个');
    expect(result.meta.dataState).toBe('DATA');
  });

  it('name_contains 过滤与 fasta 类型', async () => {
    const { ctx } = replay(ROUTES);
    const fasta = await invokeTool(def('phytozome_files'), { genome_id: 323, file_type: 'fasta' }, { http: ctx.http });
    expect(fasta.text).toContain('.fa.gz');
    const named = await invokeTool(def('phytozome_files'), { genome_id: 323, name_contains: 'gene_exons' }, { http: ctx.http });
    expect(named.text).toContain('gene_exons.gff3.gz');
    expect(named.text).not.toContain('repeatmasked_assembly');
  });

  it('筛选 0 命中 → AMBIGUOUS_NO_DATA，不写“没有这类文件”', async () => {
    const { ctx } = replay(ROUTES);
    const result = await invokeTool(def('phytozome_files'), { genome_id: 323, file_type: 'nonexistent' }, { http: ctx.http });
    expect(result.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(result.text).toContain('0 条不等于该 genome 没有这类文件');
  });

  it('Use-Restriction 只写受限、不写“允许使用”（两类不混写）', async () => {
    const base = fixture('genome-oryza-323');
    const payload = JSON.parse(JSON.stringify(base.payload)) as {
      organisms: Array<{ data_utilization_status: string; files: Array<{ metadata: { data_utilization_status: string } }> }>;
    };
    payload.organisms[0]!.data_utilization_status = 'Use-Restriction';
    for (const file of payload.organisms[0]!.files) file.metadata.data_utilization_status = 'Use-Restriction';
    const ctx = stub(200, JSON.stringify(payload), 'application/json');
    const result = await invokeTool(def('phytozome_files'), { genome_id: 323, file_type: 'gff' }, { http: ctx.http });
    expect(result.text).toContain('Use-Restriction（受限：只给链接，发表/再分发需 PI 许可）');
    expect(result.text).not.toContain('Unrestricted（允许使用）');
  });

  it('非法 file_type/name_contains 在联网前拒绝', async () => {
    for (const args of [
      { genome_id: 323, file_type: 'GFF;DROP' },
      { genome_id: 323, file_type: 'gff', name_contains: '' },
      { genome_id: 323, limit: 21 },
    ]) {
      const { ctx, urls } = replay(ROUTES);
      await expect(invokeTool(def('phytozome_files'), args, { http: ctx.http }))
        .rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    }
  });
});

describe('失败路径（共享层六态）', () => {
  it('HTTP 500 → UpstreamError / UPSTREAM_UNREACHABLE', async () => {
    const ctx = stub(500, 'upstream boom', 'text/plain');
    const error = await invokeTool(def('phytozome_genome'), { genome_id: 323 }, { http: ctx.http }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('HTTP 200 + HTML → UpstreamError（不把维护页当数据）', async () => {
    const ctx = stub(200, '<html><body>maintenance</body></html>', 'text/html');
    const error = await invokeTool(def('phytozome_genome'), { genome_id: 323 }, { http: ctx.http }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).not.toBe('DATA');
  });

  it('HTTP 200 + 空正文 → UpstreamError / AMBIGUOUS_NO_DATA', async () => {
    const ctx = stub(200, '', 'application/json');
    const error = await invokeTool(def('phytozome_genome'), { genome_id: 323 }, { http: ctx.http }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).meta.dataState).toBe('AMBIGUOUS_NO_DATA');
  });
});

describe('输出预算', () => {
  it('三个工具的成功输出都 ≤ 4096 UTF-8 字节', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ['phytozome_search_genomes', { q: 'Triticum aestivum', limit: 20 }],
      ['phytozome_genome', { genome_id: 323 }],
      ['phytozome_files', { genome_id: 323, limit: 20 }],
    ];
    for (const [name, args] of calls) {
      const { ctx } = replay(ROUTES);
      const result = await invokeTool(def(name), args, { http: ctx.http });
      expect(utf8Bytes(result.text), name).toBeLessThanOrEqual(4096);
    }
  });
});
