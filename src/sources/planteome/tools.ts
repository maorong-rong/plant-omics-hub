/**
 * Planteome（植物本体与注释库）三个出口：术语检索 / 单术语层级与映射 / 注释汇总。
 *
 * 上游事实（2026-11-23 本机匿名实测，证据见 fixtures/README.md 与 runs/planteome/）：
 *   - 官方 `https://planteome.org/web_services` 文档化了四条 JSON API：
 *     `/api/search/ontology?q=…`、`/api/entity/terms?entity=…`、
 *     `/api/search/annotation?q=…`、`/api/entity/bioentity/…`。
 *   - 文档化 API 每次只回 10 条文档，不返回 numFound/facet；需要命中总数与按物种计数时，
 *     读同一浏览器的 GOlr 后端 `/solr/select`（JSON 正文，content-type 是 text/plain）。
 *   - 术语文档字段：id / annotation_class_label / description / idspace / is_obsolete /
 *     replaced_by / alternate_id / synonym / database_xref / topology_graph_json / isa_partof_closure(_label)。
 *   - 注本文档字段：annotation_class(_label) / bioentity(_label) / type / taxon(_label) /
 *     assigned_by / evidence_type / reference。
 *
 * 口径红线：本体术语与注释关联都不是表达量；注释条数不能写成“表达/实验数”。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import { validateArgs } from '../../core/invoke.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest, type PreparedRequest } from '../../core/request.js';
import { classifyResponse } from '../../core/state.js';
import type { DataState } from '../../core/state.js';
import type { HttpResult, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;
type Pair = readonly [string, number];

const API_BASE = manifest.apiBase;
const SOLR_URL = `${API_BASE}/solr/select`;
const TERM_API_URL = `${API_BASE}/api/entity/terms`;
const VERSION = 'Planteome release 6.0.0（2026-01；数据加载 2026-01-26）';
const LICENSE = 'CC BY 4.0（署名 Planteome, https://planteome.org）';
const BODY_BUDGET = MAX_BODY_BYTES;
const ONTOLOGY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,15}$/;
const TERM_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*:\d+$/;
const TAXON_ID_PATTERN = /^NCBITaxon:\d+$/;

const TERM_FIELDS = ['id', 'annotation_class_label', 'description', 'idspace', 'is_obsolete', 'replaced_by'];
const ANNOTATION_FIELDS = [
  'annotation_class', 'annotation_class_label', 'bioentity', 'bioentity_label', 'type',
  'taxon', 'taxon_label', 'assigned_by', 'evidence_type', 'reference',
];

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
  if (value.trim().length > max) {
    throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  }
  if (/[\u0000-\u001F\u007F]/.test(value)) {
    throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未联网）`);
  }
  return value.trim();
}

function normalizeLimit(raw: unknown, fallback: number, max = 50): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    throw new InvalidArgumentError(`参数 limit 必须是 1–${max} 的整数（尚未联网）`);
  }
  return raw;
}

/** offset 是上游 Solr 的 start，0 起；翻页到超出 numFound 时由正文说明，不报「0 条命中」。 */
function normalizeOffset(raw: unknown): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new InvalidArgumentError('参数 offset 必须是非负整数（尚未联网）');
  }
  return raw;
}

function normalizeBoolean(raw: unknown, key: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') throw new InvalidArgumentError(`参数 ${key} 必须是布尔值（尚未联网）`);
  return raw;
}

function normalizeOntology(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const value = requireString({ ontology: raw }, 'ontology', 16);
  if (!ONTOLOGY_PATTERN.test(value)) {
    throw new InvalidArgumentError('参数 ontology 只接受本体 idspace（如 PO / TO / GO / PATO / PECO；尚未联网）');
  }
  return value.toUpperCase();
}

