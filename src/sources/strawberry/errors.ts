import { InvalidArgumentError, UpstreamError } from '../../core/errors.js';

/**
 * SDH 新契约的结构化错误码。
 *
 * 为什么单独建错误类型：上游现在会用同一路径返回不同语义（HTML 404 兜底、JSON 400、
 * 网关 502），调用方需要机器可读的判别，而不是从中文文案里猜。码同时出现在 message
 * 前缀（MCP/DSH 只有文本也会带上）和 `error.code`（程序化消费）里。
 *
 * 码表（2026-12-08 实测）：
 * - `RESOURCE_NOT_FOUND`：404，路径/记录不存在，或 HTML 兜底页；不能据此判断基因不存在。
 * - `INVALID_DATASET_GENE_PAIR`：`/transcriptome/search` 带 dataset 仍 404，说明
 *   dataset 与 geneId 的组合无效（或该基因不在该数据集），不是「表达量为 0」。
 * - `UPSTREAM_HTML_ERROR`：非 2xx/成功响应返回 HTML 而非 JSON（站点兜底页），不解析。
 * - `UPSTREAM_HTTP_ERROR`：其余可识别的 HTTP 错误。
 * - `PARAM_ERROR`：本地必填参数校验失败，或上游 400 参数错误。
 * - `DATASET_REQUIRED`：表达查询未指定 dataset 且基因 ID 前缀无法显式路由。
 * - `BLOCKED-SDH-502`：上游网关 5xx 在既有退避上限后仍失败；本次阻断，不编造数据。
 */
export type SdhErrorCode =
  | 'RESOURCE_NOT_FOUND'
  | 'INVALID_DATASET_GENE_PAIR'
  | 'UPSTREAM_HTML_ERROR'
  | 'UPSTREAM_HTTP_ERROR'
  | 'PARAM_ERROR'
  | 'DATASET_REQUIRED'
  | 'BLOCKED-SDH-502';

/** 上游失败也带结构化码；仍继承 UpstreamError，保留 URL/状态/请求证据与六态。 */
export class SdhUpstreamError extends UpstreamError {
  constructor(
    readonly code: SdhErrorCode,
    message: string,
    meta: ConstructorParameters<typeof UpstreamError>[1],
  ) {
    super(`[${code}] ${message}`, meta);
  }
}

/** 参数/契约错误；仍继承 InvalidArgumentError，未发请求时由 invoke 标 PARAM_ERROR。 */
export class SdhParamError extends InvalidArgumentError {
  constructor(
    readonly code: SdhErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
  }
}
