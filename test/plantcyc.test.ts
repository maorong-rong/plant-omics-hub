import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/plantcyc/manifest.js';
import { validateProbe } from '../src/sources/plantcyc/probe.js';
import {
  createPlantcycTools,
  parsePathwaysListing,
  parsePathwaysTsv,
  parseRootListing,
} from '../src/sources/plantcyc/tools.js';

const FIXTURE_DIR = path.join(process.cwd(), 'src', 'sources', 'plantcyc', 'fixtures');
const ROOT_XML = readFileSync(path.join(FIXTURE_DIR, 'data-dumps-root.xml'), 'utf8');
const FULL_LISTING_XML = readFileSync(path.join(FIXTURE_DIR, 'pathways-listing.xml'), 'utf8');
const TSV = readFileSync(path.join(FIXTURE_DIR, 'aracyc-pathways-head.tsv'), 'utf8');
const TSV_BYTES = utf8Bytes(TSV);

const ROOT_URL = 'https://plantcyc-ftp.storage.googleapis.com/?prefix=pmn/Pathways/Data_dumps/&delimiter=/';
const LISTING_URL = 'https://plantcyc-ftp.storage.googleapis.com/?prefix=pmn/Pathways/Data_dumps/PMN17_December2025/pathways/';
const ARACYC_URL = 'https://plantcyc-ftp.storage.googleapis.com/pmn/Pathways/Data_dumps/PMN17_December2025/pathways/aracyc_pathways.20261021';

const tmpDirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'plantcyc-test-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * 工具流测试用的小目录：只保留 4 个 database，且把 aracyc 的 Size 改成
 * fixture 的真实字节数——工具会用「目录 Size == 下载字节」做完整性校验，
 * 用完整 1.28 MB 的真目录会与裁剪后的 fixture 对不上。
 * 这是**测试路由数据**，不是上游采集件；真实目录的解析由 parsePathwaysListing 用完整 fixture 覆盖。
 */
function smallListing(extra: Array<{ id: string; date: string; size: number }> = []): string {
  const entries = [
    { id: 'aracyc', date: '20261021', size: TSV_BYTES },
    { id: 'oryzacyc', date: '20261021', size: 1_097_943 },
    { id: 'corncyc', date: '20261021', size: 1_803_816 },
    { id: 'wheatacyc', date: '20261021', size: 2_486_393 },
    ...extra,
  ];
  const contents = entries.map((entry) => `<Contents><Key>pmn/Pathways/Data_dumps/PMN17_December2025/pathways/${entry.id}_pathways.${entry.date}</Key>`
    + `<Generation>1</Generation><Size>${entry.size}</Size><LastModified>2026-10-22T00:00:00.000Z</LastModified></Contents>`).join('');
  return `<?xml version='1.0' encoding='UTF-8'?><ListBucketResult xmlns='http://doc.s3.amazonaws.com/2006-03-01'>`
    + '<Name>plantcyc-ftp</Name><Prefix>pmn/Pathways/Data_dumps/PMN17_December2025/pathways/</Prefix>'
    + `<Marker></Marker><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`;
}

interface Route {
  text: string;
  status?: number;
  contentType?: string;
  /** 覆盖返回的 bodyBytes（用于模拟截断，正文仍给完整 text）。 */
  bodyBytes?: number;
}

