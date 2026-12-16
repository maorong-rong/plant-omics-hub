/**
 * 原生 3 工具后端（无 FUSE / 无子进程 / 全平台）。
 *
 * 对外只暴露三个元工具（`search` / `help` / `call`），内部直接
 * 调用进程内注册表里的业务工具；`mcpfs-v2` 评测臂的契约与护栏逐条对齐：
 *
 * | 评测臂（FUSE + spawn） | 本模块（内存虚拟目录） |
 * |---|---|
 * | `<mount>/search --tools Q` | `VirtualToolDirectory` 上的字面子串检索 |
 * | `<mount>/tools/<name> --help` | 由 `ToolDefinition.parameters` 渲染 INPUT SCHEMA |
 * | `spawn(<tool>, [json])` | `invokeTool(tool, args)`，无外部进程 |
 * | `spawnSync` 的 timeout 参数 | `runWithHardTimeout` + 分层策略 + 连续超时围栏 |
 * | `compactToolResult` 的字节预算 | `renderWithinBudget` / `renderWithTail`（4 KB） |
 * | 评测 run 记录里的 sha256 | `provenance` JSONL（版本 + 参数/正文 SHA-256） |
 *
 * 与评测臂的差异是**物理实现**（不再依赖挂载点），不是契约：三个工具名、参数
 * schema、`param_error` / `policy_denied` / `timeout` / `timeout_guard` / `tool_error`
 * 这些错误类别，以及 search 的内联签名与 help 的完整 schema 都保持一致。
 *
 * 为什么不做 80 工具分片：分片是 FUSE 单目录与宿主上下文限制的产物。这里一次
 * 检索直接扫全量注册表（当前 117 个工具，随 manifest 动态扩展），
 * `registered_tool_count` 就是注册表读数，不存在第二个上限。
 */

import { describeError, InvalidArgumentError } from '../core/errors.js';
import { DEFAULT_MAX_BYTES, utf8Bytes } from '../core/format.js';
import { invokeTool } from '../core/invoke.js';
import { MAX_RENDER_BYTES_CAP, MIN_RENDER_BYTES } from '../core/render-budget.js';
import { resolveSpillRoot } from '../core/spill.js';
import type { JsonSchema, ToolDefinition, ToolResult } from '../core/types.js';
import { serviceVersion } from '../core/service-version.js';
import { PACKAGE_VERSION } from '../core/package-version.js';

import {
  argsSha256,
  createProvenanceSink,
  sha256Utf8,
  type ProvenanceSink,
} from './provenance.js';
import { renderWithTail } from './render.js';
import { validateArguments, type SchemaIssue } from './schema.js';
import {
  applyDeadline,
  createTimeoutGuard,
  NATIVE3_TIMEOUT_DEFAULTS,
  resolveToolTimeout,
  runWithHardTimeout,
  type HardTimeoutOutcome,
  type TimeoutGuard,
  type TimeoutPolicy,
  type TimeoutLayer,
} from './timeout.js';
import { VIRTUAL_TOOLS_DIR, VirtualToolDirectory } from './vfs.js';

/** 对外暴露的三个元工具名（与 mcpfs-v2 评测臂逐字一致）。 */
export const NATIVE3_TOOL_NAMES = Object.freeze(['search', 'help', 'call'] as const);

export type Native3ErrorClass =
  | 'param_error'
  | 'policy_denied'
  | 'timeout'
  | 'timeout_guard'
  | 'tool_error';

export interface Native3Meta {
  readonly kind: 'search' | 'help' | 'call';
  readonly backend: 'native3-memory';
  readonly release_version: string;
  readonly tool?: string;
  readonly query?: string;
  readonly hits?: readonly string[];
  readonly hit_count?: number;
  readonly args_sha256: string;
  readonly body_sha256: string;
  readonly body_bytes: number;
  readonly render_bytes: number;
  readonly truncated: boolean;
  readonly elapsed_ms: number;
  readonly error_class: Native3ErrorClass | null;
  readonly issues?: readonly SchemaIssue[];
  readonly signature_inlined?: number;
  readonly signature_budget_hit?: boolean;
  readonly timeout_ms?: number;
  readonly timeout_layer?: TimeoutLayer;
  readonly registry_tool_count: number;
  readonly execution_path: 'in-memory';
  readonly router_used: false;
  readonly shell: false;
  readonly fuse: false;
  readonly [key: string]: unknown;
}

