import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import {
  cacheForDir,
  MAIZEGDB_DATASET,
  MAIZEGDB_SOURCE_LIST,
  MAIZEGDB_SOURCES,
  MaizegdbCacheNotReadyError,
  type MaizegdbCache,
  type MaizegdbMeta,
  type MaizegdbSourceHashes,
  type MaizegdbSourceKey,
} from './cache.js';

/**
 * 从官方批量文件生成 MaizeGDB 本地索引：
 *   - `genes.ndjson` / `genes.index.json`：gene model 摘要（坐标、locus、symbol、GO）；
 *   - `structures.ndjson` / `structures.index.json`：gene → transcript / exon / CDS 结构；
 *   - `loci.ndjson` / `loci.index.json`：locus → v5 基因、v4 表达基因、GO 并集；
 *   - `expression.ndjson` / `expression.index.json`：v4 基因 × 23 个组织/条件的 FPKM。
 *
 * 只读本地下载目录、只写本地缓存；**不写仓库、不联网、不把正文读进上下文**。
 */

export interface GeneRecord {
  readonly id: string;
  readonly chr: string;
  readonly start: number;
  readonly end: number;
  readonly strand: string;
  readonly biotype: string;
  readonly transcripts: number;
  readonly canonical: string | null;
  readonly loci: readonly string[];
  readonly symbol: string | null;
  readonly go: readonly string[];
  readonly has_structure: boolean;
}

export interface TranscriptRecord {
  readonly id: string;
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly canonical: boolean;
  readonly exons: ReadonlyArray<readonly [number, number]>;
  readonly cds: ReadonlyArray<readonly [number, number]>;
  readonly utr5: ReadonlyArray<readonly [number, number]>;
  readonly utr3: ReadonlyArray<readonly [number, number]>;
}

export interface StructureRecord {
  readonly id: string;
  readonly chr: string;
  readonly start: number;
  readonly end: number;
  readonly strand: string;
  readonly biotype: string;
  readonly transcripts: readonly TranscriptRecord[];
}

export interface LocusRecord {
  readonly id: string;
  readonly chr: string;
  readonly chromosomes: readonly string[];
  readonly start: number;
  readonly end: number;
  readonly genes: readonly string[];
  readonly v4_genes: readonly string[];
  readonly symbols: readonly string[];
  readonly go: readonly string[];
}

export interface ExpressionRecord {
  readonly gene: string;
  readonly loci: readonly string[];
  readonly values: ReadonlyArray<number | null>;
  readonly tissues: readonly string[];
}

interface GoAnnotation {
  readonly chr: string;
  readonly start: number;
  readonly end: number;
  readonly transcriptCount: number | null;
  readonly canonical: string | null;
  readonly symbol: string | null;
  readonly locus: string | null;
  readonly go: readonly string[];
}

export interface BuildMaizegdbIndexOptions {
  /** 下载目录（含官方批量文件与 manifest.json）。 */
  dir: string;
  /** 期望的源哈希；缺省用代码登记常量。null 只用于测试小缓存。 */
  expectedSources?: MaizegdbSourceHashes | null;
  /** 是否要求 download manifest；默认 true（走 plantomics-download）。测试可关。 */
  requireManifest?: boolean;
}

export interface BuildMaizegdbIndexResult {
  readonly cache: MaizegdbCache;
  readonly meta: MaizegdbMeta;
  readonly counts: MaizegdbMeta['counts'];
}

const GENE_RE = /^Zm00001eb\d{6}$/;
const V4_GENE_RE = /^Zm00001d\d{6}$/;
const GO_RE = /GO:\d{7}/g;

function object(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MaizegdbCacheNotReadyError(`MaizeGDB 索引构建：${what}不是对象`);
  }
  return value as Record<string, unknown>;
}

function positiveInt(value: string, what: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new MaizegdbCacheNotReadyError(`MaizeGDB 索引构建：${what}不是正整数（${value.slice(0, 40)}）`);
  }
  return parsed;
}

function clean(value: string | undefined): string | null {
  if (value === undefined) return null;
  const text = value.trim();
  if (text === '' || text === 'NULL' || text === 'null' || text === '-') return null;
  return text;
}

