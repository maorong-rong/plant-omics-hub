import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable } from '../../core/format.js';
import { requireStringArg, optionalIntArg } from '../../core/shape.js';
import { fetchPrepared, finishResult, prepareRequest, withRequestEvidence } from '../../core/request.js';
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { emptyRowsText } from '../outcome.js';
import { manifest } from './manifest.js';

/**
 * BAR 工具层。
 *
 * 端点分两类，证据等级不同，工具正文必须区分：
 *   - `/api/*`：官方 Swagger 2.0 收录的 JSON 端点（T1）；
 *   - `/interactions2/cgi-bin/*`：AIV 2.0 前端实际调用、但**不在 OpenAPI** 的 legacy CGI（T2）。
 *     本仓只为拟南芥的文献互作（reference + MI）与 SUBA 定位（证据 flags）使用这两个端点，
 *     真实请求与响应见 `fixtures/README.md`。
 *
 * 三条硬边界（都写进工具描述）：
 *   1. eFP 值是数据集内处理后信号，不是 raw counts；API 不暴露 mode/归一化，跨数据集不可比。
 *   2. rice 的 `/api/interactions` 没有证据类型/文献字段——不称预测、也不称实验验证。
 *   3. rice 的 `/api/loc` 只有 `predicted_location` 字段，没有证据分类，也不能叫 SUBA（SUBA 是拟南芥库）。
 */

type Obj = Record<string, unknown>;

const API = 'https://bar.utoronto.ca/api';
const AIV = 'https://bar.utoronto.ca/interactions2/cgi-bin';

const MAX_GENE_LEN = 64;
const MAX_QUERY_LEN = 64;
const MAX_DATASET_LEN = 64;
const SEARCH_ROWS = 10;
const DATASET_ROWS = 25;
const EXPRESSION_TOP = 8;
const EXPRESSION_BOTTOM = 3;
const INTERACTION_ROWS = 20;
const LOCALIZATION_ROWS = 10;

/** 本机实测有 `microarray_gene_expression/{species}/databases` 目录的 14 个物种。 */
const EXPRESSION_SPECIES: Readonly<Record<string, string>> = {
  arabidopsis: 'Arabidopsis thaliana',
  rice: 'Oryza sativa',
  maize: 'Zea mays',
  wheat: 'Triticum aestivum',
  tomato: 'Solanum lycopersicum',
  barley: 'Hordeum vulgare',
  soybean: 'Glycine max',
  grape: 'Vitis vinifera',
  poplar: 'Populus trichocarpa',
  canola: 'Brassica napus',
  medicago: 'Medicago truncatula',
  potato: 'Solanum tuberosum',
  arachis: 'Arachis hypogaea',
  cannabis: 'Cannabis sativa',
};

/** 互作/定位 JSON 端点只实测这两个物种（拟南芥走 AIV legacy CGI）。 */
const PPI_SPECIES: Readonly<Record<string, string>> = {
  arabidopsis: 'Arabidopsis thaliana',
  rice: 'Oryza sativa',
};

/**
 * 拟南芥里实测接受 AGI（而不是 Affymetrix 探针号）的 gene_expression dataset。
 * 只用于工具正文提示，不作为本地硬拒绝依据——上游新增/变化时仍以真实响应为准。
 */
const GENE_ID_DATABASES = new Set([
  'klepikova',
  'single_cell',
  'embryo',
  'germination',
  'shoot_apex',
  'gynoecium',
  'silique',
  'dna_damage',
]);

const LICENSE_BAR = '许可=CC BY 4.0（BAR Open Data Policy，需引用数据集/工具）';
const LICENSE_SUBA = '许可=CC BY 4.0（SUBA；BAR 托管，需引用 Hooper et al. 2017）';
const VERSION_NOTE = '版本=BAR 23-09（about 页）；API swagger 0.0.1';
/**
 * BAR 的 WAF 对共享默认 UA 返回 403（实测 2026-11-23：`plant-omics-mcp/0.1 …` → 403 HTML；
 * 换成带项目地址的 UA → 200 JSON）。这是源级差异，只在 BAR 请求上覆盖，不改全局 UA。
 */
const BAR_UA = 'plant-omics-agent/1.0 (+https://github.com/maorong-rong/plant-omics)';

const AGI_PATTERN = /^AT[1-5CM]G\d{5}$/i;
const RICE_LOCUS_PATTERN = /^LOC_Os\d{2}g\d{5}$/i;
const RICE_ISOFORM_PATTERN = /^LOC_Os\d{2}g\d{5}\.\d+$/i;
const GENE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DATASET_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const QUERY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._()/-]{0,63}$/;

const stringSchema = (description: string): JsonSchema => ({ type: 'string', description });

function isObject(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function objectOf(value: unknown, url: string, what: string): Obj {
  if (!isObject(value)) throw new UpstreamShapeError(`${what}不是对象（上游契约可能已变）`, { url });
  return value;
}

function arrayOf(value: unknown, url: string, what: string): unknown[] {
  if (!Array.isArray(value)) throw new UpstreamShapeError(`${what}不是数组（上游契约可能已变）`, { url });
  return value;
}

function stringOf(value: unknown, url: string, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UpstreamShapeError(`${what}不是非空字符串（上游契约可能已变）`, { url });
  }
  return value.trim();
}

function numeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function requireGene(args: Record<string, unknown>, key: string): string {
  const gene = requireStringArg(args, key, MAX_GENE_LEN);
  if (!GENE_PATTERN.test(gene)) {
    throw new InvalidArgumentError(
      `参数 ${key} 只能是基因 ID / 探针号（字母数字与 . _ -，≤64 字符），收到「${gene}」（尚未联网）`,
    );
  }
  return gene;
}

function requireAgi(args: Record<string, unknown>, key: string): string {
  const gene = requireStringArg(args, key, MAX_GENE_LEN);
  if (!AGI_PATTERN.test(gene)) {
    throw new InvalidArgumentError(
      `参数 ${key} 必须是拟南芥 AGI locus（如 AT3G24650，不带 .1 转录本后缀），收到「${gene}」（尚未联网）`,
    );
  }
  return gene.toUpperCase();
}

function requireRiceLocus(args: Record<string, unknown>, key: string): string {
  const raw = requireStringArg(args, key, MAX_GENE_LEN);
  const locus = raw.replace(/\.\d+$/, '');
  if (!RICE_LOCUS_PATTERN.test(locus)) {
    throw new InvalidArgumentError(
      `参数 ${key} 必须是水稻 MSU locus（如 LOC_Os03g19590；.1 后缀会被去掉），收到「${raw}」（尚未联网）`,
    );
  }
  return locus;
}

function requireRiceIsoform(args: Record<string, unknown>, key: string): string {
  const gene = requireStringArg(args, key, MAX_GENE_LEN);
  if (!RICE_ISOFORM_PATTERN.test(gene)) {
    throw new InvalidArgumentError(
      `参数 ${key} 必须是带转录本后缀的水稻 ID（如 LOC_Os03g19590.1）；`
      + `BAR 的 loc 端点对无后缀 ID 返回 Invalid species or gene ID，本仓不猜 .1（尚未联网）`,
    );
  }
  return gene;
}

function normalizeSpecies(
  raw: string,
  allowed: Readonly<Record<string, string>>,
  what: string,
): string {
  const text = raw.trim();
  const lower = text.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(allowed, lower)) return lower;
  for (const [key, latin] of Object.entries(allowed)) {
    if (latin.toLowerCase() === lower) return key;
  }
  throw new InvalidArgumentError(
    `${what}「${text}」不在本源已实测物种内：${Object.keys(allowed).join(', ')}（尚未联网；`
    + '没列出的物种不等于 BAR 完全没有数据，只是本仓未实测）',
  );
}

/** 读 `{wasSuccessful, data}` 信封；200 + wasSuccessful=false 也是业务失败。 */
function unwrapEnvelope(res: HttpResult, url: string): unknown {
  const body = objectOf(res.data, url, 'BAR 响应');
  if (body.wasSuccessful === false) {
    const message = typeof body.error === 'string' && body.error.trim() ? body.error.trim() : '（未给 error）';
    throw new UpstreamError(`BAR 业务失败：${message}`, {
      url,
      status: res.status,
      dataState: 'AMBIGUOUS_NO_DATA',
    });
  }
  if (body.wasSuccessful !== true) {
    throw new UpstreamShapeError('BAR 响应缺 wasSuccessful=true（上游契约可能已变）', { url, status: res.status });
  }
  return body.data;
}

async function getJson(
  ctx: ToolContext,
  url: string,
): Promise<{ prepared: ReturnType<typeof prepareRequest>; res: HttpResult }> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, { timeoutMs: 30_000, retries: 1, headers: { 'user-agent': BAR_UA } });
  return { prepared, res };
}

async function postJson(
  ctx: ToolContext,
  url: string,
  body: unknown,
): Promise<{ prepared: ReturnType<typeof prepareRequest>; res: HttpResult }> {
  const prepared = prepareRequest({
    url,
    sourceName: manifest.displayName,
    method: 'POST',
    jsonBody: body,
  });
  const res = await fetchPrepared(ctx, prepared, { timeoutMs: 45_000, retries: 1, headers: { 'user-agent': BAR_UA } });
  return { prepared, res };
}

/** 200 + 业务空结果：不降级成 NO_DATA_CONFIRMED，统一标 AMBIGUOUS_NO_DATA。 */
function ambiguous(res: HttpResult, caveat: string): HttpResult {
  return {
    ...res,
    dataState: 'AMBIGUOUS_NO_DATA',
    dataStateEvidence: {
      state: 'AMBIGUOUS_NO_DATA',
      url: res.url,
      ...(res.status === undefined ? {} : { status: res.status }),
      bodyBytes: res.bodyBytes ?? 0,
      ...(res.dataStateEvidence?.bodySha256 === undefined ? {} : { bodySha256: res.dataStateEvidence.bodySha256 }),
      ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
      shape: res.dataStateEvidence?.shape ?? 'records',
      caveat,
    },
  };
}

function tableRows(rows: unknown[][], limit: number): unknown[][] {
  return rows.slice(0, limit);
}

function renderValueTable(rows: Array<[string, number]>, limit: number): string {
  return renderTable(['样本', '值'], tableRows(rows, limit), { maxCell: 40 });
}

