/**
 * 原生 3 工具视图：只有三个元工具，名字与参数 schema 与 `mcpfs-v2` 评测臂一致。
 *
 * 为什么做成 `Toolset` 而不是注册表里的工具：
 *   - 注册表的语义是「源工具 + 元工具」全集（当前 117 个），seal 后不可变；
 *   - 原生 3 工具模式是**启动期模式**，要求 `tools/list` 只回三条，而不是在 117 条上
 *     再挂三个入口。用 `Toolset` 适配器把「模型看到什么」与「注册表里有什么」解耦，
 *     DSH 插件注册与单测共用同一个视图，不再各自拼一份。
 *
 * 三个工具返回的是 `ToolResult`：正文已按 4 KB 预算渲染，错误类别在正文里，
 * 同时设置 `isError`（插件适配层据此抛错）。
 */

import type { JsonSchema, ToolDefinition, ToolResult } from '../core/types.js';

import type { Native3Backend, Native3Result } from './backend.js';
import { NATIVE3_TOOL_NAMES } from './backend.js';

/** 插件注册与单测共同消费的三工具视图。 */
export interface Native3Toolset {
  listTools(): ToolDefinition[];
  getTool(name: string): ToolDefinition | undefined;
}

const OBJECT_SCHEMA: JsonSchema = { type: 'object' };

function baseMeta(result: Native3Result, request: string): ToolResult['meta'] {
  return {
    sourceId: 'native3',
    request,
    url: '',
    status: result.isError ? 400 : 200,
    durationMs: result.meta.elapsed_ms,
    at: new Date().toISOString(),
  };
}

function toToolResult(result: Native3Result, request: string): ToolResult {
  return {
    text: result.text,
    ...(result.isError ? { isError: true } : {}),
    ...(result.raw ? { raw: result.raw } : {}),
    meta: baseMeta(result, request),
  };
}

/**
 * 构造三个元工具的 `Toolset`。
 *
 * 参数 schema 必须与评测臂逐字对齐：`search.query` 必填、`help.tool`
 * 必填、`call` 的 `tool` + `arguments` 必填，且都禁止未知参数。
 * 这层校验由核心 `validateArgs` 负责（缺参/未知参数在进入后端前就被拦下），
 * 后端再做一次值类型/枚举校验。
 */
export function createNative3Toolset(backend: Native3Backend): Native3Toolset {
  const tools: ToolDefinition[] = [
    {
      name: 'search',
      // 契约：空 query 表示列出全部工具名；required 仍拦住完全省略 query 的调用。
      allowEmptyRequired: true,
      description: '在只读虚拟目录中按字面子串检索真实工具名（返回名字与必填参数签名，不返回全部工具定义）。query 用英文工具名/数据源关键词，如 alphafold、gxa、europepmc、uniprot；为空时列出目录中的全部工具名。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词（大小写不敏感的字面子串）；为空则列出全部工具名。' },
          limit: { type: 'integer', description: '最多返回多少个名字，默认 40，最大 200。' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      async run(args) {
        return toToolResult(await backend.search(args), 'search');
      },
    },
    {
      name: 'help',
      description: '读取虚拟目录中某个工具的完整 INPUT SCHEMA（参数名、类型、必填、默认值、枚举）。调用工具前先用它确认参数；search 已内联必填参数时可跳过。',
      parameters: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: 'search 返回的工具名（可带 tools/ 前缀）。' },
        },
        required: ['tool'],
        additionalProperties: false,
      },
      async run(args) {
        return toToolResult(await backend.help(args), 'help');
      },
    },
    {
      name: 'call',
      description: '通过只读虚拟目录调用一个已注册工具。arguments 必须是 help 的 INPUT SCHEMA 对应的 JSON 对象；工具不存在、参数不合法或超时都会返回结构化错误（param_error / policy_denied / timeout / timeout_guard / tool_error）。',
      parameters: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: '工具名（可带 tools/ 前缀）。' },
          arguments: { ...OBJECT_SCHEMA, description: '按 INPUT SCHEMA 构造的 JSON 参数对象。' },
        },
        required: ['tool', 'arguments'],
        additionalProperties: false,
      },
      async run(args) {
        return toToolResult(await backend.call(args), 'call');
      },
    },
  ];

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    listTools: () => [...tools],
    getTool: (name: string) => byName.get(name),
  };
}

/** 供测试/文档断言：对外暴露的工具名清单。 */
export const NATIVE3_EXPOSED_TOOL_NAMES: readonly string[] = NATIVE3_TOOL_NAMES;
