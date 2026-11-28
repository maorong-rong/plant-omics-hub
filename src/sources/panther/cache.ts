import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { PlantOmicsError } from '../../core/errors.js';

/**
 * PANTHER 家族 GO 的本地缓存（**只读**）。
 *
 * 缓存由两步产生，都不在仓库里：
 *   1. `npm run download -- <PAINT url> --source panther --expect-sha256 <sha>`
 *      （`src/download`：curl/aria2c + manifest.json + download-log.md）；
 *   2. `npm run build && npm run panther:index`
 *      （解压出 `<dataset>.txt`，并按 family 建 `index.json` 的字节区间索引）。
 *
 * 工具只读 `index.json` + `.txt` 的字节区间；**不把 283 MB 正文读进上下文**。
 */

/** 家族注释数据集（PAINT 祖先节点注释）。 */
export const PANTHER_PAINT = {
  dataset: 'PAINT_TreeGrafter_Annotations_TOTAL',
  url: 'https://data.pantherdb.org/ftp/downloads/paint/current/PAINT_TreeGrafter_Annotations_TOTAL.txt.gz',
  sha256: '03ad195b42a48ff2fb0caadd337bf2c98464382855618c1f14fe2869b3d6bf3f',
  bytes: 23_980_614,
  gz: 'PAINT_TreeGrafter_Annotations_TOTAL.txt.gz',
  txt: 'PAINT_TreeGrafter_Annotations_TOTAL.txt',
  index: 'index.json',
  /** 2026-11-23 实测的版本锚（PAINT GAF 头 + 文件 Last-Modified）。 */
  version: 'PANTHER 19.0；PAINT 文件 2026-08-28；GO 2026-08-05',
} as const;

/** 缓存/索引未就位、或与代码登记的版本不一致。 */
export class PantherCacheNotReadyError extends PlantOmicsError {
  constructor(message: string, readonly cacheDir?: string) {
    super(message);
  }
}

export function cacheInstructions(directory?: string): string {
  const date = directory ? path.basename(directory) : '<日期>';
  const dir = directory ?? `~/.cache/plantomics/downloads/panther/${date}`;
  return [
    'PANTHER 家族 GO 的本地缓存未就位；这是**缓存缺失**，不是「该家族没有 GO」。',
    `缓存目录：${dir}`,
    '1) 构建 + 下载（约 23 MB，落 ~/.cache/plantomics/downloads/panther/<日期>/）：',
    '   npm run build',
    `   npm run download -- ${PANTHER_PAINT.url} --source panther --expect-sha256 ${PANTHER_PAINT.sha256}`,
    '2) 解压 + 建 family 字节区间索引（约 283 MB 文本 + 0.6 MB 索引，本地生成，不入仓）：',
    '   npm run panther:index',
    directory ? `   （指定目录：npm run panther:index -- --dir ${dir}）` : '',
    '未核实许可：本缓存仅本地研究用途、不再分发；不要把它提交进仓库或转发。',
  ].filter(Boolean).join('\n');
}

export interface PantherCache {
  readonly dir: string;
  readonly date: string;
  readonly gzPath: string;
  readonly txtPath: string;
  readonly indexPath: string;
  readonly manifestPath: string;
}

export function pantherCacheRoot(): string {
  const base = process.env.PLANTOMICS_CACHE_DIR?.trim()
    || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'downloads', 'panther');
}

export function cacheForDir(dir: string): PantherCache {
  const resolved = path.resolve(dir);
  return {
    dir: resolved,
    date: path.basename(resolved),
    gzPath: path.join(resolved, PANTHER_PAINT.gz),
    txtPath: path.join(resolved, PANTHER_PAINT.txt),
    indexPath: path.join(resolved, PANTHER_PAINT.index),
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
 * 找缓存目录：显式参数 > `PLANTOMICS_PANTHER_CACHE` > 默认根下最新的 `<YYYY-MM-DD>`。
 * 不静默取一个没有索引的旧目录。
 */
export async function resolvePantherCache(override?: string): Promise<PantherCache> {
  const explicit = override?.trim() || process.env.PLANTOMICS_PANTHER_CACHE?.trim();
  if (explicit) {
    const cache = cacheForDir(explicit);
    if (!(await isFile(cache.indexPath)) || !(await isFile(cache.txtPath))) {
      throw new PantherCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
    }
    return cache;
  }

  const root = pantherCacheRoot();
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    throw new PantherCacheNotReadyError(cacheInstructions(), root);
  }
  const dates = entries
    .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name))
    .sort()
    .reverse();
  if (dates.length === 0) throw new PantherCacheNotReadyError(cacheInstructions(), root);

  let newest: PantherCache | undefined;
  for (const date of dates) {
    const cache = cacheForDir(path.join(root, date));
    if (!newest) newest = cache;
    if (await isFile(cache.indexPath) && await isFile(cache.txtPath)) return cache;
  }
  throw new PantherCacheNotReadyError(cacheInstructions(newest?.dir), newest?.dir);
}

