import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { PlantOmicsError } from '../../core/errors.js';

/**
 * MaizeGDB 本地索引缓存（**只读**）。
 *
 * 主站 / REST / qTeller / MaizeMine 全部被 Cloudflare 403 挡住（2026-11-24 实测），
 * 但官方静态数据面 `https://download.maizegdb.org/` 200。按 2026-11-24 口径：
 * 许可只记录、不设门槛；官方批量面能拿就整包下，工具读本地索引。
 *
 * 缓存由两步产生，都不在仓库里：
 *   1. `npm run download -- <url> ... --source maizegdb`（`src/download`：curl/aria2c +
 *      manifest.json + download-log.md，落 `~/.cache/plantomics/downloads/maizegdb/<日期>/`）；
 *   2. `npm run build && npm run maizegdb:index`（建 genes / structures / loci / expression 索引）。
 *
 * 工具只读索引 + NDJSON 的字节区间；**不把 200 MB GFF 或 44k 行表达矩阵读进上下文**。
 * 许可：主站 terms/data policy 页 403，当前**未核实**；缓存仅本地研究用途、不再分发。
 */

/** 数据版本锚（写进工具尾注，不按 ID 外观猜）。 */
export const MAIZEGDB_VERSION =
  'B73 NAM v5（Zm00001eb.1；GFF 头 2020-07-02）+ 非编码 GFF；'
  + '表达 Walley et al. 2016（B73 v4，Zm00001d.2，FPKM）';

export const MAIZEGDB_DATASET = 'MaizeGDB B73 v5 gene models + Walley 2016 FPKM';

export interface MaizegdbSource {
  readonly key: string;
  readonly filename: string;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly note: string;
}

/**
 * 下载面与哈希。sha256 由 2026-11-24 首次 `plantomics-download` 落盘后计算，
 * 并与上游 `.md5` 清单逐文件核对过；后续下载用 `--checksums` / `--expect-sha256` 校验。
 */
export const MAIZEGDB_SOURCES = {
  gff: {
    key: 'gff',
    filename: 'Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.gff3.gz',
    url: 'https://download.maizegdb.org/Zm-B73-REFERENCE-NAM-5.0/Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.gff3.gz',
    sha256: '6f45edc72695ff8215e54ac559eafce8f8088987fd19f91ecec44970fbc16f8a',
    bytes: 12_251_264,
    note: 'B73 v5 主 GFF3（39,756 个 protein_coding gene / 72,539 个 mRNA）',
  },
  ncGff: {
    key: 'ncGff',
    filename: 'Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.nc.gff3.gz',
    url: 'https://download.maizegdb.org/Zm-B73-REFERENCE-NAM-5.0/Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.nc.gff3.gz',
    sha256: 'b170c3f0f174849121c18c53ee7bb64588aa53dbcbc800104c7da86b6fa26c94',
    bytes: 257_316,
    note: 'B73 v5 非编码 GFF3（4,547 个 non_coding gene / 4,802 个 noncoding_transcript）',
  },
  go: {
    key: 'go',
    filename: 'Zm-B73-REFERENCE-NAM-5.0-GMs-GOTerms.csv.gz',
    url: 'https://download.maizegdb.org/Zm-B73-REFERENCE-NAM-5.0/Zm-B73-REFERENCE-NAM-5.0-GMs-GOTerms.csv.gz',
    sha256: '8cb667c5113ede927655b2f24dd7c92e4ec031007b698191ae562b1aaee2fad9',
    bytes: 3_556_105,
    note: 'B73 v5 gene model 注释（坐标 / locus_symbol / locus_name / GO）',
  },
  locusV5: {
    key: 'locusV5',
    filename: 'Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.genemodel_locus.txt.gz',
    url: 'https://download.maizegdb.org/Zm-B73-REFERENCE-NAM-5.0/Zm-B73-REFERENCE-NAM-5.0_Zm00001eb.1.genemodel_locus.txt.gz',
    sha256: 'da37e3abadd6725c6f1a940207639dd54ae9324098558dfa60f3cf1ed01845ff',
    bytes: 125_651,
    note: 'B73 v5 gene model → locus 关联（19,442 个有 locus 的基因）',
  },
  locusV4: {
    key: 'locusV4',
    filename: 'Zm-B73-REFERENCE-GRAMENE-4.0_Zm00001d.1.genemodel_locus.txt.gz',
    url: 'https://download.maizegdb.org/Genomes/B73/Zm-B73-REFERENCE-GRAMENE-4.0/Zm-B73-REFERENCE-GRAMENE-4.0_Zm00001d.1.genemodel_locus.txt.gz',
    sha256: 'df2db2cc02302ff11210b0c163da9d2c7cefbe40969ce0f003047d2d28b64124',
    bytes: 151_969,
    note: 'B73 v4 gene model → locus 关联（用于把 v4 表达矩阵接到 v5 基因）',
  },
  expression: {
    key: 'expression',
    filename: 'walley_fpkm.txt',
    url: 'https://download.maizegdb.org/GeneFunction_and_Expression/Sekon_expression_atlas/B73_RefGen_v4/walley_fpkm.txt',
    sha256: 'f74e6c161a2f8f489c526cb3bc1f964ef63fff5c34e0c446dc52d998a205844b',
    bytes: 7_269_343,
    note: 'Walley et al. 2016 发育图谱 FPKM（B73 v4，23 个组织/条件）',
  },
} as const;

