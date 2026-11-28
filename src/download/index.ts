/**
 * 通用下载器（编排层）。
 *
 * 分工写死：**传输交给 curl（默认）/ aria2c（可选）**，本文件只做编排——
 * 清单、指纹、状态、限速参数、原子落盘、交账（manifest.json + download-log.md）。
 * 这里不手写分块、续传、多连接：断点继续由 `curl -C -` / `aria2c --continue` 负责，
 * 我们只负责「该不该续、续到哪、失败怎么记账」。
 *
 * 文件内容一律不读进内存/上下文：sha256 走流式哈希，日志只记字节数与路径。
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import type { Readable } from 'node:stream';

/** 默认缓存根：`<cwd>/.cache` 会污染仓库，所以默认放用户缓存目录。 */
const DEFAULT_CACHE_ROOT = path.join(homedir(), '.cache', 'plantomics', 'downloads');
/** 默认限速；调用方可用 `--rate off` 关掉。 */
const DEFAULT_RATE = '20M';
/** 并发默认 4、硬上限 8（再大只会把上游和本机磁盘一起拖垮）。 */
const DEFAULT_CONCURRENCY = 4;
const HARD_MAX_CONCURRENCY = 8;
/** 单次 curl 连接超时；不设总时长，跨调用续传由调用方/外层 job 控制。 */
const CONNECT_TIMEOUT_S = '30';
/** 探测 Range 时允许的最大响应体：真支持 Range 只回 1 字节。 */
const RANGE_PROBE_MAX_BYTES = 65_536;

export class DownloadError extends Error {
  constructor(
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DownloadError';
  }
}

export interface DownloadRequest {
  url: string;
  /** 预期 sha256（hex）。给了就必须匹配，不匹配删除落盘并报错。 */
  sha256?: string;
  /** 覆盖自动推导的文件名（只允许单层文件名）。 */
  fileName?: string;
}

export type DownloadTool = 'curl' | 'aria2c' | 'auto';

export interface DownloadOptions {
  /** 目标目录；给了就所有任务都落这里。 */
  destDir?: string;
  /** 未给 destDir 时的缓存根，默认 `~/.cache/plantomics/downloads`。 */
  cacheRoot?: string;
  /** 未给 destDir 时的 `<源>` 目录名；默认用 URL 主机名。 */
  source?: string;
  /** 未给 destDir 时的 `<日期>` 目录名；默认本地日期 `YYYY-MM-DD`。 */
  date?: string;
  /** curl `--limit-rate` 值（如 `20M`、`500K`），`off` 关闭。 */
  rateLimit?: string;
  /** 1–8，默认 4；超过 8 按 8 处理并记 `concurrency_clamped`。 */
  concurrency?: number;
  /** 默认 curl；`auto` 有 aria2c 就用 aria2c；`aria2c` 缺失时自动降级 curl。 */
  tool?: DownloadTool;
  /** 运行时环境（用于找 curl/aria2c/nice/ionice）。 */
  env?: NodeJS.ProcessEnv;
  /** 测试注入：覆盖二进制路径。 */
  binaries?: { curl?: string; aria2c?: string };
  /** 取消信号：终止子进程并按失败记账。 */
  signal?: AbortSignal;
  /** 进度回调（给人看的行，不含文件内容）。 */
  onEvent?: (event: DownloadEvent) => void;
}

export interface DownloadEvent {
  kind: 'task-start' | 'task-resume' | 'task-restart' | 'task-done' | 'task-failed';
  url: string;
  message: string;
}

export interface DownloadTaskResult {
  url: string;
  /** 是否成功落盘并校验通过。 */
  state: 'completed' | 'failed';
  path: string | null;
  /** 本次调用写入的字节数（续传时是追加量）。 */
  bytes_downloaded: number;
  /** 落盘文件总字节数（成功时等于 total_bytes）。 */
  bytes_on_disk: number | null;
  total_bytes: number | null;
  elapsed_s: number;
  resume_count: number;
  resume_from_bytes: number;
  /** 服务端不回 206、只能从头下时为 true（不静默）。 */
  range_unsupported: boolean;
  http_status: number | null;
  sha256: string | null;
  expected_sha256: string | null;
  content_length_matches: boolean | null;
  tool: 'curl' | 'aria2c';
  tool_version: string;
  /** 本次是否因为目标文件已存在且校验通过而跳过。 */
  skipped: boolean;
  error: string | null;
  started_at: string;
  finished_at: string;
}

export interface DownloadManifest {
  version: 1;
  generated_at: string;
  dest_dir: string;
  settings: {
    requested_tool: DownloadTool;
    effective_tool: 'curl' | 'aria2c';
    tool_version: string;
    fallback: string | null;
    rate_limit: string | null;
    concurrency: number;
    nice: number | null;
    ionice: 'idle' | null;
    aria2c_available: boolean;
    curl_available: boolean;
    /** 并发被硬上限压过时写这里。 */
    notes: string[];
  };
  summary: {
    total: number;
    completed: number;
    failed: number;
    bytes: number;
    elapsed_s: number;
  };
  tasks: DownloadTaskResult[];
}

