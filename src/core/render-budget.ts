import { AsyncLocalStorage } from 'node:async_hooks';

import { InvalidArgumentError } from './errors.js';
import { DEFAULT_MAX_BYTES } from './format.js';

export const MAX_TAIL_BYTES = 2560;
/**
 * 4 KB 预算下最坏尾注（2560 B）留给正文的保守下界（兼容既有导入）。
 * 新版 `finishResult` 改为按实际尾注动态扣减（不再对短尾注硬锁 1408 B）。
 */
export const MAX_BODY_BYTES = 1408;
/** 允许配置的渲染总上限硬封顶（64 KB），防止误配把巨型响应直接泼进上下文。 */
export const MAX_RENDER_BYTES_CAP = 64 * 1024;
/** `finishResult` 接受的最小总上限：至少容纳最大尾注（2560 B）+ 截断标记 + 最少正文。 */
export const MIN_RENDER_BYTES = MAX_TAIL_BYTES + 256;
/** 校验并解析输出总字节上限；缺省沿用 4 KB（兼容既有基线），非法值立即抛错。 */
export function resolveMaxBytes(maxBytes?: number): number {
  if (maxBytes === undefined) return DEFAULT_MAX_BYTES;
  if (
    typeof maxBytes !== 'number'
    || !Number.isSafeInteger(maxBytes)
    || maxBytes < MIN_RENDER_BYTES
    || maxBytes > MAX_RENDER_BYTES_CAP
  ) {
    throw new InvalidArgumentError(
      `maxBytes 必须是 ${MIN_RENDER_BYTES}–${MAX_RENDER_BYTES_CAP} 的整数（收到 ${JSON.stringify(maxBytes)}）`,
    );
  }
  return maxBytes;
}

interface RenderOptions {
  maxBytes?: number;
  spillDir?: string;
}

const calls = new AsyncLocalStorage<RenderOptions>();

/** 配置校验独立于调用上下文。嵌套调用可以收紧父预算，不能扩大。 */
export function currentMaxBytes(explicit?: number): number {
  const inherited = calls.getStore()?.maxBytes;
  if (explicit === undefined) return inherited ?? DEFAULT_MAX_BYTES;
  return Math.min(resolveMaxBytes(explicit), inherited ?? MAX_RENDER_BYTES_CAP);
}

export function currentSpillDir(): string | undefined {
  return calls.getStore()?.spillDir;
}

export function withRenderOptions<T>(options: RenderOptions, run: (scope: RenderOptions) => T): T {
  // 未配置的外层元工具不能把 4096 当作显式上限，否则会压掉 native3 的扩展配置。
  const maxBytes = options.maxBytes === undefined ? calls.getStore()?.maxBytes : currentMaxBytes(options.maxBytes);
  const spillDir = options.spillDir?.trim() || currentSpillDir();
  const scope = { ...(maxBytes === undefined ? {} : { maxBytes }), ...(spillDir ? { spillDir } : {}) };
  return calls.run(scope, run, scope);
}

/** 旧适配器在构造尾注前就要按整条记录取舍。保留默认版式的余量，放行新增预算。 */
export function prefitBudget(base = MAX_BODY_BYTES): number {
  return base + Math.max(0, currentMaxBytes() - DEFAULT_MAX_BYTES);
}