export type MaizegdbSourceKey = keyof typeof MAIZEGDB_SOURCES;

export const MAIZEGDB_SOURCE_LIST: readonly MaizegdbSource[] =
  Object.values(MAIZEGDB_SOURCES);

export type MaizegdbSourceHashes = Partial<Record<MaizegdbSourceKey, string>>;

/** 代码登记的源哈希（默认校验值）。 */
export const MAIZEGDB_HASHES: MaizegdbSourceHashes = Object.fromEntries(
  MAIZEGDB_SOURCE_LIST.map((source) => [source.key, source.sha256]),
);

/** 缓存/索引未就位、或与代码登记的版本/哈希不一致。 */
export class MaizegdbCacheNotReadyError extends PlantOmicsError {
  constructor(message: string, readonly cacheDir?: string) {
    super(message);
  }
}

export function cacheInstructions(directory?: string): string {
  const date = directory ? path.basename(directory) : '<日期>';
  const dir = directory ?? `~/.cache/plantomics/downloads/maizegdb/${date}`;
  const urls = MAIZEGDB_SOURCE_LIST.map((source) => `  ${source.url}`).join('\n');
  return [
    'MaizeGDB 本地索引未就位；这是**缓存缺失**，不是「这个基因/位点不存在」。',
    `缓存目录：${dir}`,
    '1) 构建：',
    '   npm run build',
    '2) 下载官方批量面（约 25 MB；落 ~/.cache/plantomics/downloads/maizegdb/<日期>/，不入 git）：',
    '   npm run download -- \\',
    urls,
    '     --source maizegdb --date <YYYY-MM-DD> --tool auto',
    '   下载后可用 `--checksums` 复核 sha256；manifest.json / download-log.md 由下载器写出。',
    '3) 建本地索引（genes / structures / loci / expression）：',
    '   npm run maizegdb:index',
    directory ? `   （指定目录：npm run maizegdb:index -- --dir ${dir}）` : '',
    '许可未核实：主站 terms/data policy 页 Cloudflare 403；本缓存仅本地研究用途、不再分发。',
  ].filter(Boolean).join('\n');
}

export interface MaizegdbCache {
  readonly dir: string;
  readonly date: string;
  readonly metaPath: string;
  readonly genesPath: string;
  readonly genesIndexPath: string;
  readonly structuresPath: string;
  readonly structuresIndexPath: string;
  readonly lociPath: string;
  readonly lociIndexPath: string;
  readonly expressionPath: string;
  readonly expressionIndexPath: string;
  readonly downloadManifestPath: string;
}

