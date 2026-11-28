import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamShapeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { invokeTool } from '../src/core/invoke.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { PantherCacheNotReadyError, PANTHER_PAINT, parsePantherAnnotationLine } from '../src/sources/panther/cache.js';
import { buildPantherIndex } from '../src/sources/panther/index-build.js';
import { manifest } from '../src/sources/panther/manifest.js';
import { validateProbe } from '../src/sources/panther/probe.js';
import { createPantherTools } from '../src/sources/panther/tools.js';

interface Fixture {
  capture: { request: string; status: number; contentType: string; sourceBytes: number; sourceSha256: string };
  payload: unknown;
  rawBody: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(readFileSync(`src/sources/panther/fixtures/${name}.json`, 'utf8')) as Fixture;
}

function tool(name: string, options: { cacheRoot?: string; expectedSha256?: string } = {}) {
  const found = createPantherTools(options).find((item) => item.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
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
      durationMs: 9,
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

const CLASSIFY_ROUTES: Route[] = [
  { match: (url) => url.includes('geneInputList=AT1G01010'), fixture: 'geneinfo-at1g01010' },
  { match: (url) => url.includes('geneInputList=NOTAGENE'), fixture: 'geneinfo-unmapped' },
];
const FAMILY_ROUTES: Route[] = [
  { match: (url) => url.includes('family=PTHR31989'), fixture: 'treeinfo-pthr31989-arabidopsis' },
  { match: (url) => url.includes('family=PTHR99999'), fixture: 'treeinfo-invalid-family' },
];

function tempCache(text = readFileSync('src/sources/panther/fixtures/paint-pthr31989-excerpt.txt', 'utf8')):
{ dir: string; sha: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'panther-cache-'));
  const gz = gzipSync(Buffer.from(text, 'utf8'));
  const gzPath = path.join(dir, PANTHER_PAINT.gz);
  writeFileSync(gzPath, gz);
  const sha = createHash('sha256').update(gz).digest('hex');
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    version: 1,
    tasks: [{
      url: PANTHER_PAINT.url,
      state: 'completed',
      sha256: sha,
      bytes_on_disk: gz.length,
    }],
  }));
  return { dir, sha };
}

async function builtCache(text?: string): Promise<{ dir: string; sha: string }> {
  const cache = tempCache(text);
  await buildPantherIndex({ dir: cache.dir, expectedSha256: cache.sha, requireManifest: true });
  return cache;
}

describe('PANTHER 工具 schema 与 manifest', () => {
  it('三个工具都以 panther_ 开头，parameters 是 object 且禁止额外参数', () => {
    const tools = createPantherTools();
    expect(tools.map((item) => item.name)).toEqual(['panther_classify', 'panther_family', 'panther_go']);
    for (const item of tools) {
      expect(item.name.startsWith('panther_')).toBe(true);
      expect(item.name.length).toBeLessThanOrEqual(43);
      expect(item.parameters.type).toBe('object');
      expect(item.parameters.additionalProperties).toBe(false);
      expect(item.description.length).toBeGreaterThan(80);
    }
  });

  it('manifest：T1、官方 client 文档、无鉴权、Cloudflare/许可/IBA 口径都写清', () => {
    expect(manifest.id).toBe('panther');
    expect(manifest.tier).toBe('T1');
    expect(manifest.apiBase).toBe('https://pantherdb.org/services/oai/pantherdb');
    expect(manifest.docs).toContain('pantherdb/pantherapi-pyclient');
    expect(manifest.auth).toBe('none');
    expect(manifest.probe.path).toBe('/supportedgenomes');
    expect(manifest.network).toBe('direct');
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('Cloudflare');
    expect(caveats).toContain('未核实');
    expect(caveats).toContain('IBA');
    expect(caveats).toContain('本地缓存');
    expect(caveats).toContain('不是实验验证');
  });

  it('probe：supportedgenomes 里必须有 Arabidopsis taxon_id=3702', () => {
    const genomes = fixture('supportedgenomes');
    expect(() => validateProbe(genomes.payload)).not.toThrow();
    expect(() => validateProbe({ search: { output: { genomes: { genome: [] } } } })).toThrow(/非空/);
  });
});

