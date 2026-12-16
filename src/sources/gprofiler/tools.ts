/**
 * g:Profiler 三个查询级出口：g:GOSt 富集 / g:Convert 基因 ID 转换 / g:Orth 同源映射。
 *
 * 上游事实（2026-11-24 本机匿名实测，证据见 fixtures/README.md 与 runs/gprofiler/）：
 *   - POST `/api/gost/profile/`：拟南芥 20 个光合基因 + GO:BP + gSCS 0.05
 *       200 / 26,039 B / 1.55 s，33 条显著；首条 GO:0009765，p=1.66e-33。
 *   - POST `/api/convert/convert/`：`organism=athaliana,target=ENSG`
 *       200 / 992 B；`target=NOPE` 仍是 200，但每行 `converted="None"`。
 *   - POST `/api/orth/orth/`：`organism=athaliana,target=osativa`
 *       200 / 2,221 B；AT1G01030 有 3 条 `n_result`，AT1G01020 为 1 条。
 *   - GET `/api/gost/profile/`：405 / 153 B —— 分析端点只接受 POST JSON。
 *   - GET `/api/util/organisms_list?organism=athaliana&extra_data=True`
 *       200 / 1,120 B；全量目录 1,113 个物种。
 *
 * 口径（写死）：
 *   - 富集是统计结果，不是因果；p 值依赖 gene list / source / background / 阈值；
 *   - `converted=None` 与 `ortholog_ensg=N/A` 只是“本次未转换/未给出映射”，不是“不存在”；
 *   - 一个输入可能多行（`n_converted>1` / `n_result>1`），逐行保留、不替用户挑一个；
 *   - 默认只查 GO:BP；不传 sources 等价全部数据源，会带上 KEGG/TRANSFAC 等底层源；
 *   - 只做查询级，不下载 GMT / 注释整包，不落盘。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, truncateToBytes, utf8Bytes } from '../../core/format.js';
import { fetchPrepared, finishResult, prefitBudget, prepareRequest, withRequestEvidence } from '../../core/request.js';
import type { PreparedRequest } from '../../core/request.js';
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { emptyRowsText } from '../outcome.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const LICENCE = 'g:Profiler ToS 允许复用/再分发结果（需引用 g:Profiler 并遵守底层源条款；KEGG/TRANSFAC 商业再分发另核）';
const CITATION = 'Kolberg L, Raudvere U, Kuzmin I, Adler P, Vilo J, Peterson H. '
  + 'g:Profiler—interoperable web service for functional enrichment analysis and gene identifier mapping '
  + '(2023 update). Nucleic Acids Research 2023, doi:10.1093/nar/gkad347';
const EXTRA = `许可：${LICENCE}；引用：${CITATION}`;

const MAX_QUERY = 100;
const MAX_SOURCES = 11;
const MAX_TERMS = 50;
const MAX_ROWS = 100;

/** g:Profiler 数据源 ID（API 文档表；不是所有源对所有物种都有注释）。 */
const SOURCE_IDS = ['GO:MF', 'GO:CC', 'GO:BP', 'KEGG', 'REAC', 'WP', 'TF', 'MIRNA', 'HPA', 'CORUM', 'HP'] as const;
const SOURCE_SET = new Set<string>(SOURCE_IDS);

/** 本仓只内置六种作物的名字 → ID；其他物种必须传 g:Profiler 自己的 ID。 */
const ORGANISM_ALIASES: Readonly<Record<string, string>> = {
  'arabidopsis thaliana': 'athaliana',
  athaliana: 'athaliana',
  'oryza sativa': 'osativa',
  'oryza sativa japonica group': 'osativa',
  osativa: 'osativa',
  'oryza sativa indica group': 'oindica',
  oindica: 'oindica',
  'zea mays': 'zmays',
  zmays: 'zmays',
  'triticum aestivum': 'taestivum',
  taestivum: 'taestivum',
  'sorghum bicolor': 'sbicolor',
  sbicolor: 'sbicolor',
  'hordeum vulgare': 'hvgoldenpromise',
  'hordeum vulgare subsp. vulgare': 'hvgoldenpromise',
  hvgoldenpromise: 'hvgoldenpromise',
};

const DOMAIN_SCOPES = ['annotated', 'known', 'custom', 'custom_annotated'] as const;
const CORRECTIONS = ['gSCS', 'bonferroni', 'fdr'] as const;

