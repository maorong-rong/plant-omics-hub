import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { createGxaTools, normalizeAccession, parseConfigurationXml, parseExperiments, summarizeExperimentDetail } from '../src/sources/gxa/tools.js';
import { manifest } from '../src/sources/gxa/manifest.js';
import { validateProbe } from '../src/sources/gxa/probe.js';

const FIXTURE_DIR = path.join(process.cwd(), 'src', 'sources', 'gxa', 'fixtures');
const fixture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), 'utf8')) as {
  capture?: Record<string, unknown>;
  payload: unknown;
  rawBody?: string;
};

const LIST_URL = 'https://www.ebi.ac.uk/gxa/json/experiments';
const DETAIL = 'https://www.ebi.ac.uk/gxa/json/experiments/E-MTAB-2137';
const CONFIG = 'https://ftp.ebi.ac.uk/pub/databases/microarray/data/atlas/experiments/E-MTAB-2137/E-MTAB-2137-configuration.xml';
const MATRIX = 'https://ftp.ebi.ac.uk/pub/databases/microarray/data/atlas/experiments/E-MTAB-2137/E-MTAB-2137-raw-counts.tsv.undecorated';

const tmpDirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'gxa-test-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface ReplayOptions {
  contentType?: string;
  bodyKind?: 'json' | 'text' | 'empty';
  status?: number;
}