describe('panther_classify', () => {
  it('解析 geneinfo：family/sf 与 GO 计数；输出有界', async () => {
    const { ctx, urls } = replay(CLASSIFY_ROUTES);
    const result = await invokeTool(tool('panther_classify'), { gene_id: 'AT1G01010', organism: '3702' }, ctx);
    expect(urls[0]).toContain('/geneinfo?');
    expect(urls[0]).toContain('organism=3702');
    expect(urls[0]).toContain('geneInputList=AT1G01010');
    expect(result.text).toContain('PTHR31989');
    expect(result.text).toContain('PTHR31989:SF424');
    expect(result.text).toContain('不是实验验证');
    // PTN-Q01：规范家族名不再被 36 字符静默截断；完整名同时进 structuredContent。
    expect(result.text).toContain('NAC DOMAIN-CONTAINING PROTEIN 82-RELATED');
    const canonical = result.structured?.canonical_names as Array<{ family_id: string; family_name: string; sf_name: string }>;
    expect(canonical[0]?.family_id).toBe('PTHR31989');
    expect(canonical[0]?.family_name).toBe('NAC DOMAIN-CONTAINING PROTEIN 82-RELATED');
    expect(canonical[0]?.sf_name).toBe('NAC DOMAIN-CONTAINING PROTEIN 1');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('未映射是「没有映射」，不是「基因不存在」', async () => {
    const { ctx } = replay(CLASSIFY_ROUTES);
    const result = await invokeTool(tool('panther_classify'), { gene_id: 'NOTAGENE', organism: '3702' }, ctx);
    expect(result.text).toContain('没有映射');
    expect(result.text).toContain('不等于基因不存在');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('非法基因/物种在联网前拒绝', async () => {
    const { ctx, urls } = replay(CLASSIFY_ROUTES);
    await expect(invokeTool(tool('panther_classify'), { gene_id: 'AT1G 01010', organism: '3702' }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(invokeTool(tool('panther_classify'), { gene_id: 'AT1G01010', organism: 'arabidopsis' }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});

describe('panther_family', () => {
  it('用 taxonFltr 收窄；解析叶节点并限制返回行数', async () => {
    const { ctx, urls } = replay(FAMILY_ROUTES);
    const result = await invokeTool(tool('panther_family'), { family_id: 'PTHR31989', organism: '3702', limit: 5 }, ctx);
    expect(urls[0]).toContain('family=PTHR31989');
    expect(urls[0]).toContain('taxonFltr=3702');
    expect(result.text).toContain('叶节点');
    expect(result.text).toContain('PTHR31989');
    expect(result.text).toContain('仅显示前 5');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('非法 family 在联网前拒绝', async () => {
    const { ctx, urls } = replay(FAMILY_ROUTES);
    await expect(invokeTool(tool('panther_family'), { family_id: 'PTHR99' }, ctx))
      .rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });

  it('上游 Invalid book id 是「没有树」，不是「没有这个家族」', async () => {
    const { ctx } = replay(FAMILY_ROUTES);
    await expect(invokeTool(tool('panther_family'), { family_id: 'PTHR99999' }, ctx))
      .rejects.toMatchObject({ name: 'UpstreamShapeError', dataState: 'NO_DATA_CONFIRMED' });
    await expect(invokeTool(tool('panther_family'), { family_id: 'PTHR99999' }, ctx))
      .rejects.toThrow(/没有树/);
  });
});

describe('panther_go（本地缓存）', () => {
  it('缓存未就位时返回结构化 cache_missing + 补齐命令，不返回空结果', async () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'panther-empty-'));
    const result = tool('panther_go', { cacheRoot: empty });
    const out = await invokeTool(result, { family_id: 'PTHR31989' }, {});
    expect(out.text).toContain('cache_missing');
    expect(out.text).toContain('缓存未就位');
    expect(out.text).toContain('how_to_fill');
    expect(out.text).toContain('panther:index');
    expect(out.raw).toMatchObject({ code: 'cache_missing' });
    expect((out.raw as { path: string }).path).toContain('panther-empty-');
  });

  it('建索引后按 family 返回 GO/PC，证据码写 IBA，输出有界', async () => {
    const cache = await builtCache();
    const result = await invokeTool(
      tool('panther_go', { cacheRoot: cache.dir, expectedSha256: cache.sha }),
      { family_id: 'PTHR31989' },
      {},
    );
    expect(result.text).toContain('GO:0003700');
    expect(result.text).toContain('IBA');
    expect(result.text).toContain('文件不逐行带证据码');
    expect(result.text).toContain('不是实验验证');
    expect(result.text).toContain('祖先节点');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('subfamily 过滤只保留该 SF 的节点', async () => {
    const cache = await builtCache();
    const result = await invokeTool(
      tool('panther_go', { cacheRoot: cache.dir, expectedSha256: cache.sha }),
      { family_id: 'PTHR31989', subfamily: 'SF508' },
      {},
    );
    expect(result.text).toContain('PTHR31989:SF508');
    expect(result.text).toContain('祖先节点 7 个');
  });

  it('缓存里没有该 family 时是 NO_DATA_CONFIRMED，不是「家族不存在」', async () => {
    const cache = await builtCache();
    const result = await invokeTool(
      tool('panther_go', { cacheRoot: cache.dir, expectedSha256: cache.sha }),
      { family_id: 'PTHR10000' },
      {},
    );
    expect(result.text).toContain('没有记录');
    expect(result.text).toContain('不是「PANTHER 没有这个家族」');
    expect(result.meta.dataState).toBe('NO_DATA_CONFIRMED');
  });

  it('索引 sha 与代码登记不一致时拒绝，不静默读旧缓存', async () => {
    const cache = await builtCache();
    const result = tool('panther_go', { cacheRoot: cache.dir, expectedSha256: '0'.repeat(64) });
    await expect(invokeTool(result, { family_id: 'PTHR31989' }, {}))
      .rejects.toThrow(/sha256/);
  });
});

describe('PAINT 行解析与索引构建', () => {
  it('解析带 SF / 不带 SF 的行', () => {
    expect(parsePantherAnnotationLine('PTHR31989:AN0\t  GO:0000976;GO:0003700;  \tPTN000781532'))
      .toMatchObject({ family: 'PTHR31989', sf: null, go: ['GO:0000976', 'GO:0003700'], pc: [] });
    expect(parsePantherAnnotationLine('PTHR10000:AN0\tPTHR10000:SF8  GO:0000287;  PC00195;\tPTN000000084'))
      .toMatchObject({ family: 'PTHR10000', sf: 'PTHR10000:SF8', go: ['GO:0000287'], pc: ['PC00195'] });
  });

  it('按 family 建区间索引并写出 txt/index', async () => {
    const cache = tempCache();
    const result = await buildPantherIndex({ dir: cache.dir, expectedSha256: cache.sha, requireManifest: false });
    expect(result.index.family_count).toBe(1);
    expect(result.index.families.PTHR31989).toBeDefined();
    expect(result.textBytes).toBeGreaterThan(1000);
    expect(readFileSync(path.join(cache.dir, 'index.json'), 'utf8')).toContain('PTHR31989');
  });

  it('sha 不匹配时拒绝建索引', async () => {
    const cache = tempCache();
    await expect(buildPantherIndex({ dir: cache.dir, expectedSha256: '0'.repeat(64), requireManifest: false }))
      .rejects.toThrow(/sha256/);
  });

  it('坏行让建索引失败，不静默跳过', async () => {
    const cache = tempCache('not a panther line\n');
    await expect(buildPantherIndex({ dir: cache.dir, expectedSha256: cache.sha, requireManifest: false }))
      .rejects.toBeInstanceOf(PantherCacheNotReadyError);
  });
});