export interface Native3Result {
  readonly isError: boolean;
  /** 模型可见文本（≤ 4 KB UTF-8）。 */
  readonly text: string;
  /** 未截断的业务正文（排障用，不进模型上下文）。 */
  readonly fullText?: string;
  readonly meta: Native3Meta;
  readonly raw?: { readonly stdout: string; readonly stderr: string };
}

export interface Native3Stats {
  searches: number;
  helps: number;
  calls: number;
  successes: number;
  param_errors: number;
  policy_denials: number;
  timeouts: number;
  timeout_guards: number;
  tool_errors: number;
}

export interface Native3Info {
  readonly backend: 'native3-memory';
  readonly virtual_root: string;
  readonly exposed_tool_count: number;
  readonly model_tools: readonly string[];
  readonly registered_tool_count: number;
  readonly release_version: string;
  readonly render_budget_bytes: number;
  readonly signature_inline_limit: number;
  readonly signature_inline_budget_ms: number;
  readonly timeouts: {
    readonly default_ms: number;
    readonly slow_ms: number;
    readonly slow_patterns: readonly string[];
    readonly per_tool_ms: Readonly<Record<string, number>>;
    readonly max_consecutive_timeouts: number;
  };
  readonly provenance_file: string | null;
  readonly spill_dir: string | null;
  readonly execution_path: 'in-memory';
  readonly router_used: false;
  readonly shell: false;
  readonly fuse: false;
}

export interface Native3BackendOptions {
  /** 只读工具集（注册表的 `listTools` / `getTool` 天然满足）。 */
  readonly toolset: {
    listTools(): ToolDefinition[];
    getTool(name: string): ToolDefinition | undefined;
  };
  /** 构建 release version 串；缺省用包版本 + svc 修订号。 */
  readonly version?: string;
  /** 覆盖分层超时策略的任意字段。 */
  readonly timeoutPolicy?: Partial<TimeoutPolicy>;
  /** 渲染预算（UTF-8 字节），默认 4 KB，上限 64 KB。 */
  readonly maxRenderBytes?: number;
  /** 大结果落盘根目录；缺省由 `src/core/spill.ts` 解析。 */
  readonly spillDir?: string;
  /** search 内联签名的候选数上限，默认 5。 */
  readonly signatureLimit?: number;
  /** search 内联签名的时间预算，默认 3000 ms。 */
  readonly signatureBudgetMs?: number;
  /** 溯源 JSONL 文件；缺省关闭。 */
  readonly provenanceFile?: string;
  /** 测试注入时钟。 */
  readonly now?: () => Date;
}

const POSITIVE_INT_RE = /^\d+$/;

