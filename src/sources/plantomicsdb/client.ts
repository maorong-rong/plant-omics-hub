import { UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { fetchPrepared, finishResult, prepareRequest } from '../../core/request.js';
import { classifyResponse, classifyTransportFailure } from '../../core/state.js';
import type { HttpResult, ToolContext } from '../../core/types.js';
import { apiBase, manifest } from './manifest.js';

export type Row = Record<string, unknown>;
export type Params = Record<string, string | number>;
const isObject = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);

// Free text may itself contain absolute filenames. Only selected columns ever leave this module.
const privatePath = /(?:^|[\s"'=:（(])(?:[a-z]:[\\/]|\\\\|\/(?!\/)[^\s/]+\/)|\/mnt\//i;
export const isPrivate = (s: string) => privatePath.test(s);
function clean(value: unknown): unknown {
  if (typeof value === 'string') return isPrivate(value) ? '[路径已隐藏]' : value;
  if (Array.isArray(value)) return value.map(clean);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([k]) => !isPrivate(k) && !/(^|_)(path|root|file)$|^extra_json$|^sequences$|^access$/i.test(k))
    .map(([k, v]) => [k, clean(v)]));
}

export function endpoint(path: string, query: Params = {}) {
  const url = new URL(apiBase() + '/api/v1/' + path);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  return url.href;
}

const reasons = new Map([
  ['genome_db_not_available', 'has_db=0，基因组未建基因注释库，请选择 has_db=1'],
  ['gene_not_in_panel', 'UMAP 仅覆盖预计算 panel'],
  ['celltype_not_annotated', '尚无细胞类型注释'],
  ['dataset_not_found', '请核对 dataset_id'],
  ['gene_not_found', '请核对图谱或基因组中的 gene_id'],
  ['invalid_parameter', '请核对查询条件和分页范围'],
]);

// Never echo message/details or keep upstream body text in thrown metadata.
function failure(prepared: ReturnType<typeof prepareRequest>, payload: unknown,
  meta: UpstreamError['meta']): never {
  const { url, request } = prepared;
  const { status, attempts, retryAfter } = meta;
  const code = isObject(payload) && isObject(payload.error) ? payload.error.code : undefined;
  const hint = typeof code === 'string' && reasons.has(code) ? code + ' ' + reasons.get(code)
    : status === 404 && url.includes('/genes') ? '请核对 ID，has_db=0 时没有基因注释库'
    : status === 429 ? '请求限流，请稍后重试' : status === 422 ? '上游参数校验失败'
    : status === undefined ? '连接失败、超时或取消' : '请求失败';
  const evidence = status === undefined ? classifyTransportFailure({ url, message: hint })
    : classifyResponse({ url, status });
  const dataState = status === undefined || status < 400 ? 'UPSTREAM_UNREACHABLE' : evidence.state;
  throw new UpstreamError(`plantomicsdb ${hint}`, {
    url, request, status, attempts, retryAfter, dataState,
    dataStateEvidence: { ...evidence, state: dataState, bodySha256: meta.dataStateEvidence?.bodySha256,
      bodyBytes: meta.dataStateEvidence?.bodyBytes ?? evidence.bodyBytes },
  });
}

export async function get(ctx: ToolContext, path: string, query?: Params, presentation?: Params) {
  const prepared = prepareRequest({ url: endpoint(path, query), sourceName: manifest.displayName, presentation });
  let res: HttpResult;
  try {
    res = await fetchPrepared(ctx, prepared);
  } catch (error) {
    if (!(error instanceof UpstreamError)) return failure(prepared, undefined, { url: prepared.url });
    let payload: unknown;
    if (error.meta.rawBody && !error.meta.rawBodyTruncated) {
      try { payload = JSON.parse(error.meta.rawBody); } catch { /* e.g. HTML gateway error */ }
    }
    return failure(prepared, payload, error.meta);
  }
  return unwrap(ctx, prepared, res);
}

