/**
 * 原生 3 工具模式的启动配置。
 *
 * 默认内核：`static3`（Catalogue-Indexed 三工具，纯 Node、无 FUSE / 无子进程）。
 * 显式 `PLANTOMICS_TOOL_MODE=default` 或 CLI `--mode default` 可退回旧的 117 工具全量面。
 * 拼错的值直接抛错，而不是悄悄回落——静默回落会让人以为“已经切过去了”，排查时证据全无。
 *
 * 其余环境变量沿用评测臂（`mcpfs-v2`）的语义，只是前缀改成 `PLANTOMICS_NATIVE3_`：
 * 分层超时、慢工具模式、逐工具覆盖、连续超时围栏、渲染预算、签名内联上限、溯源文件。
 * 上限类参数一律要求正整数；非法值抛错，理由同上。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PACKAGE_VERSION } from '../core/package-version.js';
import { MAX_RENDER_BYTES_CAP } from '../core/render-budget.js';
import { readBuildRev, serviceVersion } from '../core/service-version.js';
import { SPILL_DIR_ENV } from '../core/spill.js';

import { Native3Backend, type Native3BackendOptions } from './backend.js';
import { createNative3Toolset, type Native3Toolset } from './toolset.js';
import type { TimeoutPolicy } from './timeout.js';

export const TOOL_MODE_ENV = 'PLANTOMICS_TOOL_MODE';
export const TOOL_MODE_FLAG = '--mode';

export type ToolMode = 'default' | 'static3';

const MODE_VALUES: readonly ToolMode[] = ['default', 'static3'];

export interface ToolModeInput {
  readonly env?: NodeJS.ProcessEnv;
  readonly argv?: readonly string[];
}

function parseModeValue(raw: string, origin: string): ToolMode {
  const value = raw.trim().toLowerCase();
  if ((MODE_VALUES as readonly string[]).includes(value)) return value as ToolMode;
  throw new Error(`${origin}=${JSON.stringify(raw)} 不是受支持的工具模式（可选：${MODE_VALUES.join(' / ')}）`);
}

/**
 * 解析启动模式。优先级：CLI flag > 环境变量 > 默认（`static3`）。
 *
 * `--mode static3` 与 `--mode=static3` 都接受；重复出现时以最后一次为准
 * （与常见 CLI 习惯一致），非法值立即抛错。插件入口与单测共用本函数，
 * 默认判定只有这一处真源。
 */
export function readToolMode(input: ToolModeInput = {}): ToolMode {
  const env = input.env ?? process.env;
  const argv = input.argv ?? process.argv.slice(2);

  let flagMode: ToolMode | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === TOOL_MODE_FLAG) {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${TOOL_MODE_FLAG} 缺少取值（可选：${MODE_VALUES.join(' / ')}）`);
      flagMode = parseModeValue(next, TOOL_MODE_FLAG);
      index += 1;
      continue;
    }
    if (arg.startsWith(`${TOOL_MODE_FLAG}=`)) {
      flagMode = parseModeValue(arg.slice(TOOL_MODE_FLAG.length + 1), TOOL_MODE_FLAG);
    }
  }
  if (flagMode !== undefined) return flagMode;

  const envRaw = env[TOOL_MODE_ENV];
  if (envRaw === undefined || envRaw.trim() === '') return 'static3';
  return parseModeValue(envRaw, TOOL_MODE_ENV);
}

export const NATIVE3_ENV = Object.freeze({
  callTimeoutMs: 'PLANTOMICS_NATIVE3_CALL_TIMEOUT_MS',
  slowCallTimeoutMs: 'PLANTOMICS_NATIVE3_SLOW_CALL_TIMEOUT_MS',
  slowTools: 'PLANTOMICS_NATIVE3_SLOW_TOOLS',
  toolTimeouts: 'PLANTOMICS_NATIVE3_TOOL_TIMEOUTS',
  maxConsecutiveTimeouts: 'PLANTOMICS_NATIVE3_MAX_CONSECUTIVE_TIMEOUTS',
  provenance: 'PLANTOMICS_NATIVE3_PROVENANCE',
  renderBytes: 'PLANTOMICS_NATIVE3_RENDER_BYTES',
  spillDir: SPILL_DIR_ENV,
  signatureLimit: 'PLANTOMICS_NATIVE3_SIGNATURE_LIMIT',
  signatureBudgetMs: 'PLANTOMICS_NATIVE3_SIGNATURE_BUDGET_MS',
});

function readPositiveInteger(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) throw new Error(`${name}=${JSON.stringify(raw)} 必须是正整数`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name}=${JSON.stringify(raw)} 必须是正整数（收到 ${value}）`);
  return value;
}

function readNonNegativeInteger(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) throw new Error(`${name}=${JSON.stringify(raw)} 必须是非负整数`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name}=${JSON.stringify(raw)} 必须是非负整数（收到 ${value}）`);
  return value;
}

/** 解析逐工具超时覆盖：JSON 对象（工具名 → 毫秒）。 */
export function parseToolTimeoutMap(raw: string | undefined, origin: string): Record<string, number> {
  if (raw === undefined || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${origin} 必须是 JSON 对象（工具名 → 毫秒），收到 ${JSON.stringify(raw)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${origin} 必须是 JSON 对象（工具名 → 毫秒）`);
  }
  const out: Record<string, number> = {};
  for (const [tool, value] of Object.entries(parsed as Record<string, unknown>)) {
    const ms = Number(value);
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error(`${origin}.${tool} 必须是正整数毫秒（收到 ${JSON.stringify(value)}）`);
    out[tool] = ms;
  }
  return out;
}

