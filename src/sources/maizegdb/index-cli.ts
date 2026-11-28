#!/usr/bin/env node
/**
 * `npm run maizegdb:index`：从本地下载的官方批量文件生成 MaizeGDB 查询索引。
 *
 * 用法：
 *   npm run build && npm run maizegdb:index
 *   npm run build && npm run maizegdb:index -- --dir ~/.cache/plantomics/downloads/maizegdb/2026-11-24
 *   npm run build && npm run maizegdb:index -- --date 2026-11-24
 *
 * 只读本地缓存、只写本地缓存；不联网、不写仓库。
 */

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { cacheForDir, MAIZEGDB_SOURCE_LIST, maizegdbCacheRoot } from './cache.js';
import { buildMaizegdbIndex } from './index-build.js';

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

async function hasAllSources(dir: string): Promise<boolean> {
  for (const source of MAIZEGDB_SOURCE_LIST) {
    if (!(await isFile(path.join(dir, source.filename)))) return false;
  }
  return true;
}

async function latestDownloadDir(): Promise<string> {
  const root = maizegdbCacheRoot();
  const names = await readdir(root);
  const dates = names.filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().reverse();
  for (const date of dates) {
    const dir = path.join(root, date);
    if (await hasAllSources(dir)) return dir;
  }
  const urls = MAIZEGDB_SOURCE_LIST.map((source) => `\n  ${source.url}`).join('');
  throw new Error(
    `没有找到完整的 MaizeGDB 下载目录。先运行：\n`
      + `  npm run download --${urls}\n`
      + `    --source maizegdb --date <YYYY-MM-DD> --tool auto\n`
      + `再运行 npm run maizegdb:index`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      `用法：npm run maizegdb:index [-- --dir <缓存日期目录> | --date <YYYY-MM-DD>]\n`
        + `默认：${maizegdbCacheRoot()} 下最新含全部官方批量文件的日期目录\n`,
    );
    return;
  }
  const dir = args.dir
    ?? (args.date ? path.join(maizegdbCacheRoot(), args.date) : await latestDownloadDir());
  const cache = cacheForDir(dir);
  const result = await buildMaizegdbIndex({ dir });
  process.stdout.write([
    'MaizeGDB index built',
    `  dir:        ${cache.dir}`,
    `  genes:      ${result.counts.genes}（structures ${result.counts.structures}）`,
    `  loci:       ${result.counts.loci}`,
    `  expression: ${result.counts.expression}（tissues ${result.meta.tissues.length}）`,
    `  GO terms:   ${result.counts.go_terms}`,
    `  meta:       ${cache.metaPath}`,
  ].join('\n') + '\n');
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
