#!/usr/bin/env node
/**
 * `npm run onekg:index`：从本地缓存的 1001G 矩阵生成
 * `positions.i32` + `alt_counts.u16` + `accessions.json` + `genes.json` + `onekg-index.json`。
 *
 * 用法：
 *   npm run build && npm run onekg:index
 *   npm run build && npm run onekg:index -- --dir ~/.cache/plantomics/downloads/1001g/2026-11-24
 *   npm run build && npm run onekg:index -- --date 2026-11-24
 *
 * 只读本地缓存、只写本地缓存；不联网、不写仓库。
 */

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { cacheForDir, onekgCacheRoot, ONEKG_RELEASE } from './cache.js';
import { buildOnekgIndex } from './index-build.js';

interface Args {
  dir?: string;
  date?: string;
  keepExtracted?: boolean;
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
      case '--keep-extracted':
        args.keepExtracted = true;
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
  const root = onekgCacheRoot();
  const names = await readdir(root);
  const dates = names.filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().reverse();
  for (const date of dates) {
    const dir = path.join(root, date);
    if (await isFile(path.join(dir, ONEKG_RELEASE.matrix.file))) return dir;
  }
  throw new Error(
    `没有找到 ${ONEKG_RELEASE.matrix.file}。先运行：\n`
      + `  npm run download -- ${ONEKG_RELEASE.matrix.url} ${ONEKG_RELEASE.accessions.url} ${ONEKG_RELEASE.gff.url} --source 1001g`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      '用法：npm run onekg:index [-- --dir <下载目录> | --date <YYYY-MM-DD>] [--keep-extracted]\n',
    );
    return;
  }
  const dir = args.dir ?? (args.date
    ? path.join(onekgCacheRoot(), args.date)
    : await latestDownloadDir());
  const cache = cacheForDir(dir);
  process.stdout.write(`1001G 建索引：${cache.dir}\n`);
  const result = await buildOnekgIndex({
    dir: cache.dir,
    keepExtracted: args.keepExtracted === true,
  });
  const index = result.index;
  process.stdout.write(
    `完成：${index.n_variants.toLocaleString('en-US')} 个 imputed SNP × ${index.n_accessions} 个 accession；`
      + `基因 ${index.n_genes ? index.n_genes.toLocaleString('en-US') : '未建（缺 GFF3）'}；`
      + `chr1-5 行区间 ${index.chr_regions.map((region) => `${region.start}-${region.end}`).join(' / ')}\n`,
  );
  process.stdout.write(`索引：${cache.indexPath}\n`);
  process.stdout.write(`矩阵 sha256：${result.matrixSha256}\n`);
  process.stdout.write(`HDF5 md5：${result.hdf5Md5}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