export function maizegdbCacheRoot(): string {
  const base = process.env.PLANTOMICS_CACHE_DIR?.trim()
    || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'downloads', 'maizegdb');
}

export function cacheForDir(dir: string): MaizegdbCache {
  const resolved = path.resolve(dir);
  return {
    dir: resolved,
    date: path.basename(resolved),
    metaPath: path.join(resolved, 'meta.json'),
    genesPath: path.join(resolved, 'genes.ndjson'),
    genesIndexPath: path.join(resolved, 'genes.index.json'),
    structuresPath: path.join(resolved, 'structures.ndjson'),
    structuresIndexPath: path.join(resolved, 'structures.index.json'),
    lociPath: path.join(resolved, 'loci.ndjson'),
    lociIndexPath: path.join(resolved, 'loci.index.json'),
    expressionPath: path.join(resolved, 'expression.ndjson'),
    expressionIndexPath: path.join(resolved, 'expression.index.json'),
    downloadManifestPath: path.join(resolved, 'manifest.json'),
  };
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

export async function cacheIsComplete(cache: MaizegdbCache): Promise<boolean> {
  return (await isFile(cache.metaPath))
    && (await isFile(cache.genesPath))
    && (await isFile(cache.genesIndexPath))
    && (await isFile(cache.structuresPath))
    && (await isFile(cache.structuresIndexPath))
    && (await isFile(cache.lociPath))
    && (await isFile(cache.lociIndexPath))
    && (await isFile(cache.expressionPath))
    && (await isFile(cache.expressionIndexPath));
}

/**
 * 找缓存目录：显式参数 > `PLANTOMICS_MAIZEGDB_CACHE` > 默认根下最新的完整 `<YYYY-MM-DD>`。
 * 不静默取一个没有索引的旧目录。
 */
export async function resolveMaizegdbCache(override?: string): Promise<MaizegdbCache> {
  const explicit = override?.trim() || process.env.PLANTOMICS_MAIZEGDB_CACHE?.trim();
  if (explicit) {
    const cache = cacheForDir(explicit);
    if (!(await cacheIsComplete(cache))) {
      throw new MaizegdbCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
    }
    return cache;
  }

  const root = maizegdbCacheRoot();
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    throw new MaizegdbCacheNotReadyError(cacheInstructions(), root);
  }
  const dates = entries
    .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
    .sort()
    .reverse();
  if (dates.length === 0) throw new MaizegdbCacheNotReadyError(cacheInstructions(), root);

  let newest: MaizegdbCache | undefined;
  for (const date of dates) {
    const cache = cacheForDir(path.join(root, date));
    if (!newest) newest = cache;
    if (await cacheIsComplete(cache)) return cache;
  }
  throw new MaizegdbCacheNotReadyError(cacheInstructions(newest?.dir), newest?.dir);
}

export interface MaizegdbMetaSource {
  readonly key: string;
  readonly filename: string;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface MaizegdbMeta {
  readonly version: 1;
  readonly dataset: string;
  readonly built_at: string;
  readonly version_note: string;
  readonly sources: Readonly<Record<string, MaizegdbMetaSource>>;
  readonly counts: {
    readonly genes: number;
    readonly structures: number;
    readonly loci: number;
    readonly expression: number;
    readonly go_terms: number;
  };
  readonly tissues: readonly string[];
  readonly expression_study: {
    readonly citation: string;
    readonly doi: string;
    readonly assembly: string;
    readonly annotation: string;
    readonly measurement: string;
  };
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MaizegdbCacheNotReadyError(`MaizeGDB 缓存 meta 格式错误：${what}不是对象`);
  }
  return value as Record<string, unknown>;
}

function nonNegativeInt(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new MaizegdbCacheNotReadyError(`MaizeGDB 缓存 meta 格式错误：${what}不是非负整数`);
  }
  return value;
}

