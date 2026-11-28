/**
 * 响应六态分类 —— 把论文 §4.3 的协议变成代码。
 *
 * 定义**照 §4.3 原文**，不在这里改语义：
 *
 * | 态 | 触发条件 |
 * |---|---|
 * | `PARAM_ERROR` | 必填参数本地校验失败，**不发请求** |
 * | `UPSTREAM_UNREACHABLE` | 传输错误或 5xx |
 * | `AMBIGUOUS_NO_DATA` | 404/400 且匹配不到该源的 not-found 哨兵；或 200 + 0 字节 / 空数组 / 空分页信封 |
 * | `NO_DATA_SENTINEL` | 对象里的业务码 / 全 null 记录 / `success:true` 且 count 0 |
 * | `DATA` | 其余有内容的情况 |
 * | `NO_DATA_CONFIRMED` | **只有**命中该源有文档的 not-found 哨兵才允许写 |
 *
 * 铁律：`AMBIGUOUS_NO_DATA` 绝不许降级成 `NO_DATA_CONFIRMED`，也不许写成「不存在」。
 * 代码里的落法只有一条：`NO_DATA_CONFIRMED` 只能从 `notFoundSentinel()` 返回非空时产生；
 * 其余空形态一律进 `AMBIGUOUS_NO_DATA`（见 `classifyResponse` 的分支顺序与单测断言）。
 *
 * 为什么分类器放在 core：六态是**客户端**对一次响应的判定，不是某个源的知识。
 * 源特有的部分只有「有文档的 not-found 哨兵」和「业务空信封」两处，收在本文件的
 * `NOT_FOUND_SENTINELS` / `NO_DATA_SENTINEL_RULES` 里，新增源时只加表项。
 */

import { createHash } from 'node:crypto';

import { utf8Bytes } from './format.js';

export const DATA_STATES = [
  'DATA',
  'NO_DATA_CONFIRMED',
  'NO_DATA_SENTINEL',
  'AMBIGUOUS_NO_DATA',
  'PARAM_ERROR',
  'UPSTREAM_UNREACHABLE',
] as const;

export type DataState = (typeof DATA_STATES)[number];

/** 响应体形态；与 `analysis/source-failure-modes-2026-11-14/判据.md` 的 body_shape 对齐。 */
export type BodyShape =
  | 'zero_bytes'
  | 'empty_array'
  | 'empty_object'
  | 'records'
  | 'empty_envelope'
  | 'error_envelope'
  | 'html_error_page'
  | 'plain_text'
  | 'other';

export interface DataStateEvidence {
  state: DataState;
  url: string;
  status?: number;
  bodyBytes: number;
  bodySha256?: string;
  contentType?: string;
  shape: BodyShape;
  /** 命中的哨兵（只有 NO_DATA_CONFIRMED/NO_DATA_SENTINEL 有值），用于复现与审计。 */
  sentinel?: string;
  /** 上游 body 里机器可读的错误字段（code/status/error_type…），供「N vs E」比对。 */
  errorFields?: Readonly<Record<string, string>>;
  /** 上游 body 里只有自然语言的错误字段（error/detail/message…），只供人工阅读。 */
  proseError?: string;
  /** AMBIGUOUS 时说明「同形态还可能由什么产生」；不写「不存在」。 */
  caveat?: string;
}

export interface ClassifyResponseInput {
  url: string;
  status: number;
  /** 响应原体；错误路径必给（从 UpstreamError.meta.rawBody 转来）。 */
  body?: string;
  /** 已解析的 JSON；成功路径必给，避免重复解析大 body。 */
  parsed?: unknown;
  /** `empty` = 读取后零长度正文；`text` = 调用方明确按非 JSON 原文读取；缺省时用 body 长度判断。 */
  bodyKind?: 'empty' | 'json' | 'text';
  bodyBytes?: number;
  contentType?: string;
}

// ── 源识别 ──────────────────────────────────────────────────────────────

/**
 * 由 URL 认出源。分类只需要「哪个源」，不需要工具名：
 * 有文档的 not-found 哨兵与业务信封都是源级事实。
 * 认不出就返回 undefined —— 此时只走通用规则，绝不猜某个源的语义。
 */
