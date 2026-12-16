import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parseDocument } from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { apply, inject, name } from '../src/dsh/index.js';
import { registry } from '../src/sources/index.js';

/**
 * 统一插件出口测试（0.3.1）。
 *
 * 覆盖三件事：
 *   1. 默认 `static3` 只注册 `search` / `help` / `call` 三个工具；
 *   2. `toolMode: 'default'` 在同一进程内注册注册表全部 125 个工具（不退回 MCP / HTTP）；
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

  it('toolMode=default：进程内注册全部 125 个工具，不退回 MCP', () => {
    const { ctx, registered } = fakeContext();
    apply(ctx, { toolMode: 'default' });
    expect(registered).toHaveLength(registry.listTools().length);
    expect(registered).toHaveLength(125);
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

  it('maxRenderBytes / spillDir 配置在 static3 与 default 模式均生效并拒绝超封顶值', () => {
    const { ctx: ctx3, registered: reg3 } = fakeContext();
    apply(ctx3, { toolMode: 'static3', maxRenderBytes: 16384, spillDir: './custom-spill' });
    expect(reg3.map((t) => t.name)).toEqual(['search', 'help', 'call']);

    const { ctx: ctxDef, registered: regDef } = fakeContext();
    apply(ctxDef, { toolMode: 'default', maxRenderBytes: 16384, spillDir: './custom-spill' });
    expect(regDef).toHaveLength(125);

    const { ctx: ctxBad } = fakeContext();
    expect(() => apply(ctxBad, { toolMode: 'static3', maxRenderBytes: 100_000 })).toThrow(/64 KB/);
    expect(() => apply(ctxBad, { toolMode: 'default', maxRenderBytes: 100_000 })).toThrow(/65536/);
  });
});

describe('DSH 两种出口使用真实适配器回放结果', () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('default 不解析 native3 专用超时，显式预算可覆盖无效环境值', () => {
    vi.stubEnv('PLANTOMICS_NATIVE3_CALL_TIMEOUT_MS', '45s');
    vi.stubEnv('PLANTOMICS_NATIVE3_RENDER_BYTES', 'bad');
    const { ctx, registered } = fakeContext();
    apply(ctx, { toolMode: 'default', maxRenderBytes: 4096 });
    expect(registered).toHaveLength(125);
    expect(() => apply(ctx, { toolMode: 'static3', maxRenderBytes: 4096 })).toThrow(/TIMEOUT_MS/);
  });

  it.each(['static3', 'default'] as const)('%s 下 Kew 50 行，4 KB 落完整表，16 KB 直接展示', async (toolMode) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kew-budget-'));
    dirs.push(dir);
    const routes = new Map<string, string>();
    for (const file of ['gene-dir.html', 'gene-manifest']) {
      const fixture = JSON.parse(readFileSync('src/sources/kewpaftol/fixtures/' + file + '.json', 'utf8'));
      routes.set(fixture.capture.request.slice(4), fixture.rawBody);
    }
    const hash = createHash('sha256').update([...routes.values()][0]!).digest('hex');
    vi.stubGlobal('fetch', async (url: string) => {
      if (!routes.has(url)) throw new Error('未登记的离线请求 ' + url);
      return new Response(routes.get(url), { headers: { 'content-type': 'text/plain' } });
    });
    vi.stubEnv('PLANTOMICS_SPILL_DIR', '  ' + path.relative(process.cwd(), dir) + '  ');
    const tool = 'kewpaftol_tree_list';
    const args = { level: 'gene', limit: 50 };
    async function query(maxRenderBytes: number) {
      const { ctx, registered } = fakeContext();
      const useCall = toolMode === 'static3';
      apply(ctx, { toolMode, maxRenderBytes, spillDir: '  ' });
      const entry = registered.find(t => t.name === (useCall ? 'call' : tool))!;
      const { text } = await entry.execute(useCall ? { tool, arguments: args } : args) as { text: string };
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxRenderBytes);
      expect(text).toContain(hash);
      expect(text).toContain('gene_manifest.txt');
      expect(text).not.toContain('预算截断');
      if (useCall) expect(text).toMatch(/native3｜release=.*body_sha256=[a-f0-9]{64}$/);
      return text;
    }
    const large = await query(16384);
    expect(large.split('\n').filter(line => /^\| \d+ .*\|$/.test(line))).toHaveLength(50);
    const source = path.join(dir, 'kewpaftol');
    expect(existsSync(source)).toBe(false);
    const small = await query(4096);
    const files = readdirSync(source).filter(file => file.endsWith('.tsv'));
    expect(files).toHaveLength(1);
    const file = path.join(source, files[0]!);
    const content = readFileSync(file, 'utf8');
    expect(content.trimEnd().split('\n')).toHaveLength(51);
    expect(small).toContain(file);
    expect(small).toContain(createHash('sha256').update(content).digest('hex').slice(0, 16));
    expect(small).not.toContain('需要更多请缩小查询范围');
  });
});