/**
 * 读 meta.json，并核对代码登记的源文件哈希。
 *
 * `expectedSources` 默认用代码常量；测试传 null 可跳过（只建临时小缓存时）。
 * 不把「缓存里是旧版本」静默当成当前版本——哈希不一致直接报缓存未就位。
 */
export async function readMaizegdbMeta(
  cache: MaizegdbCache,
  expectedSources: MaizegdbSourceHashes | null = MAIZEGDB_HASHES,
): Promise<MaizegdbMeta> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(cache.metaPath, 'utf8'));
  } catch {
    throw new MaizegdbCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
  }
  const root = record(parsed, 'meta.json');
  if (root.version !== 1 || root.dataset !== MAIZEGDB_DATASET) {
    throw new MaizegdbCacheNotReadyError(
      `MaizeGDB 缓存不是 ${MAIZEGDB_DATASET} v1；请重新下载并用 npm run maizegdb:index 重建`,
      cache.dir,
    );
  }
  const sourcesRaw = record(root.sources, 'sources');
  const sources: Record<string, MaizegdbMetaSource> = {};
  for (const [key, value] of Object.entries(sourcesRaw)) {
    const item = record(value, `sources.${key}`);
    const sha = typeof item.sha256 === 'string' ? item.sha256 : '';
    if (!/^[a-f0-9]{64}$/.test(sha)) {
      throw new MaizegdbCacheNotReadyError(`MaizeGDB 缓存 meta sources.${key} 缺少 sha256`, cache.dir);
    }
    sources[key] = {
      key,
      filename: typeof item.filename === 'string' ? item.filename : '',
      url: typeof item.url === 'string' ? item.url : '',
      sha256: sha,
      bytes: nonNegativeInt(item.bytes, `sources.${key}.bytes`),
    };
  }
  if (expectedSources !== null) {
    for (const [key, expected] of Object.entries(expectedSources)) {
      const actual = sources[key];
      if (!actual) {
        throw new MaizegdbCacheNotReadyError(
          `MaizeGDB 缓存缺少源文件 ${key} 的记录；请重新下载并重建索引`,
          cache.dir,
        );
      }
      if (actual.sha256 !== expected) {
        throw new MaizegdbCacheNotReadyError(
          `MaizeGDB 缓存 ${key} 的 sha256=${actual.sha256}，与代码登记的 ${expected} 不一致；`
            + '上游可能已更新。请按 manifest 重新下载并用 npm run maizegdb:index 重建',
          cache.dir,
        );
      }
    }
  }
  const countsRaw = record(root.counts, 'counts');
  const counts = {
    genes: nonNegativeInt(countsRaw.genes, 'counts.genes'),
    structures: nonNegativeInt(countsRaw.structures, 'counts.structures'),
    loci: nonNegativeInt(countsRaw.loci, 'counts.loci'),
    expression: nonNegativeInt(countsRaw.expression, 'counts.expression'),
    go_terms: nonNegativeInt(countsRaw.go_terms, 'counts.go_terms'),
  };
  const tissues = Array.isArray(root.tissues)
    ? root.tissues.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
  const study = record(root.expression_study, 'expression_study');
  return {
    version: 1,
    dataset: MAIZEGDB_DATASET,
    built_at: typeof root.built_at === 'string' ? root.built_at : '',
    version_note: typeof root.version_note === 'string' ? root.version_note : MAIZEGDB_VERSION,
    sources,
    counts,
    tissues,
    expression_study: {
      citation: typeof study.citation === 'string' ? study.citation : '',
      doi: typeof study.doi === 'string' ? study.doi : '',
      assembly: typeof study.assembly === 'string' ? study.assembly : '',
      annotation: typeof study.annotation === 'string' ? study.annotation : '',
      measurement: typeof study.measurement === 'string' ? study.measurement : '',
    },
  };
}

export type MaizegdbIndexKind = 'genes' | 'structures' | 'loci' | 'expression';

