import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { classifyResponse } from '../src/core/state.js';
import type { Fetcher, HttpResult, ToolContext } from '../src/core/types.js';
import { manifest } from '../src/sources/orthodb/manifest.js';
import { validateProbe } from '../src/sources/orthodb/probe.js';
import {
  createOrthodbTools,
  normalizeOgId,
  parseSearch,
  parseTab,
} from '../src/sources/orthodb/tools.js';

const FIXTURE_DIR = path.join(process.cwd(), 'src', 'sources', 'orthodb', 'fixtures');
const fixture = (name: string) => JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), 'utf8')) as {
  capture: { url: string; status: number; bodyBytes: number; sourceSha256: string };
  payload: unknown;
  rawBody: string;
};
const tabText = readFileSync(path.join(FIXTURE_DIR, 'tab-1000254at33090.tsv'), 'utf8');

const SEARCH = 'https://data.orthodb.org/v13/search?take=5&skip=0&query=Arabidopsis&level=33090';
const GROUP = 'https://data.orthodb.org/v13/group?id=1000254at33090';
const TAB = 'https://data.orthodb.org/v13/tab?id=1000254at33090';
const RELEASE_V13 = 'https://data.orthodb.org/v13/orthodb_release_id';
const RELEASE_CURRENT = 'https://data.orthodb.org/current/orthodb_release_id';
const RELEASE_V12 = 'https://data.orthodb.org/v12/orthodb_release_id';
const SPECIES = 'https://data.orthodb.org/v13/species?clade=33090';

const tmpDirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'orthodb-test-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Route {
  data: unknown;
  status?: number;
  bodyKind?: 'json' | 'text' | 'empty';
  contentType?: string;
}

function replay(routes: Record<string, Route>): { ctx: ToolContext; urls: string[] } {
  const urls: string[] = [];
  const http = (async (url: string): Promise<HttpResult> => {
    urls.push(url);
    const hit = routes[url];
    if (!hit) throw new Error(`测试没有登记这个 URL：${url}`);
    const status = hit.status ?? 200;
    const body = hit.bodyKind === 'text' ? String(hit.data) : undefined;
    const parsed = hit.bodyKind === 'text' || hit.bodyKind === 'empty' ? undefined : hit.data;
    const evidence = classifyResponse({
      url,
      status,
      ...(body === undefined ? {} : { body, bodyKind: 'text' as const }),
      ...(parsed === undefined ? {} : { parsed }),
      ...(hit.contentType === undefined ? {} : { contentType: hit.contentType }),
    });
    return {
      data: hit.data,
      url,
      status,
      durationMs: 12,
      attempts: 1,
      contentType: hit.contentType ?? (hit.bodyKind === 'text' ? 'text/plain' : 'application/json'),
      ...(hit.bodyKind === undefined ? {} : { bodyKind: hit.bodyKind }),
      bodyBytes: typeof hit.data === 'string' ? utf8Bytes(hit.data) : 2048,
      dataState: evidence.state,
      dataStateEvidence: evidence,
    };
  }) as Fetcher;
  return { ctx: { http }, urls };
}

function tools() {
  return createOrthodbTools({ cacheRoot: tempRoot(), now: () => 1_700_000_000_000 });
}

function tool(name: string) {
  return tools().find((item) => item.name === name)!;
}

describe('OrthoDB 工具 schema 与注册名', () => {
  it('三个工具都以 orthodb_ 开头，parameters 是 object 且禁止额外参数', () => {
    const list = tools();
    expect(list.map((item) => item.name).sort()).toEqual([
      'orthodb_og', 'orthodb_search', 'orthodb_species',
    ]);
    for (const item of list) {
      expect(item.name.startsWith('orthodb_')).toBe(true);
      expect(item.parameters.type).toBe('object');
      expect(item.parameters.additionalProperties).toBe(false);
      expect(item.description.length).toBeGreaterThan(40);
    }
  });

  it('OG ID：接受 v10+ 形式并小写归一；EOG 旧编号本地拒绝且零请求', () => {
    expect(normalizeOgId('1000254at33090')).toBe('1000254at33090');
    expect(normalizeOgId(' 389263AT33090 ')).toBe('389263at33090');
    expect(() => normalizeOgId('EOG091N0Q1')).toThrow(/v10 之前/);
    expect(() => normalizeOgId('1000254')).toThrow(InvalidArgumentError);
  });
});

