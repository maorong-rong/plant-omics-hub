import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import type { JsonSchema, ToolContext, ToolDefinition, ToolResult } from '../src/core/types.js';
import { Native3Backend, inlineSignature } from '../src/native3/backend.js';
import { createNative3Runtime, readNative3Options, readToolMode } from '../src/native3/config.js';
import { argsSha256, sha256Utf8, stableJson } from '../src/native3/provenance.js';
import { TRUNCATION_MARKER, renderWithinBudget, renderWithTail } from '../src/native3/render.js';
import { validateArguments } from '../src/native3/schema.js';
import { NATIVE3_TIMEOUT_DEFAULTS, resolveToolTimeout, runWithHardTimeout } from '../src/native3/timeout.js';
import { VIRTUAL_TOOLS_DIR, VirtualToolDirectory, virtualToolPath } from '../src/native3/vfs.js';
import { registry as fullRegistry } from '../src/sources/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const META = { sourceId: 'demo', request: 'GET /demo', url: '', status: 200, durationMs: 0, at: '2026-12-07T00:00:00.000Z' } as const;

function done(text: string): ToolResult {
  return { text, meta: { ...META } };
}

function makeTool(
  name: string,
  options: {
    description?: string;
    parameters?: JsonSchema;
    run?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
  } = {},
): ToolDefinition {
  return {
    name,
    description: options.description ?? `演示工具 ${name}，用于原生 3 工具后端的离线单元测试。`,
    parameters: options.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
    run: options.run ?? (async () => done(`${name}:ok`)),
  };
}

function toolsetOf(tools: readonly ToolDefinition[]): { listTools(): ToolDefinition[]; getTool(name: string): ToolDefinition | undefined } {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    listTools: () => [...tools],
    getTool: (name: string) => byName.get(name),
  };
}

function backendOf(
  tools: readonly ToolDefinition[],
  options: Partial<ConstructorParameters<typeof Native3Backend>[0]> = {},
): Native3Backend {
  return new Native3Backend({ toolset: toolsetOf(tools), version: 'test+svc.99', ...options });
}

