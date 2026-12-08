/**
 * 本地 JSON Schema 校验（原生 3 工具的 `param_error` 来源）。
 *
 * 评测臂的做法是「把 JSON 参数交给工具自己的 argparse/--help 实现」，非法参数由
 * 子进程以非零退出码报告，再由分类器归到 `param_error`。原生后端没有子进程可依赖，
 * 所以必须在调用业务工具**之前**用同一份 `ToolDefinition.parameters`（纯 JSON Schema）
 * 本地拦截：
 *
 *   - 缺失必填参数（`required`）；
 *   - 未知参数（`additionalProperties: false`）；
 *   - 值类型不符（string / number / integer / boolean / array / object / null）；
 *   - 枚举越界（`enum`）、数值越界（`minimum` / `maximum`）、数组长度越界。
 *
 * 只覆盖本仓库实际用到的 JSON Schema 子集（见 `src/core/types.ts` 的 `JsonSchema`），
 * 不追求 JSON Schema 全规范：多引一层语义就多一处和契约漂移的机会。
 *
 * 校验**不抛异常**：返回问题清单，由调用方渲染成模型可见的 `param_error` 文本，
 * 这样三条路径（MCP / DSH / 单测直调）拿到的是同一份说明。
 */

import type { JsonSchema } from '../core/types.js';

export interface SchemaIssue {
  /** 出问题的参数路径，如 `limit`、`ids[2]`；顶层对象本身用 `$`。 */
  readonly path: string;
  readonly message: string;
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 单值校验：类型、枚举、数值/数组边界；对象/数组递归到子 schema。 */
function checkValue(schema: JsonSchema, value: unknown, path: string, issues: SchemaIssue[]): void {
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => candidate === value)) {
    issues.push({ path, message: `取值 ${JSON.stringify(value)} 不在允许集合 ${JSON.stringify(schema.enum)} 内` });
  }

  const declared = schema.type;
  if (declared) {
    const actual = typeName(value);
    const matches = (() => {
      switch (declared) {
        case 'string': return typeof value === 'string';
        case 'number': return typeof value === 'number' && Number.isFinite(value);
        case 'integer': return typeof value === 'number' && Number.isInteger(value);
        case 'boolean': return typeof value === 'boolean';
        case 'array': return Array.isArray(value);
        case 'object': return isPlainObject(value);
        case 'null': return value === null;
        default: return true;
      }
    })();
    if (!matches) {
      issues.push({ path, message: `类型应为 ${declared}，收到 ${actual}` });
      // 类型都不对时继续做数值/元素校验没有意义，直接返回。
      return;
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      issues.push({ path, message: `必须 ≥ ${schema.minimum}，收到 ${value}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      issues.push({ path, message: `必须 ≤ ${schema.maximum}，收到 ${value}` });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      issues.push({ path, message: `至少 ${schema.minItems} 项，收到 ${value.length} 项` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      issues.push({ path, message: `最多 ${schema.maxItems} 项，收到 ${value.length} 项` });
    }
    const itemSchema = schema.items;
    if (itemSchema) {
      value.forEach((item, index) => checkValue(itemSchema, item, `${path}[${index}]`, issues));
    }
  }

  if (isPlainObject(value) && schema.properties) {
    for (const [key, childSchema] of Object.entries(schema.properties)) {
      const child = value[key];
      if (child === undefined) continue;
      checkValue(childSchema, child, path === '$' ? key : `${path}.${key}`, issues);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in schema.properties)) {
          issues.push({
            path: path === '$' ? key : `${path}.${key}`,
            message: `未知参数；本工具接受的参数：${Object.keys(schema.properties).join(', ') || '(无)'}`,
          });
        }
      }
    }
  }
}

/**
 * 校验一个参数对象。`args` 必须是普通 JSON 对象（数组/null 由调用方先拒绝）。
 */
export interface ValidateOptions {
  /** 必填参数是否允许空串；与 `ToolDefinition.allowEmptyRequired` 同义。 */
  readonly allowEmptyRequired?: boolean;
}

export function validateArguments(
  schema: JsonSchema,
  args: Record<string, unknown>,
  options: ValidateOptions = {},
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (schema.type !== 'object') {
    issues.push({ path: '$', message: `工具参数 schema 的 type 必须是 object（收到 ${String(schema.type)}）` });
    return issues;
  }
  const properties = schema.properties ?? {};

  for (const required of schema.required ?? []) {
    const present = Object.prototype.hasOwnProperty.call(args, required) && args[required] !== undefined;
    // 与 core/invoke.ts 的 validateArgs 保持一致：空串默认视为「没给」；
    // 显式 allowEmptyRequired 的工具（如 search.query）放行空串。
    const empty = present && args[required] === '' && options.allowEmptyRequired !== true;
    if (!present || empty) {
      issues.push({ path: required, message: `缺少必填参数 ${required}` });
    }
  }

  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const childSchema = properties[key];
    if (!childSchema) {
      if (schema.additionalProperties === false) {
        issues.push({
          path: key,
          message: `未知参数；本工具接受的参数：${Object.keys(properties).join(', ') || '(无)'}`,
        });
      }
      continue;
    }
    checkValue(childSchema, value, key, issues);
  }
  return issues;
}
