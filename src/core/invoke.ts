/**
 * 工具调用的**唯一入口**。
 *
 * 两个出口（MCP / DSH）都必须过这里，原因是审查里暴露的三个不一致：
 *   1. 入参从不校验 `additionalProperties`——老调用方传 `since_days`（已改名 `sinceDays`）
 *      会被静默忽略，用户以为筛了时间窗，其实没筛；
 *   2. MCP 出口没把客户端的取消信号传进去，用户点了停止，请求还跑到超时；
 *   3. 同一个上游 503，MCP 用户看到的是人话，DSH 用户看到的是裸异常。
 *
 * 把这三件事收在一处，比在两个出口各写一遍可靠。
 */

import { InvalidArgumentError } from './errors.js';
import { fetchJson } from './http.js';
import { withRenderOptions } from './render-budget.js';
import type { ToolContext, ToolDefinition, ToolResult } from './types.js';

/**
 * 按工具自己的 schema 做最小运行时校验。
 *
 * 只做两件 MCP/DSH 都不会替我们做的事：
 *   - 必填参数存在性（两个宿主都不保证校验）
 *   - 未知参数（`additionalProperties: false` 时）
 * 值的类型校验由各工具用 `shape.ts` 的 helper 自己做，因为那需要源级语义。
 */
export function validateArgs(tool: ToolDefinition, args: Record<string, unknown>): void {
  const schema = tool.parameters;
  const known = new Set(Object.keys(schema.properties ?? {}));

  const emptyAllowed = tool.allowEmptyRequired === true;
  for (const key of schema.required ?? []) {
    const missing = !(key in args) || args[key] === undefined || args[key] === null;
    // 空串默认视同缺参；只有显式声明 allowEmptyRequired 的工具放行（如 search.query）。
    if (missing || (!emptyAllowed && args[key] === '')) {
      throw new InvalidArgumentError(`缺少必填参数 ${key}`);
    }
  }

  if (schema.additionalProperties === false) {
    const unknown = Object.keys(args).filter((key) => !known.has(key));
    if (unknown.length > 0) {
      // 这条专门为了抓"参数改名后旧调用方还在传旧名"：静默忽略比报错危险得多
      throw new InvalidArgumentError(
        `未知参数：${unknown.join(', ')}。本工具接受的参数：${[...known].join(', ') || '(无)'}`,
      );
    }
  }
}

export interface InvokeOptions {
  signal?: AbortSignal;
  /** 测试里换成回放 fixture 的 fetcher */
  http?: ToolContext['http'];
  /** 透传给工具的输出总字节预算（UTF-8，含出处尾注）；缺省沿用 4 KB。 */
  maxBytes?: number;
  /** 透传给工具的大结果落盘根目录；缺省由 `src/core/spill.ts` 解析。 */
  spillDir?: string;
}

/** 校验参数后执行工具。失败一律抛，由出口决定怎么呈现（MCP → isError，DSH → 抛）。 */
export async function invokeTool(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  options: InvokeOptions = {},
): Promise<ToolResult> {
  /**
   * 记录是否真的发过请求：§4.3 的 `PARAM_ERROR` 定义是**本地校验失败、没有发请求**。
   * 少数工具会在取数之后再校验（如分页参数），那种错误不能冒充 PARAM_ERROR，
   * 所以这里只在 fetcher 一次都没被调用时打标。
   */
  let requested = false;
  const baseHttp = options.http ?? fetchJson;
  const http: ToolContext['http'] = (url, opts) => {
    requested = true;
    return baseHttp(url, opts);
  };
  try {
    validateArgs(tool, args);
    return await withRenderOptions(options, (scope) =>
      tool.run(args, { http, signal: options.signal, ...scope }));
  } catch (error) {
    // §4.3 第 (1) 条：本地参数校验失败 → PARAM_ERROR，且**没有发过请求**。
    if (error instanceof InvalidArgumentError && !requested) error.dataState ??= 'PARAM_ERROR';
    throw error;
  }
}