interface ToolInfo {
  bin: string;
  version: string;
}

interface Toolchain {
  curl: ToolInfo;
  aria2c: ToolInfo | null;
  nice: string | null;
  ionice: string | null;
  effective: 'curl' | 'aria2c';
  fallback: string | null;
  notes: string[];
}

interface Probe {
  http_status: number | null;
  head_status: number | null;
  content_length: number | null;
  accept_ranges: string | null;
  content_range: string | null;
  range_supported: boolean;
  range_probe_status: number | null;
  error: string | null;
}

interface Sidecar {
  url?: string;
  resume_count?: number;
  elapsed_s?: number;
  updated_at?: string;
}

/** aria2 控制文件（`.part.aria2`）里我们需要的可信进度。 */
interface Aria2ControlInfo {
  pieceLength: number;
  totalLength: number;
  /** 按已完成 piece + 在途 piece 的块位图算出的真实已下字节（不超过 totalLength）。 */
  completedBytes: number;
}

/** aria2 分块位图的块大小：16 KiB（控制文件里的 bitfield 按这个粒度记录）。 */
const ARIA2_BLOCK_SIZE = 16 * 1024;
/** infoHash 最长 20 字节（aria2 常量 INFO_HASH_LENGTH）。 */
const ARIA2_MAX_INFO_HASH_LENGTH = 20;

const RATE_RE = /^(?:\d+(?:\.\d+)?[KMG]?|off)$/;

export function normalizeRate(rate: string | undefined): string | null {
  const value = (rate ?? DEFAULT_RATE).trim();
  if (!RATE_RE.test(value)) {
    throw new DownloadError(`限速值不合法：${value}（形如 20M / 500K / off）`);
  }
  return value === 'off' ? null : value;
}

export function normalizeConcurrency(value: number | undefined): { value: number; clamped: boolean } {
  const requested = value ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new DownloadError(`并发数不合法：${String(value)}（1–${HARD_MAX_CONCURRENCY}）`);
  }
  return requested > HARD_MAX_CONCURRENCY
    ? { value: HARD_MAX_CONCURRENCY, clamped: true }
    : { value: requested, clamped: false };
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]?.trim() ?? '';
}

function versionOf(bin: string, env: NodeJS.ProcessEnv): string | null {
  const res = spawnSync(bin, ['--version'], { env, encoding: 'utf8', timeout: 10_000 });
  if (res.error || res.status !== 0) return null;
  return firstLine(res.stdout ?? '') || null;
}

function commandWorks(bin: string, args: string[], env: NodeJS.ProcessEnv): boolean {
  const res = spawnSync(bin, args, { env, encoding: 'utf8', timeout: 10_000 });
  return !res.error && res.status === 0;
}

/** 找工具、定传输层；`aria2c` 缺失/不可执行时按约定降级 curl 并留痕。 */
export function detectToolchain(options: DownloadOptions = {}): Toolchain {
  const env = options.env ?? process.env;
  const curlBin = options.binaries?.curl ?? 'curl';
  const ariaBin = options.binaries?.aria2c ?? 'aria2c';
  const curlVersion = versionOf(curlBin, env);
  if (curlVersion === null) {
    throw new DownloadError(`找不到可用的 curl（${curlBin}）；本下载器不接受 Node 手写传输`);
  }
  const ariaVersion = versionOf(ariaBin, env);
  const requested = options.tool ?? 'curl';
  const notes: string[] = [];
  let effective: 'curl' | 'aria2c';
  let fallback: string | null = null;

  if (requested === 'aria2c') {
    if (ariaVersion) {
      effective = 'aria2c';
    } else {
      effective = 'curl';
      fallback = 'aria2c_missing';
      notes.push('请求 aria2c 但系统未安装/不可执行，已自动降级 curl');
    }
  } else if (requested === 'auto' && ariaVersion) {
    effective = 'aria2c';
  } else {
    effective = 'curl';
    if (requested === 'auto') notes.push('未检测到 aria2c，使用 curl');
  }

  const nice = commandWorks('nice', ['-n', '19', '/bin/true'], env) ? 'nice' : null;
  if (!nice) notes.push('找不到可用的 nice，低优先级未启用');
  const ionice = commandWorks('ionice', ['-c3', '/bin/true'], env) ? 'ionice' : null;
  if (!ionice) notes.push('ionice 不可用（或容器无权设置），只保留 nice');

  return {
    curl: { bin: curlBin, version: curlVersion },
    aria2c: ariaVersion ? { bin: ariaBin, version: ariaVersion } : null,
    nice,
    ionice,
    effective,
    fallback,
    notes,
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message.includes('aborted'));
}

/** 运行子进程并收集 stdout/stderr；stdout 只在需要时收集。 */
function runProcess(
  bin: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; signal?: AbortSignal; captureStdout?: boolean; cwd?: string },
): Promise<{ code: number; stdout: string; stderr: string; aborted: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env: opts.env,
      cwd: opts.cwd,
      stdio: ['ignore', opts.captureStdout === false ? 'ignore' : 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const stdoutStream = child.stdout as Readable | null;
    stdoutStream?.on('data', (chunk: Buffer) => {
      if (stdout.length < 65_536) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 65_536) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ code: code ?? -1, stdout, stderr, aborted: aborted || (opts.signal?.aborted ?? false) });
    });
  });
}

