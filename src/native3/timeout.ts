/**
 * 分层硬超时围栏（与 `mcpfs-v2` 的 Wave 2 语义对齐）。
 *
 * 三层优先级（高 → 低）：
 *   1. **per-tool**：个别工具显式覆盖（如 `gprofiler_*` 15 s、`gxa_expression_matrix` 60 s）；
 *   2. **slow**：名字命中慢工具模式（BLAST / 下载 / 矩阵 / 比对）用慢层上限；
 *   3. **default**：普通查询用的默认层（45–60 s 区间，默认 50 s）。
 *
 * 另有两道围栏，防止一次超时把整题预算吃光：
 *   - **deadline**：整题剩余时间预算不足时，把本次调用压到剩余时间；
 *   - **连续超时围栏**：同一工具连续超时达到上限后，后续调用直接拒绝，不再发起。
 *
 * 超时不是「参数错误」：调用方必须把 `error_class=timeout` 与参数错误区分开，
 * 否则模型会去改参数而不是换更轻的工具。
 */

export interface TimeoutPolicy {
  /** 默认层（普通查询）上限，毫秒；默认 50 s。 */
  readonly callTimeoutMs: number;
  /** 慢工具层上限，毫秒；默认 120 s。 */
  readonly slowCallTimeoutMs: number;
  /** 名字包含任一模式（大小写不敏感）即走慢层。 */
  readonly slowToolPatterns: readonly string[];
  /** 逐工具覆盖（工具名 → 毫秒）。 */
  readonly toolTimeoutMs: Readonly<Record<string, number>>;
  /** 同一工具连续超时多少次后拒绝后续调用；0 = 关闭围栏。 */
  readonly maxConsecutiveTimeouts: number;
}

export const NATIVE3_TIMEOUT_DEFAULTS = Object.freeze({
  callTimeoutMs: 50_000,
  slowCallTimeoutMs: 120_000,
  slowToolPatterns: Object.freeze(['blast', 'download', 'matrix', 'align']),
  toolTimeoutMs: Object.freeze({}),
  maxConsecutiveTimeouts: 2,
}) satisfies TimeoutPolicy;

export type TimeoutLayer = 'default' | 'slow' | 'tool' | 'deadline' | 'explicit';

export interface ResolvedTimeout {
  readonly ms: number;
  readonly layer: TimeoutLayer;
}

export interface TimeoutGuardState {
  consecutive: number;
  total: number;
}

/** 每题/每会话一份的连续超时状态；工具名 → 计数。 */
export type TimeoutGuard = Map<string, TimeoutGuardState>;

export function createTimeoutGuard(): TimeoutGuard {
  return new Map();
}

/** 解析单次工具调用的超时层级。 */
export function resolveToolTimeout(tool: string, policy: TimeoutPolicy): ResolvedTimeout {
  const perTool = policy.toolTimeoutMs[tool];
  if (typeof perTool === 'number' && perTool > 0) return { ms: perTool, layer: 'tool' };
  const lower = tool.toLowerCase();
  if (policy.slowToolPatterns.some((pattern) => lower.includes(pattern.toLowerCase()))) {
    return { ms: policy.slowCallTimeoutMs, layer: 'slow' };
  }
  return { ms: policy.callTimeoutMs, layer: 'default' };
}

/**
 * 把「整题剩余预算」并入本次调用：剩余更小时压到剩余值（下限 250 ms，
 * 避免 1 ms 的超时把一次本可返回的调用直接判死）。
 */
export function applyDeadline(timeout: ResolvedTimeout, deadlineAt: number | undefined, now = Date.now()): ResolvedTimeout | { ms: 0; layer: 'deadline' } {
  if (deadlineAt === undefined) return timeout;
  const remaining = deadlineAt - now;
  if (remaining <= 0) return { ms: 0, layer: 'deadline' };
  if (remaining < timeout.ms) return { ms: Math.max(250, Math.floor(remaining)), layer: 'deadline' };
  return timeout;
}

export type HardTimeoutOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly timedOut: true; readonly error: Error };

/**
 * 给一个异步调用套硬超时。超时后 abort 传入的 signal（业务工具应据此中止上游请求），
 * 并保证「超时之后才结束的 promise」不会变成未处理的 rejection。
 *
 * 不用 `AbortSignal.timeout`：它无法把「超时」和「业务错误」区分成两种结果，
 * 而这里必须给出明确的 `timedOut` 布尔值供错误分类使用。
 */
export async function runWithHardTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<HardTimeoutOutcome<T>> {
  const controller = new AbortController();
  const timeoutError = new Error(`上游工具在 ${timeoutMs}ms 硬超时内未返回`);

  let timer: NodeJS.Timeout | undefined;
  const work = (async () => run(controller.signal))();
  // 超时后 work 仍可能以 rejection 收尾；先挂一个空 catch，避免 unhandledRejection。
  const guarded = work.catch((error: unknown) => {
    throw error;
  });
  const timeout = new Promise<HardTimeoutOutcome<T>>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError);
      resolve({ ok: false, timedOut: true, error: timeoutError });
    }, timeoutMs);
  });

  try {
    const outcome = await Promise.race([guarded.then((value) => ({ ok: true as const, value })), timeout]);
    if (!outcome.ok) guarded.catch(() => {});
    return outcome;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