/** 可被超时中止的慢工具：记录真实被调用次数，超时后 reject 而不是留下悬挂定时器。 */
function hangingTool(name: string, delayMs = 500): { tool: ToolDefinition; calls: { value: number } } {
  const calls = { value: 0 };
  const tool = makeTool(name, {
    run: (_args, ctx) => {
      calls.value += 1;
      return new Promise<ToolResult>((resolve, reject) => {
        const timer = setTimeout(() => resolve(done(`${name}:late`)), delayMs);
        ctx.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted by hard timeout'));
        }, { once: true });
      });
    },
  });
  return { tool, calls };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'plantomics-native3-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('启动开关：默认 static3、显式 default 退回', () => {
  it('没有开关时是 static3（0.3.1 起的生产默认）', () => {
    expect(readToolMode({ env: {} as NodeJS.ProcessEnv, argv: [] })).toBe('static3');
    expect(readToolMode({ env: { PLANTOMICS_TOOL_MODE: '  ' } as NodeJS.ProcessEnv, argv: [] })).toBe('static3');
  });

  it('环境变量 PLANTOMICS_TOOL_MODE=default 退回 125 工具全量面', () => {
    expect(readToolMode({ env: { PLANTOMICS_TOOL_MODE: 'default' } as NodeJS.ProcessEnv, argv: [] })).toBe('default');
  });

  it('CLI --mode default 退回；--mode=static3 与 --mode static3 等价', () => {
    expect(readToolMode({ env: {} as NodeJS.ProcessEnv, argv: ['--mode', 'default'] })).toBe('default');
    expect(readToolMode({ env: {} as NodeJS.ProcessEnv, argv: ['--mode=default'] })).toBe('default');
    expect(readToolMode({ env: { PLANTOMICS_TOOL_MODE: 'default' } as NodeJS.ProcessEnv, argv: ['--mode', 'static3'] })).toBe('static3');
    expect(readToolMode({ env: { PLANTOMICS_TOOL_MODE: 'static3' } as NodeJS.ProcessEnv, argv: ['--mode=default'] })).toBe('default');
    expect(readToolMode({ env: {} as NodeJS.ProcessEnv, argv: ['--mode', 'static3'] }))
      .toBe(readToolMode({ env: {} as NodeJS.ProcessEnv, argv: ['--mode=static3'] }));
  });

  it('非法模式值抛错，不静默回落', () => {
    expect(() => readToolMode({ env: { PLANTOMICS_TOOL_MODE: 'static4' } as NodeJS.ProcessEnv, argv: [] })).toThrow(/不是受支持的工具模式/);
    expect(() => readToolMode({ env: {} as NodeJS.ProcessEnv, argv: ['--mode', 'nope'] })).toThrow(/不是受支持的工具模式/);
    expect(() => readToolMode({ env: {} as NodeJS.ProcessEnv, argv: ['--mode'] })).toThrow(/缺少取值/);
  });

  it('护栏环境变量：合法值解析、非法值抛错', () => {
    const parsed = readNative3Options({
      PLANTOMICS_NATIVE3_CALL_TIMEOUT_MS: '45000',
      PLANTOMICS_NATIVE3_SLOW_CALL_TIMEOUT_MS: '90000',
      PLANTOMICS_NATIVE3_SLOW_TOOLS: 'blast, align',
      PLANTOMICS_NATIVE3_TOOL_TIMEOUTS: '{"demo_slow":1234}',
      PLANTOMICS_NATIVE3_MAX_CONSECUTIVE_TIMEOUTS: '3',
      PLANTOMICS_NATIVE3_PROVENANCE: '/tmp/does-not-matter.jsonl',
    } as NodeJS.ProcessEnv);
    expect(parsed.timeoutPolicy.callTimeoutMs).toBe(45000);
    expect(parsed.timeoutPolicy.slowCallTimeoutMs).toBe(90000);
    expect(parsed.timeoutPolicy.slowToolPatterns).toEqual(['blast', 'align']);
    expect(parsed.timeoutPolicy.toolTimeoutMs).toEqual({ demo_slow: 1234 });
    expect(parsed.timeoutPolicy.maxConsecutiveTimeouts).toBe(3);
    expect(parsed.provenanceFile).toBe('/tmp/does-not-matter.jsonl');

    expect(() => readNative3Options({ PLANTOMICS_NATIVE3_CALL_TIMEOUT_MS: '45s' } as NodeJS.ProcessEnv)).toThrow(/正整数/);
    expect(() => readNative3Options({ PLANTOMICS_NATIVE3_TOOL_TIMEOUTS: '[]' } as NodeJS.ProcessEnv)).toThrow(/JSON 对象/);
    expect(() => readNative3Options({ PLANTOMICS_NATIVE3_TOOL_TIMEOUTS: '{"x":0}' } as NodeJS.ProcessEnv)).toThrow(/正整数/);
    expect(() => readNative3Options({ PLANTOMICS_NATIVE3_RENDER_BYTES: '999999' } as NodeJS.ProcessEnv)).toThrow(/64 KB/);
    const withBudget = readNative3Options({
      PLANTOMICS_NATIVE3_RENDER_BYTES: '16384',
      PLANTOMICS_SPILL_DIR: './tmp-spill',
    } as NodeJS.ProcessEnv);
    expect(withBudget.maxRenderBytes).toBe(16384);
    expect(withBudget.spillDir).toBe('./tmp-spill');
  });
});

