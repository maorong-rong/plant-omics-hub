import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

import {
  cacheForDir,
  OnekgCacheNotReadyError,
  ONEKG_RELEASE,
  readOnekgIndex,
  type OnekgAccession,
  type OnekgCache,
  type OnekgGene,
  type OnekgIndex,
} from './cache.js';

/**
 * 从本地下载的 1001G SNP 矩阵生成三个扁平索引：
 *   - `positions.i32`（10,709,949 × int32，42.8 MB）
 *   - `alt_counts.u16`（10,709,949 × uint16，21.4 MB；每行 value=1 的 accession 数）
 *   - `accessions.json`（1,135 条 accession 元数据；来自官方 1135 表）
 *   - `genes.json`（可选；TAIR10 基因坐标，来自 Ensembl Plants release 57，不是 1001G 发布物）
 *
 * HDF5 的读取交给本机 python3 + h5py（只在建索引时用）；全部写本地缓存，
 * **不写仓库、不把矩阵读进上下文、不联网**。
 */

export interface BuildOnekgIndexOptions {
  /** 下载目录（含 1001_SNP_MATRIX.tar.gz / accessions / 可选 GFF3）。 */
  dir: string;
  /** 期望的矩阵 tar sha256；缺省用代码登记值。传 null 只用于测试。 */
  expectedMatrixSha256?: string | null;
  /** 是否要求 manifest.json 里有一条与 URL/sha/bytes 一致的下载记录；默认 true。 */
  requireManifest?: boolean;
  /** 建完是否保留解压出的 877 MB HDF5；默认删除（tar 还在，可重建）。 */
  keepExtracted?: boolean;
}

export interface BuildOnekgIndexResult {
  readonly cache: OnekgCache;
  readonly index: OnekgIndex;
  readonly matrixSha256: string;
  readonly hdf5Md5: string;
}

export function sha256File(file: string): Promise<string> {
  return digestFile(file, 'sha256');
}

export function md5File(file: string): Promise<string> {
  return digestFile(file, 'md5');
}

async function digestFile(file: string, algorithm: 'sha256' | 'md5'): Promise<string> {
  const hash = createHash(algorithm);
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

async function fileSize(file: string): Promise<number> {
  return (await stat(file)).size;
}

async function readManifestTask(dir: string, url: string): Promise<{ sha256: string; bytes: number }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    throw new OnekgCacheNotReadyError(
      '1001G 下载目录里没有可读的 manifest.json；请用 npm run download 下载（不要手动 curl 进来）',
      dir,
    );
  }
  const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  const tasks = root?.tasks;
  if (!Array.isArray(tasks)) {
    throw new OnekgCacheNotReadyError('1001G manifest.json 缺少 tasks 数组', dir);
  }
  const task = tasks.find((item) => item && typeof item === 'object'
    && (item as Record<string, unknown>).url === url) as Record<string, unknown> | undefined;
  if (!task) {
    throw new OnekgCacheNotReadyError(
      `1001G manifest.json 里没有 ${url} 的下载记录；请按 manifest 重新下载`,
      dir,
    );
  }
  if (task.state !== 'completed' || typeof task.sha256 !== 'string' || typeof task.bytes_on_disk !== 'number') {
    throw new OnekgCacheNotReadyError(
      `1001G manifest.json 记录 ${url} 未完成或缺 sha256/bytes；请重新下载`,
      dir,
    );
  }
  return { sha256: task.sha256, bytes: task.bytes_on_disk };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

