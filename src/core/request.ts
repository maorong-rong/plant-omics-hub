import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from './errors.js';
import { DEFAULT_MAX_BYTES, provenance, truncateToBytes, utf8Bytes } from './format.js';
import { classifyResponse } from './state.js';
import type { DataStateEvidence } from './state.js';
import type { HttpResult, ToolContext, ToolResult } from './types.js';
import { currentMaxBytes, MAX_TAIL_BYTES } from './render-budget.js';
import { renderOrSpillTable, type RenderOrSpillTableInput } from './spill.js';

export { MAX_BODY_BYTES, MAX_RENDER_BYTES_CAP, MAX_TAIL_BYTES, MIN_RENDER_BYTES,
  currentMaxBytes, prefitBudget, resolveMaxBytes } from './render-budget.js';

export const MAX_REQUEST_BYTES = 1536;
const MARKER = '\n…（正文已按 4 KB 上限截断；请缩小查询范围或分批查询）';

/** 按实际预算生成截断提示；4096 B 时逐字保持旧文案，避免破坏既有断言。 */
export function truncationMarker(maxBytes: number): string {
  if (maxBytes === DEFAULT_MAX_BYTES) return MARKER;
  const label = maxBytes % 1024 === 0 ? `${maxBytes / 1024} KB` : `${maxBytes} B`;
  return `\n…（正文已按 ${label} 上限截断；请缩小查询范围或分批查询）`;
}

/**
 * 计算给定尾注字节数与总上限下，正文实际可用的 UTF-8 字节预算。
 * 不再对短尾注硬锁 `MAX_BODY_BYTES`（1408 B），在默认 4 KB 下即可释放 ~2 KB 冗余空间。
 */
export function resolveBodyBudget(tailBytes: number, maxBytes?: number): number {
  const effectiveMax = currentMaxBytes(maxBytes);
  const markerBytes = utf8Bytes(truncationMarker(effectiveMax));
  return Math.max(0, effectiveMax - tailBytes - markerBytes);
}

/**
 * 允许发 POST 的**完整 URL 白名单**。
 *
 * 共享层原先只发 GET；WheatOmics 的 GO/KEGG 富集只有 POST。POST 不是"再加一个
 * fetch 参数"就完事：请求体决定服务端算什么，一旦开放成"想发什么发什么"，
 * 任何源层拼错 URL 都能把任意 JSON 打给任意主机。所以这里用**精确 URL**
 * （含协议、主机、路径，不含查询串）做闭集，未登记的一律在联网前拒绝。
 *
 * 新增 POST 端点必须同时改这里、加测试、并在 PR 里说明为什么该端点必须是 POST。
 */
export const POST_ENDPOINTS: ReadonlySet<string> = new Set([
  'https://wheatomics.sdau.edu.cn/api/go',
  'https://wheatomics.sdau.edu.cn/api/kegg',
  // WheatPanRef 的两个查询端点只接受 POST（GET 不提供业务查询），且都需要 JSON 请求体：
  // gene-id 的基因 ID 列表与 liftover 的区间都无法放进 GET 查询串。
  'https://wheat.cau.edu.cn/WheatPanRef/api/v1/gene-id/convert',
  'https://wheat.cau.edu.cn/WheatPanRef/api/v1/liftover/interval',
  // BAR 的 AIV 2.0 两个端点只按 JSON POST 设计（AIV 前端 $.ajax type:POST，body 是 AGI 列表或 loci）：
  // get_interactions_dapseq.php 取拟南芥文献互作（reference+MI），suba4.php 取 SUBA4 定位证据 flags。
  // 两者都不在 BAR OpenAPI 里，实测事实见 src/sources/bar/fixtures/README.md。
  'https://bar.utoronto.ca/interactions2/cgi-bin/get_interactions_dapseq.php',
  'https://bar.utoronto.ca/interactions2/cgi-bin/suba4.php',
  // g:Profiler 的三个分析端点只接受 POST JSON（GET /api/gost/profile/ 实测 405 / 153 B）。
  // 富集、ID 转换与同源映射的输入都是基因 ID 列表，放不进 GET 查询串；请求体就是服务端
  // 真正计算的对象，因此按精确 URL 登记，未登记路径一律在联网前拒绝。
  'https://biit.cs.ut.ee/gprofiler/api/gost/profile/',
  'https://biit.cs.ut.ee/gprofiler/api/convert/convert/',
  'https://biit.cs.ut.ee/gprofiler/api/orth/orth/',
]);

export type RequestMethod = 'GET' | 'POST';