function lastHeaderBlock(raw: string): Map<string, string> {
  const blocks = raw.split(/\r?\n\r?\n/).filter((block) => block.trim().length > 0);
  let block = '';
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (/^HTTP\//i.test((blocks[i] as string).trim())) {
      block = blocks[i] as string;
      break;
    }
  }
  const map = new Map<string, string>();
  for (const line of block.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) map.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
  }
  return map;
}

function toInt(value: string | undefined): number | null {
  if (value === undefined) return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * 探测远端：Content-Length、是否支持 Range、HEAD 状态。
 *
 * Range 探测用 `--max-filesize 64K` 兜底：若服务端忽略 Range 回 200 整包，
 * curl 会在超限时中止，不会把 2 GB 拉进 /dev/null。
 */
async function probeRemote(
  url: string,
  curlBin: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<Probe> {
  const base = ['-sS', '-L', '--max-time', '30', '--connect-timeout', '15', '--retry', '2', '--retry-delay', '2'];
  const probe = {
    http_status: null,
    head_status: null,
    content_length: null,
    accept_ranges: null,
    content_range: null,
    range_supported: false,
    range_probe_status: null,
    error: null,
  } as Probe;

  try {
    const head = await runProcess(
      curlBin,
      [...base, '-I', '-o', '/dev/null', '-D', '-', '-w', '\n__STATUS__%{http_code}\n', url],
      { env, signal },
    );
    const headers = lastHeaderBlock(head.stdout);
    const status = /__STATUS__(\d{3})/.exec(head.stdout)?.[1];
    probe.head_status = status ? Number.parseInt(status, 10) : null;
    probe.content_length = toInt(headers.get('content-length'));
    probe.accept_ranges = headers.get('accept-ranges') ?? null;
    if (head.code !== 0 && probe.content_length === null) {
      probe.error = `HEAD 失败（curl exit ${head.code}）：${firstLine(head.stderr)}`;
    }
  } catch (error) {
    probe.error = isAbortError(error) ? '已取消' : String(error);
  }

  try {
    const range = await runProcess(
      curlBin,
      [
        ...base,
        '--range',
        '0-0',
        '--max-filesize',
        String(RANGE_PROBE_MAX_BYTES),
        '-o',
        '/dev/null',
        '-D',
        '-',
        '-w',
        '\n__STATUS__%{http_code}\n',
        url,
      ],
      { env, signal },
    );
    const headers = lastHeaderBlock(range.stdout);
    probe.range_probe_status = toInt(/__STATUS__(\d{3})/.exec(range.stdout)?.[1]);
    probe.http_status = probe.range_probe_status ?? probe.head_status;
    probe.accept_ranges = probe.accept_ranges ?? headers.get('accept-ranges') ?? null;
    probe.content_range = headers.get('content-range') ?? null;
    const fromRange = /bytes\s+\d+-\d+\/(\d+)/.exec(probe.content_range ?? '')?.[1];
    if (fromRange !== undefined) probe.content_length = Number.parseInt(fromRange, 10);
    if (probe.content_length === null) probe.content_length = toInt(headers.get('content-length'));
    probe.range_supported = probe.range_probe_status === 206;
  } catch (error) {
    probe.error = probe.error ?? (isAbortError(error) ? '已取消' : String(error));
  }

  if (probe.http_status === null && probe.error === null) probe.error = '探测未拿到 HTTP 状态';
  return probe;
}

async function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function countBits(buffer: Buffer): number {
  let count = 0;
  for (const byte of buffer) {
    let value = byte;
    while (value > 0) {
      count += value & 1;
      value >>= 1;
    }
  }
  return count;
}

/**
 * 解析 aria2 控制文件（`.part.aria2`）。
 *
 * aria2c 的 `.part` 表观尺寸是稀疏/预扩展的，不等于真实已下字节；控制文件里的
 * piece 位图 + 在途 piece 块位图才是 aria2 自己记录的进度。格式（version 1，
 * 网络字节序）见 aria2 `DefaultBtProgressInfoFile::save()`：
 *   version(2) extension(4) infoHashLength(4) infoHash infoHashLength 字节
 *   pieceLength(4) totalLength(8) uploadLength(8) bitfieldLength(4) bitfield
 *   numInFlightPiece(4) 每个 in-flight：index(4) length(4) bitfieldLength(4) bitfield
 *
 * 任何字段越界/不一致都返回 null——宁可不续传，也不拿不可信的进度充数。
 */
function parseAria2ControlFile(buffer: Buffer): Aria2ControlInfo | null {
  try {
    let offset = 0;
    const need = (bytes: number): boolean => offset + bytes <= buffer.length;
    if (!need(2)) return null;
    const version = buffer.readUInt16BE(offset);
    offset += 2;
    // version 0 是远古的本机字节序格式；只信 version 1。
    if (version !== 1) return null;
    if (!need(4)) return null; // extension
    offset += 4;
    if (!need(4)) return null;
    const infoHashLength = buffer.readUInt32BE(offset);
    offset += 4;
    if (infoHashLength > ARIA2_MAX_INFO_HASH_LENGTH || !need(infoHashLength)) return null;
    offset += infoHashLength;
    if (!need(4)) return null;
    const pieceLength = buffer.readUInt32BE(offset);
    offset += 4;
    if (pieceLength === 0) return null;
    if (!need(8)) return null;
    const totalLength = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
    if (!need(8)) return null; // uploadLength
    offset += 8;
    if (!need(4)) return null;
    const bitfieldLength = buffer.readUInt32BE(offset);
    offset += 4;
    const pieceCount = Math.ceil(totalLength / pieceLength);
    if (bitfieldLength !== Math.ceil(pieceCount / 8) || !need(bitfieldLength)) return null;
    const bitfield = buffer.subarray(offset, offset + bitfieldLength);
    offset += bitfieldLength;
    if (!need(4)) return null;
    const numInFlight = buffer.readUInt32BE(offset);
    offset += 4;

    let completed = countBits(bitfield) * pieceLength;
    for (let i = 0; i < numInFlight; i += 1) {
      if (!need(12)) return null;
      const index = buffer.readUInt32BE(offset);
      offset += 4;
      const length = buffer.readUInt32BE(offset);
      offset += 4;
      const inFlightBitfieldLength = buffer.readUInt32BE(offset);
      offset += 4;
      if (!need(inFlightBitfieldLength)) return null;
      const inFlightBitfield = buffer.subarray(offset, offset + inFlightBitfieldLength);
      offset += inFlightBitfieldLength;
      const pieceStart = index * pieceLength;
      const pieceLengthLeft = Math.max(0, Math.min(length || pieceLength, totalLength - pieceStart));
      // 块位图按 16 KiB 记；最后一块可能不足 16 KiB，按 piece 实际剩余长度截断。
      completed += Math.min(countBits(inFlightBitfield) * ARIA2_BLOCK_SIZE, pieceLengthLeft);
    }
    return {
      pieceLength,
      totalLength,
      completedBytes: Math.min(completed, totalLength),
    };
  } catch {
    return null;
  }
}

async function readAria2ControlFile(file: string): Promise<Aria2ControlInfo | null> {
  try {
    return parseAria2ControlFile(await readFile(file));
  } catch {
    return null;
  }
}

async function writeFileAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, file);
}