function stripTags(text: string): string {
  return decodeEntities(text.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function optText(value: string): string | null {
  const text = value.trim();
  if (!text || text === '-' || text === '—' || text === '–') return null;
  return text;
}

function optNumber(value: string): number | null {
  const text = value.trim();
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 解析官方 `https://1001genomes.org/1135/accessions` 的 HTML 表（8 列、1,135 行）。 */
export function parseAccessionsHtml(html: string): OnekgAccession[] {
  const rows: OnekgAccession[] = [];
  for (const match of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...(match[1] as string).matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)]
      .map((cell) => stripTags(cell[1] as string));
    if (cells.length < 8) continue;
    const [idRaw, nameRaw, csRaw, latRaw, lonRaw, collectorRaw, groupRaw, seqByRaw] = cells as [
      string, string, string, string, string, string, string, string,
    ];
    if (!/^\d+$/.test(idRaw)) continue;
    const name = nameRaw.trim();
    if (!name) continue;
    rows.push({
      id: Number.parseInt(idRaw, 10),
      name,
      cs_number: optText(csRaw),
      latitude: optNumber(latRaw),
      longitude: optNumber(lonRaw),
      collector: optText(collectorRaw),
      admixture_group: optText(groupRaw),
      seq_by: optText(seqByRaw),
    });
  }
  return rows;
}

/** 解析一行 TAIR10 GFF3 的 `gene` feature；非 gene / 非 Chr1–5 返回 null。 */
export function parseGffGeneLine(line: string): OnekgGene | null {
  if (!line || line.startsWith('#')) return null;
  const cols = line.split('\t');
  if (cols.length < 9 || cols[2] !== 'gene') return null;
  const chrom = (cols[0] as string).trim();
  if (!/^[1-5]$/.test(chrom)) return null;
  const start = Number.parseInt(cols[3] as string, 10);
  const end = Number.parseInt(cols[4] as string, 10);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null;
  const attrs = new Map<string, string>();
  for (const part of (cols[8] as string).split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    attrs.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  const id = (attrs.get('gene_id') ?? attrs.get('ID') ?? '').replace(/^gene:/, '').toUpperCase();
  if (!/^AT[1-5]G\d{5}$/.test(id)) return null;
  const strand = (cols[6] as string).trim();
  return {
    id,
    name: optText(attrs.get('Name') ?? ''),
    chrom,
    start,
    end,
    strand: strand === '+' || strand === '-' ? strand : '.',
  };
}

async function readGffGenes(file: string): Promise<OnekgGene[]> {
  const genes = new Map<string, OnekgGene>();
  const reader = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of reader) {
    const gene = parseGffGeneLine(line);
    if (gene) genes.set(gene.id, gene);
  }
  return [...genes.values()].sort((a, b) => a.chrom.localeCompare(b.chrom, 'en', { numeric: true })
    || a.start - b.start || a.id.localeCompare(b.id));
}

interface Hdf5Meta {
  n_variants: number;
  n_accessions: number;
  chr_regions: Array<[number, number]>;
  accessions: string[];
  total_ones: number;
  non_binary_cells: number;
  positions_bytes: number;
  alt_counts_bytes: number;
}

function runHdf5Dump(hdf5Path: string, outDir: string): Hdf5Meta {
  const helper = fileURLToPath(new URL('../../../scripts/onekg-hdf5-dump.py', import.meta.url));
  const python = process.env.PLANTOMICS_PYTHON?.trim() || 'python3';
  const result = spawnSync(python, [helper, '--hdf5', hdf5Path, '--out', outDir], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) {
    throw new OnekgCacheNotReadyError(
      `无法运行 ${python} 建 1001G 索引：${result.error.message}\n`
        + '需要本机 python3 + h5py（python3 -m pip install --user h5py）；可用 PLANTOMICS_PYTHON 指定解释器',
      outDir,
    );
  }
  if (result.status !== 0) {
    throw new OnekgCacheNotReadyError(
      `1001G HDF5 抽取失败（${python} exit ${result.status}）：${(result.stderr || result.stdout || '').trim().slice(0, 800)}`,
      outDir,
    );
  }
  let meta: Hdf5Meta;
  try {
    meta = JSON.parse(readFileSync(path.join(outDir, 'hdf5-meta.json'), 'utf8')) as Hdf5Meta;
  } catch {
    throw new OnekgCacheNotReadyError(
      `1001G HDF5 抽取没有写出可解析的 hdf5-meta.json：${(result.stdout || result.stderr || '').trim().slice(0, 400)}`,
      outDir,
    );
  }
  if (!meta || typeof meta !== 'object' || !Number.isSafeInteger(meta.n_variants) || meta.n_variants <= 0) {
    throw new OnekgCacheNotReadyError('1001G HDF5 抽取结果缺少 n_variants', outDir);
  }
  return meta;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, file);
}