export interface MaizegdbIndex {
  readonly version: 1;
  readonly kind: MaizegdbIndexKind;
  readonly file: string;
  readonly key: string;
  readonly count: number;
  readonly bytes: number;
  readonly built_at: string;
  readonly entries: Readonly<Record<string, readonly [number, number]>>;
}

const INDEX_FILES: Record<MaizegdbIndexKind, { index: (cache: MaizegdbCache) => string; file: (cache: MaizegdbCache) => string }> = {
  genes: { index: (cache) => cache.genesIndexPath, file: (cache) => cache.genesPath },
  structures: { index: (cache) => cache.structuresIndexPath, file: (cache) => cache.structuresPath },
  loci: { index: (cache) => cache.lociIndexPath, file: (cache) => cache.lociPath },
  expression: { index: (cache) => cache.expressionIndexPath, file: (cache) => cache.expressionPath },
};

export async function readMaizegdbIndex(cache: MaizegdbCache, kind: MaizegdbIndexKind): Promise<MaizegdbIndex> {
  const paths = INDEX_FILES[kind];
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(paths.index(cache), 'utf8'));
  } catch {
    throw new MaizegdbCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
  }
  const root = record(parsed, `${kind}.index.json`);
  if (root.version !== 1 || root.kind !== kind) {
    throw new MaizegdbCacheNotReadyError(
      `MaizeGDB ${kind} 索引不是 v1/${kind}；请运行 npm run maizegdb:index 重建`,
      cache.dir,
    );
  }
  const entriesRaw = record(root.entries, 'entries');
  const entries: Record<string, readonly [number, number]> = {};
  for (const [key, value] of Object.entries(entriesRaw)) {
    if (!Array.isArray(value) || value.length !== 2) {
      throw new MaizegdbCacheNotReadyError(`MaizeGDB ${kind} 索引 entries.${key} 不是 [start,end]`, cache.dir);
    }
    const start = nonNegativeInt(value[0], `entries.${key}[0]`);
    const end = nonNegativeInt(value[1], `entries.${key}[1]`);
    if (end <= start) throw new MaizegdbCacheNotReadyError(`MaizeGDB ${kind} 索引 entries.${key} 区间为空`, cache.dir);
    entries[key] = [start, end];
  }
  return {
    version: 1,
    kind,
    file: typeof root.file === 'string' ? root.file : path.basename(paths.file(cache)),
    key: typeof root.key === 'string' ? root.key : 'id',
    count: nonNegativeInt(root.count, 'count'),
    bytes: nonNegativeInt(root.bytes, 'bytes'),
    built_at: typeof root.built_at === 'string' ? root.built_at : '',
    entries,
  };
}

/** 按索引读一个 NDJSON 记录；没有该 key 返回 undefined（这是「索引里没有」，不是缓存损坏）。 */
export async function readIndexedRecord<T>(
  cache: MaizegdbCache,
  kind: MaizegdbIndexKind,
  index: MaizegdbIndex,
  key: string,
): Promise<T | undefined> {
  const range = index.entries[key];
  if (!range) return undefined;
  const [start, end] = range;
  const length = end - start;
  const handle = await open(INDEX_FILES[kind].file(cache), 'r');
  try {
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const result = await handle.read(buffer, read, length - read, start + read);
      if (result.bytesRead === 0) {
        throw new MaizegdbCacheNotReadyError(
          `MaizeGDB ${kind} 缓存读取提前结束（期望 ${length} B，实际 ${read} B）；索引与 NDJSON 不一致，请重建`,
          cache.dir,
        );
      }
      read += result.bytesRead;
    }
    const line = buffer.toString('utf8').replace(/\n$/, '');
    try {
      return JSON.parse(line) as T;
    } catch {
      throw new MaizegdbCacheNotReadyError(
        `MaizeGDB ${kind} 缓存记录不是合法 JSON；索引与 NDJSON 不一致，请重建`,
        cache.dir,
      );
    }
  } finally {
    await handle.close();
  }
}
