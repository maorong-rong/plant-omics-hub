import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';

import type { JsonSchema, ToolDefinition } from '../src/core/types.js';
import { createNative3Runtime } from '../src/native3/config.js';
import type { Native3Runtime } from '../src/native3/config.js';
import { runCli } from '../src/cli.js';

const META = { sourceId: 'demo', request: 'GET /demo', url: '', status: 200, durationMs: 1, at: '2026-12-15T00:00:00.000Z' } as const;

function demoTool(name: string, schema: JsonSchema = { type: 'object', properties: {}, additionalProperties: false }): ToolDefinition {
  return {
    name,
    description: `Demo tool ${name} for CLI tests.`,
    parameters: schema,
    async run(args) {
      return { text: `${name}:ok:${JSON.stringify(args)}`, meta: { ...META } };
    },
  };
}

function runtimeOf(tools: ToolDefinition[]): Native3Runtime {
  const backing = {
    listTools: () => [...tools],
    getTool: (name: string) => tools.find((tool) => tool.name === name),
  };
  return createNative3Runtime(backing, { version: 'cli-test+svc.1' });
}

function collector() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (text: string) => { stdout += text; },
      stderr: (text: string) => { stderr += text; },
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

const echoTool = demoTool('demo_echo', {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
});

afterEach(() => {
  // runtimes are in-memory; nothing to clean up
});

describe('unified CLI', () => {
  it('search lists tools and supports --json', async () => {
    const runtime = runtimeOf([echoTool, demoTool('other_tool')]);
    const c1 = collector();
    expect(await runCli(['search', 'demo'], c1.io, runtime)).toBe(0);
    expect(c1.stdout).toContain('demo_echo');
    expect(c1.stdout).not.toContain('other_tool');

    const c2 = collector();
    expect(await runCli(['search', '', '--json'], c2.io, runtime)).toBe(0);
    const payload = JSON.parse(c2.stdout);
    expect(payload.ok).toBe(true);
    expect(payload.text).toContain('other_tool');
    expect(payload.meta.kind).toBe('search');
  });

  it('help prints the full INPUT SCHEMA', async () => {
    const runtime = runtimeOf([echoTool]);
    const c = collector();
    expect(await runCli(['help', 'demo_echo'], c.io, runtime)).toBe(0);
    expect(c.stdout).toContain('INPUT SCHEMA');
    expect(c.stdout).toContain('--text (required) string');
  });

  it('call accepts positional JSON and --args - from stdin', async () => {
    const runtime = runtimeOf([echoTool]);
    const c1 = collector();
    expect(await runCli(['call', 'demo_echo', '{"text":"hi"}'], c1.io, runtime)).toBe(0);
    expect(c1.stdout).toContain('demo_echo:ok:{"text":"hi"}');

    const c2 = collector();
    const io = {
      ...c2.io,
      stdin: Readable.from(['{"text":"from-stdin"}']),
    };
    expect(await runCli(['call', 'demo_echo', '--args', '-'], io, runtime)).toBe(0);
    expect(c2.stdout).toContain('from-stdin');
  });

  it('returns exit code 1 for native3 errors and 2 for usage errors', async () => {
    const runtime = runtimeOf([echoTool]);
    const c1 = collector();
    expect(await runCli(['call', 'demo_echo', '{}'], c1.io, runtime)).toBe(1);
    expect(c1.stderr).toContain('缺少必填参数');

    const c2 = collector();
    expect(await runCli(['call', 'demo_echo', '{bad'], c2.io, runtime)).toBe(2);
    expect(c2.stderr).toContain('valid JSON');

    const c3 = collector();
    expect(await runCli(['nope'], c3.io, runtime)).toBe(2);
    expect(c3.stderr).toContain('unknown command');
  });

  it('prints bundled Skill template and its path', async () => {
    const runtime = runtimeOf([echoTool]);
    const c1 = collector();
    expect(await runCli(['skill'], c1.io, runtime)).toBe(0);
    expect(c1.stdout).toContain('name: plantomics-hub');
    expect(c1.stdout).toContain('Route 2: MCP stdio');

    const c2 = collector();
    expect(await runCli(['skill', '--path'], c2.io, runtime)).toBe(0);
    expect(c2.stdout.trim().endsWith('skill/plantomics-hub/SKILL.md')).toBe(true);
  });
});

describe('MCP stdio', () => {
  it('handles initialize, tools/list, tools/call, notifications and errors', async () => {
    const runtime = runtimeOf([echoTool]);
    const c = collector();
    const lines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'call', arguments: { tool: 'demo_echo', arguments: { text: 'mcp' } } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'call', arguments: { tool: 'demo_echo', arguments: {} } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'unknown/method' }),
      '{bad json',
    ];
    const io = { ...c.io, stdin: Readable.from(lines.join('\n') + '\n') };
    expect(await runCli(['mcp'], io, runtime)).toBe(0);
    const responses = c.stdout.trim().split('\n').map((line) => JSON.parse(line));
    expect(responses).toHaveLength(6);
    expect(responses[0].result.serverInfo.name).toBe('plantomics-hub');
    expect(responses[0].result.protocolVersion).toBe('2025-06-18');
    expect(responses[1].result.tools.map((t: { name: string }) => t.name)).toEqual(['search', 'help', 'call']);
    expect(responses[2].result.content[0].text).toContain('demo_echo:ok');
    expect(responses[3].result.isError).toBe(true);
    expect(responses[4].error.code).toBe(-32601);
    expect(responses[5].error.code).toBe(-32700);
  });
});