describe('内存虚拟目录', () => {
  const dir = new VirtualToolDirectory([makeTool('demo_alpha'), makeTool('gxa_beta')]);

  it('裸名字与 tools/<name> 两种写法都能解析', () => {
    expect(dir.resolve('demo_alpha')).toMatchObject({ ok: true });
    expect(dir.resolve(`tools/demo_alpha`)).toMatchObject({ ok: true });
    expect(dir.resolve(' tools/gxa_beta ')).toMatchObject({ ok: true });
  });

  it('越界/非法写法一律拒绝', () => {
    expect(dir.resolve('..')).toMatchObject({ ok: false });
    expect(dir.resolve('tools/../demo_alpha')).toMatchObject({ ok: false });
    expect(dir.resolve(`tools/${'a'}/b`)).toMatchObject({ ok: false });
    expect(dir.resolve('/etc/passwd')).toMatchObject({ ok: false });
    expect(dir.resolve('tools/demo_alpha/../../x')).toMatchObject({ ok: false });
    expect(dir.resolve('demo alpha')).toMatchObject({ ok: false });
    expect(dir.resolve(42)).toMatchObject({ ok: false });
    expect(dir.resolve('not_registered')).toMatchObject({ ok: false });
  });

  it('虚拟路径用 node:path 的 POSIX 视图表达，不拼真实文件系统路径', () => {
    expect(virtualToolPath('demo_alpha')).toBe(`${VIRTUAL_TOOLS_DIR}/demo_alpha`);
    expect(VIRTUAL_TOOLS_DIR).not.toContain('\\');
  });

  it('目录创建后冻结，按名字排序', () => {
    expect(dir.names()).toEqual(['demo_alpha', 'gxa_beta']);
    expect(dir.size).toBe(2);
  });
});

describe('3 工具暴露与全量覆盖', () => {
  it('外层只暴露 3 个工具，schema 与 mcpfs-v2 一致', () => {
    const { toolset } = createNative3Runtime(toolsetOf([makeTool('demo_alpha')]));
    const tools = toolset.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['search', 'help', 'call']);
    expect(tools).toHaveLength(3);
    expect(toolset.getTool('demo_alpha')).toBeUndefined();
    expect(toolset.getTool('call')?.parameters.required).toEqual(['tool', 'arguments']);
    expect(toolset.getTool('search')?.parameters.required).toEqual(['query']);
    expect(toolset.getTool('help')?.parameters.required).toEqual(['tool']);
  });

  it('exposed_tool_count === 3，registered_tool_count 等于注册表全量（当前 125）', () => {
    const runtime = createNative3Runtime(fullRegistry);
    expect(runtime.backend.info.exposed_tool_count).toBe(3);
    expect(runtime.backend.info.model_tools).toEqual(['search', 'help', 'call']);
    expect(fullRegistry.listTools().length).toBe(125);
    expect(runtime.backend.info.registered_tool_count).toBe(125);
    expect(runtime.backend.toolNames).toHaveLength(125);
  });

  it('search 空查询 + 高 limit 覆盖全部 125 个工具（无 80 分片）', async () => {
    const runtime = createNative3Runtime(fullRegistry);
    const result = await runtime.backend.search({ query: '', limit: 200 });
    expect(result.isError).toBe(false);
    expect(result.meta.hit_count).toBe(125);
    expect(result.meta.hits).toHaveLength(125);
    expect(new Set(result.meta.hits).size).toBe(125);
    expect(result.meta.backend).toBe('native3-memory');
    expect(result.meta.fuse).toBe(false);
  });

  it('注册表扩展后同一个后端构造立即覆盖新工具（随 manifest 动态扩展）', async () => {
    const before = createNative3Runtime(toolsetOf([makeTool('demo_alpha')]));
    expect(before.backend.info.registered_tool_count).toBe(1);
    const after = createNative3Runtime(toolsetOf([makeTool('demo_alpha'), makeTool('demo_beta')]));
    expect(after.backend.info.registered_tool_count).toBe(2);
    const result = await after.backend.search({ query: 'demo_beta' });
    expect(result.meta.hits).toEqual(['demo_beta']);
  });
});

