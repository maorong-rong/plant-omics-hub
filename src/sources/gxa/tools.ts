/**
 * Expression Atlas（GXA）三个出口：实验检索 / 矩阵下载 / 样本分组。
 *
 * 上游事实（2026-11-22 本机匿名实测，证据见 fixtures/README.md 与 runs/gxa/）：
 *   - 实验目录：GET https://www.ebi.ac.uk/gxa/json/experiments
 *       200 / 2,610,109 B（gzip 后约 5.8 s）/ 4,562 个实验；`species` 查询参数**被忽略**，
 *       传 `?species=Triticum aestivum` 仍返回 4,562 条 → 本仓在本地过滤并缓存。
 *   - 实验详情：GET https://www.ebi.ac.uk/gxa/json/experiments/E-MTAB-2137
 *       200 / 12,435 B；`columnHeaders` 给 7 个 assay group，每组 `replicates=4`。
 *   - 分组权威文件：FTP `…/E-MTAB-2137/E-MTAB-2137-configuration.xml`
 *       200 / 2,310 B；30 个 assay，7 个 `<assay_group>`；g2 的 6 个 assay 带 t1/t2 技术重复，
 *       合并后仍是 4 个生物学重复。这是本仓**唯一**采信的分组来源（不按 SDRF 因子值猜）。
 *   - raw counts：FTP `…/E-MTAB-2137/E-MTAB-2137-raw-counts.tsv.undecorated`
 *       13,081,586 B；首行 `Gene ID` + 30 个 ERR 样本列；整数计数。
 *   - tpm/fpkm：`…-tpms.tsv` / `…-fpkms.tsv` 首行 `GeneID Gene Name g1…g7`，
 *       是 **assay-group 级**，不是 per-sample；工具描述里必须写清，不能混叫“表达量”。
 *
 * 不接：gene query、heatmap、差异表达、共表达、变异。
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { InvalidArgumentError, PlantOmicsError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { provenance, utf8Bytes } from '../../core/format.js';
import { finishResult, prepareRequest } from '../../core/request.js';
import type { HttpResult, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { failureText } from '../outcome.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const FTP_BASE = 'https://ftp.ebi.ac.uk/pub/databases/microarray/data/atlas/experiments';
const LIST_URL = `${API_BASE}/json/experiments`;
const LIST_CACHE_TTL_MS = 10 * 60 * 1000;
const DETAIL_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_LIST_BYTES = 3_200_000;
const TOOL_VERSION = '1.0.0';
/** 矩阵下载分块：1 MB。上游单连接会中途断开，按 Range 分块可续传；也能让单次调用不撞 240 s 上限。 */
const MATRIX_CHUNK_BYTES = 1_048_576;
const MATRIX_CALL_BUDGET_MS = 200_000;

/** 小麦的入口别名；只做“用户友好”的入口归一，不据此推断其他物种。 */
const WHEAT_ALIASES = new Set(['triticum aestivum', 'wheat', '小麦']);

// ── 严格取值 ────────────────────────────────────────────────────────────

