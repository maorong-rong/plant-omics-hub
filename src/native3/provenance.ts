/**
 * 溯源落盘：每次 search / help / call 写一行 JSONL。
 *
 * 为什么必须是落盘而不是只放在返回体里：模型上下文会被压缩/丢弃，而「这条结论
 * 是哪次调用、哪个版本、哪份参数拿到的」必须能事后复核。评测臂的做法是把
 * `args_sha256` / `stdout_sha256` / `stdout_bytes` 写进 run 记录；原生后端没有
 * 外部进程，等价物就是这里的进程内记录。
 *
 * 硬约束（单测逐条钉住）：
 *   - 每条记录都带 **release version**（服务端版本串，含 `svc.N`）与
 *     **SHA-256**（参数规范化 JSON、业务工具原始文本）；
 *   - 路径一律用 `node:path`，目录不存在时自动创建（`mkdir -p` 语义）；
 *   - 写入是旁路：磁盘满/权限错只累计错误计数，绝不让业务调用失败；
 *   - 文件权限 0600：调用参数可能含用户查询，按私有文件处理。
 */

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export type ProvenanceKind = 'search' | 'help' | 'call';

export interface ProvenanceRecord {
  readonly at: string;
  readonly kind: ProvenanceKind;
  readonly release_version: string;
  readonly backend: 'native3-memory';
  readonly tool?: string;
  readonly query?: string;
  readonly args_sha256: string;
  readonly body_sha256: string;
  readonly body_bytes: number;
  readonly rendered_bytes: number;
  readonly truncated: boolean;
  readonly is_error: boolean;
  readonly error_class?: string | null;
  readonly elapsed_ms: number;
  readonly timeout_ms?: number | null;
  readonly timeout_layer?: string | null;
  readonly registry_tool_count: number;
  readonly router_used: false;
  readonly shell: false;
  readonly fuse: false;
}

export interface ProvenanceSink {
  /** 绝对路径（已 `path.resolve`），写进 info 供复核。 */
  readonly file: string;
  /** 已成功追加的记录数。 */
  readonly written: { value: number };
  /** 写失败次数（旁路失败，不抛）。 */
  readonly errors: { value: number };
  write(record: ProvenanceRecord): void;
}

/** UTF-8 文本的 SHA-256（小写 hex）。 */
export function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 规范化 JSON：对象键递归排序，保证「同样的参数对象」永远得到同一个 SHA-256。
 * 不排序时 `{a,b}` 与 `{b,a}` 哈希不同，溯源会误报成两次不同调用。
 */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(',')}}`;
}

/** 参数对象的 SHA-256（规范化 JSON 的 UTF-8 哈希）。 */
export function argsSha256(args: unknown): string {
  return sha256Utf8(stableJson(args));
}

/**
 * 创建溯源写入器。返回 `undefined` 表示未配置（默认关闭）。
 * 目录在创建时一次性建好；后续写入失败不让调用失败。
 */
export function createProvenanceSink(file: string | undefined): ProvenanceSink | undefined {
  const trimmed = (file ?? '').trim();
  if (trimmed === '') return undefined;
  const resolved = path.resolve(trimmed);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const written = { value: 0 };
  const errors = { value: 0 };
  return {
    file: resolved,
    written,
    errors,
    write(record: ProvenanceRecord): void {
      try {
        appendFileSync(resolved, `${JSON.stringify(record)}\n`, { mode: 0o600 });
        written.value += 1;
      } catch {
        errors.value += 1;
      }
    },
  };
}
