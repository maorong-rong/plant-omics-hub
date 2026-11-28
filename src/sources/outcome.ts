/**
 * 工具结果的**失败/零值语义**（2026-11-25 工具层契约单）。
 *
 * 两类结果必须一眼可分，且机器可读：
 *   - 失败：上游不可达 / 本地缓存缺失 / 业务拒绝 → `{code, message, endpoint, tried_at, alternative?}`；
 *   - 查过但没命中：`0 rows（已查询，无命中）` + 本次查询参数。
 *
 * 为什么单列一个文件：此前各源自己写「没有找到」「本次返回 0 条」，
 * 同一句话既可能是「查了没有」也可能是「请求根本没成功」。模型无法区分，
 * 就会把上游失败答成「数据库里没有」。失败与 0 条必须用不同措辞。
 */

/** 机器可读的失败形状；字段名固定，源层只填值。 */
export interface OutcomeFailure {
  /** 固定的失败大类：upstream_unreachable / cache_missing / param_error / upstream_shape ... */
  readonly code: string;
  /** 给人看的一句话；不得写成「没有数据」。 */
  readonly message: string;
  /** 本次真正尝试的端点或本地路径。 */
  readonly endpoint: string;
  /** 尝试时刻（ISO 8601）。 */
  readonly tried_at: string;
  /** 可替代的工具/端点；没有就省略，不编造。 */
  readonly alternative?: string;
  /** 其他可复现信息（HTTP 状态、缓存目录、如何补齐缓存等）。 */
  readonly detail?: Readonly<Record<string, unknown>>;
}

/** 失败正文：一句人话 + 一段可机器解析的 JSON（不是把异常栈糊进上下文）。 */
export function failureText(failure: OutcomeFailure): string {
  const payload = {
    code: failure.code,
    message: failure.message,
    endpoint: failure.endpoint,
    tried_at: failure.tried_at,
    ...(failure.alternative === undefined ? {} : { alternative: failure.alternative }),
    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
  };
  return [
    `本次调用失败：${failure.code}｜${failure.message}`,
    '这不是「0 条」：上游/本地缓存没有给出可用结果，不能据此回答「数据库里没有」。',
    JSON.stringify(payload, null, 2),
  ].join('\n');
}

/**
 * 零命中正文：先写机器可读的 `0 rows（已查询，无命中）`，再给本次查询参数。
 *
 * @param tool 工具名，便于日志/调用方定位
 * @param query 真正发出的筛选条件（只放非敏感参数；完整请求仍在出处尾注）
 * @param total 上游给的总数（若给）；缺省表示上游没给，不补 0
 */
export function emptyRowsText(input: {
  readonly tool: string;
  readonly query: Readonly<Record<string, unknown>>;
  readonly total?: number;
}): string {
  const params = JSON.stringify(input.query);
  const total = input.total === undefined ? '' : `；上游 total=${input.total}`;
  return `0 rows（已查询，无命中）｜工具=${input.tool}｜查询参数=${params}${total}`;
}