function normalizeTermId(raw: unknown, key = 'term_id'): string {
  const value = requireString({ [key]: raw }, key, 40);
  if (!TERM_ID_PATTERN.test(value)) {
    throw new InvalidArgumentError(`参数 ${key} 必须是本体 accession（如 PO:0009012 / TO:0000396；尚未联网）`);
  }
  return value;
}

function normalizeTaxon(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const value = requireString({ taxon: raw }, 'taxon', 80);
  if (!TAXON_ID_PATTERN.test(value) && /[^\p{L}\p{N} ._'()-]/u.test(value)) {
    throw new InvalidArgumentError('参数 taxon 只接受 NCBITaxon:数字 或物种拉丁名（如 NCBITaxon:4530 / Oryza sativa；尚未联网）');
  }
  return value;
}

/** Lucene 特殊字符转义：用户关键词按字面量检索，不让 `:`/`(` 等改变查询语义。 */
function escapeLucene(value: string): string {
  return value.replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1');
}

// ── 请求与解析 ──────────────────────────────────────────────────────────

async function getJson(
  ctx: ToolContext,
  url: string,
  options: { timeoutMs?: number } = {},
): Promise<{ prepared: PreparedRequest; res: HttpResult }> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, {
    timeoutMs: options.timeoutMs ?? 45_000,
    maxTotalMs: 90_000,
    retries: 1,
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

function object(value: unknown, url: string, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}不是对象`, { url });
  }
  return value as Obj;
}

function nonEmptyString(value: unknown, url: string, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UpstreamShapeError(`${what}缺失或不是非空字符串`, { url });
  }
  return value.trim();
}

function optionalString(value: unknown, url: string, what: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') throw new UpstreamShapeError(`${what}不是字符串`, { url });
  const text = value.trim();
  return text === '' ? undefined : text;
}

function stringArray(value: unknown, url: string, what: string): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new UpstreamShapeError(`${what}不是数组`, { url });
  return value.map((item) => {
    if (typeof item !== 'string') throw new UpstreamShapeError(`${what} 的成员不是字符串`, { url });
    return item;
  });
}

function numberField(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UpstreamShapeError(`${what}不是有限数字`, { url });
  }
  return value;
}

function evidenceWith(
  res: HttpResult,
  state: DataState,
  caveat: string,
): HttpResult {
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

// ── Solr 信封 ───────────────────────────────────────────────────────────

interface SolrPage {
  readonly numFound: number;
  readonly docs: Obj[];
  readonly taxonFacet?: Pair[];
}

function readSolrPage(data: unknown, url: string): SolrPage {
  const root = object(data, url, 'Solr 响应');
  const header = object(root.responseHeader, url, 'Solr responseHeader');
  const status = numberField(header.status, url, 'responseHeader.status');
  if (status !== 0) throw new UpstreamShapeError(`Solr responseHeader.status=${status}，不是成功响应`, { url });
  const response = object(root.response, url, 'Solr response');
  const numFound = numberField(response.numFound, url, 'response.numFound');
  if (!Array.isArray(response.docs)) throw new UpstreamShapeError('response.docs 不是数组', { url });
  const docs = response.docs.map((item) => object(item, url, 'Solr 文档'));
  let taxonFacet: Pair[] | undefined;
  const facetCounts = root.facet_counts;
  if (facetCounts !== undefined) {
    const counts = object(facetCounts, url, 'facet_counts');
    const fields = object(counts.facet_fields, url, 'facet_counts.facet_fields');
    const raw = fields.taxon_label;
    if (raw !== undefined) {
      if (!Array.isArray(raw) || raw.length % 2 !== 0) {
        throw new UpstreamShapeError('facet_counts.facet_fields.taxon_label 不是 [名称, 计数] 数组', { url });
      }
      const pairs: Pair[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        const label = raw[i];
        const count = raw[i + 1];
        if (typeof label !== 'string' || typeof count !== 'number' || !Number.isFinite(count)) {
          throw new UpstreamShapeError('taxon_label facet 的成员不是 (名称, 数字)', { url });
        }
        pairs.push([label, count]);
      }
      taxonFacet = pairs;
    }
  }
  return { numFound, docs, ...(taxonFacet === undefined ? {} : { taxonFacet }) };
}

// ── 官方 /api/entity/terms 信封 ────────────────────────────────────────

interface TermEnvelope {
  readonly status: string;
  readonly data: Obj[];
  readonly comments?: string;
}

function readTermEnvelope(data: unknown, url: string): TermEnvelope {
  const root = object(data, url, 'Planteome 术语响应');
  const status = nonEmptyString(root.status, url, 'status');
  let docs: Obj[];
  if (Array.isArray(root.data)) {
    docs = root.data.map((item) => object(item, url, '术语文档'));
  } else if (status !== 'success' && root.data && typeof root.data === 'object' && !Array.isArray(root.data)
    && Object.keys(root.data as Obj).length === 0) {
    // 实测未知 ID：HTTP 200 + status=failure + data={}（不是空数组）。
    docs = [];
  } else if (root.data === null || root.data === undefined) {
    docs = [];
  } else {
    throw new UpstreamShapeError('data 既不是数组也不是失败信封里的空对象', { url });
  }
  const comments = Array.isArray(root.comments)
    ? root.comments.filter((item): item is string => typeof item === 'string').join('；')
    : optionalString(root.comments, url, 'comments');
  return { status, data: docs, ...(comments ? { comments } : {}) };
}

// ── 实体抽取 ────────────────────────────────────────────────────────────

interface Relation {
  readonly id: string;
  readonly label: string;
  readonly predicate: string;
}

interface Graph {
  readonly parents: Relation[];
  readonly children: Relation[];
}

function readGraph(doc: Obj, url: string): Graph {
  const raw = doc.topology_graph_json;
  if (raw === null || raw === undefined) return { parents: [], children: [] };
  let graph: unknown;
  if (typeof raw === 'string') {
    try {
      graph = JSON.parse(raw) as unknown;
    } catch {
      throw new UpstreamShapeError('topology_graph_json 不是合法 JSON', { url });
    }
  } else {
    graph = raw;
  }
  const root = object(graph, url, 'topology_graph_json');
  const nodes = Array.isArray(root.nodes) ? root.nodes : [];
  const edges = Array.isArray(root.edges) ? root.edges : [];
  const labels = new Map<string, string>();
  for (const item of nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const node = item as Obj;
    if (typeof node.id === 'string' && typeof node.lbl === 'string') labels.set(node.id, node.lbl);
  }
  const id = nonEmptyString(doc.id, url, '术语文档 id');
  const parents: Relation[] = [];
  const children: Relation[] = [];
  const seen = new Set<string>();
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object' || Array.isArray(edge)) continue;
    const item = edge as Obj;
    if (typeof item.sub !== 'string' || typeof item.obj !== 'string' || typeof item.pred !== 'string') continue;
    if (item.sub === item.obj) continue;
    const add = (other: string, predicate: string, target: Relation[]) => {
      const key = `${predicate}|${other}`;
      if (seen.has(key)) return;
      seen.add(key);
      target.push({ id: other, label: labels.get(other) ?? other, predicate });
    };
    if (item.sub === id) add(item.obj, item.pred, parents);
    else if (item.obj === id) add(item.sub, item.pred, children);
  }
  return { parents, children };
}

function relText(relation: Relation): string {
  return `${relation.id} ${relation.label}［${relation.predicate}］`;
}

/** 裁剪到字节预算：先保表头/前几行，再写“另有 N 条未展示”。 */
function fitBody(header: string, blocks: string[], emptyNote: string): string {
  const footer = (dropped: number) => (dropped > 0 ? `另有 ${dropped} 行本次未展示（4 KB 预算）。` : '');
  let body = header;
  let shown = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const candidate = `${body}\n${blocks[i]}`;
    const suffix = footer(blocks.length - (i + 1));
    if (utf8Bytes(suffix ? `${candidate}\n${suffix}` : candidate) > BODY_BUDGET) break;
    body = candidate;
    shown = i + 1;
  }
  const dropped = blocks.length - shown;
  if (shown === 0) {
    // 头部已经超预算或第一块放不下：至少要给可读结论，不静默返回空正文。
    const fallback = utf8Bytes(header) <= BODY_BUDGET ? header : emptyNote;
    return dropped > 0 ? `${fallback}\n${footer(dropped)}` : fallback;
  }
  return dropped > 0 ? `${body}\n${footer(dropped)}` : body;
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

function toolExtra(): string {
  return `${VERSION}｜许可 ${LICENSE}｜本体术语/注释不是表达量`;
}

// ── 工具 1：术语检索 ────────────────────────────────────────────────────

function termsUrl(q: string, ontology: string | undefined, includeObsolete: boolean, limit: number, offset = 0): string {
  const params = new URLSearchParams();
  params.set('q', escapeLucene(q));
  params.set('defType', 'edismax');
  params.set('qf', 'annotation_class_label_searchable^3 description_searchable^1 synonym_searchable^2');
  params.append('fq', 'document_category:ontology_class');
  if (ontology !== undefined) params.append('fq', `idspace:${ontology}`);
  if (!includeObsolete) params.append('fq', 'is_obsolete:false');
  params.set('wt', 'json');
  params.set('rows', String(limit));
  params.set('start', String(offset));
  params.set('fl', TERM_FIELDS.join(','));
  return `${SOLR_URL}?${params.toString()}`;
}

const termsTool: ToolDefinition = {
  name: 'planteome_terms',
  description:
    '在 Planteome 的本体术语里按关键词检索：返回 term ID、名称、所属本体、定义摘要、是否 obsolete。'
    + '可选 ontology 限定 idspace（PO=植物解剖/发育阶段、TO=植物性状、GO=基因本体、PATO/PECO/PSO 等）。'
    + '这是术语检索，不是基因注释/表达查询；结果超过一页时用 limit（1–50）+ offset 翻页，numFound 是上游总数。'
    + 'obsolete=true 的术语原样标出，不静默丢弃。'
    + '官方 /api/search/ontology 每次只回 10 条且不返回命中总数，本工具读同一浏览器的 GOlr 后端以获得 numFound 与 ontology 过滤。'
    + '0 条只说明本次关键词没命中，不等于该术语不存在。',
  parameters: {
    type: 'object',
    properties: {
      q: { type: 'string', description: '关键词/部分术语名（按字面量检索名称、定义、同义名），例如 leaf / grain yield' },
      ontology: { type: 'string', description: '可选：本体 idspace，如 PO / TO / GO / PATO / PECO；不填则不限定本体' },
      include_obsolete: { type: 'boolean', default: true, description: '是否包含 obsolete 术语（默认包含并标注）' },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: '本页最多返回多少条（默认 10）' },
      offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0, description: '跳过多少条命中，用于翻页（0 起，默认 0）' },
    },
    required: ['q'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['q', 'ontology', 'include_obsolete', 'limit', 'offset']);
    const q = requireString(args, 'q', 120);
    const ontology = normalizeOntology(args.ontology);
    const includeObsolete = normalizeBoolean(args.include_obsolete, 'include_obsolete', true);
    const limit = normalizeLimit(args.limit, 10);
    const offset = normalizeOffset(args.offset);
    const url = termsUrl(q, ontology, includeObsolete, limit, offset);
    const { prepared, res } = await getJson(ctx, url);
    const page = readSolrPage(res.data, prepared.url);

    const header = [
      `Planteome 本体术语：q=${q}${ontology ? `｜本体=${ontology}` : ''}｜上游 numFound=${page.numFound}；`
        + `本次 offset=${offset}、limit=${limit}，返回 ${page.docs.length} 条${page.docs.length > 0 ? `（第 ${offset + 1}–${offset + page.docs.length} 条）` : ''}`,
      includeObsolete ? '' : '已按 include_obsolete=false 过滤掉 obsolete 术语。',
    ].filter(Boolean).join('\n');

    if (page.numFound === 0) {
      const body = [
        `${header}（0 条）`,
        '本次关键词没有命中任何术语；这只说明本次检索为 0，不等于该术语/概念不存在（可能是拼写、本体未收录或索引更新）。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + numFound=0：同形态也可能由关键词/本体过滤/索引更新产生'),
        prepared,
        sourceId: manifest.id,
        raw: { q, ontology: ontology ?? null, include_obsolete: includeObsolete, offset, limit, numFound: 0, total: 0, returned: 0, ids: [] },
        extra: toolExtra(),
      });
    }

    const blocks = page.docs.map((doc) => {
      const id = nonEmptyString(doc.id, prepared.url, '术语文档 id');
      const label = optionalString(doc.annotation_class_label, prepared.url, 'annotation_class_label') ?? '（上游未给名称）';
      const idspace = optionalString(doc.idspace, prepared.url, 'idspace') ?? '?';
      const obsolete = doc.is_obsolete === true ? 'obsolete' : '现行';
      const definition = optionalString(doc.description, prepared.url, 'description');
      return `| ${id} | ${clip(label, 28)} | ${idspace} | ${obsolete} | ${definition ? clip(definition, 36) : '-'} |`;
    });
    const tableHeader = '| ID | 名称 | 本体 | 状态 | 定义 |\n| --- | --- | --- | --- | --- |';
    const body = fitBody(header, [tableHeader, ...blocks], header);
    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        q, ontology: ontology ?? null, include_obsolete: includeObsolete,
        offset, limit, numFound: page.numFound, total: page.numFound, returned: page.docs.length,
        ids: page.docs.map((doc) => String(doc.id ?? '')),
        obsolete_ids: page.docs.filter((doc) => doc.is_obsolete === true).map((doc) => String(doc.id ?? '')),
      },
      extra: toolExtra(),
    });
  },
};

// ── 工具 2：单个术语的层级与映射 ────────────────────────────────────────

const termTool: ToolDefinition = {
  name: 'planteome_term',
  description:
    '按本体 accession 取 Planteome 单个术语：定义、所属本体、同义名、是否 obsolete/replaced_by、'
    + '直接父术语与直接子术语（来自 topology 边，不是 is_a/part_of 闭包）、外部数据库 xref（AmiGO Mappings；不是 term↔term 等价映射）。'
    + '这是术语层级/映射入口，不返回基因注释（用 planteome_annotations），也不是表达量。'
    + '未知 ID 时上游返回 200 + status=failure + data=[]；本工具如实写“本次未取到”，不写“不存在”。',
  parameters: {
    type: 'object',
    properties: {
      term_id: { type: 'string', description: '本体 accession，例如 PO:0009012 / TO:0000396 / GO:0009555' },
    },
    required: ['term_id'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['term_id']);
    const termId = normalizeTermId(args.term_id);
    const url = `${TERM_API_URL}?${new URLSearchParams({ entity: termId }).toString()}`;
    const { prepared, res } = await getJson(ctx, url, { timeoutMs: 30_000 });
    const envelope = readTermEnvelope(res.data, prepared.url);

    if (envelope.data.length === 0 || envelope.status !== 'success') {
      const body = [
        `Planteome 术语 ${termId}：上游 status=${envelope.status}、data=空${envelope.comments ? `（${envelope.comments}）` : ''}。`,
        '本次未取到该术语；这不等于该 accession 在 Planteome 全库不存在（可能是拼写/本体未收录/索引未更新）。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'NO_DATA_SENTINEL', '上游业务信封 status 非 success 且 data 为空；不是有文档的 not-found 哨兵'),
        prepared,
        sourceId: manifest.id,
        raw: { term_id: termId, status: envelope.status, returned: 0, comments: envelope.comments ?? null },
        extra: toolExtra(),
      });
    }

    const doc = envelope.data[0]!;
    if (String(doc.id ?? '') !== termId) {
      throw new UpstreamShapeError(`返回术语 id=${String(doc.id)} 与请求 ${termId} 不一致`, { url: prepared.url });
    }
    const label = optionalString(doc.annotation_class_label, prepared.url, 'annotation_class_label') ?? '（上游未给名称）';
    const idspace = optionalString(doc.idspace, prepared.url, 'idspace') ?? '?';
    const definition = optionalString(doc.description, prepared.url, 'description');
    const definitionXref = stringArray(doc.definition_xref, prepared.url, 'definition_xref');
    const synonyms = stringArray(doc.synonym, prepared.url, 'synonym');
    const alternates = stringArray(doc.alternate_id, prepared.url, 'alternate_id');
    const replacedBy = stringArray(doc.replaced_by, prepared.url, 'replaced_by');
    const xrefs = stringArray(doc.database_xref, prepared.url, 'database_xref');
    const closure = stringArray(doc.isa_partof_closure, prepared.url, 'isa_partof_closure');
    const closureLabels = stringArray(doc.isa_partof_closure_label, prepared.url, 'isa_partof_closure_label');
    const obsolete = doc.is_obsolete === true;
    const graph = readGraph(doc, prepared.url);

    const lines: string[] = [
      `${termId} ${label}（本体 ${idspace}）`,
      definition
        ? `定义：${clip(definition, 300)}${definitionXref.length > 0 ? `（来源 ${definitionXref.slice(0, 4).join('、')}）` : ''}`
        : '定义：上游未给',
      obsolete
        ? `状态：obsolete${replacedBy.length > 0 ? `；replaced_by ${replacedBy.join('、')}` : '（上游未给 replaced_by）'}`
        : '状态：现行',
      synonyms.length > 0 ? `同义名（${synonyms.length}）：${synonyms.slice(0, 4).map((item) => clip(item, 40)).join('；')}${synonyms.length > 4 ? '；…' : ''}` : '',
      alternates.length > 0 ? `alternate_id：${alternates.slice(0, 4).join('、')}` : '',
      `直接父（${graph.parents.length}）：${graph.parents.length > 0 ? graph.parents.slice(0, 5).map(relText).join('；') : '无（上游拓扑边未给父术语）'}`,
      `直接子（${graph.children.length}）：${graph.children.length > 0 ? graph.children.slice(0, 8).map(relText).join('；') : '无（上游拓扑边未给子术语）'}`,
      `跨库 xref（${xrefs.length}）：${xrefs.length > 0 ? xrefs.slice(0, 8).join('、') : '无'}（外部数据库 xref，不是 term↔term 等价映射）`,
      closure.length > 0
        ? `is_a/part_of 闭包：${closure.length} 个（含自身）${closureLabels.length > 1 ? `；祖先：${closureLabels.slice(1, 5).map((item) => clip(item, 30)).join('、')}${closureLabels.length > 5 ? '…' : ''}` : ''}`
        : '',
      '口径：父/子来自拓扑边；闭包不是直接父子。注释关联与表达量请分别用 planteome_annotations / 表达源。',
    ];
    const body = fitBody(lines[0]!, lines.slice(1), lines[0]!);
    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        term_id: termId,
        label,
        ontology: idspace,
        is_obsolete: obsolete,
        replaced_by: replacedBy,
        alternate_id: alternates,
        synonyms,
        xrefs,
        definition_xref: definitionXref,
        parents: graph.parents,
        children: graph.children,
        ancestor_closure_size: closure.length,
      },
      extra: toolExtra(),
    });
  },
};

// ── 工具 3：注释汇总 ────────────────────────────────────────────────────

function annotationsUrl(input: {
  termId?: string;
  bioentity?: string;
  taxon?: string;
  limit: number;
  offset: number;
}): string {
  const params = new URLSearchParams();
  if (input.termId !== undefined) {
    params.set('q', `annotation_class:"${input.termId}"`);
  } else {
    params.set('q', escapeLucene(input.bioentity ?? ''));
    params.set('defType', 'edismax');
    params.set('qf', 'bioentity_label_searchable^3 bioentity_name_searchable^2 synonym_searchable^1');
  }
  params.append('fq', 'document_category:annotation');
  if (input.taxon !== undefined) {
    params.append('fq', TAXON_ID_PATTERN.test(input.taxon) ? `taxon:"${input.taxon}"` : `taxon_label:"${input.taxon}"`);
  }
  params.set('wt', 'json');
  params.set('rows', String(input.limit));
  // 只有翻页时才带上 start：offset=0 与上游默认等价，省略可让默认请求与非翻页 fixture 精确对上。
  if (input.offset > 0) params.set('start', String(input.offset));
  params.set('fl', ANNOTATION_FIELDS.join(','));
  params.set('facet', 'true');
  params.set('facet.field', 'taxon_label');
  params.set('facet.limit', '6');
  params.set('facet.mincount', '1');
  return `${SOLR_URL}?${params.toString()}`;
}

const annotationsTool: ToolDefinition = {
  name: 'planteome_annotations',
  description:
    '查 Planteome 的本体注释（gene/QTL ↔ PO/TO/GO 术语的注释关联）：按术语 ID 汇总总数与按物种计数，'
    + '或按基因/实体名（bioentity）查它的注释记录；可选 taxon 限定物种（NCBITaxon:4530 或 Oryza sativa）。'
    + '返回注释条数、物种分布、实体/类型/注释来源/证据/参考；结果超过一页时用 limit（1–30）+ offset 翻页。'
    + '**这是注释关联，不是表达量、不是表型测量值**；不能把注释条数写成“表达量/实验数”。'
    + '按术语查时用 annotation_class 精确过滤；按基因查时是名称/同义名的文本检索，不是精确 ID 解析。0 条不等于该术语/基因没有注释。',
  parameters: {
    type: 'object',
    properties: {
      term_id: { type: 'string', description: '可选：本体 accession（如 TO:0000396）；与 bioentity 至少给一个' },
      bioentity: { type: 'string', description: '可选：基因/实体名或 ID（如 AT4G32150）；与 term_id 至少给一个' },
      taxon: { type: 'string', description: '可选：NCBITaxon:4530 或物种名 Oryza sativa；按物种过滤' },
      limit: { type: 'integer', minimum: 1, maximum: 30, default: 10, description: '本次最多返回多少条注释（1–30，默认 10）' },
      offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0, description: '跳过多少条注释，用于翻页（0 起，默认 0）' },
    },
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['term_id', 'bioentity', 'taxon', 'limit', 'offset']);
    const termId = args.term_id === undefined ? undefined : normalizeTermId(args.term_id);
    const bioentity = args.bioentity === undefined ? undefined : requireString(args, 'bioentity', 80);
    if (termId === undefined && bioentity === undefined) {
      throw new InvalidArgumentError('term_id 与 bioentity 至少给一个（尚未联网）');
    }
    if (termId !== undefined && bioentity !== undefined) {
      throw new InvalidArgumentError('term_id 与 bioentity 只能给一个：按术语汇总与按实体检索是两个入口（尚未联网）');
    }
    const taxon = normalizeTaxon(args.taxon);
    const limit = normalizeLimit(args.limit, 10, 30);
    const offset = normalizeOffset(args.offset);
    const url = annotationsUrl({ ...(termId === undefined ? {} : { termId }), ...(bioentity === undefined ? {} : { bioentity }), ...(taxon === undefined ? {} : { taxon }), limit, offset });
    const { prepared, res } = await getJson(ctx, url);
    const page = readSolrPage(res.data, prepared.url);

    const subject = termId !== undefined
      ? `术语 ${termId}`
      : `实体 ${bioentity}`;
    const header = [
      `Planteome 本体注释：${subject}${taxon ? `｜物种过滤 ${taxon}` : ''}｜上游 numFound=${page.numFound}；`
        + `本次 offset=${offset}、limit=${limit}，取到第 ${offset + 1}–${offset + page.docs.length} 条`,
      '口径：gene/QTL↔本体术语的注释关联，不是表达量或表型测量值。',
    ].join('\n');

    if (page.numFound === 0) {
      const body = [
        `${header}（0 条）`,
        '本次没有取到注释；这不等于该术语/实体没有注释（可能是物种过滤、实体名写法或索引更新）。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + numFound=0：同形态也可能由物种过滤/实体名写法/索引更新产生'),
        prepared,
        sourceId: manifest.id,
        raw: { term_id: termId ?? null, bioentity: bioentity ?? null, taxon: taxon ?? null, numFound: 0, returned: 0, offset, limit, rows: [] },
        extra: toolExtra(),
      });
    }

    const facet = page.taxonFacet ?? [];
    const facetLine = facet.length > 0
      ? `按物种（注释条数，前 ${facet.length}）：${facet.map(([label, count]) => `${label} ${count}`).join('、')}`
      : '按物种：上游未返回 taxon_label facet。';
    const blocks = page.docs.map((doc) => {
      const entity = optionalString(doc.bioentity_label, prepared.url, 'bioentity_label')
        ?? optionalString(doc.bioentity, prepared.url, 'bioentity') ?? '（无实体名）';
      const type = optionalString(doc.type, prepared.url, 'type') ?? '?';
      const taxonLabel = optionalString(doc.taxon_label, prepared.url, 'taxon_label') ?? '?';
      const assigned = optionalString(doc.assigned_by, prepared.url, 'assigned_by') ?? '?';
      const evidence = optionalString(doc.evidence_type, prepared.url, 'evidence_type') ?? '?';
      const termId = optionalString(doc.annotation_class, prepared.url, 'annotation_class') ?? '?';
      const termLabel = optionalString(doc.annotation_class_label, prepared.url, 'annotation_class_label');
      const term = termLabel === undefined ? termId : `${termId} ${termLabel}`;
      return `| ${clip(entity, 22)} | ${type} | ${clip(taxonLabel, 18)} | ${clip(term, 40)} | ${assigned} | ${evidence} |`;
    });
    const tableHeader = '| 实体 | 类型 | 物种 | 术语 | 注释来源 | 证据 |\n| --- | --- | --- | --- | --- | --- |';
    const beyondEnd = page.docs.length === 0 && offset > 0
      ? `offset=${offset} 已越过本查询末尾（numFound=${page.numFound}），本页 0 条；不是该术语/实体没有注释。`
      : undefined;
    const body = fitBody(header, beyondEnd === undefined ? [facetLine, tableHeader, ...blocks] : [beyondEnd], header);
    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        term_id: termId ?? null,
        bioentity: bioentity ?? null,
        taxon: taxon ?? null,
        numFound: page.numFound,
        returned: page.docs.length,
        offset,
        limit,
        taxon_counts: Object.fromEntries(facet),
        rows: page.docs.map((doc) => ({
          entity: optionalString(doc.bioentity_label, prepared.url, 'bioentity_label') ?? optionalString(doc.bioentity, prepared.url, 'bioentity'),
          type: doc.type ?? null,
          term: doc.annotation_class ?? null,
          term_label: doc.annotation_class_label ?? null,
          taxon: doc.taxon_label ?? null,
          assigned_by: doc.assigned_by ?? null,
          evidence: doc.evidence_type ?? null,
          reference: doc.reference ?? null,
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

export const tools: ToolDefinition[] = [checked(termsTool), checked(termTool), checked(annotationsTool)];
