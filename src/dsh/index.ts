/**
 * DSH 插件出口 —— **统一插件版**（0.3.1）。
 *
 * 一个 npm 包 = 一个 dsh 插件 = 全部能力：
 *   - 插件进程内直接注册工具（`inject = ['tools']`），不再有远程 MCP / HTTP 服务；
 *   - 默认内核 `static3`：注册 `search` / `help` / `call` 三个元工具，覆盖注册表全部工具；
 *   - `PLANTOMICS_TOOL_MODE=default` / `--mode default` 退回旧口径：进程内注册 117 个工具。
 *
 * 三个元工具的参数 schema、4 KB 正文预算、错误分类、溯源都复用 `src/native3/**`，
 * 本文件只做「native3 Toolset → DSH tool」的适配，不复制定义。
 */

import { PlantOmicsError, describeError } from '../core/errors.js';
import { invokeTool } from '../core/invoke.js';
import type { ToolRegistry } from '../core/registry.js';
import { resolveMaxBytes } from '../core/render-budget.js';
import { resolveSpillRoot } from '../core/spill.js';
import type { ToolDefinition as CoreToolDefinition, ToolResult } from '../core/types.js';
import { createNative3Runtime, readNative3Options, readRenderOptions, readToolMode, TOOL_MODE_ENV, type ToolMode } from '../native3/config.js';
import type { TimeoutPolicy } from '../native3/timeout.js';
import { registry as defaultRegistry } from '../sources/index.js';

const DSH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
} as const;

/** 插件 config：启停、日志、内核模式、超时表，以及可选输出预算与落盘目录。 */
export interface PlantOmicsPluginConfig {
  /** 关掉插件而不必卸载它 */
  enabled?: boolean;
  /** 打开后往 dsh 日志写装配信息，排查「工具没出现」时用 */
  debug?: boolean;
  /** 内核模式；缺省走 `readToolMode()`（env / argv，最终默认 static3）。 */
  toolMode?: ToolMode;
  /** 覆盖 native3 分层超时表；未给的项继续用 env / 默认值。 */
  timeouts?: Partial<TimeoutPolicy>;
  /** 覆盖输出渲染字节上限（UTF-8，默认 4096，上限 65536）；同时透传到工具层。 */
  maxRenderBytes?: number;
  /** 覆盖大结果落盘根目录（缺省走 `PLANTOMICS_SPILL_DIR` 或 `~/.cache/plantomics/results`）。 */
  spillDir?: string;
}

interface ToolService {
  register(definition: unknown): unknown;
}

interface ServiceScope {
  tools?: ToolService;
  get?: (name: string) => unknown;
}

interface PluginContext {
  tools?: ToolService;
  inject?: (names: string[], callback: (scope: ServiceScope) => void) => void;
  logger?: {
    info?: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
  };
}

export const name = 'plant-omics';
export const inject: string[] = ['tools'];

function resolveToolMode(config: PlantOmicsPluginConfig): ToolMode {
  if (config.toolMode !== undefined) {
    return readToolMode({ env: { ...process.env, [TOOL_MODE_ENV]: config.toolMode }, argv: [] });
  }
  return readToolMode();
}

interface DshInvokeDefaults {
  readonly maxBytes?: number;
  readonly spillDir?: string;
}

function toDshTool(tool: CoreToolDefinition, defaults: DshInvokeDefaults = {}) {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    output: {
      schema: DSH_OUTPUT_SCHEMA,
      render: (_args: unknown, value: unknown): Array<{ type: 'text'; text: string }> => {
        const text = (value as { text?: unknown } | null)?.text;
        return [{ type: 'text', text: typeof text === 'string' ? text : '' }];
      },
    },
    async execute(args: Record<string, unknown>, exec?: { signal?: AbortSignal }) {
      let result: ToolResult;
      try {
        result = await invokeTool(tool, args ?? {}, {
          signal: exec?.signal,
          ...(defaults.maxBytes === undefined ? {} : { maxBytes: defaults.maxBytes }),
          ...(defaults.spillDir === undefined ? {} : { spillDir: defaults.spillDir }),
        });
      } catch (error) {
        throw new Error(`${tool.name} 调用失败：${describeError(error)}`);
      }
      // native3 把 timeout / policy_denied / param_error 等分类写进正文；抛出去让宿主标红，
      // 同时保留同一段人话，避免模型把错误当成功结果继续推断。
      if (result.isError) throw new Error(result.text);
      return { text: result.text };
    },
  };
}

function registerAll(
  service: ToolService,
  tools: readonly CoreToolDefinition[],
  log: (...args: unknown[]) => void,
  defaults: DshInvokeDefaults = {},
): void {
  const failed: string[] = [];
  let ok = 0;
  for (const tool of tools) {
    try {
      service.register(toDshTool(tool, defaults));
      ok += 1;
    } catch (error) {
      failed.push(`${tool.name}: ${describeError(error)}`);
    }
  }
  log(`已注册 ${ok}/${tools.length} 个工具`);
  if (failed.length === 0) return;

  const detail = `有 ${failed.length}/${tools.length} 个工具注册失败，插件不做静默降级：\n${failed.join('\n')}`;
  if (ok === 0) throw new PlantOmicsError(detail);
}

export function apply(
  ctx: PluginContext,
  rawConfig: PlantOmicsPluginConfig = {},
  registry: ToolRegistry = defaultRegistry,
): void {
  const config: PlantOmicsPluginConfig = { enabled: true, debug: false, ...rawConfig };
  const log = (...args: unknown[]): void => {
    if (config.debug) ctx.logger?.info?.('[plant-omics]', ...args);
  };

  if (!config.enabled) {
    log('配置为 enabled=false，跳过装配');
    return;
  }

  const toolMode = resolveToolMode(config);
  let tools: CoreToolDefinition[];
  let invokeDefaults: DshInvokeDefaults = {};
  if (toolMode === 'static3') {
    const envOptions = readNative3Options(process.env, config);
    const runtime = createNative3Runtime(registry, {
      ...envOptions,
      ...(config.timeouts === undefined
        ? {}
        : { timeoutPolicy: { ...envOptions.timeoutPolicy, ...config.timeouts } }),
    });
    tools = runtime.toolset.listTools();
  } else {
    const { maxRenderBytes, spillDir } = readRenderOptions(process.env, config);
    tools = registry.listTools();
    invokeDefaults = { maxBytes: resolveMaxBytes(maxRenderBytes), spillDir: resolveSpillRoot(spillDir) };
  }

  if (tools.length === 0) {
    throw new PlantOmicsError('[plant-omics] 没有可注册的工具：注册表为空或工具模式配置有误');
  }

  const registerOn = (service: ToolService): void => {
    registerAll(service, tools, log, invokeDefaults);
    log(`内核 ${toolMode}：进程内注册 ${tools.length} 个工具（无 MCP、无 HTTP）`);
  };

  // 新契约：inject=['tools'] 由宿主在 apply 前注入，ctx.tools 可直接用。
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    registerOn(ctx.tools);
    return;
  }

  // 兼容旧宿主：apply 早于 tools 服务挂载时，用 ctx.inject 等它就绪。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      const service = (scope?.tools ?? scope?.get?.('tools')) as ToolService | undefined;
      if (!service) {
        throw new PlantOmicsError('[plant-omics] tools 服务已就绪但取不到，工具未注册');
      }
      registerOn(service);
    });
    return;
  }

  throw new PlantOmicsError('[plant-omics] 宿主没有 tools 服务，也没有 ctx.inject，工具无法注册');
}

export default { name, inject, apply };
