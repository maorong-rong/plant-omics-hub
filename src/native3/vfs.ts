/**
 * 内存虚拟目录：原生 3 工具后端的「挂载点」。
 *
 * 为什么要虚拟目录而不复用挂载点：`mcpfs-v2` 评测臂把工具暴露成
 * `<mount>/tools/<name>` + `<mount>/search`，靠 FUSE 实现；FUSE 在 Windows 与
 * 默认 macOS 上不可用，而且每次 search/help/call 都要拉起外部进程。
 * 本模块把同一套「目录 + 名字 + schema」语义放进进程内的只读映射：
 *
 *   - 目录是**创建时冻结**的：注册表本身 seal 之后不可变，虚拟目录也不做热更新；
 *   - 路径只是名字的稳定前缀，**不做文件系统 I/O**；真实文件路径（溯源落盘）
 *     一律走 `node:path` 的平台实现，见 `provenance.ts`；
 *   - 工具名只允许标识符字符，杜绝 `..`、分隔符、绝对路径等越界写法。
 *
 * 这里用 `node:path` 的 POSIX 视图表达**虚拟路径**（与网络侧工具 URI 的写法一致），
 * 但不用它拼任何真实文件系统路径；Windows 上真实路径由 `path` 默认实现处理。
 */

import { posix as posixPath } from 'node:path';

import type { ToolDefinition } from '../core/types.js';

/** 虚拟工具目录的固定段名；对外路径形如 `tools/<tool>`。 */
export const VIRTUAL_TOOLS_DIR = 'tools';

/** 与评测臂一致的工具名允许集：字母数字下划线开头，可含点、冒号、连字符。 */
const TOOL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

export type ResolveToolResult =
  | { readonly ok: true; readonly tool: ToolDefinition }
  | { readonly ok: false; readonly message: string };

/**
 * 只读虚拟工具目录。
 *
 * 构造后不再变化：`list()` 的顺序固定（按名字排序），`resolve()` 的结果可重复。
 */
export class VirtualToolDirectory {
  readonly #byName: ReadonlyMap<string, ToolDefinition>;
  readonly #names: readonly string[];

  constructor(tools: readonly ToolDefinition[]) {
    const byName = new Map<string, ToolDefinition>();
    for (const tool of tools) {
      if (!TOOL_NAME_RE.test(tool.name)) {
        throw new Error(`原生 3 工具后端拒绝非法工具名：${JSON.stringify(tool.name)}`);
      }
      if (byName.has(tool.name)) {
        throw new Error(`原生 3 工具后端遇到重复工具名：${tool.name}`);
      }
      byName.set(tool.name, tool);
    }
    this.#byName = byName;
    this.#names = [...byName.keys()].sort();
  }

  get size(): number {
    return this.#names.length;
  }

  /** 全部工具名（已排序）。 */
  names(): readonly string[] {
    return this.#names;
  }

  /** 全部工具定义（顺序与 `names()` 一致）。 */
  list(): readonly ToolDefinition[] {
    return this.#names.map((name) => {
      const tool = this.#byName.get(name);
      // 构造期已保证每个名字都有定义；这里只是让类型收窄，不可能是 undefined。
      if (!tool) throw new Error(`虚拟目录内部不一致：${name}`);
      return tool;
    });
  }

  get(name: string): ToolDefinition | undefined {
    return this.#byName.get(name);
  }

  has(name: string): boolean {
    return this.#byName.has(name);
  }

  /**
   * 解析一个虚拟路径或裸工具名。
   *
   * 接受两种写法（与评测臂的 `tools/<name>` 及 `search` 返回的裸名字一致）：
   *   - `<name>`
   *   - `tools/<name>`（虚拟路径；分隔符用 `node:path` 的 POSIX 视图，不硬编码）
   *
   * 任何越界写法（`..`、绝对路径、多级路径、分隔符进入名字）一律拒绝。
   */
  resolve(input: unknown): ResolveToolResult {
    if (typeof input !== 'string') {
      return { ok: false, message: `工具名必须是字符串，收到 ${typeof input}` };
    }
    const raw = input.trim();
    if (raw === '') return { ok: false, message: '工具名不能为空' };
    // 先按原始分段拒绝 `.` / `..`，再 normalize：normalize 会把 `tools/../x` 折叠成
    // `x`，虽然虚拟目录里越界没有实际危害，但「折叠后恰好命中一个工具」会让
    // 日志和复核看到的路径与实际解析不一致，所以直接拒绝。
    if (raw.split(posixPath.sep).some((segment) => segment === '.' || segment === '..')) {
      return { ok: false, message: `工具路径越界：${JSON.stringify(input)}` };
    }

    const normalized = posixPath.normalize(raw);
    if (normalized === '.' || normalized === '..' || normalized.startsWith(`..${posixPath.sep}`)) {
      return { ok: false, message: `工具路径越界：${JSON.stringify(input)}` };
    }
    if (posixPath.isAbsolute(normalized)) {
      return { ok: false, message: `工具路径不许是绝对路径：${JSON.stringify(input)}` };
    }

    // 裸名字：不含分隔符；带分隔符时只允许恰好 `tools/<name>` 这一级。
    let name: string;
    if (normalized.includes(posixPath.sep)) {
      const prefix = `${VIRTUAL_TOOLS_DIR}${posixPath.sep}`;
      if (!normalized.startsWith(prefix)) {
        return { ok: false, message: `工具路径必须在 ${VIRTUAL_TOOLS_DIR}/ 下：${JSON.stringify(input)}` };
      }
      name = normalized.slice(prefix.length);
      if (name.includes(posixPath.sep)) {
        return { ok: false, message: `工具路径不许多级：${JSON.stringify(input)}` };
      }
    } else {
      name = normalized;
    }

    if (!TOOL_NAME_RE.test(name)) {
      return { ok: false, message: `工具名不安全：${JSON.stringify(input)}` };
    }
    const tool = this.#byName.get(name);
    if (!tool) return { ok: false, message: `虚拟目录中没有工具：${name}` };
    return { ok: true, tool };
  }
}

/** 工具名 → 虚拟路径；仅供展示/证据字段使用，绝不用于真实文件系统。 */
export function virtualToolPath(name: string): string {
  return posixPath.join(VIRTUAL_TOOLS_DIR, name);
}
