import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { PlantOmicsError } from '../../core/errors.js';

/**
 * 1001 Genomes 的本地缓存（**只读**）。
 *
 * 缓存由三步产生，全部在仓库外：
 *   1. `npm run download -- <matrix.tar.gz> <accessions> <gff3.gz> --source 1001g`
 *      （`src/download`：curl/aria2c + manifest.json + download-log.md，落
 *      `~/.cache/plantomics/downloads/1001g/<日期>/`）；
 *   2. `npm run build && npm run onekg:index`
 *      （解压 SNP 矩阵，用本地 python3 + h5py 抽成扁平数组；解析 accession 表与 TAIR10 GFF3）；
 *   3. 工具只读 `<日期>/onekg-index.json` + `positions.i32` + `alt_counts.u16` + `accessions.json`
 *      （+ 可选 `genes.json`），**不访问网络、不把矩阵读进上下文**。
 *
 * 许可：MPI Data Usage Policy（https://1001genomes.org/policy）明确把「再分发 / 重打包」置于
 * MPI 许可之下；本缓存只用于本地研究，不做镜像、不转售、不随仓库分发，**不声称已获再分发许可**。
 */

export const ONEKG_RELEASE = {
  release: 'v3.1',
  releasePage: 'https://1001genomes.org/data/GMI-MPI/releases/v3.1/',
  matrix: {
    url: 'https://1001genomes.org/data/GMI-MPI/releases/v3.1/SNP_matrix_imputed_hdf5/1001_SNP_MATRIX.tar.gz',
    file: '1001_SNP_MATRIX.tar.gz',
    sha256: '015fec67d8de2048f8a46d7f3abac848ecb1e002340cbdc98eccaae5fc69ca0a',
    bytes: 332_060_175,
    tar_dir: '1001_SNP_MATRIX',
    hdf5: 'imputed_snps_binary.hdf5',
    hdf5_md5: '6857bf13f35d3e36d555958ef33d7b77',
    hdf5_bytes: 919_098_786,
    nVariants: 10_709_949,
    nAccessions: 1_135,
  },
  accessions: {
    url: 'https://1001genomes.org/1135/accessions',
    file: 'accessions',
    sha256: 'a24ff23ce73488d9ceb149eb7d994e0d6c0fdfa36fdbf0d99daa9d8f2c3f473f',
    bytes: 949_570,
  },
  /**
   * 基因坐标来自 Ensembl Plants release 57 的 TAIR10 GFF3，**不是 1001G 的发布物**。
   * 只用于把 AT#G##### 换算成区间；变异位点本身来自 1001G v3.1 矩阵。
   */
  gff: {
    url: 'https://ftp.ensemblgenomes.ebi.ac.uk/pub/plants/release-57/gff3/arabidopsis_thaliana/Arabidopsis_thaliana.TAIR10.57.gff3.gz',
    file: 'Arabidopsis_thaliana.TAIR10.57.gff3.gz',
    sha256: '104479b7d590960639a6b9ede860f41d3e47e465456c2c1a1dd45ff1eecdd6ff',
    bytes: 9_539_540,
    version: 'Ensembl Plants release 57 / TAIR10（GFF3 Last-Modified 2023-05-10）',
  },
  index: {
    meta: 'onekg-index.json',
    positions: 'positions.i32',
    altCounts: 'alt_counts.u16',
    accessions: 'accessions.json',
    genes: 'genes.json',
  },
  /** 版本锚：矩阵 2014 生成；VCF v3.1 Last-Modified 2015-09-25；accession 表 2026-11 快照。 */
  version: '1001 Genomes release v3.1（矩阵 2014；VCF Last-Modified 2015-09-25；1,135 accessions / 10,709,949 SNPs）',
} as const;

/** 缓存/索引未就位、或与代码登记的版本不一致。 */
export class OnekgCacheNotReadyError extends PlantOmicsError {
  constructor(message: string, readonly cacheDir?: string) {
    super(message);
  }
}