describe('orthodb_search', () => {
  it('Viridiplantae 搜索：level=33090、总数/本页/OG 字段齐全，输出有界', async () => {
    const search = fixture('search-arabidopsis-v13.json');
    const { ctx, urls } = replay({ [SEARCH]: { data: search.payload } });
    const out = await tool('orthodb_search').run({ query: 'Arabidopsis', level: 33090, take: 5 }, ctx);
    expect(urls).toEqual([SEARCH]);
    expect(out.text).toContain('count=23357');
    expect(out.text).toContain('本页 5 条');
    expect(out.text).toContain('389263at33090');
    expect(out.text).toContain('Viridiplantae');
    expect(out.text).toContain('OG 是直系同源组');
    expect(out.text).not.toContain('Pfam/InterPro 家族');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
    expect((out.raw as { total: number }).total).toBe(23357);
  });

  it('count=0 + data=null：NO_DATA_SENTINEL，不写“不存在”', async () => {
    const empty = fixture('search-empty-v13.json');
    const url = 'https://data.orthodb.org/v13/search?take=10&skip=0&query=zzzz_no_such_term_orthodb_xyz&level=33090';
    const { ctx } = replay({ [url]: { data: empty.payload } });
    const out = await tool('orthodb_search').run({ query: 'zzzz_no_such_term_orthodb_xyz', level: 33090 }, ctx);
    expect(out.text).toContain('count=0');
    expect(out.text).toContain('没有匹配');
    expect(out.text).toContain('不等于该关键词在 OrthoDB 全库没有记录');
    expect(out.text).not.toContain('不存在');
    expect(out.meta.dataState).toBe('NO_DATA_SENTINEL');
  });

  it('skip 越过本页末尾：报“不是 0 条命中”，不冒充空结果', async () => {
    const url = 'https://data.orthodb.org/v13/search?take=10&skip=99999&query=Arabidopsis&level=33090';
    const { ctx } = replay({
      [url]: { data: { data: null, count: '23357', status: 'ok', bigdata: null, message: null } },
    });
    const out = await tool('orthodb_search').run({ query: 'Arabidopsis', level: 33090, skip: 99999 }, ctx);
    expect(out.text).toContain('越过本页末尾');
    expect(out.text).toContain('不是 0 条命中');
  });

  it('data=[] + count>0（分页越过末尾的另一种形态）：仍报 page-empty，不判结构错误', async () => {
    const url = 'https://data.orthodb.org/v13/search?take=10&skip=99999&query=Arabidopsis&level=33090';
    const { ctx } = replay({
      [url]: { data: { data: [], count: '23357', status: 'ok', bigdata: [], message: null } },
    });
    const out = await tool('orthodb_search').run({ query: 'Arabidopsis', level: 33090, skip: 99999 }, ctx);
    expect(out.text).toContain('越过本页末尾');
    expect(out.text).toContain('不是 0 条命中');
  });

  it('query / species / level 全缺 → 本地拒绝，零请求', async () => {
    const { ctx, urls } = replay({});
    await expect(tool('orthodb_search').run({ take: 5 }, ctx)).rejects.toThrow(InvalidArgumentError);
    expect(urls).toHaveLength(0);
  });

  it('bigdata 与 data 长度不一致 → 结构错误，不降级成空表', () => {
    expect(() => parseSearch({
      data: ['1at33090'], count: '1', status: 'ok',
      bigdata: [],
    }, 'https://data.orthodb.org/v13/search')).toThrow(/长度/);
  });
});

