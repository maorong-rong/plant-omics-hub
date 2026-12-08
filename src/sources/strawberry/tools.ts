import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderFields, renderTable, utf8Bytes } from '../../core/format.js';
import { validateArgs } from '../../core/invoke.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest, withRequestEvidence } from '../../core/request.js';
import { requireArrayField } from '../../core/shape.js';
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition } from '../../core/types.js';
import { diagnoseZero, renderZeroDiagnosis, responseBytes } from './diagnosis.js';
import { SdhParamError, SdhUpstreamError } from './errors.js';
import type { SdhErrorCode } from './errors.js';
import { manifest } from './manifest.js';
import { assertSdhQueryContract, resolveExpressionDataset } from './transcriptome.js';

type Obj = Record<string, unknown>;
const string = (description: string): JsonSchema => ({ type: 'string', description });
const integer = (minimum: number, maximum: number, value: number): JsonSchema => ({ type: 'integer', minimum, maximum, default: value });
const geneId = string('精确基因/转录本ID，非模糊检索；最多256个Unicode码点');
const species = string('catalog/状态目录中的原始species字符串；最多512码点，不自造枚举');

function object(value: unknown, url: string, label: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${label}不是对象，无法判为无结果`, { url });
  }
  return value as Obj;
}
function field<T extends 'string' | 'number' | 'boolean'>(data: Obj, key: string, type: T, url: string): T extends 'string' ? string : T extends 'number' ? number : boolean {
  const value = data[key];
  if (typeof value !== type || (type === 'number' && !Number.isFinite(value)) || (type === 'string' && !(value as string).trim())) {
    throw new UpstreamShapeError(`响应字段 ${key} 缺失或不是有效${type}`, { url });
  }
  return value as never;
}
function count(data: Obj, key: string, url: string): number {
  const value = field(data, key, 'number', url);
  if (!Number.isSafeInteger(value) || value < 0) throw new UpstreamShapeError(`${key}不是非负整数`, { url });
  return value;
}
function rows(data: Obj, key: string, url: string): Obj[] {
  return requireArrayField(data, key, url, key).map((item) => object(item, url, `${key}成员`));
}

/** Schema type/range checks also apply to direct adapter calls, not just MCP/DSH. */
function checked(def: ToolDefinition): ToolDefinition {
  const run = def.run;
  def.run = async (args, ctx) => {
    validateArgs(def, args);
    for (const [key, value] of Object.entries(args)) {
      const schema = def.parameters.properties?.[key];
      if (!schema) continue;
      const valid = schema.type === 'integer'
        ? typeof value === 'number' && Number.isInteger(value) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity)
        : typeof value === schema.type;
      if (!valid) throw new InvalidArgumentError(`参数 ${key} 类型/范围无效，应为${schema.type}`);
      if (typeof value === 'string') {
        if (!value.trim()) throw new InvalidArgumentError(`参数 ${key} 不能为空白`);
        const cap = key === 'module' ? 128 : ['species', 'version'].includes(key) ? 512 : 256;
        if ([...value].length > cap) throw new InvalidArgumentError(`参数 ${key} 超过本仓${cap}个Unicode码点上限`);
      }
    }
    return withRequestEvidence(ctx, (scoped) => run(args, scoped));
  };
  return def;
}
function endpoint(path: string, query: Obj): string {
  const url = new URL(`${manifest.apiBase}${path}`);
  for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
  return url.href;
}

function isHtml(contentType: string | undefined): boolean {
  return (contentType ?? '').toLowerCase().includes('text/html');
}

/**
 * C3：状态码 + Content-Type 分流。
 *
 * 2026-12-08 实测：`/transcriptome/search` 查不到时不再返回 JSON 错误体，而是站点
 * HTML 404（4,689 B）。把这种响应当「空结果」会变成 TPM=0；当成「基因不存在」也会
 * 越过证据。这里只按可观测的状态/类型给码，不替上游解释原因。
 */
function failureCode(path: string, dataset: string | undefined, status: number, contentType: string | undefined): SdhErrorCode {
  if (status === 502 || status === 503 || status === 504) return 'BLOCKED-SDH-502';
  if (status === 404) {
    // 带 dataset 仍 404：dataset 与 geneId 的组合无效（或该基因不在该数据集）。
    return path === '/transcriptome/search' && dataset !== undefined
      ? 'INVALID_DATASET_GENE_PAIR'
      : 'RESOURCE_NOT_FOUND';
  }
  if (status === 400) return 'PARAM_ERROR';
  if (isHtml(contentType)) return 'UPSTREAM_HTML_ERROR';
  return 'UPSTREAM_HTTP_ERROR';
}

function failureMessage(code: SdhErrorCode, status: number): string {
  switch (code) {
    case 'BLOCKED-SDH-502':
      return `上游网关错误 HTTP ${status}：已按既有退避上限尝试后仍失败；本次标记为阻断，不重试到底、`
        + '不返回 TPM=0/空数组、不编造结果，也不把本机代理连接失败归因于 SDH';
    case 'INVALID_DATASET_GENE_PAIR':
      return '上游返回 HTML 404：dataset 与 geneId 的组合无效，或该基因不在该数据集；'
        + '不能据此判断基因是否存在，也不能折叠成 TPM=0 或空组织数组';
    case 'RESOURCE_NOT_FOUND':
      return '上游返回 404（含站点 HTML 兜底页）：未找到或路径不支持，无法据此判断基因是否存在';
    case 'PARAM_ERROR':
      return '上游返回 HTTP 400 参数错误：请按端点必填参数修正（本仓已在联网前校验已知必填项）';
    case 'UPSTREAM_HTML_ERROR':
      return `上游返回 HTML 而非 JSON（HTTP ${status}）：站点兜底页不能当作数据或合法空结果`;
    default:
      return `上游 HTTP ${status}，不是成功结果`;
  }
}

/** HTML 404/5xx、400、502 等契约性失败都带结构化码；其余错误保留原语义。 */
function isContractFailure(status: number | undefined, contentType: string | undefined): boolean {
  return status === 502 || status === 503 || status === 504 || status === 404 || status === 400 || isHtml(contentType);
}

async function request(ctx: ToolContext, path: string, query: Obj, presentation?: Obj, options: { dataset?: string } = {}) {
  assertSdhQueryContract(path, query);
  const prepared = prepareRequest({ url: endpoint(path, query), sourceName: manifest.displayName, presentation });
  let res: HttpResult;
  try {
    res = await fetchPrepared(ctx, prepared);
  } catch (error) {
    // 真实 fetcher 在非 2xx 时就抛；注入 fetcher 则返回下面的 HttpResult。两条路径
    // 必须给同一套结构化码，否则线上与单测的语义会分叉。
    if (error instanceof UpstreamError && !(error instanceof SdhUpstreamError) && isContractFailure(error.meta.status, error.meta.contentType)) {
      const code = failureCode(path, options.dataset, error.meta.status ?? 0, error.meta.contentType);
      throw new SdhUpstreamError(code, failureMessage(code, error.meta.status ?? 0), {
        ...error.meta,
        url: error.meta.url || prepared.url,
        request: error.meta.request ?? prepared.request,
        ...(code === 'BLOCKED-SDH-502' && error.meta.dataState === undefined
          ? { dataState: 'UPSTREAM_UNREACHABLE' as const }
          : {}),
      });
    }
    throw error;
  }
  if (res.status < 200 || res.status >= 300) {
    const code = failureCode(path, options.dataset, res.status, res.contentType);
    throw new SdhUpstreamError(code, failureMessage(code, res.status), {
      url: prepared.url,
      request: prepared.request,
      status: res.status,
      contentType: res.contentType,
      ...(code === 'BLOCKED-SDH-502' ? { dataState: 'UPSTREAM_UNREACHABLE' as const } : {}),
    });
  }
  if (res.contentType && !/\bapplication\/(?:[\w.-]+\+)?json\b/i.test(res.contentType)) {
    throw new SdhUpstreamError(
      'UPSTREAM_HTML_ERROR',
      failureMessage('UPSTREAM_HTML_ERROR', res.status),
      { url: prepared.url, request: prepared.request, status: res.status, contentType: res.contentType },
    );
  }
  return { prepared, res, data: object(res.data, prepared.url, '上游响应') };
}

/** Count shown rows after byte-fitting, never claim rows that the final body will cut off. */
function tableBody(header: (shown: number) => string, columns: string[], values: unknown[][], url: string): string {
  let body = header(0);
  if (utf8Bytes(body) > MAX_BODY_BYTES) throw new UpstreamShapeError('响应摘要元数据超过正文预算，无法完整报告计数', { url });
  for (let shown = 1; shown <= values.length; shown++) {
    const candidate = `${header(shown)}\n${renderTable(columns, values.slice(0, shown), { maxRows: shown, maxCell: 48 })}`;
    if (utf8Bytes(candidate) > MAX_BODY_BYTES) break;
    body = candidate;
  }
  return body;
}
function finish(body: string, res: HttpResult, raw: unknown, prepared: ReturnType<typeof prepareRequest>, extra: string, structured?: Record<string, unknown>) {
  return finishResult({
    body, res, raw, prepared, sourceId: manifest.id, extra,
    ...(structured === undefined ? {} : { structured }),
  });
}
/** 注释条目的人类可读前缀：先用通用字段，再退回 geneOntology 的 goId/定义。 */
function entryLabel(value: unknown, url: string, label: string): string {
  if (typeof value === 'string') return value;
  const obj = object(value, url, label);
  const direct = ['id', 'name', 'description', 'label', 'term']
    .map((key) => obj[key]).filter((item) => typeof item === 'string' && item.trim()).join(' / ');
  if (direct) return direct;
  const goId = typeof obj.goId === 'string' && obj.goId !== '-' ? obj.goId : '';
  const text = ['goDefinition', 'databaseDefinition', 'database']
    .map((key) => obj[key]).filter((item) => typeof item === 'string' && item.trim()).join(' / ');
  return [goId, text].filter(Boolean).join(' / ') || '结构化条目（详见上游）';
}
function annotationLabels(values: unknown[], url: string, label: string): string {
  return values.slice(0, 2).map((value) => entryLabel(value, url, label)).join('; ');
}
function annotation(data: Obj, key: string, url: string): string {
  const values = requireArrayField(data, key, url, '基因注释');
  const labels = annotationLabels(values, url, key);
  return `${values.length}项${labels ? `；${labels}` : '（响应未提供）'}`;
}
/**
 * SB-01：上游 geneOntology 是混合字段（IPR 条目 + eggNOG-mapper 的 GO 术语 +
 * 无 IPR/GO 编号的结构域命中）。按 goId 前缀拆开，绝不把整块标成 GO。
 */
function splitGeneOntology(data: Obj, url: string): { total: number; ipr: Obj[]; go: Obj[]; other: unknown[] } {
  const values = requireArrayField(data, 'geneOntology', url, '基因注释');
  const ipr: Obj[] = [];
  const go: Obj[] = [];
  const other: unknown[] = [];
  for (const value of values) {
    if (typeof value === 'string') {
      // 旧 annotation 允许字符串条目；保留该形态，归入“其他”，不因拆分新增抛错。
      other.push(value);
      continue;
    }
    const entry = object(value, url, 'geneOntology条目');
    const id = typeof entry.goId === 'string' ? entry.goId.trim() : '';
    if (id.startsWith('GO:')) go.push(entry);
    else if (/^IPR\d+$/.test(id)) ipr.push(entry);
    else other.push(entry);
  }
  return { total: values.length, ipr, go, other };
}

const catalog = checked({
  name: 'strawberry_catalog',
  description: '发现Strawberry Data Hub草莓及相关病原的模块、装配和限流目录。module仅本地子串过滤（最多128码点）；目录存在不代表本仓已实现对应数据查询，模块物种覆盖不推断；generatedAt是目录生成时间而非数据版本。',
  parameters: { type: 'object', properties: { module: string('可选模块id/名称子串，本地过滤，最多128码点') }, additionalProperties: false },
  async run(args, ctx) {
    const module = args.module as string | undefined;
    const { prepared, res, data } = await request(ctx, '/catalog', {}, { module: module ?? null });
    const modules = rows(data, 'modules', prepared.url);
    const assemblies = object(data.assemblies, prepared.url, 'assemblies');
    const items = rows(assemblies, 'items', prepared.url);
    const limits = object(data.limits, prepared.url, 'limits');
    const example = items[0];
    const assemblyExample = example ? `${field(example, 'species', 'string', prepared.url)} / ${field(example, 'version', 'string', prepared.url)}` : '无目录项';
    const generatedAt = field(data, 'generatedAt', 'string', prepared.url);
    const apiVersion = field(data, 'apiVersion', 'string', prepared.url);
    const matched = modules.filter((m) => {
      const id = field(m, 'id', 'string', prepared.url);
      const name = field(m, 'name', 'string', prepared.url);
      return !module || `${id} ${name}`.toLowerCase().includes(module.toLowerCase());
    });
    const body = tableBody((shown) => `目录模块${modules.length}个；匹配${matched.length}个；实际展示${shown}个。\n装配目录返回${items.length}项；状态${field(assemblies, 'status', 'string', prepared.url)}（非物种穷尽清单）。\n装配示例（非穷尽）：${assemblyExample}。\n限流：${count(limits, 'requestsPerMinute', prepared.url)}请求/分钟；导出${count(limits, 'exportsPerMinute', prepared.url)}/分钟（本工具不导出）。\n目录发现不代表已接入对应查询；模块物种范围未声明则未知。`,
      ['模块', '名称'], matched.map((m) => [m.id, m.name]), prepared.url);
    return finish(body, res, data, prepared, `apiVersion=${apiVersion}；目录生成时间=${generatedAt}（不是数据版本）；装配版本见目录原字符串`);
  },
});

const geneLookup = checked({
  name: 'strawberry_gene_lookup',
  description: '精确查询草莓及相关病原的基因注释、响应自身物种与装配版本及蛋白长度，不做模糊搜索。species/version请用catalog或状态目录的原字符串；ID最多256码点，species/version各512。includeSequence默认false；只展示最多120 aa的非完整蛋白前缀，不能用于完整序列分析或下载。上游geneOntology是混合字段（IPR条目 + eggNOG-mapper的GO术语）；正文与结构化输出分开标IPR和GO，并显式声明无全基因组GO背景表、namespace未知，因此不做GO富集。',
  parameters: { type: 'object', properties: { geneId, species, version: string('目录中的原始version；最多512码点'), includeSequence: { type: 'boolean', default: false } }, required: ['geneId'], additionalProperties: false },
  async run(args, ctx) {
    const includeSequence = (args.includeSequence as boolean | undefined) ?? false;
    const { prepared, res, data } = await request(ctx, '/genes/search', { geneId: args.geneId, species: args.species, version: args.version }, { includeSequence });
    const id = field(data, 'id', 'string', prepared.url);
    const organism = field(data, 'species', 'string', prepared.url);
    const version = field(data, 'version', 'string', prepared.url);
    const assemblies = rows(data, 'assemblies', prepared.url);
    for (const assembly of assemblies) {
      field(assembly, 'species', 'string', prepared.url);
      field(assembly, 'version', 'string', prepared.url);
    }
    if (data.proteinSequence !== null && typeof data.proteinSequence !== 'string') throw new UpstreamShapeError('proteinSequence缺失或类型错误', { url: prepared.url });
    const protein = typeof data.proteinSequence === 'string' ? data.proteinSequence : undefined;
    const seq = protein?.slice(0, 120);
    const sequence = includeSequence && seq ? `\n非完整序列：展示${seq.length}/${protein!.length} aa；不可用于完整序列分析。\n${seq}` : '';
    const lead = `基因 ${id}${sequence}\n`;
    if (includeSequence && utf8Bytes(lead) > MAX_BODY_BYTES) throw new UpstreamShapeError('基因ID/序列前缀摘要超过正文预算，无法完整展示声明的序列长度', { url: prepared.url });
    const ontology = splitGeneOntology(data, prepared.url);
    const body = `${lead}${renderFields([
      ['物种', organism], ['响应版本', version], ['响应候选装配数', assemblies.length],
      ['蛋白长度', protein === undefined ? '未知（响应null）' : `${protein.length} aa`],
      ['KEGG', annotation(data, 'kegg', prepared.url)], ['基因家族', annotation(data, 'geneFamilies', prepared.url)],
      ['geneOntology（混合字段）', `${ontology.total}项；IPR ${ontology.ipr.length}；GO ${ontology.go.length}；其他结构域命中 ${ontology.other.length}`],
      ['IPR/结构域', `${ontology.ipr.length}项${ontology.ipr.length ? `；${annotationLabels(ontology.ipr, prepared.url, 'IPR条目')}` : '（响应未提供IPR条目）'}`],
      ['GO', `${ontology.go.length}项${ontology.go.length ? `；${annotationLabels(ontology.go, prepared.url, 'GO术语')}` : '（响应未提供GO术语）'}`],
      ['GO 背景表', 'unknown（无全基因组 GO 背景表）'],
      ['GO namespace', 'unknown（namespace 未知）'],
      ['GO 富集', '不做 GO 富集（缺少全基因组 GO 背景表与 namespace；只报覆盖与术语频次）'],
      ['代谢注释', annotation(data, 'metabolism', prepared.url)],
    ])}`;
    return finish(body, res, data, prepared,
      `species=${organism}；version=${version}；装配/注释版本仅按响应转述，不由ID推断；geneOntology混合字段已拆为IPR=${ontology.ipr.length}/GO=${ontology.go.length}/其他=${ontology.other.length}`,
      {
        geneId: id,
        species: organism,
        version,
        gene_ontology_split: {
          total: ontology.total,
          ipr_count: ontology.ipr.length,
          go_count: ontology.go.length,
          other_count: ontology.other.length,
          ipr_entries: ontology.ipr,
          go_terms: ontology.go,
          other_entries: ontology.other,
        },
        go_background: 'unknown',
        namespace: 'unknown',
        go_enrichment: 'not_performed',
        go_enrichment_reason: '无全基因组 GO 背景表且 namespace 未知，不做 GO 富集；只报覆盖与术语频次',
      });
  },
});

const expression = checked({
  name: 'strawberry_expression',
  description: '查询已证实的草莓表达数据集中的单基因组织表达，按上游组织mean降序展示top（1–30，默认8）。geneId/dataset最多256码点。未传dataset时按已证实的基因ID前缀显式路由：FxaC_*→八倍体器官图谱，FvesChr<染色体>G<编号>*→二倍体atlas；其它前缀（含Fves_*、FvH4_*）报DATASET_REQUIRED，不依赖服务端默认dataset、也不猜。正文透传实际dataset、路由来源与响应generatedAt（缺失标未知）。不推广到相关病原；保留响应dataset、profileType和原单位batch-corrected TPM，不跨数据集比较。组织均值为上游字段，不自行重算样本。',
  parameters: { type: 'object', properties: { geneId, dataset: string('状态目录dataset原字符串，最多256码点；不传则按geneId前缀显式路由'), top: integer(1, 30, 8) }, required: ['geneId'], additionalProperties: false },
  async run(args, ctx) {
    const top = (args.top as number | undefined) ?? 8;
    const route = resolveExpressionDataset(args.geneId as string, args.dataset as string | undefined);
    const { prepared, res, data } = await request(ctx, '/transcriptome/search', { geneId: args.geneId, dataset: route.dataset }, { top }, { dataset: route.dataset });
    const dataset = field(data, 'dataset', 'string', prepared.url);
    if (dataset !== route.dataset) {
      throw new UpstreamShapeError(
        `响应 dataset=${dataset} 与本次请求 dataset=${route.dataset} 不一致；不能把别的数据集结果当作本次查询`,
        { url: prepared.url },
      );
    }
    const profileType = field(data, 'profileType', 'string', prepared.url);
    const unit = field(data, 'unit', 'string', prepared.url);
    const id = field(data, 'geneId', 'string', prepared.url);
    // 上游本次响应没有 generatedAt：只写未知，不拿 catalog 的 generatedAt 冒充。
    const generatedAt = typeof data.generatedAt === 'string' && data.generatedAt.trim() ? data.generatedAt : null;
    const tissues = rows(data, 'tissues', prepared.url);
    requireArrayField(data, 'samples', prepared.url, '表达样本');
    if (!tissues.length) throw new UpstreamShapeError('尚未实测此表达空组织形态，不能仅凭[]判为合法无表达', { url: prepared.url });
    for (const t of tissues) {
      field(t, 'label', 'string', prepared.url);
      field(t, 'mean', 'number', prepared.url);
      count(t, 'sampleCount', prepared.url);
      count(t, 'detectedSamples', prepared.url);
    }
    const detected = count(data, 'detectedSamples', prepared.url);
    const selected = [...tissues].sort((a, b) => (b.mean as number) - (a.mean as number)).slice(0, top);
    const body = tableBody((shown) => `基因${id}；组织${tissues.length}个；实际展示${shown}个（按上游mean降序）。\n实际dataset=${dataset}（路由=${route.route}）；响应generatedAt=${generatedAt ?? '未知（本次响应未声明）'}。\n检测样本数${detected}（detectedSamples，不是总样本数）；单位${unit}。\nmean/sampleCount均为上游组织聚合字段，不自行重算；不同数据集不可直接比较。`,
      ['组织', 'mean', 'sampleCount', 'detectedSamples'], selected.map((t) => [t.label, Number((t.mean as number).toPrecision(6)), t.sampleCount, t.detectedSamples]), prepared.url);
    return finish(body, res, data, prepared, `dataset=${dataset}；dataset_route=${route.route}；generatedAt=${generatedAt ?? '未知（本次响应未声明）'}；profileType=${profileType}；unit=${unit}；数据/装配版本未单独声明则未知`, {
      geneId: id,
      dataset,
      dataset_route: route.route,
      generated_at: generatedAt,
      profileType,
      unit,
      detectedSamples: detected,
      tissueCount: tissues.length,
    });
  },
});

/**
 * `/synteny/status` 里登记的装配 ID（2026-11-25 live：24 个）。
 *
 * 为什么必须有这一步：`/synteny/search` 对**不存在的装配 ID** 也可能回 200 +
 * `totalBlockCount=0/blocks=[]`，与「合法空共线块」同形。品种名（Benihoppe）
 * 或拼错的 ID 会被静默当成「本次未取到」，模型就答「没有共线」。所以在搜索前
 * 用状态目录校验 ID 空间；目录本次不可达时**不阻断查询**，但正文必须声明未校验。
 */
async function syntenyAssemblyIds(ctx: ToolContext): Promise<Set<string> | { unreachable: string }> {
  // 不缓存：/synteny/status 只有 ~5.7 KB，而装配目录会随发布更新；缓存只会让「新装配查不到」难排查。
  const prepared = prepareRequest({ url: endpoint('/synteny/status', {}), sourceName: manifest.displayName });
  try {
    const res = await fetchPrepared(ctx, prepared, { timeoutMs: 15_000, retries: 1 });
    const data = object(res.data, prepared.url, 'synteny/status 响应');
    if (!field(data, 'available', 'boolean', prepared.url)) {
      return { unreachable: 'synteny/status 返回 available=false' };
    }
    return new Set(rows(data, 'assemblies', prepared.url).map((item) => field(item, 'id', 'string', prepared.url)));
  } catch (error) {
    return { unreachable: error instanceof Error ? error.message : String(error) };
  }
}

/** 搜索前校验装配 ID；返回 null 表示已校验通过，返回字符串表示目录不可达（正文警示）。 */
async function validateAssemblyIds(ctx: ToolContext, requested: readonly string[]): Promise<string | null> {
  const catalog = await syntenyAssemblyIds(ctx);
  if (!(catalog instanceof Set)) {
    return `装配目录 /synteny/status 本次不可达（${catalog.unreachable.slice(0, 120)}），本次未校验装配 ID；`
      + '结果为空时不能据此断言「该装配对没有共线」';
  }
  const ids = catalog;
  const missing = requested.filter((id) => !ids.has(id));
  if (missing.length > 0) {
    const known = [...ids].slice(0, 24).join('、');
    throw new InvalidArgumentError(
      `装配 ID 不在 /synteny/status 的 ${ids.size} 个装配里：${missing.join('、')}。`
        + `可用的装配 ID（如）：${known}（已在 /synteny/status 校验后拒绝；species/version 或品种名不是装配 ID）`,
    );
  }
  return null;
}

const synteny = checked({
  name: 'strawberry_synteny',
  description: '查询已证实草莓装配间的基因共线区块；geneId/sourceAssembly/targetAssembly必填，各最多256码点，装配ID必须是/synteny/status目录里的ID（不是物种名/品种名；给错会在联网搜索前报错）。maxBlocks为本地展示上限1–10默认5。保留分析ID、源/目标装配、总块数和上游截断标记；不宣称病原全覆盖，共线不等于一对一正交或功能等价。共线块为空时返回带zero_reason的结构化零值诊断，正文保留端点/HTTP状态/耗时，只记「本次未取到」。',
  parameters: { type: 'object', properties: { geneId, sourceAssembly: string('源装配精确ID（/synteny/status 的 id），最多256码点'), targetAssembly: string('目标装配精确ID（/synteny/status 的 id），最多256码点'), maxBlocks: integer(1, 10, 5) }, required: ['geneId', 'sourceAssembly', 'targetAssembly'], additionalProperties: false },
  async run(args, ctx) {
    const maxBlocks = (args.maxBlocks as number | undefined) ?? 5;
    const assemblyWarning = await validateAssemblyIds(ctx, [args.sourceAssembly as string, args.targetAssembly as string]);
    const { prepared, res, data } = await request(ctx, '/synteny/search', { geneId: args.geneId, sourceAssembly: args.sourceAssembly, targetAssembly: args.targetAssembly }, { maxBlocks });
    const analysis = field(data, 'analysisId', 'string', prepared.url);
    const source = object(data.sourceAssembly, prepared.url, 'sourceAssembly');
    const target = object(data.targetAssembly, prepared.url, 'targetAssembly');
    const sourceId = field(source, 'id', 'string', prepared.url);
    const targetId = field(target, 'id', 'string', prepared.url);
    const sourceVersion = field(source, 'version', 'string', prepared.url);
    const targetVersion = field(target, 'version', 'string', prepared.url);
    object(data.queryGene, prepared.url, 'queryGene');
    const anchored = field(data, 'anchored', 'boolean', prepared.url);
    const truncated = field(data, 'truncated', 'boolean', prepared.url);
    const total = count(data, 'totalBlockCount', prepared.url);
    const blocks = rows(data, 'blocks', prepared.url);
    const emptyShape = blocks.length === 0 && total === 0 && !truncated;
    if (blocks.length === 0 && !emptyShape) {
      throw new UpstreamShapeError('共线块为空但计数/截断标记不自洽，不能当作合法空结果', { url: prepared.url });
    }
    if (blocks.length > 0 && (total < blocks.length || (!truncated && total !== blocks.length))) {
      throw new UpstreamShapeError('共线块计数不一致', { url: prepared.url });
    }
    if (emptyShape) {
      const zero = diagnoseZero({
        endpoint: '/synteny/search',
        status: res.status,
        durationMs: res.durationMs,
        bytes: responseBytes(res),
        shapeConsistent: true,
        shapeDetail: `totalBlockCount=${total}；blocks=${blocks.length}；truncated=${truncated}；anchored=${anchored}`,
        canRetryWithAnotherPair: true,
      });
      const body = [
        `共线分析${analysis}`,
        `响应装配${sourceId} → ${targetId}。`,
        `上游返回合法空共线块（totalBlockCount=${total}；blocks=${blocks.length}；truncated=${truncated}；anchored=${anchored}）。`,
        '本次未取到共线块；原因未知，不能据此判断该基因与目标装配之间是否真有共线关系。',
        ...(assemblyWarning === null ? [] : [assemblyWarning]),
        renderZeroDiagnosis(zero),
        '共线不等于一对一正交或功能等价；覆盖不推广至病原全部装配。',
      ].join('\n');
      return finish(body, res, data, prepared,
        `analysisId=${analysis}；sourceAssembly=${sourceId}；sourceVersion=${sourceVersion}；targetAssembly=${targetId}；targetVersion=${targetVersion}；assembly_catalog_checked=${assemblyWarning === null}；zero_reason=${zero.zero_reason}`,
        {
          analysisId: analysis,
          sourceAssembly: sourceId,
          sourceVersion,
          targetAssembly: targetId,
          targetVersion,
          assembly_catalog_checked: assemblyWarning === null,
          totalBlockCount: total,
          returnedBlocks: blocks.length,
          truncated,
          anchored,
          zero_reason: zero.zero_reason,
          zero,
        });
    }
    for (const block of blocks) {
      field(block, 'sourceSeq', 'string', prepared.url);
      field(block, 'targetSeq', 'string', prepared.url);
      count(block, 'anchorCount', prepared.url);
      field(object(block.matchedTargetGene, prepared.url, 'matchedTargetGene'), 'displayId', 'string', prepared.url);
    }
    const body = tableBody((shown) => `共线分析${analysis}\n响应装配${sourceId} → ${targetId}。\n总块数${total}；上游返回${blocks.length}；实际展示${shown}；上游truncated=${truncated}。\n${assemblyWarning === null ? '' : `${assemblyWarning}\n`}共线不等于一对一正交或功能等价；覆盖不推广至病原全部装配。`,
      ['源染色体', '目标染色体', '匹配目标基因', '锚点'], blocks.slice(0, maxBlocks).map((b) => [b.sourceSeq, b.targetSeq, (b.matchedTargetGene as Obj).displayId, b.anchorCount]), prepared.url);
    return finish(body, res, data, prepared, `analysisId=${analysis}；sourceAssembly=${sourceId}；sourceVersion=${sourceVersion}；targetAssembly=${targetId}；targetVersion=${targetVersion}；assembly_catalog_checked=${assemblyWarning === null}`);
  },
});

/**
 * C1：TF family 枚举只从 `/tf/status` 动态读取，不硬编码 58 个名字。
 *
 * 为什么必须校验：2026-12-08 新契约把 `MADS-box` 拆成 `MIKC_MADS` + `M-type_MADS`
 * 后，旧名仍返回 `200 + total=0`。工具若把它当「合法空结果」，模型会答「没有 MADS-box
 * 成员」——这是最危险的静默失效。目录不可达时不阻断查询，但 total=0 必须显式报错。
 */
interface TfFamilyCatalogue {
  readonly families: ReadonlySet<string>;
  readonly count: number;
}

async function tfFamilyCatalogue(ctx: ToolContext): Promise<TfFamilyCatalogue | { unreachable: string }> {
  // 不缓存：/tf/status 约 22 KB，家族会随 TF release 更新；缓存只会让新家族难排查。
  const prepared = prepareRequest({ url: endpoint('/tf/status', {}), sourceName: manifest.displayName });
  try {
    const res = await fetchPrepared(ctx, prepared, { timeoutMs: 15_000, retries: 1 });
    if (res.status < 200 || res.status >= 300) return { unreachable: `tf/status HTTP ${res.status}` };
    const data = object(res.data, prepared.url, 'tf/status 响应');
    if (!field(data, 'available', 'boolean', prepared.url)) return { unreachable: 'tf/status 返回 available=false' };
    const catalogue = object(data.catalogue, prepared.url, 'tf/status catalogue');
    const families = rows(catalogue, 'families', prepared.url).map((item) => field(item, 'name', 'string', prepared.url));
    return { families: new Set(families), count: families.length };
  } catch (error) {
    return { unreachable: error instanceof Error ? error.message.slice(0, 120) : String(error) };
  }
}

const tfMembers = checked({
  name: 'strawberry_tf_members',
  description: '查已证实的Fragaria转录因子成员，不推广至相关病原。family/species/assembly/type至少一个非空筛选；单值筛选，family/assembly/type最多256码点，species512。family会先对照/tf/status动态枚举校验：旧别名MADS-box已拆为MIKC_MADS+M-type_MADS，会显式报错并给出两个合法值；非法family不再返回200+total=0。page为1–100000默认1，pageSize为1–100默认20；本地最多20条且按字节再裁行，分别报告上游total/本页返回/实际展示。拒绝summary模式；release仅取本次响应，缺失则未知。',
  parameters: { type: 'object', properties: { family: string('TF家族，单值，最多256码点；须在/tf/status的合法枚举内（MADS-box已拆分）'), species, assembly: string('TF目录精确assembly ID，单值，最多256码点'), type: string('TF目录type原字符串，最多256码点'), page: integer(1, 100000, 1), pageSize: integer(1, 100, 20) }, additionalProperties: false },
  async run(args, ctx) {
    if (!['family', 'species', 'assembly', 'type'].some((key) => args[key] !== undefined)) throw new InvalidArgumentError('TF成员查询至少需要family/species/assembly/type中的一个非空筛选，尚未联网');
    const family = args.family as string | undefined;
    // C1：只有传了 family 才需要动态枚举；目录不可达时记录未校验，绝不因此阻断查询。
    const catalogue = family === undefined ? undefined : await tfFamilyCatalogue(ctx);
    if (family !== undefined && catalogue !== undefined && !('unreachable' in catalogue) && !catalogue.families.has(family)) {
      const allowed = [...catalogue.families].join('、');
      if (family.toLowerCase() === 'mads-box') {
        throw new SdhParamError(
          'PARAM_ERROR',
          `family=MADS-box 是旧契约别名，新契约已拆为 MIKC_MADS 与 M-type_MADS`
            + `（family_alias_resolved: "MADS-box -> [MIKC_MADS, M-type_MADS]"）。`
            + `请分别查询这两个 family；当前合法 family 共 ${catalogue.count} 个（动态取自 /tf/status，未硬编码）。`,
        );
      }
      throw new SdhParamError(
        'PARAM_ERROR',
        `family=${family} 不在 /tf/status 的 ${catalogue.count} 个合法 family 里。`
          + `合法值：${allowed}（动态取自 /tf/status，未硬编码；尚未联网查询 /tf/search）。`,
      );
    }
    const familyUnchecked = family !== undefined && catalogue !== undefined && 'unreachable' in catalogue;
    const page = (args.page as number | undefined) ?? 1;
    const pageSize = (args.pageSize as number | undefined) ?? 20;
    const { prepared, res, data } = await request(ctx, '/tf/search', { family: args.family, species: args.species, assembly: args.assembly, type: args.type, page, pageSize }, { maxShown: 20 });
    if (data.mode !== 'matches') throw new UpstreamShapeError('有筛选的TF查询未返回matches模式（意外summary），不能解释为成员0条', { url: prepared.url });
    const total = count(data, 'total', prepared.url);
    const matches = rows(data, 'matches', prepared.url);
    const returnedPage = count(data, 'page', prepared.url);
    const returnedSize = count(data, 'pageSize', prepared.url);
    const totalPages = count(data, 'totalPages', prepared.url);
    if (returnedPage !== page || returnedSize !== pageSize || matches.length > returnedSize || total < matches.length || (total === 0 && matches.length !== 0)) throw new UpstreamShapeError('TF分页或计数不一致', { url: prepared.url });
    // 目录不可达 + total=0：无法区分「非法 family」与「合法空结果」，不能当合法零值。
    if (familyUnchecked && total === 0) {
      throw new UpstreamShapeError(
        `TF家族目录 /tf/status 本次不可达（${(catalogue as { unreachable: string }).unreachable}），`
          + `且 family=${family} 返回 total=0；无法区分非法 family 与合法空结果，不能当作「没有成员」`,
        { url: prepared.url },
      );
    }
    for (const m of matches) {
      for (const key of ['geneId', 'family', 'scientificName', 'assemblyId']) field(m, key, 'string', prepared.url);
    }
    let release = '未知（本次响应未声明）';
    if (data.summary !== null && data.summary !== undefined) {
      const summary = object(data.summary, prepared.url, 'summary');
      if (summary.release !== undefined && summary.release !== null) release = field(object(summary.release, prepared.url, 'release'), 'id', 'string', prepared.url);
    }
    const enumNote = family === undefined
      ? ''
      : familyUnchecked
        ? `family=${family} 未校验（/tf/status 本次不可达）。`
        : `family=${family} 已按 /tf/status 的 ${(catalogue as TfFamilyCatalogue).count} 个合法 family 校验。`;
    const body = tableBody((shown) => `TF成员：上游total=${total}；本页返回${matches.length}；实际展示${shown}。\n响应页${returnedPage}；pageSize=${returnedSize}；totalPages=${totalPages}。${total === 0 ? '已验证合法空结果（matches模式且total=0）。' : matches.length === 0 ? '本页为空，不代表全库零成员。' : ''}\n${enumNote}\n覆盖Fragaria TF模块，不推广至相关病原。`,
      ['geneId', 'family', '物种', 'assemblyId'], matches.slice(0, 20).map((m) => [m.geneId, m.family, m.scientificName, m.assemblyId]), prepared.url);
    return finish(body, res, data, prepared, `TF release=${release}；成员装配以响应assemblyId为准，不按ID推断；family_enum_checked=${family !== undefined && !familyUnchecked}`);
  },
});

export const tools: ToolDefinition[] = [catalog, geneLookup, expression, synteny, tfMembers];
