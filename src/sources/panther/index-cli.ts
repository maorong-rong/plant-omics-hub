#!/usr/bin/env node
/**
 * `npm run panther:index`：从本地缓存的 PAINT `.txt.gz` 生成
 * `<dataset>.txt` + `index.json`（family → 字节区间）。
 *
 * 用法：
 *   npm run build && npm run panther:index
 *   npm run build && npm run panther:index -- --dir ~/.cache/plantomics/downloads/panther/2026-11-23
 *   npm run build && npm run panther:index -- --date 2026-11-23
 *
 * 只读本地缓存、只写本地缓存；不联网、不写仓库。
 */

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { cacheForDir, pantherCacheRoot, PANTHER_PAINT } from './cache.js';
import { buildPantherIndex } from './index-build.js';

interface Args {
  dir?: string;
  date?: string;
  help?: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const next = (): string => {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`选项 ${arg} 缺少取值`);
      index += 1;
      return value;
    };
    switch (arg) {
      case '--dir':
      case '-d':
        args.dir = next();
        break;
      case '--date':
        args.date = next();
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new Error(`未知选项 ${arg}`);
    }
  }
  return args;
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function latestDownloadDir(): Promise<string> {
  const root = pantherCacheRoot();
  const names = await readdir(root);
  const dates = names.filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().reverse();
  for (const date of dates) {
    const dir = path.join(root, date);
    if (await isFile(path.join(dir, PANTHER_PAINT.gz))) return dir;
  }
  throw new Error(
    `没有找到 ${PANTHER_PAINT.gz}。先运行：\n`
      + `  npm run download -- ${PANTHER_PAINT.url} --source panther --expect-sha256 ${PANTHER_PAINT.sha256}`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      `用法：npm run panther:index [-- --dir <缓存日期目录> | --date <YYYY-MM-DD>]\n`
        + `默认：${pantherCacheRoot()} 下最新含 ${PANTHER_PAINT.gz} 的日期目录\n`,
    );
    return;
  }
  const dir = args.dir
    ?? (args.date ? path.join(pantherCacheRoot(), args.date) : await latestDownloadDir());
  const cache = cacheForDir(dir);
  const result = await buildPantherIndex({ dir });
  process.stdout.write([
    'PANTHER family index built',
    `  dir:   ${cache.dir}`,
    `  gz:    ${cache.gzPath} (${result.index.source_bytes} B, sha256 ${result.sha256})`,
    `  txt:   ${cache.txtPath} (${result.textBytes} B)`,
    `  index: ${cache.indexPath} (${result.index.family_count} families / ${result.index.line_count} lines)`,
  ].join('\n') + '\n');
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