export async function buildOnekgIndex(options: BuildOnekgIndexOptions): Promise<BuildOnekgIndexResult> {
  const cache = cacheForDir(options.dir);
  await mkdir(cache.dir, { recursive: true });
  const matrixPath = path.join(cache.dir, ONEKG_RELEASE.matrix.file);
  const accessionsPath = path.join(cache.dir, ONEKG_RELEASE.accessions.file);
  const gffPath = path.join(cache.dir, ONEKG_RELEASE.gff.file);

  try {
    await stat(matrixPath);
    await stat(accessionsPath);
  } catch {
    throw new OnekgCacheNotReadyError(
      `1001G 缓存缺少 ${ONEKG_RELEASE.matrix.file} 或 ${ONEKG_RELEASE.accessions.file}；`
        + `先运行 npm run download -- ${ONEKG_RELEASE.matrix.url} ${ONEKG_RELEASE.accessions.url} ${ONEKG_RELEASE.gff.url} --source 1001g`,
      cache.dir,
    );
  }

  const expectedMatrixSha = options.expectedMatrixSha256 === undefined
    ? ONEKG_RELEASE.matrix.sha256
    : options.expectedMatrixSha256;
  const matrixSha = await sha256File(matrixPath);
  if (expectedMatrixSha !== null && matrixSha !== expectedMatrixSha) {
    throw new OnekgCacheNotReadyError(
      `1001G 矩阵 sha256=${matrixSha}，与期望 ${expectedMatrixSha} 不一致；上游可能已更新或文件不完整。`
        + '请按 manifest 重新下载后再建索引',
      cache.dir,
    );
  }
  const matrixBytes = await fileSize(matrixPath);
  if (options.requireManifest !== false) {
    const task = await readManifestTask(cache.dir, ONEKG_RELEASE.matrix.url);
    if (task.sha256 !== matrixSha || task.bytes !== matrixBytes) {
      throw new OnekgCacheNotReadyError(
        `1001G manifest 记录 sha256=${task.sha256} / ${task.bytes} B，与文件 ${matrixSha} / ${matrixBytes} B 不一致`,
        cache.dir,
      );
    }
    const accTask = await readManifestTask(cache.dir, ONEKG_RELEASE.accessions.url);
    const accBytes = await fileSize(accessionsPath);
    if (accTask.bytes !== accBytes) {
      throw new OnekgCacheNotReadyError(
        `1001G manifest 记录 accession 表 ${accTask.bytes} B，与文件 ${accBytes} B 不一致`,
        cache.dir,
      );
    }
  }

  const extractDir = path.join(cache.dir, ONEKG_RELEASE.matrix.tar_dir);
  await rm(extractDir, { recursive: true, force: true });
  const tar = spawnSync('tar', ['-xzf', matrixPath, '-C', cache.dir], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (tar.error || tar.status !== 0) {
    throw new OnekgCacheNotReadyError(
      `解压 1001G 矩阵失败（tar exit ${tar.status ?? 'n/a'}）：${(tar.stderr || tar.error?.message || '').trim().slice(0, 500)}`,
      cache.dir,
    );
  }
  const hdf5Path = path.join(extractDir, ONEKG_RELEASE.matrix.hdf5);
  const hdf5Md5 = await md5File(hdf5Path);
  if (hdf5Md5 !== ONEKG_RELEASE.matrix.hdf5_md5) {
    throw new OnekgCacheNotReadyError(
      `1001G HDF5 md5=${hdf5Md5}，与官方 md5sum 登记 ${ONEKG_RELEASE.matrix.hdf5_md5} 不一致；文件可能损坏`,
      cache.dir,
    );
  }
  const hdf5Bytes = await fileSize(hdf5Path);

  const tempDir = path.join(cache.dir, `.onekg-index-tmp-${process.pid}`);
  await rm(tempDir, { recursive: true, force: true });
  await mkdir(tempDir, { recursive: true });
  try {
    const hdf5Meta = runHdf5Dump(hdf5Path, tempDir);
    if (hdf5Meta.n_accessions !== ONEKG_RELEASE.matrix.nAccessions || hdf5Meta.chr_regions.length !== 5) {
      throw new OnekgCacheNotReadyError(
        `1001G HDF5 结构不符：n_accessions=${hdf5Meta.n_accessions}、chr_regions=${hdf5Meta.chr_regions.length}`,
        cache.dir,
      );
    }

    const accessionsSha = await sha256File(accessionsPath);
    if (accessionsSha !== ONEKG_RELEASE.accessions.sha256) {
      throw new OnekgCacheNotReadyError(
        `1001G accession 表 sha256=${accessionsSha}，与代码登记 ${ONEKG_RELEASE.accessions.sha256} 不一致；`
          + '上游可能已更新。请按 manifest 重新下载并更新 cache.ts 登记后再建索引',
        cache.dir,
      );
    }
    const accessions = parseAccessionsHtml(await readFile(accessionsPath, 'utf8'));
    if (accessions.length !== hdf5Meta.n_accessions) {
      throw new OnekgCacheNotReadyError(
        `1001G accession 表解析出 ${accessions.length} 条，与矩阵的 ${hdf5Meta.n_accessions} 个 accession 不一致`,
        cache.dir,
      );
    }
    const htmlIds = new Set(accessions.map((row) => row.id));
    if (htmlIds.size !== accessions.length) {
      throw new OnekgCacheNotReadyError('1001G accession 表里出现重复 ID', cache.dir);
    }
    const missing = hdf5Meta.accessions.filter((raw) => !htmlIds.has(Number.parseInt(raw, 10)));
    if (missing.length > 0) {
      throw new OnekgCacheNotReadyError(
        `1001G 矩阵里的 accession 在 HTML 表中找不到：${missing.slice(0, 10).join(', ')}（共 ${missing.length} 个）`,
        cache.dir,
      );
    }

    let genes: OnekgGene[] = [];
    let gffSha: string | null = null;
    let gffBytes: number | null = null;
    try {
      await stat(gffPath);
      gffSha = await sha256File(gffPath);
      gffBytes = await fileSize(gffPath);
      if (gffSha !== ONEKG_RELEASE.gff.sha256) {
        throw new OnekgCacheNotReadyError(
          `1001G 基因坐标 GFF3 sha256=${gffSha}，与代码登记 ${ONEKG_RELEASE.gff.sha256} 不一致；`
            + '上游可能已更新。重新下载并更新 cache.ts 登记后再建索引',
          cache.dir,
        );
      }
      genes = await readGffGenes(gffPath);
      if (genes.length < 20_000) {
        throw new OnekgCacheNotReadyError(`TAIR10 GFF3 只解析出 ${genes.length} 个基因，数量异常`, cache.dir);
      }
    } catch (error) {
      if (error instanceof OnekgCacheNotReadyError) throw error;
      // 没有 GFF3 不是致命错误：索引仍可按区间查询，只是没有 gene→坐标。
      genes = [];
      gffSha = null;
      gffBytes = null;
    }

    await rename(path.join(tempDir, 'positions.i32'), cache.positionsPath);
    await rename(path.join(tempDir, 'alt_counts.u16'), cache.altCountsPath);
    const accessionsOut = path.join(cache.dir, ONEKG_RELEASE.index.accessions);
    await writeJson(accessionsOut, {
      version: 1,
      source_url: ONEKG_RELEASE.accessions.url,
      sha256: accessionsSha,
      bytes: await fileSize(accessionsPath),
      accessions,
    });
    if (genes.length > 0) {
      await writeJson(cache.genesPath, {
        version: 1,
        source_url: ONEKG_RELEASE.gff.url,
        sha256: gffSha,
        bytes: gffBytes,
        release: ONEKG_RELEASE.gff.version,
        genes: genes.map((gene) => ({
          id: gene.id,
          name: gene.name,
          chrom: gene.chrom,
          start: gene.start,
          end: gene.end,
          strand: gene.strand,
        })),
      });
    } else {
      await rm(cache.genesPath, { force: true });
    }

    const indexJson = {
      version: 1,
      dataset: '1001_SNP_MATRIX',
      release: ONEKG_RELEASE.release,
      source_url: ONEKG_RELEASE.matrix.url,
      source_sha256: matrixSha,
      source_bytes: matrixBytes,
      hdf5_md5: hdf5Md5,
      hdf5_bytes: hdf5Bytes,
      accessions_url: ONEKG_RELEASE.accessions.url,
      accessions_sha256: accessionsSha,
      accessions_bytes: await fileSize(accessionsPath),
      gff_url: genes.length > 0 ? ONEKG_RELEASE.gff.url : null,
      gff_sha256: gffSha,
      gff_bytes: gffBytes,
      n_variants: hdf5Meta.n_variants,
      n_accessions: hdf5Meta.n_accessions,
      chr_regions: Object.fromEntries(hdf5Meta.chr_regions.map(([start, end], offset) => {
        const chrom = String(offset + 1);
        return [chrom, { chrom, start, end }];
      })),
      positions_bytes: hdf5Meta.positions_bytes,
      alt_counts_bytes: hdf5Meta.alt_counts_bytes,
      genes: genes.length > 0,
      n_genes: genes.length,
      built_at: new Date().toISOString(),
      matrix_value_note:
        'snps 为 0/1 二值矩阵；alt_count = 该位点 value=1 的 accession 数（分母 1,135）。'
        + '矩阵不携带 REF/ALT 碱基，也不是实验验证的等位基因计数。',
    };
    await writeJson(cache.indexPath, indexJson);

    if (!options.keepExtracted) {
      await rm(extractDir, { recursive: true, force: true });
    }
    const written = await readOnekgIndex(cache, options.expectedMatrixSha256 === undefined ? ONEKG_RELEASE.matrix.sha256 : options.expectedMatrixSha256);
    return { cache, index: written, matrixSha256: matrixSha, hdf5Md5 };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