export function cacheInstructions(directory?: string): string {
  const dir = directory ?? '~/.cache/plantomics/downloads/1001g/<日期>';
  return [
    '1001 Genomes 本地缓存未就位；这是**缓存缺失**，不是「该区间没有变异」或「该 accession 不存在」。',
    `缓存目录：${dir}`,
    '1) 构建 + 下载（约 332 MB 矩阵 + 0.9 MB accession 表 + 9.1 MB TAIR10 GFF3，全部落本地缓存）：',
    '   npm run build',
    `   npm run download -- ${ONEKG_RELEASE.matrix.url} ${ONEKG_RELEASE.accessions.url} ${ONEKG_RELEASE.gff.url} --source 1001g`,
    '2) 解压 + 建本地扁平索引（约 43 MB positions + 21 MB alt counts + accession/gene 表，本地生成，不入仓）：',
    '   npm run onekg:index',
    directory ? `   （指定目录：npm run onekg:index -- --dir ${directory}）` : '',
    '建索引需要本机 python3 + h5py（python3 -m pip install --user h5py）；只读本地文件，不联网。',
    '许可：MPI Data Usage Policy 不允许未经许可再分发/重打包；本缓存只用于本地研究，不入 git、不对外分发。',
  ].filter(Boolean).join('\n');
}

export interface OnekgCache {
  readonly dir: string;
  readonly date: string;
  readonly indexPath: string;
  readonly positionsPath: string;
  readonly altCountsPath: string;
  readonly accessionsPath: string;
  readonly genesPath: string;
  readonly manifestPath: string;
}

export function onekgCacheRoot(): string {
  const base = process.env.PLANTOMICS_CACHE_DIR?.trim()
    || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'downloads', '1001g');
}

export function cacheForDir(dir: string): OnekgCache {
  const resolved = path.resolve(dir);
  return {
    dir: resolved,
    date: path.basename(resolved),
    indexPath: path.join(resolved, ONEKG_RELEASE.index.meta),
    positionsPath: path.join(resolved, ONEKG_RELEASE.index.positions),
    altCountsPath: path.join(resolved, ONEKG_RELEASE.index.altCounts),
    accessionsPath: path.join(resolved, ONEKG_RELEASE.index.accessions),
    genesPath: path.join(resolved, ONEKG_RELEASE.index.genes),
    manifestPath: path.join(resolved, 'manifest.json'),
  };
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/**
 * 找缓存目录：显式参数 > `PLANTOMICS_ONEKG_CACHE` > 默认根下最新的、索引齐全的 `<YYYY-MM-DD>`。
 * 不静默取一个没有索引的旧目录。
 */
export async function resolveOnekgCache(override?: string): Promise<OnekgCache> {
  const explicit = override?.trim() || process.env.PLANTOMICS_ONEKG_CACHE?.trim();
  if (explicit) {
    const cache = cacheForDir(explicit);
    if (!(await isFile(cache.indexPath)) || !(await isFile(cache.positionsPath))
      || !(await isFile(cache.altCountsPath)) || !(await isFile(cache.accessionsPath))) {
      throw new OnekgCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
    }
    return cache;
  }

  const root = onekgCacheRoot();
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    throw new OnekgCacheNotReadyError(cacheInstructions(), root);
  }
  const dates = entries
    .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
    .sort()
    .reverse();
  if (dates.length === 0) throw new OnekgCacheNotReadyError(cacheInstructions(), root);

  let newest: OnekgCache | undefined;
  for (const date of dates) {
    const cache = cacheForDir(path.join(root, date));
    if (!newest) newest = cache;
    if (await isFile(cache.indexPath) && await isFile(cache.positionsPath)
      && await isFile(cache.altCountsPath) && await isFile(cache.accessionsPath)) {
      return cache;
    }
  }
  throw new OnekgCacheNotReadyError(cacheInstructions(newest?.dir), newest?.dir);
}

export interface OnekgChrRegion {
  readonly chrom: string;
  readonly start: number;
  readonly end: number;
}

export interface OnekgIndex {
  version: 1;
  dataset: '1001_SNP_MATRIX';
  release: string;
  source_url: string;
  source_sha256: string;
  source_bytes: number;
  hdf5_md5: string;
  hdf5_bytes: number;
  accessions_url: string;
  accessions_sha256: string;
  accessions_bytes: number;
  gff_url: string | null;
  gff_sha256: string | null;
  gff_bytes: number | null;
  n_variants: number;
  n_accessions: number;
  chr_regions: OnekgChrRegion[];
  positions_bytes: number;
  alt_counts_bytes: number;
  genes: boolean;
  n_genes: number;
  built_at: string;
  matrix_value_note: string;
}

type Obj = Record<string, unknown>;

function record(value: unknown, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OnekgCacheNotReadyError(`1001G 缓存索引格式错误：${what}不是对象`);
  }
  return value as Obj;
}