function safeFileName(name: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(name);
    } catch {
      return name;
    }
  })();
  return decoded.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').replace(/^\.+/, '') || 'download';
}

export function fileNameFor(url: string, explicit?: string): string {
  if (explicit) return safeFileName(explicit);
  try {
    const parsed = new URL(url);
    const base = path.posix.basename(parsed.pathname);
    if (base && base !== '/' && base !== '.') return safeFileName(base);
  } catch {
    // 无效 URL 交给 curl 报错；这里只保证文件名有值
  }
  const digest = createHash('sha1').update(url).digest('hex').slice(0, 12);
  return `download-${digest}`;
}

function sanitizeSource(source: string): string {
  return safeFileName(source).replace(/\s+/g, '-');
}

function localDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function prefixFor(tools: Toolchain): string[] {
  const prefix: string[] = [];
  if (tools.nice) prefix.push(tools.nice, '-n', '19');
  if (tools.ionice) prefix.push(tools.ionice, '-c3');
  return prefix;
}

/** 从 curl 的 `-w` 输出里取本次调用的状态码与平均速率。 */
function parseCurlStats(stdout: string): { httpStatus: number | null; speed: number | null; time: number | null } {
  const match = /__CURL__(\d{3})\t(\d+)\t([\d.]+)\t([\d.]+)/.exec(stdout);
  if (!match) return { httpStatus: null, speed: null, time: null };
  return {
    httpStatus: Number.parseInt(match[1] as string, 10),
    speed: Number.parseFloat(match[4] as string),
    time: Number.parseFloat(match[3] as string),
  };
}

interface RunOutcome {
  code: number;
  stderr: string;
  httpStatus: number | null;
  speed: number | null;
  time: number | null;
  aborted: boolean;
}