function parseAttributes(raw: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const part of raw.split(';')) {
    if (!part) continue;
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) attributes[key] = decodeURIComponent(value);
  }
  return attributes;
}

function appendInterval(
  map: Map<string, Array<[number, number]>>,
  key: string,
  start: number,
  end: number,
): void {
  const list = map.get(key) ?? [];
  if (!map.has(key)) map.set(key, list);
  list.push([start, end]);
}

function sortIntervals(list: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...list].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** 把一行 GFF 拆成固定 9 列；列数不对直接报错，不静默跳过。 */
function gffColumns(line: string): [string, string, string, number, number, string, string, string, Record<string, string>] {
  const parts = line.split('\t');
  if (parts.length !== 9) {
    throw new MaizegdbCacheNotReadyError(`MaizeGDB GFF 行不是 9 列（${parts.length} 列）`);
  }
  const [seqid, source, type, startRaw, endRaw, score, strand, phase, attributes] = parts as [
    string, string, string, string, string, string, string, string, string,
  ];
  return [
    seqid, source, type,
    positiveInt(startRaw, 'GFF start'),
    positiveInt(endRaw, 'GFF end'),
    score, strand, phase, parseAttributes(attributes),
  ];
}

/**
 * 解析主 GFF 与非编码 GFF。两类文件互不重叠；重复 gene ID 直接报错。
 * 只保留 `gene` / `mRNA` / `noncoding_transcript` / `exon` / `CDS` / UTR。
 */
async function parseGff(
  gzPath: string,
  label: string,
  into: Map<string, StructureRecord>,
): Promise<void> {
  let current: StructureRecord | null = null;
  let geneId: string | null = null;
  const transcripts = new Map<string, TranscriptRecord>();
  const exons = new Map<string, Array<[number, number]>>();
  const cds = new Map<string, Array<[number, number]>>();
  const utr5 = new Map<string, Array<[number, number]>>();
  const utr3 = new Map<string, Array<[number, number]>>();

  const finishGene = (): void => {
    if (!current) return;
    const list: TranscriptRecord[] = [];
    for (const transcript of transcripts.values()) {
      list.push({
        ...transcript,
        exons: sortIntervals(exons.get(transcript.id) ?? []),
        cds: sortIntervals(cds.get(transcript.id) ?? []),
        utr5: sortIntervals(utr5.get(transcript.id) ?? []),
        utr3: sortIntervals(utr3.get(transcript.id) ?? []),
      });
    }
    const record: StructureRecord = { ...current, transcripts: list };
    if (into.has(record.id)) {
      throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} 出现重复 gene ID：${record.id}`);
    }
    into.set(record.id, record);
    current = null;
    geneId = null;
    transcripts.clear();
    exons.clear();
    cds.clear();
    utr5.clear();
    utr3.clear();
  };

  const input = createReadStream(gzPath).pipe(createGunzip());
  const reader = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (const line of reader) {
      lineNumber += 1;
      if (line === '' || line.startsWith('#') || line.startsWith('chr#')) continue;
      const [seqid, , type, start, end, , strand, , attrs] = gffColumns(line);
      if (type === 'gene') {
        finishGene();
        const id = clean(attrs.ID);
        if (!id || !GENE_RE.test(id)) {
          throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} 第 ${lineNumber} 行 gene ID 非法：${String(attrs.ID).slice(0, 40)}`);
        }
        if (start > end) throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} gene ${id} 起止颠倒`);
        current = {
          id,
          chr: seqid,
          start,
          end,
          strand: strand === '-' ? '-' : strand === '+' ? '+' : '.',
          biotype: clean(attrs.biotype) ?? 'unknown',
          transcripts: [],
        };
        geneId = id;
        continue;
      }
      if (!current || !geneId) {
        // GFF 顶部的 chromosome / scaffold / assembly 行不是基因结构；跳过，不算坏行。
        if (['chromosome', 'scaffold', 'region', 'assembly'].includes(type)) continue;
        throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} 第 ${lineNumber} 行 ${type} 在 gene 之前出现`);
      }
      if (type === 'mRNA' || type === 'noncoding_transcript') {
        const id = clean(attrs.ID);
        const parent = clean(attrs.Parent);
        if (!id || parent !== geneId) {
          throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} 第 ${lineNumber} 行转录本 ID/Parent 非法（${type}）`);
        }
        if (start > end) throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} 转录本 ${id} 起止颠倒`);
        if (transcripts.has(id)) {
          throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} 出现重复转录本 ID：${id}`);
        }
        transcripts.set(id, {
          id,
          type,
          start,
          end,
          canonical: attrs.canonical_transcript === '1' || attrs.canonical_transcript === 'true',
          exons: [],
          cds: [],
          utr5: [],
          utr3: [],
        });
        continue;
      }
      if (!['exon', 'CDS', 'five_prime_UTR', 'three_prime_UTR'].includes(type)) continue;
      const parents = (clean(attrs.Parent) ?? '').split(',').map((item) => item.trim()).filter(Boolean);
      if (parents.length === 0) {
        throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} 第 ${lineNumber} 行 ${type} 缺少 Parent`);
      }
      for (const parent of parents) {
        const transcript = transcripts.get(parent);
        if (!transcript) {
          throw new MaizegdbCacheNotReadyError(
            `MaizeGDB ${label} 第 ${lineNumber} 行 ${type} 的 Parent=${parent} 没有对应转录本（GFF 不是按 gene 连续排列？）`,
          );
        }
        if (start > end) throw new MaizegdbCacheNotReadyError(`MaizeGDB ${label} ${type} 起止颠倒`);
        if (type === 'exon') appendInterval(exons, parent, start, end);
        else if (type === 'CDS') appendInterval(cds, parent, start, end);
        else if (type === 'five_prime_UTR') appendInterval(utr5, parent, start, end);
        else appendInterval(utr3, parent, start, end);
      }
    }
    finishGene();
  } finally {
    reader.close();
  }
}