export function sourceIdFromUrl(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (host === 'rest.ensembl.org' || host.endsWith('.ensembl.org')) return 'ensemblplants';
  if (host === 'data.gramene.org') return 'gramene';
  if (host === 'plantreactome.gramene.org') return 'plantreactome';
  // BAR 的 ThaleMine 与 eFP/SUBA 共用同一主机；先按路径认 thalemine，再回落 bar。
  if (host === 'bar.utoronto.ca' && path.startsWith('/thalemine')) return 'thalemine';
  if (host === 'bar.utoronto.ca') return 'bar';
  if (host === 'string-db.org' || host.endsWith('.string-db.org')) return 'string';
  if (host === 'rest.uniprot.org') return 'uniprot';
  if (host === 'alphafold.ebi.ac.uk') return 'alphafold';
  if (host === 'wheatomics.sdau.edu.cn') return 'wheatomics';
  if (host === 'sci.hainanu.edu.cn') return 'strawberry';
  if (host === 'www.ebi.ac.uk' && path.startsWith('/quickgo')) return 'quickgo';
  if (host === 'www.ebi.ac.uk' && path.startsWith('/interpro')) return 'interpro';
  if (host === 'www.ebi.ac.uk' && path.startsWith('/gxa')) return 'gxa';
  // PDBe：REST API 与 Solr 检索都在 www.ebi.ac.uk/pdbe 下（/api/... 与 /search/...）。
  if (host === 'www.ebi.ac.uk' && (path === '/pdbe' || path.startsWith('/pdbe/'))) return 'pdbe';
  // OrthoDB：数据在 data.orthodb.org，许可/版本页在 www.orthodb.org；两处都认作同一源。
  if (host === 'data.orthodb.org' || host === 'www.orthodb.org') return 'orthodb';
  // Phytozome 的目录在 JGI Data Portal 的 files 主机；phytozome.jgi.doe.gov 是站点首页。
  if (host === 'files.jgi.doe.gov' || host === 'phytozome.jgi.doe.gov' || host === 'phytozome-next.jgi.doe.gov') return 'phytozome';
  // AraGWAS：API 与站点同域（aragwas.1001genomes.org/api/...）。
  if (host === 'aragwas.1001genomes.org') return 'aragwas';
  if (host === 'ngdc.cncb.ac.cn') {
    if (path.startsWith('/gwh/')) return 'gwh';
    if (path.startsWith('/ic4r/')) return 'ic4r';
    if (path.startsWith('/icg/')) return 'icg';
    if (path.startsWith('/scod/')) return 'scod';
  }
  return undefined;
}

