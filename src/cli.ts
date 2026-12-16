#!/usr/bin/env node
/**
 * Unified standalone CLI / MCP stdio entry for PlantOmics Hub.
 *
 * Wraps the existing native3 runtime (search / help / call) without changing the
 * DSH plugin path. Supports:
 *   plantomics-hub search [query] [--limit N] [--json] [--full]
 *   plantomics-hub help <tool> [--json] [--full]
 *   plantomics-hub call <tool> [json] [--args JSON|-] [--json] [--full]
 *   plantomics-hub mcp            (newline-delimited JSON-RPC 2.0 on stdio)
 *   plantomics-hub skill [--path]
 */

import { readFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { PACKAGE_VERSION } from './core/package-version.js';
import { invokeTool } from './core/invoke.js';
import type { Native3Runtime, Native3Result } from './native3/index.js';
import { createNative3Runtime, readNative3Options } from './native3/index.js';

const MCP_PROTOCOL_VERSION = '2025-06-18';
const SKILL_PATH = new URL('../skill/plantomics-hub/SKILL.md', import.meta.url);

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  stdin?: AsyncIterable<string | Uint8Array> & Partial<NodeJS.ReadableStream>;
  env?: NodeJS.ProcessEnv;
}

export interface CliOptions {
  json: boolean;
  full: boolean;
}

const TOP_HELP = `PlantOmics Hub CLI ${PACKAGE_VERSION}

Usage:
  plantomics-hub search [query] [--limit N] [--json] [--full]
  plantomics-hub help <tool> [--json] [--full]
  plantomics-hub call <tool> [json] [--args JSON|-] [--json] [--full]
  plantomics-hub mcp
  plantomics-hub skill [--path]
  plantomics-hub --help
  plantomics-hub --version

Commands:
  search   Search available tools (use the three meta-tools to discover capabilities).
  help     Show the full input schema for one tool.
  call     Invoke a tool with a JSON object (positional JSON or --args; use - to read stdin).
  mcp      Run a local MCP server over stdio (JSON-RPC 2.0, newline-delimited).
  skill    Print the bundled Agent Skill template (SKILL.md).

Examples:
  node dist/cli.js search "wheat expression"
  node dist/cli.js help thalemine_gene
  node dist/cli.js call thalemine_gene '{"gene":"ABI3"}'
  node dist/cli.js mcp
`;

function usageError(message: string): never {
  const error = new Error(message);
  (error as Error & { exitCode?: number }).exitCode = 2;
  throw error;
}

function defaultIo(env: NodeJS.ProcessEnv = process.env): CliIo {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    stdin: process.stdin,
    env,
  };
}

function splitFlags(argv: readonly string[]): { positionals: string[]; flags: string[] } {
  const positionals: string[] = [];
  const flags: string[] = [];
  let literal = false;
  for (const arg of argv) {
    if (literal) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      literal = true;
      continue;
    }
    if (arg.startsWith('-')) flags.push(arg);
    else positionals.push(arg);
  }
  return { positionals, flags };
}

function parseCommonFlags(flags: readonly string[], allow: readonly string[]): { json: boolean; full: boolean; rest: string[] } {
  let json = false;
  let full = false;
  const rest: string[] = [];
  for (const flag of flags) {
    if (flag === '--json') json = true;
    else if (flag === '--full') full = true;
    else if (allow.includes(flag)) rest.push(flag);
    else usageError(`unknown option: ${flag}`);
  }
  return { json, full, rest };
}

