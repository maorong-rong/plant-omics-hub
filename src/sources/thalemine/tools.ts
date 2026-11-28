/**
 * ThaleMine 三个查询级出口：基因注释 / 策展互作 / GeneRIF 功能语句。
 *
 * 上游事实（2026-11-24 本机匿名实测，fixtures/README.md 与 runs/thalemine/ 留证）：
 *   - InterMine 5.1 REST：`/service/version|model|templates|query/results|template/results`。
 *   - `query/results` 的每个 where 约束必须带 `code`；不带 code 上游返回 HTTP 500
 *     “Service failed”（同一查询补 code 即 200）。本文件的查询全部显式带 code。
 *   - v35 的 model 没有 Expression / MicroArrayAtlas 类；DataSet 只有 BioGRID / IntAct /
 *     GeneRIF / GO / TAIR / UniProt / InterPro / Panther / PSI。**没有表达量可返回**。
 *   - 互作是 BioGRID / IntAct 的策展条目（一行一条证据，含 detection method 与 PubMed）；
 *     GeneRIF 是 NCBI 策展的一句话功能语句。两者都不是表达量。
 *
 * 口径红线：不把 GeneRIF/互作条数写成“表达量/实验数”；0 条只写“本次未取到”，不写“不存在”。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import { validateArgs } from '../../core/invoke.js';
import {
  fetchPrepared,
  finishResult,
  MAX_BODY_BYTES,
  prepareRequest,
  type PreparedRequest,
} from '../../core/request.js';
import { classifyResponse } from '../../core/state.js';
import type { DataState } from '../../core/state.js';
import type { HttpResult, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

interface Query {
  readonly model: { readonly name: 'genomic' };
  readonly from: string;
  readonly select: readonly string[];
  readonly where: readonly Obj[];
  readonly constraintLogic?: string;
  readonly orderBy?: readonly Obj[];
}

const BASE = manifest.apiBase;
const QUERY_URL = `${BASE}/service/query/results`;
const MODEL = { name: 'genomic' } as const;
const BODY_BUDGET = MAX_BODY_BYTES;
const VERSION = 'InterMine API 35 / BAR ThaleMine v5.1.0-20250704';
// BAR 的 WAF 对共享默认 UA（`plant-omics-mcp/0.1 …`）返回 403 HTML；同一 URL 换项目 UA 返回 200 JSON。
// 只在 ThaleMine 请求上显式覆盖，不改全局 UA（与 bar 源同一处理）。
const THALEMINE_UA = 'plant-omics-agent/1.0 (+https://github.com/maorong-rong/plant-omics)';
const LICENSE = 'BAR 站点 CC BY 4.0（逐数据集许可混合，见 manifest）';
const AGI = /^AT[1-5CM]G\d{5}$/i;
const INTERACTION_ROW_LIMIT = 200;

const GENE_SELECT = [
  'Gene.primaryIdentifier',
  'Gene.symbol',
  'Gene.name',
  'Gene.briefDescription',
  'Gene.tairShortDescription',
  'Gene.tairCuratorSummary',
  'Gene.tairAliases',
  'Gene.organism.name',
  'Gene.chromosome.primaryIdentifier',
  'Gene.length',
] as const;

const RESOLVE_SELECT = [
  'Gene.primaryIdentifier',
  'Gene.symbol',
  'Gene.name',
] as const;

const INTERACTION_SELECT = [
  'Interaction.participant1.primaryIdentifier',
  'Interaction.participant1.symbol',
  'Interaction.participant2.primaryIdentifier',
  'Interaction.participant2.symbol',
  'Interaction.details.dataSets.name',
  'Interaction.details.experiment.interactionDetectionMethods.name',
  'Interaction.details.type',
  'Interaction.details.relationshipType',
  'Interaction.details.experiment.publication.pubMedId',
] as const;

const GENERIF_SELECT = [
  'Gene.primaryIdentifier',
  'Gene.symbol',
  'Gene.geneRifs.annotation',
  'Gene.geneRifs.timeStamp',
  'Gene.geneRifs.publication.pubMedId',
  'Gene.geneRifs.publication.title',
] as const;

// ── 本地校验（全部在联网之前）───────────────────────────────────────────

function assertKnownArgs(args: Obj, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new InvalidArgumentError(`未知参数 ${key}（允许：${allowed.join(' / ')}；尚未联网）`);
    }
  }
}

function requireString(args: Obj, key: string, max = 120): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if ([...text].length > max) {
    throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  }
  if (/[\u0000-\u001F\u007F]/.test(text)) {
    throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未联网）`);
  }
  return text;
}

function normalizeLimit(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    throw new InvalidArgumentError(`参数 limit 必须是 1–${max} 的整数（尚未联网）`);
  }
  return raw;
}

/** AGI 统一大写；symbol 保持原样（TAIR symbol 大小写敏感）。 */
function normalizeGene(raw: unknown): { readonly value: string; readonly isAgi: boolean } {
  const value = requireString({ gene: raw }, 'gene', 40);
  const isAgi = AGI.test(value);
  return { value: isAgi ? value.toUpperCase() : value, isAgi };
}