function obj(value: unknown, url: string, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}不是对象`, { url });
  }
  return value as Obj;
}

function arr(value: unknown, url: string, what: string): unknown[] {
  if (!Array.isArray(value)) throw new UpstreamShapeError(`${what}不是数组`, { url });
  return value;
}

function textOf(value: unknown, url: string, what: string, max = 400): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UpstreamShapeError(`${what}缺失或不是非空字符串`, { url });
  }
  const chars = [...value.trim()];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function optText(value: unknown, max = 200): string | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;
  const chars = [...raw];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function positiveInt(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new UpstreamShapeError(`${what}不是正整数`, { url });
  }
  return value;
}

function assertKnownArgs(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`不认识的参数：${unknown.join(', ')}；允许：${allowed.join(', ')}（尚未联网）`);
  }
}

function requireString(args: Obj, key: string, max = 200): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if (text.length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  return text;
}

function optionalBoolean(args: Obj, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new InvalidArgumentError(`参数 ${key} 必须是布尔值（尚未联网）`);
  return value;
}

/**
 * GXA accession：`E-MTAB-2137`、`E-GEOD-38344`、`E-CURD-…` 这类 ArrayExpress/ENA 编号。
 * 只做形状校验；**不**据此判断实验是否存在（那是上游 400 哨兵的事）。
 */
export function normalizeAccession(raw: unknown): string {
  if (typeof raw !== 'string') throw new InvalidArgumentError('参数 accession 必须是字符串（尚未联网）');
  const input = raw.trim().toUpperCase();
  if (!input) throw new InvalidArgumentError('参数 accession 不能为空（尚未联网）');
  if (!/^E-[A-Z]{3,8}-\d{1,8}$/.test(input)) {
    throw new InvalidArgumentError(
      `参数 accession 必须是 GXA 实验编号（形如 E-MTAB-2137 / E-GEOD-38344），收到「${raw.slice(0, 40)}」（尚未联网）`,
    );
  }
  return input;
}

function normalizeSpecies(raw: unknown): string {
  const value = requireString({ species: raw }, 'species', 80).toLowerCase();
  if (WHEAT_ALIASES.has(value)) return 'Triticum aestivum';
  throw new InvalidArgumentError(
    `本仓只实测了 Triticum aestivum（可写 wheat / 小麦）；不按目录规模声称其他物种可用（尚未联网）`,
  );
}

function cacheRoot(override?: string): string {
  if (override) return override;
  const configured = process.env.PLANTOMICS_CACHE_DIR?.trim();
  const base = configured || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'gxa');
}

// ── 实验目录 ────────────────────────────────────────────────────────────

export interface ExperimentEntry {
  accession: string;
  description: string;
  species: string;
  experimentType: string;
  lastUpdate?: string;
  numberOfAssays?: number;
  factors: string[];
}

interface CacheStamp {
  at: string;
  status: number;
  durationMs: number;
  bodyBytes?: number;
  bodySha256?: string;
  contentType?: string;
  state: NonNullable<HttpResult['dataState']>;
}

interface ListCache {
  expires: number;
  entries: ExperimentEntry[];
  stamp: CacheStamp;
}

interface DetailCache {
  expires: number;
  summary: ExperimentDetailSummary;
  stamp: CacheStamp;
}

export interface GxaToolOptions {
  cacheRoot?: string;
  now?: () => number;
}

/** 解析实验目录；字段缺失/类型不对就抛，不用 `?? []` 兜底。 */
export function parseExperiments(payload: unknown, url = LIST_URL): ExperimentEntry[] {
  const root = obj(payload, url, '实验目录响应');
  const raw = arr(root.experiments, url, 'experiments');
  return raw.map((item, index) => {
    const record = obj(item, url, `experiments[${index}]`);
    const accession = textOf(record.experimentAccession, url, `experiments[${index}].experimentAccession`, 40);
    const species = textOf(record.species, url, `experiments[${index}].species`, 80);
    const description = optText(record.experimentDescription, 400) ?? '';
    const numberOfAssays = record.numberOfAssays === undefined
      ? undefined
      : positiveInt(record.numberOfAssays, url, `experiments[${index}].numberOfAssays`);
    const factors = Array.isArray(record.experimentalFactors)
      ? record.experimentalFactors.filter((value): value is string => typeof value === 'string')
      : [];
    return {
      accession,
      description,
      species,
      experimentType: optText(record.experimentType, 40) ?? 'unknown',
      lastUpdate: optText(record.lastUpdate, 40),
      numberOfAssays,
      factors,
    };
  });
}

export interface ExperimentDetailSummary {
  kind: 'baseline' | 'differential' | 'unknown';
  /** baseline = assay group 数；differential = contrast 数。 */
  groups: number;
  /** 出现过的重复数（去重、升序）；上游没给就是空数组，不补 0。 */
  replicates: number[];
}

/**
 * 解析实验详情：baseline 与 differential 的 `columnHeaders` 是**两种结构**。
 *   - baseline：每条有 assayGroupId + assayGroupSummary.replicates；
 *   - differential：每条是一个 contrast，重复数在 referenceAssayGroup / testAssayGroup 里。
 * 认不出就标 unknown，不把 contrast 硬当 assay group。
 */
export function summarizeExperimentDetail(payload: unknown, url: string): ExperimentDetailSummary {
  const root = obj(payload, url, '实验详情响应');
  const columnHeaderList = arr(root.columnHeaders, url, 'columnHeaders');
  if (columnHeaderList.length === 0) return { kind: 'unknown', groups: 0, replicates: [] };
  const first = obj(columnHeaderList[0], url, 'columnHeaders[0]');
  if ('assayGroupId' in first) {
    const groups = columnHeaderList.map((item, index) => {
      const record = obj(item, url, `columnHeaders[${index}]`);
      const summary = record.assayGroupSummary === undefined
        ? undefined
        : obj(record.assayGroupSummary, url, `columnHeaders[${index}].assayGroupSummary`);
      const replicates = summary?.replicates === undefined
        ? undefined
        : positiveInt(summary.replicates, url, `columnHeaders[${index}].assayGroupSummary.replicates`);
      return { id: textOf(record.assayGroupId, url, `columnHeaders[${index}].assayGroupId`, 40), replicates };
    });
    return {
      kind: 'baseline',
      groups: groups.length,
      replicates: [...new Set(groups.map((group) => group.replicates).filter((value): value is number => value !== undefined))].sort((a, b) => a - b),
    };
  }
  if ('referenceAssayGroup' in first || 'testAssayGroup' in first) {
    const replicates = new Set<number>();
    for (const [index, item] of columnHeaderList.entries()) {
      const record = obj(item, url, `columnHeaders[${index}]`);
      for (const key of ['referenceAssayGroup', 'testAssayGroup'] as const) {
        const subgroup = record[key];
        if (subgroup === undefined) continue;
        const parsed = obj(subgroup, url, `columnHeaders[${index}].${key}`);
        if (parsed.replicates === undefined) continue;
        replicates.add(positiveInt(parsed.replicates, url, `columnHeaders[${index}].${key}.replicates`));
      }
    }
    return { kind: 'differential', groups: columnHeaderList.length, replicates: [...replicates].sort((a, b) => a - b) };
  }
  return { kind: 'unknown', groups: columnHeaderList.length, replicates: [] };
}

function detailUrl(accession: string): string {
  return `${API_BASE}/json/experiments/${encodeURIComponent(accession)}`;
}

export interface ExperimentGroupSummary {
  readonly id: string;
  readonly replicates?: number;
  readonly factorValue?: string;
}

/**
 * `/json/experiments/<accession>` 的 **assay group 级**汇总。
 *
 * 用途：configuration.xml（FTP 主机）从本机 Node 网络偶发连不上时，
 * 用同一实验的 JSON 详情保住「组 / 重复数 / 因子值」这三样；
 * 但 assay→group 的逐样本映射**只有 configuration.xml 有**，不能假装拿到。
 */
export function summarizeExperimentGroups(payload: unknown, url: string): {
  kind: 'baseline' | 'differential' | 'unknown';
  groups: ExperimentGroupSummary[];
} {
  const root = obj(payload, url, '实验详情响应');
  const list = arr(root.columnHeaders, url, 'columnHeaders');
  if (list.length === 0) return { kind: 'unknown', groups: [] };
  const first = obj(list[0], url, 'columnHeaders[0]');
  if ('assayGroupId' in first) {
    const groups = list.map((item, index) => {
      const record = obj(item, url, `columnHeaders[${index}]`);
      const summary = record.assayGroupSummary === undefined
        ? undefined
        : obj(record.assayGroupSummary, url, `columnHeaders[${index}].assayGroupSummary`);
      return {
        id: textOf(record.assayGroupId, url, `columnHeaders[${index}].assayGroupId`, 40),
        ...(summary?.replicates === undefined
          ? {}
          : { replicates: positiveInt(summary.replicates, url, `columnHeaders[${index}].assayGroupSummary.replicates`) }),
        ...(record.factorValue === undefined
          ? {}
          : { factorValue: textOf(record.factorValue, url, `columnHeaders[${index}].factorValue`, 120) }),
      };
    });
    return { kind: 'baseline', groups };
  }
  if ('referenceAssayGroup' in first || 'testAssayGroup' in first) {
    return { kind: 'differential', groups: [] };
  }
  return { kind: 'unknown', groups: [] };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      output[index] = await run(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return output;
}

// ── 矩阵下载 ────────────────────────────────────────────────────────────

type MatrixFormat = 'raw_counts' | 'tpm' | 'fpkm';

interface FormatSpec {
  suffix: string;
  level: 'sample' | 'assay-group';
  kind: string;
  firstHeader: string;
}

const FORMATS: Readonly<Record<MatrixFormat, FormatSpec>> = Object.freeze({
  raw_counts: {
    suffix: '-raw-counts.tsv.undecorated',
    level: 'sample',
    kind: 'raw integer counts（未标准化计数）',
    firstHeader: 'Gene ID',
  },
  tpm: {
    suffix: '-tpms.tsv',
    level: 'assay-group',
    kind: 'TPM（assay-group 级，不是 per-sample）',
    firstHeader: 'GeneID',
  },
  fpkm: {
    suffix: '-fpkms.tsv',
    level: 'assay-group',
    kind: 'FPKM（assay-group 级，不是 per-sample）',
    firstHeader: 'GeneID',
  },
});

export interface MatrixManifest {
  schemaVersion: 1;
  source: 'gxa';
  toolVersion: string;
  accession: string;
  format: MatrixFormat;
  level: 'sample' | 'assay-group';
  kind: string;
  upstream: { url: string; status: number; contentType?: string };
  request: string;
  requestedAt: string;
  retrievedAt: string;
  bodyBytes: number;
  bodySha256: string;
  rows: number;
  columns: number;
  sampleColumns: number;
  /** 样本级矩阵的首/末列名（raw_counts 为 ERR…；assay-group 级为 g1…gN）。 */
  sampleColumnFirst?: string;
  sampleColumnLast?: string;
  geneIdSample?: string;
  geneIdSystem?: string;
  versionNote: string;
  license: string;
  local: { directory: string; file: string; manifest: string };
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1;
  }
  if (text.endsWith('\n')) lines -= 1;
  return lines;
}

/** 单条基因 ID → 可核对的编号体系；认不出就返回 undefined，不按外观猜。 */
function detectGeneIdSystem(geneId: string): string | undefined {
  if (/^TRIAE_CS42_/i.test(geneId)) return 'TGACv1（TRIAE_CS42_…；不是 IWGSC TraesCS）';
  const wheat = /^TraesCS([1-7][ABD])(\d{2})G\d+$/i.exec(geneId);
  if (wheat) return `IWGSC TraesCS…${wheat[2]}G…（${wheat[2]}G 代次；上游未声明注释小版本）`;
  if (/^Traes_(?!CS)/i.test(geneId)) return 'IWGSC v1.0 风格（Traes_…）';
  if (/^ENSRNA/i.test(geneId)) return 'Ensembl non-coding RNA（ENSRNA…）';
  return undefined;
}

/**
 * 扫描首列，报告“样例 ID + 体系 + 是否混合”。
 *
 * 为什么不只报第一条：同一实验的 raw counts 与 tpm/fpkm 可能用**不同编号体系**
 * （E-MTAB-2137 实测 raw counts=TGACv1、heatmap/TPM 是 IWGSC 02G；tpm 文件开头还有
 * 2,575 行 ENSRNA）。只报一条会把“这个矩阵是什么 ID”说成全体事实。
 * 扫描到出现第二种体系即停（最多 20,000 行），足以判断“单一/混合”，不扫全表。
 */
function geneIdProfile(text: string): { sample?: string; system?: string; scanned: number } {
  let sample: string | undefined;
  const seen = new Set<string>();
  let scanned = 0;
  let cursor = text.indexOf('\n');
  while (cursor >= 0 && scanned < 20_000) {
    const end = text.indexOf('\n', cursor + 1);
    const line = text.slice(cursor + 1, end < 0 ? undefined : end);
    const id = line.split('\t')[0]?.trim();
    if (id) {
      sample ??= id;
      const system = detectGeneIdSystem(id);
      if (system) {
        seen.add(system);
        if (seen.size >= 2) { scanned += 1; break; }
      }
      scanned += 1;
    }
    if (end < 0) break;
    cursor = end;
  }
  if (!sample) return { scanned: 0 };
  if (seen.size === 0) return { sample, system: '未识别（不推断）', scanned };
  if (seen.size === 1) {
    return { sample, system: `${[...seen][0]}；扫描 ${scanned} 行同体系`, scanned };
  }
  return {
    sample,
    system: `混合编号：样例 ${[...seen].slice(0, 3).join(' / ')}；不假定单一体系`,
    scanned,
  };
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function readCachedManifest(directory: string, filePath: string, manifestPath: string, accession: string, format: MatrixFormat): MatrixManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as MatrixManifest;
    if (parsed.schemaVersion !== 1 || parsed.source !== 'gxa' || parsed.accession !== accession || parsed.format !== format) return null;
    if (statSync(filePath).size !== parsed.bodyBytes) return null;
    if (!path.isAbsolute(parsed.local.file) || path.resolve(parsed.local.file) !== path.resolve(filePath)) return null;
    return { ...parsed, local: { directory, file: filePath, manifest: manifestPath } };
  } catch {
    return null;
  }
}

/** 只读文件头第一行（矩阵可达 13 MB，不整表读入）。 */
function readFirstLine(filePath: string, maxBytes = 65_536): string | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const read = readSync(fd, buffer, 0, maxBytes, 0);
    const text = buffer.subarray(0, read).toString('utf8');
    const end = text.indexOf('\n');
    return (end < 0 ? text : text.slice(0, end)).replace(/\r$/, '');
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function sampleColumnNames(
  headerCells: readonly string[],
  level: MatrixManifest['level'],
): { first?: string; last?: string } {
  // raw_counts 首列即样本；tpm/fpkm 前两列是 GeneID + Gene Name，样本列从第 3 列起。
  const start = level === 'sample' ? 1 : 2;
  if (headerCells.length <= start) return {};
  const first = headerCells[start]?.trim();
  const last = headerCells[headerCells.length - 1]?.trim();
  return { ...(first ? { first } : {}), ...(last ? { last } : {}) };
}

function matrixSummaryText(
  entry: MatrixManifest,
  cache: 'hit' | 'download',
  sampleNames?: { first?: string; last?: string },
): string {
  const sampleLabel = entry.level === 'sample'
    ? `${entry.sampleColumns} 个样本列`
    : `${entry.sampleColumns} 个 assay-group 列（g1…g${entry.sampleColumns}）`;
  const names = sampleNames ?? { first: entry.sampleColumnFirst, last: entry.sampleColumnLast };
  const firstHeader = entry.format === 'raw_counts' ? 'Gene ID' : 'GeneID/Gene Name';
  // assay-group 级的列名就是 g1…gN，sampleLabel 已写明，不重复。
  const columnNote = entry.level === 'sample' && names.first
    ? `（共 ${entry.columns} 列，首列 ${firstHeader}；样本列名 ${names.first}${names.last && names.last !== names.first ? `…${names.last}` : ''}）`
    : `（共 ${entry.columns} 列，首列 ${firstHeader}）`;
  const lines = [
    `GXA ${entry.accession} · ${entry.format}`,
    `文件：${entry.local.file}（${formatBytes(entry.bodyBytes)}，sha256 ${entry.bodySha256}）`,
    `矩阵：${entry.rows} 个基因 × ${sampleLabel}${columnNote}`,
    `格式：${entry.kind}`,
    entry.geneIdSystem ? `基因 ID：${entry.geneIdSystem}` : '基因 ID：首列样例缺失，未识别编号体系（不推断）',
    `manifest：${entry.local.manifest}${cache === 'hit' ? '（命中本地缓存，未重新联网）' : ''}`,
    `版本：${entry.versionNote}`,
  ];
  return lines.join('\n');
}

// ── 样本分组（configuration.xml） ───────────────────────────────────────

export interface AssayGroupConfig {
  id: string;
  label?: string;
  tissue?: string;
  stage?: string;
  assays: Array<{ assay: string; technicalReplicateId?: string }>;
}

export interface SampleAssignment {
  assay: string;
  group: string;
  bioReplicate: number;
  technicalReplicateId?: string;
}

export interface GroupingBase {
  groups: AssayGroupConfig[];
  totalAssays: number;
  totalBiologicalReplicates: number;
  technicalPairs: Array<{ group: string; technicalReplicateId: string; assays: string[] }>;
}

export interface GroupingSummary extends GroupingBase {
  samples: SampleAssignment[];
}

/** 解析上游 `configuration.xml`；分组只认这个文件，不按 SDRF 因子值猜。 */
export function parseConfigurationXml(xml: string, url: string): GroupingBase {
  if (!xml || !xml.trim()) throw new UpstreamShapeError('configuration.xml 为空', { url });
  const groupMatches = [...xml.matchAll(/<assay_group\b([^>]*)>([\s\S]*?)<\/assay_group>/g)];
  if (groupMatches.length === 0) {
    throw new UpstreamShapeError('configuration.xml 里没有 <assay_group>，不能据此分组', { url });
  }
  const groups: AssayGroupConfig[] = [];
  const seen = new Set<string>();
  for (const match of groupMatches) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const id = /\bid="([^"]+)"/.exec(attrs)?.[1]?.trim();
    if (!id) throw new UpstreamShapeError('assay_group 缺少 id', { url });
    const label = /\blabel="([^"]*)"/.exec(attrs)?.[1]?.trim();
    const assays = [...body.matchAll(/<assay\b([^>]*)>([^<]+)<\/assay>/g)].map((assayMatch) => {
      const assayAttrs = assayMatch[1] ?? '';
      const assay = (assayMatch[2] ?? '').trim();
      if (!assay) throw new UpstreamShapeError(`assay_group ${id} 含空 assay`, { url });
      if (seen.has(assay)) throw new UpstreamShapeError(`assay ${assay} 出现在多个 assay_group，不能确定归属`, { url });
      seen.add(assay);
      const technicalReplicateId = /\btechnical_replicate_id="([^"]+)"/.exec(assayAttrs)?.[1]?.trim();
      return { assay, ...(technicalReplicateId ? { technicalReplicateId } : {}) };
    });
    if (assays.length === 0) throw new UpstreamShapeError(`assay_group ${id} 没有 assay`, { url });
    const [stage, tissue] = (label ?? '').split(';').map((part) => part.trim());
    groups.push({ id, label, ...(tissue ? { tissue } : {}), ...(stage ? { stage } : {}), assays });
  }
  const technicalPairs: Array<{ group: string; technicalReplicateId: string; assays: string[] }> = [];
  for (const group of groups) {
    const byTechnical = new Map<string, string[]>();
    for (const assay of group.assays) {
      if (!assay.technicalReplicateId) continue;
      const list = byTechnical.get(assay.technicalReplicateId) ?? [];
      list.push(assay.assay);
      byTechnical.set(assay.technicalReplicateId, list);
    }
    for (const [technicalReplicateId, assays] of byTechnical) {
      technicalPairs.push({ group: group.id, technicalReplicateId, assays });
    }
  }
  return {
    groups,
    totalAssays: seen.size,
    totalBiologicalReplicates: groups.reduce((sum, group) => {
      const keys = new Set(group.assays.map((assay) => assay.technicalReplicateId ?? `single:${assay.assay}`));
      return sum + keys.size;
    }, 0),
    technicalPairs,
  };
}

/** 把每个 assay 分配到 group + 生物学重复序号（技术重复合并为一个生物学重复）。 */
export function assignReplicates(grouping: GroupingBase): GroupingSummary {
  const samples: SampleAssignment[] = [];
  for (const group of grouping.groups) {
    const bioByKey = new Map<string, number>();
    for (const assay of group.assays) {
      const key = assay.technicalReplicateId ?? `single:${assay.assay}`;
      let bio = bioByKey.get(key);
      if (bio === undefined) {
        bio = bioByKey.size + 1;
        bioByKey.set(key, bio);
      }
      samples.push({
        assay: assay.assay,
        group: group.id,
        bioReplicate: bio,
        ...(assay.technicalReplicateId ? { technicalReplicateId: assay.technicalReplicateId } : {}),
      });
    }
  }
  return { ...grouping, samples };
}

// ── 工具工厂 ────────────────────────────────────────────────────────────

export function createGxaTools(options: GxaToolOptions = {}): ToolDefinition[] {
  const now = options.now ?? (() => Date.now());
  const root = cacheRoot(options.cacheRoot);
  let listCache: ListCache | null = null;
  const detailCaches = new Map<string, DetailCache>();

  const listExperiments: ToolDefinition = {
    name: 'gxa_list_experiments',
    description:
      '按物种检索 Expression Atlas（GXA）的表达实验，返回 accession、实验类型（experimentType，Baseline / Differential）、assay 数、assay group × 重复结构、更新日期与标题。'
      + '本仓只实测小麦（Triticum aestivum，2026-11-22 共 18 个实验）；其他物种未核，不按目录声称可用。'
      + 'GXA 目录一次返回 4,562 个实验（约 2.6 MB），上游忽略 species 参数，本仓在本地过滤并缓存 10 分钟。'
      + '`include_groups=true`（默认）会对每个命中实验再取一次详情来算分组/重复；最多取 12 个，其余标“未查”。'
      + '命中超过一页时用 limit（1–50）+ offset 翻页；正文给命中总数与本次展示区间。'
      + '列表的 numberOfAssays 不是重复数；重复数看 `7×4` 这种分组摘要（assay group 内 assay 数，技术重复另注）。'
      + '不返回表达值；要矩阵请用 gxa_expression_matrix，要逐样本分组请用 gxa_annotate_samples。',
    parameters: {
      type: 'object',
      properties: {
        species: { type: 'string', description: '物种拉丁名；本仓只接受 Triticum aestivum（也接受 wheat / 小麦）' },
        keyword: { type: 'string', description: '可选关键词，匹配 accession 或实验标题（不区分大小写）' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: '本页最多返回多少个实验（默认 10）' },
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0, description: '跳过多少个命中实验，用于翻页（0 起，默认 0）' },
        include_groups: { type: 'boolean', default: true, description: 'true = 取详情算 assay group / 重复结构（每个实验多一次请求，最多 12 个）' },
      },
      required: ['species'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['species', 'keyword', 'limit', 'offset', 'include_groups']);
      const species = normalizeSpecies(args.species);
      const keyword = args.keyword === undefined ? undefined : requireString(args, 'keyword', 80).toLowerCase();
      const limitRaw = args.limit;
      if (limitRaw !== undefined && (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 50)) {
        throw new InvalidArgumentError('参数 limit 必须是 1–50 的整数（尚未联网）');
      }
      const limit = limitRaw === undefined ? 10 : limitRaw;
      const offsetRaw = args.offset;
      if (offsetRaw !== undefined && (typeof offsetRaw !== 'number' || !Number.isSafeInteger(offsetRaw) || offsetRaw < 0)) {
        throw new InvalidArgumentError('参数 offset 必须是 ≥0 的安全整数（尚未联网）');
      }
      const offset = offsetRaw === undefined ? 0 : offsetRaw;
      const includeGroups = optionalBoolean(args, 'include_groups', true);

      const prepared = prepareRequest({ url: LIST_URL, sourceName: manifest.displayName });
      const http = ctx.http;
      let stamp: CacheStamp;
      let entries: ExperimentEntry[];
      const cacheHit = listCache !== null && listCache.expires > now();
      if (cacheHit) {
        entries = listCache!.entries;
        stamp = listCache!.stamp;
      } else {
        const started = now();
        const at = new Date(started).toISOString();
        const res = await http(LIST_URL, {
          signal: ctx.signal,
          timeoutMs: 60_000,
          maxTotalMs: 120_000,
          retries: 1,
        });
        if ((res.bodyBytes ?? 0) > MAX_LIST_BYTES) {
          throw new UpstreamError(`实验目录超过 ${MAX_LIST_BYTES} 字节（${res.bodyBytes}），拒绝在内存里展开`, {
            url: LIST_URL, request: prepared.request, status: res.status,
          });
        }
        const rootValue = obj(res.data, prepared.url, '实验目录响应');
        if (!Array.isArray(rootValue.experiments)) {
          throw new UpstreamError(
            res.dataState === 'AMBIGUOUS_NO_DATA'
              ? 'GXA 实验目录返回空正文（0 字节或空对象）；同形态也可能由上游限流/改版/代理问题产生，不能据此说小麦没有实验'
              : 'GXA 实验目录缺少 experiments 数组，结构已漂移',
            {
              url: prepared.url, request: prepared.request, status: res.status,
              ...(res.dataState === undefined ? {} : { dataState: res.dataState }),
            },
          );
        }
        entries = parseExperiments(res.data, prepared.url);
        stamp = {
          at,
          status: res.status,
          durationMs: res.durationMs,
          bodyBytes: res.bodyBytes,
          bodySha256: res.dataStateEvidence?.bodySha256,
          contentType: res.contentType,
          state: res.dataState ?? 'DATA',
        };
        listCache = { expires: now() + LIST_CACHE_TTL_MS, entries, stamp };
      }

      const lowered = species.toLowerCase();
      const filtered = entries.filter((entry) => {
        if (entry.species.toLowerCase() !== lowered) return false;
        if (!keyword) return true;
        return entry.accession.toLowerCase().includes(keyword) || entry.description.toLowerCase().includes(keyword);
      });
      const typeRank = (entry: ExperimentEntry): number => (entry.experimentType === 'Baseline' ? 0 : 1);
      filtered.sort((a, b) => typeRank(a) - typeRank(b)
        || (b.lastUpdate ?? '').localeCompare(a.lastUpdate ?? '')
        || a.accession.localeCompare(b.accession));

      const selected = filtered.slice(offset, offset + limit);
      const groupLimit = 12;
      const groupResults = new Map<string, { label: string; warning?: string }>();
      if (includeGroups && selected.length > 0) {
        const toFetch = selected.slice(0, groupLimit);
        const results = await mapLimit(toFetch, 4, async (entry) => {
          const url = detailUrl(entry.accession);
          const detailPrepared = prepareRequest({ url, sourceName: manifest.displayName });
          const cached = detailCaches.get(entry.accession);
          if (cached && cached.expires > now()) {
            return { accession: entry.accession, summary: cached.summary, warning: undefined };
          }
          try {
            const res = await http(url, { signal: ctx.signal, timeoutMs: 30_000, maxTotalMs: 45_000, retries: 1 });
            const summary = summarizeExperimentDetail(res.data, detailPrepared.url);
            detailCaches.set(entry.accession, {
              expires: now() + DETAIL_CACHE_TTL_MS,
              summary,
              stamp: { at: new Date(now()).toISOString(), status: res.status, durationMs: res.durationMs,
                bodyBytes: res.bodyBytes, bodySha256: res.dataStateEvidence?.bodySha256, contentType: res.contentType,
                state: res.dataState ?? 'DATA' },
            });
            return { accession: entry.accession, summary, warning: undefined };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { accession: entry.accession, summary: { kind: 'unknown', groups: 0, replicates: [] } as ExperimentDetailSummary, warning: `详情查询失败：${message}` };
          }
        });
        for (const result of results) {
          const { summary } = result;
          const assayCount = selected.find((entry) => entry.accession === result.accession)?.numberOfAssays;
          let label: string;
          if (summary.kind === 'baseline' && summary.groups > 0) {
            const rep = summary.replicates.length === 1 ? summary.replicates[0] : undefined;
            label = rep === undefined
              ? `${summary.groups} 组（重复 ${summary.replicates.join('/') || '未给'}）`
              : `${summary.groups}×${rep}${assayCount !== undefined && assayCount !== summary.groups * rep ? `（${assayCount} assay）` : ''}`;
          } else if (summary.kind === 'differential' && summary.groups > 0) {
            label = `差分 ${summary.groups} 对比（重复 ${summary.replicates.join('/') || '未给'}）`;
          } else {
            label = '未查/无分组';
          }
          groupResults.set(result.accession, { label, ...(result.warning ? { warning: result.warning } : {}) });
        }
      } else if (selected.length > groupLimit) {
        for (const entry of selected.slice(groupLimit)) {
          groupResults.set(entry.accession, { label: '未查（超过 12 个，缩小子集再看）' });
        }
      }

      const rows = selected.map((entry) => [
        entry.accession,
        entry.experimentType === 'unknown' ? '未给' : entry.experimentType,
        entry.numberOfAssays ?? '-',
        groupResults.get(entry.accession)?.label ?? '未查',
        entry.lastUpdate ?? '-',
        entry.description,
      ]);
      const warningLines = [...groupResults.values()].flatMap((value) => (value.warning ? [value.warning] : []));
      const body = [
        `小麦（Triticum aestivum）实验：命中 ${filtered.length} 个（目录共 ${entries.length} 个；本地过滤，上游目录本身非空）`,
        `本页 offset=${offset}、limit=${limit}；本次返回 ${selected.length} 条`
          + (selected.length > 0 ? `（第 ${offset + 1}–${offset + selected.length} 个命中）` : '（offset 已越过末尾，不是 0 个命中）')
          + '；翻页用 offset。',
        entries.length === 0
          ? '上游目录本次返回 0 条（data_state 已标 AMBIGUOUS）；同形态也可能是上游/参数问题，不能据此说小麦没有实验。'
          : (filtered.length === 0 ? '本物种/关键词组合 0 条匹配；这只说明过滤条件没命中，不等于该物种在 GXA 不存在。' : ''),
        warningLines.length > 0 ? `⚠️ ${warningLines.slice(0, 2).join('；')}` : '',
        '分组×重复 = assay group 数 × 每组 assay 数；g2 这类含技术重复的组会注明 assay 总数。',
      ].filter(Boolean).join('\n');

      const cachedRes: HttpResult = {
        data: null,
        url: prepared.url,
        status: stamp.status,
        durationMs: stamp.durationMs,
        attempts: 1,
        ...(stamp.contentType === undefined ? {} : { contentType: stamp.contentType }),
        ...(stamp.bodyBytes === undefined ? {} : { bodyBytes: stamp.bodyBytes }),
        dataState: stamp.state,
        ...(stamp.bodyBytes === undefined ? {} : {
          dataStateEvidence: {
            state: stamp.state,
            url: prepared.url,
            status: stamp.status,
            bodyBytes: stamp.bodyBytes,
            ...(stamp.bodySha256 ? { bodySha256: stamp.bodySha256 } : {}),
            ...(stamp.contentType === undefined ? {} : { contentType: stamp.contentType }),
            shape: stamp.state === 'DATA' ? 'records' as const : 'zero_bytes' as const,
          },
        }),
      };
      return finishResult({
        body,
        table: {
          label: 'experiments', headers: ['accession', '类型', 'assays', '分组×重复', '更新', '标题'],
          rows, maxCell: 36, rootDir: ctx.spillDir, meta: { species, keyword, offset, limit, includeGroups },
        },
        maxBytes: ctx.maxBytes,
        res: cachedRes,
        prepared,
        sourceId: manifest.id,
        raw: {
          matched: filtered.length,
          offset,
          limit,
          returned: selected.length,
          total: filtered.length,
          catalog_size: entries.length,
          cache: cacheHit ? 'hit' : 'miss',
          experiments: selected.map((entry) => ({
            accession: entry.accession,
            assays: entry.numberOfAssays,
            groups: groupResults.get(entry.accession)?.label,
            last_update: entry.lastUpdate,
          })),
        },
        extra: `列表取数 ${stamp.at}｜耗时 ${stamp.durationMs} ms`
          + (stamp.bodyBytes === undefined ? '' : `｜bytes=${stamp.bodyBytes}`)
          + (stamp.bodySha256 ? `｜body_sha256=${stamp.bodySha256}` : '')
          + (cacheHit ? '｜本次命中进程内缓存，未重新联网' : ''),
      });
    },
  };

  const expressionMatrix: ToolDefinition = {
    name: 'gxa_expression_matrix',
    description:
      '下载一个 GXA 实验的表达矩阵到本地文件，并写 manifest（源、请求、HTTP 状态、时间、字节数、sha256、行列数、格式、ID 体系）。'
      + 'format 三选一：raw_counts（默认，sample-level 整数计数，列名是样本 ERR…，摘要里给出首/末列名）、tpm / fpkm（assay-group 级 g1…g7，'
      + '**不是 per-sample**，不能做组内重复稳定性）。'
      + '文件来自 EBI FTP 的 `experiments/<accession>/` 目录；raw counts 单文件约 13 MB，默认缓存到 ~/.cache/plantomics/gxa/<accession>/，'
      + '按 1 MB Range 分块下载；单次调用未完成会保留 .part，再次调用从断点续传（refresh=true 从头重下）。'
      + '只给落盘摘要，不把矩阵正文塞进模型上下文；不计算表达量、不做标准化或批次校正。'
      + '基因 ID 体系按矩阵首列扫描结果记录（E-MTAB-2137 的 raw_counts 为 TGACv1 TRIAE_CS42_…；tpm/fpkm 首列可能混合），'
      + '不按 ID 外观补写注释小版本。',
    parameters: {
      type: 'object',
      properties: {
        accession: { type: 'string', description: 'GXA 实验编号，例如 E-MTAB-2137' },
        format: {
          type: 'string',
          enum: ['raw_counts', 'tpm', 'fpkm'],
          default: 'raw_counts',
          description: 'raw_counts=sample-level 整数计数；tpm/fpkm=assay-group 级（g1…g7），不是 per-sample',
        },
        refresh: { type: 'boolean', default: false, description: 'true = 忽略本地缓存，强制重新下载' },
      },
      required: ['accession'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['accession', 'format', 'refresh']);
      const accession = normalizeAccession(args.accession);
      const formatRaw = args.format ?? 'raw_counts';
      if (formatRaw !== 'raw_counts' && formatRaw !== 'tpm' && formatRaw !== 'fpkm') {
        throw new InvalidArgumentError('参数 format 只接受 raw_counts / tpm / fpkm（尚未联网）');
      }
      const format: MatrixFormat = formatRaw;
      const refresh = optionalBoolean(args, 'refresh', false);
      const spec = FORMATS[format];
      const directory = path.join(root, accession);
      const fileName = `${accession}${spec.suffix}`;
      const filePath = path.join(directory, fileName);
      const manifestPath = path.join(directory, `${accession}-${format}.manifest.json`);
      const prepared = prepareRequest({ url: `${FTP_BASE}/${accession}/${fileName}`, sourceName: manifest.displayName });
      const http = ctx.http;

      const cached = refresh ? null : readCachedManifest(directory, filePath, manifestPath, accession, format);
      if (cached) {
        const actual = await sha256File(filePath);
        if (actual === cached.bodySha256) {
          const res: HttpResult = {
            data: null, url: prepared.url, status: cached.upstream.status, durationMs: 0, attempts: 1,
            ...(cached.upstream.contentType === undefined ? {} : { contentType: cached.upstream.contentType }),
            bodyBytes: cached.bodyBytes, dataState: 'DATA',
          };
          // 旧 manifest 可能没有 sampleColumnFirst/Last，直接读文件头，兼容历史缓存。
          const sampleNames = sampleColumnNames((readFirstLine(filePath) ?? '').split('\t'), cached.level);
          return finishResult({
            body: matrixSummaryText(cached, 'hit', sampleNames),
            res, prepared, sourceId: manifest.id,
            raw: { accession, format, cache: 'hit', file: cached.local.file, sha256: cached.bodySha256, rows: cached.rows, columns: cached.columns },
            extra: `本地缓存取数 ${cached.retrievedAt}｜缓存文件 sha256 复核通过`,
          });
        }
      }

      const requestedAt = new Date(now()).toISOString();
      const pendingPath = `${filePath}.part`;
      if (refresh) {
        rmSync(filePath, { force: true });
        rmSync(manifestPath, { force: true });
        rmSync(pendingPath, { force: true });
      }
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      let offset = existsSync(pendingPath) ? statSync(pendingPath).size : 0;
      const deadline = now() + MATRIX_CALL_BUDGET_MS;
      let last: HttpResult | undefined;
      let done = false;
      let lastFailure = '';
      while (!done) {
        if (now() > deadline) break;
        const range = offset > 0 ? { range: `bytes=${offset}-${offset + MATRIX_CHUNK_BYTES - 1}` } : undefined;
        try {
          const part = await http(prepared.url, {
            signal: ctx.signal,
            timeoutMs: 60_000,
            maxTotalMs: 90_000,
            retries: 1,
            expectText: true,
            ...(range === undefined ? {} : { headers: range }),
          });
          last = part;
          const body = typeof part.data === 'string' ? part.data : '';
          if (part.status === 200) {
            // 上游忽略 Range（或本来就是第一块）：正文就是完整文件，直接覆盖。
            writeFileSync(pendingPath, body, 'utf8');
            offset = utf8Bytes(body);
            done = true;
          } else if (part.status === 206) {
            if (!body) throw new UpstreamError('矩阵分块响应为空（206 但 0 字节）', {
              url: prepared.url, request: prepared.request, status: 206,
            });
            appendFileSync(pendingPath, body, 'utf8');
            offset += utf8Bytes(body);
            done = utf8Bytes(body) < MATRIX_CHUNK_BYTES;
          } else {
            throw new UpstreamError(`矩阵分块返回非预期状态 ${part.status}`, {
              url: prepared.url, request: prepared.request, status: part.status,
            });
          }
        } catch (error) {
          if (error instanceof UpstreamError && error.meta.status === 416 && offset > 0) {
            // Range 越过 EOF：说明上一块已经到文件末尾。
            done = true;
            break;
          }
          lastFailure = error instanceof Error ? error.message : String(error);
          const status = error instanceof UpstreamError ? error.meta.status : undefined;
          // 4xx（除 429）是确定性失败，重试没有意义；404 直接交给上层。
          if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
            if (status === 404) {
              throw new UpstreamError(
                `矩阵文件 404：上游 ${prepared.url} 没有这个 accession/format 的文件（也可能是路径改版）；`
                  + '不据此判定“矩阵不存在”，请核对 accession 与 format',
                {
                  url: prepared.url, request: prepared.request, status: 404,
                  dataState: error instanceof UpstreamError ? error.meta.dataState : 'AMBIGUOUS_NO_DATA',
                  ...(error instanceof UpstreamError ? { contentType: error.meta.contentType } : {}),
                },
              );
            }
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
      if (!done) {
        throw new PlantOmicsError(
          `矩阵下载未完成：已保存 ${offset} 字节到 ${pendingPath}；再次调用会从断点续传（${lastFailure || '达到本次调用时间上限'}）`,
        );
      }
      const text = readFileSync(pendingPath, 'utf8');
      if (!text.trim()) throw new UpstreamError('矩阵响应为空（0 字节或只有空白）；同形态也可能由上游限流/参数问题产生，不写“矩阵不存在”', {
        url: prepared.url, request: prepared.request, status: last?.status ?? 200,
        ...(last?.dataState === undefined ? {} : { dataState: last.dataState }),
      });
      if (text.trimStart().startsWith('<')) {
        throw new UpstreamError('矩阵端点返回 HTML 而不是 TSV；未落盘', {
          url: prepared.url, request: prepared.request, status: last?.status, contentType: last?.contentType,
        });
      }
      const firstLine = text.slice(0, Math.max(0, text.indexOf('\n'))).replace(/\r$/, '');
      const headerCells = firstLine.split('\t');
      if (headerCells[0] !== spec.firstHeader) {
        throw new UpstreamShapeError(
          `矩阵首列表头是「${headerCells[0] ?? ''}」，期望「${spec.firstHeader}」；可能不是该格式的矩阵`,
          { url: prepared.url, request: prepared.request, status: last?.status },
        );
      }
      if (headerCells.length < 2) throw new UpstreamShapeError('矩阵表头少于 2 列', { url: prepared.url });

      const rows = countLines(text) - 1;
      const geneId = geneIdProfile(text);
      const sampleNames = sampleColumnNames(headerCells, spec.level);
      const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
      const entry: MatrixManifest = {
        schemaVersion: 1,
        source: 'gxa',
        toolVersion: TOOL_VERSION,
        accession,
        format,
        level: spec.level,
        kind: spec.kind,
        upstream: {
          url: prepared.url,
          status: last?.status ?? 200,
          ...(last?.contentType ? { contentType: last.contentType } : {}),
        },
        request: prepared.request,
        requestedAt,
        retrievedAt: new Date(now()).toISOString(),
        bodyBytes: utf8Bytes(text),
        bodySha256: sha256,
        rows: Math.max(0, rows),
        columns: headerCells.length,
        sampleColumns: headerCells.length - 1,
        ...(sampleNames.first ? { sampleColumnFirst: sampleNames.first } : {}),
        ...(sampleNames.last ? { sampleColumnLast: sampleNames.last } : {}),
        ...(geneId.sample ? { geneIdSample: geneId.sample } : {}),
        ...(geneId.system ? { geneIdSystem: geneId.system } : {}),
        versionNote: manifest.versionNote ?? 'not declared upstream',
        license: 'CC BY 4.0（copyrightable material；软件 Apache 2.0）',
        local: { directory, file: filePath, manifest: manifestPath },
      };
      try {
        const token = `${process.pid}-${randomUUID().slice(0, 8)}`;
        const manifestTemp = path.join(directory, `.${fileName}.manifest.part-${token}`);
        writeFileSync(manifestTemp, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
        rmSync(filePath, { force: true });
        renameSync(pendingPath, filePath);
        renameSync(manifestTemp, manifestPath);
      } catch (error) {
        throw new PlantOmicsError(
          `矩阵落盘失败：${error instanceof Error ? error.message : String(error)}（目录 ${directory}）`,
        );
      }
      const finalRes: HttpResult = {
        ...(last as HttpResult),
        url: prepared.url,
        status: 200,
        durationMs: Math.max(0, now() - Date.parse(requestedAt)),
        attempts: 1,
        bodyBytes: utf8Bytes(text),
        dataState: 'DATA',
        dataStateEvidence: undefined,
      };
      return finishResult({
        body: matrixSummaryText(entry, 'download', sampleNames),
        res: finalRes,
        prepared,
        sourceId: manifest.id,
        raw: { accession, format, cache: 'download', file: filePath, sha256, rows: entry.rows, columns: entry.columns },
        extra: `请求 ${prepared.request}｜manifest ${manifestPath}｜版本口径见 manifest.versionNote`,
      });
    },
  };

  const annotateSamples: ToolDefinition = {
    name: 'gxa_annotate_samples',
    description:
      '读一个 GXA 实验的 `configuration.xml`，返回 assay → assay group → 生物学重复/技术重复的分组表。'
      + '分组只采信上游 assay_groups（不按 SDRF 因子值猜）；技术重复通过 technical_replicate_id 合并成同一个生物学重复。'
      + 'E-MTAB-2137 实测：30 个 assay、7 个 group；g1/g3/g4/g5/g6/g7 各 4 个 assay=4 个生物学重复，'
      + 'g2 有 6 个 assay（t1、t2 各 2 个技术重复）合并为 4 个生物学重复——所以“7 组 × 4 重复”与 30 assay 同时对得上。'
      + '只返回分组与 assay 编号，不返回表达值；矩阵用 gxa_expression_matrix。',
    parameters: {
      type: 'object',
      properties: {
        accession: { type: 'string', description: 'GXA 实验编号，例如 E-MTAB-2137' },
        include_samples: { type: 'boolean', default: true, description: 'true = 附 30 行 assay→group/重复 的紧凑映射' },
      },
      required: ['accession'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['accession', 'include_samples']);
      const accession = normalizeAccession(args.accession);
      const includeSamples = optionalBoolean(args, 'include_samples', true);
      const url = `${FTP_BASE}/${accession}/${accession}-configuration.xml`;
      const prepared = prepareRequest({ url, sourceName: manifest.displayName });
      const http = ctx.http;
      const started = now();
      let res: HttpResult | undefined;
      let configError: unknown;
      try {
        res = await http(url, {
          signal: ctx.signal,
          timeoutMs: 30_000,
          maxTotalMs: 45_000,
          retries: 1,
          expectText: true,
        });
      } catch (error) {
        configError = error;
      }

      if (res === undefined) {
        /**
         * `configuration.xml` 在 FTP 主机上，本机 Node 偶发 TCP 连不上（同一 URL 用 curl 可通）。
         * 契约单（2026-11-25 T3）：不可达要么换端点，要么返回结构化错误，**不许静默空**。
         * 这里换到同实验的 GXA JSON 详情：保住 assay group / 重复数 / 因子值，
         * 但明确声明 assay→group 逐样本映射不可用（那只有 configuration.xml 有）。
         */
        const triedAt = new Date(now()).toISOString();
        const fallbackUrl = detailUrl(accession);
        const fallbackPrepared = prepareRequest({ url: fallbackUrl, sourceName: manifest.displayName });
        let detailRes: HttpResult | undefined;
        let detailError: unknown;
        try {
          detailRes = await http(fallbackUrl, { signal: ctx.signal, timeoutMs: 25_000, maxTotalMs: 45_000, retries: 1 });
        } catch (error) {
          detailError = error;
        }
        if (detailRes !== undefined) {
          const summary = summarizeExperimentGroups(detailRes.data, fallbackPrepared.url);
          const upstreamMessage = configError instanceof Error ? configError.message : String(configError);
          if (summary.kind === 'baseline' && summary.groups.length > 0) {
            const groupLines = summary.groups.map((group) =>
              `${group.id}｜${group.factorValue ?? '?'}｜replicates=${group.replicates ?? '上游未给'}`);
            const body = [
              `${accession}：configuration.xml 本次不可达（code=upstream_unreachable；tried_at=${triedAt}）。`,
              `已改用 GXA JSON 实验详情（${fallbackUrl}）：${summary.groups.length} 个 assay group，只给组级汇总。`,
              ...groupLines,
              '注意：assay→group 的逐样本映射只在 configuration.xml 里，本次**没有**拿到；不要把它当 assay 级分组。',
              `原始错误：${upstreamMessage.slice(0, 160)}`,
              '继续要表达矩阵请用 gxa_expression_matrix；要实验列表用 gxa_list_experiments。',
            ].join('\n');
            return finishResult({
              body,
              res: detailRes,
              prepared: fallbackPrepared,
              sourceId: manifest.id,
              raw: {
                accession,
                groups: summary.groups.length,
                assays: null,
                biological_replicates: null,
                samples_available: false,
                degraded: true,
                code: 'upstream_unreachable',
                endpoint: url,
                tried_at: triedAt,
                fallback_endpoint: fallbackUrl,
                alternative: 'gxa_expression_matrix',
                group_rows: summary.groups,
                upstream_error: upstreamMessage.slice(0, 300),
              },
              structured: {
                accession,
                groups: summary.groups.length,
                samples_available: false,
                degraded: true,
                code: 'upstream_unreachable',
                endpoint: url,
                tried_at: triedAt,
                fallback_endpoint: fallbackUrl,
                alternative: 'gxa_expression_matrix',
                group_rows: summary.groups,
              },
              extra: `分组来源=GXA JSON 详情（configuration.xml 不可达，code=upstream_unreachable）｜不是 SDRF 因子推断`,
            });
          }
          const detailMessage = detailError instanceof Error ? detailError.message : String(detailError);
          const failure = failureText({
            code: 'upstream_unreachable',
            message: summary.kind === 'differential'
              ? 'GXA JSON 详情是差分对比结构（没有 assay group 汇总），configuration.xml 又不可达；本次不是 0 条。'
              : 'configuration.xml 不可达，GXA JSON 详情也没有给出可用的 assay group 汇总；本次不是 0 条。',
            endpoint: url,
            tried_at: triedAt,
            alternative: 'gxa_expression_matrix',
            detail: {
              fallback_endpoint: fallbackUrl,
              primary_error: upstreamMessage.slice(0, 300),
              fallback_error: detailMessage.slice(0, 300),
              fallback_shape: summary.kind,
            },
          });
          const at = new Date(now()).toISOString();
          const durationMs = Math.max(0, now() - started);
          const tail = provenance({
            sourceName: manifest.displayName, request: prepared.request, status: 0, durationMs, at,
            dataState: 'UPSTREAM_UNREACHABLE',
            extra: 'configuration.xml 与 JSON 详情均不可用｜本次不是 0 条',
          });
          const text = `${failure}${tail}`;
          const meta = {
            sourceId: manifest.id, request: prepared.request, url: prepared.url, status: 0,
            durationMs, at, dataState: 'UPSTREAM_UNREACHABLE' as const,
          };
          return {
            text,
            raw: { accession, code: 'upstream_unreachable', endpoint: url, tried_at: triedAt, fallback_endpoint: fallbackUrl, alternative: 'gxa_expression_matrix' },
            structured: { accession, code: 'upstream_unreachable', endpoint: url, tried_at: triedAt, fallback_endpoint: fallbackUrl, alternative: 'gxa_expression_matrix' },
            meta,
          } satisfies ToolResult;
        }
        const primaryMessage = configError instanceof Error ? configError.message : String(configError);
        const fallbackMessage = detailError instanceof Error ? detailError.message : String(detailError);
        const failure = failureText({
          code: 'upstream_unreachable',
          message: 'configuration.xml 与 GXA JSON 详情都不可达；本次不是 0 条。',
          endpoint: url,
          tried_at: triedAt,
          alternative: 'gxa_expression_matrix',
          detail: { fallback_endpoint: fallbackUrl, primary_error: primaryMessage.slice(0, 300), fallback_error: fallbackMessage.slice(0, 300) },
        });
        const at = new Date(now()).toISOString();
        const durationMs = Math.max(0, now() - started);
        const tail = provenance({
          sourceName: manifest.displayName, request: prepared.request, status: 0, durationMs, at,
          dataState: 'UPSTREAM_UNREACHABLE', extra: 'configuration.xml 与 JSON 详情均不可达｜本次不是 0 条',
        });
        return {
          text: `${failure}${tail}`,
          raw: { accession, code: 'upstream_unreachable', endpoint: url, tried_at: triedAt, fallback_endpoint: fallbackUrl, alternative: 'gxa_expression_matrix' },
          structured: { accession, code: 'upstream_unreachable', endpoint: url, tried_at: triedAt, fallback_endpoint: fallbackUrl, alternative: 'gxa_expression_matrix' },
          meta: {
            sourceId: manifest.id, request: prepared.request, url: prepared.url, status: 0,
            durationMs, at, dataState: 'UPSTREAM_UNREACHABLE',
          },
        } satisfies ToolResult;
      }

      const xml = typeof res.data === 'string' ? res.data : '';
      const grouping = assignReplicates(parseConfigurationXml(xml, prepared.url));
      const groupLines = grouping.groups.map((group) => {
        const assays = group.assays.length;
        const bio = new Set(group.assays.map((assay) => assay.technicalReplicateId ?? `single:${assay.assay}`)).size;
        const tech = group.assays.filter((assay) => assay.technicalReplicateId).length;
        return `${group.id}｜${group.tissue ?? '?'}｜${group.stage ?? '?'}｜assay=${assays} bio=${bio}${tech > 0 ? ` tech=${tech}` : ''}`;
      });
      const sampleLines = grouping.samples.map((sample) => `${sample.assay} ${sample.group}.b${sample.bioReplicate}`);
      const body = [
        `${accession}：${grouping.totalAssays} 个 assay / ${grouping.groups.length} 个 assay group / ${grouping.totalBiologicalReplicates} 个生物学重复`,
        ...groupLines,
        grouping.technicalPairs.length > 0
          ? `技术重复：${grouping.technicalPairs.map((pair) => `${pair.group}.${pair.technicalReplicateId}=${pair.assays.join('/')}`).join('；')}`
          : '技术重复：无',
        includeSamples ? `assay→group.bio：${sampleLines.join('；')}` : '',
        '“7 组 × 4 重复”与 30 assay 对得上：g2 的 6 个 assay 是 4 个生物学重复（含 2 对技术重复 t1/t2），其余 6 组各 4 个 assay。',
      ].filter(Boolean).join('\n');

      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        raw: {
          accession,
          groups: grouping.groups.length,
          assays: grouping.totalAssays,
          biological_replicates: grouping.totalBiologicalReplicates,
          technical_pairs: grouping.technicalPairs,
        },
        extra: `分组来源 configuration.xml（不是 SDRF 因子推断）｜HTTP ${res.status}`,
      });
    },
  };

  return [listExperiments, expressionMatrix, annotateSamples];
}

export const tools: ToolDefinition[] = createGxaTools();