export interface PreparedRequest {
  readonly url: string;
  readonly sourceName: string;
  /** 完整实际请求，含所有上游参数、请求体与本地呈现选项。 */
  readonly request: string;
  readonly method: RequestMethod;
  /** POST 的 JSON 请求体（已序列化）；GET 为 undefined。 */
  readonly body?: string;
}

/** 必须在任何网络调用之前执行。禁止截断/哈希代替关键参数。 */
export function prepareRequest(input: {
  url: string;
  sourceName: string;
  presentation?: Record<string, unknown>;
  /** 缺省 GET；POST 必须同时给 jsonBody，且 URL 必须在 POST_ENDPOINTS 里。 */
  method?: RequestMethod;
  jsonBody?: unknown;
}): PreparedRequest {
  const url = new URL(input.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new InvalidArgumentError('请求URL必须是无凭据、无片段的HTTP(S)地址');
  }
  const method = input.method ?? 'GET';
  const local = input.presentation ? `；呈现参数=${JSON.stringify(input.presentation)}` : '';
  let request: string;
  let body: string | undefined;
  if (method === 'POST') {
    if (!POST_ENDPOINTS.has(url.href)) {
      throw new InvalidArgumentError(
        `该端点未登记为 POST 出口，拒绝发送：${url.href}（POST 只对显式声明的端点开放；尚未联网）`,
      );
    }
    if (input.jsonBody === undefined) {
      throw new InvalidArgumentError('POST 请求必须提供 jsonBody（尚未联网）');
    }
    const serialized = JSON.stringify(input.jsonBody);
    if (typeof serialized !== 'string') {
      throw new InvalidArgumentError('POST 请求体无法序列化为 JSON（尚未联网）');
    }
    body = serialized;
    request = `POST ${url.href}${local}；body=${body}`;
  } else if (method === 'GET') {
    if (input.jsonBody !== undefined) {
      throw new InvalidArgumentError('GET 请求不能携带请求体（尚未联网）');
    }
    request = `GET ${url.href}${local}`;
  } else {
    throw new InvalidArgumentError(`不支持的请求方法：${String(method)}（只允许 GET / POST；尚未联网）`);
  }
  const bytes = utf8Bytes(request);
  if (bytes > MAX_REQUEST_BYTES) {
    throw new InvalidArgumentError(`完整请求证据 ${bytes} UTF-8字节，超过 ${MAX_REQUEST_BYTES} 字节上限；请缩短筛选或拆分查询（尚未联网，未省略参数）`);
  }
  // 为响应自身版本等额外元数据留足768字节；状态/耗时使用安全上界。
  const reserved = provenance({ sourceName: input.sourceName, request, status: 999,
    durationMs: Number.MAX_SAFE_INTEGER, at: '9999-12-31T23:59:59.999Z', extra: 'x'.repeat(768) });
  if (utf8Bytes(reserved) > MAX_TAIL_BYTES) {
    throw new InvalidArgumentError('完整出处预留超出2560字节，请缩短请求或源名（尚未联网）');
  }
  return Object.freeze({ url: url.href, sourceName: input.sourceName, request, method,
    ...(body === undefined ? {} : { body }) });
}

// 仅按单次执行上下文关联预检证据；不用全局“最近请求”变量。
const executionRequests = new WeakMap<ToolContext, PreparedRequest>();

/** 包住取数后的解析/字段校验；保留错误实例及子类型，只补同URL的完整证据。 */
export async function withRequestEvidence<T>(ctx: ToolContext, run: (scoped: ToolContext) => Promise<T>): Promise<T> {
  const scoped = { ...ctx };
  try {
    return await run(scoped);
  } catch (error) {
    const prepared = executionRequests.get(scoped);
    if (prepared && error instanceof UpstreamError && error.meta.url === prepared.url) {
      error.meta.request = prepared.request;
    }
    throw error;
  } finally {
    executionRequests.delete(scoped);
  }
}

/** 取数时可覆盖的执行选项（不进入请求证据；证据仍由 prepared 决定）。 */
export interface FetchPreparedOptions {
  timeoutMs?: number;
  retries?: number;
  maxTotalMs?: number;
  /** 明确要求响应按非 JSON 原文读取（Newick / FASTA）；见 HttpOptions.expectText。 */
  expectText?: boolean;
  /**
   * 源级请求头（只在源明确需要时用）。
   *
   * 第一个真实用例：BAR 的 WAF 对共享默认 UA 返回 403（`plantomics-hub/0.1 …`），
   * 换成一个带项目地址的 UA 才放行。请求头不进 `request` 证据（证据仍由 prepared 决定），
   * 但必须由源层显式声明，不能悄悄改全局 UA 影响所有源。
   */
  headers?: Record<string, string>;
}

