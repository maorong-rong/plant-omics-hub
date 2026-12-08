/**
 * 原生 3 工具后端（无 FUSE / 无子进程 / 跨平台）的公开入口。
 *
 * 两个出口（MCP stdio / HTTP 服务）只需要：
 *   `readToolMode()` 判断是否启用 → `createNative3Runtime(registry)` 得到 3 工具视图。
 *
 * 本模块不 import `src/sources/index.ts`：注册表由调用方注入，避免 CLI 与源装配
 * 之间出现初始化顺序问题，也让单测能用假注册表覆盖同一套逻辑。
 */

export {
  Native3Backend,
  NATIVE3_TOOL_NAMES,
  classifyNative3Error,
  formatNative3Error,
  inlineSignature,
  renderHelpText,
  type Native3BackendOptions,
  type Native3ErrorClass,
  type Native3Info,
  type Native3Meta,
  type Native3Result,
  type Native3Stats,
} from './backend.js';
export {
  createNative3Runtime,
  defaultReleaseVersion,
  NATIVE3_ENV,
  parseToolTimeoutMap,
  readNative3Options,
  readToolMode,
  TOOL_MODE_ENV,
  TOOL_MODE_FLAG,
  type Native3EnvOptions,
  type Native3Runtime,
  type ToolMode,
  type ToolModeInput,
} from './config.js';
export { argsSha256, sha256Utf8, stableJson, type ProvenanceRecord } from './provenance.js';
export { renderWithinBudget, renderWithTail, TRUNCATION_MARKER } from './render.js';
export { validateArguments, type SchemaIssue } from './schema.js';
export {
  createTimeoutGuard,
  NATIVE3_TIMEOUT_DEFAULTS,
  resolveToolTimeout,
  runWithHardTimeout,
  type TimeoutGuard,
  type TimeoutLayer,
  type TimeoutPolicy,
} from './timeout.js';
export { createNative3Toolset, NATIVE3_EXPOSED_TOOL_NAMES, type Native3Toolset } from './toolset.js';
export { virtualToolPath, VIRTUAL_TOOLS_DIR, VirtualToolDirectory, type ResolveToolResult } from './vfs.js';