function nonNegativeInt(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new OnekgCacheNotReadyError(`1001G 缓存索引格式错误：${what}不是非负整数`);
  }
  return value;
}

function positiveInt(value: unknown, what: string): number {
  const parsed = nonNegativeInt(value, what);
  if (parsed === 0) throw new OnekgCacheNotReadyError(`1001G 缓存索引格式错误：${what}必须大于 0`);
  return parsed;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new OnekgCacheNotReadyError(`1001G 缓存索引格式错误：${what}不是非空字符串`);
  }
  return value;
}

export async function readOnekgIndex(
  cache: OnekgCache,
  expectedSha256: string | null = ONEKG_RELEASE.matrix.sha256,
): Promise<OnekgIndex> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(cache.indexPath, 'utf8'));
  } catch {
    throw new OnekgCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
  }
  const root = record(parsed, 'onekg-index.json');
  if (root.version !== 1 || root.dataset !== '1001_SNP_MATRIX') {
    throw new OnekgCacheNotReadyError(
      '1001G 缓存索引不是 1001_SNP_MATRIX v1；请运行 npm run onekg:index 重建',
      cache.dir,
    );
  }
  const sha = text(root.source_sha256, 'source_sha256');
  if (expectedSha256 !== null && sha !== expectedSha256) {
    throw new OnekgCacheNotReadyError(
      `1001G 缓存索引登记源 sha256=${sha}，与代码登记的 ${expectedSha256} 不一致；上游可能已更新。`
        + '请按 manifest 重新下载并用 npm run onekg:index 重建',
      cache.dir,
    );
  }
  const nVariants = positiveInt(root.n_variants, 'n_variants');
  const nAccessions = positiveInt(root.n_accessions, 'n_accessions');
  const positionsBytes = positiveInt(root.positions_bytes, 'positions_bytes');
  const altCountsBytes = positiveInt(root.alt_counts_bytes, 'alt_counts_bytes');
  if (positionsBytes !== nVariants * 4) {
    throw new OnekgCacheNotReadyError('1001G 缓存索引 positions_bytes 与 n_variants 不一致', cache.dir);
  }
  if (altCountsBytes !== nVariants * 2) {
    throw new OnekgCacheNotReadyError('1001G 缓存索引 alt_counts_bytes 与 n_variants 不一致', cache.dir);
  }
  let actualPositions: number;
  let actualCounts: number;
  let actualAccessions: number;
  try {
    actualPositions = (await stat(cache.positionsPath)).size;
    actualCounts = (await stat(cache.altCountsPath)).size;
    actualAccessions = (await stat(cache.accessionsPath)).size;
  } catch {
    throw new OnekgCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
  }
  if (actualPositions !== positionsBytes) {
    throw new OnekgCacheNotReadyError(
      `1001G positions.i32 ${actualPositions} B 与索引登记 ${positionsBytes} B 不一致；请重建索引`,
      cache.dir,
    );
  }
  if (actualCounts !== altCountsBytes) {
    throw new OnekgCacheNotReadyError(
      `1001G alt_counts.u16 ${actualCounts} B 与索引登记 ${altCountsBytes} B 不一致；请重建索引`,
      cache.dir,
    );
  }
  if (actualAccessions === 0) throw new OnekgCacheNotReadyError('1001G accessions.json 是空文件', cache.dir);

  const regionsRaw = record(root.chr_regions, 'chr_regions');
  const byChrom = new Map<string, OnekgChrRegion>();
  for (const [key, value] of Object.entries(regionsRaw)) {
    const region = record(value, `chr_regions.${key}`);
    const chrom = text(region.chrom, `chr_regions.${key}.chrom`);
    const start = nonNegativeInt(region.start, `chr_regions.${key}.start`);
    const end = nonNegativeInt(region.end, `chr_regions.${key}.end`);
    if (end < start) throw new OnekgCacheNotReadyError(`1001G chr_regions.${key} 区间倒置`, cache.dir);
    if (byChrom.has(chrom)) throw new OnekgCacheNotReadyError(`1001G chr_regions 重复染色体 ${chrom}`, cache.dir);
    byChrom.set(chrom, { chrom, start, end });
  }
  if (byChrom.size !== 5) {
    throw new OnekgCacheNotReadyError(`1001G chr_regions 应有 5 条染色体，实际 ${byChrom.size} 条`, cache.dir);
  }
  const regions = [...byChrom.values()].sort((a, b) => a.chrom.localeCompare(b.chrom, 'en', { numeric: true }));
  let expected = 0;
  for (const region of regions) {
    if (region.start !== expected) {
      throw new OnekgCacheNotReadyError(`1001G chr_regions 不连续：${region.chrom} 从 ${region.start} 开始，期望 ${expected}`, cache.dir);
    }
    expected = region.end;
  }
  if (expected !== nVariants) {
    throw new OnekgCacheNotReadyError(`1001G chr_regions 覆盖 ${expected} 行，与 n_variants=${nVariants} 不一致`, cache.dir);
  }

  return {
    version: 1,
    dataset: '1001_SNP_MATRIX',
    release: text(root.release, 'release'),
    source_url: text(root.source_url, 'source_url'),
    source_sha256: sha,
    source_bytes: positiveInt(root.source_bytes, 'source_bytes'),
    hdf5_md5: text(root.hdf5_md5, 'hdf5_md5'),
    hdf5_bytes: positiveInt(root.hdf5_bytes, 'hdf5_bytes'),
    accessions_url: text(root.accessions_url, 'accessions_url'),
    accessions_sha256: text(root.accessions_sha256, 'accessions_sha256'),
    accessions_bytes: positiveInt(root.accessions_bytes, 'accessions_bytes'),
    gff_url: typeof root.gff_url === 'string' && root.gff_url.trim() ? root.gff_url : null,
    gff_sha256: typeof root.gff_sha256 === 'string' && root.gff_sha256.trim() ? root.gff_sha256 : null,
    gff_bytes: typeof root.gff_bytes === 'number' ? nonNegativeInt(root.gff_bytes, 'gff_bytes') : null,
    n_variants: nVariants,
    n_accessions: nAccessions,
    chr_regions: regions,
    positions_bytes: positionsBytes,
    alt_counts_bytes: altCountsBytes,
    genes: root.genes === true,
    n_genes: nonNegativeInt(root.n_genes, 'n_genes'),
    built_at: text(root.built_at, 'built_at'),
    matrix_value_note: text(root.matrix_value_note, 'matrix_value_note'),
  };
}