export interface PantherIndex {
  version: 1;
  dataset: string;
  source_url: string;
  source_sha256: string;
  source_bytes: number;
  text_file: string;
  text_bytes: number;
  built_at: string;
  line_count: number;
  family_count: number;
  families: Record<string, [number, number]>;
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PantherCacheNotReadyError(`PANTHER 缓存索引格式错误：${what}不是对象`);
  }
  return value as Record<string, unknown>;
}

function nonNegativeInt(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PantherCacheNotReadyError(`PANTHER 缓存索引格式错误：${what}不是非负整数`);
  }
  return value;
}

export async function readPantherIndex(cache: PantherCache, expectedSha256: string = PANTHER_PAINT.sha256): Promise<PantherIndex> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(cache.indexPath, 'utf8'));
  } catch {
    throw new PantherCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
  }
  const root = record(parsed, 'index.json');
  if (root.version !== 1 || root.dataset !== PANTHER_PAINT.dataset) {
    throw new PantherCacheNotReadyError(
      `PANTHER 缓存索引不是 ${PANTHER_PAINT.dataset} v1；请运行 npm run panther:index 重建`,
      cache.dir,
    );
  }
  const sha = typeof root.source_sha256 === 'string' ? root.source_sha256 : '';
  if (sha !== expectedSha256) {
    throw new PantherCacheNotReadyError(
      `PANTHER 缓存索引登记源 sha256=${sha || '缺失'}，与代码登记的 ${expectedSha256} 不一致；`
        + '上游可能已更新。请按 manifest 重新下载并用 npm run panther:index 重建',
      cache.dir,
    );
  }
  const textBytes = nonNegativeInt(root.text_bytes, 'text_bytes');
  let actualTextBytes: number;
  try {
    actualTextBytes = (await stat(cache.txtPath)).size;
  } catch {
    throw new PantherCacheNotReadyError(cacheInstructions(cache.dir), cache.dir);
  }
  if (actualTextBytes !== textBytes) {
    throw new PantherCacheNotReadyError(
      `PANTHER 缓存文本 ${actualTextBytes} B 与索引登记 ${textBytes} B 不一致；请重建索引`,
      cache.dir,
    );
  }
  const familiesRaw = record(root.families, 'families');
  const families: Record<string, [number, number]> = {};
  for (const [family, range] of Object.entries(familiesRaw)) {
    if (!/^PTHR\d{5}$/.test(family) || !Array.isArray(range) || range.length !== 2) {
      throw new PantherCacheNotReadyError(`PANTHER 缓存索引 families.${family} 不是 [start,end]`, cache.dir);
    }
    const start = nonNegativeInt(range[0], `families.${family}[0]`);
    const end = nonNegativeInt(range[1], `families.${family}[1]`);
    if (end <= start) throw new PantherCacheNotReadyError(`PANTHER 缓存索引 families.${family} 区间为空`, cache.dir);
    families[family] = [start, end];
  }
  return {
    version: 1,
    dataset: PANTHER_PAINT.dataset,
    source_url: typeof root.source_url === 'string' ? root.source_url : PANTHER_PAINT.url,
    source_sha256: sha,
    source_bytes: nonNegativeInt(root.source_bytes, 'source_bytes'),
    text_file: typeof root.text_file === 'string' ? root.text_file : PANTHER_PAINT.txt,
    text_bytes: textBytes,
    built_at: typeof root.built_at === 'string' ? root.built_at : '',
    line_count: nonNegativeInt(root.line_count, 'line_count'),
    family_count: nonNegativeInt(root.family_count, 'family_count'),
    families,
  };
}

/** 一行 PAINT 家族注释（`PTHR…:ANn` / SF / GO / PC / PTN）。 */
export interface PantherAnnotationRow {
  readonly family: string;
  readonly node: string;
  readonly sf: string | null;
  readonly go: readonly string[];
  readonly pc: readonly string[];
  readonly ptn: string;
}

const NODE_RE = /^(PTHR\d{5}):AN(\d+)$/;
const SF_RE = /^(PTHR\d{5}:SF\d+)\s+/;
const PTN_RE = /^PTN\d+$/;
const GO_RE = /GO:\d{7}/g;
const PC_RE = /PC\d{5}/g;