function replay(routes: Record<string, Route>): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const hit = routes[url];
    if (!hit) throw new Error(`测试没有登记这个 URL：${url}`);
    const status = hit.status ?? 200;
    return {
      data: hit.text,
      url,
      status,
      durationMs: 7,
      attempts: 1,
      contentType: hit.contentType ?? 'text/plain',
      bodyKind: hit.text.length === 0 ? 'empty' : 'text',
      bodyBytes: hit.bodyBytes ?? utf8Bytes(hit.text),
      dataState: 'DATA',
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

function tools(root = tempRoot()) {
  return createPlantcycTools({ cacheRoot: root });
}

function tool(name: string, root = tempRoot()) {
  return tools(root).find((item) => item.name === name)!;
}

describe('PlantCyc 工具 schema 与注册名', () => {
  it('三个工具都以 plantcyc_ 开头，parameters 是 object 且禁止额外参数', () => {
    const list = tools();
    expect(list.map((item) => item.name).sort()).toEqual([
      'plantcyc_databases', 'plantcyc_pathway', 'plantcyc_pathways',
    ]);
    for (const item of list) {
      expect(item.name.startsWith('plantcyc_')).toBe(true);
      expect(item.parameters.type).toBe('object');
      expect(item.parameters.additionalProperties).toBe(false);
      expect(item.description.length).toBeGreaterThan(40);
    }
    expect(manifest.id).toBe('plantcyc');
    expect(manifest.tier).toBe('T2');
    expect(manifest.auth).toBe('none');
    expect(manifest.species).toEqual([
      'Arabidopsis thaliana', 'Oryza sativa', 'Zea mays', 'Triticum aestivum',
    ]);
  });

  it('probe 断言：真桶列表通过，HTML 拦截页与空正文失败', () => {
    expect(() => validateProbe(ROOT_XML)).not.toThrow();
    expect(() => validateProbe('<html><body>Request unsuccessful</body></html>')).toThrow();
    expect(() => validateProbe('')).toThrow();
  });
});

describe('桶列表解析', () => {
  it('按 PMN 编号取最大 release（数字排序，不按字符串）', () => {
    const info = parseRootListing(ROOT_XML, ROOT_URL);
    expect(info.release).toBe('PMN17_December2025');
    // 19 个前缀：PMN1–PMN17 加上 PMN12.5 / PMN15.5
    expect(info.releaseCount).toBe(19);
  });

  it('拒绝 HTML 页面、截断列表与没有 release 前缀的桶', () => {
    expect(() => parseRootListing('<html>WAF</html>', ROOT_URL)).toThrow(UpstreamShapeError);
    const truncated = ROOT_XML.replace('<IsTruncated>false</IsTruncated>', '<IsTruncated>true</IsTruncated>');
    expect(() => parseRootListing(truncated, ROOT_URL)).toThrow(/IsTruncated/);
    expect(() => parseRootListing(
      "<?xml version='1.0'?><ListBucketResult><Name>x</Name><Prefix>other/</Prefix><IsTruncated>false</IsTruncated></ListBucketResult>",
      ROOT_URL,
    )).toThrow(/release 前缀/);
  });

  it('完整目录：581 个 pathway 文件，aracyc 的 key/日期/字节对得上', () => {
    const files = parsePathwaysListing(FULL_LISTING_XML, 'PMN17_December2025', LISTING_URL);
    expect(files).toHaveLength(581);
    const aracyc = files.find((file) => file.id === 'aracyc');
    expect(aracyc).toMatchObject({
      key: 'pmn/Pathways/Data_dumps/PMN17_December2025/pathways/aracyc_pathways.20261021',
      size: 1_285_793,
      fileDate: '20261021',
    });
    expect(files.some((file) => file.id === 'wheatacyc')).toBe(true);
  });

  it('目录 Prefix 与 release 不符、出现重复 id 时抛错', () => {
    const wrongPrefix = FULL_LISTING_XML.replace(
      '<Prefix>pmn/Pathways/Data_dumps/PMN17_December2025/pathways/</Prefix>',
      '<Prefix>pmn/Pathways/Data_dumps/PMN16_July2024/pathways/</Prefix>',
    );
    expect(() => parsePathwaysListing(wrongPrefix, 'PMN17_December2025', LISTING_URL)).toThrow(/Prefix/);
    const dup = smallListing().replace(
      '</ListBucketResult>',
      '<Contents><Key>pmn/Pathways/Data_dumps/PMN17_December2025/pathways/aracyc_pathways.20261022</Key>'
        + '<Size>12</Size><LastModified>2026-10-22T00:00:00.000Z</LastModified></Contents></ListBucketResult>',
    );
    expect(() => parsePathwaysListing(dup, 'PMN17_December2025', LISTING_URL)).toThrow(/出现多次/);
  });
});

describe('pathway TSV 解析', () => {
  it('8 列严格解析并按 distinct reaction/EC/protein/gene 聚合', () => {
    const table = parsePathwaysTsv(TSV, ARACYC_URL);
    expect(table.rowCount).toBe(60);
    expect(table.pathways).toHaveLength(5);
    const pw = table.pathways.find((item) => item.id === 'PWY-6554');
    expect(pw).toMatchObject({ name: '1D-myo-inositol hexakisphosphate biosynthesis V (from Ins(1,3,4)P3)', rows: 18, reactions: 5, ecs: 4, proteins: 12, genes: 12 });
    // NIL 不计入：PWYQT-1 的 2 个蛋白 / 1 个基因，而不是 3 行全算
    expect(table.pathways.find((item) => item.id === 'PWYQT-1')).toMatchObject({ rows: 3, proteins: 2, genes: 1 });
  });

  it('表头不对、列数不对、只有表头都抛，不降级成空表', () => {
    expect(() => parsePathwaysTsv(TSV.replace('Pathway-id', 'pathway'), ARACYC_URL)).toThrow(/表头/);
    expect(() => parsePathwaysTsv(`${TSV.split('\n')[0]}\nPWY-1\tname\ttoo-short`, ARACYC_URL)).toThrow(/8 列/);
    expect(() => parsePathwaysTsv(TSV.split('\n')[0] ?? '', ARACYC_URL)).toThrow(/没有数据行/);
  });
});

describe('plantcyc_databases', () => {
  it('列当前 release、匹配数与文件大小；不请求任何通路文件', async () => {
    const listing = smallListing();
    const { ctx, urls } = replay({ [ROOT_URL]: { text: ROOT_XML }, [LISTING_URL]: { text: listing } });
    const out = await tool('plantcyc_databases').run({ query: 'ara' }, ctx);
    expect(urls).toEqual([ROOT_URL, LISTING_URL]);
    expect(out.text).toContain('PMN17_December2025');
    expect(out.text).toContain('本次匹配 1 个');
    expect(out.text).toContain('aracyc（拟南芥）');
    expect(out.text).toContain('8.5 KB');
    expect(out.meta.sourceId).toBe('plantcyc');
    expect(out.meta.status).toBe(200);
    expect(out.raw).toMatchObject({ release: 'PMN17_December2025', total_databases: 4, matched: 1 });
  });

  it('0 匹配仍返回 release 与目录总数，不写“没有数据”', async () => {
    const { ctx } = replay({ [ROOT_URL]: { text: ROOT_XML }, [LISTING_URL]: { text: smallListing() } });
    const out = await tool('plantcyc_databases').run({ query: 'zzz_no_such_database' }, ctx);
    expect(out.text).toContain('本次匹配 0 个');
    expect(out.text).toContain('目录共 4 个 database');
  });
});

describe('plantcyc_pathways', () => {
  it('按关键词检索：命中 PWYQT-1，落盘 manifest 带许可与 sha256，第二次命中缓存', async () => {
    const root = tempRoot();
    const listing = smallListing();
    const first = replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: listing },
      [ARACYC_URL]: { text: TSV },
    });
    const out = await tool('plantcyc_pathways', root).run({ database: '拟南芥', query: 'lysine' }, first.ctx);
    expect(first.urls).toEqual([ROOT_URL, LISTING_URL, ARACYC_URL]);
    expect(out.text).toContain('PWYQT-1');
    expect(out.text).toContain('命中 1 条');
    expect(out.raw).toMatchObject({ database: 'aracyc', total_pathways: 5, matched: 1, cache: 'download' });

    const cachedPath = path.join(root, 'PMN17_December2025', 'aracyc_pathways.20261021');
    expect(existsSync(cachedPath)).toBe(true);
    const manifestFile = JSON.parse(readFileSync(`${cachedPath}.manifest.json`, 'utf8')) as {
      license: string; upstream: { sha256: string; bodyBytes: number }; columns: string[];
    };
    expect(manifestFile.license).toContain('Open Database License');
    expect(manifestFile.columns).toHaveLength(8);
    expect(manifestFile.upstream.bodyBytes).toBe(TSV_BYTES);
    expect(manifestFile.upstream.sha256).toMatch(/^[0-9a-f]{64}$/);
    // PCYC-Q03：正文必须给完整 64 位（短 ID 只是扫读用），不能只给前缀再补「…」。
    expect(out.text).toContain(`完整 64 位：${manifestFile.upstream.sha256}`);
    expect(out.text).not.toContain(`sha256=${manifestFile.upstream.sha256.slice(0, 16)}…）`);

    const second = replay({ [ROOT_URL]: { text: ROOT_XML }, [LISTING_URL]: { text: listing } });
    const cached = await tool('plantcyc_pathways', root).run({ database: 'aracyc', query: 'lysine' }, second.ctx);
    expect(second.urls).toEqual([ROOT_URL, LISTING_URL]);
    expect(cached.raw).toMatchObject({ cache: 'hit', matched: 1 });
    expect(cached.text).toContain('PWYQT-1');
  });

  it('按 ID 排序的默认列表有上限，且 query 大小写不敏感', async () => {
    const { ctx } = replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: smallListing() },
      [ARACYC_URL]: { text: TSV },
    });
    const out = await tool('plantcyc_pathways').run({ database: 'aracyc', limit: 2 }, ctx);
    expect(out.text).toContain('文件里共 5 条通路、60 行');
    expect(out.text).toContain('命中 5 条');
    expect(out.raw).toMatchObject({ shown: 2 });
    const upper = await tool('plantcyc_pathways').run({ database: 'aracyc', query: 'LYSINE' }, replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: smallListing() },
      [ARACYC_URL]: { text: TSV },
    }).ctx);
    expect(upper.raw).toMatchObject({ matched: 1 });
  });

  it('未知 database 在拿到目录后本地拒绝，不请求通路文件', async () => {
    const { ctx, urls } = replay({ [ROOT_URL]: { text: ROOT_XML }, [LISTING_URL]: { text: smallListing() } });
    await expect(tool('plantcyc_pathways').run({ database: 'not_a_database' }, ctx))
      .rejects.toThrow(InvalidArgumentError);
    expect(urls).toEqual([ROOT_URL, LISTING_URL]);
  });

  it('参数错误在联网前拒绝（0 请求）', async () => {
    const { ctx, urls } = replay({});
    await expect(tool('plantcyc_pathways').run({ database: 'aracyc', limit: 0 }, ctx))
      .rejects.toThrow(InvalidArgumentError);
    await expect(tool('plantcyc_pathways').run({ database: 'aracyc', extra: 1 }, ctx))
      .rejects.toThrow(/不认识的参数/);
    await expect(tool('plantcyc_pathway').run({ database: 'aracyc', pathway_id: 'PWY/1' }, ctx))
      .rejects.toThrow(InvalidArgumentError);
    expect(urls).toEqual([]);
  });

  it('下载字节数与目录登记不符时拒绝（截断不能当完整数据），且不写缓存', async () => {
    const root = tempRoot();
    const { ctx } = replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: smallListing() },
      [ARACYC_URL]: { text: TSV, bodyBytes: TSV_BYTES - 5 },
    });
    // 正文按完整文本给，但工具用的是目录 Size（TSV_BYTES）与正文真实字节比对；这里改目录登记制造不符。
    const listing = smallListing().replace(`<Size>${TSV_BYTES}</Size>`, `<Size>${TSV_BYTES + 1}</Size>`);
    const { ctx: mismatchCtx } = replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: listing },
      [ARACYC_URL]: { text: TSV },
    });
    await expect(tool('plantcyc_pathways', root).run({ database: 'aracyc' }, mismatchCtx))
      .rejects.toThrow(/不符/);
    expect(existsSync(path.join(root, 'PMN17_December2025', 'aracyc_pathways.20261021'))).toBe(false);
    // 未改目录时同一 fixture 正常
    const ok = await tool('plantcyc_pathways', tempRoot()).run({ database: 'aracyc' }, ctx);
    expect(ok.raw).toMatchObject({ cache: 'download' });
  });

  it('HTTP 非 200 抛错，不当成空结果', async () => {
    const { ctx } = replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: smallListing() },
      [ARACYC_URL]: { text: 'server error', status: 503 },
    });
    await expect(tool('plantcyc_pathways').run({ database: 'aracyc' }, ctx)).rejects.toThrow(UpstreamError);
  });
});