const stringSchema = (description: string): JsonSchema => ({ type: 'string', description });
const stringArraySchema = (description: string, minItems: number, maxItems: number): JsonSchema => ({
  type: 'array',
  items: { type: 'string' },
  minItems,
  maxItems,
  description,
});

// ── 参数校验（全部在联网前完成） ────────────────────────────────────────

function only(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`不认识的参数：${unknown.join(', ')}；允许：${allowed.join(', ')}（尚未联网）`);
  }
}

function requireString(args: Obj, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if (text.length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  return text;
}

function optionalString(args: Obj, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if (text.length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  return text;
}

function stringArray(args: Obj, key: string, maxItems: number, maxLength: number, fallback?: readonly string[]): string[] {
  const value = args[key];
  if (value === undefined) {
    if (fallback === undefined) throw new InvalidArgumentError(`缺少必填参数 ${key}（尚未联网）`);
    return [...fallback];
  }
  if (!Array.isArray(value)) throw new InvalidArgumentError(`参数 ${key} 必须是字符串数组（尚未联网）`);
  if (value.length === 0) {
    throw new InvalidArgumentError(`参数 ${key} 不能是空数组；本仓不把空数组解释为“全部数据源”（尚未联网）`);
  }
  if (value.length > maxItems) throw new InvalidArgumentError(`参数 ${key} 最多 ${maxItems} 项（尚未联网）`);
  return value.map((item, index) => {
    if (typeof item !== 'string' || !item.trim()) {
      throw new InvalidArgumentError(`参数 ${key}[${index}] 必须是非空字符串（尚未联网）`);
    }
    const text = item.trim();
    if (text.length > maxLength) {
      throw new InvalidArgumentError(`参数 ${key}[${index}] 超过 ${maxLength} 字符（尚未联网）`);
    }
    return text;
  });
}

function boolArg(args: Obj, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new InvalidArgumentError(`参数 ${key} 必须是布尔值（尚未联网）`);
  return value;
}

function numberArg(args: Obj, key: string, fallback: number, min: number, max: number): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= min || value > max) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 (${min}, ${max}] 的有限数字（尚未联网）`);
  }
  return value;
}

function integerArg(args: Obj, key: string, fallback: number, min: number, max: number): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 ${min}–${max} 的整数（尚未联网）`);
  }
  return value;
}

function enumArg<T extends string>(args: Obj, key: string, fallback: T, allowed: readonly T[]): T {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 ${allowed.join(' / ')} 之一（尚未联网）`);
  }
  return value as T;
}

/** 物种：接受六种作物的拉丁名/ID；其他 ID 按 g:Profiler 的写法原样传，不猜。 */
export function normaliseOrganism(raw: string, field = 'organism'): string {
  const key = raw.trim().toLowerCase();
  const id = ORGANISM_ALIASES[key] ?? key;
  if (!/^[a-z][a-z0-9]{2,40}$/.test(id)) {
    throw new InvalidArgumentError(
      `参数 ${field} 不是合法的 g:Profiler 物种 ID（小写字母+数字，如 athaliana/osativa/zmays）；`
        + '其他物种请传 organisms_list 里的 id，不要传自由文本（尚未联网）',
    );
  }
  return id;
}

/** 转换目标：命名空间是上游的封闭集合，本仓只做大小写归一，不猜等价命名空间。 */
function normaliseNamespace(raw: string): string {
  const target = raw.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{1,40}$/.test(target)) {
    throw new InvalidArgumentError(
      '参数 target 必须是命名空间名（如 ENSG / UNIPROTSWISSPROT / ENTREZGENE / TAIR_LOCUS）；'
        + '不是物种名，也不是自由文本（尚未联网）',
    );
  }
  return target;
}

function normaliseSources(args: Obj): string[] {
  const sources = stringArray(args, 'sources', MAX_SOURCES, 12, ['GO:BP']);
  for (const source of sources) {
    if (!SOURCE_SET.has(source)) {
      throw new InvalidArgumentError(
        `参数 sources 含不认识的 ID：${source}；允许：${SOURCE_IDS.join(' / ')}（尚未联网）`,
      );
    }
  }
  return sources;
}

// ── HTTP / 信封 ─────────────────────────────────────────────────────────

interface PreparedCall {
  readonly res: HttpResult;
  readonly prepared: PreparedRequest;
}

/** 只从上游 400 正文里识别固定形态，生成**本地**提示；不回显上游可控文本。 */
function badRequestHint(rawBody?: string, truncated?: boolean): string {
  if (!rawBody || truncated) return '';
  try {
    const parsed = JSON.parse(rawBody) as { message?: unknown };
    const message = typeof parsed.message === 'string' ? parsed.message : '';
    if (message.startsWith('Invalid organism')) {
      return '；上游不接受这个 organism（本仓只内置六种作物别名，其他物种请传 organisms_list 的 ID）';
    }
    if (message.includes('No legal source')) return '；上游不接受 sources 里的某个 ID，或该数据源对该物种没有注释';
    if (message.includes('is empty')) return '；query 为空';
    if (message === 'target not specified') return '；缺少 target';
  } catch {
    // 非 JSON 的 400 正文不参与提示生成。
  }
  return '';
}

async function postJson(ctx: ToolContext, pathname: string, body: Obj): Promise<PreparedCall> {
  const prepared = prepareRequest({
    url: `${API_BASE}${pathname}`,
    sourceName: manifest.displayName,
    method: 'POST',
    jsonBody: body,
  });
  try {
    const res = await fetchPrepared(ctx, prepared);
    if (res.status !== 200) {
      throw new UpstreamError(`g:Profiler 返回 HTTP ${res.status}；不能当作“没有结果”`, {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
      });
    }
    return { res, prepared };
  } catch (error) {
    if (error instanceof UpstreamError) {
      const status = error.meta.status;
      const hint = status === 400 ? badRequestHint(error.meta.rawBody, error.meta.rawBodyTruncated) : '';
      const message = status === 400
        ? `g:Profiler 拒绝了请求（HTTP 400）${hint}；400 只表示参数/物种/数据源不被接受，不能当作“没有结果”`
        : `${error.message}；该失败不能当作“没有结果”`;
      throw new UpstreamError(message, {
        ...error.meta,
        url: prepared.url,
        request: prepared.request,
      });
    }
    throw error;
  }
}

function obj(value: unknown, url: string, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}不是对象`, { url });
  }
  return value as Obj;
}