/** 极简 CSV：支持双引号包裹、`""` 转义；不处理字段内换行（本文件实测无）。 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] as string;
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (quoted) throw new MaizegdbCacheNotReadyError('MaizeGDB CSV 行引号未闭合');
  fields.push(current);
  return fields;
}

function goIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.match(GO_RE) ?? [])].sort();
}

async function parseGoCsv(gzPath: string): Promise<Map<string, GoAnnotation>> {
  const out = new Map<string, GoAnnotation>();
  const input = createReadStream(gzPath).pipe(createGunzip());
  const reader = createInterface({ input, crlfDelay: Infinity });
  let header: string[] | null = null;
  let lineNumber = 0;
  try {
    for await (const raw of reader) {
      lineNumber += 1;
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line === '') continue;
      const fields = parseCsvLine(line);
      if (!header) {
        header = fields.map((item) => item.replace(/^\uFEFF/, '').trim());
        continue;
      }
      if (fields.length !== header.length) {
        throw new MaizegdbCacheNotReadyError(
          `MaizeGDB GO CSV 第 ${lineNumber} 行 ${fields.length} 列，表头 ${header.length} 列`,
        );
      }
      const row: Record<string, string> = {};
      for (let index = 0; index < header.length; index += 1) {
        row[header[index] as string] = fields[index] as string;
      }
      const id = clean(row.gene_model);
      if (!id || !GENE_RE.test(id)) {
        throw new MaizegdbCacheNotReadyError(`MaizeGDB GO CSV 第 ${lineNumber} 行 gene_model 非法：${String(row.gene_model).slice(0, 40)}`);
      }
      const chr = clean(row.gene_model_chr);
      if (!chr) throw new MaizegdbCacheNotReadyError(`MaizeGDB GO CSV ${id} 缺少 gene_model_chr`);
      const start = positiveInt(row.gene_model_start ?? '', `GO CSV ${id} start`);
      const end = positiveInt(row.gene_model_end ?? '', `GO CSV ${id} end`);
      const transcriptCountRaw = clean(row.transcript_count);
      const transcriptCount = transcriptCountRaw === null ? null : Number.parseInt(transcriptCountRaw, 10);
      if (transcriptCount !== null && (!Number.isSafeInteger(transcriptCount) || transcriptCount < 0)) {
        throw new MaizegdbCacheNotReadyError(`MaizeGDB GO CSV ${id} transcript_count 非法`);
      }
      const annotation: GoAnnotation = {
        chr,
        start,
        end,
        transcriptCount,
        canonical: clean(row.canonical_transcript_name),
        symbol: clean(row.locus_symbol),
        locus: clean(row.locus_name),
        go: goIds(row.obo_terms),
      };
      const previous = out.get(id);
      if (previous) {
        if (previous.chr !== annotation.chr || previous.start !== annotation.start || previous.end !== annotation.end) {
          throw new MaizegdbCacheNotReadyError(`MaizeGDB GO CSV ${id} 重复行但坐标不一致`);
        }
        out.set(id, {
          ...previous,
          go: [...new Set([...previous.go, ...annotation.go])].sort(),
        });
      } else {
        out.set(id, annotation);
      }
    }
  } finally {
    reader.close();
  }
  return out;
}

async function parseLocusTsv(gzPath: string): Promise<Map<string, string[]>> {
  const out = new Map<string, Set<string>>();
  const input = createReadStream(gzPath).pipe(createGunzip());
  const reader = createInterface({ input, crlfDelay: Infinity });
  let header = true;
  let lineNumber = 0;
  try {
    for await (const raw of reader) {
      lineNumber += 1;
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line.trim()) continue;
      // 上游文件末尾有 `(19685 rows)` 这类统计行，不是数据。
      if (/^\(\d+ rows\)$/.test(line.trim())) continue;
      if (header) {
        // 第一行是表头（v5/v4 都是 `gene_name<TAB>locus_name`）；不能当数据。
        header = false;
        continue;
      }
      const parts = line.split('\t');
      if (parts.length < 2) {
        throw new MaizegdbCacheNotReadyError(`MaizeGDB locus TSV 第 ${lineNumber} 行不是 2 列`);
      }
      const gene = clean(parts[0]);
      const locus = clean(parts[1]);
      if (!gene || !locus) continue;
      const set = out.get(gene) ?? new Set<string>();
      set.add(locus);
      out.set(gene, set);
    }
  } finally {
    reader.close();
  }
  const result = new Map<string, string[]>();
  for (const [gene, loci] of out) result.set(gene, [...loci].sort());
  return result;
}

async function parseExpression(
  path: string,
  v4Locus: Map<string, string[]>,
): Promise<{ tissues: string[]; records: ExpressionRecord[] }> {
  const text = await readFile(path, 'utf8');
  const lines = text.split(/\r?\n/).filter((line) => line !== '');
  if (lines.length === 0) throw new MaizegdbCacheNotReadyError('MaizeGDB 表达矩阵为空');
  const tissues = (lines[0] as string).split('\t').slice(1).map((item) => item.trim());
  if (tissues.length === 0 || tissues.some((item) => item === '')) {
    throw new MaizegdbCacheNotReadyError('MaizeGDB 表达矩阵表头没有组织/条件列');
  }
  const records: ExpressionRecord[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const parts = (lines[index] as string).split('\t');
    if (parts.length !== tissues.length + 1) {
      throw new MaizegdbCacheNotReadyError(
        `MaizeGDB 表达矩阵第 ${index + 1} 行 ${parts.length} 列，表头 ${tissues.length + 1} 列`,
      );
    }
    const gene = clean(parts[0]);
    if (!gene || !V4_GENE_RE.test(gene)) {
      throw new MaizegdbCacheNotReadyError(`MaizeGDB 表达矩阵第 ${index + 1} 行 geneID 非法：${String(parts[0]).slice(0, 40)}`);
    }
    const values: Array<number | null> = [];
    for (let column = 1; column < parts.length; column += 1) {
      const raw = (parts[column] as string).trim();
      if (raw === '' || raw === 'NA' || raw === 'NaN') {
        values.push(null);
      } else {
        const value = Number(raw);
        if (!Number.isFinite(value)) {
          throw new MaizegdbCacheNotReadyError(`MaizeGDB 表达矩阵 ${gene} 的 ${tissues[column - 1]} 不是数值：${raw.slice(0, 20)}`);
        }
        values.push(value);
      }
    }
    records.push({ gene, loci: v4Locus.get(gene) ?? [], values, tissues });
  }
  return { tissues, records };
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

async function verifyDownloadManifest(
  manifestPath: string,
  fileInfo: Map<MaizegdbSourceKey, { sha256: string; bytes: number }>,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    throw new MaizegdbCacheNotReadyError(
      `MaizeGDB 缓存缺少 download manifest（${manifestPath}）；请用 plantomics-download 重新落盘`,
    );
  }
  const root = object(parsed, 'manifest.json');
  const tasks = root.tasks;
  if (!Array.isArray(tasks)) {
    throw new MaizegdbCacheNotReadyError('MaizeGDB download manifest 缺少 tasks 数组');
  }
  for (const source of MAIZEGDB_SOURCE_LIST) {
    const expected = fileInfo.get(source.key as MaizegdbSourceKey);
    if (!expected) throw new MaizegdbCacheNotReadyError(`MaizeGDB 缺少源文件 ${source.key} 的哈希`);
    const task = tasks.find((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const record = item as Record<string, unknown>;
      return record.url === source.url;
    }) as Record<string, unknown> | undefined;
    if (!task) {
      throw new MaizegdbCacheNotReadyError(`MaizeGDB download manifest 里没有 ${source.key}（${source.url}）`);
    }
    const state = typeof task.state === 'string' ? task.state : '';
    const sha = typeof task.sha256 === 'string' ? task.sha256 : '';
    const bytes = typeof task.bytes_on_disk === 'number' ? task.bytes_on_disk : NaN;
    if (state !== 'completed' || sha !== expected.sha256 || bytes !== expected.bytes) {
      throw new MaizegdbCacheNotReadyError(
        `MaizeGDB download manifest 的 ${source.key} 未完成或与落盘不一致`
          + `（state=${state || '缺失'}，sha256=${sha || '缺失'}，bytes=${String(bytes)}）`,
      );
    }
  }
}

interface NdjsonWriteResult {
  readonly count: number;
  readonly bytes: number;
  readonly entries: Record<string, [number, number]>;
}

async function writeNdjson<T>(
  file: string,
  records: readonly T[],
  keyOf: (record: T) => string,
): Promise<NdjsonWriteResult> {
  const tmp = `${file}.tmp`;
  const out = createWriteStream(tmp);
  let offset = 0;
  const entries: Record<string, [number, number]> = {};
  try {
    for (const record of records) {
      const line = `${JSON.stringify(record)}\n`;
      const start = offset;
      offset += Buffer.byteLength(line, 'utf8');
      entries[keyOf(record)] = [start, offset];
      if (!out.write(line)) await once(out, 'drain');
    }
    out.end();
    await finished(out);
    await rename(tmp, file);
  } catch (error) {
    out.destroy();
    await finished(out).catch(() => undefined);
    await rm(tmp, { force: true });
    throw error;
  }
  return { count: records.length, bytes: offset, entries };
}

async function writeIndex(
  file: string,
  kind: string,
  dataFile: string,
  key: string,
  written: NdjsonWriteResult,
  builtAt: string,
): Promise<void> {
  const tmp = `${file}.tmp`;
  const index = {
    version: 1,
    kind,
    file: dataFile,
    key,
    count: written.count,
    bytes: written.bytes,
    built_at: builtAt,
    entries: written.entries,
  };
  await writeFile(tmp, `${JSON.stringify(index)}\n`, 'utf8');
  await rename(tmp, file);
}

function sortById<T extends { readonly id: string }>(records: T[]): T[] {
  return records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export async function buildMaizegdbIndex(
  options: BuildMaizegdbIndexOptions,
): Promise<BuildMaizegdbIndexResult> {
  const cache = cacheForDir(options.dir);
  await mkdir(cache.dir, { recursive: true });

  const fileInfo = new Map<MaizegdbSourceKey, { sha256: string; bytes: number }>();
  for (const source of MAIZEGDB_SOURCE_LIST) {
    const file = `${cache.dir}/${source.filename}`;
    let bytes: number;
    try {
      bytes = (await stat(file)).size;
    } catch {
      throw new MaizegdbCacheNotReadyError(
        `MaizeGDB 缓存里没有 ${source.filename}；先运行 npm run download -- ${source.url} --source maizegdb`,
        cache.dir,
      );
    }
    const sha = await sha256File(file);
    const expected = options.expectedSources === undefined
      ? MAIZEGDB_SOURCES[source.key as MaizegdbSourceKey].sha256
      : options.expectedSources === null
        ? undefined
        : options.expectedSources[source.key as MaizegdbSourceKey];
    if (expected !== undefined && sha !== expected) {
      throw new MaizegdbCacheNotReadyError(
        `MaizeGDB ${source.filename} sha256=${sha}，与期望 ${expected} 不一致；`
          + '上游可能已更新或文件不完整。请按 manifest 重新下载后再建索引',
        cache.dir,
      );
    }
    if (options.expectedSources !== null && bytes !== source.bytes) {
      throw new MaizegdbCacheNotReadyError(
        `MaizeGDB ${source.filename} 大小 ${bytes} B，与代码登记的 ${source.bytes} B 不一致`,
        cache.dir,
      );
    }
    fileInfo.set(source.key as MaizegdbSourceKey, { sha256: sha, bytes });
  }

  if (options.requireManifest !== false) {
    await verifyDownloadManifest(cache.downloadManifestPath, fileInfo);
  }

  const structures = new Map<string, StructureRecord>();
  await parseGff(`${cache.dir}/${MAIZEGDB_SOURCES.gff.filename}`, '主 GFF', structures);
  await parseGff(`${cache.dir}/${MAIZEGDB_SOURCES.ncGff.filename}`, '非编码 GFF', structures);

  const go = await parseGoCsv(`${cache.dir}/${MAIZEGDB_SOURCES.go.filename}`);
  const locusV5Raw = await parseLocusTsv(`${cache.dir}/${MAIZEGDB_SOURCES.locusV5.filename}`);
  const locusV4 = await parseLocusTsv(`${cache.dir}/${MAIZEGDB_SOURCES.locusV4.filename}`);
  const { tissues, records: expression } = await parseExpression(
    `${cache.dir}/${MAIZEGDB_SOURCES.expression.filename}`,
    locusV4,
  );

  // gene model → v5 locus（可有多个：210+ 个基因实测映射到 2–6 个 locus，不能静默选一个）。
  const geneLocus = new Map<string, string[]>();
  for (const [geneId, loci] of locusV5Raw) {
    if (loci.length > 0) geneLocus.set(geneId, [...loci].sort());
  }

  const geneIds = new Set<string>([
    ...structures.keys(),
    ...go.keys(),
    ...geneLocus.keys(),
  ]);
  const genes: GeneRecord[] = [];
  for (const id of geneIds) {
    const structure = structures.get(id);
    const annotation = go.get(id);
    const chr = structure?.chr ?? annotation?.chr;
    const start = structure?.start ?? annotation?.start;
    const end = structure?.end ?? annotation?.end;
    if (!chr || start === undefined || end === undefined) {
      throw new MaizegdbCacheNotReadyError(`MaizeGDB 基因 ${id} 既没有 GFF 结构也没有 GO 坐标`);
    }
    const canonical = structure?.transcripts.find((item) => item.canonical)?.id
      ?? annotation?.canonical
      ?? null;
    genes.push({
      id,
      chr,
      start,
      end,
      strand: structure?.strand ?? '.',
      biotype: structure?.biotype ?? 'unknown',
      transcripts: structure?.transcripts.length ?? annotation?.transcriptCount ?? 0,
      canonical,
      loci: geneLocus.get(id) ?? (annotation?.locus ? [annotation.locus] : []),
      symbol: annotation?.symbol ?? null,
      go: annotation?.go ?? [],
      has_structure: structure !== undefined,
    });
  }
  sortById(genes);

  const structureList: StructureRecord[] = [];
  for (const id of geneIds) {
    const structure = structures.get(id);
    if (structure) structureList.push(structure);
  }
  sortById(structureList);

  // locus 索引：只收 v5 locus（v4-only locus 仍可通过 v4 表达工具访问）。
  const geneById = new Map(genes.map((record) => [record.id, record] as const));
  const locusGenes = new Map<string, string[]>();
  for (const [geneId, loci] of geneLocus) {
    for (const locus of loci) {
      const list = locusGenes.get(locus) ?? [];
      list.push(geneId);
      locusGenes.set(locus, list);
    }
  }
  const locusV4Genes = new Map<string, string[]>();
  const expressionGenes = new Set(expression.map((record) => record.gene));
  for (const [geneId, loci] of locusV4) {
    if (!expressionGenes.has(geneId)) continue;
    for (const locus of loci) {
      const list = locusV4Genes.get(locus) ?? [];
      list.push(geneId);
      locusV4Genes.set(locus, list);
    }
  }
  const loci: LocusRecord[] = [];
  for (const [locus, locusGeneIds] of locusGenes) {
    const records = locusGeneIds
      .map((geneId) => geneById.get(geneId))
      .filter((record): record is GeneRecord => record !== undefined);
    if (records.length === 0) continue;
    const chrSet = new Set(records.map((record) => record.chr));
    const start = Math.min(...records.map((record) => record.start));
    const end = Math.max(...records.map((record) => record.end));
    const goSet = new Set<string>();
    for (const record of records) for (const term of record.go) goSet.add(term);
    loci.push({
      id: locus,
      chr: chrSet.size === 1 ? [...chrSet][0] as string : 'multiple',
      chromosomes: [...chrSet].sort(),
      start,
      end,
      genes: records.map((record) => record.id).sort(),
      v4_genes: [...(locusV4Genes.get(locus) ?? [])].sort(),
      symbols: [...new Set(records.map((record) => record.symbol).filter((item): item is string => item !== null))].sort(),
      go: [...goSet].sort(),
    });
  }
  loci.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const expressionRecords = [...expression].sort((a, b) => (a.gene < b.gene ? -1 : a.gene > b.gene ? 1 : 0));

  const builtAt = new Date().toISOString();
  const genesWritten = await writeNdjson(cache.genesPath, genes, (record) => record.id);
  await writeIndex(cache.genesIndexPath, 'genes', 'genes.ndjson', 'id', genesWritten, builtAt);
  const structuresWritten = await writeNdjson(cache.structuresPath, structureList, (record) => record.id);
  await writeIndex(cache.structuresIndexPath, 'structures', 'structures.ndjson', 'id', structuresWritten, builtAt);
  const lociWritten = await writeNdjson(cache.lociPath, loci, (record) => record.id);
  await writeIndex(cache.lociIndexPath, 'loci', 'loci.ndjson', 'id', lociWritten, builtAt);
  const expressionWritten = await writeNdjson(cache.expressionPath, expressionRecords, (record) => record.gene);
  await writeIndex(cache.expressionIndexPath, 'expression', 'expression.ndjson', 'gene', expressionWritten, builtAt);

  const goTerms = new Set<string>();
  for (const record of genes) for (const term of record.go) goTerms.add(term);

  const meta: MaizegdbMeta = {
    version: 1,
    dataset: MAIZEGDB_DATASET,
    built_at: builtAt,
    version_note: 'B73 NAM v5（Zm00001eb.1；GFF 头 2020-07-02）+ 非编码 GFF；'
      + '表达 Walley et al. 2016（B73 v4，Zm00001d.2，FPKM，23 个组织/条件）',
    sources: Object.fromEntries(MAIZEGDB_SOURCE_LIST.map((source) => {
      const info = fileInfo.get(source.key as MaizegdbSourceKey);
      if (!info) throw new MaizegdbCacheNotReadyError(`MaizeGDB 缺少源文件信息：${source.key}`);
      return [source.key, {
        key: source.key,
        filename: source.filename,
        url: source.url,
        sha256: info.sha256,
        bytes: info.bytes,
      }];
    })),
    counts: {
      genes: genes.length,
      structures: structureList.length,
      loci: loci.length,
      expression: expressionRecords.length,
      go_terms: goTerms.size,
    },
    tissues,
    expression_study: {
      citation: 'Walley JW et al. 2016, Science 353(6301): 814-818',
      doi: '10.1126/science.aag1125',
      assembly: 'B73 RefGen v4（Zm-B73-REFERENCE-GRAMENE-4.0）',
      annotation: 'Zm00001d.2',
      measurement: 'FPKM（RNA-seq 发育图谱；不是 raw counts，也不是 TPM）',
    },
  };

  await writeFile(cache.metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return { cache, meta, counts: meta.counts };
}