async function transferWithCurl(
  url: string,
  partPath: string,
  rate: string | null,
  tools: Toolchain,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<RunOutcome> {
  const args = [
    '--fail',
    '--location',
    '--create-dirs',
    '--retry',
    '5',
    '--retry-all-errors',
    '--retry-delay',
    '5',
    '--connect-timeout',
    CONNECT_TIMEOUT_S,
  ];
  if (rate) args.push('--limit-rate', rate);
  args.push(
    '-C',
    '-',
    '-o',
    partPath,
    '--silent',
    '--show-error',
    '--write-out',
    '\n__CURL__%{http_code}\t%{size_download}\t%{time_total}\t%{speed_download}\n',
    url,
  );
  const argv = [...prefixFor(tools), tools.curl.bin, ...args];
  const res = await runProcess(argv[0] as string, argv.slice(1), { env, signal });
  const stats = parseCurlStats(res.stdout);
  return { code: res.code, stderr: res.stderr, ...stats, aborted: res.aborted };
}

async function transferWithAria2(
  url: string,
  partPath: string,
  rate: string | null,
  tools: Toolchain,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<RunOutcome> {
  if (!tools.aria2c) throw new DownloadError('aria2c 不可用');
  const dir = path.dirname(partPath);
  const name = path.basename(partPath);
  const args = [
    '--continue=true',
    '--max-connection-per-server=8',
    '--split=8',
    '--min-split-size=1M',
    `--dir=${dir}`,
    `--out=${name}`,
    '--allow-overwrite=true',
    '--auto-file-renaming=false',
    '--file-allocation=none',
    '--max-tries=5',
    '--retry-wait=5',
    '--connect-timeout=30',
    '--summary-interval=0',
    '--console-log-level=warn',
    '--download-result=hide',
  ];
  if (rate) args.push(`--max-overall-download-limit=${rate}`);
  args.push(url);
  const res = await runProcess(tools.aria2c.bin, args, { env, signal });
  return {
    code: res.code,
    stderr: res.stderr,
    httpStatus: null,
    speed: null,
    time: null,
    aborted: res.aborted,
  };
}

function destFor(
  req: DownloadRequest,
  options: DownloadOptions,
): { dir: string; finalPath: string } {
  const dir = options.destDir
    ? path.resolve(options.destDir)
    : path.join(
        path.resolve(options.cacheRoot ?? DEFAULT_CACHE_ROOT),
        sanitizeSource(options.source ?? (() => {
          try {
            return new URL(req.url).hostname || 'unknown';
          } catch {
            return 'unknown';
          }
        })()),
        options.date ?? localDate(),
      );
  return { dir, finalPath: path.join(dir, fileNameFor(req.url, req.fileName)) };
}

/**
 * 同一批任务里两个 URL 落到同一路径时，保留第一个名字，其余加 URL 指纹后缀。
 * 不做这一步，第二个任务会覆盖第一个（或续传错文件）。
 */
function disambiguateDestinations(
  requests: DownloadRequest[],
  options: DownloadOptions,
): { requests: DownloadRequest[]; renamed: number } {
  const used = new Set<string>();
  let renamed = 0;
  const prepared = requests.map((req) => {
    const { dir, finalPath } = destFor(req, options);
    if (!used.has(finalPath)) {
      used.add(finalPath);
      return req;
    }
    const name = fileNameFor(req.url, req.fileName);
    const ext = path.extname(name);
    const stem = ext && name !== ext ? name.slice(0, -ext.length) : name;
    const digest = createHash('sha1').update(req.url).digest('hex').slice(0, 8);
    const renamedName = `${stem}-${digest}${ext}`;
    used.add(path.join(dir, renamedName));
    renamed += 1;
    return { ...req, fileName: renamedName };
  });
  return { requests: prepared, renamed };
}

function validateRequest(req: DownloadRequest, index: number): void {
  if (!req.url || !/^https?:\/\//i.test(req.url)) {
    throw new DownloadError(`第 ${index + 1} 个 URL 不合法：${req.url || '(空)'}（只支持 http/https）`);
  }
  if (req.sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(req.sha256)) {
    throw new DownloadError(`第 ${index + 1} 个 URL 的预期 sha256 不合法：${req.sha256}`);
  }
}

interface TaskContext {
  options: DownloadOptions;
  tools: Toolchain;
  rate: string | null;
  env: NodeJS.ProcessEnv;
  emit: (event: DownloadEvent) => void;
  signal: AbortSignal | undefined;
}

async function runTask(req: DownloadRequest, ctx: TaskContext): Promise<DownloadTaskResult> {
  const startedAt = new Date();
  const startedMs = Date.now();
  const { dir, finalPath } = destFor(req, ctx.options);
  const partPath = `${finalPath}.part`;
  const sidecarPath = `${partPath}.state.json`;
  const result: DownloadTaskResult = {
    url: req.url,
    state: 'failed',
    path: null,
    bytes_downloaded: 0,
    bytes_on_disk: null,
    total_bytes: null,
    elapsed_s: 0,
    resume_count: 0,
    resume_from_bytes: 0,
    range_unsupported: false,
    http_status: null,
    sha256: null,
    expected_sha256: req.sha256 ? req.sha256.toLowerCase() : null,
    content_length_matches: null,
    tool: ctx.tools.effective,
    tool_version:
      ctx.tools.effective === 'aria2c' ? (ctx.tools.aria2c?.version ?? '') : ctx.tools.curl.version,
    skipped: false,
    error: null,
    started_at: startedAt.toISOString(),
    finished_at: startedAt.toISOString(),
  };

  const finish = (patch: Partial<DownloadTaskResult>): DownloadTaskResult => {
    Object.assign(result, patch);
    result.elapsed_s = Math.round(((Date.now() - startedMs) / 1000) * 1000) / 1000;
    result.finished_at = new Date().toISOString();
    return result;
  };

  try {
    await mkdir(dir, { recursive: true });
    ctx.emit({ kind: 'task-start', url: req.url, message: `开始 → ${finalPath}` });
    const probe = await probeRemote(req.url, ctx.tools.curl.bin, ctx.env, ctx.signal);
    result.total_bytes = probe.content_length;
    result.http_status = probe.http_status;

    // 已完成且校验通过 → 幂等跳过（重复调用不重下 2 GB）。
    const existing = await stat(finalPath).catch(() => null);
    if (existing?.isFile()) {
      const existingSha = await hashFile(finalPath);
      const sizeOk = result.total_bytes === null || existing.size === result.total_bytes;
      const shaOk = result.expected_sha256 === null || existingSha === result.expected_sha256;
      if (sizeOk && shaOk) {
        ctx.emit({ kind: 'task-done', url: req.url, message: `已存在且校验通过，跳过（${existing.size} B）` });
        return finish({
          state: 'completed',
          path: finalPath,
          bytes_on_disk: existing.size,
          sha256: existingSha,
          content_length_matches: result.total_bytes === null ? null : true,
          skipped: true,
        });
      }
      ctx.emit({ kind: 'task-restart', url: req.url, message: '已有文件校验不通过，删除后重下' });
      await rm(finalPath, { force: true });
    }

    const part = await stat(partPath).catch(() => null);
    let partSize = part?.isFile() ? part.size : 0;
    const sidecar = (await readJson<Sidecar>(sidecarPath)) ?? {};
    let resumeCount = Number.isInteger(sidecar.resume_count) ? (sidecar.resume_count as number) : 0;

    // curl 顺序写，.part 尺寸可以当已下字节；aria2c 8 连接会 ftruncate/预扩展，
    // 表观尺寸只跟最高写入位置有关，不等于真实已下字节（此前的回归）。
    const isAria2c = ctx.tools.effective === 'aria2c';
    const ariaControlPath = `${partPath}.aria2`;
    let ariaControl = isAria2c ? await readAria2ControlFile(ariaControlPath) : null;

    if (isAria2c && partSize === 0 && ariaControl !== null) {
      // 没有 .part 的控制文件是上一轮遗留，留着会让 aria2c 误判续传起点。
      ariaControl = null;
      await rm(ariaControlPath, { force: true });
    }

    if (result.total_bytes !== null && partSize > result.total_bytes) {
      await rm(partPath, { force: true });
      await rm(sidecarPath, { force: true });
      if (isAria2c) await rm(ariaControlPath, { force: true });
      partSize = 0;
      ariaControl = null;
    }

    // 已下满但还没 rename（上次在 rename 前被杀）→ 直接校验收尾。
    // 仅 curl：顺序写的 size 可信；aria2c 的表观尺寸可能是稀疏扩展，不能当“已下满”。
    if (!isAria2c && result.total_bytes !== null && partSize === result.total_bytes && partSize > 0) {
      const sha = await hashFile(partPath);
      if (result.expected_sha256 !== null && sha !== result.expected_sha256) {
        await rm(partPath, { force: true });
        await rm(sidecarPath, { force: true });
        throw new DownloadError('部分文件已满但 sha256 不匹配，已删除并拒绝落盘', { sha256: sha });
      }
      await rename(partPath, finalPath);
      await rm(sidecarPath, { force: true });
      return finish({
        state: 'completed',
        path: finalPath,
        bytes_on_disk: partSize,
        sha256: sha,
        content_length_matches: true,
      });
    }

    let resumeFrom = 0;
    if (isAria2c) {
      const controlUsable =
        ariaControl !== null &&
        (result.total_bytes === null || ariaControl.totalLength === result.total_bytes);
      if (partSize > 0 && !controlUsable) {
        if (result.total_bytes !== null && partSize === result.total_bytes) {
          // 没有 .aria2 控制文件就无法证明这 4 GB 真的写过；aria2c 自己也会把表观尺寸当完成直接 exit 0。
          await rm(partPath, { force: true });
          await rm(sidecarPath, { force: true });
          await rm(ariaControlPath, { force: true });
          throw new DownloadError(
            'aria2c 通道拒绝把表观尺寸等于 Content-Length 的 .part 当完成品：缺 .aria2 控制文件，无法确认真实已下载字节；已删除不可信 .part，请重新下载',
            { part_bytes: partSize, total_bytes: result.total_bytes },
          );
        }
        ctx.emit({
          kind: 'task-restart',
          url: req.url,
          message: `现有 .part 缺可用的 .aria2 控制文件（表观 ${partSize} B），无法确认真实进度，已删除并从 0 重下`,
        });
        await rm(partPath, { force: true });
        await rm(sidecarPath, { force: true });
        await rm(ariaControlPath, { force: true });
        partSize = 0;
      } else if (ariaControl !== null && controlUsable && partSize > 0) {
        resumeFrom = Math.max(
          0,
          Math.min(ariaControl.completedBytes, result.total_bytes ?? ariaControl.totalLength),
        );
      }
    } else {
      resumeFrom = partSize > 0 && probe.range_supported ? partSize : 0;
    }

    if (partSize > 0 && !probe.range_supported) {
      result.range_unsupported = true;
      ctx.emit({
        kind: 'task-restart',
        url: req.url,
        message: `上游不支持 Range（探测 ${probe.range_probe_status ?? '?'}），按约定从头下并记 range_unsupported`,
      });
      await rm(partPath, { force: true });
      await rm(sidecarPath, { force: true });
      if (isAria2c) await rm(ariaControlPath, { force: true });
      partSize = 0;
      resumeFrom = 0;
    }
    if (resumeFrom > 0) {
      resumeCount += 1;
      ctx.emit({
        kind: 'task-resume',
        url: req.url,
        message: `从 ${resumeFrom} B 续传（第 ${resumeCount} 次续传）`,
      });
    }
    result.resume_from_bytes = resumeFrom;
    result.resume_count = resumeCount;

    await writeFile(
      sidecarPath,
      JSON.stringify(
        {
          url: req.url,
          resume_count: resumeCount,
          part_bytes_at_start: resumeFrom,
          total_bytes: result.total_bytes,
          updated_at: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    );

    const transferStart = Date.now();
    const outcome =
      ctx.tools.effective === 'aria2c'
        ? await transferWithAria2(req.url, partPath, ctx.rate, ctx.tools, ctx.env, ctx.signal)
        : await transferWithCurl(req.url, partPath, ctx.rate, ctx.tools, ctx.env, ctx.signal);
    const elapsed = (Date.now() - transferStart) / 1000;

    if (outcome.aborted) throw new DownloadError('已被取消（保留 .part，下次可续）');
    if (outcome.code !== 0) {
      throw new DownloadError(
        `${ctx.tools.effective} exit ${outcome.code}：${firstLine(outcome.stderr) || outcome.stderr.slice(0, 200)}`,
      );
    }

    const after = await stat(partPath);
    // 只有可信起点：curl 的顺序写尺寸，或 aria2c 控制文件里的已完成字节；不再取 .part 表观尺寸。
    result.bytes_downloaded = Math.max(0, after.size - resumeFrom);
    result.bytes_on_disk = after.size;
    result.http_status = outcome.httpStatus ?? (resumeFrom > 0 ? 206 : 200);
    result.content_length_matches =
      result.total_bytes === null ? null : after.size === result.total_bytes;
    if (result.content_length_matches === false) {
      await rm(partPath, { force: true });
      await rm(sidecarPath, { force: true });
      throw new DownloadError(
        `落盘字节与 Content-Length 不一致：${after.size} != ${String(result.total_bytes)}；已删除 .part`,
      );
    }

    const sha = await hashFile(partPath);
    result.sha256 = sha;
    if (result.expected_sha256 !== null && sha !== result.expected_sha256) {
      await rm(partPath, { force: true });
      await rm(sidecarPath, { force: true });
      throw new DownloadError(
        `sha256 不匹配：期望 ${result.expected_sha256}，实际 ${sha}；已删除落盘文件`,
      );
    }

    await rename(partPath, finalPath);
    await rm(sidecarPath, { force: true });
    ctx.emit({
      kind: 'task-done',
      url: req.url,
      message: `完成 ${after.size} B，${elapsed.toFixed(1)} s`,
    });
    return finish({
      state: 'completed',
      path: finalPath,
      sha256: sha,
      bytes_on_disk: after.size,
    });
  } catch (error) {
    const message = isAbortError(error) ? '已取消（保留 .part，下次可续）' : error instanceof Error ? error.message : String(error);
    result.error = message;
    ctx.emit({ kind: 'task-failed', url: req.url, message });
    return finish({});
  }
}

function summaryOf(tasks: DownloadTaskResult[]): DownloadManifest['summary'] {
  return {
    total: tasks.length,
    completed: tasks.filter((task) => task.state === 'completed').length,
    failed: tasks.filter((task) => task.state === 'failed').length,
    bytes: tasks.reduce((sum, task) => sum + (task.bytes_on_disk ?? 0), 0),
    elapsed_s: Math.round(tasks.reduce((sum, task) => sum + task.elapsed_s, 0) * 1000) / 1000,
  };
}

function taskKey(task: Pick<DownloadTaskResult, 'url' | 'path'>): string {
  return `${task.url}\u0000${task.path ?? ''}`;
}

/** 人类可读交账：表格 + 失败明细；正文只含元数据，不含文件内容。 */
export function renderDownloadLog(manifest: DownloadManifest): string {
  const lines: string[] = [];
  lines.push('# 下载记录 / download log');
  lines.push('');
  lines.push(`- 生成时间：${manifest.generated_at}`);
  lines.push(`- 目录：\`${manifest.dest_dir}\``);
  lines.push(
    `- 工具：${manifest.settings.effective_tool} \`${manifest.settings.tool_version}\`` +
      `${manifest.settings.fallback ? `（降级：${manifest.settings.fallback}）` : ''}`,
  );
  lines.push(
    `- 限速：${manifest.settings.rate_limit ?? 'off'}；nice：${manifest.settings.nice ?? '未启用'}；` +
      `ionice：${manifest.settings.ionice ?? '未启用'}；并发：${manifest.settings.concurrency}`,
  );
  lines.push(
    `- 汇总：${manifest.summary.completed}/${manifest.summary.total} 完成，` +
      `${manifest.summary.bytes} B，失败 ${manifest.summary.failed}`,
  );
  lines.push('');
  lines.push('| # | URL | 状态 | HTTP | 字节 | 总字节 | sha256 | 耗时(s) | 断点数 | 落盘路径 | 工具 |');
  lines.push('|---:|---|---|---:|---:|---:|---|---:|---:|---|---|');
  manifest.tasks.forEach((task, index) => {
    lines.push(
      `| ${index + 1} | ${task.url} | ${task.state}${task.skipped ? '（已存在跳过）' : ''} | ` +
        `${task.http_status ?? '-'} | ${task.bytes_on_disk ?? 0} | ${task.total_bytes ?? '-'} | ` +
        `${task.sha256 ?? '-'} | ${task.elapsed_s} | ${task.resume_count} | ` +
        `${task.path ? `\`${task.path}\`` : '-'} | ${task.tool} |`,
    );
  });
  const failures = manifest.tasks.filter((task) => task.state === 'failed');
  if (failures.length > 0) {
    lines.push('');
    lines.push('## 失败明细');
    for (const task of failures) {
      lines.push(`- ${task.url}：${task.error ?? '未知错误'}`);
    }
  }
  const notes = manifest.settings.notes.filter((note) => note.length > 0);
  if (notes.length > 0) {
    lines.push('');
    lines.push('## 备注');
    for (const note of notes) lines.push(`- ${note}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * 下载一批 URL。每个 URL 一个独立任务；单个失败不拖垮其它任务。
 * 结束后写 `manifest.json` 与 `download-log.md`，并把历史任务合并进 manifest。
 */
export async function downloadAll(
  requests: DownloadRequest[],
  options: DownloadOptions = {},
): Promise<DownloadManifest> {
  if (requests.length === 0) throw new DownloadError('至少给一个 URL');
  requests.forEach((req, index) => validateRequest(req, index));
  const rate = normalizeRate(options.rateLimit);
  const concurrency = normalizeConcurrency(options.concurrency);
  const tools = detectToolchain(options);
  const env = options.env ?? process.env;
  const notes = [...tools.notes];
  if (concurrency.clamped) notes.push(`并发请求超过硬上限，已压到 ${HARD_MAX_CONCURRENCY}`);
  const prepared = disambiguateDestinations(requests, options);
  if (prepared.renamed > 0) notes.push(`同批任务重名，已为 ${prepared.renamed} 个文件加 URL 指纹后缀`);
  const manifestDir = prepared.requests[0]
    ? destFor(prepared.requests[0], options).dir
    : process.cwd();
  const ctx: TaskContext = {
    options,
    tools,
    rate,
    env,
    emit: options.onEvent ?? (() => {}),
    signal: options.signal,
  };

  const results: DownloadTaskResult[] = new Array(prepared.requests.length);
  let cursor = 0;
  const workerCount = Math.min(concurrency.value, prepared.requests.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (ctx.signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      if (index >= prepared.requests.length) return;
      const req = prepared.requests[index] as DownloadRequest;
      results[index] = await runTask(req, ctx);
    }
  });
  await Promise.all(workers);

  const manifestPath = path.join(path.resolve(manifestDir), 'manifest.json');
  const previous = (await readJson<DownloadManifest>(manifestPath)) ?? null;
  const current = results.filter((task): task is DownloadTaskResult => task !== undefined);
  const currentKeys = new Set(current.map((task) => taskKey(task)));
  const retained = (previous?.tasks ?? []).filter((task) => !currentKeys.has(taskKey(task)));
  const tasks = [...current, ...retained];
  const manifest: DownloadManifest = {
    version: 1,
    generated_at: new Date().toISOString(),
    dest_dir: path.resolve(manifestDir),
    settings: {
      requested_tool: options.tool ?? 'curl',
      effective_tool: tools.effective,
      tool_version: tools.effective === 'aria2c' ? (tools.aria2c?.version ?? '') : tools.curl.version,
      fallback: tools.fallback,
      rate_limit: rate,
      concurrency: concurrency.value,
      nice: tools.nice ? 19 : null,
      ionice: tools.ionice ? 'idle' : null,
      aria2c_available: tools.aria2c !== null,
      curl_available: true,
      notes,
    },
    summary: summaryOf(tasks),
    tasks,
  };
  await mkdir(path.resolve(manifestDir), { recursive: true });
  await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFileAtomic(path.join(path.resolve(manifestDir), 'download-log.md'), renderDownloadLog(manifest));
  return manifest;
}

/** 供 CLI 复用：把用户给的 sha256/文件映射到请求上。 */
export function attachChecksums(
  requests: DownloadRequest[],
  checksums: Map<string, string>,
): DownloadRequest[] {
  return requests.map((req) => {
    if (req.sha256) return req;
    const byUrl = checksums.get(req.url);
    const byName = checksums.get(fileNameFor(req.url, req.fileName));
    const sha256 = byUrl ?? byName;
    return sha256 ? { ...req, sha256 } : req;
  });
}