function arr(value: unknown, url: string, what: string): unknown[] {
  if (!Array.isArray(value)) throw new UpstreamShapeError(`${what}不是数组`, { url });
  return value;
}

function text(value: unknown, url: string, what: string, max = 400): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UpstreamShapeError(`${what}缺失或不是非空字符串`, { url });
  }
  const flat = value.replace(/\s+/g, ' ').trim();
  return truncateToBytes(flat, max).text;
}

function optText(value: unknown, max = 400): string | undefined {
  if (typeof value !== 'string') return undefined;
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat ? truncateToBytes(flat, max).text : undefined;
}

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function integerField(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new UpstreamShapeError(`${what}不是非负安全整数`, { url });
  }
  return value;
}

/** 统一信封：`{result: [...], meta: {...}}`；`meta` 缺失按空对象，`result` 缺失即结构漂移。 */
function envelope(payload: unknown, url: string): { result: unknown[]; meta: Obj } {
  const root = obj(payload, url, 'g:Profiler 响应');
  const result = arr(root.result, url, 'result');
  const meta = root.meta === undefined ? {} : obj(root.meta, url, 'meta');
  return { result, meta };
}

// ── 富集 ────────────────────────────────────────────────────────────────

interface EnrichHit {
  readonly source: string;
  readonly native: string;
  readonly name: string;
  readonly pValue: number;
  readonly termSize: number;
  readonly intersectionSize: number;
  readonly querySize: number;
  readonly effectiveDomainSize: number;
  readonly description?: string;
  readonly evidence?: string;
}

export interface EnrichParsed {
  readonly hits: EnrichHit[];
  readonly meta: Obj;
  readonly version?: string;
}

function evidenceSummary(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const counts = new Map<string, number>();
  for (const perGene of value) {
    if (!Array.isArray(perGene)) continue;
    for (const code of perGene) {
      if (typeof code !== 'string' || !code.trim()) continue;
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
  }
  if (counts.size === 0) return undefined;
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([code, count]) => `${code}:${count}`)
    .join(' ');
}

