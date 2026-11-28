#!/usr/bin/env node
/**
 * `plantomics-download` 命令行：一行把一个或多个 URL 落到盘上。
 *
 * 传输本身永远是 curl/aria2c 的子进程；这里只解析参数、并发调度、打印交账位置。
 * 退出码：0 = 全部完成；1 = 有任务失败；2 = 用法错误。
 */

import { readFile } from 'node:fs/promises';

import { PACKAGE_VERSION } from '../core/package-version.js';
import {
  attachChecksums,
  downloadAll,
  DownloadError,
  type DownloadManifest,
  type DownloadOptions,
  type DownloadRequest,
  type DownloadTool,
} from './index.js';

const USAGE = `plantomics-download ${PACKAGE_VERSION} — 通用下载器（传输交给 curl/aria2c）

用法：
  node dist/download/cli.js <url> [<url> ...] [选项]

选项：
  -d, --dest <dir>          目标目录（所有任务都落这里）
      --cache-root <dir>    未给 --dest 时的缓存根（默认 ~/.cache/plantomics/downloads）
      --source <name>       未给 --dest 时的 <源> 目录（默认 URL 主机名）
      --date <YYYY-MM-DD>   未给 --dest 时的 <日期> 目录（默认今天）
      --rate <20M|500K|off> 限速，默认 20M
  -j, --concurrency <n>     并发，默认 4，硬上限 8
      --tool <curl|aria2c|auto>  传输工具，默认 curl；aria2c 缺失时自动降级 curl
      --expect-sha256 <hex>  预期 sha256（只能配一个 URL）
      --checksums <file>     sha256 清单，每行 "<sha256>  <文件名或 URL>"
      --json                 stdout 输出完整 manifest（默认只打摘要）
  -q, --quiet               不打印逐任务进度
  -h, --help                显示本帮助
  -v, --version             显示版本

示例：
  npm run build && npm run download -- 'https://example.org/a.vcf.gz' --dest /data/a
`;

interface Parsed {
  requests: DownloadRequest[];
  options: DownloadOptions;
  checksumsFile: string | null;
  expectSha256: string | null;
  json: boolean;
  quiet: boolean;
}

function parseArgs(argv: string[]): Parsed | { help: true } | { version: true } {
  const requests: DownloadRequest[] = [];
  const options: DownloadOptions = {};
  let checksumsFile: string | null = null;
  let expectSha256: string | null = null;
  let json = false;
  let quiet = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new DownloadError(`选项 ${arg} 缺少取值`);
      }
      i += 1;
      return value;
    };
    switch (arg) {
      case '-h':
      case '--help':
        return { help: true };
      case '-v':
      case '--version':
        return { version: true };
      case '-d':
      case '--dest':
        options.destDir = next();
        break;
      case '--cache-root':
        options.cacheRoot = next();
        break;
      case '--source':
        options.source = next();
        break;
      case '--date':
        options.date = next();
        break;
      case '--rate':
      case '--limit-rate':
        options.rateLimit = next();
        break;
      case '-j':
      case '--concurrency':
        options.concurrency = Number.parseInt(next(), 10);
        break;
      case '--tool': {
        const value = next();
        if (value !== 'curl' && value !== 'aria2c' && value !== 'auto') {
          throw new DownloadError(`--tool 只接受 curl / aria2c / auto，收到 ${value}`);
        }
        options.tool = value as DownloadTool;
        break;
      }
      case '--expect-sha256':
        expectSha256 = next();
        break;
      case '--checksums':
        checksumsFile = next();
        break;
      case '--json':
        json = true;
        break;
      case '-q':
      case '--quiet':
        quiet = true;
        break;
      case '--':
        for (let j = i + 1; j < argv.length; j += 1) requests.push({ url: argv[j] as string });
        i = argv.length;
        break;
      default:
        if (arg.startsWith('-')) throw new DownloadError(`未知选项：${arg}`);
        requests.push({ url: arg });
    }
  }

  if (expectSha256 !== null && requests.length !== 1) {
    throw new DownloadError('--expect-sha256 只能配一个 URL；多个 URL 请用 --checksums');
  }
  if (expectSha256 !== null) {
    requests[0] = { ...(requests[0] as DownloadRequest), sha256: expectSha256 };
  }
  return { requests, options, checksumsFile, expectSha256, json, quiet };
}

function readChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})[ \t]+(\S.*)$/.exec(line);
    if (!match) throw new DownloadError(`sha256 清单行无法解析：${line}`);
    map.set((match[2] as string).trim(), (match[1] as string).toLowerCase());
  }
  return map;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 'B';
  for (const candidate of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = candidate;
  }
  return `${value.toFixed(1)} ${unit}`;
}

function printSummary(manifest: DownloadManifest, quiet: boolean): void {
  process.stdout.write(
    `download: ${manifest.summary.completed}/${manifest.summary.total} 完成，` +
      `${formatBytes(manifest.summary.bytes)}，失败 ${manifest.summary.failed}\n`,
  );
  process.stdout.write(
    `工具：${manifest.settings.effective_tool}（${manifest.settings.tool_version}）` +
      ` · 限速 ${manifest.settings.rate_limit ?? 'off'} · 并发 ${manifest.settings.concurrency}` +
      ` · nice ${manifest.settings.nice ?? '-'} · ionice ${manifest.settings.ionice ?? '-'}\n`,
  );
  for (const task of manifest.tasks) {
    if (quiet && task.state === 'completed') continue;
    const mark = task.state === 'completed' ? '✓' : '✗';
    const extra = task.state === 'failed' ? ` — ${task.error ?? ''}` : task.path ? ` → ${task.path}` : '';
    process.stdout.write(
      `  ${mark} ${task.state} ${task.url} (${formatBytes(task.bytes_on_disk ?? 0)}` +
        `, ${task.elapsed_s}s, 断点 ${task.resume_count})${extra}\n`,
    );
  }
  process.stdout.write(`manifest: ${manifest.dest_dir}/manifest.json\n`);
  process.stdout.write(`log:      ${manifest.dest_dir}/download-log.md\n`);
}

async function main(): Promise<number> {
  let parsed: Parsed | { help: true } | { version: true };
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if ('help' in parsed) {
    process.stdout.write(USAGE);
    return 0;
  }
  if ('version' in parsed) {
    process.stdout.write(`plantomics-download ${PACKAGE_VERSION}\n`);
    return 0;
  }
  if (parsed.requests.length === 0) {
    process.stderr.write(`至少给一个 URL\n\n${USAGE}`);
    return 2;
  }

  if (parsed.checksumsFile) {
    let text: string;
    try {
      text = await readFile(parsed.checksumsFile, 'utf8');
    } catch (error) {
      process.stderr.write(`读不到 sha256 清单：${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    try {
      parsed.requests = attachChecksums(parsed.requests, readChecksums(text));
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }

  const controller = new AbortController();
  const onSignal = (signal: string) => {
    process.stderr.write(`收到 ${signal}，终止下载（.part 保留，可续传）…\n`);
    controller.abort();
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));

  const options: DownloadOptions = { ...parsed.options, signal: controller.signal };
  if (!parsed.quiet) {
    options.onEvent = (event) => {
      if (event.kind === 'task-start') return;
      process.stderr.write(`[download] ${event.message}\n`);
    };
  }

  let manifest: DownloadManifest;
  try {
    manifest = await downloadAll(parsed.requests, options);
  } catch (error) {
    process.stderr.write(`下载器失败：${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  } else {
    printSummary(manifest, parsed.quiet);
  }
  return manifest.summary.failed > 0 ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`未预期错误：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