function unwrap(ctx: ToolContext, prepared: ReturnType<typeof prepareRequest>, res: HttpResult) {
  const { url, request } = prepared;
  function check(ok: unknown, field: string): asserts ok {
    if (!ok) throw new UpstreamShapeError('plantomicsdb 响应缺失或类型异常：' + field,
      { url, request, status: res.status });
  }
  function obj(v: unknown, field = 'data'): Row {
    check(isObject(v), field);
    return v;
  }
  function list(v: unknown, field: string): unknown[] {
    check(Array.isArray(v), field);
    return v;
  }
  function strings(v: unknown, field: string): string[] {
    const values = list(v, field);
    check(values.every(x => typeof x === 'string'), field);
    return values;
  }
  function count(v: unknown, field: string): number {
    check(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0, field);
    return v;
  }
  function pick(v: unknown, columns: string): Row {
    const row = obj(v, columns);
    return Object.fromEntries(columns.split(' ').map(k => {
      check(Object.hasOwn(row, k) && (row[k] === null || ['string','number','boolean'].includes(typeof row[k])), k);
      return [k, row[k]];
    }));
  }
  function rows(v: unknown, columns: string): Row[] {
    return list(v, columns).map(r => pick(r, columns));
  }
  if (res.status !== 200 || (isObject(res.data) && 'error' in res.data)) {
    failure(prepared, res.data, { url, status: res.status, attempts: res.attempts, dataState: res.dataState });
  }
  const envelope = obj(clean(res.data), '信封');
  const { data } = envelope;
  check(isObject(data) || Array.isArray(data), 'data');
  const p = obj(envelope.provenance, 'provenance');
  check(p.source === manifest.id && typeof p.schema_version === 'string' && p.schema_version.length
    && typeof p.built_at === 'string' && p.built_at.length, 'provenance');
  const version = `schema_version=${p.schema_version} built_at=${p.built_at}`;
  function page(length: number) {
    const pagination = obj(envelope.pagination, 'pagination');
    const total = count(pagination.total, 'total');
    const offset = count(pagination.offset, 'offset');
    const limit = count(pagination.limit, 'limit');
    const more = pagination.has_more;
    check(limit > 0 && length <= limit && typeof more === 'boolean', 'pagination');
    return `本页 ${length}，total=${total} offset=${offset} has_more=${more}`
      + (more ? `，下一页 offset=${offset + length}` : '');
  }
  if ('pagination' in envelope) page(Array.isArray(data) ? data.length : 0);
  function finish(body: string, raw: unknown, also?: string) {
    return finishResult({ body, raw, res, prepared, sourceId: manifest.id, maxBytes: ctx.maxBytes,
      extra: also ? version + ' · ' + also : version });
  }
  function table(label: string, body: string, columns: string, records: Row[]) {
    const headers = columns.split(' ');
    const rows = records.map(r => headers.map(k => r[k]));
    // A 200 wrapper with zero rows is not proof of absence, especially for a local page filter.
    const empty = rows.length === 0 && ['expression', 'variants', 'atlas-genes', 'cell-expression', 'genes'].includes(label);
    const evidence = res.dataStateEvidence ?? classifyResponse({ url, status: res.status, parsed: res.data });
    const result: HttpResult = empty ? { ...res, dataState: 'AMBIGUOUS_NO_DATA',
      dataStateEvidence: { ...evidence, state: 'AMBIGUOUS_NO_DATA', caveat: '当前条件或页内无记录' } } : res;
    return finishResult({ body: body + (rows.length ? '' : '\n当前条件或页内无记录。'), raw: records,
      table: { label, headers, rows, rootDir: ctx.spillDir,
        meta: { schema_version: p.schema_version, built_at: p.built_at } },
      res: result, prepared, sourceId: manifest.id, maxBytes: ctx.maxBytes, extra: version });
  }
  const sha = res.dataStateEvidence?.bodySha256;
  const citation = request + ' HTTP ' + res.status + (sha ? ' sha256=' + sha : '');
  return { data, version, citation, obj, list, strings, count, pick, rows, page, finish, table,
    expect: (condition: unknown, field: string) => check(condition, field) };
}