// ── body 读取 ────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(text: string): { ok: boolean; value?: unknown } {
  if (text.trim() === '') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function firstRecord(parsed: unknown): Record<string, unknown> | undefined {
  if (isPlainObject(parsed)) return parsed;
  if (Array.isArray(parsed)) {
    const first = parsed[0];
    return isPlainObject(first) ? first : undefined;
  }
  return undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!record) return undefined;
  const value = record[key];
  if (typeof value === 'string') {
    const text = value.trim();
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

function numberField(record: Record<string, unknown> | undefined, key: string): number | undefined {
  if (!record) return undefined;
  const value = record[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** 机器可读错误字段。`error`/`detail`/`message` 是句子，不算。 */
const MACHINE_ERROR_KEYS = ['code', 'status', 'error_type', 'errortype', 'errorType', 'type', 'error_code', 'errorCode'] as const;

function machineErrorFields(record: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const key of MACHINE_ERROR_KEYS) {
    const value = record[key];
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = String(value).slice(0, 120);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const PROSE_ERROR_KEYS = ['error', 'Error', 'detail', 'message', 'ErrorMessage', 'error_description', 'errorMessage'] as const;

function proseError(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return undefined;
  for (const key of PROSE_ERROR_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 200);
  }
  return undefined;
}

// ── 有文档的 not-found 哨兵（只有这些键存在时才允许 NO_DATA_CONFIRMED） ──────

interface SentinelContext {
  status: number;
  parsed: unknown;
}

type SentinelMatcher = (ctx: SentinelContext) => string | undefined;

/**
 * 表里每个条目都必须能指向「该源有文档/已实测的 not-found 语义」。
 * **不许把「404 就一定是没有」写进来** —— 404 也可能是路由/缺参（WheatOmics 的 E1 就是）。
 */
const NOT_FOUND_SENTINELS: Readonly<Record<string, SentinelMatcher>> = {
  string: ({ status, parsed }) => {
    if (status !== 404) return undefined;
    const message = stringField(firstRecord(parsed), 'Error');
    return message?.toLowerCase() === 'not found' ? 'STRING 404 Error="not found"' : undefined;
  },
  wheatomics: ({ status, parsed }) => {
    if (status !== 404) return undefined;
    const detail = stringField(firstRecord(parsed), 'detail');
    return detail?.startsWith('Gene detail not found:') === true
      ? 'WheatOmics 404 detail="Gene detail not found: …"'
      : undefined;
  },
  gxa: ({ status, parsed }) => {
    // 2026-11-22 实测：不存在的 accession 返回 400（不是 404）+
    // {"error":"Experiment with accession E-MTAB-9999999 could not be found"}。
    if (status !== 400) return undefined;
    const error = stringField(firstRecord(parsed), 'error');
    return error !== undefined && /^Experiment with accession .+ could not be found$/.test(error)
      ? 'GXA 400 error="Experiment with accession … could not be found"'
      : undefined;
  },
  /**
   * AlphaFold DB（2026-11-23 实测）：合法格式但未收录的 accession 返回 HTTP 404，正文
   * 恰好是空对象 `{}`（2 B；P0ZZZ9 / A0A0A0A0A0 / isoform P46290-2 都是这个形态）。
   * 非法格式是 400 + `{"error":"Invalid identifier format…"}`，**不是** not-found；
   * 因此只把「404 + {}」记作 CONFIRMED，400 仍走 AMBIGUOUS（本地校验会在 400 前挡掉）。
   */
  alphafold: ({ status, parsed }) => {
    if (status !== 404) return undefined;
    return isPlainObject(parsed) && Object.keys(parsed).length === 0 ? 'AlphaFold 404 + 空对象 {}' : undefined;
  },
  uniprot: ({ status, parsed }) => {
    if (status !== 404) return undefined;
    const messages = isPlainObject(parsed) ? parsed.messages : undefined;
    if (!Array.isArray(messages)) return undefined;
    const hit = messages.some((item) => typeof item === 'string' && item.includes('Resource not found'));
    return hit ? 'UniProt 404 messages=["Resource not found"]' : undefined;
  },
  /**
   * Plant Reactome（2026-11-23 实测）：404 的正文是**双层 JSON**——外层是 JSON 字符串，
   * 内层才是 `{"code":404,"reason":"NOT_FOUND","messages":[…]}`。
   * 已实测四种 message：Id … has not been found / No entries found for query /
   * No TopLevelPathways were found for species / No contained events found。
   * 可信判据是 `code=404 + reason=NOT_FOUND + 非空 messages`，不按 message 文本猜。
   */
  /**
   * BAR（2026-11-23 实测）：两类 404 是**自描述**的 not-found，不是路由错：
   *   - Gaia 无别名命中：`{"wasSuccessful":false,"error":"Nothing found"}`；
   *   - 表达数据集无记录：`{"wasSuccessful":false,"error":"No expression data found for <gene> (query identifier: <gene>)"}`。
   * 两者都只表示“本次查询无记录”，不表示“该基因不存在”。其余 400/404（如 Invalid species or gene ID）
   * 不命中哨兵，仍按 AMBIGUOUS_NO_DATA。
   */
  bar: ({ status, parsed }) => {
    if (status !== 404) return undefined;
    const record = firstRecord(parsed);
    if (record?.wasSuccessful !== false) return undefined;
    const error = stringField(record, 'error');
    if (error === 'Nothing found') return 'BAR 404 wasSuccessful=false error="Nothing found"';
    if (error?.startsWith('No expression data found for ') === true) {
      return 'BAR 404 error="No expression data found for …"';
    }
    return undefined;
  },
  plantreactome: ({ status, parsed }) => {
    if (status !== 404) return undefined;
    let outer = parsed;
    if (typeof outer === 'string') {
      try {
        outer = JSON.parse(outer) as unknown;
      } catch {
        return undefined;
      }
    }
    if (!isPlainObject(outer)) return undefined;
    if (outer.code !== 404 && outer.code !== '404') return undefined;
    if (outer.reason !== 'NOT_FOUND') return undefined;
    if (!Array.isArray(outer.messages) || outer.messages.length === 0) return undefined;
    return 'Plant Reactome 404 code=404 reason=NOT_FOUND';
  },
  /**
   * PDBe（2026-11-23 实测）：路由存在但该 ID 无数据时，404 正文固定是
   * `{"message":"Requested endpoint does not contain any data"}`（58 B）；
   * 路由不存在则是 `{"detail":"Not Found"}`（22 B）。两者**不能混为一谈**，
   * 所以只把带 `message` 的那一种记为 CONFIRMED；`detail` 形态仍走 AMBIGUOUS。
   */
  pdbe: ({ status, parsed }) => {
    if (status !== 404) return undefined;
    const message = stringField(firstRecord(parsed), 'message');
    return message === 'Requested endpoint does not contain any data'
      ? 'PDBe 404 message="Requested endpoint does not contain any data"'
      : undefined;
  },
};

function notFoundSentinel(sourceId: string | undefined, ctx: SentinelContext): string | undefined {
  if (!sourceId) return undefined;
  return NOT_FOUND_SENTINELS[sourceId]?.(ctx);
}

// ── 业务空信封（NO_DATA_SENTINEL） ────────────────────────────────────────

interface SentinelRule {
  id: string;
  match: (body: Record<string, unknown>) => boolean;
}

function allNullRecord(body: Record<string, unknown>): boolean {
  const values = Object.values(body);
  return values.length >= 2 && values.every((value) => value === null);
}

/**
 * `NO_DATA_SENTINEL`：200 + 源特有的空信封。和 not-found 哨兵的区别是——
 * 它承诺的是「本次查询无记录」，不是「这条记录不存在」；依据必须写在 sentinel 里。
 */
const NO_DATA_SENTINEL_RULES: Readonly<Record<string, readonly SentinelRule[]>> = {
  gwh: [
    {
      id: 'GWH 全 null 记录（id/organism 均 null）',
      match: (body) => 'id' in body && 'organism' in body && body.id === null && body.organism === null,
    },
    {
      id: 'GWH message="Nonentity" + title=null',
      match: (body) => body.message === 'Nonentity' && body.title === null,
    },
  ],
  icg: [
    {
      id: 'ICG 业务码 code + result=null',
      match: (body) => 'code' in body && 'result' in body && body.result === null,
    },
  ],
  /**
   * OrthoDB search 的 0 命中信封：`status="ok"` + `count="0"` + `data=null`。
   * 2026-11-23 实测（query=zzzz…）：78 B，`{"data":null,"count":"0","status":"ok","bigdata":null}`。
   * 这是**本次查询**没有匹配，不是「OG 不存在」；所以只落 NO_DATA_SENTINEL。
   */
  orthodb: [
    {
      id: 'OrthoDB search status=ok 且 count=0 / data=null',
      match: (body) => body.status === 'ok'
        && numberField(body, 'count') === 0
        && (body.data === null || (Array.isArray(body.data) && body.data.length === 0)),
    },
  ],
  wheatomics: [
    {
      id: 'WheatOmics success:true 且 total=0/records=[]',
      match: (body) => {
        if (body.success !== true) return false;
        const data = body.data;
        if (!isPlainObject(data)) return false;
        const total = numberField(data, 'total');
        const recordsEmpty = Array.isArray(data.records) && data.records.length === 0;
        return total === 0 && recordsEmpty;
      },
    },
    {
      id: 'WheatOmics success:true 且 genes_found=0',
      match: (body) => {
        if (body.success !== true) return false;
        const data = body.data;
        return isPlainObject(data) && numberField(data, 'genes_found') === 0;
      },
    },
  ],
};

function noDataSentinel(sourceId: string | undefined, parsed: unknown): string | undefined {
  if (!sourceId || !isPlainObject(parsed)) return undefined;
  for (const rule of NO_DATA_SENTINEL_RULES[sourceId] ?? []) {
    if (rule.match(parsed)) return rule.id;
  }
  // 「全 null 记录」是 §4.3 明写的通用形态；只在已经认出源时启用，避免把普通对象误判。
  return allNullRecord(parsed) ? '全 null 记录' : undefined;
}

// ── 200 的空形态 ─────────────────────────────────────────────────────────

const COLLECTION_KEYS = ['results', 'records', 'data', 'items', 'rows', 'hits', 'experiments'] as const;

/** 分页信封：计数为 0 且集合为空。同形态也可能来自参数错误，所以只能 AMBIGUOUS。 */
function isEmptyPagingEnvelope(body: Record<string, unknown>): boolean {
  const total = numberField(body, 'recordsTotal')
    ?? numberField(body, 'totalCount')
    ?? numberField(body, 'total')
    ?? numberField(body, 'count');
  if (total !== 0) return false;
  return COLLECTION_KEYS.some((key) => Array.isArray(body[key]) && (body[key] as unknown[]).length === 0);
}

/** 空的集合信封（如 UniProt search 的 `{"results":[]}`）：没有记录，但也不是「不存在」。 */
function hasOnlyEmptyCollection(body: Record<string, unknown>): boolean {
  return COLLECTION_KEYS.some((key) => Array.isArray(body[key]) && (body[key] as unknown[]).length === 0);
}

const HTML_PATTERN = /^\s*(?:<!doctype\s+html|<html[\s>])/i;

function shapeOf(input: {
  status: number;
  body?: string;
  bodyBytes: number;
  emptyBody: boolean;
  parsedOk: boolean;
  parsed: unknown;
}): BodyShape {
  const body = input.body ?? '';
  if (input.emptyBody) return 'zero_bytes';
  if (HTML_PATTERN.test(body)) return 'html_error_page';
  if (!input.parsedOk) return body.trim().startsWith('<') ? 'html_error_page' : 'plain_text';
  const parsed = input.parsed;
  if (Array.isArray(parsed)) return parsed.length === 0 ? 'empty_array' : 'records';
  if (isPlainObject(parsed)) {
    if (Object.keys(parsed).length === 0) return 'empty_object';
    if (input.status >= 400 || input.status === 0) return 'error_envelope';
    if (isEmptyPagingEnvelope(parsed)) return 'empty_envelope';
    if ('error' in parsed || 'detail' in parsed || 'Error' in parsed) return 'error_envelope';
    return 'records';
  }
  return 'other';
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// ── 主入口 ───────────────────────────────────────────────────────────────

/**
 * 对一次**已经拿到的** HTTP 响应做六态判定。
 *
 * 顺序就是 §4.3 的顺序：5xx/传输 → 4xx 哨兵 → 200 空形态 → 业务哨兵 → DATA。
 * 任何分支都不允许「猜」：认不出源就只走通用规则；空形态宁可 AMBIGUOUS。
 */
export function classifyResponse(input: ClassifyResponseInput): DataStateEvidence {
  const body = input.body;
  const bodyBytes = input.bodyBytes ?? (body === undefined ? 0 : utf8Bytes(body));
  /**
   * 「零字节」只能由**确实读到空正文**推出：body 为空串、bodyKind=empty，
   * 或既没有 body 也没有 parsed 且 bodyBytes=0（fixture 只给元数据的情形）。
   * 不能只看 bodyBytes===0 —— 有的调用方（fixture 回放）没有字节数，却带着已解析的 data。
   */
  const emptyBody = input.bodyKind === 'empty'
    || (body !== undefined && body.length === 0)
    || (body === undefined && input.bodyBytes === 0 && input.parsed === undefined);
  const parsedResult = input.parsed !== undefined
    ? { ok: true, value: input.parsed }
    : body === undefined
      ? { ok: false }
      : parseJson(body);
  const parsed = parsedResult.value;
  const record = firstRecord(parsed);
  const shape = shapeOf({
    status: input.status,
    body,
    bodyBytes,
    emptyBody,
    parsedOk: parsedResult.ok,
    parsed,
  });
  const base = {
    url: input.url,
    status: input.status,
    bodyBytes,
    ...(body === undefined ? {} : { bodySha256: sha256Hex(body) }),
    ...(input.contentType === undefined ? {} : { contentType: input.contentType }),
    shape,
    ...(machineErrorFields(record) === undefined ? {} : { errorFields: machineErrorFields(record) }),
    ...(proseError(record) === undefined ? {} : { proseError: proseError(record) }),
  };
  const sourceId = sourceIdFromUrl(input.url);

  // (2) 传输错误/5xx 永远不是「无数据」。
  if (input.status >= 500) {
    return { ...base, state: 'UPSTREAM_UNREACHABLE', caveat: `上游 HTTP ${input.status}：本次没有拿到可判定响应` };
  }
  // 429/403 等：没有可用于判断「有没有记录」的响应。归 UPSTREAM_UNREACHABLE，
  // 与 5xx 同理（本次没拿到可判定响应），绝不落进 NO_DATA_*。
  if (input.status === 429 || (input.status >= 300 && input.status < 400)
    || (input.status >= 400 && ![400, 404, 422].includes(input.status))) {
    return {
      ...base,
      state: 'UPSTREAM_UNREACHABLE',
      caveat: `上游 HTTP ${input.status}：不是可判定的数据/无数据响应`,
    };
  }

  // (3) 404/400/422：只有命中该源有文档的 not-found 哨兵才允许 CONFIRMED。
  if (input.status === 404 || input.status === 400 || input.status === 422) {
    const sentinel = notFoundSentinel(sourceId, { status: input.status, parsed });
    if (sentinel !== undefined) {
      return { ...base, state: 'NO_DATA_CONFIRMED', sentinel };
    }
    return {
      ...base,
      state: 'AMBIGUOUS_NO_DATA',
      caveat: `HTTP ${input.status} 未命中${sourceId ? ` ${sourceId} 的` : ''}有文档的 not-found 哨兵；同形态也可能由参数/路由/物种问题产生`,
    };
  }

  // (4)(5)(6) 2xx：空形态先落 AMBIGUOUS，业务哨兵才落 SENTINEL。
  if (input.status >= 200 && input.status < 300) {
    if (emptyBody) {
      return {
        ...base,
        state: 'AMBIGUOUS_NO_DATA',
        caveat: 'HTTP 200 + 0 字节：同端点参数错误也可能返回同样形态',
      };
    }
    /**
     * 调用方**显式**声明按非 JSON 原文读取（Newick / FASTA 等）。
     *
     * 不能靠 content-type 推断：上游既有「text/plain 里是 JSON」（Gramene），
     * 也有「application/octet-stream 里是文本」。只有调用方知道该端点该按什么读。
     * 非空原文 = 有数据载荷；空正文已在上一分支落 AMBIGUOUS。
     */
    if (input.bodyKind === 'text') {
      return { ...base, state: 'DATA', caveat: '按调用方声明的非 JSON 原文读取；正文非空即视为有数据载荷' };
    }
    if (!parsedResult.ok) {
      return {
        ...base,
        state: 'UPSTREAM_UNREACHABLE',
        caveat: 'HTTP 200 但不是合法 JSON：没有可用于判断的数据载荷',
      };
    }
    if (Array.isArray(parsed)) {
      return parsed.length === 0
        ? { ...base, state: 'AMBIGUOUS_NO_DATA', caveat: 'HTTP 200 + 空数组：同形态也可能由参数错误产生' }
        : { ...base, state: 'DATA' };
    }
    if (isPlainObject(parsed)) {
      const sentinel = noDataSentinel(sourceId, parsed);
      if (sentinel !== undefined) return { ...base, state: 'NO_DATA_SENTINEL', sentinel };
      if (isEmptyPagingEnvelope(parsed)) {
        return {
          ...base,
          state: 'AMBIGUOUS_NO_DATA',
          caveat: 'HTTP 200 + 空分页信封：同形态也可能由区间/参数问题产生',
        };
      }
      if (Object.keys(parsed).length === 0) {
        return { ...base, state: 'AMBIGUOUS_NO_DATA', caveat: 'HTTP 200 + 空对象：没有可判定的数据载荷' };
      }
      if (hasOnlyEmptyCollection(parsed)) {
        return {
          ...base,
          state: 'AMBIGUOUS_NO_DATA',
          caveat: 'HTTP 200 + 空集合信封：没有记录，但同形态未获该源文档确认',
        };
      }
      return { ...base, state: 'DATA' };
    }
    // 标量 JSON（字符串/数字/布尔/null）按 §4.3「其余有内容」归 DATA。
    return { ...base, state: 'DATA' };
  }

  // 其他 2xx 之外的边角（如 0/1xx）没有可判定语义，按「没拿到可判定响应」处理。
  return { ...base, state: 'UPSTREAM_UNREACHABLE', caveat: `上游 HTTP ${input.status}：不是可判定的响应用途` };
}

/** 传输层失败（连不上/超时/取消）：没有 HTTP 响应，只能是 UPSTREAM_UNREACHABLE。 */
export function classifyTransportFailure(input: { url: string; message: string }): DataStateEvidence {
  return {
    state: 'UPSTREAM_UNREACHABLE',
    url: input.url,
    bodyBytes: 0,
    shape: 'zero_bytes',
    caveat: `传输层失败：${input.message}`,
  };
}

/** 本地参数校验失败：没有发请求，直接 PARAM_ERROR。 */
export function paramErrorEvidence(input: { url: string; message: string }): DataStateEvidence {
  return {
    state: 'PARAM_ERROR',
    url: input.url,
    bodyBytes: 0,
    shape: 'zero_bytes',
    caveat: `本地校验未通过，未发请求：${input.message}`,
  };
}
