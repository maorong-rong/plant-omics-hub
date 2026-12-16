import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeError, InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../src/core/errors.js';
import { invokeTool } from '../src/core/invoke.js';
import type { Fetcher, ToolDefinition } from '../src/core/types.js';
import { Native3Backend } from '../src/native3/backend.js';
import { registry } from '../src/sources/index.js';
import { validateProbe } from '../src/sources/plantomicsdb/probe.js';

const dir = join(process.cwd(), 'src/sources/plantomicsdb/fixtures');
const read = (path: string) => readFileSync(path, 'utf8');
const fixture = (name: string) => JSON.parse(read(join(dir, name + '.json'))).payload;
const def = (name: string) => registry.getTool('plantomicsdb_' + name)!;
const secret = '/mnt/y4t/private/data';
const dataset_id = 'BGI_ZH11';
const genome_id = 'G001124';
const gene_id = 'Agrun00g000010';
const panel = 'ApiaceaeDB_180';
const bulk = 'PPRD_Arabidopsis';
const interval = { chrom: 'AgrCh01', start: 1, end: 1000 };
const medium = { dataset_id: bulk, genes: 'AT1G01010', limit: 120 };
let root: string;
let urls: string[];

beforeEach(() => {
  vi.stubEnv('PLANTOMICSDB_API_BASE', undefined);
  root = mkdtempSync(join(tmpdir(), 'plant-test-'));
  urls = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function replay(...responses: unknown[]): Fetcher {
  return async <T>(url: string, opts?: { method?: string }) => {
    expect(opts?.method).toBe('GET');
    urls.push(url);
    expect(responses.length).toBeGreaterThan(0);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    const data = typeof next === 'string' ? fixture(next) : next;
    if (data?.provenance && typeof data.provenance === 'object') data.provenance.data_root = secret;
    return { data: data as T, url, durationMs: 1, status: 200, attempts: 1 };
  };
}
function call(name: string, args: Record<string, unknown>, ...responses: unknown[]) {
  return invokeTool(def(name), args, { http: replay(...responses), spillDir: root });
}
const fileList = () => existsSync(join(root, 'plantomicsdb')) ? readdirSync(join(root, 'plantomicsdb')) : [];

describe('plantomicsdb 动态目录和来源', () => {
  it('8 个严格 schema，动态 ID、域和物种没有枚举，探活验证身份和数据库', () => {
    const tools = registry.getSource('plantomicsdb')!.tools;
    expect(tools).toHaveLength(8);
    for (const t of tools) {
      expect(t.parameters.additionalProperties).toBe(false);
      for (const key of ['dataset_id', 'domain', 'species', 'genome_id']) {
        const field = t.parameters.properties?.[key];
        if (field) {
          expect(field.type).toBe('string');
          expect(field.enum).toBeUndefined();
        }
      }
    }
    validateProbe(fixture('health'));
    for (const key of ['service', 'status', 'db']) {
      expect(() => validateProbe({ ...fixture('health'), [key]: 'broken' })).toThrow();
    }
    for (const path of readdirSync(dir)) expect(read(join(dir, path))).not.toMatch(/\/mnt\/|data_root|source_path|root_path/);
  });

  it('实时读元数据和最新更新，支持新域、更新版本与 HTTPS 前缀', async () => {
    vi.stubEnv('PLANTOMICSDB_API_BASE', ' https://example.org/db/// ');
    const meta = fixture('meta');
    meta.data.datasets_by_domain.push({ domain: 'new_domain', n: 10 });
    meta.data.schema_version = meta.provenance.schema_version = '3.9';
    const out = await call('overview', {}, meta, 'latest');
    expect(urls).toEqual(['https://example.org/db/api/v1/meta', 'https://example.org/db/api/v1/changelog/latest']);
    for (const key of ['new_domain', 'datasets_by_status', 'status_meaning', 'schema_version=3.9',
      'built_at=', 'changelog/latest', '179101', '2458']) expect(out.text).toContain(key);
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  it.each(['file:///data', 'ftp://api.test', 'http://', 'https://u:p@api.test', 'https://api.test?a=b', '   '])(
    '拒绝非法地址 %s', async base => {
      vi.stubEnv('PLANTOMICSDB_API_BASE', base);
      await expect(call('overview', {})).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(urls).toHaveLength(0);
    });

  it('五种筛选完整透传，物种空页和小页都提示 q', async () => {
    const params = { domain: 'future', q: 'rice & tea', species: 'new_sp', status: 'ready', genome_id, offset: 0, limit: 2 };
    for (const f of ['datasets-empty', 'datasets']) {
      const res = await call('search_datasets', params, f);
      const query = new URL(urls.at(-1)!).searchParams;
      for (const [k,v] of Object.entries(params)) expect(query.get(k)).toBe(String(v));
      expect(res.text).toMatch(/species_id.*null.*改用 q/);
      if (f === 'datasets-empty') expect(res.meta.dataState).toBe('AMBIGUOUS_NO_DATA');
    }
    expect(fileList()).toHaveLength(0);
  });

  it('详情和资产、自由文本与落盘均不泄露路径', async () => {
    const dataset_id = 'PPRD_Soybean';
    const detail = fixture('dataset');
    detail.data.dataset.description = 'host ' + secret;
    detail.data.access = { hint: secret };
    const info = await call('search_datasets', { dataset_id }, detail);
    const assets = fixture('assets');
    assets.data[0].path = secret;
    assets.data[0].format = secret;
    const out = await call('search_datasets', { dataset_id, action: 'assets', limit: 2 }, assets);
    expect(urls[1]).toMatch(/datasets\/PPRD_Soybean\/assets\?limit=2$/);
    expect(out.text).toContain('annotation_fai');
    expect(JSON.stringify([info, out])).not.toContain(secret);
  });

  it('组装分层、样本属性与两种数据集过滤路径', async () => {
    expect((await call('search_datasets', { action: 'genomes', has_db: 0 }, 'genomes')).text).toContain('has_db=0');
    expect((await call('search_datasets', { action: 'genome', genome_id: 'G001474' }, 'genome')).text).toContain('基因注释库');
    await call('search_samples', { dataset_id: 'PPRD_Soybean', limit: 1 }, 'dataset-samples');
    await call('search_samples', { dataset_id: panel, tissue: 'leaf', stage: 'flower', treatment: 'salt',
      cultivar: 'A', platform: 'B' }, 'samples');
    const res = await call('search_samples', { sample_id: panel + ':C001' }, 'sample');
    expect(res.text).toContain('vcf_column');
    expect(urls[0]).toMatch(/genomes\?has_db=0$/);
    expect(urls[1]).toMatch(/genomes\/G001474$/);
    expect(urls[2]).toMatch(/datasets\/PPRD_Soybean\/samples\?limit=1$/);
    expect(Object.fromEntries(new URL(urls[3]!).searchParams)).toEqual({ dataset: panel, tissue: 'leaf',
      stage: 'flower', treatment: 'salt', cultivar: 'A', platform: 'B' });
    expect(urls[4]).toMatch(/samples\/ApiaceaeDB_180%3AC001$/);
  });

  it('位置只筛当前页，闭区间边界可命中，功能注释限量', async () => {
    const res = await call('search_genes', { genome_id, q: 'mTERF', chrom: 'AgrCh00', start: 5734, end: 6000 }, 'genes');
    expect(res.text).toContain('当前候选页');
    expect(res.raw).toHaveLength(1);
    expect(urls[0]).toMatch(/genes\?q=mTERF$/);
    const out = await call('get_gene_info', { genome_id, gene_id }, 'gene', 'annotations');
    expect(urls[2]).toBe(urls[1] + '/annotations');
    expect(out.text).toContain('n_exons');
    expect((out.raw as { blast: unknown[] }).blast).toHaveLength(3);
    expect(out.text).not.toContain('sequences');
  });

  it('表达缺失值保留 null，面板区间与按基因两条路径都有效', async () => {
    const result = await call('query_expression', { dataset_id: bulk, genes: 'AT1G01010, AT1G01020',
      samples: 'DRX007662', limit: 5 }, 'expression');
    expect(result.raw).toEqual(fixture('expression').data.rows);
    expect(urls[0]).toContain('dataset=PPRD_Arabidopsis&genes=AT1G01010%2CAT1G01020&samples=DRX007662&limit=5');
    const out = await call('query_variants', { dataset_id: panel, ...interval, samples: 'C001,C002', max_records: 3 }, 'variants');
    expect(out.text).toContain('truncated=true');
    expect(out.text).toContain('"C001":"./."');
    expect(urls[1]).toContain('chrom=AgrCh01&start=1&end=1000&samples=C001%2CC002&max_records=3');
    await call('query_variants', { dataset_id: panel, genes: 'Agrc02g015140', max_records: 3 }, 'variants-gene');
    expect(urls[2]).toContain('genes=Agrc02g015140');
  });

  it('图谱索引、未注释、分布、基因、表达及出图指针', async () => {
    const list = await call('query_singlecell', { action: 'list', q: 'ZH11', limit: 1 }, 'atlases');
    expect(list.text).toMatch(/已建单细胞查询索引.*原始登记/);
    const detail = await call('query_singlecell', { action: 'detail', dataset_id: 'PLANTSCR_PRJCA014345' }, 'atlas-unannotated');
    expect(detail.text).toContain('尚未注释');
    for (const [action, f] of [['detail','atlas'], ['celltypes','celltypes'], ['genes','atlas-genes']]) {
      expect((await call('query_singlecell', { action, dataset_id }, f)).raw).toHaveLength(action === 'genes' ? 3 : 53);
    }
    const expr = fixture('atlas-expression');
    expr.data.matrix.path = secret;
    const out = await call('query_singlecell', { dataset_id, action: 'expression', genes: 'ZH01G00010' }, expr);
    expect(out.raw).toEqual(expr.data.rows);
    expect(out.text).toContain('plot/dot?genes=ZH01G00010');
    expect(out.text).toContain('plot/umap?gene=ZH01G00010');
    expect(out.text).toContain('409 gene_not_in_panel');
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(urls).toHaveLength(6);
    expect(urls.join()).not.toContain('/plot/');
  });
});

describe('参数、报文和状态', () => {
  const invalid: [string, Record<string, unknown>][] = [
    ['overview', { unknown: true }], ['search_datasets', { domain: [] }],
    ['search_datasets', { action: 'assets' }], ['search_samples', { sample_id: '..' }],
    ['search_samples', { tissue: 'root', sample_id: 'x' }], ['search_genes', { genome_id, q: 'ab' }],
    ['get_gene_info', { genome_id, gene_id: 'x/y' }], ['query_expression', { dataset_id: bulk, genes: 'a,,b' }],
    ['query_variants', { dataset_id: panel, ...interval, genes: 'x' }],
    ['query_variants', { dataset_id: panel, ...interval, end: 0 }],
    ['query_variants', { dataset_id: panel, start: 1 }],
    ['query_singlecell', { action: 'expression', dataset_id }], ['query_singlecell', { action: 'list', limit: 201 }],
    ['query_singlecell', { action: 'composition', dataset_id, q: 'x' }],
  ];
  it.each(invalid)('%s 非法参数零请求 %j', async (name, params) => {
    await expect(call(name, params)).rejects.toMatchObject({ dataState: 'PARAM_ERROR' });
    expect(urls).toHaveLength(0);
  });

  it.each(['data', 'provenance', 'pagination'])('缺少或漂移的 %s 不能当空表', async field => {
    for (const value of [null, 'bad', undefined]) {
      const data = fixture('datasets');
      data[field] = value;
      await expect(call('search_datasets', {}, data)).rejects.toBeInstanceOf(UpstreamShapeError);
    }
  });
  it('严格检查嵌套容器、矩阵尺寸、回显 ID 和业务状态', async () => {
    const expr = fixture('expression');
    delete expr.data.rows;
    await expect(call('query_expression', medium, expr)).rejects.toBeInstanceOf(UpstreamShapeError);
    const comp = fixture('composition');
    comp.data.counts[0].pop();
    await expect(call('query_singlecell', { dataset_id, action: 'composition' }, comp)).rejects.toThrow(/列数/);
    const meta = fixture('meta');
    meta.data.db_schema_ok = false;
    await expect(call('overview', {}, meta)).rejects.toThrow(/db_schema_ok/);
    const ann = fixture('annotations');
    ann.data.gene_id = 'mismatch';
    await expect(call('get_gene_info', { genome_id, gene_id }, 'gene', ann)).rejects.toThrow(/gene_id/);
    await expect(call('overview', {}, { error: { code: 'unknown', message: secret } }))
      .rejects.toMatchObject({ meta: { dataState: 'UPSTREAM_UNREACHABLE' } });
  });
  it.each([
    [404, 'not-found', 'AMBIGUOUS_NO_DATA'], [409, 'umap-error', 'UPSTREAM_UNREACHABLE'],
    [422, 'invalid-query', 'AMBIGUOUS_NO_DATA'], [429, '', 'UPSTREAM_UNREACHABLE'],
    [502, '', 'UPSTREAM_UNREACHABLE'], [undefined, '', 'UPSTREAM_UNREACHABLE'],
  ] as const)('HTTP %s 或 timeout 保留分类，拒绝透出错误原文', async (status, f, dataState) => {
    const payload = f ? fixture(f) : { error: { code: 'unknown' } };
    payload.error.message = secret;
    const error = new UpstreamError('timeout ' + secret, { status, url: '', rawBody: JSON.stringify(payload) });
    const result = await call('overview', {}, error).catch(e => e);
    expect(result).toBeInstanceOf(UpstreamError);
    expect(result.meta).toMatchObject({ status, dataState, dataStateEvidence: { state: dataState } });
    expect(describeError(result) + JSON.stringify(result)).not.toContain(secret);
    if (status === 409) expect(describeError(result)).toContain('gene_not_in_panel');
  });
  it('超时、业务错误与无注释库不透传响应体', async () => {
    await expect(call('overview', {}, new Error('timeout ' + secret)))
      .rejects.toMatchObject({ meta: { dataState: 'UPSTREAM_UNREACHABLE' } });
    const payload = { error: { code: 'genome_db_not_available', message: secret } };
    await expect(call('search_genes', { genome_id }, payload)).rejects.toThrow(/has_db=0/);
  });
  it('真实大错误信封被截断时仍提示核对 has_db', async () => {
    const e = new UpstreamError('404', { url: '', status: 404, rawBody: secret, rawBodyTruncated: true });
    await expect(call('search_genes', { genome_id }, e)).rejects.toThrow(/has_db=0/);
  });
});

describe('Native3 双尾注和无损文件', () => {
  it.each([4096, 16384])('预算 %i 下小表、120 行中表和 2544 行大表', async budget => {
    const native = async (name: string, args: Record<string, unknown>, data: unknown) => {
      const original = def(name);
      const tool: ToolDefinition = { ...original, run: (a, ctx) => original.run(a, { ...ctx, http: replay(data) }) };
      const backend = new Native3Backend({ toolset: { listTools: () => [tool], getTool: () => tool }, spillDir: root,
        ...(budget === 4096 ? {} : { maxRenderBytes: budget }) });
      const result = await backend.call({ tool: tool.name, arguments: args });
      expect(result.meta.error_class, result.text).toBeNull();
      expect(result.meta.truncated).toBe(false);
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(budget);
      expect(result.text).toMatch(/源：.*plantomicsdb.*GET .*data_state=DATA/s);
      expect(result.text).toMatch(/schema_version=2\.2 built_at=.*args_sha256=[a-f0-9]{64}.*body_sha256=[a-f0-9]{64}/s);
      expect(result.text).not.toContain(secret);
      return result.text;
    };
    const small = await native('query_singlecell', { action: 'genes', dataset_id, limit: 3 }, 'atlas-genes');
    expect(small).toContain('ZH01G00030');
    expect(fileList()).toHaveLength(0);
    const page = fixture('expression-page');
    page.data.source_file = secret;
    const body = await native('query_expression', medium, page);
    if (budget === 4096) {
      const path = join(root, 'plantomicsdb', fileList().find(x => !x.endsWith('.meta.json'))!);
      const content = read(path);
      expect(body).toContain(path);
      expect(body).toContain(createHash('sha256').update(content).digest('hex'));
      const { headers, rows } = JSON.parse(content);
      expect(rows).toEqual(page.data.rows.map((record: Record<string, unknown>) => headers.map((k: string) => record[k])));
    } else {
      expect(body).toContain(page.data.rows.at(-1).sample_id);
      expect(fileList()).toHaveLength(0);
    }
    const comp = fixture('composition');
    comp.data.matrix.path = secret;
    const text = await native('query_singlecell', { action: 'composition', dataset_id }, comp);
    const tsv = join(root, 'plantomicsdb', fileList().find(x => x.endsWith('.tsv'))!);
    expect(text).toContain(tsv);
    expect(text).toContain(createHash('sha256').update(read(tsv)).digest('hex'));
    const lines = read(tsv).trimEnd().split('\n');
    expect(lines).toHaveLength(2545);
    const { groups, counts, celltypes } = comp.data;
    const totals = groups.map((_: string, j: number) => counts.reduce((sum: number, r: number[]) => sum + r[j]!, 0));
    expect(lines.slice(1)).toEqual(counts.flatMap((row: number[], i: number) =>
      row.map((n, j) => [groups[j], celltypes[i], n, totals[j], n / totals[j]].join('\t'))));
    for (const file of fileList()) expect(read(join(root, 'plantomicsdb', file))).not.toContain(secret);
  });
});