describe('orthodb_og', () => {
  it('返回注释/成员/物种分布，完整 TSV 落盘且 manifest 可复核', async () => {
    const group = fixture('group-1000254at33090.json');
    const { ctx, urls } = replay({
      [GROUP]: { data: group.payload },
      [TAB]: { data: tabText, bodyKind: 'text', contentType: 'text/plain; charset=utf-8' },
    });
    const out = await tool('orthodb_og').run({ og_id: '1000254at33090' }, ctx);
    expect(urls).toEqual([GROUP, TAB]);
    expect(out.text).toContain('EF-hand domain');
    expect(out.text).toContain('组内物种 3');
    expect(out.text).toContain('层级总物种 413');
    expect(out.text).toContain('Gossypium trilobum');
    expect(out.text).toContain('Gotri_022497');
    expect(out.text).toContain('成员表已落盘');
    expect(out.text).toContain('不等于 Pfam/InterPro 结构域家族');
    expect(out.meta.dataState).toBe('DATA');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);

    const raw = out.raw as {
      cache: { tsv: string; manifest: string; sha256: string; bytes: number };
      member_rows: number;
      member_species: number;
    };
    expect(raw.member_rows).toBe(3);
    expect(raw.member_species).toBe(3);
    expect(existsSync(raw.cache.tsv)).toBe(true);
    expect(existsSync(raw.cache.manifest)).toBe(true);
    const written = readFileSync(raw.cache.tsv, 'utf8');
    expect(written).toBe(tabText);
    expect(createHash('sha256').update(written, 'utf8').digest('hex')).toBe(raw.cache.sha256);
    const manifestWritten = JSON.parse(readFileSync(raw.cache.manifest, 'utf8')) as Record<string, unknown>;
    expect(manifestWritten.license).toBe('CC BY 4.0');
    expect(manifestWritten.tab_request).toContain('/v13/tab?id=1000254at33090');
    expect(manifestWritten.row_count).toBe(3);
  });

  it('200 + data:null：AMBIGUOUS_NO_DATA，不判成“OG 不存在”，也不请求 /tab', async () => {
    const group = fixture('group-null-v13.json');
    const { ctx, urls } = replay({ [GROUP]: { data: group.payload } });
    const err = await tool('orthodb_og').run({ og_id: '1000254at33090' }, ctx).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamShapeError);
    expect((err as Error).message).toContain('200 + JSON null');
    expect((err as Error).message).toContain('不把它判成');
    expect(((err as UpstreamShapeError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
    expect((err as UpstreamShapeError).dataState).toBe('AMBIGUOUS_NO_DATA');
    expect(urls).toEqual([GROUP]);
  });

  it('group id 与请求不一致 / tab 只有表头 / tab 列数漂移：都抛结构错误', async () => {
    const group = fixture('group-1000254at33090.json');
    const wrong = JSON.parse(JSON.stringify(group.payload)) as { data: { id: string } };
    wrong.data.id = '9999at33090';
    const first = replay({ [GROUP]: { data: wrong } });
    await expect(tool('orthodb_og').run({ og_id: '1000254at33090' }, first.ctx)).rejects.toThrow(/不一致/);

    const headerOnly = 'pub_og_id\tog_name\tlevel_taxid\torganism_taxid\torganism_name\tpub_gene_id\tdescription\n';
    const second = replay({
      [GROUP]: { data: group.payload },
      [TAB]: { data: headerOnly, bodyKind: 'text' },
    });
    await expect(tool('orthodb_og').run({ og_id: '1000254at33090' }, second.ctx)).rejects.toThrow(/只有表头/);

    const sixColumns = 'pub_og_id\tog_name\tlevel_taxid\torganism_taxid\torganism_name\tpub_gene_id\n';
    const third = replay({
      [GROUP]: { data: group.payload },
      [TAB]: { data: sixColumns, bodyKind: 'text' },
    });
    await expect(tool('orthodb_og').run({ og_id: '1000254at33090' }, third.ctx)).rejects.toThrow(/表头/);
  });

  it('pub_gene_id 在同一物种内重复不是错误：保留全部成员行并计数', () => {
    const table = parseTab(
      'pub_og_id\tog_name\tlevel_taxid\torganism_taxid\torganism_name\tpub_gene_id\tdescription\n'
        + '1000254at33090\tX\t33090\t39946_0\tOryza sativa Indica Group\tLRIT1\tdesc A\n'
        + '1000254at33090\tX\t33090\t39946_0\tOryza sativa Indica Group\tLRIT1\tdesc B\n',
      '1000254at33090',
      TAB,
    );
    expect(table.rows).toHaveLength(2);
    expect(table.species).toHaveLength(1);
    expect(table.repeatedGeneIdRows).toBe(1);
  });

  it('tab 的 OG id / 物种 taxon 格式不对：抛错而不是返回空表', () => {
    expect(() => parseTab(
      'pub_og_id\tog_name\tlevel_taxid\torganism_taxid\torganism_name\tpub_gene_id\tdescription\n'
        + '9999at33090\tX\t33090\t3702_0\tA\tG1\tD\n',
      '1000254at33090',
      TAB,
    )).toThrow(/不一致/);
    expect(() => parseTab(
      'pub_og_id\tog_name\tlevel_taxid\torganism_taxid\torganism_name\tpub_gene_id\tdescription\n'
        + '1000254at33090\tX\t33090\t3702\tA\tG1\tD\n',
      '1000254at33090',
      TAB,
    )).toThrow(/taxid_version/);
  });
});

describe('orthodb_species', () => {
  function speciesRoutes() {
    const species = fixture('species-viridiplantae-v13.json');
    return {
      [RELEASE_V13]: { data: 'v13.0' },
      [RELEASE_CURRENT]: { data: 'v13.0' },
      [RELEASE_V12]: { data: 'v12.2' },
      [SPECIES]: { data: species.payload },
    };
  }

  it('报当前 v13.0 / 旧版 v12.2 / 413 个 Viridiplantae 物种与四个作物 taxon_id', async () => {
    const { ctx, urls } = replay(speciesRoutes());
    const out = await tool('orthodb_species').run({ keyword: 'Triticum', take: 10 }, ctx);
    expect(urls).toEqual([RELEASE_V13, RELEASE_CURRENT, RELEASE_V12, SPECIES]);
    expect(out.text).toContain('当前默认：v13.0');
    expect(out.text).toContain('v12 旧版：v12.2');
    expect(out.text).toContain('共 413 个');
    expect(out.text).toContain('Triticum aestivum');
    expect(out.text).toContain('4565_0');
    expect(out.text).toContain('taxid_version');
    expect(out.text).toContain('没有给发布日期');
    expect(utf8Bytes(out.text)).toBeLessThanOrEqual(4096);
  });

  it('关键词 0 匹配：说目录匹配为 0，不说该物种不存在', async () => {
    const { ctx } = replay(speciesRoutes());
    const out = await tool('orthodb_species').run({ keyword: 'NoSuchPlantXyz' }, ctx);
    expect(out.text).toContain('本地匹配 0 个');
    expect(out.text).not.toContain('NoSuchPlantXyz 不存在');
  });

  it('include_legacy=false：不查 v12 release_id', async () => {
    const routes = speciesRoutes();
    delete (routes as Record<string, unknown>)[RELEASE_V12];
    const { ctx, urls } = replay(routes);
    const out = await tool('orthodb_species').run({ include_legacy: false }, ctx);
    expect(urls).not.toContain(RELEASE_V12);
    expect(out.text).not.toContain('v12 旧版');
  });
});

describe('失败路径（六态；共享层真实分类）', () => {
  const search = () => tool('orthodb_search');
  const args = { query: 'Arabidopsis', level: 33090 };

  it('502：UPSTREAM_UNREACHABLE，错误含状态码；不吞异常', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('bad gateway', {
      status: 502, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await search().run(args, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('502');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('429：报限流并透出 Retry-After；不当成空结果', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('slow down', {
      status: 429, headers: { 'content-type': 'text/plain', 'retry-after': '1' },
    })) as Fetcher;
    const err = await search().run(args, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('429');
    expect(((err as UpstreamError).meta).retryAfter).toBe('1');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('200 空正文：AMBIGUOUS_NO_DATA；不写“不存在”', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('', {
      status: 200, headers: { 'content-type': 'application/json' },
    })) as Fetcher;
    const err = await search().run(args, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('没有可判定的数据载荷');
    expect((err as Error).message).not.toContain('不存在');
    expect(((err as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('200 HTML：不把 HTML 当 JSON；UPSTREAM_UNREACHABLE', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('<html>oops</html>', {
      status: 200, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await search().run(args, { http }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('不是合法 JSON');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
  });

  it('404 /og（端点不存在）：AMBIGUOUS_NO_DATA，不判“OG 不存在”', async () => {
    const notFound = fixture('og-404-v13.json');
    const http = createFetcher({ retries: 0 }, async () => new Response(JSON.stringify(notFound.payload), {
      status: 404, headers: { 'content-type': 'application/json' },
    })) as Fetcher;
    const err = await tool('orthodb_og').run({ og_id: '1000254at33090' }, { http })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('404');
    expect(((err as UpstreamError).meta).dataState).toBe('AMBIGUOUS_NO_DATA');
  });

  it('整包 403：UPSTREAM_UNREACHABLE（不是“无数据”）；本仓没有任何 bulk 工具', async () => {
    const http = createFetcher({ retries: 0 }, async () => new Response('<html>403</html>', {
      status: 403, headers: { 'content-type': 'text/html' },
    })) as Fetcher;
    const err = await http('https://data.orthodb.org/v12/download/').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as Error).message).toContain('403');
    expect(((err as UpstreamError).meta).dataState).toBe('UPSTREAM_UNREACHABLE');
    expect(tools().map((item) => item.name)).not.toContain('orthodb_bulk_download');
  });
});

describe('probe 与 fixture 证据', () => {
  it('probe：search 的 status/count/data/bigdata 与 at33090 层级齐全', () => {
    const search = fixture('search-arabidopsis-v13.json');
    expect(() => validateProbe(search.payload)).not.toThrow();
    expect(() => validateProbe({})).toThrow(/status/);
    const wrong = JSON.parse(JSON.stringify(search.payload)) as {
      bigdata: Array<{ id: string; level_name: string }>;
    };
    wrong.bigdata[0]!.id = '389263at2759';
    wrong.bigdata[0]!.level_name = 'Eukaryota';
    expect(() => validateProbe(wrong)).toThrow(/at33090|Viridiplantae/);
  });

  it('fixture 声明了真实请求、状态、字节与原体哈希', () => {
    for (const name of [
      'search-arabidopsis-v13.json',
      'search-empty-v13.json',
      'group-1000254at33090.json',
      'group-null-v13.json',
      'og-404-v13.json',
      'species-viridiplantae-v13.json',
    ]) {
      const item = fixture(name);
      const actual = createHash('sha256').update(item.rawBody, 'utf8').digest('hex');
      expect(actual, name).toBe(item.capture.sourceSha256);
      expect(item.capture.bodyBytes).toBe(utf8Bytes(item.rawBody));
    }
  });

  it('manifest：T1 / 四作物 / 403 与 CC BY 4.0 口径都在', () => {
    expect(manifest.tier).toBe('T1');
    expect(manifest.docs).toContain('orthodb_v13_userguide');
    expect(manifest.species).toEqual([
      'Triticum aestivum', 'Oryza sativa', 'Zea mays', 'Arabidopsis thaliana',
    ]);
    expect(manifest.versionNote).toContain('v13.0');
    expect(manifest.versionNote).toContain('v12.2');
    const caveats = (manifest.caveats ?? []).join('\n');
    expect(caveats).toContain('403');
    expect(caveats).toContain('CC BY 4.0');
    expect(caveats).toContain('OG ≠ 基因家族');
    expect(caveats).toContain('present_in');
  });
});