export function parseEnrichResponse(payload: unknown, url: string): EnrichParsed {
  const { result, meta } = envelope(payload, url);
  const hits = result.map((raw, index) => {
    const item = obj(raw, url, `result[${index}]`);
    if (item.significant === false) {
      // all_results=true 时上游可能带回不显著条目；本工具只展示显著条目。
      return undefined;
    }
    const description = optText(item.description, 240);
    const evidence = evidenceSummary(item.intersections);
    return {
      source: text(item.source, url, `result[${index}].source`, 20),
      native: text(item.native, url, `result[${index}].native`, 80),
      name: text(item.name, url, `result[${index}].name`, 160),
      pValue: (() => {
        if (typeof item.p_value !== 'number' || !Number.isFinite(item.p_value)) {
          throw new UpstreamShapeError(`result[${index}].p_value 不是有限数字`, { url });
        }
        return item.p_value;
      })(),
      termSize: integerField(item.term_size, url, `result[${index}].term_size`),
      intersectionSize: integerField(item.intersection_size, url, `result[${index}].intersection_size`),
      querySize: integerField(item.query_size, url, `result[${index}].query_size`),
      effectiveDomainSize: integerField(item.effective_domain_size, url, `result[${index}].effective_domain_size`),
      ...(description === undefined ? {} : { description }),
      ...(evidence === undefined ? {} : { evidence }),
    } satisfies EnrichHit;
  }).filter((hit): hit is EnrichHit => hit !== undefined);

  hits.sort((a, b) => a.pValue - b.pValue);
  return { hits, meta, ...(optText(meta.version, 80) === undefined ? {} : { version: optText(meta.version, 80) }) };
}

function formatP(value: number): string {
  if (value === 0) return '0';
  if (value < 0.001) return value.toExponential(2);
  return value.toPrecision(3);
}

function geneMappingSummary(meta: Obj): string {
  const genes = meta.genes_metadata;
  if (!genes || typeof genes !== 'object' || Array.isArray(genes)) return '基因映射：摘要未取到';
  const record = genes as Obj;
  const queries = record.query && typeof record.query === 'object' && !Array.isArray(record.query)
    ? Object.values(record.query as Obj)
    : [];
  const first = queries[0] && typeof queries[0] === 'object' && !Array.isArray(queries[0])
    ? queries[0] as Obj
    : undefined;
  const ensgs = first && Array.isArray(first.ensgs) ? first.ensgs.length : undefined;
  const failed = Array.isArray(record.failed) ? record.failed.length : undefined;
  const duplicates = Array.isArray(record.duplicates) ? record.duplicates.length : undefined;
  const ambiguous = record.ambiguous && typeof record.ambiguous === 'object' && !Array.isArray(record.ambiguous)
    ? Object.keys(record.ambiguous as Obj).length
    : undefined;
  if ([ensgs, failed, duplicates, ambiguous].every((value) => value === undefined)) return '基因映射：摘要未取到';
  const parts = [
    ensgs === undefined ? undefined : `成功 ${ensgs}`,
    failed === undefined ? undefined : `未映射 ${failed}`,
    ambiguous === undefined ? undefined : `歧义 ${ambiguous}`,
    duplicates === undefined ? undefined : `重复 ${duplicates}`,
  ].filter((part): part is string => part !== undefined);
  return `基因映射：${parts.join(' / ')}`;
}

function resultThresholdSummary(meta: Obj): string {
  const metadata = meta.result_metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return '';
  const parts: string[] = [];
  for (const [source, value] of Object.entries(metadata as Obj)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = value as Obj;
    const threshold = optNumber(record.threshold);
    const terms = optNumber(record.number_of_terms);
    if (threshold === undefined) continue;
    parts.push(`${source} 校正后阈值 ${formatP(threshold)}${terms === undefined ? '' : `（${terms} 个条目）`}`);
  }
  return parts.length > 0 ? parts.join('；') : '';
}

function fitBody(render: (rows: number) => string, maxRows: number, maxBytes = prefitBudget(1_300)): { body: string; rows: number } {
  // `finishResult` 的正文预算只有 1408 B；按「前缀 + 表格」一起减行，避免 markdown 表格被
  // 截在半行上，也避免正文写「前 12 条」而实际只显示 3 条。目标留 100 B 余量。
  for (let shown = maxRows; shown >= 1; shown -= 1) {
    const body = render(shown);
    if (utf8Bytes(body) <= maxBytes) return { body, rows: shown };
  }
  return { body: render(1), rows: 1 };
}

