import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../src/core/errors.js';
import { utf8Bytes } from '../src/core/format.js';
import { createFetcher } from '../src/core/http.js';
import { invokeTool } from '../src/core/invoke.js';
import type { Fetcher } from '../src/core/types.js';
import { diagnoseZero, renderZeroDiagnosis } from '../src/sources/strawberry/diagnosis.js';
import { SdhParamError, SdhUpstreamError } from '../src/sources/strawberry/errors.js';
import { manifest } from '../src/sources/strawberry/manifest.js';
import { assertSdhQueryContract, resolveExpressionDataset } from '../src/sources/strawberry/transcriptome.js';
import { tools } from '../src/sources/strawberry/tools.js';

type Obj = Record<string, unknown>;
interface Capture { url: string; at: string; status: number; contentType: string; originalBytes: number; originalSampleCount?: number; originalAssemblyCount?: number }
function fixture(name: string): { capture: Capture; payload: Obj } {
  return JSON.parse(readFileSync(new URL(`../src/sources/strawberry/fixtures/${name}.json`, import.meta.url), 'utf8'));
}
function def(name: string) {
  const tool = tools.find((t) => t.name === `strawberry_${name}`);
  if (!tool) throw new Error(`Missing ${name}`);
  return tool;
}
function replay(name: string, mutate?: (data: Obj) => void, statuses?: { tf?: ReturnType<typeof fixture> }) {
  const { capture, payload } = fixture(name);
  const syntenyStatus = fixture('synteny-status');
  const tfStatus = statuses?.tf ?? fixture('tf-status');
  mutate?.(payload);
  const urls: string[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const http: Fetcher = async <T>(url: string, opts?: { signal?: AbortSignal }) => {
    urls.push(url);
    signals.push(opts?.signal);
    // 搜索前先读状态目录：synteny 校验装配 ID，tf 动态取合法 family 枚举。
    let respond = { data: payload as T, url, status: capture.status, contentType: capture.contentType, durationMs: 7, attempts: 1, originalBytes: capture.originalBytes };
    if (url.endsWith('/synteny/status')) {
      respond = { data: syntenyStatus.payload as T, url, status: 200, contentType: 'application/json', durationMs: 7, attempts: 1, originalBytes: syntenyStatus.capture.originalBytes };
    } else if (url.endsWith('/tf/status')) {
      respond = { data: tfStatus.payload as T, url, status: 200, contentType: 'application/json', durationMs: 7, attempts: 1, originalBytes: tfStatus.capture.originalBytes };
    }
    return respond;
  };
  return { ctx: { http }, urls, signals, payload, capture };
}
const argsFor: Record<string, Obj> = {
  catalog: {},
  gene_lookup: { geneId: 'BCIN_01g00010' },
  expression: { geneId: 'FvesChr1G00279070.1' },
  synteny: { geneId: 'Fxa1Ag00001', sourceAssembly: 'fxa_benihoppe', targetAssembly: 'fxa_camarosa' },
  tf_members: { family: 'ERF', pageSize: 2 },
};
const fixtureFor: Record<string, string> = { catalog: 'catalog', gene_lookup: 'gene-lookup', expression: 'expression', synteny: 'synteny', tf_members: 'tf-matches' };
function dataRows(text: string): number {
  return text.split('\n').filter((line) => line.startsWith('|')).length - 2;
}

describe('Strawberry five GET tools (offline replay only)', () => {
  it('has exactly the approved contracts and T1 status probe manifest', () => {
    expect(tools.map((t) => t.name)).toEqual(['strawberry_catalog', 'strawberry_gene_lookup', 'strawberry_expression', 'strawberry_synteny', 'strawberry_tf_members']);
    for (const tool of tools) {
      expect(tool.parameters.type).toBe('object');
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(50);
    }
    expect(manifest.tier).toBe('T1');
    expect(manifest.probe.path).toBe('/genes/status');
    expect(manifest.docs).toMatch(/openapi.json$/);
    expect(manifest.lastProbe?.date).toBe('2026-10-28');
    expect(manifest.displayName).toContain('相关病原');
  });

  it.each(Object.keys(argsFor))('%s returns bounded formatted text and complete provenance; raw stays separate', async (name) => {
    const r = replay(fixtureFor[name]!);
    const result = await invokeTool(def(name), argsFor[name]!, { http: r.ctx.http });
    expect(r.urls).toHaveLength(['synteny', 'tf_members'].includes(name) ? 2 : 1);
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
    expect(result.text).toContain(`GET ${r.urls.at(-1)}`);
    expect(result.text).toContain('HTTP 200');
    expect(result.text).toContain('7 ms');
    expect(result.meta.sourceId).toBe('strawberry');
    expect(result.text).toContain(result.meta.at);
    expect(result.meta.at).toMatch(/^202\d-\d\d-\d\dT/);
    expect(result.raw).toBe(r.payload);
    expect(result.text).not.toContain('"proteinSequence":');
    expect(result.text).not.toContain('"matches":');
    expect(result.text).not.toContain('"samples":');
  });

  it('catalog filters locally, displays a real assembly example and distinguishes generatedAt', async () => {
    const r = replay('catalog');
    const result = await def('catalog').run({ module: 'GENOME' }, r.ctx);
    expect(new URL(r.urls[0]!).search).toBe('');
    expect(result.meta.request).toContain('"module":"GENOME"');
    // GENOME also matches Registered genome files and pangenome: real substring semantics.
    expect(result.text).toContain('目录模块15个；匹配3个；实际展示3个');
    expect(result.text).toContain('Botrytis cinerea');
    expect(result.text).toContain('120请求/分钟');
    expect(result.text).toContain('目录生成时间=');
    expect(result.text).toContain('不是数据版本');
    // Fixture is trimmed: do not turn its 3 retained entries into the real original 60.
    expect(r.capture.originalAssemblyCount).toBe(60);
    expect(result.text).toContain('装配目录返回3项');
  });

  it('catalog no local module match is a real local-filter zero, not a schema fallback', async () => {
    const r = replay('catalog');
    const result = await def('catalog').run({ module: 'not-a-module' }, r.ctx);
    expect(result.text).toContain('匹配0个；实际展示0个');
  });

  it('gene lookup omits protein/CDS by default and transcribes response version', async () => {
    const r = replay('gene-lookup');
    const result = await def('gene_lookup').run(argsFor.gene_lookup!, r.ctx);
    expect(result.text).toContain('310 aa');
    expect(result.text).toContain('Botrytis cinerea');
    expect(result.text).toContain('B05.10 GCA_000143535.4(Molecular Plant Pathology. 2017)');
    expect(result.text).toContain('KEGG：0项');
    expect(result.text).not.toContain(String(r.payload.proteinSequence).slice(0, 40));
    expect(result.text).not.toContain(String(r.payload.cdsSequence).slice(0, 40));
    expect(result.meta.request).toContain('"includeSequence":false');
    expect(new URL(r.urls[0]!).searchParams.has('includeSequence')).toBe(false);
  });

  it('optional protein prefix is <=120 aa, explicitly incomplete and not a download', async () => {
    const r = replay('gene-lookup');
    const result = await def('gene_lookup').run({ ...argsFor.gene_lookup, includeSequence: true }, r.ctx);
    expect(result.text).toContain('非完整序列：展示120/310 aa');
    expect(result.text).toContain('不可用于完整序列分析');
    expect(result.text).toContain(String(r.payload.proteinSequence).slice(0, 120));
    expect(result.text).not.toContain(String(r.payload.proteinSequence).slice(0, 121));
    expect(result.meta.request).toContain('"includeSequence":true');
  });

  it('keeps exact species/version spelling and URL encoding; no local presentation query', async () => {
    const r = replay('gene-lookup');
    const organism = 'Fragaria × ananassa';
    const version = 'v1.0 (Paper. 2023) + 原始&注释';
    const result = await def('gene_lookup').run({ geneId: 'x/y?z&1', species: organism, version, includeSequence: true }, r.ctx);
    const url = new URL(r.urls[0]!);
    expect(url.searchParams.get('geneId')).toBe('x/y?z&1');
    expect(url.searchParams.get('species')).toBe(organism);
    expect(url.searchParams.get('version')).toBe(version);
    expect(url.searchParams.has('includeSequence')).toBe(false);
    expect(result.text).toContain(url.href);
  });

  it('gene lookup splits mixed geneOntology into IPR/GO and declares GO background + namespace unknown', async () => {
    const r = replay('gene-mixed-2x');
    const result = await def('gene_lookup').run({ geneId: 'FvesChr1G00279070.1' }, r.ctx);
    const split = result.structured?.gene_ontology_split as {
      ipr_count: number; go_count: number; other_count: number;
      ipr_entries: Obj[]; go_terms: Obj[]; other_entries: Obj[];
    };
    expect(split.ipr_count).toBe(5);
    expect(split.go_count).toBe(42);
    expect(split.other_count).toBe(3);
    expect(split.ipr_entries).toHaveLength(5);
    expect(split.go_terms).toHaveLength(42);
    expect(split.other_entries).toHaveLength(3);
    expect(result.structured?.go_background).toBe('unknown');
    expect(result.structured?.namespace).toBe('unknown');
    expect(result.structured?.go_enrichment).toBe('not_performed');
    expect(result.text).toContain('geneOntology（混合字段）：50项；IPR 5；GO 42；其他结构域命中 3');
    expect(result.text).toContain('IPR/结构域：5项；IPR001841 / Ring finger domain');
    expect(result.text).toContain('GO：42项；GO:0003674 / molecular_function');
    expect(result.text).toContain('无全基因组 GO 背景表');
    expect(result.text).toContain('namespace 未知');
    expect(result.text).toContain('不做 GO 富集');
    expect(result.raw).toBe(r.payload);
    expect((r.payload.geneOntology as unknown[]).length).toBe(50);
  });

  it('expression uses real tissue mean/sampleCount and keeps batch-corrected TPM', async () => {
    const r = replay('expression');
    const result = await def('expression').run({ ...argsFor.expression, top: 2 }, r.ctx);
    expect(result.text).toContain('组织9个；实际展示2个');
    expect(result.text).toContain('检测样本数233');
    expect(result.text).toContain('不是总样本数');
    expect(result.text).toContain('batch-corrected TPM');
    expect(result.text).toContain('实际dataset=fragaria-vesca-strawberry-atlas-2026（路由=gene_prefix_FvesChr）');
    expect(result.text).toContain('响应generatedAt=未知（本次响应未声明）');
    expect(result.text).toContain('profileType=replicate_matrix');
    expect(result.text).toContain('| Carpel |');
    expect(dataRows(result.text)).toBe(2);
    expect(r.capture.originalSampleCount).toBe(233);
    expect((r.payload.samples as unknown[]).length).toBe(2);
    expect(new URL(r.urls[0]!).searchParams.has('top')).toBe(false);
    // C2：未传 dataset 时必须显式路由，不再依赖服务端默认值。
    expect(new URL(r.urls[0]!).searchParams.get('dataset')).toBe('fragaria-vesca-strawberry-atlas-2026');
    expect(result.meta.request).toContain('"top":2');
    expect(result.structured?.dataset_route).toBe('gene_prefix_FvesChr');
    expect(result.structured?.generated_at).toBeNull();
  });

  it('expression routes FxaC_ genes to the octoploid organ atlas and marks absent generatedAt unknown', async () => {
    const r = replay('expression-ananassa');
    const result = await def('expression').run({ geneId: 'FxaC_13g22210' }, r.ctx);
    expect(new URL(r.urls[0]!).searchParams.get('dataset')).toBe('fragaria-ananassa-prjna508389-organ-atlas');
    expect(result.structured?.dataset_route).toBe('gene_prefix_FxaC');
    expect(result.text).toContain('组织5个');
    expect(result.text).toContain('实际dataset=fragaria-ananassa-prjna508389-organ-atlas（路由=gene_prefix_FxaC）');
    expect(result.text).toContain('响应generatedAt=未知（本次响应未声明）');
    expect(result.text).toContain('detectedSamples，不是总样本数');
    expect(result.text).toContain('| Root | 320.233 | 1 | 1 |');
  });

  it('expression dataset is sent unchanged and top defaults are explicit', async () => {
    const r = replay('expression');
    const result = await def('expression').run({ ...argsFor.expression, dataset: 'fragaria-vesca-strawberry-atlas-2026' }, r.ctx);
    expect(new URL(r.urls[0]!).searchParams.get('dataset')).toBe('fragaria-vesca-strawberry-atlas-2026');
    expect(result.structured?.dataset_route).toBe('explicit');
    expect(result.meta.request).toContain('"top":8');
  });

  it('expression refuses to guess the dataset for unknown gene-ID styles (Fves_/FvH4_) before HTTP', async () => {
    for (const geneId of ['Fves_1g00010', 'FvH4_c10g00030.1', 'NOT_A_REAL_GENE_999']) {
      const r = replay('expression');
      await expect(def('expression').run({ geneId }, r.ctx)).rejects.toMatchObject({ code: 'DATASET_REQUIRED' });
      expect(r.urls).toHaveLength(0);
    }
    expect(resolveExpressionDataset('FxaC_13g22210').dataset).toBe('fragaria-ananassa-prjna508389-organ-atlas');
    expect(resolveExpressionDataset('FvesChr1G00279070.1').dataset).toBe('fragaria-vesca-strawberry-atlas-2026');
  });

  it('synteny reports true counts, real versions and upstream truncation; local maxBlocks does not leak', async () => {
    const r = replay('synteny');
    const result = await def('synteny').run({ ...argsFor.synteny, maxBlocks: 1 }, r.ctx);
    expect(result.text).toContain('总块数3；上游返回3；实际展示1；上游truncated=false');
    expect(result.text).toContain('Benihoppe v1.0.a1(Horticulture Research. 2023)');
    expect(result.text).toContain('v1.0.a2(Horticulture Research. 2021)');
    expect(result.text).toContain('不等于一对一正交或功能等价');
    expect(dataRows(result.text)).toBe(1);
    expect(new URL(r.urls.at(-1)!).searchParams.has('maxBlocks')).toBe(false);
    expect(result.meta.request).toContain('"maxBlocks":1');
  });

  it.each([
    ['synteny-empty-blocks-2x', { geneId: 'FvesChr2G00180880', sourceAssembly: 'fves_v6', targetAssembly: 'fves_ruegen' }],
    ['synteny-empty-blocks-8x', { geneId: 'FxaC_11g18370', sourceAssembly: 'fxa_camarosa', targetAssembly: 'fxa_benihoppe' }],
  ])('%s returns a legal zero-block diagnosis instead of a shape error', async (file, args) => {
    const r = replay(file);
    const result = await def('synteny').run(args, r.ctx);
    const zero = result.structured?.zero as Obj;
    const reason = result.structured?.zero_reason as string;
    expect(['unsupported_generation', 'no_record', 'endpoint_error', 'unknown']).toContain(reason);
    expect(reason).toBe(zero.zero_reason);
    expect(zero.endpoint).toBe('/synteny/search');
    expect(zero.http_status).toBe(200);
    expect(zero.duration_ms).toBe(7);
    expect(zero.bytes).toBe(r.capture.originalBytes);
    expect(result.text).toContain('端点 /synteny/search');
    expect(result.text).toContain('HTTP 200');
    expect(result.text).toContain('耗时 7 ms');
    expect(result.text).toContain('本次未取到');
    expect(result.text).not.toContain('没有共线');
    expect(result.text).not.toContain('不存在');
    expect(result.text).not.toContain('共线块为空或计数不一致');
    expect(result.text).toContain('totalBlockCount=0');
    expect(result.text).toContain('blocks=0');
    // 空块不是唯一判据：装配 ID 已对 /synteny/status 的 24 个装配校验过。
    expect(result.structured?.assembly_catalog_checked).toBe(true);
    expect(r.urls[0]).toContain('/synteny/status');
  });

  it('synteny rejects an unknown assembly ID before searching (species/品种名不是装配 ID)', async () => {
    const r = replay('synteny');
    await expect(def('synteny').run({
      geneId: 'Fxa1Ag00001', sourceAssembly: 'Benihoppe', targetAssembly: 'fxa_camarosa',
    }, r.ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(r.urls).toHaveLength(1);
    expect(r.urls[0]).toContain('/synteny/status');
    expect(r.urls.some((url) => url.includes('/synteny/search'))).toBe(false);
  });

  it('zero diagnosis keeps the four-value enum and never claims the target relation is absent', () => {
    const base = {
      endpoint: '/synteny/search', status: 200, durationMs: 9,
      shapeDetail: 'totalBlockCount=0；blocks=0；truncated=false；anchored=false',
    };
    expect(diagnoseZero({ ...base, shapeConsistent: true }).zero_reason).toBe('no_record');
    expect(diagnoseZero({ ...base, shapeConsistent: false }).zero_reason).toBe('unknown');
    expect(diagnoseZero({ ...base, status: 500, shapeConsistent: false }).zero_reason).toBe('endpoint_error');
    expect(diagnoseZero({ ...base, shapeConsistent: false, support: 'unsupported' }).zero_reason).toBe('unsupported_generation');
    const text = renderZeroDiagnosis(diagnoseZero({ ...base, shapeConsistent: true }));
    expect(text).toContain('端点 /synteny/search');
    expect(text).toContain('HTTP 200');
    expect(text).toContain('耗时 9 ms');
    expect(text).not.toContain('没有共线');
    expect(text).not.toContain('不存在');
  });

  it('TF preserves matches total/returned/shown and reports this-response release unknown', async () => {
    const r = replay('tf-matches');
    const result = await def('tf_members').run(argsFor.tf_members!, r.ctx);
    expect(r.urls).toHaveLength(2);
    expect(r.urls[0]).toContain('/tf/status');
    expect(r.urls[1]).toContain('/tf/search');
    expect(result.text).toContain('total=10677；本页返回2；实际展示2');
    expect(result.text).toContain('release=未知（本次响应未声明）');
    expect(result.text).toContain('family=ERF 已按 /tf/status 的 58 个合法 family 校验');
    expect(new URL(r.urls[1]!).searchParams.get('page')).toBe('1');
    expect(new URL(r.urls[1]!).searchParams.get('pageSize')).toBe('2');
    expect(new URL(r.urls[1]!).searchParams.has('maxShown')).toBe(false);
    expect(result.meta.request).toContain('"maxShown":20');
  });

  it('TF rejects the retired MADS-box alias before /tf/search and points at the two split families', async () => {
    const r = replay('tf-matches');
    let caught: unknown;
    try {
      await def('tf_members').run({ family: 'MADS-box' }, r.ctx);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SdhParamError);
    expect((caught as SdhParamError).code).toBe('PARAM_ERROR');
    expect((caught as Error).message).toContain('MADS-box -> [MIKC_MADS, M-type_MADS]');
    expect((caught as Error).message).toContain('MIKC_MADS');
    expect((caught as Error).message).toContain('M-type_MADS');
    // 只读了 /tf/status，没有把非法 family 发给 /tf/search。
    expect(r.urls).toHaveLength(1);
    expect(r.urls[0]).toContain('/tf/status');
  });

  it('TF rejects a family outside the dynamic /tf/status enum instead of accepting 200 + total=0', async () => {
    const r = replay('tf-empty');
    let caught: unknown;
    try {
      await def('tf_members').run({ family: 'NOT_A_FAMILY' }, r.ctx);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SdhParamError);
    expect((caught as Error).message).toContain('不在 /tf/status 的 58 个合法 family 里');
    expect((caught as Error).message).toContain('合法值：');
    expect(r.urls.some((url) => url.includes('/tf/search'))).toBe(false);
  });

  it('TF family enum is read dynamically, not hardcoded: removing ERF from /tf/status rejects ERF', async () => {
    const tf = fixture('tf-status');
    (tf.payload.catalogue as Obj).families = ((tf.payload.catalogue as Obj).families as Obj[])
      .filter((family) => family.name !== 'ERF');
    const r = replay('tf-matches', undefined, { tf });
    await expect(def('tf_members').run({ family: 'ERF' }, r.ctx)).rejects.toMatchObject({ code: 'PARAM_ERROR' });
    expect(r.urls.some((url) => url.includes('/tf/search'))).toBe(false);
  });

  it('TF accepts a legal zero for a validated family, including page metadata', async () => {
    const r = replay('tf-empty');
    const result = await def('tf_members').run({ family: 'ERF' }, r.ctx);
    expect(result.text).toContain('total=0；本页返回0；实际展示0');
    expect(result.text).toContain('已验证合法空结果');
    expect(result.text).toContain('family=ERF 已按 /tf/status 的 58 个合法 family 校验');
  });

  it('TF family unreachable + total=0 is a shape error, never a legal zero', async () => {
    const http: Fetcher = async <T>(url: string) => {
      if (url.endsWith('/tf/status')) return { data: {} as T, url, status: 503, contentType: 'application/json', attempts: 1, durationMs: 1 };
      return { data: { ...fixture('tf-empty').payload } as T, url, status: 200, contentType: 'application/json', attempts: 1, durationMs: 1 };
    };
    await expect(def('tf_members').run({ family: 'ERF' }, { http })).rejects.toBeInstanceOf(UpstreamShapeError);
  });

  it('TF family unreachable but positive results are still returned with an explicit unchecked warning', async () => {
    const http: Fetcher = async <T>(url: string) => {
      if (url.endsWith('/tf/status')) return { data: {} as T, url, status: 503, contentType: 'application/json', attempts: 1, durationMs: 1 };
      return { data: { ...fixture('tf-matches').payload } as T, url, status: 200, contentType: 'application/json', attempts: 1, durationMs: 1 };
    };
    const result = await def('tf_members').run({ family: 'ERF', pageSize: 2 }, { http });
    expect(result.text).toContain('family=ERF 未校验（/tf/status 本次不可达）');
    expect(result.text).toContain('total=10677');
  });

  it('TF refuses summary even when a supplied filter produced it', async () => {
    const r = replay('tf-summary');
    await expect(def('tf_members').run({ family: 'ERF' }, r.ctx)).rejects.toThrow(/意外summary/);
  });

  it('TF mock large page counts only complete byte-fitted rows as shown (never more than20)', async () => {
    const r = replay('tf-matches', (data) => {
      const first = (data.matches as Obj[])[0]!;
      data.matches = Array.from({ length: 100 }, (_, n) => ({ ...first, geneId: `Hap1_gene_${n}` }));
      data.pageSize = 100;
    });
    const result = await def('tf_members').run({ family: 'ERF', pageSize: 100 }, r.ctx);
    const shown = Number(result.text.match(/实际展示(\d+)/)?.[1]);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThanOrEqual(20);
    expect(shown).toBe(dataRows(result.text));
    expect(result.text).toContain('本页返回100');
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
    expect(result.text).not.toContain('正文已按');
  });

  it('simulated present release is used only from the current response', async () => {
    const r = replay('tf-matches', (data) => { data.summary = { release: { id: 'mock-current-release' } }; });
    const result = await def('tf_members').run(argsFor.tf_members!, r.ctx);
    expect(result.text).toContain('release=mock-current-release');
  });

  const badArgs: Array<[string, Obj]> = [
    ['gene_lookup', {}], ['gene_lookup', { geneId: '  ' }], ['gene_lookup', { geneId: 7 }],
    ['gene_lookup', { geneId: 'x', species: '' }], ['gene_lookup', { geneId: 'x', version: null }],
    ['gene_lookup', { geneId: 'x', includeSequence: 'false' }], ['gene_lookup', { geneId: 'x', includeSequence: 0 }],
    ['expression', { geneId: 'x', dataset: ' ' }], ['expression', { geneId: 'x', top: '2' }],
    ['expression', { geneId: 'x', top: 1.5 }], ['expression', { geneId: 'x', top: 31 }],
    ['synteny', { geneId: 'x', sourceAssembly: 'y' }], ['synteny', { ...argsFor.synteny, maxBlocks: 11 }],
    ['tf_members', {}], ['tf_members', { family: ' ' }], ['tf_members', { family: ['ERF'] }],
    ['tf_members', { family: 'ERF', page: 0 }], ['tf_members', { family: 'ERF', page: 100001 }],
    ['tf_members', { family: 'ERF', pageSize: 101 }], ['tf_members', { family: 'ERF', pageSize: NaN }],
    ['catalog', { module: {} }], ['catalog', { unknown: 'x' }],
  ];
  it.each(badArgs)('rejects invalid %s %j before HTTP', async (name, args) => {
    const r = replay(fixtureFor[name]!);
    await expect(def(name).run(args, r.ctx)).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(r.urls).toHaveLength(0);
  });

  it.each(['geneId', 'dataset', 'family', 'assembly', 'type', 'species', 'version', 'module'])('enforces source Unicode cap for %s before HTTP', async (key) => {
    const name = key === 'module' ? 'catalog' : key === 'dataset' ? 'expression' : ['family', 'assembly', 'type'].includes(key) ? 'tf_members' : 'gene_lookup';
    const cap = key === 'module' ? 128 : ['species', 'version'].includes(key) ? 512 : 256;
    const r = replay(fixtureFor[name]!);
    await expect(def(name).run({ ...argsFor[name], [key]: 'a'.repeat(cap + 1) }, r.ctx)).rejects.toThrow(/码点上限/);
    expect(r.urls).toHaveLength(0);
  });

  it('uses codepoints, not UTF16 units, for the local module cap', async () => {
    const r = replay('catalog');
    await expect(def('catalog').run({ module: '🌱'.repeat(128) }, r.ctx)).resolves.toBeDefined();
    expect(r.urls).toHaveLength(1);
  });

  it('rejects encoded multibyte request evidence >1536B without truncating or HTTP', async () => {
    const r = replay('gene-lookup');
    await expect(def('gene_lookup').run({ geneId: '麦'.repeat(200) }, r.ctx)).rejects.toThrow(/1536/);
    expect(r.urls).toHaveLength(0);
  });

  it('does not truncate a valid full request longer than300 chars', async () => {
    const r = replay('gene-lookup');
    const version = 'v'.repeat(400);
    const result = await def('gene_lookup').run({ geneId: 'x', version }, r.ctx);
    expect(result.text).toContain(version);
    expect(result.meta.request).toContain(new URL(r.urls[0]!).href);
    expect(utf8Bytes(result.text)).toBeLessThanOrEqual(4096);
  });

  it('forwards cancellation signal through fetchPrepared', async () => {
    const r = replay('catalog');
    const signal = new AbortController().signal;
    await def('catalog').run({}, { ...r.ctx, signal });
    expect(r.signals).toEqual([signal]);
  });

  it.each([
    ['gene_lookup', 'gene-lookup-404', argsFor.gene_lookup!, 'RESOURCE_NOT_FOUND'],
    ['expression', 'expression-empty', { geneId: 'NOT_A_REAL_GENE_999', dataset: 'fragaria-vesca-strawberry-atlas-2026' }, 'INVALID_DATASET_GENE_PAIR'],
    ['synteny', 'synteny-empty', argsFor.synteny!, 'RESOURCE_NOT_FOUND'],
  ])('%s real missing-query fixture is HTML404, not biological absence', async (name, file, args, code) => {
    const r = replay(file!);
    let caught: unknown;
    try {
      await def(name!).run(args!, r.ctx);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SdhUpstreamError);
    expect((caught as SdhUpstreamError).code).toBe(code);
    expect((caught as Error).message).toContain(`[${code}]`);
    expect((caught as Error).message).toMatch(/无法据此判断基因是否存在|dataset 与 geneId 的组合无效/);
    // 错误路径绝不返回 TPM=0 / 空数组形式的成功结果。
    expect(caught).not.toHaveProperty('text');
  });

  it('simulated non-JSON success is UPSTREAM_HTML_ERROR, not zero or field drift', async () => {
    const http: Fetcher = async <T>(url: string) => ({ data: '<html>fallback</html>' as T, url, status: 200, contentType: 'text/html', attempts: 1, durationMs: 1 });
    await expect(def('catalog').run({}, { http })).rejects.toMatchObject({
      code: 'UPSTREAM_HTML_ERROR',
      message: expect.stringContaining('上游返回 HTML 而非 JSON'),
    });
  });

  it('simulated HTML 5xx is UPSTREAM_HTML_ERROR and never parsed as data', async () => {
    const http: Fetcher = async <T>(url: string) => ({ data: '<html>gateway</html>' as T, url, status: 500, contentType: 'text/html', attempts: 1, durationMs: 1 });
    await expect(def('catalog').run({}, { http })).rejects.toMatchObject({ code: 'UPSTREAM_HTML_ERROR' });
  });

  it('simulated 400 maps to PARAM_ERROR with the endpoint required-param hint', async () => {
    const http: Fetcher = async <T>(url: string) => ({
      data: { status: 400, error: 'Bad Request', path: '/strawberry/api/v1/transcriptome/samples' } as T,
      url, status: 400, contentType: 'application/json', attempts: 1, durationMs: 1,
    });
    await expect(def('expression').run({ geneId: 'FvesChr1G00279070.1' }, { http })).rejects.toMatchObject({
      code: 'PARAM_ERROR',
      message: expect.stringContaining('必填参数'),
    });
  });

  it('simulated 502 is BLOCKED-SDH-502, bounded retries, no TPM=0 invention', async () => {
    const calls: string[] = [];
    const http = createFetcher({ retries: 2 }, (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(readFileSync(new URL('./fixtures/six-state/unreachable-strawberry-502.bin', import.meta.url), 'utf8'), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof globalThis.fetch);
    let caught: unknown;
    try {
      await def('expression').run({ geneId: 'FvesChr1G00279070.1' }, { http });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SdhUpstreamError);
    expect((caught as SdhUpstreamError).code).toBe('BLOCKED-SDH-502');
    expect((caught as UpstreamError).meta.dataState).toBe('UPSTREAM_UNREACHABLE');
    expect((caught as Error).message).toContain('[BLOCKED-SDH-502]');
    expect((caught as Error).message).toContain('不返回 TPM=0/空数组');
    // 有界重试：默认 2 次重试 = 3 次尝试，不会无限重试到底。
    expect(calls).toHaveLength(3);
    expect(caught).not.toHaveProperty('text');
  });

  it('C4 required-query contract covers /transcriptome/samples and /transcriptome/suggest before HTTP', () => {
    expect(() => assertSdhQueryContract('/transcriptome/samples', {})).toThrowError(SdhParamError);
    expect(() => assertSdhQueryContract('/transcriptome/samples', {})).toThrowError(/缺少必填参数：dataset/);
    expect(() => assertSdhQueryContract('/transcriptome/samples', { dataset: 'x' })).not.toThrow();
    expect(() => assertSdhQueryContract('/transcriptome/suggest', {})).toThrowError(/缺少必填参数：q/);
    expect(() => assertSdhQueryContract('/transcriptome/suggest', { q: 'FxaC' })).not.toThrow();
    expect(() => assertSdhQueryContract('/transcriptome/search', {})).toThrowError(/缺少必填参数：geneId/);
  });

  const drift: Array<[string, (data: Obj) => void]> = [
    ['catalog', (d) => { delete d.modules; }], ['catalog', (d) => { d.assemblies = []; }],
    ['gene_lookup', (d) => { delete d.id; }], ['gene_lookup', (d) => { d.proteinSequence = {}; }],
    ['gene_lookup', (d) => { d.geneOntology = {}; }],
    ['expression', (d) => { delete d.tissues; }], ['expression', (d) => { d.tissues = []; }],
    ['expression', (d) => { (d.tissues as Obj[])[0]!.mean = null; }],
    ['expression', (d) => { (d.tissues as Obj[])[0]!.sampleCount = '9'; }],
    ['synteny', (d) => { d.blocks = []; }], ['synteny', (d) => { d.totalBlockCount = 0; }],
    ['synteny', (d) => { d.truncated = 'false'; }],
    ['tf_members', (d) => { delete d.matches; }], ['tf_members', (d) => { d.total = '10677'; }],
    ['tf_members', (d) => { d.matches = [null]; }], ['tf_members', (d) => { d.page = 2; }],
  ];
  it.each(drift)('rejects mutated %s structure (simulated, not live evidence)', async (name, mutation) => {
    const r = replay(fixtureFor[name]!, mutation);
    await expect(def(name).run(argsFor[name]!, r.ctx)).rejects.toBeInstanceOf(UpstreamShapeError);
  });

  it('does not silently clip anomalously long upstream version metadata', async () => {
    const r = replay('gene-lookup', (d) => { d.version = '版'.repeat(1000); });
    await expect(def('gene_lookup').run(argsFor.gene_lookup!, r.ctx)).rejects.toThrow(/完整出处超过2560/);
  });

  it('injected transport errors keep full GET and presentation evidence, never raw payload', async () => {
    const http: Fetcher = async (url) => { throw new UpstreamError('模拟限流', { url, status: 429 }); };
    try {
      await def('expression').run({ geneId: 'FvesChr1G00279070.1', top: 3 }, { http });
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(UpstreamError);
      expect((error as UpstreamError).meta.status).toBe(429);
      expect((error as UpstreamError).meta.request).toContain('"top":3');
      expect((error as UpstreamError).meta.request).toContain('geneId=FvesChr1G00279070.1');
    }
  });
});
