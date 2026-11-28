import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { cacheForDir, PantherCacheNotReadyError, PANTHER_PAINT, parsePantherAnnotationLine, readManifestTask, type PantherCache, type PantherIndex } from './cache.js';

/**
 * 从本地下载的 PAINT `.txt.gz` 生成两份本地文件：
 *   - `<dataset>.txt`（283 MB，gunzip 后的正文；按 family 排序，供字节区间读取）
 *   - `index.json`（约 0.6 MB，family → [start,end)）
 *
 * 只在本地缓存目录写；**不写仓库、不把正文读进上下文**。
 * 索引建好后，查询按 family 读几 KB，而不是扫描 283 MB。
 */

export interface BuildPantherIndexOptions {
  /** 下载目录（含 `<dataset>.txt.gz` 与 manifest.json）。 */
  dir: string;
  /**
   * 期望的 gz sha256；缺省用代码登记的常量。
   * 传 null 只用于测试（临时小文件），生产路径不要用它绕过校验。
   */
  expectedSha256?: string | null;
  /** 是否要求 manifest.json；默认 true（走计划中的下载器）。测试可关。 */
  requireManifest?: boolean;
}

export interface BuildPantherIndexResult {
  readonly cache: PantherCache;
  readonly index: PantherIndex;
  readonly sha256: string;
  readonly textBytes: number;
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

export async function buildPantherIndex(options: BuildPantherIndexOptions): Promise<BuildPantherIndexResult> {
  const cache = cacheForDir(options.dir);
  await mkdir(cache.dir, { recursive: true });

  let gzBytes: number;
  try {
    gzBytes = (await stat(cache.gzPath)).size;
  } catch {
    throw new PantherCacheNotReadyError(
      `PANTHER 缓存里没有 ${PANTHER_PAINT.gz}；先运行 npm run download -- ${PANTHER_PAINT.url} --source panther`,
      cache.dir,
    );
  }
  const expected = options.expectedSha256 === undefined ? PANTHER_PAINT.sha256 : options.expectedSha256;
  const sha = await sha256File(cache.gzPath);
  if (expected !== null && sha !== expected) {
    throw new PantherCacheNotReadyError(
      `PANTHER 下载文件 sha256=${sha}，与期望 ${expected} 不一致；上游可能已更新或文件不完整。`
        + '请按 manifest 重新下载后再建索引',
      cache.dir,
    );
  }
  if (options.requireManifest !== false) {
    const task = await readManifestTask(cache, PANTHER_PAINT.url);
    if (task.sha256 !== sha || task.bytes !== gzBytes) {
      throw new PantherCacheNotReadyError(
        `PANTHER manifest 记录 sha256=${task.sha256} / ${task.bytes} B，与文件 ${sha} / ${gzBytes} B 不一致`,
        cache.dir,
      );
    }
  }

  const tmpTxt = `${cache.txtPath}.tmp`;
  const tmpIndex = `${cache.indexPath}.tmp`;
  const families: Record<string, [number, number]> = {};
  let offset = 0;
  let lines = 0;
  let current: string | null = null;
  let start = 0;

  const output = createWriteStream(tmpTxt);
  const input = createReadStream(cache.gzPath).pipe(createGunzip());
  const reader = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (line === '') continue;
      const row = parsePantherAnnotationLine(line);
      if (row.family !== current) {
        if (current !== null) families[current] = [start, offset];
        if (current !== null && row.family <= current) {
          throw new PantherCacheNotReadyError(
            `PANTHER family 注释不是按 PTHR 升序（${current} → ${row.family}）；不能建单文件区间索引`,
            cache.dir,
          );
        }
        current = row.family;
        start = offset;
      }
      output.write(`${line}\n`);
      offset += Buffer.byteLength(line, 'utf8') + 1;
      lines += 1;
    }
    if (current !== null) families[current] = [start, offset];
    output.end();
    await finished(output);
  } catch (error) {
    reader.close();
    output.destroy();
    await finished(output).catch(() => undefined);
    await rm(tmpTxt, { force: true });
    throw error;
  }

  if (lines === 0 || Object.keys(families).length === 0) {
    await rm(tmpTxt, { force: true });
    throw new PantherCacheNotReadyError('PANTHER 家族注释文件是空的，不能建索引', cache.dir);
  }

  const index: PantherIndex = {
    version: 1,
    dataset: PANTHER_PAINT.dataset,
    source_url: PANTHER_PAINT.url,
    source_sha256: sha,
    source_bytes: gzBytes,
    text_file: PANTHER_PAINT.txt,
    text_bytes: offset,
    built_at: new Date().toISOString(),
    line_count: lines,
    family_count: Object.keys(families).length,
    families,
  };

  await rename(tmpTxt, cache.txtPath);
  await writeFile(tmpIndex, `${JSON.stringify(index)}\n`, 'utf8');
  await rename(tmpIndex, cache.indexPath);

  return { cache, index, sha256: sha, textBytes: offset };
}
