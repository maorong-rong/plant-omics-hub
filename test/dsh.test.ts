import { readFileSync } from 'node:fs';

import { parseDocument } from 'yaml';
import { describe, expect, it } from 'vitest';

import { apply, inject, name } from '../src/dsh/index.js';
import { registry } from '../src/sources/index.js';

/**
 * 统一插件出口测试（0.3.1）。
 *
 * 覆盖三件事：
 *   1. 默认 `static3` 只注册 `search` / `help` / `call` 三个工具；
 *   2. `toolMode: 'default'` 在同一进程内注册注册表全部 117 个工具（不退回 MCP / HTTP）；
 *   3. 三个工具实际能跑：`search` 列出目录、`call` 的错误按 native3 分类抛出。
 */

interface FakeTool {
  name: string;
  execute: (args: Record<string, unknown>, exec?: { signal?: AbortSignal }) => Promise<unknown>;
}

function fakeContext() {
  const registered: FakeTool[] = [];
  const infos: string[] = [];
  const warnings: string[] = [];
  const ctx = {
    tools: { register: (definition: FakeTool) => registered.push(definition) },
    logger: {
      info: (...args: unknown[]) => infos.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
    },
  };
  return { ctx, registered, infos, warnings };
}

describe('DSH 插件出口（统一插件版）', () => {
  it('模块导出符合宿主契约，inject 声明 tools', () => {
    expect(name).toBe('plant-omics');
    expect(inject).toEqual(['tools']);
    expect(typeof apply).toBe('function');
  });

  it('默认 static3：进程内只注册 search / help / call', () => {
    const { ctx, registered } = fakeContext();
    apply(ctx, { toolMode: 'static3' });
    expect(registered.map((tool) => tool.name)).toEqual(['search', 'help', 'call']);
  });

  it('toolMode=default：进程内注册全部 117 个工具，不退回 MCP', () => {
    const { ctx, registered } = fakeContext();
    apply(ctx, { toolMode: 'default' });
    expect(registered).toHaveLength(registry.listTools().length);
    expect(registered).toHaveLength(117);
    expect(registered.map((tool) => tool.name)).toContain('wheatomics_search_known_genes');
  });

  it('search 工具实际可用：空 query 列出目录工具名', async () => {
    const { ctx, registered } = fakeContext();
    apply(ctx, { toolMode: 'static3', debug: true });
    const search = registered.find((tool) => tool.name === 'search');
    expect(search).toBeDefined();
    const value = (await search!.execute({ query: '', limit: 200 })) as { text: string };
    expect(value.text).toContain('wheatomics_search_known_genes');
    expect(value.text).toContain('hub_find_sources');
  });

  it('call 工具的错误按 native3 分类抛出（不静默成功）', async () => {
    const { ctx, registered } = fakeContext();
    apply(ctx, { toolMode: 'static3' });
    const call = registered.find((tool) => tool.name === 'call');
    await expect(call!.execute({ tool: 'not_a_tool', arguments: {} })).rejects.toThrow(/mcpfs-policy|虚拟目录中没有工具|未知/);
  });

  it('enabled=false 时不注册，也不报错', () => {
    const { ctx, registered } = fakeContext();
    expect(() => apply(ctx, { enabled: false })).not.toThrow();
    expect(registered).toHaveLength(0);
  });

  it('debug=true 时留下装配痕迹', () => {
    const { ctx, infos } = fakeContext();
    apply(ctx, { toolMode: 'static3', debug: true });
    expect(infos.join('\n')).toContain('已注册 3/3 个工具');
    expect(infos.join('\n')).toContain('无 MCP、无 HTTP');
  });

  it('cordis.patch.yml 只保留 plant-omics 一条 insert', () => {
    const patch = parseDocument(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')).toJS() as Array<{
      insert: Array<{ id: string; name: string }>;
    }>;
    const rows = patch.flatMap((entry) => entry.insert);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'plant-omics', name: 'plantomics-hub' });
  });
});