export interface Native3EnvOptions {
  readonly timeoutPolicy: Partial<TimeoutPolicy>;
  readonly provenanceFile?: string;
  readonly maxRenderBytes?: number;
  readonly spillDir?: string;
  readonly signatureLimit?: number;
  readonly signatureBudgetMs?: number;
}

type RenderOptions = Pick<Native3EnvOptions, 'maxRenderBytes' | 'spillDir'>;

/** default 只读取两种模式共用的配置。显式值优先，忽略已覆盖的环境项。 */
export function readRenderOptions(env: NodeJS.ProcessEnv, overrides: RenderOptions = {}): RenderOptions {
  const maxRenderBytes = overrides.maxRenderBytes ?? readPositiveInteger(env, NATIVE3_ENV.renderBytes);
  if (maxRenderBytes !== undefined && maxRenderBytes > MAX_RENDER_BYTES_CAP) {
    throw new Error(`${NATIVE3_ENV.renderBytes}=${maxRenderBytes} 超过硬封顶 ${MAX_RENDER_BYTES_CAP}（64 KB）`);
  }
  const spillRaw = overrides.spillDir?.trim() || env[NATIVE3_ENV.spillDir];
  const spillDir = spillRaw === undefined || spillRaw.trim() === '' ? undefined : spillRaw.trim();
  return {
    ...(maxRenderBytes === undefined ? {} : { maxRenderBytes }),
    ...(spillDir === undefined ? {} : { spillDir }),
  };
}

/** 从环境变量读原生 3 后端的可调护栏；未设置的项交给后端默认值。 */
export function readNative3Options(env: NodeJS.ProcessEnv = process.env, overrides: RenderOptions = {}): Native3EnvOptions {
  const callTimeoutMs = readPositiveInteger(env, NATIVE3_ENV.callTimeoutMs);
  const slowCallTimeoutMs = readPositiveInteger(env, NATIVE3_ENV.slowCallTimeoutMs);
  const maxConsecutiveTimeouts = readNonNegativeInteger(env, NATIVE3_ENV.maxConsecutiveTimeouts);
  const slowRaw = env[NATIVE3_ENV.slowTools];
  const slowToolPatterns = slowRaw === undefined || slowRaw.trim() === ''
    ? undefined
    : slowRaw.split(',').map((item) => item.trim()).filter(Boolean);
  const toolTimeoutMs = parseToolTimeoutMap(env[NATIVE3_ENV.toolTimeouts], NATIVE3_ENV.toolTimeouts);
  const provenanceRaw = env[NATIVE3_ENV.provenance];
  const provenanceFile = provenanceRaw === undefined || provenanceRaw.trim() === '' ? undefined : provenanceRaw.trim();
  const signatureLimit = readPositiveInteger(env, NATIVE3_ENV.signatureLimit);
  const signatureBudgetMs = readPositiveInteger(env, NATIVE3_ENV.signatureBudgetMs);

  return {
    timeoutPolicy: {
      ...(callTimeoutMs === undefined ? {} : { callTimeoutMs }),
      ...(slowCallTimeoutMs === undefined ? {} : { slowCallTimeoutMs }),
      ...(slowToolPatterns === undefined ? {} : { slowToolPatterns }),
      ...(Object.keys(toolTimeoutMs).length === 0 ? {} : { toolTimeoutMs }),
      ...(maxConsecutiveTimeouts === undefined ? {} : { maxConsecutiveTimeouts }),
    },
    ...(provenanceFile === undefined ? {} : { provenanceFile }),
    ...readRenderOptions(env, overrides),
    ...(signatureLimit === undefined ? {} : { signatureLimit }),
    ...(signatureBudgetMs === undefined ? {} : { signatureBudgetMs }),
  };
}

/** 默认 release version：包版本 + `svc.N`（构建产物里能读到 sha 时一并带上）。 */
export function defaultReleaseVersion(): string {
  const buildInfo = fileURLToPath(new URL('../core/build-info.json', import.meta.url));
  const rev = readBuildRev((file) => readFileSync(file, 'utf8'), buildInfo);
  return serviceVersion(PACKAGE_VERSION, rev);
}

export interface Native3Runtime {
  readonly backend: Native3Backend;
  readonly toolset: Native3Toolset;
}

/** 从任意只读工具集装配「后端 + 3 工具视图」。CLI / 测试共用这一条路径。 */
export function createNative3Runtime(
  toolset: Native3BackendOptions['toolset'],
  options: Omit<Native3BackendOptions, 'toolset'> = {},
): Native3Runtime {
  const backend = new Native3Backend({
    toolset,
    version: options.version ?? defaultReleaseVersion(),
    ...(options.timeoutPolicy === undefined ? {} : { timeoutPolicy: options.timeoutPolicy }),
    ...(options.maxRenderBytes === undefined ? {} : { maxRenderBytes: options.maxRenderBytes }),
    ...(options.spillDir === undefined ? {} : { spillDir: options.spillDir }),
    ...(options.signatureLimit === undefined ? {} : { signatureLimit: options.signatureLimit }),
    ...(options.signatureBudgetMs === undefined ? {} : { signatureBudgetMs: options.signatureBudgetMs }),
    ...(options.provenanceFile === undefined ? {} : { provenanceFile: options.provenanceFile }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { backend, toolset: createNative3Toolset(backend) };
}