describe('plantcyc_pathway', () => {
  it('单通路明细：行数/去重计数/表格与 structuredContent 完整行', async () => {
    const { ctx } = replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: smallListing() },
      [ARACYC_URL]: { text: TSV },
    });
    const out = await tool('plantcyc_pathway').run({ database: 'aracyc', pathway_id: 'pwy-6554', max_rows: 3 }, ctx);
    expect(out.text).toContain('PWY-6554');
    expect(out.text).toContain('共 18 行');
    expect(out.text).toContain('distinct 反应 5 / EC 4 / 蛋白 12 / 基因 12');
    expect(out.text).toContain('（表中仅列前 3 条，共 18 条');
    const structured = out.structured as { rows: Array<Record<string, string>>; counts: Record<string, number> };
    expect(structured.rows).toHaveLength(18);
    expect(structured.counts).toMatchObject({ rows: 18, reactions: 5, genes: 12 });
    expect(structured.rows[0]).toHaveProperty('reaction_id');
    expect(structured.rows[0]).toHaveProperty('gene_name');
  });

  it('不在本 database 文件里的 ID：NO_DATA_CONFIRMED，不写“该通路不存在于所有地方”', async () => {
    const { ctx } = replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: smallListing() },
      [ARACYC_URL]: { text: TSV },
    });
    const out = await tool('plantcyc_pathway').run({ database: 'aracyc', pathway_id: 'PWY-0000' }, ctx);
    expect(out.meta.dataState).toBe('NO_DATA_CONFIRMED');
    expect(out.text).toContain('不在该 database 的 pathways 文件里');
    expect(out.text).toContain('不等于该 pathway 在别处也不存在');
    expect(out.raw).toMatchObject({ found: false });
  });

  it('大小写不敏感匹配 pathway ID', async () => {
    const { ctx } = replay({
      [ROOT_URL]: { text: ROOT_XML },
      [LISTING_URL]: { text: smallListing() },
      [ARACYC_URL]: { text: TSV },
    });
    const out = await tool('plantcyc_pathway').run({ database: 'aracyc', pathway_id: 'PwyQt-1' }, ctx);
    expect(out.text).toContain('lysine degradation III');
    expect(out.meta.dataState).toBe('DATA');
  });
});