// ── 请求与解析 ──────────────────────────────────────────────────────────

function queryUrl(query: Query, size?: number): string {
  const params = new URLSearchParams();
  params.set('query', JSON.stringify(query));
  params.set('format', 'json');
  if (size !== undefined) params.set('size', String(size));
  return `${QUERY_URL}?${params.toString()}`;
}

async function getJson(
  ctx: ToolContext,
  url: string,
): Promise<{ prepared: PreparedRequest; res: HttpResult }> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, {
    timeoutMs: 30_000,
    maxTotalMs: 90_000,
    retries: 1,
    headers: { 'user-agent': THALEMINE_UA },
  });
  if (res.bodyKind === 'empty' || (res.bodyBytes ?? 1) === 0) {
    throw new UpstreamError(
      `上游 HTTP ${res.status} 但正文为空（0 字节）；同形态也可能由代理/改版产生，不能据此判定数据缺失`,
      {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
        dataState: 'AMBIGUOUS_NO_DATA',
        dataStateEvidence: res.dataStateEvidence as unknown as Record<string, unknown>,
      },
    );
  }
  return { prepared, res };
}

function objectOf(value: unknown, url: string, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}不是对象`, { url });
  }
  return value as Obj;
}

function optText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const text = value.trim();
    return text === '' ? undefined : text;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function reqText(value: unknown, url: string, what: string): string {
  const text = optText(value);
  if (text === undefined) throw new UpstreamShapeError(`ThaleMine ${what} 缺失`, { url });
  return text;
}

interface QueryPage {
  readonly rows: readonly (readonly unknown[])[];
}

/** 读 InterMine `{wasSuccessful, results, columnHeaders, views}` 信封。 */
function readQueryPage(data: unknown, url: string): QueryPage {
  const root = objectOf(data, url, 'ThaleMine 响应');
  if (root.wasSuccessful === false) {
    const message = typeof root.error === 'string' && root.error.trim() ? root.error.trim() : '（未给 error）';
    throw new UpstreamError(`ThaleMine 业务失败：${message}`, {
      url,
      status: 200,
      dataState: 'AMBIGUOUS_NO_DATA',
      dataStateEvidence: { state: 'AMBIGUOUS_NO_DATA', url, status: 200, bodyBytes: 0, shape: 'error_envelope' },
    });
  }
  if (root.wasSuccessful !== true) {
    throw new UpstreamShapeError('ThaleMine 响应缺 wasSuccessful=true（上游契约可能已变）', { url });
  }
  if (!Array.isArray(root.results)) {
    throw new UpstreamShapeError('ThaleMine 响应的 results 不是数组', { url });
  }
  const rows = root.results.map((row) => {
    if (!Array.isArray(row)) throw new UpstreamShapeError('ThaleMine 的 results 成员不是数组', { url });
    return row;
  });
  return { rows };
}

function evidenceWith(res: HttpResult, state: DataState, caveat: string): HttpResult {
  const base = res.dataStateEvidence ?? classifyResponse({
    url: res.url,
    status: res.status,
    parsed: res.data,
    ...(res.bodyKind === undefined ? {} : { bodyKind: res.bodyKind }),
    ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }),
    ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
  });
  return { ...res, dataState: state, dataStateEvidence: { ...base, state, caveat } };
}

// ── 输出排版 ────────────────────────────────────────────────────────────

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

/**
 * 裁剪到正文预算：先保头，再逐行放；放不下的写明还有几行没展示。
 *
 * `footer` 可由调用方覆盖：互作列表有 offset 翻页，必须告诉模型**下一批从哪取**，
 * 只说"另有 N 行未展示"会把剩下的人卡在拿不到的状态。
 */
function fitBody(
  header: string,
  blocks: readonly string[],
  footer: (dropped: number) => string = (dropped) => (dropped > 0 ? `另有 ${dropped} 行本次未展示（4 KB 预算）。` : ''),
): string {
  let body = header;
  let shown = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const candidate = `${body}\n${block}`;
    const suffix = footer(blocks.length - (i + 1));
    if (utf8Bytes(suffix ? `${candidate}\n${suffix}` : candidate) > BODY_BUDGET) break;
    body = candidate;
    shown = i + 1;
  }
  const dropped = blocks.length - shown;
  if (shown === 0) {
    const fallback = utf8Bytes(header) <= BODY_BUDGET ? header : 'ThaleMine 返回内容超出正文预算，请缩小查询范围。';
    return dropped > 0 ? `${fallback}\n${footer(dropped)}` : fallback;
  }
  return dropped > 0 ? `${body}\n${footer(dropped)}` : body;
}

function toolExtra(): string {
  return `版本 ${VERSION}｜许可 ${LICENSE}｜仅拟南芥基因注释/互作，不含表达量`;
}

// ── 基因解析（symbol → AGI）────────────────────────────────────────────

interface GeneRef {
  readonly agi: string;
  readonly symbol?: string;
  readonly name?: string;
}

interface ResolveOutcome {
  readonly prepared: PreparedRequest;
  readonly res: HttpResult;
  readonly genes: readonly GeneRef[];
}

function readGeneRefs(page: QueryPage, url: string): GeneRef[] {
  const out = new Map<string, GeneRef>();
  for (const row of page.rows) {
    const agi = reqText(row[0], url, 'Gene.primaryIdentifier');
    const ref: GeneRef = {
      agi,
      ...(optText(row[1]) === undefined ? {} : { symbol: optText(row[1]) }),
      ...(optText(row[2]) === undefined ? {} : { name: optText(row[2]) }),
    };
    out.set(agi, ref);
  }
  return [...out.values()];
}

async function resolveSymbol(ctx: ToolContext, symbol: string): Promise<ResolveOutcome> {
  const query: Query = {
    model: MODEL,
    from: 'Gene',
    select: RESOLVE_SELECT,
    where: [{ path: 'Gene.symbol', op: '=', value: symbol, code: 'A' }],
  };
  const url = queryUrl(query, 10);
  const { prepared, res } = await getJson(ctx, url);
  const page = readQueryPage(res.data, prepared.url);
  return { prepared, res, genes: readGeneRefs(page, prepared.url) };
}

function geneRefList(genes: readonly GeneRef[], limit = 10): string {
  const rows = genes.slice(0, limit).map((gene) => [gene.agi, gene.symbol ?? '-', gene.name ?? '-']);
  return renderTable(['AGI', 'symbol', '名称'], rows, { maxCell: 40, maxRows: limit });
}

// ── 工具 1：基因注释 ────────────────────────────────────────────────────

const geneTool: ToolDefinition = {
  name: 'thalemine_gene',
  description:
    '按拟南芥 AGI（如 AT3G24650）或精确基因 symbol（如 ABI3）取 ThaleMine 的基因注释：'
    + '名称、物种、染色体、长度、TAIR 短描述/别名/curator summary。'
    + '这是 TAIR 基因注释入口，不返回表达量；互作用 thalemine_interactions，'
    + 'GeneRIF 功能语句用 thalemine_generif。symbol 是精确匹配，不支持模糊/别名检索；'
    + '0 条只说明本次没匹配，不等于该基因不存在。',
  parameters: {
    type: 'object',
    properties: {
      gene: { type: 'string', description: '拟南芥 AGI（AT3G24650）或精确 symbol（ABI3）' },
    },
    required: ['gene'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['gene']);
    const { value: gene, isAgi } = normalizeGene(args.gene);
    const query: Query = {
      model: MODEL,
      from: 'Gene',
      select: GENE_SELECT,
      where: isAgi
        ? [{ path: 'Gene.primaryIdentifier', op: '=', value: gene, code: 'A' }]
        : [{ path: 'Gene.symbol', op: '=', value: gene, code: 'A' }],
    };
    const url = queryUrl(query, isAgi ? undefined : 10);
    const { prepared, res } = await getJson(ctx, url);
    const page = readQueryPage(res.data, prepared.url);

    if (page.rows.length === 0) {
      const body = [
        `未取到基因 ${gene} 的 ThaleMine 记录。`,
        '本次没有匹配；这不等于该 AGI/symbol 在 ThaleMine 全库不存在（可能是写法、符号大小写或索引更新）。',
        '如为 symbol，请确认是精确 symbol；也可改用 AGI。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + results=[]：空结果不是有文档的 not-found 哨兵'),
        prepared,
        sourceId: manifest.id,
        raw: { gene, is_agi: isAgi, returned: 0 },
        extra: toolExtra(),
      });
    }

    interface GeneRow extends GeneRef {
      readonly brief?: string;
      readonly short?: string;
      readonly summary?: string;
      readonly aliases?: string;
      readonly organism?: string;
      readonly chromosome?: string;
      readonly length?: string;
    }

    const genes = new Map<string, GeneRow>();
    for (const row of page.rows) {
      const agi = reqText(row[0], prepared.url, 'Gene.primaryIdentifier');
      const geneRow: GeneRow = {
        agi,
        ...(optText(row[1]) === undefined ? {} : { symbol: optText(row[1]) }),
        ...(optText(row[2]) === undefined ? {} : { name: optText(row[2]) }),
        ...(optText(row[3]) === undefined ? {} : { brief: optText(row[3]) }),
        ...(optText(row[4]) === undefined ? {} : { short: optText(row[4]) }),
        ...(optText(row[5]) === undefined ? {} : { summary: optText(row[5]) }),
        ...(optText(row[6]) === undefined ? {} : { aliases: optText(row[6]) }),
        ...(optText(row[7]) === undefined ? {} : { organism: optText(row[7]) }),
        ...(optText(row[8]) === undefined ? {} : { chromosome: optText(row[8]) }),
        ...(optText(row[9]) === undefined ? {} : { length: optText(row[9]) }),
      };
      genes.set(agi, geneRow);
    }
    const list = [...genes.values()];

    if (list.length > 1) {
      const body = [
        `基因 ${gene} 命中 ${list.length} 个记录，未展开注释（避免把多个基因的字段混在一起）。`,
        geneRefList(list),
        '请改用 AGI 指定一个基因。',
      ].join('\n');
      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        raw: { gene, is_agi: isAgi, returned: list.length, genes: list.map((item) => item.agi) },
        extra: toolExtra(),
      });
    }

    const g = list[0]!;
    const head = `基因 ${g.agi}（${g.symbol ?? '无 symbol'}）`;
    const location = [
      g.organism ?? '物种未给',
      g.chromosome ?? '染色体未给',
      g.length === undefined ? '长度未给' : `${Number(g.length).toLocaleString('en-US')} bp`,
    ].join('｜');
    const blocks = [
      `名称：${g.name ?? '上游未给'}｜${location}`,
      g.brief === undefined ? '' : `简述：${clip(g.brief, 140)}`,
      g.short === undefined || g.short === g.brief ? '' : `TAIR 短描述：${clip(g.short, 140)}`,
      g.aliases === undefined ? '' : `TAIR 别名：${clip(g.aliases, 120)}`,
      g.summary === undefined ? 'TAIR curator summary：上游未给' : `TAIR curator summary（节选）：${clip(g.summary, 520)}`,
      '口径：TAIR 基因注释，不是表达量；互作/GeneRIF 分别用 thalemine_interactions / thalemine_generif。',
    ].filter((line) => line !== '');
    const body = fitBody(head, blocks);
    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        gene: g.agi,
        symbol: g.symbol ?? null,
        name: g.name ?? null,
        organism: g.organism ?? null,
        chromosome: g.chromosome ?? null,
        length: g.length ?? null,
        brief_description: g.brief ?? null,
        tair_short_description: g.short ?? null,
        tair_curator_summary: g.summary ?? null,
        tair_aliases: g.aliases ?? null,
      },
      extra: toolExtra(),
    });
  },
};

// ── 工具 2：策展互作 ────────────────────────────────────────────────────

interface InteractionRecord {
  readonly partner: string;
  readonly partnerSymbol?: string;
  /** 查询基因自身的 symbol（来自 participant1 或 participant2 的 symbol 列）。 */
  readonly querySymbol?: string;
  readonly dataset?: string;
  readonly method?: string;
  readonly type?: string;
  readonly relationship?: string;
  readonly pubmed?: string;
}

interface PartnerAgg {
  readonly partner: string;
  readonly symbol?: string;
  count: number;
  readonly datasets: Set<string>;
  readonly methods: Set<string>;
  readonly relationships: Set<string>;
  readonly pubmeds: Set<string>;
}

function readInteractions(page: QueryPage, url: string, queryAgi: string): InteractionRecord[] {
  const out: InteractionRecord[] = [];
  for (const row of page.rows) {
    if (row.length < INTERACTION_SELECT.length) {
      throw new UpstreamShapeError('ThaleMine 互作行少于 9 列（上游契约可能已变）', { url });
    }
    const p1 = reqText(row[0], url, 'Interaction.participant1.primaryIdentifier');
    const p2 = reqText(row[2], url, 'Interaction.participant2.primaryIdentifier');
    const isP1 = p1.toUpperCase() === queryAgi.toUpperCase();
    const partner = isP1 ? p2 : p1;
    const partnerSymbol = optText(isP1 ? row[3] : row[1]);
    const querySymbol = optText(isP1 ? row[1] : row[3]);
    out.push({
      partner,
      ...(partnerSymbol === undefined ? {} : { partnerSymbol }),
      ...(querySymbol === undefined ? {} : { querySymbol }),
      ...(optText(row[4]) === undefined ? {} : { dataset: optText(row[4]) }),
      ...(optText(row[5]) === undefined ? {} : { method: optText(row[5]) }),
      ...(optText(row[6]) === undefined ? {} : { type: optText(row[6]) }),
      ...(optText(row[7]) === undefined ? {} : { relationship: optText(row[7]) }),
      ...(optText(row[8]) === undefined ? {} : { pubmed: optText(row[8]) }),
    });
  }
  return out;
}

function aggregatePartners(records: readonly InteractionRecord[]): PartnerAgg[] {
  const map = new Map<string, PartnerAgg>();
  for (const record of records) {
    const key = record.partner.toUpperCase();
    let agg = map.get(key);
    if (!agg) {
      agg = {
        partner: record.partner,
        ...(record.partnerSymbol === undefined ? {} : { symbol: record.partnerSymbol }),
        count: 0,
        datasets: new Set<string>(),
        methods: new Set<string>(),
        relationships: new Set<string>(),
        pubmeds: new Set<string>(),
      };
      map.set(key, agg);
    }
    agg.count += 1;
    if (record.dataset !== undefined) agg.datasets.add(record.dataset);
    if (record.method !== undefined) agg.methods.add(record.method);
    if (record.relationship !== undefined) agg.relationships.add(record.relationship);
    if (record.pubmed !== undefined) agg.pubmeds.add(record.pubmed);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.partner.localeCompare(b.partner));
}

function partnerLine(agg: PartnerAgg): string {
  const bits = [`${agg.partner}${agg.symbol ? ` ${agg.symbol}` : ''}`, `${agg.count} 条`];
  if (agg.datasets.size > 0) bits.push([...agg.datasets].slice(0, 2).join('/'));
  if (agg.methods.size > 0) bits.push([...agg.methods].slice(0, 3).join('、'));
  if (agg.relationships.size > 0) bits.push([...agg.relationships].slice(0, 2).join('、'));
  if (agg.pubmeds.size > 0) bits.push(`PMID ${[...agg.pubmeds].slice(0, 3).join('、')}`);
  return `- ${bits.join('｜')}`;
}

const interactionsTool: ToolDefinition = {
  name: 'thalemine_interactions',
  description:
    '按拟南芥 AGI（如 AT3G24650）或精确 symbol（如 ABI3）取 ThaleMine 的策展蛋白互作伙伴：'
    + '伙伴 AGI/symbol、数据集（BioGRID/IntAct）、检测方法、互作类型/关系、PubMed。'
    + '查询同时覆盖 participant1 与 participant2 两个方向；一行对应一条证据，同一伙伴可有多条。'
    + '伙伴超过一页时用 limit（1–30）+ offset（0 起）翻页；正文写本页范围、伙伴总数与下一页 offset。'
    + '这是策展条目，不是 STRING 置信网络；不把互作写成实验验证，也不返回 PDI（蛋白-DNA）。'
    + '0 条只说明本次没取到，不等于该基因没有互作。',
  parameters: {
    type: 'object',
    properties: {
      gene: { type: 'string', description: '拟南芥 AGI（AT3G24650）或精确 symbol（ABI3）' },
      limit: { type: 'integer', minimum: 1, maximum: 30, default: 8, description: '本页最多展示多少个互作伙伴（默认 8）' },
      offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0, description: '跳过多少个互作伙伴，用于翻页（0 起，默认 0）' },
    },
    required: ['gene'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['gene', 'limit', 'offset']);
    const { value: input, isAgi } = normalizeGene(args.gene);
    const limit = normalizeLimit(args.limit, 8, 30);
    const offset = args.offset === undefined ? 0 : Number(args.offset);
    if (!Number.isInteger(offset) || offset < 0) {
      throw new InvalidArgumentError('参数 offset 必须是 ≥ 0 的整数（尚未联网）');
    }

    let agi = input;
    let symbol: string | undefined;
    if (!isAgi) {
      const resolved = await resolveSymbol(ctx, input);
      if (resolved.genes.length === 0) {
        const body = [
          `未解析到符号 ${input} 对应的拟南芥基因。`,
          '本次没有匹配；这不等于该 symbol 在 ThaleMine 全库不存在（可能是大小写、精确符号写法或索引更新）。',
          '请改用 AGI（如 AT3G24650）。',
        ].join('\n');
        return finishResult({
          body,
          res: evidenceWith(resolved.res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + results=[]：符号解析空结果，不是 not-found 哨兵'),
          prepared: resolved.prepared,
          sourceId: manifest.id,
          raw: { gene: input, resolved: 0 },
          extra: toolExtra(),
        });
      }
      if (resolved.genes.length > 1) {
        const body = [
          `符号 ${input} 命中 ${resolved.genes.length} 个基因，请改用 AGI 指定一个：`,
          geneRefList(resolved.genes),
        ].join('\n');
        return finishResult({
          body,
          res: resolved.res,
          prepared: resolved.prepared,
          sourceId: manifest.id,
          raw: { gene: input, resolved: resolved.genes.map((item) => item.agi) },
          extra: toolExtra(),
        });
      }
      const picked = resolved.genes[0]!;
      agi = picked.agi;
      symbol = picked.symbol;
    }

    const query: Query = {
      model: MODEL,
      from: 'Interaction',
      select: INTERACTION_SELECT,
      where: [
        { path: 'Interaction.participant1.primaryIdentifier', op: '=', value: agi, code: 'A' },
        { path: 'Interaction.participant2.primaryIdentifier', op: '=', value: agi, code: 'B' },
      ],
      constraintLogic: 'A or B',
    };
    const url = queryUrl(query, INTERACTION_ROW_LIMIT);
    const { prepared, res } = await getJson(ctx, url);
    const page = readQueryPage(res.data, prepared.url);
    const records = readInteractions(page, prepared.url, agi);

    if (records.length === 0) {
      const body = [
        `本次未取到 ${agi}${symbol ? `（${symbol}）` : ''} 的互作记录。`,
        '这不等于该基因没有互作：可能是不在 BioGRID/IntAct 收录范围、符号/AGI 写法或数据集更新。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + results=[]：空结果不是“没有互作”的确认'),
        prepared,
        sourceId: manifest.id,
        raw: { gene: agi, symbol: symbol ?? null, rows: 0, partners: 0 },
        extra: toolExtra(),
      });
    }

    symbol ??= records.find((record) => record.querySymbol !== undefined)?.querySymbol;
    const partners = aggregatePartners(records);
    if (offset >= partners.length) {
      return finishResult({
        body: [
          `offset=${offset} 超出范围：${agi}${symbol ? `（${symbol}）` : ''} 共 ${partners.length} 个互作伙伴；`
            + `offset 取值 0–${Math.max(0, partners.length - 1)}。`,
          '伙伴总数来自本次上游查询；offset 越界在本地挡下，不再展示。',
        ].join('\n'),
        res,
        prepared,
        sourceId: manifest.id,
        raw: { gene: agi, symbol: symbol ?? null, evidence_rows: records.length, partner_count: partners.length, offset, shown: 0 },
        extra: toolExtra(),
      });
    }
    const shown = partners.slice(offset, offset + limit);
    const pageEnd = offset + shown.length;
    const nextOffset = pageEnd;
    const morePartners = partners.length - pageEnd;
    const head = [
      `互作：${agi}${symbol ? `（${symbol}）` : ''}｜${records.length} 条证据 / ${partners.length} 个伙伴；`
        + `本页从第 ${offset + 1} 个起（最多 ${limit} 个）`
        + `${records.length >= INTERACTION_ROW_LIMIT ? `（达到 ${INTERACTION_ROW_LIMIT} 行上限，可能还有更多）` : ''}`,
      '一行对应一条策展证据；同一伙伴可有多条（不同方法/文献）。',
      '口径：BioGRID/IntAct 策展条目，不是 STRING 置信网络，不把互作写成实验验证；不返回 PDI。',
    ].join('\n');
    const body = fitBody(head, shown.map(partnerLine), (dropped) => {
      if (dropped > 0) {
        const resume = offset + shown.length - dropped;
        return `另有 ${dropped} 个伙伴未在正文展示（4 KB 预算）；用 offset=${resume} 继续（共 ${partners.length} 个）。`;
      }
      return morePartners > 0
        ? `另有 ${morePartners} 个伙伴在下一页；用 offset=${nextOffset} 继续（共 ${partners.length} 个）。`
        : '';
    });
    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        gene: agi,
        symbol: symbol ?? null,
        evidence_rows: records.length,
        partner_count: partners.length,
        offset,
        shown: shown.length,
        ...(morePartners > 0 ? { next_offset: nextOffset } : {}),
        partners: partners.map((item) => ({
          partner: item.partner,
          symbol: item.symbol ?? null,
          evidence_count: item.count,
          datasets: [...item.datasets],
          methods: [...item.methods],
          relationships: [...item.relationships],
          pubmeds: [...item.pubmeds],
        })),
      },
      extra: toolExtra(),
    });
  },
};

// ── 工具 3：GeneRIF 功能语句 ────────────────────────────────────────────

interface GenerifRecord {
  readonly agi: string;
  readonly symbol?: string;
  readonly annotation: string;
  readonly updated?: string;
  readonly pubmed?: string;
  readonly title?: string;
}

const generifTool: ToolDefinition = {
  name: 'thalemine_generif',
  description:
    '按拟南芥 AGI（如 AT3G24650）或精确 symbol（如 ABI3）取 ThaleMine 的 GeneRIF：'
    + 'NCBI 策展的一句话功能语句、最后更新时间、PubMed 与文献标题。'
    + '这是功能注释，不是表达量、不是表型测量；历史语句可能已被后续工作修正。'
    + '0 条只说明本次没取到，不等于该基因没有 GeneRIF。',
  parameters: {
    type: 'object',
    properties: {
      gene: { type: 'string', description: '拟南芥 AGI（AT3G24650）或精确 symbol（ABI3）' },
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 8, description: '最多返回多少条（按更新时间倒序，默认 8）' },
    },
    required: ['gene'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['gene', 'limit']);
    const { value: input, isAgi } = normalizeGene(args.gene);
    const limit = normalizeLimit(args.limit, 8, 20);

    let agi = input;
    let symbol: string | undefined;
    if (!isAgi) {
      const resolved = await resolveSymbol(ctx, input);
      if (resolved.genes.length === 0) {
        const body = [
          `未解析到符号 ${input} 对应的拟南芥基因。`,
          '本次没有匹配；这不等于该 symbol 在 ThaleMine 全库不存在（可能是大小写、精确符号写法或索引更新）。',
          '请改用 AGI（如 AT3G24650）。',
        ].join('\n');
        return finishResult({
          body,
          res: evidenceWith(resolved.res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + results=[]：符号解析空结果，不是 not-found 哨兵'),
          prepared: resolved.prepared,
          sourceId: manifest.id,
          raw: { gene: input, resolved: 0 },
          extra: toolExtra(),
        });
      }
      if (resolved.genes.length > 1) {
        const body = [
          `符号 ${input} 命中 ${resolved.genes.length} 个基因，请改用 AGI 指定一个：`,
          geneRefList(resolved.genes),
        ].join('\n');
        return finishResult({
          body,
          res: resolved.res,
          prepared: resolved.prepared,
          sourceId: manifest.id,
          raw: { gene: input, resolved: resolved.genes.map((item) => item.agi) },
          extra: toolExtra(),
        });
      }
      const picked = resolved.genes[0]!;
      agi = picked.agi;
      symbol = picked.symbol;
    }

    const query: Query = {
      model: MODEL,
      from: 'Gene',
      select: GENERIF_SELECT,
      where: [{ path: 'Gene.primaryIdentifier', op: '=', value: agi, code: 'A' }],
      orderBy: [{ 'Gene.geneRifs.timeStamp': 'DESC' }],
    };
    const url = queryUrl(query, limit);
    const { prepared, res } = await getJson(ctx, url);
    const page = readQueryPage(res.data, prepared.url);

    const records: GenerifRecord[] = [];
    for (const row of page.rows) {
      if (row.length < GENERIF_SELECT.length) {
        throw new UpstreamShapeError('ThaleMine GeneRIF 行少于 6 列（上游契约可能已变）', { url: prepared.url });
      }
      const annotation = optText(row[2]);
      if (annotation === undefined) continue;
      records.push({
        agi: reqText(row[0], prepared.url, 'Gene.primaryIdentifier'),
        ...(optText(row[1]) === undefined ? {} : { symbol: optText(row[1]) }),
        annotation,
        ...(optText(row[3]) === undefined ? {} : { updated: optText(row[3]) }),
        ...(optText(row[4]) === undefined ? {} : { pubmed: optText(row[4]) }),
        ...(optText(row[5]) === undefined ? {} : { title: optText(row[5]) }),
      });
    }

    if (records.length === 0) {
      const body = [
        `本次未取到 ${agi}${symbol ? `（${symbol}）` : ''} 的 GeneRIF。`,
        '这不等于该基因没有功能注释：可能是不在 NCBI GeneRIF 收录范围或索引更新。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + results=[]：空结果不是“没有 GeneRIF”的确认'),
        prepared,
        sourceId: manifest.id,
        raw: { gene: agi, symbol: symbol ?? null, returned: 0 },
        extra: toolExtra(),
      });
    }

    symbol ??= records[0]?.symbol;
    const shown = records.slice(0, limit);
    const head = `GeneRIF：${agi}${symbol ? `（${symbol}）` : ''}｜本次 ${records.length} 条`
      + `（按更新时间倒序；size=${limit}，可能还有更多）\n`
      + '口径：NCBI GeneRIF 人工策展的功能语句，不是表达量、不是表型测量；每条配文献。';
    const tableHeader = '| 更新 | PubMed | 功能语句 |\n| --- | --- | --- |';
    const blocks = shown.map((record) => {
      const updated = record.updated ?? '-';
      const pubmed = record.pubmed ?? '-';
      return `| ${updated} | ${pubmed} | ${clip(record.annotation, 90)} |`;
    });
    const body = fitBody(head, [tableHeader, ...blocks]);
    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        gene: agi,
        symbol: symbol ?? null,
        returned: records.length,
        rows: shown.map((record) => ({
          gene: record.agi,
          symbol: record.symbol ?? null,
          annotation: record.annotation,
          updated: record.updated ?? null,
          pubmed: record.pubmed ?? null,
          title: record.title ?? null,
        })),
      },
      extra: toolExtra(),
    });
  },
};

/** 统一做参数校验：未知参数/缺必填在任何请求之前拒绝。 */
const checked = (def: ToolDefinition): ToolDefinition => {
  const run = def.run;
  def.run = async (args, ctx) => {
    validateArgs(def, args);
    return run(args, ctx);
  };
  return def;
};

export const tools: ToolDefinition[] = [
  checked(geneTool),
  checked(interactionsTool),
  checked(generifTool),
];