const enrichTool: ToolDefinition = {
  name: 'gprofiler_enrich',
  description:
    '对一组植物基因做功能富集（g:GOSt）：给 organism + query，返回显著条目的 source/term/名称/p 值/'
    + 'term 大小/交集/查询基因数/背景大小。默认 GO:BP、gSCS 0.05；可换 KEGG/REAC/WP/GO:MF/GO:CC 等。'
    + '富集是统计结果，不是因果；p 值依赖基因列表、数据源、背景集与阈值；0 条显著不等于没有功能。'
    + '默认只查 GO:BP（不传 sources 的“全部源”会带上 KEGG/TRANSFAC 等底层源，商业再分发另核许可）。'
    + '只做查询级，不下载 GMT/注释整包。',
  parameters: {
    type: 'object',
    properties: {
      organism: stringSchema('g:Profiler 物种 ID（如 athaliana/osativa/zmays/taestivum）或本仓内置的六种作物拉丁名；其他物种请用 organisms_list 的 ID'),
      query: stringArraySchema('基因 ID 列表（1–100 个）；ID 太长时请分批，完整请求证据上限 1536 字节', 1, MAX_QUERY),
      sources: {
        type: 'array',
        items: { type: 'string', enum: [...SOURCE_IDS] },
        minItems: 1,
        maxItems: MAX_SOURCES,
        default: ['GO:BP'],
        description: '数据源；默认 ["GO:BP"]；不传 sources 的上游默认是全部源，本仓不允许空数组',
      },
      threshold: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        default: 0.05,
        description: '校正后的显著性阈值（0,1]，默认 0.05',
      },
      correction: {
        type: 'string',
        enum: [...CORRECTIONS],
        default: 'gSCS',
        description: '多重检验校正：gSCS（默认）/ bonferroni / fdr',
      },
      all_results: { type: 'boolean', default: false, description: '是否让上游返回不显著条目；工具仍只展示显著条目' },
      no_iea: { type: 'boolean', default: false, description: '是否排除 GO 的电子注释（IEA）' },
      domain_scope: {
        type: 'string',
        enum: [...DOMAIN_SCOPES],
        default: 'annotated',
        description: '背景集口径：annotated（默认）/ known / custom / custom_annotated；后两者需 background',
      },
      background: {
        ...stringArraySchema('自定义背景基因 ID 列表；仅 domain_scope=custom/custom_annotated 时允许', 1, MAX_QUERY),
      },
      include_evidence: { type: 'boolean', default: false, description: '是否让上游返回逐基因证据码并在正文汇总（IEA=电子推断，不是实验证据）' },
      max_terms: { type: 'integer', minimum: 1, maximum: MAX_TERMS, default: 12, description: '正文最多展示多少条显著条目，默认 12' },
    },
    required: ['organism', 'query'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    return withRequestEvidence(ctx, async (scoped) => {
      only(args, ['organism', 'query', 'sources', 'threshold', 'correction', 'all_results', 'no_iea',
        'domain_scope', 'background', 'include_evidence', 'max_terms']);
      const organism = normaliseOrganism(requireString(args, 'organism', 60));
      const query = stringArray(args, 'query', MAX_QUERY, 120);
      const sources = normaliseSources(args);
      const threshold = numberArg(args, 'threshold', 0.05, 0, 1);
      const correction = enumArg(args, 'correction', 'gSCS', CORRECTIONS);
      const allResults = boolArg(args, 'all_results', false);
      const noIea = boolArg(args, 'no_iea', false);
      const domainScope = enumArg(args, 'domain_scope', 'annotated', DOMAIN_SCOPES);
      const includeEvidence = boolArg(args, 'include_evidence', false);
      const maxTerms = integerArg(args, 'max_terms', 12, 1, MAX_TERMS);
      const background = args.background === undefined
        ? undefined
        : stringArray(args, 'background', MAX_QUERY, 120);
      if ((domainScope === 'custom' || domainScope === 'custom_annotated') && background === undefined) {
        throw new InvalidArgumentError('domain_scope=custom/custom_annotated 时必须给 background（尚未联网）');
      }
      if (background !== undefined && domainScope !== 'custom' && domainScope !== 'custom_annotated') {
        throw new InvalidArgumentError('background 只在 domain_scope=custom/custom_annotated 时允许（尚未联网）');
      }

      const body: Obj = {
        organism,
        query,
        sources,
        user_threshold: threshold,
        significance_threshold_method: correction,
        all_results: allResults,
        no_iea: noIea,
        domain_scope: domainScope,
        no_evidences: !includeEvidence,
        ...(background === undefined ? {} : { background }),
      };
      const { res, prepared } = await postJson(scoped, '/gost/profile/', body);
      const parsed = parseEnrichResponse(res.data, prepared.url);
      const shown = parsed.hits.slice(0, maxTerms);
      const columns = ['源', '条目', '名称', 'p', '条目大小', '交集', '查询', '背景'];
      if (includeEvidence) columns.push('证据码');
      const rows = shown.map((hit) => {
        const row: unknown[] = [hit.source, hit.native, hit.name, formatP(hit.pValue), hit.termSize,
          hit.intersectionSize, hit.querySize, hit.effectiveDomainSize];
        if (includeEvidence) row.push(hit.evidence ?? '-');
        return row;
      });

      const thresholds = resultThresholdSummary(parsed.meta);
      const prefixFor = (shownCount: number) => [
        `g:Profiler g:GOSt：organism=${organism}；query=${query.length} 个；sources=${sources.join(',')}；`
          + `阈值 ${threshold}（${correction}）；all_results=${allResults}；no_iea=${noIea}；domain_scope=${domainScope}`,
        geneMappingSummary(parsed.meta),
        ...(thresholds ? [`上游校正后阈值：${thresholds}`] : []),
        parsed.hits.length === 0
          ? `${emptyRowsText({
            tool: 'gprofiler_enrich',
            query: { organism, sources, threshold, correction, all_results: allResults, no_iea: noIea, domain_scope: domainScope, query_count: query.length },
          })}\n`
            + '显著条目 0 条：查了、没命中显著项，不等于这些基因没有功能注释或没有富集——可放宽 threshold、换 sources、或检查未映射的基因。'
          : `显著条目：${parsed.hits.length} 条；本表列 p 值最小的前 ${shownCount} 条。`,
        '口径：p 值是统计富集，不是因果；KEGG/TRANSFAC 等底层源有独立再分发/商用限制。',
      ].filter(Boolean).join('\n');

      const fitted = parsed.hits.length === 0
        ? { body: prefixFor(0), rows: 0 }
        : fitBody((count) => {
          const table = renderTable(columns, rows.slice(0, count), { maxRows: count, maxCell: 42 });
          return `${prefixFor(count)}\n${table}`;
        }, Math.min(shown.length, maxTerms));
      const tableOnly = fitted.body;

      return finishResult({
        body: tableOnly,
        res,
        prepared,
        sourceId: manifest.id,
        extra: `${EXTRA}；g:Profiler 版本 ${parsed.version ?? '未取到（响应 meta.version 缺失）'}`,
        raw: {
          organism,
          query,
          sources,
          threshold,
          correction,
          all_results: allResults,
          no_iea: noIea,
          domain_scope: domainScope,
          total_significant: parsed.hits.length,
          shown: fitted.rows,
          version: parsed.version,
          result_metadata: parsed.meta.result_metadata,
          genes_metadata: parsed.meta.genes_metadata,
          hits: parsed.hits.slice(0, Math.min(shown.length, maxTerms)),
        },
      });
    });
  },
};