export interface OnekgAccession {
  id: number;
  name: string;
  cs_number: string | null;
  latitude: number | null;
  longitude: number | null;
  collector: string | null;
  admixture_group: string | null;
  seq_by: string | null;
}

export async function readAccessions(cache: OnekgCache, index: OnekgIndex): Promise<OnekgAccession[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(cache.accessionsPath, 'utf8'));
  } catch {
    throw new OnekgCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
  }
  const root = record(parsed, 'accessions.json');
  const items = root.accessions;
  if (!Array.isArray(items)) {
    throw new OnekgCacheNotReadyError('1001G accessions.json 缺少 accessions 数组', cache.dir);
  }
  if (items.length !== index.n_accessions) {
    throw new OnekgCacheNotReadyError(
      `1001G accessions.json 有 ${items.length} 条，与索引登记 ${index.n_accessions} 条不一致；请重建索引`,
      cache.dir,
    );
  }
  const seen = new Set<number>();
  const rows: OnekgAccession[] = [];
  for (const item of items) {
    const row = record(item, 'accessions[]');
    const id = positiveInt(row.id, 'accessions[].id');
    if (seen.has(id)) throw new OnekgCacheNotReadyError(`1001G accessions.json 出现重复 id=${id}`, cache.dir);
    seen.add(id);
    rows.push({
      id,
      name: text(row.name, `accessions[${id}].name`),
      cs_number: typeof row.cs_number === 'string' && row.cs_number.trim() ? row.cs_number : null,
      latitude: typeof row.latitude === 'number' && Number.isFinite(row.latitude) ? row.latitude : null,
      longitude: typeof row.longitude === 'number' && Number.isFinite(row.longitude) ? row.longitude : null,
      collector: typeof row.collector === 'string' && row.collector.trim() ? row.collector : null,
      admixture_group: typeof row.admixture_group === 'string' && row.admixture_group.trim() ? row.admixture_group : null,
      seq_by: typeof row.seq_by === 'string' && row.seq_by.trim() ? row.seq_by : null,
    });
  }
  return rows;
}

export interface OnekgGene {
  id: string;
  name: string | null;
  chrom: string;
  start: number;
  end: number;
  strand: '+' | '-' | '.';
}