export function parsePantherAnnotationLine(line: string): PantherAnnotationRow {
  const parts = line.split('\t');
  if (parts.length !== 3) {
    throw new PantherCacheNotReadyError('PANTHER 家族注释行不是 3 个 tab 字段；缓存可能损坏');
  }
  const [nodeId, middleRaw, ptn] = parts as [string, string, string];
  const node = NODE_RE.exec(nodeId);
  if (!node) throw new PantherCacheNotReadyError(`PANTHER 家族注释节点 ID 非法：${nodeId.slice(0, 40)}`);
  const middle = middleRaw.replace(/^\s+/, '');
  const sfMatch = SF_RE.exec(middle);
  const sf = sfMatch?.[1] ?? null;
  const tail = sfMatch ? middle.slice(sfMatch[0].length) : middle;
  const go = [...new Set(tail.match(GO_RE) ?? [])];
  const pc = [...new Set(tail.match(PC_RE) ?? [])];
  // 有些祖先节点只有结构/无 GO/PC（实测 PTHR10004:AN0）；这是合法的「无注释节点」，
  // 不能当坏行丢掉，也不能让整份缓存建索引失败。
  if (!PTN_RE.test(ptn)) {
    throw new PantherCacheNotReadyError(`PANTHER 家族注释行 PTN 非法：${ptn.slice(0, 40)}`);
  }
  return { family: node[1] as string, node: nodeId, sf, go, pc, ptn };
}

export interface PantherFamilyAnnotations {
  readonly found: boolean;
  readonly family: string;
  readonly subfamily: string | null;
  readonly nodes: number;
  readonly subfamilies: ReadonlyArray<{ readonly id: string; readonly count: number }>;
  readonly go: ReadonlyArray<{ readonly id: string; readonly count: number }>;
  readonly pc: ReadonlyArray<{ readonly id: string; readonly count: number }>;
  readonly sampleNodes: readonly string[];
}

function sortedCounts(counts: Map<string, number>): Array<{ id: string; count: number }> {
  return [...counts.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

/** 按 family（可选 subfamily）读一段文本并聚合；只读该 family 的字节区间。 */
export async function readFamilyAnnotations(
  cache: PantherCache,
  family: string,
  subfamily?: string,
  expectedSha256: string = PANTHER_PAINT.sha256,
): Promise<PantherFamilyAnnotations> {
  const index = await readPantherIndex(cache, expectedSha256);
  const range = index.families[family];
  const normalizedSub = subfamily === undefined
    ? null
    : subfamily.includes(':') ? subfamily : `${family}:${subfamily}`;
  if (!range) {
    return {
      found: false, family, subfamily: normalizedSub,
      nodes: 0, subfamilies: [], go: [], pc: [], sampleNodes: [],
    };
  }
  const [start, end] = range;
  const length = end - start;
  const handle = await open(cache.txtPath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const rows = buffer.toString('utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map(parsePantherAnnotationLine)
      .filter((row) => normalizedSub === null || row.sf === normalizedSub);
    const go = new Map<string, number>();
    const pc = new Map<string, number>();
    const sfs = new Map<string, number>();
    const sampleNodes: string[] = [];
    for (const row of rows) {
      for (const id of row.go) go.set(id, (go.get(id) ?? 0) + 1);
      for (const id of row.pc) pc.set(id, (pc.get(id) ?? 0) + 1);
      if (row.sf) sfs.set(row.sf, (sfs.get(row.sf) ?? 0) + 1);
      if (sampleNodes.length < 5) sampleNodes.push(row.node);
    }
    return {
      found: true,
      family,
      subfamily: normalizedSub,
      nodes: rows.length,
      subfamilies: [...sfs.entries()]
        .map(([id, count]) => ({ id, count }))
        .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
      go: sortedCounts(go),
      pc: sortedCounts(pc),
      sampleNodes,
    };
  } finally {
    await handle.close();
  }
}

/** manifest.json 里该 URL 的完成记录；缺失/不完整按缓存未就位处理。 */
export interface ManifestTask {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly state: string;
}

export async function readManifestTask(cache: PantherCache, url: string): Promise<ManifestTask> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(cache.manifestPath, 'utf8'));
  } catch {
    throw new PantherCacheNotReadyError(
      `PANTHER 缓存缺少 download manifest（${cache.manifestPath}）；请用计划中的下载命令重新落盘`,
      cache.dir,
    );
  }
  const root = record(parsed, 'manifest.json');
  const tasks = root.tasks;
  if (!Array.isArray(tasks)) {
    throw new PantherCacheNotReadyError('PANTHER 缓存 manifest.json 缺少 tasks 数组', cache.dir);
  }
  const task = tasks.find((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    return (item as Record<string, unknown>).url === url;
  }) as Record<string, unknown> | undefined;
  if (!task) {
    throw new PantherCacheNotReadyError(`PANTHER 缓存 manifest 里没有 ${url}`, cache.dir);
  }
  const state = typeof task.state === 'string' ? task.state : '';
  const sha256 = typeof task.sha256 === 'string' ? task.sha256 : '';
  const bytes = typeof task.bytes_on_disk === 'number' ? task.bytes_on_disk : NaN;
  if (state !== 'completed' || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(bytes)) {
    throw new PantherCacheNotReadyError(
      `PANTHER 缓存 manifest 里该文件未完成或缺少 sha256/bytes_on_disk（state=${state || '缺失'}）`,
      cache.dir,
    );
  }
  return { url, sha256, bytes, state };
}