describe('search 契约', () => {
  const tools = [
    makeTool('alphafold_prediction', {
      parameters: {
        type: 'object',
        properties: { uniprot_id: { type: 'string', description: 'UniProt 登录号' } },
        required: ['uniprot_id'],
        additionalProperties: false,
      },
    }),
    makeTool('gxa_expression'),
    makeTool('demo_empty'),
  ];
  const backend = backendOf(tools);

  it('大小写不敏感的字面子串检索（只返回名字与签名，不返回全部定义）', async () => {
    const result = await backend.search({ query: 'ALPHAFOLD' });
    expect(result.meta.hits).toEqual(['alphafold_prediction']);
    expect(result.text).toContain('alphafold_prediction');
    expect(result.text).not.toContain('"properties"');
  });

  it('默认 limit=40；高 limit 可列全量', async () => {
    const many = Array.from({ length: 60 }, (_, index) => makeTool(`demo_tool_${index}`));
    const bigBackend = backendOf(many);
    expect((await bigBackend.search({ query: '' })).meta.hit_count).toBe(40);
    expect((await bigBackend.search({ query: '', limit: 200 })).meta.hit_count).toBe(60);
  });

  it('对含空白且无整串命中的查询按 token 取并集', async () => {
    const result = await backend.search({ query: 'expression matrix' });
    expect(result.meta.hits).toEqual(['gxa_expression']);
  });

  it('内联前 N 个候选的必填参数与最小调用示例', async () => {
    const result = await backend.search({ query: 'alphafold' });
    expect(result.meta.signature_inlined).toBe(1);
    expect(result.text).toContain('call(');
    expect(result.text).toContain('uniprot_id:string');
    expect(inlineSignature(tools[0]!)).toContain('uniprot_id:string');
  });

  it('没有命中时给出换词提示，而不是空响应', async () => {
    const result = await backend.search({ query: 'zzz-no-such-tool' });
    expect(result.isError).toBe(false);
    expect(result.meta.hit_count).toBe(0);
    expect(result.text).toContain('没有匹配');
  });
});

describe('help 契约：完整 INPUT SCHEMA', () => {
  const tool = makeTool('demo_rich', {
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '检索词' },
        mode: { type: 'string', enum: ['fast', 'full'], default: 'fast', description: '运行模式' },
        n: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数' },
      },
      required: ['q'],
      additionalProperties: false,
    },
  });
  const backend = backendOf([tool]);

  it('help 输出全部参数、必填标记、默认值与枚举', async () => {
    const result = await backend.help({ tool: 'demo_rich' });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('INPUT SCHEMA');
    expect(result.text).toContain('--q (required) string');
    expect(result.text).toContain('--mode (optional) string');
    expect(result.text).toContain('default="fast"');
    expect(result.text).toContain('enum=["fast","full"]');
    expect(result.text).toContain('--n (optional) integer');
    expect(result.text).toContain('min=1');
    expect(result.text).toContain('max=50');
    expect(result.text).toContain('additionalProperties: false');
    expect(result.text).toContain('调用示例：call(');
  });

  it('未知工具 → policy_denied（不执行任何东西）', async () => {
    const result = await backend.help({ tool: 'nope_missing' });
    expect(result.isError).toBe(true);
    expect(result.meta.error_class).toBe('policy_denied');
    expect(result.text).toContain('[mcpfs-policy]');
  });
});

describe('param_error：本地拦截，不发上游请求', () => {
  const calls = { value: 0 };
  const tool = makeTool('demo_strict', {
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        mode: { type: 'string', enum: ['fast', 'full'] },
        n: { type: 'integer', minimum: 1, maximum: 10 },
        ids: { type: 'array', items: { type: 'string' }, maxItems: 2 },
      },
      required: ['q'],
      additionalProperties: false,
    },
    run: async (args) => {
      calls.value += 1;
      return done(`ok:${String(args.q)}`);
    },
  });
  const backend = backendOf([tool]);

  it('缺少必填参数', async () => {
    const result = await backend.call({ tool: 'demo_strict', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.meta.error_class).toBe('param_error');
    expect(result.text).toContain('[mcpfs-param]');
    expect(result.text).toContain('缺少必填参数 q');
    expect(calls.value).toBe(0);
  });

  it('未知参数', async () => {
    const result = await backend.call({ tool: 'demo_strict', arguments: { q: 'x', unknown_option: 1 } });
    expect(result.meta.error_class).toBe('param_error');
    expect(result.text).toContain('未知参数');
    expect(calls.value).toBe(0);
  });

  it('类型错误 / 枚举越界 / 数组越界', async () => {
    expect((await backend.call({ tool: 'demo_strict', arguments: { q: 'x', n: 'many' } })).meta.error_class).toBe('param_error');
    expect((await backend.call({ tool: 'demo_strict', arguments: { q: 'x', mode: 'turbo' } })).text).toContain('允许集合');
    expect((await backend.call({ tool: 'demo_strict', arguments: { q: 'x', ids: ['a', 'b', 'c'] } })).text).toContain('最多 2 项');
    expect((await backend.call({ tool: 'demo_strict', arguments: { q: 'x', n: 0 } })).text).toContain('必须 ≥ 1');
    expect(calls.value).toBe(0);
  });

  it('arguments 不是 JSON 对象（null / 数组 / 坏字符串）', async () => {
    expect((await backend.call({ tool: 'demo_strict', arguments: [] })).meta.error_class).toBe('param_error');
    expect((await backend.call({ tool: 'demo_strict', arguments: null })).meta.error_class).toBe('param_error');
    expect((await backend.call({ tool: 'demo_strict', arguments: '{not json' })).meta.error_class).toBe('param_error');
  });

  it('字符串形态的合法 JSON 参数会被接受（与评测臂一致）', async () => {
    const result = await backend.call({ tool: 'demo_strict', arguments: '{"q":"hello"}' });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('ok:hello');
    expect(calls.value).toBe(1);
  });

  it('未知工具 → policy_denied；工具名越界同样拒绝', async () => {
    expect((await backend.call({ tool: 'missing_tool', arguments: {} })).meta.error_class).toBe('policy_denied');
    expect((await backend.call({ tool: 'tools/../demo_strict', arguments: { q: 'x' } })).meta.error_class).toBe('policy_denied');
  });

  it('validateArguments 是纯函数，不依赖后端状态', () => {
    expect(validateArguments(tool.parameters, { q: 'x' })).toEqual([]);
    expect(validateArguments(tool.parameters, {})).toHaveLength(1);
  });
});