function parsePositiveInt(raw: string, name: string): number {
  if (!/^\d+$/.test(raw)) usageError(`${name} must be a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) usageError(`${name} must be a positive integer`);
  return value;
}

function parseFlagValue(argv: readonly string[], name: string): { value?: string; rest: string[] } {
  let value: string | undefined;
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === name) {
      const next = argv[index + 1];
      if (next === undefined) usageError(`${name} requires a value`);
      value = next;
      index += 1;
    } else if (arg.startsWith(`${name}=`)) {
      value = arg.slice(name.length + 1);
    } else {
      rest.push(arg);
    }
  }
  return { value, rest };
}

function writeResult(result: Native3Result, io: Required<Pick<CliIo, 'stdout' | 'stderr'>>, options: CliOptions): number {
  if (options.json) {
    const payload: Record<string, unknown> = {
      ok: !result.isError,
      text: result.text,
      meta: result.meta,
    };
    if (options.full && result.fullText !== undefined) payload.fullText = result.fullText;
    io.stdout(JSON.stringify(payload, null, 2) + '\n');
  } else {
    const body = options.full && result.fullText !== undefined ? result.fullText : result.text;
    if (result.isError) io.stderr(body.endsWith('\n') ? body : body + '\n');
    else io.stdout(body.endsWith('\n') ? body : body + '\n');
  }
  return result.isError ? 1 : 0;
}

async function readAllStdin(io: CliIo): Promise<string> {
  const input = io.stdin;
  if (!input) {
    if (process.stdin.isTTY) usageError('--args - requires JSON on stdin');
    return readAllStream(process.stdin);
  }
  return readAllStream(input);
}

async function readAllStream(stream: AsyncIterable<string | Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  return out;
}

function parseCallArguments(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    usageError('call arguments must be valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    usageError('call arguments must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

async function loadDefaultRuntime(env: NodeJS.ProcessEnv): Promise<Native3Runtime> {
  const sources = await import('./sources/index.js');
  const registry = sources.createRegistry({ enabled: sources.enabledSourcesFromEnv(env) });
  return createNative3Runtime(registry, readNative3Options(env));
}

function skillText(): string {
  return readFileSync(SKILL_PATH, 'utf8');
}

/* ------------------------------------------------------------------ *
 * MCP stdio server
 * ------------------------------------------------------------------ */

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: string | number | null | undefined, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcError(id: string | number | null | undefined, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function handleRpc(runtime: Native3Runtime, request: unknown): Promise<Record<string, unknown> | null> {
  if (!isRecord(request) || typeof request.method !== 'string') {
    return rpcError(undefined, -32600, 'Invalid Request');
  }
  const req = request as JsonRpcRequest;
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
  const id = req.id;
  const isNotification = !hasId;

  switch (req.method) {
    case 'initialize': {
      const requested = isRecord(req.params) ? req.params.protocolVersion : undefined;
      return isNotification ? null : rpcResult(id, {
        protocolVersion: typeof requested === 'string' && requested ? requested : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'plantomics-hub', version: PACKAGE_VERSION },
        instructions: 'PlantOmics Hub exposes three meta-tools: search, help, and call. Use search to discover tools, help to read a tool schema, then call with a JSON arguments object.',
      });
    }
    case 'ping':
      return isNotification ? null : rpcResult(id, {});
    case 'tools/list': {
      const tools = runtime.toolset.listTools().map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      }));
      return isNotification ? null : rpcResult(id, { tools });
    }
    case 'tools/call': {
      const params = isRecord(req.params) ? req.params : {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!name) return isNotification ? null : rpcError(id, -32602, 'Missing tool name');
      if (!isRecord(args)) return isNotification ? null : rpcError(id, -32602, 'Tool arguments must be an object');
      const tool = runtime.toolset.getTool(name);
      if (!tool) return isNotification ? null : rpcError(id, -32602, `Unknown tool: ${name}`);
      try {
        const result = await invokeTool(tool, args);
        return isNotification ? null : rpcResult(id, {
          content: [{ type: 'text', text: result.text }],
          ...(result.isError ? { isError: true } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return isNotification ? null : rpcResult(id, {
          content: [{ type: 'text', text: message }],
          isError: true,
        });
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `Method not found: ${req.method}`);
  }
}

async function handleRpcPayload(runtime: Native3Runtime, payload: unknown): Promise<unknown> {
  if (Array.isArray(payload)) {
    const responses = [];
    for (const item of payload) {
      const response = await handleRpc(runtime, item);
      if (response) responses.push(response);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleRpc(runtime, payload);
}

export async function runMcpStdio(
  runtime: Native3Runtime,
  input: AsyncIterable<string | Uint8Array> & Partial<NodeJS.ReadableStream>,
  write: (line: string) => void,
): Promise<number> {
  const rl = createInterface({ input: input as NodeJS.ReadableStream, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(line);
    } catch {
      write(JSON.stringify(rpcError(undefined, -32700, 'Parse error')) + '\n');
      continue;
    }
    const response = await handleRpcPayload(runtime, payload);
    if (response !== null) write(JSON.stringify(response) + '\n');
  }
  return 0;
}

/* ------------------------------------------------------------------ *
 * CLI dispatcher
 * ------------------------------------------------------------------ */

export async function runCli(argv: readonly string[], io: CliIo = {}, injected?: Native3Runtime): Promise<number> {
  const resolvedIo = defaultIo(io.env);
  const out = io.stdout ?? resolvedIo.stdout!;
  const err = io.stderr ?? resolvedIo.stderr!;
  const streams = { stdout: out, stderr: err };

  const first = argv[0];
  if (first === '--help' || first === '-h' || first === 'help' && argv.length === 1) {
    out(TOP_HELP);
    return 0;
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    out(PACKAGE_VERSION + '\n');
    return 0;
  }

  const command = first;
  if (!command) {
    err(TOP_HELP);
    return 2;
  }

  try {
    if (command === 'skill') {
      const { flags } = splitFlags(argv.slice(1));
      let pathOnly = false;
      for (const flag of flags) {
        if (flag === '--path') pathOnly = true;
        else usageError(`unknown option: ${flag}`);
      }
      out(pathOnly ? fileURLToPath(SKILL_PATH) + '\n' : skillText());
      return 0;
    }

    if (command === 'mcp') {
      if (argv.length > 1) usageError('mcp does not accept extra arguments');
      const runtime = injected ?? await loadDefaultRuntime(io.env ?? process.env);
      const input = io.stdin ?? process.stdin;
      try {
        return await runMcpStdio(runtime, input, out);
      } finally {
        runtime.backend.close();
      }
    }

    const subArgv = argv.slice(1);
    if (subArgv.includes('--help') || subArgv.includes('-h')) {
      out(TOP_HELP);
      return 0;
    }

    let runtime: Native3Runtime | undefined;
    const getRuntime = async (): Promise<Native3Runtime> => {
      runtime ??= injected ?? await loadDefaultRuntime(io.env ?? process.env);
      return runtime;
    };

    try {
      if (command === 'search') {
        const { value: limitRaw, rest } = parseFlagValue(subArgv, '--limit');
        const { positionals, flags } = splitFlags(rest);
        const common = parseCommonFlags(flags, []);
        if (positionals.length > 1) usageError('search accepts at most one query');
        if (limitRaw !== undefined && limitRaw !== '') parsePositiveInt(limitRaw, '--limit');
        if (limitRaw === '') usageError('--limit requires a value');
        const input: Record<string, unknown> = { query: positionals[0] ?? '' };
        if (limitRaw !== undefined) input.limit = parsePositiveInt(limitRaw, '--limit');
        const result = await (await getRuntime()).backend.search(input);
        return writeResult(result, streams, common);
      }

      if (command === 'help') {
        const { positionals, flags } = splitFlags(subArgv);
        const common = parseCommonFlags(flags, []);
        if (positionals.length !== 1) usageError('help requires exactly one tool name');
        const result = await (await getRuntime()).backend.help({ tool: positionals[0] });
        return writeResult(result, streams, common);
      }

      if (command === 'call') {
        const { value: argsRaw, rest } = parseFlagValue(subArgv, '--args');
        const { positionals, flags } = splitFlags(rest);
        const common = parseCommonFlags(flags, []);
        if (positionals.length < 1) usageError('call requires a tool name');
        if (positionals.length > 2) usageError('call accepts at most one positional JSON argument');
        if (argsRaw !== undefined && positionals.length > 1) usageError('use either positional JSON or --args, not both');
        let rawArgs = argsRaw !== undefined ? argsRaw : positionals[1];
        if (rawArgs === '-') rawArgs = await readAllStdin(io);
        const callArgs = parseCallArguments(rawArgs);
        const result = await (await getRuntime()).backend.call({ tool: positionals[0], arguments: callArgs });
        return writeResult(result, streams, common);
      }

      usageError(`unknown command: ${command}`);
      return 2;
    } finally {
      runtime?.backend.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { exitCode?: number }).exitCode;
    err(`plantomics-hub: ${message}\n`);
    if (code === 2) {
      err(`Run 'plantomics-hub --help' for usage.\n`);
      return 2;
    }
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMain()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