function replay(routes: Record<string, { data: unknown; contentType?: string; bodyKind?: 'json' | 'text' | 'empty' }>): {
  ctx: ToolContext; urls: string[];
} {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const hit = routes[url];
    if (!hit) throw new Error(`测试没有登记这个 URL：${url}`);
    const status = 200;
    const parsed = hit.bodyKind === 'text' ? undefined : hit.data;
    const evidence = classifyResponse({
      url,
      status,
      ...(hit.bodyKind === 'text' ? { body: String(hit.data), bodyKind: 'text' as const } : { parsed }),
      ...(hit.contentType === undefined ? {} : { contentType: hit.contentType }),
    });
    return {
      data: hit.data,
      url,
      status,
      durationMs: 12,
      attempts: 1,
      contentType: hit.contentType ?? (hit.bodyKind === 'text' ? 'text/tab-separated-values' : 'application/json'),
      ...(hit.bodyKind === undefined ? {} : { bodyKind: hit.bodyKind }),
      bodyBytes: typeof hit.data === 'string' ? utf8Bytes(hit.data) : 2048,
      dataState: evidence.state,
      dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

function tools() {
  return createGxaTools({ cacheRoot: tempRoot(), now: () => 1_700_000_000_000 });
}

describe('GXA 工具 schema 与注册名', () => {
  it('三个工具都以 gxa_ 开头，parameters 是 object 且禁止额外参数', () => {
    const list = tools();
    expect(list.map((tool) => tool.name).sort()).toEqual([
      'gxa_annotate_samples',
      'gxa_expression_matrix',
      'gxa_list_experiments',
    ]);
    for (const tool of list) {
      expect(tool.name.startsWith('gxa_')).toBe(true);
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(30);
    }
  });

  it('accession 形状校验：本地拒绝且不联网', () => {
    expect(normalizeAccession('e-mtab-2137')).toBe('E-MTAB-2137');
    expect(() => normalizeAccession('E-MTAB')).toThrow(InvalidArgumentError);
    expect(() => normalizeAccession('MTAB-2137')).toThrow(InvalidArgumentError);
    expect(() => normalizeAccession(' E-MTAB-2137 ')).not.toThrow();
  });
});

describe('gxa_list_experiments', () => {
  it('按物种本地过滤 18 个小麦实验；E-MTAB-2137 给出 30 assay / 7×4', async () => {
    const list = fixture('experiments-wheat.json');
    const detail = fixture('experiment-E-MTAB-2137.json');
    const { ctx, urls } = replay({
      [LIST_URL]: { data: list.payload, contentType: 'application/json;charset=UTF-8' },
      [DETAIL]: { data: detail.payload, contentType: 'application/json;charset=UTF-8' },
    });
    const tool = tools().find((item) => item.name === 'gxa_list_experiments')!;
    const out = await tool.run({ species: 'Triticum aestivum', keyword: 'E-MTAB-2137', include_groups: true }, ctx);
    expect(urls[0]).toBe(LIST_URL);
    expect(urls).toContain(DETAIL);
    expect(out.text).toContain('E-MTAB-2137');
    expect(out.text).toContain('30');
    expect(out.text).toContain('7×4');
    expect(out.text).toContain('命中 1 个');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect((out.raw as { catalog_size: number }).catalog_size).toBe(18);
  });

  it('18 个实验全部命中；limit 截断但报总数', async () => {
    const list = fixture('experiments-wheat.json');
    const { ctx } = replay({ [LIST_URL]: { data: list.payload } });
    const tool = tools().find((item) => item.name === 'gxa_list_experiments')!;
    const spillDir = tempRoot();
    const args = { species: 'wheat', limit: 20, include_groups: false };
    const out = await tool.run(args, { ...ctx, spillDir });
    const files = readdirSync(path.join(spillDir, 'gxa')).filter(file => file.endsWith('.tsv'));
    expect(files).toHaveLength(1);
    const filepath = path.join(spillDir, 'gxa', files[0]!);
    expect(out.text).toContain(filepath);
    const title = 'Transcription profiling by high throughput sequencing of wheat starchy endosperm';
    const content = readFileSync(filepath, 'utf8');
    expect(content.trimEnd().split('\n')).toHaveLength(19);
    expect(content).toContain(title);
    const expanded = await tool.run(args, { ...ctx, spillDir, maxBytes: 16384 });
    expect(expanded.text).toContain(title);
    expect(expanded.text).not.toContain('完整结果已落盘');
    expect(out.text).toContain('命中 18 个');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('offset 翻页：同一目录第二次请求只换页，不重下目录（进程内缓存）', async () => {
    const list = fixture('experiments-wheat.json');
    const { ctx, urls } = replay({ [LIST_URL]: { data: list.payload } });
    const tool = tools().find((item) => item.name === 'gxa_list_experiments')!;
    const first = await tool.run({ species: 'wheat', limit: 5, include_groups: false }, ctx);
    const second = await tool.run({ species: 'wheat', limit: 5, offset: 5, include_groups: false }, ctx);
    expect(urls).toHaveLength(1);
    expect(first.text).toContain('offset=0、limit=5');
    expect(second.text).toContain('offset=5、limit=5');
    expect(second.text).toContain('第 6–10 个命中');
    expect((second.raw as { offset: number; total: number }).offset).toBe(5);
    expect((second.raw as { total: number }).total).toBe(18);
  });

  it('关键词 0 命中时说明“过滤没命中”，不写“不存在”', async () => {
    const list = fixture('experiments-wheat.json');
    const { ctx } = replay({ [LIST_URL]: { data: list.payload } });
    const tool = tools().find((item) => item.name === 'gxa_list_experiments')!;
    const out = await tool.run({ species: 'Triticum aestivum', keyword: 'NO_SUCH_EXPERIMENT_XYZ' }, ctx);
    expect(out.text).toContain('0 条匹配');
    expect(out.text).toContain('不等于该物种在 GXA 不存在');
    expect(out.text).not.toContain('NO_DATA_CONFIRMED');
  });

  it('差分实验的 columnHeaders 按 contrast 汇总，不硬当 assay group', () => {
    const summary = summarizeExperimentDetail({
      columnHeaders: [
        { referenceAssayGroup: { id: 'g3', replicates: 3 }, testAssayGroup: { id: 'g1', replicates: 3 } },
        { referenceAssayGroup: { id: 'g4', replicates: 3 }, testAssayGroup: { id: 'g2', replicates: 3 } },
      ],
    }, DETAIL);
    expect(summary.kind).toBe('differential');
    expect(summary.groups).toBe(2);
    expect(summary.replicates).toEqual([3]);
  });

  it('baseline 详情：按 assayGroupSummary.replicates 汇总', () => {
    const summary = summarizeExperimentDetail(fixture('experiment-E-MTAB-2137.json').payload, DETAIL);
    expect(summary.kind).toBe('baseline');
    expect(summary.groups).toBe(7);
    expect(summary.replicates).toEqual([4]);
  });

  it('非法物种 / limit / 未知参数：本地拒绝且零请求', async () => {
    const { ctx, urls } = replay({ [LIST_URL]: { data: fixture('experiments-wheat.json').payload } });
    const tool = tools().find((item) => item.name === 'gxa_list_experiments')!;
    await expect(tool.run({ species: 'Arabidopsis thaliana' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ species: 'Triticum aestivum', limit: 0 }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ species: 'Triticum aestivum', limit: 51 }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ species: 'Triticum aestivum', nope: 1 }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });
});

describe('gxa_expression_matrix', () => {
  it('下载 raw counts 写入本地文件 + manifest，报告 30 样本列与 TGACv1 ID', async () => {
    const text = readFileSync(path.join(FIXTURE_DIR, 'matrix-raw-counts-head.txt'), 'utf8');
    const { ctx, urls } = replay({ [MATRIX]: { data: text, bodyKind: 'text' } });
    const tool = tools().find((item) => item.name === 'gxa_expression_matrix')!;
    const out = await tool.run({ accession: 'E-MTAB-2137' }, ctx);
    expect(urls).toEqual([MATRIX]);
    expect(out.text).toContain('raw_counts');
    expect(out.text).toContain('30 个样本列');
    expect(out.text).toContain('ERR392055');
    expect(out.text).toContain('ERR392084');
    expect(out.text).toContain('TGACv1');
    expect(out.meta.dataState).toBe('DATA');
    expect(out.meta.bodyBytes).toBe(utf8Bytes(text));
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    const manifestPath = (out.raw as { file: string }).file.replace(/\.undecorated$/, '') + '.manifest.json';
    // manifest 文件名由工具决定；从 raw.file 的目录 + 固定命名规则复核
    const realManifest = path.join(path.dirname((out.raw as { file: string }).file), 'E-MTAB-2137-raw_counts.manifest.json');
    const parsed = JSON.parse(readFileSync(realManifest, 'utf8')) as {
      accession: string; format: string; bodyBytes: number; bodySha256: string; rows: number; columns: number;
      sampleColumns: number; sampleColumnFirst: string; sampleColumnLast: string; geneIdSample: string; geneIdSystem: string; local: { file: string };
    };
    expect(parsed.accession).toBe('E-MTAB-2137');
    expect(parsed.format).toBe('raw_counts');
    expect(parsed.bodyBytes).toBe(utf8Bytes(text));
    expect(parsed.bodySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.columns).toBe(31);
    expect(parsed.sampleColumns).toBe(30);
    expect(parsed.sampleColumnFirst).toBe('ERR392055');
    expect(parsed.sampleColumnLast).toBe('ERR392084');
    expect(parsed.rows).toBeGreaterThan(0);
    expect(parsed.geneIdSample).toMatch(/^TRIAE_CS42_/);
    expect(parsed.geneIdSystem).toContain('TGACv1');
    expect(manifestPath).toBeTruthy();
  });

  it('tpm（assay-group）不误标样本列名；manifest 记 g1/g3 列', async () => {
    const tpmUrl = 'https://ftp.ebi.ac.uk/pub/databases/microarray/data/atlas/experiments/E-MTAB-2137/E-MTAB-2137-tpms.tsv';
    const text = 'GeneID\tGene Name\tg1\tg2\tg3\nTraesCS1A01G000100\tX\t1\t2\t3\n';
    const { ctx, urls } = replay({ [tpmUrl]: { data: text, bodyKind: 'text' } });
    const tool = tools().find((item) => item.name === 'gxa_expression_matrix')!;
    const out = await tool.run({ accession: 'E-MTAB-2137', format: 'tpm' }, ctx);
    expect(urls).toEqual([tpmUrl]);
    expect(out.text).toContain('assay-group 列');
    expect(out.text).not.toContain('样本列名');
    const manifestPath = path.join(path.dirname((out.raw as { file: string }).file), 'E-MTAB-2137-tpm.manifest.json');
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { level: string; sampleColumnFirst: string; sampleColumnLast: string };
    expect(parsed.level).toBe('assay-group');
    expect(parsed.sampleColumnFirst).toBe('g1');
    expect(parsed.sampleColumnLast).toBe('g3');
  });

  it('缓存命中不重新联网；refresh=true 重新请求', async () => {
    const text = readFileSync(path.join(FIXTURE_DIR, 'matrix-raw-counts-head.txt'), 'utf8');
    const first = replay({ [MATRIX]: { data: text, bodyKind: 'text' } });
    const list = tools();
    const tool = list.find((item) => item.name === 'gxa_expression_matrix')!;
    await tool.run({ accession: 'E-MTAB-2137' }, first.ctx);
    const second = replay({});
    const cached = await tool.run({ accession: 'E-MTAB-2137' }, second.ctx);
    expect(second.urls).toHaveLength(0);
    expect(cached.text).toContain('命中本地缓存');
    expect(cached.text).toContain('ERR392055');
    expect(cached.text).toContain('ERR392084');
    const third = replay({ [MATRIX]: { data: text, bodyKind: 'text' } });
    await tool.run({ accession: 'E-MTAB-2137', refresh: true }, third.ctx);
    expect(third.urls).toEqual([MATRIX]);
  });

  it('非法 accession / format：本地拒绝且零请求', async () => {
    const { ctx, urls } = replay({});
    const tool = tools().find((item) => item.name === 'gxa_expression_matrix')!;
    await expect(tool.run({ accession: 'not-an-accession' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(tool.run({ accession: 'E-MTAB-2137', format: 'counts' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });

  it('矩阵 404：可读错误，不落盘、不把 404 当空矩阵', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('<html>404</html>', {
      status: 404, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const tool = tools().find((item) => item.name === 'gxa_expression_matrix')!;
    const err = await tool.run({ accession: 'E-MTAB-2137' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('404');
    expect(((err as UpstreamError).meta).status).toBe(404);
    expect(((err as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
  });
});

describe('gxa_annotate_samples', () => {
  it('configuration.xml：30 assay / 7 group / 28 生物学重复；g2 的 6 assay 合并为 4 个重复', async () => {
    const config = fixture('configuration-E-MTAB-2137.json');
    const { ctx, urls } = replay({ [CONFIG]: { data: config.rawBody, bodyKind: 'text', contentType: 'application/xml' } });
    const tool = tools().find((item) => item.name === 'gxa_annotate_samples')!;
    const out = await tool.run({ accession: 'E-MTAB-2137' }, ctx);
    expect(urls).toEqual([CONFIG]);
    expect(out.text).toContain('30 个 assay / 7 个 assay group / 28 个生物学重复');
    expect(out.text).toContain('g2');
    expect(out.text).toContain('ERR392082');
    expect(out.text).toContain('技术重复');
    expect(out.text).toContain('对得上');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    const raw = out.raw as { groups: number; assays: number; biological_replicates: number; technical_pairs: unknown[] };
    expect(raw.groups).toBe(7);
    expect(raw.assays).toBe(30);
    expect(raw.biological_replicates).toBe(28);
    expect(raw.technical_pairs).toHaveLength(2);
  });

  it('非法 accession：本地拒绝且零请求', async () => {
    const { ctx, urls } = replay({});
    const tool = tools().find((item) => item.name === 'gxa_annotate_samples')!;
    await expect(tool.run({ accession: 'bad' }, ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });

  it('configuration.xml 结构漂移（没有 assay_group）时报错而不是返回空分组', () => {
    expect(() => parseConfigurationXml('<configuration></configuration>', CONFIG))
      .toThrow(/没有 <assay_group>/);
  });

  it('configuration.xml 不可达时改用 GXA JSON 详情：组/重复/因子值可见，并声明逐样本映射拿不到', async () => {
    const detail = fixture('experiment-E-MTAB-2137.json');
    const { ctx, urls } = replay({ [DETAIL]: { data: detail.payload, contentType: 'application/json' } });
    const tool = tools().find((item) => item.name === 'gxa_annotate_samples')!;
    const out = await tool.run({ accession: 'E-MTAB-2137' }, ctx);
    expect(urls).toEqual([CONFIG, DETAIL]);
    expect(out.text).toContain('configuration.xml 本次不可达');
    expect(out.text).toContain('只给组级汇总');
    expect(out.text).toContain('assay→group 的逐样本映射只在 configuration.xml');
    expect(out.text).toContain('gxa_expression_matrix');
    const raw = out.raw as { degraded: boolean; code: string; groups: number; samples_available: boolean; endpoint: string; tried_at: string };
    expect(raw.degraded).toBe(true);
    expect(raw.code).toBe('upstream_unreachable');
    expect(raw.groups).toBe(7);
    expect(raw.samples_available).toBe(false);
    expect(raw.endpoint).toBe(CONFIG);
    expect(raw.tried_at).toMatch(/^202\d-/);
  });

  it('configuration.xml 与 JSON 详情都不可达：返回 code+endpoint+tried_at，不静默空', async () => {
    const { ctx } = replay({});
    const tool = tools().find((item) => item.name === 'gxa_annotate_samples')!;
    const out = await tool.run({ accession: 'E-MTAB-2137' }, ctx);
    expect(out.text).toContain('upstream_unreachable');
    expect(out.text).toContain(CONFIG);
    expect(out.text).toContain('本次不是 0 条');
    expect(out.meta.dataState).toBe('UPSTREAM_UNREACHABLE');
    expect((out.raw as { alternative: string }).alternative).toBe('gxa_expression_matrix');
  });
});

describe('失败路径（六态；共享层真实分类）', () => {
  const listTool = () => tools().find((item) => item.name === 'gxa_list_experiments')!;

  it('502：UPSTREAM_UNREACHABLE，错误含状态码；不吞异常', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('bad gateway', {
      status: 502, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await listTool().run({ species: 'Triticum aestivum' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('502');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('429：报限流并透出 Retry-After；不当成空结果', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('slow down', {
      status: 429, headers: { 'content-type': 'text/plain', 'retry-after': '1' },
    })) as Fetcher;
    const err = await listTool().run({ species: 'Triticum aestivum' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('429');
    expect(((err as UpstreamError).meta).retryAfter).toBe('1');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('200 空正文：AMBIGUOUS_NO_DATA；不写“不存在”', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('', {
      status: 200, headers: { 'content-type': 'application/json' },
    })) as Fetcher;
    const err = await listTool().run({ species: 'Triticum aestivum' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('空正文');
    expect((err as Error).message).not.toContain('不存在');
    expect(((err as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('200 HTML：不把 HTML 当 JSON；UPSTREAM_UNREACHABLE', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('<html>oops</html>', {
      status: 200, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await listTool().run({ species: 'Triticum aestivum' }, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('不是合法 JSON');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('400 not-found 哨兵：NO_DATA_CONFIRMED，不许降级为 AMBIGUOUS', () => {
    const notfound = fixture('experiment-notfound-400.json');
    const evidence = classifyResponse({
      url: 'https://www.ebi.ac.uk/gxa/json/experiments/E-MTAB-9999999',
      status: 400,
      parsed: notfound.payload,
      contentType: 'application/json;charset=UTF-8',
    });
    expect(evidence.state).toBe('NO_DATA_CONFIRMED');
    expect(evidence.sentinel).toContain('Experiment with accession');
  });

  it('同一 400 形态但 error 句不匹配：仍 AMBIGUOUS（不把 400 全判成“没有”）', () => {
    const evidence = classifyResponse({
      url: 'https://www.ebi.ac.uk/gxa/json/experiments/E-MTAB-9999999',
      status: 400,
      parsed: { error: 'Bad request' },
    });
    expect(evidence.state).toBe('AMBIGUOUS_NO_DATA');
  });
});

describe('GXA probe 与 fixture 证据', () => {
  it('probe：详情 JSON 的 accession/species/columnHeaders 结构齐全', () => {
    const detail = fixture('experiment-E-MTAB-2137.json');
    expect(() => validateProbe(detail.payload)).not.toThrow();
    expect(() => validateProbe({})).toThrow();
  });

  it('fixture 声明了真实请求与原体哈希；列表投影没有 rawBody', () => {
    for (const name of ['experiment-E-MTAB-2137.json', 'configuration-E-MTAB-2137.json', 'experiment-notfound-400.json']) {
      const entry = fixture(name);
      expect(entry.capture?.sourceSha256, name).toMatch(/^[0-9A-F]{64}$/);
      expect(entry.capture?.rawBodySource, name).toBe('re-collected');
      expect(entry.rawBody, name).toBeTruthy();
    }
    const list = fixture('experiments-wheat.json');
    expect(list.rawBody).toBeUndefined();
    expect(list.capture?.note).toContain('来源未核实');
  });

  it('parseExperiments 字段缺失时抛错，不返回空数组兜底', () => {
    expect(() => parseExperiments({})).toThrow(/experiments/);
    expect(() => parseExperiments({ experiments: [{ species: 'Triticum aestivum' }] })).toThrow(/experimentAccession/);
  });

  it('manifest 只声明小麦，许可与版本口径已写', () => {
    expect(manifest.species).toEqual(['Triticum aestivum']);
    expect(manifest.versionNote).toContain('not declared upstream');
    expect(manifest.caveats.join('\n')).toContain('CC BY 4.0');
  });
});
