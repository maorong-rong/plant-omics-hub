import { UpstreamError, UpstreamShapeError } from '../../core/errors.js';

export type Obj = Record<string, unknown>;

export function asObject(value: unknown, what: string, url: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}必须是对象（上游结构漂移）`, { url });
  }
  return value as Obj;
}

export function asArray(value: unknown, what: string, url: string): unknown[] {
  if (!Array.isArray(value)) throw new UpstreamShapeError(`${what}必须是数组（上游结构漂移）`, { url });
  return value;
}

export function asString(value: unknown, what: string, url: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UpstreamShapeError(`${what}必须是非空字符串（上游结构漂移）`, { url });
  }
  return value;
}

export function asStringArray(value: unknown, what: string, url: string): string[] {
  const items = asArray(value, what, url);
  const out: string[] = [];
  for (const [index, item] of items.entries()) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new UpstreamShapeError(`${what}[${index}]必须是非空字符串（上游结构漂移）`, { url });
    }
    out.push(item);
  }
  return out;
}

/**
 * 上游 422 的 `error.code` 只从**原体**读，并只按 allow-list 翻译。
 *
 * 为什么不把上游 `message` 拼进模型可见文本：`message` 是上游可控文本，进上下文就是注入面；
 * 本仓只认 code，未知 code 一律给通用措辞（保留 code 本身，便于排查）。
 */
export function upstreamErrorCode(error: { meta?: { rawBody?: string; rawBodyTruncated?: boolean } }): string | null {
  const raw = error.meta?.rawBody;
  if (typeof raw !== 'string' || error.meta?.rawBodyTruncated === true) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const detail = (parsed as Obj).error;
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
    const code = (detail as Obj).code;
    return typeof code === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/**
 * 422 只按 allow-list 翻译；未知 code 给通用措辞。
 *
 * 新建 UpstreamError 时**不带 dataState**：这是“上游拒绝了参数/方向”，既不是查无数据，
 * 也不是本机参数校验失败（PARAM_ERROR 的定义是未发请求）。
 */
export function translate422(error: UpstreamError, kind: 'gene-id' | 'liftover'): never {
  if (error.meta.status !== 422) throw error;
  const code = upstreamErrorCode(error);
  const reasons: Record<string, string> = kind === 'gene-id'
    ? {
      same_genome: 'source 与 target 不能是同一个基因组',
      invalid_genome: '上游不认这个源或目标基因组标识（gene-id 用 IWGSC_v1 / WheatPanRef_ID 这类名称；iwgsc_refseq_v1 是 liftover 的命名）',
      invalid_gene_ids: 'gene_ids 数量或格式不合法（上游要求 1–200 个完整 ID）',
      invalid_gene_id: '某个基因 ID 不合法（上游要求完整 ID、无 NA、无分隔符、单条 ≤200 字符）',
      invalid_request: '请求体不是合法的 JSON 对象',
    }
    : {
      unsupported_direction: '只支持“41 个组装 ↔ wheatpanref”的单跳方向；两组装互转、source==target、或把基因 ID 工具的名称（如 IWGSC_v1）传给 liftover 都会被拒',
      invalid_coordinate: '坐标非法：start/end 必须为正整数且 end ≥ start',
      coordinate_out_of_range: 'end 超出源组装该染色体的长度',
      missing_field: '缺少必需字段（source/target/chromosome/start/end）',
    };
  const reason = code !== null && reasons[code] !== undefined ? reasons[code] : '未登记的 422 原因；本仓不把参数错误当成查无数据';
  throw new UpstreamError(
    `WheatPanRef ${kind === 'gene-id' ? '基因 ID 转换' : '坐标转换'}被上游拒绝（HTTP 422，code=${code ?? '未知'}）：${reason}；这不是“源里没有这条数据”`,
    { url: error.meta.url, request: error.meta.request, status: 422, attempts: error.meta.attempts },
  );
}