function positiveInteger(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).trim();
  if (!POSITIVE_INT_RE.test(text)) throw new Error(`${label}=${JSON.stringify(value)} 必须是正整数`);
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${label}=${JSON.stringify(value)} 必须是正整数（收到 ${parsed}）`);
  }
  return parsed;
}

function exampleForType(schema: JsonSchema | undefined): unknown {
  switch (schema?.type) {
    case 'integer':
    case 'number': return 0;
    case 'boolean': return true;
    case 'array': return [];
    case 'object': return {};
    default: return '...';
  }
}

/** 由 JSON Schema 生成一行「必填参数 + 最小调用示例」，与评测臂的 search 内联格式一致。 */
export function inlineSignature(tool: ToolDefinition): string {
  const required = tool.parameters.required ?? [];
  const example: Record<string, unknown> = {};
  const params = required.map((name) => {
    const property = tool.parameters.properties?.[name];
    example[name] = exampleForType(property);
    return `${name}:${property?.type ?? 'any'}`;
  });
  return `${tool.name}(${params.join(', ')}) → call(${JSON.stringify({ tool: tool.name, arguments: example })})`;
}

/** 渲染完整 INPUT SCHEMA（help 的正文）。 */
export function renderHelpText(tool: ToolDefinition): string {
  const schema = tool.parameters;
  const required = new Set(schema.required ?? []);
  const lines: string[] = [`tool: ${tool.name}`, tool.description, '', 'INPUT SCHEMA'];
  const properties = Object.entries(schema.properties ?? {});
  if (properties.length === 0) lines.push('  (本工具没有参数)');
  for (const [name, property] of properties) {
    const head = `  --${name} ${required.has(name) ? '(required)' : '(optional)'} ${property.type ?? 'any'}`;
    const description = (property.description ?? '').replace(/\s+/g, ' ').trim();
    const extras: string[] = [];
    if (property.default !== undefined) extras.push(`default=${JSON.stringify(property.default)}`);
    if (Array.isArray(property.enum)) extras.push(`enum=${JSON.stringify(property.enum)}`);
    if (property.type === 'array' && property.items) extras.push(`items=${property.items.type ?? 'any'}`);
    if (typeof property.minimum === 'number') extras.push(`min=${property.minimum}`);
    if (typeof property.maximum === 'number') extras.push(`max=${property.maximum}`);
    lines.push(`${head}${description ? `  ${description}` : ''}${extras.length > 0 ? ` [${extras.join('; ')}]` : ''}`);
  }
  const example: Record<string, unknown> = {};
  for (const [name, property] of properties) {
    if (required.has(name)) example[name] = exampleForType(property);
  }
  lines.push(
    '',
    `additionalProperties: ${schema.additionalProperties === false ? 'false（未知参数会在本地拦截为 param_error）' : '允许'}`,
    '',
    `调用示例：call(${JSON.stringify({ tool: tool.name, arguments: example })})`,
    '提示：arguments 必须是 JSON 对象；参数类型/必填/枚举错误都会在调用业务工具前返回 param_error，不会产生上游请求。',
  );
  return lines.join('\n');
}

/** #finish 的调用方只需要提供这些字段；版本/哈希/耗时/计数由后端统一补齐。 */
interface Native3FinishMeta {
  kind: 'search' | 'help' | 'call';
  tool?: string;
  query?: string;
  hits?: readonly string[];
  hit_count?: number;
  error_class: Native3ErrorClass | null;
  issues?: readonly SchemaIssue[];
  signature_inlined?: number;
  signature_budget_hit?: boolean;
  timeout_ms?: number;
  timeout_layer?: TimeoutLayer;
}

function nativeTail(release: string, kind: Native3FinishMeta['kind'], tool: string | undefined,
  argsSha: string, bodySha: string): string {
  return '\n—\nnative3｜release=' + release + '｜kind=' + kind
    + (tool ? '｜tool=' + tool : '') + '｜args_sha256=' + argsSha + '｜body_sha256=' + bodySha;
}

const HASH_PLACEHOLDER = '0'.repeat(64);

export class Native3Backend {
  readonly #dir: VirtualToolDirectory;
  readonly #policy: TimeoutPolicy;
  readonly #defaultGuard: TimeoutGuard = createTimeoutGuard();
  readonly #sink: ProvenanceSink | undefined;
  readonly #releaseVersion: string;
  readonly #maxRenderBytes: number;
  readonly #spillDir: string;
  readonly #signatureLimit: number;
  readonly #signatureBudgetMs: number;
  readonly #now: () => Date;
  readonly #stats: Native3Stats = {
    searches: 0, helps: 0, calls: 0, successes: 0,
    param_errors: 0, policy_denials: 0, timeouts: 0, timeout_guards: 0, tool_errors: 0,
  };

  constructor(options: Native3BackendOptions) {
    this.#dir = new VirtualToolDirectory(options.toolset.listTools());
    this.#releaseVersion = options.version?.trim() || serviceVersion(PACKAGE_VERSION);
    this.#maxRenderBytes = positiveInteger(options.maxRenderBytes, DEFAULT_MAX_BYTES, 'maxRenderBytes');
    if (this.#maxRenderBytes > MAX_RENDER_BYTES_CAP) {
      throw new Error(`maxRenderBytes=${this.#maxRenderBytes} 超过硬封顶 ${MAX_RENDER_BYTES_CAP}（64 KB）`);
    }
    const longest = this.#dir.names().reduce((a, b) => utf8Bytes(a) >= utf8Bytes(b) ? a : b, '');
    const minimum = MIN_RENDER_BYTES + this.#callTailBytes(longest);
    if (this.#maxRenderBytes < minimum) {
      throw new Error('static3 maxRenderBytes 最小预算为 ' + minimum + ' B（含完整内外出处）');
    }
    this.#spillDir = resolveSpillRoot(options.spillDir);
    this.#signatureLimit = positiveInteger(options.signatureLimit, 5, 'signatureLimit');
    this.#signatureBudgetMs = positiveInteger(options.signatureBudgetMs, 3000, 'signatureBudgetMs');
    this.#sink = createProvenanceSink(options.provenanceFile);
    this.#now = options.now ?? (() => new Date());
    const overrides = options.timeoutPolicy ?? {};
    this.#policy = {
      callTimeoutMs: positiveInteger(overrides.callTimeoutMs, NATIVE3_TIMEOUT_DEFAULTS.callTimeoutMs, 'callTimeoutMs'),
      slowCallTimeoutMs: positiveInteger(overrides.slowCallTimeoutMs, NATIVE3_TIMEOUT_DEFAULTS.slowCallTimeoutMs, 'slowCallTimeoutMs'),
      slowToolPatterns: (overrides.slowToolPatterns ?? NATIVE3_TIMEOUT_DEFAULTS.slowToolPatterns)
        .map((pattern) => String(pattern).trim())
        .filter(Boolean),
      toolTimeoutMs: { ...NATIVE3_TIMEOUT_DEFAULTS.toolTimeoutMs, ...(overrides.toolTimeoutMs ?? {}) },
      maxConsecutiveTimeouts: overrides.maxConsecutiveTimeouts === undefined
        ? NATIVE3_TIMEOUT_DEFAULTS.maxConsecutiveTimeouts
        : Math.max(0, Math.floor(overrides.maxConsecutiveTimeouts)),
    };
  }

  #callTailBytes(tool: string): number {
    return utf8Bytes(nativeTail(this.#releaseVersion, 'call', tool, HASH_PLACEHOLDER, HASH_PLACEHOLDER));
  }

  get info(): Native3Info {
    return {
      backend: 'native3-memory',
      virtual_root: VIRTUAL_TOOLS_DIR,
      exposed_tool_count: NATIVE3_TOOL_NAMES.length,
      model_tools: [...NATIVE3_TOOL_NAMES],
      registered_tool_count: this.#dir.size,
      release_version: this.#releaseVersion,
      render_budget_bytes: this.#maxRenderBytes,
      signature_inline_limit: this.#signatureLimit,
      signature_inline_budget_ms: this.#signatureBudgetMs,
      timeouts: {
        default_ms: this.#policy.callTimeoutMs,
        slow_ms: this.#policy.slowCallTimeoutMs,
        slow_patterns: this.#policy.slowToolPatterns,
        per_tool_ms: this.#policy.toolTimeoutMs,
        max_consecutive_timeouts: this.#policy.maxConsecutiveTimeouts,
      },
      provenance_file: this.#sink?.file ?? null,
      spill_dir: this.#spillDir,
      execution_path: 'in-memory',
      router_used: false,
      shell: false,
      fuse: false,
    };
  }

  get stats(): Native3Stats & { provenance_records: number; provenance_errors: number } {
    return {
      ...this.#stats,
      provenance_records: this.#sink?.written.value ?? 0,
      provenance_errors: this.#sink?.errors.value ?? 0,
    };
  }

  get toolNames(): readonly string[] {
    return this.#dir.names();
  }

  async search(input: Record<string, unknown> = {}): Promise<Native3Result> {
    this.#stats.searches += 1;
    const started = Date.now();
    const argsSha = argsSha256(input);
    const queryRaw = input.query;
    if (queryRaw !== undefined && typeof queryRaw !== 'string') {
      return this.#fail('search', 'param_error', 'query 必须是字符串（检索关键词；为空则列出全部工具名）。',
        { started, argsSha, issues: [{ path: 'query', message: '类型应为 string' }] });
    }
    const query = String(queryRaw ?? '').trim();
    if (input.limit !== undefined) {
      const limit = input.limit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
        return this.#fail('search', 'param_error', 'limit 必须是正整数（最多返回多少个工具名，默认 40，最大 200）。',
          { started, argsSha, issues: [{ path: 'limit', message: '类型应为 integer 且 > 0' }] });
      }
    }
    const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0
      ? Math.min(input.limit, 200)
      : 40;

    let hits: string[];
    if (query === '') {
      hits = [...this.#dir.names()];
    } else {
      const needle = query.toLowerCase();
      hits = this.#dir.names().filter((name) => name.toLowerCase().includes(needle));
      // 与评测臂一致：字面子串没命中且查询含空白时，按 token 取并集再试一次。
      if (hits.length === 0 && /\s/.test(query)) {
        const union = new Set<string>();
        for (const token of query.split(/\s+/).filter(Boolean)) {
          const part = token.toLowerCase();
          for (const name of this.#dir.names()) if (name.toLowerCase().includes(part)) union.add(name);
        }
        hits = [...union];
      }
    }
    hits = [...new Set(hits)].sort().slice(0, limit);

    const signatureLines: string[] = [];
    let signatureInlined = 0;
    let signatureBudgetHit = false;
    if (query !== '' && hits.length > 0) {
      const budgetEnd = started + this.#signatureBudgetMs;
      for (const hit of hits.slice(0, this.#signatureLimit)) {
        if (Date.now() > budgetEnd) { signatureBudgetHit = true; break; }
        const tool = this.#dir.get(hit);
        if (!tool) continue;
        signatureLines.push(`- ${inlineSignature(tool)}`);
        signatureInlined += 1;
      }
    }
    const hint = signatureLines.length > 0
      ? `\n必填参数与最小调用示例（前 ${signatureInlined} 个候选；其余用 help）：\n${signatureLines.join('\n')}`
      : '';
    const body = hits.length > 0
      ? `tools (${hits.length}): ${hits.join(', ')}${hint}\n如果上面已内联该工具的必填参数，直接 call，不要再用 help；只有参数复杂/不确定或参数校验报错时才 help。`
      : `没有匹配 "${query}" 的工具名。换更短的英文关键词（如 alphafold、gxa、uniprot、GO、expression），或传空 query 列出全部工具名。`;

    return this.#finish({
      kind: 'search',
      started,
      argsSha,
      body,
      isError: false,
      meta: {
        kind: 'search',
        query,
        hits,
        hit_count: hits.length,
        signature_inlined: signatureInlined,
        signature_budget_hit: signatureBudgetHit,
        error_class: null,
      },
    });
  }

  async help(input: Record<string, unknown> = {}): Promise<Native3Result> {
    this.#stats.helps += 1;
    const started = Date.now();
    const argsSha = argsSha256(input);
    const resolved = this.#dir.resolve(input.tool);
    if (!resolved.ok) {
      return this.#fail('help', 'policy_denied', resolved.message, { started, argsSha });
    }
    const body = renderHelpText(resolved.tool);
    return this.#finish({
      kind: 'help',
      started,
      argsSha,
      body,
      isError: false,
      meta: { kind: 'help', tool: resolved.tool.name, error_class: null },
    });
  }

  async call(
    input: Record<string, unknown> = {},
    options: { deadlineAt?: number; timeoutGuard?: TimeoutGuard; signal?: AbortSignal } = {},
  ): Promise<Native3Result> {
    this.#stats.calls += 1;
    const started = Date.now();
    const rawArguments = input.arguments;
    let inner: unknown = rawArguments;
    if (typeof inner === 'string') {
      try {
        inner = JSON.parse(inner);
      } catch {
        return this.#fail('call', 'param_error', 'arguments 必须是合法 JSON；无法解析字符串形态的参数。', {
          started, argsSha: argsSha256(input),
        });
      }
    }
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) {
      return this.#fail('call', 'param_error', 'arguments 必须是 JSON 对象（按 help 的 INPUT SCHEMA 构造）。', {
        started, argsSha: argsSha256(input),
      });
    }
    const argsSha = argsSha256(inner);

    const resolved = this.#dir.resolve(input.tool);
    if (!resolved.ok) {
      return this.#fail('call', 'policy_denied', resolved.message, { started, argsSha, tool: String(input.tool ?? '') });
    }
    const tool = resolved.tool;
    const callArgs = inner as Record<string, unknown>;
    const issues = validateArguments(tool.parameters, callArgs, { allowEmptyRequired: tool.allowEmptyRequired === true });
    if (issues.length > 0) {
      const message = issues.map((issue) => `${issue.path}: ${issue.message}`).join('；');
      return this.#fail('call', 'param_error', message, {
        started, argsSha, tool: tool.name, issues,
      });
    }

    const baseTimeout = resolveToolTimeout(tool.name, this.#policy);
    const guard = options.timeoutGuard ?? this.#defaultGuard;
    const guardState = guard.get(tool.name) ?? { consecutive: 0, total: 0 };
    if (this.#policy.maxConsecutiveTimeouts > 0 && guardState.consecutive >= this.#policy.maxConsecutiveTimeouts) {
      this.#stats.timeout_guards += 1;
      return this.#fail('call', 'timeout_guard',
        `工具 ${tool.name} 已连续 ${guardState.consecutive} 次超时；第 ${guardState.consecutive + 1} 次调用被硬围栏拒绝（上限 ${this.#policy.maxConsecutiveTimeouts} 次）。请改用其他工具，或基于已有证据如实说明/规范拒答。`,
        { started, argsSha, tool: tool.name, timeoutMs: baseTimeout.ms, timeoutLayer: baseTimeout.layer });
    }

    const effective = applyDeadline(baseTimeout, options.deadlineAt, started);
    if (effective.ms <= 0) {
      this.#stats.timeouts += 1;
      return this.#fail('call', 'timeout',
        `题面时间预算已耗尽，工具 ${tool.name} 本次未执行。请不要再调用工具；立即基于已有证据作答，若证据不足则规范拒答并说明原因。`,
        { started, argsSha, tool: tool.name, timeoutMs: 0, timeoutLayer: 'deadline' });
    }

    // 为 native3 外层尾注预留精确字节数，避免内层 finishResult 与外层 renderWithTail 发生二次截断导致内层出处被砍。
    const innerMaxBytes = this.#maxRenderBytes - this.#callTailBytes(tool.name);

    let outcome: HardTimeoutOutcome<ToolResult>;
    try {
      outcome = await runWithHardTimeout(async (timeoutSignal) => {
        const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
        return invokeTool(tool, callArgs, {
          signal,
          maxBytes: innerMaxBytes,
          spillDir: this.#spillDir,
        });
      }, effective.ms);
    } catch (error) {
      // 与评测臂一致：只有 timeout 会累计连续计数；其它错误（含上游 tool_error）
      // 说明这次调用确实执行到了工具层，应把连续超时计数清零。
      guard.set(tool.name, { consecutive: 0, total: guardState.total });
      const errorClass = classifyNative3Error(error);
      // invokeTool 的兜底校验（如 required 空串）与本地校验同义：返回 param_error 而不是 tool_error。
      return this.#fail('call', errorClass, formatNative3Error(error), { started, argsSha, tool: tool.name });
    }

    if (!outcome.ok) {
      this.#stats.timeouts += 1;
      const next = { consecutive: guardState.consecutive + 1, total: guardState.total + 1 };
      guard.set(tool.name, next);
      return this.#fail('call', 'timeout',
        `上游工具在 ${effective.ms}ms（${effective.layer} 层）硬超时内未返回，本次调用已终止。这不是参数错误；请勿对同一工具反复重试（连续超时 ${this.#policy.maxConsecutiveTimeouts} 次后会被围栏拒绝）。请改用更轻的替代工具，或基于已有证据如实说明失败类别/规范拒答。`,
        { started, argsSha, tool: tool.name, timeoutMs: effective.ms, timeoutLayer: effective.layer });
    }

    const value = outcome.value;
    guard.set(tool.name, { consecutive: 0, total: guardState.total });
    this.#stats.successes += 1;
    return this.#finish({
      kind: 'call',
      started,
      argsSha,
      body: value.text,
      isError: false,
      meta: {
        kind: 'call',
        tool: tool.name,
        error_class: null,
        timeout_ms: effective.ms,
        timeout_layer: effective.layer,
      },
      extra: { raw: { stdout: value.text, stderr: '' } },
    });
  }

  /** 关闭溯源写入器（当前实现无句柄；保留对称 API）。 */
  close(): void {
    // 无长连接/子进程需要回收；保留方法让调用方不必区分后端实现。
  }

  #finish(input: {
    kind: 'search' | 'help' | 'call';
    started: number;
    argsSha: string;
    body: string;
    isError: boolean;
    meta: Native3FinishMeta;
    extra?: { raw?: { stdout: string; stderr: string } };
  }): Native3Result {
    const bodySha = sha256Utf8(input.body);
    // 非法工具名可能任意长，不让错误回显挤掉溯源哈希。
    const tool = input.meta.tool;
    const tail = nativeTail(this.#releaseVersion, input.kind,
      input.isError && tool && !this.#dir.get(tool) ? undefined : tool, input.argsSha, bodySha);
    const rendered = renderWithTail(input.body, tail, this.#maxRenderBytes);
    const meta: Native3Meta = {
      ...input.meta,
      backend: 'native3-memory',
      release_version: this.#releaseVersion,
      args_sha256: input.argsSha,
      body_sha256: bodySha,
      body_bytes: Buffer.byteLength(input.body, 'utf8'),
      render_bytes: rendered.bytes,
      truncated: rendered.truncated,
      elapsed_ms: Date.now() - input.started,
      registry_tool_count: this.#dir.size,
      execution_path: 'in-memory',
      router_used: false,
      shell: false,
      fuse: false,
    };
    this.#record(meta, rendered.bytes);
    return {
      isError: input.isError,
      text: rendered.text,
      fullText: input.body,
      meta,
      ...(input.extra?.raw ? { raw: input.extra.raw } : {}),
    };
  }

  #fail(
    kind: 'search' | 'help' | 'call',
    errorClass: Native3ErrorClass,
    message: string,
    input: {
      started: number;
      argsSha: string;
      tool?: string;
      issues?: readonly SchemaIssue[];
      timeoutMs?: number;
      timeoutLayer?: TimeoutLayer;
    },
  ): Native3Result {
    if (errorClass === 'param_error') this.#stats.param_errors += 1;
    else if (errorClass === 'policy_denied') this.#stats.policy_denials += 1;
    else if (errorClass === 'tool_error') this.#stats.tool_errors += 1;
    const prefix = errorClass === 'param_error'
      ? '[mcpfs-param] '
      : errorClass === 'policy_denied'
        ? '[mcpfs-policy] '
        : errorClass === 'timeout' || errorClass === 'timeout_guard'
          ? `[mcpfs-${errorClass}] `
          : `[mcpfs-error] class=${errorClass} `;
    const body = `${prefix}${message}`;
    return this.#finish({
      kind,
      started: input.started,
      argsSha: input.argsSha,
      body,
      isError: true,
      meta: {
        kind,
        ...(input.tool === undefined ? {} : { tool: input.tool }),
        error_class: errorClass,
        ...(input.issues ? { issues: input.issues } : {}),
        ...(input.timeoutMs === undefined ? {} : { timeout_ms: input.timeoutMs }),
        ...(input.timeoutLayer === undefined ? {} : { timeout_layer: input.timeoutLayer }),
      },
    });
  }

  #record(meta: Native3Meta, renderedBytes: number): void {
    const sink = this.#sink;
    if (!sink) return;
    sink.write({
      at: this.#now().toISOString(),
      kind: meta.kind,
      release_version: this.#releaseVersion,
      backend: 'native3-memory',
      ...(meta.tool === undefined ? {} : { tool: meta.tool }),
      ...(meta.query === undefined ? {} : { query: meta.query }),
      args_sha256: meta.args_sha256,
      body_sha256: meta.body_sha256,
      body_bytes: meta.body_bytes,
      rendered_bytes: renderedBytes,
      truncated: meta.truncated,
      is_error: meta.error_class !== null,
      error_class: meta.error_class,
      elapsed_ms: meta.elapsed_ms,
      timeout_ms: meta.timeout_ms ?? null,
      timeout_layer: meta.timeout_layer ?? null,
      registry_tool_count: meta.registry_tool_count,
      router_used: false,
      shell: false,
      fuse: false,
    });
  }
}

/**
 * 把业务工具异常归类成评测臂的错误类别。
 * `InvalidArgumentError` 是本地参数校验失败（与 `PARAM_ERROR` 同义），
 * 其余异常一律 `tool_error`（上游/实现问题，不是参数问题）。
 */
export function classifyNative3Error(error: unknown): Native3ErrorClass {
  if (error instanceof InvalidArgumentError) return 'param_error';
  return 'tool_error';
}

/** 供 toolset 层把异常转成统一文本。 */
export function formatNative3Error(error: unknown): string {
  return describeError(error);
}
