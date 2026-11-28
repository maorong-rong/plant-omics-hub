/** 本仓库自己的错误类型。上游的失败必须**带出处**地抛，否则无法复现。 */

import type { DataState } from './state.js';

export class PlantOmicsError extends Error {
  /**
   * §4.3 六态判定。错误也要能机器读：`InvalidArgumentError` 在出口前被标成
   * `PARAM_ERROR`（本地校验失败、未发请求），`UpstreamError` 由 `core/http.ts`
   * 按状态/哨兵标成其余五态。缺失表示该错误不属于「一次响应判定」（如结构漂移）。
   */
  dataState?: DataState;

  constructor(
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** 上游 HTTP / 报文层面的失败。`retryAfter` 只在 429/503 时可能有值。 */
export class UpstreamError extends PlantOmicsError {
  constructor(
    message: string,
    readonly meta: {
      url: string;
      status?: number;
      attempts?: number;
      bodySnippet?: string;
      retryAfter?: string | null;
      contentType?: string;
      /** 完整请求及本地呈现参数，不用响应正文替代证据。 */
      request?: string;
      /**
       * **未经处理**的响应原体（不压平、不裁剪空白），供源层做严格结构判定。
       * 上限见 `src/core/http.ts` 的 `RAW_BODY_LIMIT_BYTES`；缺失即不可判定。
       */
      rawBody?: string;
      /** true = 原体超上限被截断。截断体**不得**参与结构判定，须按未知处理。 */
      rawBodyTruncated?: boolean;
      /** §4.3 六态判定结果（错误路径也要机器可读，不能只写日志）。 */
      dataState?: DataState;
      /** 判定依据；只在内部/证据日志用，`describeError` 不拼它。 */
      dataStateEvidence?: Record<string, unknown>;
    },
  ) {
    super(message, meta as unknown as Record<string, unknown>);
  }
}

/**
 * 上游**结构**不符合约定（关键字段缺失、类型变了、信封缺 data）。
 *
 * 与普通 UpstreamError 分开，因为两者含义完全不同：
 *   UpstreamError      = "对方现在不可用"（网络/5xx/限流）
 *   UpstreamShapeError = "对方还活着，但说话变了"
 *
 * 后者最危险——它会被 `data.records ?? []` 之类写法悄悄变成"查无结果"，
 * 让用户以为数据库里没有这条记录。所以必须有独立类型，且**不许落到空数组分支**。
 */
export class UpstreamShapeError extends UpstreamError {}

export class InvalidArgumentError extends PlantOmicsError {}

/** 把任意异常压成一行给人看的话，避免把栈糊进工具输出。 */
export function describeError(error: unknown): string {
  if (error instanceof UpstreamError) {
    const bits = [error.message, error.meta.request ? `request=${error.meta.request}` : `url=${error.meta.url}`];
    if (error.meta.contentType) bits.push(`content-type=${error.meta.contentType}`);
    if (error.meta.status !== undefined) bits.push(`status=${error.meta.status}`);
    if (error.meta.attempts !== undefined) bits.push(`attempts=${error.meta.attempts}`);
    // 六态要出现在返回体里（错误路径同样），不能只写日志。
    if (error.meta.dataState !== undefined) bits.push(`data_state=${error.meta.dataState}`);
    return bits.join(' | ');
  }
  if (error instanceof PlantOmicsError) {
    return error.dataState === undefined ? error.message : `${error.message} | data_state=${error.dataState}`;
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