export async function readGenes(cache: OnekgCache, index: OnekgIndex): Promise<Map<string, OnekgGene>> {
  if (!index.genes) {
    throw new OnekgCacheNotReadyError(
      '1001G 缓存索引没有基因坐标表（genes.json）。'
        + `按基因查询需要 TAIR10 GFF3：${ONEKG_RELEASE.gff.url}\n`
        + '重新下载并建索引：npm run download -- <矩阵> <accession 表> <GFF3> --source 1001g && npm run onekg:index',
      cache.dir,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(cache.genesPath, 'utf8'));
  } catch {
    throw new OnekgCacheNotReadyError(
      `${cacheInstructions(cache.dir)}\n（索引声明 genes=true，但 genes.json 读不到；请重建索引）`,
      cache.dir,
    );
  }
  const root = record(parsed, 'genes.json');
  const items = root.genes;
  if (!Array.isArray(items) || items.length !== index.n_genes) {
    throw new OnekgCacheNotReadyError('1001G genes.json 与索引登记的 n_genes 不一致；请重建索引', cache.dir);
  }
  const genes = new Map<string, OnekgGene>();
  for (const item of items) {
    const row = record(item, 'genes[]');
    const id = text(row.id, 'genes[].id').toUpperCase();
    if (genes.has(id)) throw new OnekgCacheNotReadyError(`1001G genes.json 出现重复 id=${id}`, cache.dir);
    const chrom = text(row.chrom, `genes[${id}].chrom`);
    const start = positiveInt(row.start, `genes[${id}].start`);
    const end = positiveInt(row.end, `genes[${id}].end`);
    if (end < start) throw new OnekgCacheNotReadyError(`1001G genes.${id} 区间倒置`, cache.dir);
    const strand = row.strand === '+' || row.strand === '-' ? row.strand : '.';
    genes.set(id, {
      id,
      name: typeof row.name === 'string' && row.name.trim() ? row.name : null,
      chrom,
      start,
      end,
      strand,
    });
  }
  return genes;
}

/** 打开 positions.i32 / alt_counts.u16 读一小段（工具每次只读命中的前 N 条）。 */
export async function readVariantRows(
  cache: OnekgCache,
  start: number,
  count: number,
): Promise<{ positions: number[]; altCounts: number[] }> {
  if (count <= 0) return { positions: [], altCounts: [] };
  const { open } = await import('node:fs/promises');
  const positionsHandle = await open(cache.positionsPath, 'r');
  const countsHandle = await open(cache.altCountsPath, 'r');
  try {
    const posBuffer = Buffer.alloc(count * 4);
    const cntBuffer = Buffer.alloc(count * 2);
    const [posRead, cntRead] = await Promise.all([
      positionsHandle.read(posBuffer, 0, count * 4, start * 4),
      countsHandle.read(cntBuffer, 0, count * 2, start * 2),
    ]);
    if (posRead.bytesRead !== count * 4 || cntRead.bytesRead !== count * 2) {
      throw new OnekgCacheNotReadyError(`1001G 变体索引读取不足（start=${start}, count=${count}）`, cache.dir);
    }
    const positions: number[] = [];
    const altCounts: number[] = [];
    for (let index = 0; index < count; index += 1) {
      positions.push(posBuffer.readInt32LE(index * 4));
      altCounts.push(cntBuffer.readUInt16LE(index * 2));
    }
    return { positions, altCounts };
  } finally {
    await positionsHandle.close();
    await countsHandle.close();
  }
}

/** 单个 int32 读取（区间二分用）。 */
export async function readPositionAt(cache: OnekgCache, row: number): Promise<number> {
  const { open } = await import('node:fs/promises');
  const handle = await open(cache.positionsPath, 'r');
  try {
    const buffer = Buffer.alloc(4);
    const result = await handle.read(buffer, 0, 4, row * 4);
    if (result.bytesRead !== 4) {
      throw new OnekgCacheNotReadyError(`1001G positions.i32 读取失败（row=${row}）`, cache.dir);
    }
    return buffer.readInt32LE(0);
  } finally {
    await handle.close();
  }
}

/** 在单条染色体的行区间 [base, end) 内找第一个位置 >= target 的行号。 */
export async function lowerBound(cache: OnekgCache, base: number, end: number, target: number): Promise<number> {
  let lo = base;
  let hi = end;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const value = await readPositionAt(cache, mid);
    if (value < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 第一个位置 > target 的行号。 */
export async function upperBound(cache: OnekgCache, base: number, end: number, target: number): Promise<number> {
  let lo = base;
  let hi = end;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const value = await readPositionAt(cache, mid);
    if (value <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