// ── 基因 ID 转换 ────────────────────────────────────────────────────────

interface ConvertRow {
  readonly incoming: string;
  readonly converted: string;
  readonly name?: string;
  readonly description?: string;
  readonly namespaces?: string;
  readonly nConverted?: number;
}

export function parseConvertResponse(payload: unknown, url: string): { rows: ConvertRow[]; meta: Obj } {
  const { result, meta } = envelope(payload, url);
  const rows = result.map((raw, index) => {
    const item = obj(raw, url, `result[${index}]`);
    const name = optText(item.name, 120);
    const description = optText(item.description, 240);
    const namespaces = optText(item.namespaces, 160);
    const nConverted = optNumber(item.n_converted);
    return {
      incoming: text(item.incoming, url, `result[${index}].incoming`, 120),
      converted: text(item.converted, url, `result[${index}].converted`, 120),
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      ...(namespaces === undefined ? {} : { namespaces }),
      ...(nConverted === undefined ? {} : { nConverted }),
    } satisfies ConvertRow;
  });
  return { rows, meta };
}

const convertTool: ToolDefinition = {
  name: 'gprofiler_convert',
  description:
    '在 g:Profiler 支持的命名空间之间转换基因 ID（g:Convert）：需 organism + target 命名空间 + query。'
    + '返回每行 incoming/converted/name/描述/命名空间；一个输入可对应多行（n_converted>1）。'
    + 'converted=None 只表示上游本次没有转换，不等于该 ID 不存在；target 是命名空间（ENSG/UNIPROTSWISSPROT/'
    + 'ENTREZGENE/TAIR_LOCUS 等），不是物种名。只做 ID 转换，不返回序列/表达/功能注释。',
  parameters: {
    type: 'object',
    properties: {
      organism: stringSchema('g:Profiler 物种 ID（如 athaliana/osativa/zmays/taestivum）或本仓内置的六种作物拉丁名'),
      target: stringSchema('目标命名空间（如 ENSG / UNIPROTSWISSPROT / UNIPROTSPTREMBL / ENTREZGENE / TAIR_LOCUS）；不是物种名'),
      query: stringArraySchema('待转换的基因 ID 列表（1–100 个）', 1, MAX_QUERY),
      numeric_ns: stringSchema('输入 ID 为纯数字时，指定上游用哪个命名空间解释（可选）'),
      max_rows: { type: 'integer', minimum: 1, maximum: MAX_ROWS, default: 15, description: '正文最多展示多少行，默认 15' },
    },
    required: ['organism', 'target', 'query'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    return withRequestEvidence(ctx, async (scoped) => {
      only(args, ['organism', 'target', 'query', 'numeric_ns', 'max_rows']);
      const organism = normaliseOrganism(requireString(args, 'organism', 60));
      const target = normaliseNamespace(requireString(args, 'target', 50));
      const query = stringArray(args, 'query', MAX_QUERY, 120);
      const numericNs = optionalString(args, 'numeric_ns', 50);
      const maxRows = integerArg(args, 'max_rows', 15, 1, MAX_ROWS);

      const body: Obj = {
        organism,
        target,
        query,
        ...(numericNs === undefined ? {} : { numeric_ns: numericNs }),
      };
      const { res, prepared } = await postJson(scoped, '/convert/convert/', body);
      const parsed = parseConvertResponse(res.data, prepared.url);
      const noneCount = parsed.rows.filter((row) => row.converted === 'None').length;
      const shown = parsed.rows.slice(0, maxRows);
      const columns = ['输入', '转换结果', '名称', 'n_converted', '描述'];
      const rows = shown.map((row) => [row.incoming, row.converted, row.name ?? '-', row.nConverted ?? '-', row.description ?? '-']);
      const prefixFor = (shownCount: number) => [
        `g:Profiler g:Convert：organism=${organism}；target=${target}；query=${query.length} 个`,
        `结果：${parsed.rows.length} 行；converted=None ${noneCount} 行；本表列前 ${shownCount} 行。`,
        noneCount > 0
          ? 'converted=None 只表示本次未转换（target 可能不是该物种可用的命名空间），不能据此判定该 ID 不存在。'
          : '所有行都有转换结果；一个输入可对应多行，逐行保留、不替用户挑一个。',
      ].join('\n');

      const fitted = rows.length === 0
        ? { body: `${prefixFor(0)}\n（上游返回 0 行：本次查询没有可展示的转换记录，不等于 ID 不存在。）`, rows: 0 }
        : fitBody((count) => {
          const table = renderTable(columns, rows.slice(0, count), { maxRows: count, maxCell: 40 });
          return `${prefixFor(count)}\n${table}`;
        }, Math.min(rows.length, maxRows));
      const bodyText = fitted.body;

      return finishResult({
        body: bodyText,
        res,
        prepared,
        sourceId: manifest.id,
        extra: EXTRA,
        raw: {
          organism,
          target,
          query,
          total: parsed.rows.length,
          none: noneCount,
          shown: fitted.rows,
          rows: parsed.rows.slice(0, Math.min(rows.length, maxRows)),
        },
      });
    });
  },
};

// ── 同源映射 ────────────────────────────────────────────────────────────

interface OrthRow {
  readonly incoming: string;
  readonly ortholog: string;
  readonly name?: string;
  readonly namespaces?: string;
  readonly nResult?: number;
}

export function parseOrthResponse(payload: unknown, url: string): { rows: OrthRow[]; meta: Obj } {
  const { result, meta } = envelope(payload, url);
  const rows = result.map((raw, index) => {
    const item = obj(raw, url, `result[${index}]`);
    const name = optText(item.name, 120);
    const namespaces = optText(item.namespaces, 160);
    const nResult = optNumber(item.n_result);
    return {
      incoming: text(item.incoming, url, `result[${index}].incoming`, 120),
      ortholog: text(item.ortholog_ensg, url, `result[${index}].ortholog_ensg`, 120),
      ...(name === undefined ? {} : { name }),
      ...(namespaces === undefined ? {} : { namespaces }),
      ...(nResult === undefined ? {} : { nResult }),
    } satisfies OrthRow;
  });
  return { rows, meta };
}

const orthTool: ToolDefinition = {
  name: 'gprofiler_orth',
  description:
    '查一个物种的基因在目标物种里的直系同源映射（g:Orth）：给 organism + target 物种 + query。'
    + '返回每行 incoming/ortholog_ensg/name/命名空间；一个输入可对应多行（n_result>1）。'
    + 'ortholog_ensg=N/A 只表示上游本次没有给出映射（target 可能不是有效物种 ID，或该物种对没有收录），'
    + '不能据此说没有同源基因；同源映射不等于功能等价或共线关系。',
  parameters: {
    type: 'object',
    properties: {
      organism: stringSchema('源物种的 g:Profiler ID（如 athaliana/osativa/zmays/taestivum）或本仓内置的拉丁名'),
      target: stringSchema('目标物种的 g:Profiler ID（如 osativa/athaliana/zmays），不是命名空间'),
      query: stringArraySchema('源物种的基因 ID 列表（1–100 个）', 1, MAX_QUERY),
      numeric_ns: stringSchema('输入 ID 为纯数字时，指定上游用哪个命名空间解释（可选）'),
      max_rows: { type: 'integer', minimum: 1, maximum: MAX_ROWS, default: 15, description: '正文最多展示多少行，默认 15' },
    },
    required: ['organism', 'target', 'query'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    return withRequestEvidence(ctx, async (scoped) => {
      only(args, ['organism', 'target', 'query', 'numeric_ns', 'max_rows']);
      const organism = normaliseOrganism(requireString(args, 'organism', 60));
      const target = normaliseOrganism(requireString(args, 'target', 60), 'target');
      const query = stringArray(args, 'query', MAX_QUERY, 120);
      const numericNs = optionalString(args, 'numeric_ns', 50);
      const maxRows = integerArg(args, 'max_rows', 15, 1, MAX_ROWS);
      if (organism === target) {
        throw new InvalidArgumentError('organism 与 target 相同：g:Orth 用于跨物种映射，不查自身（尚未联网）');
      }

      const body: Obj = {
        organism,
        target,
        query,
        ...(numericNs === undefined ? {} : { numeric_ns: numericNs }),
      };
      const { res, prepared } = await postJson(scoped, '/orth/orth/', body);
      const parsed = parseOrthResponse(res.data, prepared.url);
      const naCount = parsed.rows.filter((row) => row.ortholog === 'N/A' || row.name === 'N/A').length;
      const shown = parsed.rows.slice(0, maxRows);
      const columns = ['输入', 'ortholog_ensg', '名称', 'n_result', '命名空间'];
      const rows = shown.map((row) => [row.incoming, row.ortholog, row.name ?? '-', row.nResult ?? '-', row.namespaces ?? '-']);
      const prefixFor = (shownCount: number) => [
        `g:Profiler g:Orth：organism=${organism} → target=${target}；query=${query.length} 个`,
        `结果：${parsed.rows.length} 行；N/A ${naCount} 行；本表列前 ${shownCount} 行。`,
        naCount > 0
          ? 'ortholog_ensg=N/A 只表示上游本次没有给出映射（target 可能不是有效物种 ID，或该物种对没有收录），不能据此说没有同源基因。'
          : '一个输入可对应多行（n_result>1），逐行保留；同源映射不等于功能等价或共线关系。',
      ].join('\n');

      const fitted = rows.length === 0
        ? { body: `${prefixFor(0)}\n（上游返回 0 行：本次查询没有可展示的映射，不等于没有同源基因。）`, rows: 0 }
        : fitBody((count) => {
          const table = renderTable(columns, rows.slice(0, count), { maxRows: count, maxCell: 38 });
          return `${prefixFor(count)}\n${table}`;
        }, Math.min(rows.length, maxRows));
      const bodyText = fitted.body;

      return finishResult({
        body: bodyText,
        res,
        prepared,
        sourceId: manifest.id,
        extra: EXTRA,
        raw: {
          organism,
          target,
          query,
          total: parsed.rows.length,
          na: naCount,
          shown: fitted.rows,
          rows: parsed.rows.slice(0, Math.min(rows.length, maxRows)),
        },
      });
    });
  },
};

export function createGprofilerTools(): ToolDefinition[] {
  return [enrichTool, convertTool, orthTool];
}

export const tools: ToolDefinition[] = createGprofilerTools();