describe('分层硬超时围栏', () => {
  it('默认层超时 → timeout；连续超时达到上限后围栏拒绝且不再执行', async () => {
    const { tool, calls } = hangingTool('demo_slowish', 500);
    const backend = backendOf([tool], { timeoutPolicy: { callTimeoutMs: 40, maxConsecutiveTimeouts: 2 } });
    const first = await backend.call({ tool: 'demo_slowish', arguments: {} });
    expect(first.isError).toBe(true);
    expect(first.meta.error_class).toBe('timeout');
    expect(first.meta.timeout_ms).toBe(40);
    expect(first.meta.timeout_layer).toBe('default');
    const second = await backend.call({ tool: 'demo_slowish', arguments: {} });
    expect(second.meta.error_class).toBe('timeout');
    const third = await backend.call({ tool: 'demo_slowish', arguments: {} });
    expect(third.isError).toBe(true);
    expect(third.meta.error_class).toBe('timeout_guard');
    expect(third.text).toContain('硬围栏拒绝');
    expect(calls.value).toBe(2);
    expect(backend.stats.timeouts).toBe(2);
    expect(backend.stats.timeout_guards).toBe(1);
  });

  it('慢工具豁免：名字命中 blast/download/matrix/align 时走慢层并放行', async () => {
    const { tool } = hangingTool('demo_blast_search', 30);
    const backend = backendOf([tool], { timeoutPolicy: { callTimeoutMs: 5, slowCallTimeoutMs: 1000 } });
    const result = await backend.call({ tool: 'demo_blast_search', arguments: {} });
    expect(result.isError).toBe(false);
    expect(result.meta.timeout_layer).toBe('slow');
    expect(result.meta.timeout_ms).toBe(1000);
  });

  it('逐工具覆盖优先于慢层', () => {
    const policy = { ...NATIVE3_TIMEOUT_DEFAULTS, callTimeoutMs: 50_000, slowCallTimeoutMs: 90_000, toolTimeoutMs: { gxa_expression_matrix: 60_000 } };
    expect(resolveToolTimeout('gxa_expression_matrix', policy)).toEqual({ ms: 60_000, layer: 'tool' });
    expect(resolveToolTimeout('demo_blast_search', policy)).toEqual({ ms: 90_000, layer: 'slow' });
    expect(resolveToolTimeout('alphafold_prediction', policy)).toEqual({ ms: 50_000, layer: 'default' });
  });

  it('deadline 层：题面预算耗尽时 0 ms 直接拒绝，不调用工具', async () => {
    const calls = { value: 0 };
    const tool = makeTool('demo_deadline', { run: async () => { calls.value += 1; return done('ok'); } });
    const backend = backendOf([tool]);
    const result = await backend.call({ tool: 'demo_deadline', arguments: {} }, { deadlineAt: Date.now() - 1 });
    expect(result.meta.error_class).toBe('timeout');
    expect(result.meta.timeout_layer).toBe('deadline');
    expect(calls.value).toBe(0);
  });

  it('成功调用会重置连续超时计数', async () => {
    const { tool, calls } = hangingTool('demo_mixed', 500);
    const backend = backendOf([tool], { timeoutPolicy: { callTimeoutMs: 30, maxConsecutiveTimeouts: 1 } });
    expect((await backend.call({ tool: 'demo_mixed', arguments: {} })).meta.error_class).toBe('timeout');
    const blocked = await backend.call({ tool: 'demo_mixed', arguments: {} });
    expect(blocked.meta.error_class).toBe('timeout_guard');
    expect(calls.value).toBe(1);
  });

  it('工具层错误会重置连续超时计数（不是只有 timeout 才更新状态）', async () => {
    let mode: 'hang' | 'throw' = 'hang';
    const tool = makeTool('demo_flaky', {
      run: (_args, ctx) => {
        if (mode === 'throw') throw new Error('upstream boom');
        return new Promise<ToolResult>((_resolve, reject) => {
          ctx.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    });
    const backend = backendOf([tool], { timeoutPolicy: { callTimeoutMs: 30, maxConsecutiveTimeouts: 2 } });
    expect((await backend.call({ tool: 'demo_flaky', arguments: {} })).meta.error_class).toBe('timeout');
    mode = 'throw';
    expect((await backend.call({ tool: 'demo_flaky', arguments: {} })).meta.error_class).toBe('tool_error');
    mode = 'hang';
    // 若 tool_error 没有清零计数，此时 consecutive 已是 2，这里会被 timeout_guard 拒绝。
    expect((await backend.call({ tool: 'demo_flaky', arguments: {} })).meta.error_class).toBe('timeout');
  });

  it('runWithHardTimeout 超时后不会留下未处理的 rejection', async () => {
    const outcome = await runWithHardTimeout(async () => {
      await sleep(200);
      throw new Error('late failure');
    }, 20);
    expect(outcome.ok).toBe(false);
    await sleep(250);
  });
});

describe('4 KB UTF-8 渲染截断', () => {
  it('超长输出被截断到 4096 字节并带标记', async () => {
    const tool = makeTool('demo_big', { run: async () => done('x'.repeat(10_000)) });
    const backend = backendOf([tool]);
    const result = await backend.call({ tool: 'demo_big', arguments: {} });
    expect(result.meta.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(4096);
    expect(result.text).toContain(TRUNCATION_MARKER.trim().slice(0, 10));
  });

  it('多字节文本截断不切断字符（不会出现 U+FFFD）', async () => {
    const tool = makeTool('demo_cjk', { run: async () => done('中'.repeat(3000)) });
    const backend = backendOf([tool]);
    const result = await backend.call({ tool: 'demo_cjk', arguments: {} });
    expect(result.meta.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(4096);
    expect(result.text.includes('\uFFFD')).toBe(false);
    expect(result.text).toContain('中');
  });

  it('renderWithinBudget / renderWithTail 的不变量', () => {
    const short = renderWithinBudget('hello', 100);
    expect(short).toEqual({ text: 'hello', bytes: 5, truncated: false });
    const clipped = renderWithinBudget('中'.repeat(100), 10);
    expect(Buffer.byteLength(clipped.text, 'utf8')).toBeLessThanOrEqual(10);
    const tail = '\n—\ntail';
    const withTail = renderWithTail('x'.repeat(10_000), tail, 512);
    expect(Buffer.byteLength(withTail.text, 'utf8')).toBeLessThanOrEqual(512);
    expect(withTail.text.endsWith(tail)).toBe(true);
    expect(withTail.truncated).toBe(true);
  });
});

describe('溯源落盘：release version + SHA-256', () => {
  it('每次调用追加一行 JSONL，含版本、参数/正文哈希与错误类别', async () => {
    const file = join(tempDir(), 'nested', 'provenance.jsonl');
    const tool = makeTool('demo_prov', {
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
      run: async (args) => done(`prov:${String(args.q)}`),
    });
    const backend = backendOf([tool], { provenanceFile: file });

    await backend.search({ query: 'demo' });
    await backend.help({ tool: 'demo_prov' });
    const ok = await backend.call({ tool: 'demo_prov', arguments: { q: 'wheat' } });
    const failed = await backend.call({ tool: 'demo_prov', arguments: {} });

    const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(4);
    expect(backend.stats.provenance_records).toBe(4);

    const callRecord = lines.find((record) => record.kind === 'call' && record.is_error === false);
    expect(callRecord).toBeDefined();
    expect(callRecord?.release_version).toBe('test+svc.99');
    expect(callRecord?.tool).toBe('demo_prov');
    expect(callRecord?.args_sha256).toBe(argsSha256({ q: 'wheat' }));
    expect(callRecord?.body_sha256).toBe(sha256Utf8('prov:wheat'));
    expect(callRecord?.backend).toBe('native3-memory');
    expect(callRecord?.registry_tool_count).toBe(1);
    expect(callRecord?.shell).toBe(false);
    expect(callRecord?.fuse).toBe(false);

    const errorRecord = lines.find((record) => record.is_error === true);
    expect(errorRecord?.error_class).toBe('param_error');

    // 版本 + 哈希也出现在模型可见文本的尾注里，便于引用时一并交代。
    expect(ok.text).toContain('release=test+svc.99');
    expect(ok.text).toContain(`body_sha256=${sha256Utf8('prov:wheat')}`);
    expect(failed.meta.error_class).toBe('param_error');
  });

  it('参数哈希与键顺序无关；文件路径用 node:path 解析（相对路径也能落盘）', () => {
    expect(argsSha256({ b: 2, a: 1 })).toBe(argsSha256({ a: 1, b: 2 }));
    expect(stableJson({ b: 2, a: [1, { d: 4, c: 3 }] })).toBe('{"a":[1,{"c":3,"d":4}],"b":2}');
  });

  it('未配置溯源文件时不写盘，info.provenance_file 为 null', async () => {
    const backend = backendOf([makeTool('demo_noprov')]);
    expect(backend.info.provenance_file).toBeNull();
    await backend.call({ tool: 'demo_noprov', arguments: {} });
    expect(backend.stats.provenance_records).toBe(0);
  });
});

describe('跨平台静态检查：无 Linux 专属依赖', () => {
  const sourceDir = join(ROOT, 'src', 'native3');
  const files = readdirSync(sourceDir).filter((file) => file.endsWith('.ts'));

  function stripComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  }

  it('新增源码不引用 child_process / shell / fusermount / 硬编码 /tmp', () => {
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = stripComments(readFileSync(join(sourceDir, file), 'utf8'));
      expect(code, `${file} 不应 import node:child_process`).not.toMatch(/from\s+['"]node:child_process['"]/);
      expect(code, `${file} 不应 require node:child_process`).not.toMatch(/require\(\s*['"]node:child_process['"]\s*\)/);
      expect(code, `${file} 不应 spawn 外部进程`).not.toMatch(/\bspawn(?:Sync)?\s*\(/);
      expect(code, `${file} 不应调用 exec`).not.toMatch(/\bexec(?:Sync|File)?\s*\(/);
      expect(code, `${file} 不应出现 fusermount`).not.toMatch(/fusermount/);
      expect(code, `${file} 不应写死 /tmp`).not.toMatch(/['"]\/tmp(?:\/|['"])/);
    }
  });

  it('真实文件路径处理只用 node:path；虚拟路径用 POSIX 视图', () => {
    const provenance = readFileSync(join(sourceDir, 'provenance.ts'), 'utf8');
    expect(provenance).toContain(`from 'node:path'`);
    expect(provenance).toContain('path.resolve');
    expect(provenance).toContain('path.dirname');
    const vfs = readFileSync(join(sourceDir, 'vfs.ts'), 'utf8');
    expect(vfs).toContain(`posix as posixPath`);
  });
});