/** 两出口看到的HTTP错误同样携带完整请求（含本地选项），不透传响应正文。 */
export async function fetchPrepared(
  ctx: ToolContext,
  prepared: PreparedRequest,
  options: FetchPreparedOptions = {},
): Promise<HttpResult> {
  executionRequests.set(ctx, prepared);
  try {
    return await ctx.http(prepared.url, {
      signal: ctx.signal,
      method: prepared.method,
      ...(prepared.body === undefined ? {} : { body: prepared.body }),
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...options,
    });
  } catch (error) {
    if (error instanceof UpstreamError) {
      throw new UpstreamError(error.message, { ...error.meta, url: prepared.url, request: prepared.request });
    }
    throw error;
  }
}

export type ResultTable = Omit<RenderOrSpillTableInput, 'sourceId' | 'budgetBytes' | 'lead'>;

/** HTTP 与本地索引共用。先固定完整尾注，再决定正文能否直接展示。 */
export function renderResultText(
  body: string, tail: string, maxBytes?: number, table?: ResultTable & { sourceId: string },
): string {
  const limit = currentMaxBytes(maxBytes);
  const tailBytes = utf8Bytes(tail);
  if (table && table.rows.length > 0) {
    return renderOrSpillTable({ ...table, lead: body, budgetBytes: limit - tailBytes }).text + tail;
  }
  if (utf8Bytes(body) + tailBytes <= limit) return body + tail;
  const marker = truncationMarker(limit);
  if (tailBytes + utf8Bytes(marker) > limit) throw new Error('输出预算无法保留完整出处和截断标记');
  return truncateToBytes(body, resolveBodyBudget(tailBytes, limit)).text + marker + tail;
}

export function finishResult(input: {
  /** 带 table 时作为表格前的说明，使用原始行和实际尾注预算决定是否落盘。 */
  body: string;
  table?: ResultTable;
  res: HttpResult;
  raw?: unknown;
  /** 批量/导出模式才提供；MCP 出口作为 structuredContent，不进正文预算。 */
  structured?: Record<string, unknown>;
  prepared: PreparedRequest;
  sourceId: string;
  extra?: string;
  /** 可选输出总预算（通常透传 `ctx.maxBytes`）；缺省 4096 B。 */
  maxBytes?: number;
}): ToolResult {
  const { res, prepared } = input;
  const effectiveMax = currentMaxBytes(input.maxBytes);
  if (res.url !== prepared.url) {
    throw new UpstreamShapeError('响应请求URL与预检证据不一致', { url: prepared.url, request: prepared.request });
  }
  /**
   * 六态判定：真实 HTTP 走的 `core/http.ts` 已经在拿到原始字节处判过；
   * 这里兜住自定义 fetcher / fixture 回放（测试与离线重放都走这条），
   * 保证**每条成功返回都带 data_state**，不只真实联网才有。
   */
  const evidence: DataStateEvidence = res.dataStateEvidence ?? classifyResponse({
    url: prepared.url,
    status: res.status,
    parsed: res.data,
    ...(res.bodyKind === undefined ? {} : { bodyKind: res.bodyKind }),
    ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }),
    ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
  });
  const dataState = res.dataState ?? evidence.state;
  const at = new Date().toISOString();
  const tail = provenance({ sourceName: prepared.sourceName, request: prepared.request,
    status: res.status, durationMs: res.durationMs, at, extra: input.extra,
    dataState, ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }),
    ...(evidence.bodySha256 === undefined ? {} : { bodySha256: evidence.bodySha256 }) });
  const tailBytes = utf8Bytes(tail);
  if (tailBytes > MAX_TAIL_BYTES) {
    throw new UpstreamShapeError('响应版本/元数据使完整出处超过2560字节，拒绝返回不完整成功结果', {
      url: prepared.url, status: res.status, request: prepared.request,
    });
  }
  const text = renderResultText(input.body, tail, effectiveMax, input.table && {
    ...input.table, sourceId: input.sourceId,
    meta: { ...input.table.meta, request: prepared.request, bodySha256: evidence.bodySha256 },
  });
  if (utf8Bytes(text) > effectiveMax) throw new Error('输出预算不变量被破坏');
  return { text, raw: input.raw, ...(input.structured ? { structured: input.structured } : {}),
    meta: { sourceId: input.sourceId, request: prepared.request,
      url: prepared.url, status: res.status, durationMs: res.durationMs, at,
      dataState, dataStateEvidence: evidence,
      ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }) } };
}