/** 统计：min / max / median；空数组由调用方先拦。 */
function describeNumbers(values: number[]): { min: number; max: number; median: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const min = sorted[0] as number;
  const max = sorted[sorted.length - 1] as number;
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0
    ? ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
    : (sorted[middle] as number);
  return { min, max, median };
}

function fmt(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const rounded = Math.round(value * 1000) / 1000;
  return String(rounded);
}

function percent(value: number, total: number): string {
  if (total <= 0) return '0%';
  return `${((value / total) * 100).toFixed(1)}%`;
}

function topBy<T>(rows: T[], score: (row: T) => number, limit: number): T[] {
  return [...rows].sort((a, b) => score(b) - score(a)).slice(0, limit);
}

// ── 工具实现 ────────────────────────────────────────────────────────────

export interface BarToolOptions {
  /** 测试注入（保留给未来的缓存/时钟）；当前无状态。 */
  readonly _unused?: never;
}

export function createBarTools(_options: BarToolOptions = {}): ToolDefinition[] {
  const search: ToolDefinition = {
    name: 'bar_search',
    description:
      '用 BAR 的 Gaia 检索基因名/别名/ID，返回跨物种命中（物种、locus、geneid、别名）。'
      + '什么时候用：手里只有基因名（如 ABI3、FT）或别名，需要先解析成某个物种的 locus 再查 BAR 的表达/互作/定位。'
      + '边界：Gaia 是别名索引，不保证覆盖全部物种；返回 404 "Nothing found" 只表示本次无别名匹配，'
      + '不是“该基因不存在”。不返回表达量、互作或定位本身。',
    parameters: {
      type: 'object',
      properties: {
        query: stringSchema('基因名/别名/ID，如 ABI3、AT3G24650、LOC_Os03g19590，≤64 字符'),
      },
      required: ['query'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const raw = requireStringArg(args, 'query', MAX_QUERY_LEN);
      if (!QUERY_PATTERN.test(raw)) {
        throw new InvalidArgumentError(
          `参数 query 只接受字母数字、空格与 . _ ( ) / -（≤64 字符），收到「${raw}」（尚未联网）`,
        );
      }
      return withRequestEvidence(ctx, async (scoped) => {
        const url = `${API}/gaia/aliases/${encodeURIComponent(raw)}`;
        const started = Date.now();
        let prepared: ReturnType<typeof prepareRequest>;
        let res: HttpResult;
        try {
          ({ prepared, res } = await getJson(scoped, url));
        } catch (error) {
          /**
           * Gaia 的 not-found 哨兵：HTTP 404 + `{"wasSuccessful":false,"error":"Nothing found"}`。
           * 这是**有文档的查无**（README `gaia-not-found.json`），不是上游失败；
           * 归到 0 命中，不能把「本次没匹配」说成「该基因不存在」。
           */
          if (error instanceof UpstreamError && error.meta.status === 404 && /Nothing found/i.test(error.meta.rawBody ?? '')) {
            prepared = prepareRequest({ url, sourceName: manifest.displayName });
            const rawBody = error.meta.rawBody ?? '{"wasSuccessful":false,"error":"Nothing found"}';
            const bodyBytes = new TextEncoder().encode(rawBody).length;
            const notFound: HttpResult = {
              data: { wasSuccessful: false, error: 'Nothing found' },
              url: prepared.url,
              status: 404,
              durationMs: Date.now() - started,
              attempts: error.meta.attempts ?? 1,
              bodyKind: 'json',
              bodyBytes,
              dataState: 'NO_DATA_CONFIRMED',
              dataStateEvidence: {
                state: 'NO_DATA_CONFIRMED', url: prepared.url, status: 404,
                bodyBytes, shape: 'error_envelope', sentinel: 'Nothing found',
              },
            };
            return finishResult({
              body: `${emptyRowsText({ tool: 'bar_search', query: { query: raw } })}\n`
                + 'BAR Gaia 返回 not-found 哨兵 `Nothing found`：这是“本次没有别名匹配”，不是“该基因不存在”。\n'
                + '可换正式 locus/基因 ID 再试，或用 bar_expression_datasets 确认物种是否有表达数据集。',
              res: notFound,
              prepared,
              sourceId: manifest.id,
              raw: { query: raw, matches: 0, code: 'no_match', sentinel: 'Nothing found' },
              structured: { query: raw, matches: 0, code: 'no_match' },
              extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
            });
          }
          throw error;
        }
        const hits = arrayOf(unwrapEnvelope(res, url), url, 'Gaia data').map((item) => {
          const record = objectOf(item, url, 'Gaia 命中');
          return {
            species: stringOf(record.species, url, 'Gaia species'),
            locus: typeof record.locus === 'string' && record.locus.trim() ? record.locus.trim() : '—',
            geneid: record.geneid === null || record.geneid === undefined ? '—' : String(record.geneid),
            aliases: Array.isArray(record.aliases)
              ? record.aliases.filter((alias): alias is string => typeof alias === 'string').map((alias) => alias.trim()).filter(Boolean)
              : [],
          };
        });
        const rows = hits.map((hit) => [
          hit.species,
          hit.locus,
          hit.geneid,
          hit.aliases.length === 0
            ? '—'
            : `${hit.aliases.length > 6 ? `另有 ${hit.aliases.length - 6} 个；` : ''}${hit.aliases.slice(0, 6).join('; ')}`,
        ] as unknown[]);
        if (rows.length === 0) {
          return finishResult({
            body: `${emptyRowsText({ tool: 'bar_search', query: { query: raw } })}\n`
              + '这是“本次没有别名匹配”，不是“该基因不存在”。\n'
              + '可换正式 locus/基因 ID 再试，或用 bar_expression_datasets 确认物种是否有表达数据集。',
            res: ambiguous(res, 'Gaia 200 + 空数组：没有别名命中，但不等于该基因不存在'),
            prepared,
            sourceId: manifest.id,
            raw: { query: raw, matches: 0, code: 'no_match' },
            structured: { query: raw, matches: 0, code: 'no_match' },
            extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
          });
        }
        const aliasTotal = hits.reduce((sum, hit) => sum + hit.aliases.length, 0);
        const aliasesTruncated = hits.some((hit) => hit.aliases.length > 6);
        const table = renderTable(['物种', 'locus', 'geneid', '别名（正文每行最多 6 个）'], tableRows(rows, SEARCH_ROWS), {
          maxCell: 60,
          maxRows: SEARCH_ROWS,
        });
        return finishResult({
          body: `BAR Gaia 别名检索：${raw}\n命中 ${rows.length} 条，展示前 ${Math.min(rows.length, SEARCH_ROWS)} 条；`
            + `别名共 ${aliasTotal} 个${aliasesTruncated ? '（正文超过 6 个的已标 +N，完整列表在 structuredContent.hits[].aliases）' : ''}。\n${table}\n`
            + '说明：Gaia 命中是别名索引结果；未命中的物种不代表 BAR 没有该基因数据。',
          res,
          prepared,
          sourceId: manifest.id,
          raw: { query: raw, matches: rows.length, returned: rows.length, shown: Math.min(rows.length, SEARCH_ROWS), alias_total: aliasTotal, aliases_truncated: aliasesTruncated, hits },
          structured: { query: raw, matches: rows.length, alias_total: aliasTotal, aliases_truncated: aliasesTruncated, hits },
          extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
        });
      });
    },
  };

  const expressionDatasets: ToolDefinition = {
    name: 'bar_expression_datasets',
    description:
      '列出 BAR 某个物种可用的 eFP/微阵列表达数据集（view → database）。'
      + '什么时候用：查表达值之前先确认该物种有哪些 dataset，以及 bar_expression 的 dataset 参数该填什么。'
      + '实测只有 14 个物种有目录：arabidopsis/rice/maize/wheat/tomato/barley/soybean/grape/poplar/canola/'
      + 'medicago/potato/arachis/cannabis；其他物种返回业务错误 Invalid species，不代表 BAR 全站没有该物种数据。',
    parameters: {
      type: 'object',
      properties: {
        species: stringSchema('物种简称或拉丁名，如 arabidopsis / Arabidopsis thaliana，限本源实测的 14 个'),
      },
      required: ['species'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const species = normalizeSpecies(requireStringArg(args, 'species', 64), EXPRESSION_SPECIES, '物种');
      return withRequestEvidence(ctx, async (scoped) => {
        const url = `${API}/microarray_gene_expression/${species}/databases`;
        const { prepared, res } = await getJson(scoped, url);
        const data = objectOf(unwrapEnvelope(res, url), url, `databases(${species})`);
        const databases = objectOf(data.databases, url, 'databases 字段');
        const rows = Object.entries(databases)
          .filter(([, value]) => typeof value === 'string')
          .map(([view, database]) => [view, database as string] as unknown[]);
        if (rows.length === 0) {
          return finishResult({
            body: `BAR 表达数据集目录：${species}\n上游返回 0 个 view→database 映射。`
              + '这可能是本次无目录，也可能是上游改版；不据此判定该物种没有表达数据。',
            res: ambiguous(res, 'databases 为空对象：没有可展示的数据集映射'),
            prepared,
            sourceId: manifest.id,
            raw: { species, databases: 0 },
            extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
          });
        }
        const table = renderTable(['view', 'database'], tableRows(rows, DATASET_ROWS), {
          maxCell: 40,
          maxRows: DATASET_ROWS,
        });
        const geneIdHint = species === 'arabidopsis'
          ? `拟南芥实测可用 AGI 的 dataset：${[...GENE_ID_DATABASES].join(', ')}；其余微阵列 dataset 多要求 Affymetrix 探针号（如 261585_at）。`
          : '非拟南芥的微阵列 dataset 多要求 Affymetrix 探针号；BAR 没有公开“基因 ID → 探针号”的 API，本仓不猜映射。';
        return finishResult({
          body: `BAR 表达数据集目录：${species}（${EXPRESSION_SPECIES[species]}）\n`
            + `上游 view→database 共 ${rows.length} 条，展示前 ${Math.min(rows.length, DATASET_ROWS)} 条。\n${table}\n`
            + `用法：bar_expression(species="${species}", gene=..., dataset=<database 列的值>)。\n`
            + `尺度：值是数据集内处理后信号，不是 raw counts；不同 dataset/物种不可直接比较。\n${geneIdHint}`,
          res,
          prepared,
          sourceId: manifest.id,
          raw: { species, databases: { ...databases } },
          extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
        });
      });
    },
  };

  const expression: ToolDefinition = {
    name: 'bar_expression',
    description:
      '取 BAR 单个基因在某个 eFP 数据集里的表达值（按样本）。'
      + '什么时候用：已知物种、基因 ID（或微阵列探针号）和 dataset（先用 bar_expression_datasets 查）。'
      + '尺度边界：返回的是该数据集内的处理后信号（eFP Absolute 模式按阈值缩放的归一化信号），'
      + '不是 raw counts；API 不暴露 mode/阈值/归一化方式，不同数据集/物种的数值不可直接比较。'
      + '物种覆盖不均：只有 14 个物种有数据集目录；非拟南芥微阵列数据集多要求探针号，基因 ID 可能 404/500。',
    parameters: {
      type: 'object',
      properties: {
        species: stringSchema('物种简称或拉丁名，限本源实测的 14 个（见 bar_expression_datasets）'),
        gene: stringSchema('基因 ID、locus 或 Affymetrix 探针号（如 AT3G24650、261585_at），≤64 字符'),
        dataset: stringSchema('dataset 的 database 值（如 embryo、klepikova、atgenexp_plus），先用 bar_expression_datasets 查'),
        top: { type: 'integer', minimum: 1, maximum: 20, default: EXPRESSION_TOP, description: '正文展示的前 N 个最高值样本' },
      },
      required: ['species', 'gene', 'dataset'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const species = normalizeSpecies(requireStringArg(args, 'species', 64), EXPRESSION_SPECIES, '物种');
      const gene = requireGene(args, 'gene');
      const dataset = requireStringArg(args, 'dataset', MAX_DATASET_LEN);
      if (!DATASET_PATTERN.test(dataset)) {
        throw new InvalidArgumentError(
          `参数 dataset 只接受字母数字与下划线（如 embryo、atgenexp_plus），收到「${dataset}」（尚未联网）`,
        );
      }
      const top = optionalIntArg(args, 'top', EXPRESSION_TOP, 1, 20);
      return withRequestEvidence(ctx, async (scoped) => {
        const url = `${API}/gene_expression/expression/${encodeURIComponent(dataset)}/${encodeURIComponent(gene)}`;
        const { prepared, res } = await getJson(scoped, url);
        const data = objectOf(unwrapEnvelope(res, url), url, `expression(${dataset}/${gene})`);
        if (data.success === false) {
          throw new UpstreamError(`BAR 表达查询失败：${String(data.error ?? '（未给 error）')}`, {
            url,
            status: res.status,
            dataState: 'AMBIGUOUS_NO_DATA',
          });
        }
        const records = arrayOf(data.data, url, 'expression data');
        const parsed: Array<{ name: string; value: number }> = [];
        let nonNumeric = 0;
        for (const item of records) {
          const record = objectOf(item, url, 'expression 记录');
          const name = typeof record.name === 'string' ? record.name : '';
          const value = numeric(record.value);
          if (!name || value === undefined) {
            nonNumeric += 1;
            continue;
          }
          parsed.push({ name, value });
        }
        const recordCount = numeric(data.record_count);
        if (parsed.length === 0) {
          return finishResult({
            body: `BAR 表达值：${species} / ${gene} / ${dataset}\n`
              + `上游 record_count=${recordCount === undefined ? '未给' : recordCount}，`
              + `本次解析到 0 个数值（非数值/缺样本名 ${nonNumeric} 条）。`
              + '这是“本次没有可展示的表达值”，不等于该基因在所有组织都不表达。',
            res: ambiguous(res, 'expression data 里没有可解析的 name+value 记录'),
            prepared,
            sourceId: manifest.id,
            raw: { species, gene, dataset, recordCount, parsed: [] },
            extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
          });
        }
        const stats = describeNumbers(parsed.map((record) => record.value));
        const highest = [...parsed].sort((a, b) => b.value - a.value);
        const lowest = [...parsed].sort((a, b) => a.value - b.value);
        const topRows: Array<[string, number]> = highest.slice(0, top).map((record) => [record.name, record.value]);
        const bottomRows: Array<[string, number]> = lowest.slice(0, EXPRESSION_BOTTOM).map((record) => [record.name, record.value]);
        const probset = typeof data.probset_id === 'string' ? data.probset_id : '未给';
        return finishResult({
          body: `BAR 表达值：${species} / ${gene} / ${dataset}\n`
            + `上游 record_count=${recordCount === undefined ? '未给' : recordCount}；本次解析 ${parsed.length} 个数值`
            + `（非数值 ${nonNumeric} 条）；probset_id=${probset}。\n`
            + `范围 ${fmt(stats.min)}–${fmt(stats.max)}；中位数 ${fmt(stats.median)}。\n`
            + `最高 ${Math.min(top, topRows.length)} 个样本：\n${renderValueTable(topRows, top)}\n`
            + `最低 ${Math.min(EXPRESSION_BOTTOM, bottomRows.length)} 个样本：\n${renderValueTable(bottomRows, EXPRESSION_BOTTOM)}\n`
            + '尺度：这是该 eFP dataset 内的处理后信号，不是 raw counts；API 未给 mode/阈值/归一化方式，'
            + '不同 dataset/物种的数值不可直接比较。',
          res,
          prepared,
          sourceId: manifest.id,
          raw: { species, gene, dataset, recordCount, stats, values: parsed },
          extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
        });
      });
    },
  };

  const interactions: ToolDefinition = {
    name: 'bar_interactions',
    description:
      '按基因取 BAR 的蛋白互作伙伴，支持两种证据等级：'
      + '（1）species=arabidopsis：AIV 2.0 的文献互作（legacy CGI，响应含 reference/MI/pcc；'
      + '正文按 reference+MI 是否齐全标“有文献+MI/无文献”，不额外推断实验方法）；'
      + '（2）species=rice：官方 /api/interactions，只有 protein/total_hits/Num_species/Quality/pcc，'
      + '**没有证据类型、实验方法或文献字段**——本仓不称其为预测、也不称实验验证。'
      + '不返回 PDI（蛋白-DNA 互作）；不覆盖其他物种。空结果只表示本次无记录，不等于无互作。',
    parameters: {
      type: 'object',
      properties: {
        species: stringSchema('arabidopsis 或 rice（也接受拉丁名）'),
        gene: stringSchema('arabidopsis 用 AGI（AT3G24650）；rice 用 MSU locus（LOC_Os03g19590，.1 后缀会被去掉）'),
        limit: { type: 'integer', minimum: 1, maximum: 50, default: INTERACTION_ROWS, description: '正文最多展示多少条伙伴（默认 20）' },
      },
      required: ['species', 'gene'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const species = normalizeSpecies(requireStringArg(args, 'species', 64), PPI_SPECIES, '物种');
      const limit = optionalIntArg(args, 'limit', INTERACTION_ROWS, 1, 50);
      if (species === 'rice') {
        const locus = requireRiceLocus(args, 'gene');
        return withRequestEvidence(ctx, async (scoped) => {
          const url = `${API}/interactions/rice/${encodeURIComponent(locus)}`;
          const { prepared, res } = await getJson(scoped, url);
          const rows = arrayOf(unwrapEnvelope(res, url), url, 'interactions data').map((item) => {
            const record = objectOf(item, url, '互作记录');
            const partner = typeof record.protein_1 === 'string' && record.protein_1 !== locus
              ? record.protein_1
              : typeof record.protein_2 === 'string' ? record.protein_2 : '';
            return {
              partner,
              totalHits: numeric(record.total_hits),
              speciesCount: numeric(record.Num_species),
              quality: numeric(record.Quality),
              pcc: numeric(record.pcc),
            };
          }).filter((row) => row.partner !== '');
          if (rows.length === 0) {
            return finishResult({
              body: `BAR 互作（rice）：${locus}\n本次 0 条记录。\n`
                + '注意：BAR 未给证据类型/文献字段；0 条只表示本次没有返回互作，不等于该蛋白没有互作伙伴。',
              res: ambiguous(res, 'interactions 200 + 空数组：本次无记录，不等于无互作'),
              prepared,
              sourceId: manifest.id,
              raw: { species, gene: locus, partners: 0 },
              extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
            });
          }
          rows.sort((a, b) => (b.quality ?? 0) - (a.quality ?? 0) || (b.pcc ?? 0) - (a.pcc ?? 0));
          const shown = rows.slice(0, limit);
          const table = renderTable(
            ['伙伴', 'total_hits', 'Num_species', 'Quality', 'pcc'],
            shown.map((row) => [row.partner, row.totalHits ?? '—', row.speciesCount ?? '—', row.quality ?? '—', row.pcc ?? '—']),
            { maxCell: 30, maxRows: limit },
          );
          const selfHit = rows.some((row) => row.partner === locus);
          return finishResult({
            body: `BAR 互作（rice）：${locus}\n共 ${rows.length} 条，展示前 ${shown.length} 条（按 Quality 降序，其次 pcc）。\n`
              + '证据类型：BAR /api 未给证据类型/实验方法/文献字段，total_hits/Num_species/Quality/pcc 只按原字段展示；'
              + '不能称为实验验证，也不能据此判定预测/实验。\n'
              + `自互作：${selfHit ? '有（质控时要留意）' : '未见'}。\n${table}`,
            res,
            prepared,
            sourceId: manifest.id,
            raw: { species, gene: locus, partners: rows },
            extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
          });
        });
      }
      // Arabidopsis：AIV 2.0 legacy CGI（POST JSON）。
      const agi = requireAgi(args, 'gene');
      return withRequestEvidence(ctx, async (scoped) => {
        const url = `${AIV}/get_interactions_dapseq.php`;
        const { prepared, res } = await postJson(scoped, url, {
          loci: agi,
          recursive: false,
          published: true,
          querydna: false,
        });
        const body = objectOf(res.data, url, 'AIV 响应');
        if (body.status === 'fail') {
          throw new UpstreamError(`BAR AIV 互作查询失败：${String(body.error ?? body.result ?? '（未给原因）')}`, {
            url,
            status: res.status,
            dataState: 'AMBIGUOUS_NO_DATA',
          });
        }
        const key = Object.keys(body).find((name) => name.toUpperCase() === agi);
        if (key === undefined) {
          throw new UpstreamShapeError(`AIV 响应里没有查询基因 ${agi}（上游契约可能已变）`, { url, status: res.status });
        }
        const records = arrayOf(body[key], url, `AIV ${agi} 记录`);
        const rows = records.map((item) => {
          const record = objectOf(item, url, 'AIV 互作记录');
          const partner = typeof record.target === 'string' ? record.target : '';
          const reference = typeof record.reference === 'string'
            ? record.reference.replace(/\s+/g, ' ').trim().slice(0, 80)
            : '';
          const mi = typeof record.mi === 'string' ? record.mi : '';
          return {
            partner,
            published: record.published === true,
            reference,
            mi,
            pcc: numeric(record.correlation_coefficient),
            interolog: numeric(record.interolog_confidence),
            evidence: reference !== '' && mi !== '' ? '有文献+MI' : '无文献/MI',
          };
        }).filter((row) => row.partner !== '');
        if (rows.length === 0) {
          return finishResult({
            body: `BAR 互作（arabidopsis，AIV 2.0）：${agi}\n本次 0 条记录。\n`
              + '说明：AIV 只返回它有记录的互作；0 条不等于该蛋白没有互作，也不等于数据库里一定没有。',
            res: ambiguous(res, 'AIV 返回空数组：本次无记录，不等于无互作'),
            prepared,
            sourceId: manifest.id,
            raw: { species, gene: agi, partners: 0 },
            extra: `${LICENSE_BAR}｜AIV 2.0 legacy CGI（不在 OpenAPI）｜${VERSION_NOTE}`,
          });
        }
        rows.sort((a, b) => Math.abs(b.pcc ?? 0) - Math.abs(a.pcc ?? 0));
        const shown = rows.slice(0, limit);
        const withEvidence = rows.filter((row) => row.evidence === '有文献+MI').length;
        const table = renderTable(
          ['伙伴', '证据', 'MI', '文献', 'pcc', 'interolog_conf'],
          shown.map((row) => [row.partner, row.evidence, row.mi || '—', row.reference || '—', row.pcc ?? '—', row.interolog ?? '—']),
          { maxCell: 36, maxRows: limit },
        );
        return finishResult({
          body: `BAR 互作（arabidopsis，AIV 2.0）：${agi}\n`
            + `共 ${rows.length} 条，展示前 ${shown.length} 条（按 |pcc| 降序）；有文献+MI ${withEvidence} 条，`
            + `无文献/MI ${rows.length - withEvidence} 条。\n`
            + '证据口径：AIV 2.0 是 BAR 的拟南芥文献互作库（前端说明：confirmed PPIs 来自 BioGRID/BIND 等，'
            + '带 MI 术语）；本仓只按“reference + MI 是否齐全”标注，不额外推断实验方法。'
            + '不返回 PDI；predicted interolog 与 experimental 的区分未由该响应字段直接声明。\n'
            + `${table}`,
          res,
          prepared,
          sourceId: manifest.id,
          raw: { species, gene: agi, partners: rows },
          extra: `${LICENSE_BAR}｜AIV 2.0 legacy CGI（不在 OpenAPI）｜${VERSION_NOTE}`,
        });
      });
    },
  };

  const localization: ToolDefinition = {
    name: 'bar_localization',
    description:
      '按基因取亚细胞定位证据，按物种分两条路：'
      + '（1）species=arabidopsis：SUBA4（AIV legacy CGI），返回 includes_experimental / includes_predicted '
      + '两个基因级证据 flags 与各位置分数；没有 homolog 分类（include_homologs 实测被忽略）。'
      + '（2）species=rice：官方 /api/loc，只有 predicted_location 字段（如 Nucleus / Chloroplast,Nucleus），'
      + '**没有实验/预测/同源分类**，也不能称为 SUBA（SUBA 是拟南芥库）。'
      + '定位不等于表达；空记录只表示本次无定位记录，不写成“不存在”。',
    parameters: {
      type: 'object',
      properties: {
        species: stringSchema('arabidopsis 或 rice（也接受拉丁名）'),
        gene: stringSchema('arabidopsis 用 AGI（AT3G24650）；rice 用带转录本后缀的 ID（LOC_Os03g19590.1）'),
        include_predicted: {
          type: 'boolean',
          default: true,
          description: '仅 arabidopsis/SUBA：true=同时含预测证据；false=只看实验证据（上游 include_predicted=false）',
        },
      },
      required: ['species', 'gene'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const species = normalizeSpecies(requireStringArg(args, 'species', 64), PPI_SPECIES, '物种');
      const includePredicted = args.include_predicted === undefined ? true : args.include_predicted;
      if (typeof includePredicted !== 'boolean') {
        throw new InvalidArgumentError('参数 include_predicted 必须是布尔值（尚未联网）');
      }
      if (species === 'rice') {
        const isoform = requireRiceIsoform(args, 'gene');
        return withRequestEvidence(ctx, async (scoped) => {
          const url = `${API}/loc/rice/${encodeURIComponent(isoform)}`;
          const { prepared, res } = await getJson(scoped, url);
          const data = objectOf(unwrapEnvelope(res, url), url, `loc(${isoform})`);
          const predicted = typeof data.predicted_location === 'string' ? data.predicted_location.trim() : '';
          const locations = predicted === '' ? [] : predicted.split(',').map((item) => item.trim()).filter(Boolean);
          if (locations.length === 0) {
            return finishResult({
              body: `BAR 定位（rice）：${isoform}\n上游没有给 predicted_location。\n`
                + '这是“本次没有定位记录”，不是“该蛋白没有定位”；BAR 也未给证据类型。',
              res: ambiguous(res, 'predicted_location 为空：本次无定位记录'),
              prepared,
              sourceId: manifest.id,
              raw: { species, gene: isoform, locations: [] },
              extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
            });
          }
          return finishResult({
            body: `BAR 定位（rice）：${isoform}\n预测位置：${locations.join('、')}（上游字段 predicted_location）。\n`
              + '证据类型：该端点只返回 predicted_location，没有实验/预测/同源分类；'
              + '上游未声明算法/证据来源，本仓不把它称为 SUBA（SUBA 是拟南芥数据库）。',
            res,
            prepared,
            sourceId: manifest.id,
            raw: { species, gene: isoform, locations },
            extra: `${LICENSE_BAR}｜${VERSION_NOTE}`,
          });
        });
      }
      // Arabidopsis：SUBA4 legacy CGI（POST JSON）。
      const agi = requireAgi(args, 'gene');
      return withRequestEvidence(ctx, async (scoped) => {
        const url = `${AIV}/suba4.php`;
        const { prepared, res } = await postJson(scoped, url, {
          AGI_IDs: [agi],
          include_predicted: includePredicted,
        });
        const body = objectOf(res.data, url, 'SUBA 响应');
        if (body.status === 'fail') {
          throw new UpstreamError(`BAR SUBA 查询失败：${String(body.result ?? body.error ?? '（未给原因）')}`, {
            url,
            status: res.status,
            dataState: 'AMBIGUOUS_NO_DATA',
          });
        }
        const key = Object.keys(body).find((name) => name.toUpperCase() === agi);
        if (key === undefined) {
          throw new UpstreamShapeError(`SUBA 响应里没有查询基因 ${agi}（上游契约可能已变）`, { url, status: res.status });
        }
        const record = objectOf(body[key], url, `SUBA ${agi}`);
        const rows = arrayOf(record.data, url, 'SUBA 位置记录');
        const locations = rows.map((item) => {
          const entry = objectOf(item, url, 'SUBA 位置项');
          const entries = Object.entries(entry).filter(([, value]) => numeric(value) !== undefined);
          const first = entries[0];
          if (first === undefined) return { location: '（未命名）', count: 0 };
          return { location: first[0], count: numeric(first[1]) as number };
        }).filter((row) => row.count > 0);
        const includesExperimental = record.includes_experimental === 'yes';
        const includesPredicted = record.includes_predicted === 'yes';
        if (locations.length === 0) {
          return finishResult({
            body: `BAR/SUBA 定位（arabidopsis）：${agi}；include_predicted=${includePredicted}\n`
              + `证据 flags：includes_experimental=${String(record.includes_experimental ?? '未给')}；`
              + `includes_predicted=${String(record.includes_predicted ?? '未给')}。\n`
              + 'SUBA 没有该 AGI 的位置记录。这是“本次无记录”，不是“该蛋白没有定位”。',
            res: ambiguous(res, 'SUBA data 为空且两个证据 flags 均为 no：本次无定位记录'),
            prepared,
            sourceId: manifest.id,
            raw: { species, gene: agi, includePredicted, locations: [], includesExperimental, includesPredicted },
            extra: `${LICENSE_SUBA}｜AIV 2.0 legacy CGI（不在 OpenAPI）｜${VERSION_NOTE}`,
          });
        }
        const total = locations.reduce((sum, row) => sum + row.count, 0);
        locations.sort((a, b) => b.count - a.count);
        const table = renderTable(
          ['位置', '分数', '占比（按本响应合计）'],
          locations.slice(0, LOCALIZATION_ROWS).map((row) => [row.location, row.count, percent(row.count, total)]),
          { maxCell: 36, maxRows: LOCALIZATION_ROWS },
        );
        return finishResult({
          body: `BAR/SUBA 定位（arabidopsis）：${agi}；include_predicted=${includePredicted}\n`
            + `证据 flags：includes_experimental=${String(record.includes_experimental ?? '未给')}；`
            + `includes_predicted=${String(record.includes_predicted ?? '未给')}。\n`
            + `共 ${locations.length} 个位置；分数合计 ${total}（不是表达量）。\n${table}\n`
            + '口径：SUBA 是拟南芥亚细胞定位数据库（实验=荧光标记/质谱，预测=序列特征）；'
            + '本响应只给基因级 includes_* flags，没有逐位置的证据类型，也没有 homolog 分类；'
            + '占比按本响应分数合计计算，不是全库比例。',
          res,
          prepared,
          sourceId: manifest.id,
          raw: { species, gene: agi, includePredicted, locations, includesExperimental, includesPredicted, total },
          extra: `${LICENSE_SUBA}｜AIV 2.0 legacy CGI（不在 OpenAPI）｜${VERSION_NOTE}`,
        });
      });
    },
  };

  return [search, expressionDatasets, expression, interactions, localization];
}

export const tools: ToolDefinition[] = createBarTools();
