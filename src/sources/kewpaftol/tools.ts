/**
 * Kew Tree of Life（PAFTOL）四个出口：目录 / 整树落盘 / 版本与许可注释 / 基因树-物种树 tip 对照。
 *
 * 上游事实（2026-11-22 本机匿名实测，证据见 fixtures/README.md 与 runs/kewpaftol/）：
 *   - `current_release/tree/species/` 200 / 1,330 B：7 个 .tree 条目（species 主树 / 支持值树 /
 *     wastral 树 / current 符号链接 / family / order）。
 *   - `current_release/tree/gene/` 200 / 31,244 B：353 个 `<gene_id>.tree`。
 *   - `treeoflife.4.0.tree` 200 / 1,206,500 B / 2.39 s（20,485 tips / 20,383 个 genus_species）。
 *   - `gene/4471.tree` 200 / 1,281,711 B / 2.85 s（16,594 tips，全部能在物种树里按标签找到）。
 *   - `kew_tree_of_life_release_notes_4.0.txt` 200 / 10,415 B：`Licensing` 段 = CC BY 4.0，
 *     `Citing us` 段要求引用 Baker et al. 2022（Syst Biol 71: 301–319）。
 *
 * 不接：fasta/ 序列目录、比对、分歧时间、子树裁剪/Newick 导出、物种树可视化。
 * 树正文一律落盘 + 摘要，不把 Newick 塞进模型上下文。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { InvalidArgumentError, PlantOmicsError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import { finishResult, prepareRequest, type PreparedRequest } from '../../core/request.js';
import { classifyResponse } from '../../core/state.js';
import type { HttpResult, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';
import { assertNewickText } from './probe.js';

type Obj = Record<string, unknown>;
type TreeLevel = 'species' | 'family' | 'order' | 'gene';
type TreeVariant = 'main' | 'support_values' | 'wastral';

const API_BASE = manifest.apiBase;
const SPECIES_DIR_URL = `${API_BASE}/current_release/tree/species/`;
const GENE_DIR_URL = `${API_BASE}/current_release/tree/gene/`;
const GENE_MANIFEST_URL = `${API_BASE}/current_release/gene_manifest.txt`;
const RELEASE_NOTES_URL = `${API_BASE}/current_release/kew_tree_of_life_release_notes_4.0.txt`;
const RELEASE = '4.0';
const TOOL_VERSION = '1.0.0';
const TIP_LABEL_SCHEME = '<Order>_<Family>_<Genus>_<Species>_<Sequence_ID>';
const LICENSE = 'CC BY 4.0';
const CITATION = 'Baker et al. 2022, Systematic Biology 71: 301–319, https://doi.org/10.1093/sysbio/syab035';
/** 单棵树正文的本地上限（字节）。上游实测最大 1.28 MB；超 8 MB 视为异常响应，不落盘。 */
const MAX_TREE_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_BUDGET_MS = 180_000;
const LISTING_TTL_MS = 10 * 60 * 1000;

const SPECIES_FILES: Readonly<Record<TreeVariant, string>> = {
  main: `treeoflife.${RELEASE}.tree`,
  support_values: `treeoflife.all_support_values.${RELEASE}.tree`,
  wastral: `treeoflife.wastral.${RELEASE}.tree`,
};
const FAMILY_FILE = `treeoflife.${RELEASE}.family.tree`;
const ORDER_FILE = `treeoflife.${RELEASE}.order.tree`;
const VARIANT_LABEL: Readonly<Record<TreeVariant, string>> = {
  main: '物种树（主树）',
  support_values: '物种树（全支持值）',
  wastral: '物种树（wastral）',
};

// ── 严格取值 ────────────────────────────────────────────────────────────

function requireString(args: Obj, key: string, max = 200): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  if (value.trim().length > max) {
    throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  }
  return value.trim();
}

function assertKnownArgs(args: Obj, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new InvalidArgumentError(`未知参数 ${key}（允许：${allowed.join(' / ')}；尚未联网）`);
    }
  }
}

function optionalBoolean(args: Obj, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new InvalidArgumentError(`参数 ${key} 必须是布尔值（尚未联网）`);
  return value;
}

function normalizeLevel(raw: unknown): TreeLevel {
  if (raw === undefined) return 'species';
  if (raw === 'species' || raw === 'family' || raw === 'order' || raw === 'gene') return raw;
  throw new InvalidArgumentError('参数 level 只接受 species / family / order / gene（尚未联网）');
}

function normalizeVariant(raw: unknown): TreeVariant {
  if (raw === undefined) return 'main';
  if (raw === 'main' || raw === 'support_values' || raw === 'wastral') return raw;
  throw new InvalidArgumentError('参数 variant 只接受 main / support_values / wastral（尚未联网）');
}

function normalizeGeneId(raw: unknown): string {
  const value = requireString({ gene_id: raw }, 'gene_id', 12);
  if (!/^\d{1,6}$/.test(value)) {
    throw new InvalidArgumentError('参数 gene_id 必须是 1–6 位数字的 Angiosperms353 gene ID（如 4471；尚未联网）');
  }
  return value;
}

function normalizeContains(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const value = requireString({ contains: raw }, 'contains', 80);
  return value;
}

function normalizeLimit(raw: unknown, fallback: number, max = 50): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    throw new InvalidArgumentError(`参数 limit 必须是 1–${max} 的整数（尚未联网）`);
  }
  return raw;
}

// ── 目录索引（Apache HTML）─────────────────────────────────────────────

export interface DirEntry {
  readonly name: string;
  readonly href: string;
  /** 目录列表的 Last modified 原文（`YYYY-MM-DD HH:MM`）；没有就不写。 */
  readonly modified?: string;
  /** 目录列表的 Size 原文（如 `12K` / `1.2M` / `-`）；不是 Content-Length。 */
  readonly sizeText?: string;
}

/** 把 Apache 目录索引解析成条目；只认 `<a href="非目录">名称</a>` 行。 */
export function parseIndexListing(html: string, url: string): DirEntry[] {
  if (typeof html !== 'string' || !/<a\s+href=/i.test(html)) {
    throw new UpstreamShapeError('目录索引不是含链接的 HTML（改版或返回了错误页）', { url });
  }
  const entries: DirEntry[] = [];
  const seen = new Set<string>();
  for (const line of html.split('\n')) {
    const link = /<a\s+href="([^"]+)">([^<]*)<\/a>(.*)$/i.exec(line);
    if (!link) continue;
    const href = link[1] ?? '';
    const label = link[2] ?? '';
    const tail = link[3] ?? '';
    const name = label.trim() || href.trim();
    if (!href || href.startsWith('?') || href.startsWith('/') || href.endsWith('/')) continue;
    if (name === 'Parent Directory' || seen.has(name)) continue;
    seen.add(name);
    const text = (tail ?? '').replace(/<[^>]*>/g, '').trim();
    const meta = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s+([0-9.]+[KMGT]?|-)/.exec(text);
    entries.push({
      name,
      href,
      ...(meta?.[1] ? { modified: meta[1] } : {}),
      ...(meta?.[2] ? { sizeText: meta[2] } : {}),
    });
  }
  if (entries.length === 0) {
    throw new UpstreamShapeError('目录索引里没有任何文件条目（结构已漂移）', { url });
  }
  return entries;
}

// ── gene_manifest ───────────────────────────────────────────────────────

export interface GeneManifestRow {
  readonly geneId: string;
  readonly exemplarGene?: string;
  readonly exemplarSpecies?: string;
  readonly database?: string;
  readonly recordId?: string;
  readonly databaseUrl?: string;
  readonly inTree: boolean;
}

const GENE_MANIFEST_HEADER = ['Gene_ID', 'Exemplar_gene', 'Exemplar_species', 'Gene_database', 'Record_ID', 'Database_URL', 'In_tree'] as const;

/** 解析 gene_manifest.txt（TSV）。表头不对或行宽不足就抛，不静默跳过坏行。 */
export function parseGeneManifest(text: string, url: string): GeneManifestRow[] {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new UpstreamShapeError('gene_manifest 为空', { url });
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length < 2) throw new UpstreamShapeError('gene_manifest 只有表头或没有数据行', { url });
  const header = lines[0]!.split('\t');
  const index = new Map<string, number>();
  for (const [position, name] of header.entries()) index.set(name.trim(), position);
  const missing = GENE_MANIFEST_HEADER.filter((name) => !index.has(name));
  if (missing.length > 0) {
    throw new UpstreamShapeError(`gene_manifest 缺少列：${missing.join(', ')}（表头已漂移）`, { url });
  }
  const rows: GeneManifestRow[] = [];
  for (const [lineNumber, line] of lines.slice(1).entries()) {
    const cells = line.split('\t');
    const at = (name: string): string => (cells[index.get(name) ?? -1] ?? '').trim();
    const shown = (name: string): string | undefined => {
      const value = at(name);
      return value && value !== '-' ? value : undefined;
    };
    const geneId = at('Gene_ID');
    if (!/^\d+$/.test(geneId)) {
      throw new UpstreamShapeError(`gene_manifest 第 ${lineNumber + 2} 行的 Gene_ID 不是数字：${geneId.slice(0, 20)}`, { url });
    }
    rows.push({
      geneId,
      ...(shown('Exemplar_gene') ? { exemplarGene: shown('Exemplar_gene') } : {}),
      ...(shown('Exemplar_species') ? { exemplarSpecies: shown('Exemplar_species') } : {}),
      ...(shown('Gene_database') ? { database: shown('Gene_database') } : {}),
      ...(shown('Record_ID') ? { recordId: shown('Record_ID') } : {}),
      ...(shown('Database_URL') ? { databaseUrl: shown('Database_URL') } : {}),
      inTree: at('In_tree').toUpperCase() === 'Y',
    });
  }
  if (rows.length === 0) throw new UpstreamShapeError('gene_manifest 没有有效数据行', { url });
  return rows;
}

// ── Newick 解析 ─────────────────────────────────────────────────────────

const NUMBER_RE = /^[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?$/;

/** 取出所有 tip 标签；先剥掉分支长度，再排除内部节点的数值支持值。 */
export function parseNewickTips(text: string, url: string): string[] {
  assertNewickText(text, url);
  const withoutLengths = text.replace(/^\uFEFF/, '').replace(/:[^,();]+/g, '');
  const tokens = withoutLengths.split(/[(),;]/).map((token) => token.trim()).filter(Boolean);
  const tips = tokens.filter((token) => !NUMBER_RE.test(token));
  if (tips.length === 0) throw new UpstreamShapeError('Newick 里没有解析出任何 tip 标签', { url });
  return tips;
}

export interface TipTaxonomy {
  readonly order: string;
  readonly family?: string;
  readonly genus?: string;
  readonly species?: string;
  readonly sequenceId?: string;
}

/** 按 `<Order>_<Family>_<Genus>_<Species>_<Sequence_ID>` 拆 tip；field 数不足时只给能确定的层级。 */
export function parseTipLabel(label: string): TipTaxonomy {
  const parts = label.split('_').filter(Boolean);
  if (parts.length >= 5) {
    return {
      order: parts[0]!,
      family: parts[1]!,
      genus: parts[2]!,
      species: parts[3]!,
      sequenceId: parts.slice(4).join('_'),
    };
  }
  if (parts.length >= 3) return { order: parts[0]!, family: parts[1]!, genus: parts[2]! };
  if (parts.length === 2) return { order: parts[0]!, family: parts[1]! };
  return { order: parts[0] ?? label };
}

export interface TreeStats {
  readonly tips: number;
  readonly species: number;
  readonly orders: number;
  readonly families: number;
  readonly supportCount: number;
  readonly supportMin?: number;
  readonly supportMax?: number;
}

/** 解析结果统计。支持值只统计 `)` 后的数值标签，不解释其生物学含义。 */
export function summarizeTree(text: string, url: string): { tips: string[]; stats: TreeStats } {
  const tips = parseNewickTips(text, url);
  const species = new Set<string>();
  const orders = new Set<string>();
  const families = new Set<string>();
  for (const tip of tips) {
    const taxonomy = parseTipLabel(tip);
    orders.add(taxonomy.order);
    if (taxonomy.family) families.add(`${taxonomy.order}_${taxonomy.family}`);
    if (taxonomy.genus && taxonomy.species) species.add(`${taxonomy.genus}_${taxonomy.species}`);
  }
  const withoutLengths = text.replace(/^\uFEFF/, '').replace(/:[^,();]+/g, '');
  const supports = [...withoutLengths.matchAll(/\)\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/g)]
    .map((hit) => Number(hit[1]))
    .filter((value) => Number.isFinite(value));
  return {
    tips,
    stats: {
      tips: tips.length,
      species: species.size,
      orders: orders.size,
      families: families.size,
      supportCount: supports.length,
      ...(supports.length > 0 ? { supportMin: Math.min(...supports), supportMax: Math.max(...supports) } : {}),
    },
  };
}

// ── 缓存与落盘 ──────────────────────────────────────────────────────────

function cacheRoot(override?: string): string {
  if (override) return override;
  const configured = process.env.PLANTOMICS_CACHE_DIR?.trim();
  const base = configured || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'kewpaftol');
}

interface FetchStamp {
  readonly at: string;
  readonly status: number;
  readonly durationMs: number;
  readonly bodyBytes?: number;
  readonly bodySha256?: string;
  readonly contentType?: string;
}

export interface TreeManifest {
  readonly schemaVersion: 1;
  readonly source: 'kewpaftol';
  readonly release: string;
  readonly level: TreeLevel;
  readonly gene_id?: string;
  readonly file: string;
  readonly url: string;
  readonly request: string;
  readonly http_status: number;
  readonly content_type?: string;
  readonly body_bytes: number;
  readonly body_sha256: string;
  readonly retrieved_at: string;
  /** 原始 GET 的耗时（毫秒）；缓存命中时仍记原始取数的耗时，正文会写明。 */
  readonly duration_ms: number;
  readonly license: string;
  readonly citation: string;
  readonly tip_label_scheme: string;
  readonly tool_version: string;
  readonly local_file: string;
}

interface TreeSpec {
  readonly level: TreeLevel;
  readonly geneId?: string;
  readonly dirUrl: string;
  readonly fileName: string;
  readonly url: string;
  readonly label: string;
}

function treeSpec(level: TreeLevel, variant: TreeVariant, geneId?: string): TreeSpec {
  if (level === 'gene') {
    if (!geneId) throw new InvalidArgumentError('level=gene 时必须给 gene_id（尚未联网）');
    const fileName = `${geneId}.tree`;
    return { level, geneId, dirUrl: GENE_DIR_URL, fileName, url: `${GENE_DIR_URL}${fileName}`, label: `基因树 ${geneId}` };
  }
  if (geneId !== undefined) {
    throw new InvalidArgumentError('只有 level=gene 才接受 gene_id（尚未联网）');
  }
  if (level === 'species') {
    const fileName = SPECIES_FILES[variant];
    return { level, dirUrl: SPECIES_DIR_URL, fileName, url: `${SPECIES_DIR_URL}${fileName}`, label: VARIANT_LABEL[variant] };
  }
  const fileName = level === 'family' ? FAMILY_FILE : ORDER_FILE;
  return { level, dirUrl: SPECIES_DIR_URL, fileName, url: `${SPECIES_DIR_URL}${fileName}`, label: level === 'family' ? 'family 树' : 'order 树' };
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function readCachedTree(filePath: string, manifestPath: string, spec: TreeSpec): TreeManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as TreeManifest;
    if (parsed.schemaVersion !== 1 || parsed.source !== 'kewpaftol' || parsed.level !== spec.level || parsed.file !== spec.fileName) return null;
    if (typeof parsed.duration_ms !== 'number') return null;
    if (spec.geneId !== undefined && parsed.gene_id !== spec.geneId) return null;
    if (parsed.url !== spec.url) return null;
    if (!existsSync(filePath) || statSync(filePath).size !== parsed.body_bytes) return null;
    const actual = sha256Text(readFileSync(filePath, 'utf8'));
    return actual === parsed.body_sha256 ? parsed : null;
  } catch {
    return null;
  }
}

interface StoredTree {
  readonly text: string;
  readonly manifest: TreeManifest;
  readonly cache: 'hit' | 'download';
  readonly prepared: PreparedRequest;
}

async function ensureTree(ctx: ToolContext, spec: TreeSpec, refresh: boolean, root: string): Promise<StoredTree> {
  const directory = path.join(root, spec.level, spec.geneId ? `gene-${spec.geneId}` : '');
  const filePath = path.join(directory, spec.fileName);
  const manifestPath = `${filePath}.manifest.json`;
  const prepared = prepareRequest({ url: spec.url, sourceName: manifest.displayName });
  const cached = refresh ? null : readCachedTree(filePath, manifestPath, spec);
  if (cached) {
    return { text: readFileSync(filePath, 'utf8'), manifest: cached, cache: 'hit', prepared };
  }

  let res: HttpResult<string>;
  try {
    res = await ctx.http<string>(prepared.url, {
      signal: ctx.signal,
      expectText: true,
      timeoutMs: 120_000,
      maxTotalMs: DOWNLOAD_BUDGET_MS,
      retries: 1,
    });
  } catch (error) {
    // 本源没有文档化的 not-found 哨兵：404 可能是 gene_id 不在 release 里，也可能是路径改版/镜像问题。
    // 只把「不能据此判定缺失」讲清楚，绝不标成 NO_DATA_CONFIRMED（§4.3 铁律）。
    if (error instanceof UpstreamError && error.meta.status === 404) {
      throw new UpstreamError(
        `Kew 树文件 404：${spec.fileName} 没有被这个镜像返回；可能是 gene_id 不在 release ${RELEASE}，`
          + '也可能是路径改版/镜像同步问题。本源没有文档化的 not-found 哨兵，不据此判定该树缺失',
        { ...error.meta, url: prepared.url, request: prepared.request, dataState: 'AMBIGUOUS_NO_DATA' },
      );
    }
    throw error;
  }
  const contentType = res.contentType;
  if ((res.bodyBytes ?? 0) === 0) {
    throw new UpstreamError(
      `上游 HTTP ${res.status} 但树正文为空（0 字节）；同形态也可能由上游改版/代理问题产生，不能据此判定该树缺失`,
      {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        contentType,
        dataState: res.dataState ?? 'AMBIGUOUS_NO_DATA',
        dataStateEvidence: res.dataStateEvidence as unknown as Record<string, unknown>,
      },
    );
  }
  if ((res.bodyBytes ?? 0) > MAX_TREE_BYTES) {
    throw new UpstreamError(
      `树正文 ${res.bodyBytes} 字节，超过本仓单棵树 ${MAX_TREE_BYTES} 字节上限；拒绝落盘（不截断后当完整树）`,
      { url: prepared.url, request: prepared.request, status: res.status, contentType },
    );
  }
  const text = res.data;
  try {
    assertNewickText(text, prepared.url);
  } catch (error) {
    const evidence = classifyResponse({ url: prepared.url, status: res.status, body: text, contentType });
    throw new UpstreamError(
      `上游返回的不是 Newick 树（HTTP ${res.status}，content-type=${contentType || '未给'}，${res.bodyBytes} B）：`
        + (error instanceof Error ? error.message : String(error)),
      {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        contentType,
        bodySnippet: text.slice(0, 160),
        dataState: evidence.state,
        dataStateEvidence: evidence as unknown as Record<string, unknown>,
      },
    );
  }

  const bodySha256 = sha256Text(text);
  const retrievedAt = new Date().toISOString();
  const stored: TreeManifest = {
    schemaVersion: 1,
    source: 'kewpaftol',
    release: RELEASE,
    level: spec.level,
    ...(spec.geneId === undefined ? {} : { gene_id: spec.geneId }),
    file: spec.fileName,
    url: spec.url,
    request: prepared.request,
    http_status: res.status,
    ...(contentType === undefined ? {} : { content_type: contentType }),
    body_bytes: utf8Bytes(text),
    body_sha256: bodySha256,
    retrieved_at: retrievedAt,
    duration_ms: res.durationMs,
    license: `${LICENSE}（署名：${CITATION}；并引用 release ${RELEASE}）`,
    citation: CITATION,
    tip_label_scheme: TIP_LABEL_SCHEME,
    tool_version: TOOL_VERSION,
    local_file: filePath,
  };
  mkdirSync(path.dirname(filePath), { recursive: true });
  const partial = `${filePath}.part`;
  writeFileSync(partial, text, 'utf8');
  renameSync(partial, filePath);
  writeFileSync(manifestPath, `${JSON.stringify(stored, null, 2)}\n`, 'utf8');
  return {
    text,
    manifest: stored,
    cache: 'download',
    prepared,
  };
}

function syntheticResult(stamp: TreeManifest, prepared: PreparedRequest): HttpResult {
  const evidence = {
    state: 'DATA' as const,
    url: prepared.url,
    status: stamp.http_status,
    bodyBytes: stamp.body_bytes,
    bodySha256: stamp.body_sha256,
    ...(stamp.content_type === undefined ? {} : { contentType: stamp.content_type }),
    shape: 'plain_text' as const,
    caveat: '按调用方声明的非 JSON 原文本读取；正文非空且通过 Newick 形状断言',
  };
  return {
    data: null,
    url: prepared.url,
    status: stamp.http_status,
    durationMs: stamp.duration_ms,
    attempts: 1,
    ...(stamp.content_type === undefined ? {} : { contentType: stamp.content_type }),
    bodyBytes: stamp.body_bytes,
    bodyKind: 'text',
    dataState: 'DATA',
    dataStateEvidence: evidence,
  };
}

interface CachedListing {
  readonly entries: DirEntry[];
  readonly stamp: FetchStamp;
  readonly expires: number;
  readonly prepared: PreparedRequest;
}

// ── 工具 ────────────────────────────────────────────────────────────────

export interface KewToolOptions {
  cacheRoot?: string;
  now?: () => number;
}

export function createKewTools(options: KewToolOptions = {}): ToolDefinition[] {
  const now = options.now ?? (() => Date.now());
  const root = cacheRoot(options.cacheRoot);
  const listings = new Map<string, CachedListing>();
  let geneManifestCache: { rows: GeneManifestRow[]; stamp: FetchStamp; expires: number; prepared: PreparedRequest } | null = null;

  async function loadListing(ctx: ToolContext, url: string): Promise<CachedListing> {
    const cached = listings.get(url);
    if (cached && cached.expires > now()) return cached;
    const prepared = prepareRequest({ url, sourceName: manifest.displayName });
    const started = now();
    const res = await ctx.http<string>(prepared.url, {
      signal: ctx.signal,
      expectText: true,
      timeoutMs: 60_000,
      maxTotalMs: 120_000,
      retries: 1,
    });
    const entries = parseIndexListing(res.data, prepared.url);
    const stamp: FetchStamp = {
      at: new Date(started).toISOString(),
      status: res.status,
      durationMs: res.durationMs,
      ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }),
      ...(res.dataStateEvidence?.bodySha256 === undefined ? {} : { bodySha256: res.dataStateEvidence.bodySha256 }),
      ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
    };
    const fresh: CachedListing = { entries, stamp, expires: now() + LISTING_TTL_MS, prepared };
    listings.set(url, fresh);
    return fresh;
  }

  async function loadGeneManifest(ctx: ToolContext): Promise<{ rows: GeneManifestRow[]; stamp: FetchStamp; prepared: PreparedRequest }> {
    if (geneManifestCache && geneManifestCache.expires > now()) return geneManifestCache;
    const prepared = prepareRequest({ url: GENE_MANIFEST_URL, sourceName: manifest.displayName });
    const started = now();
    const res = await ctx.http<string>(prepared.url, {
      signal: ctx.signal,
      expectText: true,
      timeoutMs: 60_000,
      maxTotalMs: 120_000,
      retries: 1,
    });
    const rows = parseGeneManifest(res.data, prepared.url);
    const stamp: FetchStamp = {
      at: new Date(started).toISOString(),
      status: res.status,
      durationMs: res.durationMs,
      ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }),
      ...(res.dataStateEvidence?.bodySha256 === undefined ? {} : { bodySha256: res.dataStateEvidence.bodySha256 }),
      ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
    };
    geneManifestCache = { rows, stamp, expires: now() + LISTING_TTL_MS, prepared };
    return geneManifestCache;
  }

  function kindOf(fileName: string): 'family' | 'order' | 'species' {
    if (fileName.includes('.family.')) return 'family';
    if (fileName.includes('.order.')) return 'order';
    return 'species';
  }

  const treeList: ToolDefinition = {
    name: 'kewpaftol_tree_list',
    description:
      '列 Kew Tree of Life（PAFTOL）release 4.0 的可用树文件：species / family / order 级静态 Newick，'
      + '或 353 个基因树（Angiosperms353 gene ID + exemplar 基因/物种 + 是否进树）。'
      + '参数 level 选层级；keyword 只做本地子串过滤（基因 ID / exemplar 名 / 文件名），不是上游检索。'
      + '目录 Size 列是 Apache 列表的 1K 取整值，不是 Content-Length。'
      + '不下载树正文（要树用 kewpaftol_tree_get）；不提供序列、比对、分歧时间或可视化。'
      + '只实测六种作物在 release 4.0 物种树里出现；不按 20,375 species 声称覆盖全部被子植物。',
    parameters: {
      type: 'object',
      properties: {
        level: {
          type: 'string',
          enum: ['species', 'family', 'order', 'gene'],
          default: 'species',
          description: 'species=物种树变体；family/order=对应层级树；gene=353 个基因树',
        },
        keyword: { type: 'string', description: '本地子串过滤：文件名 / gene ID / exemplar 基因名 / exemplar 物种' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '最多返回多少行（默认 20）' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['level', 'keyword', 'limit']);
      const level = normalizeLevel(args.level);
      const limit = normalizeLimit(args.limit, 20);
      const keyword = args.keyword === undefined ? undefined : requireString(args, 'keyword', 80).toLowerCase();

      if (level === 'gene') {
        const listing = await loadListing(ctx, GENE_DIR_URL);
        const geneFiles = listing.entries.filter((entry) => /^\d+\.tree$/.test(entry.name));
        const geneRows = await loadGeneManifest(ctx);
        const byId = new Map(geneRows.rows.map((row) => [row.geneId, row]));
        const matched = geneFiles.filter((entry) => {
          const geneId = entry.name.replace(/\.tree$/, '');
          if (!keyword) return true;
          const row = byId.get(geneId);
          return geneId.includes(keyword)
            || (row?.exemplarGene ?? '').toLowerCase().includes(keyword)
            || (row?.exemplarSpecies ?? '').toLowerCase().includes(keyword);
        });
        const selected = matched.slice(0, limit);
        const rows = selected.map((entry) => {
          const geneId = entry.name.replace(/\.tree$/, '');
          const row = byId.get(geneId);
          return [geneId, row?.exemplarGene ?? '-', row?.exemplarSpecies ?? '-', row ? (row.inTree ? 'Y' : 'N') : '-', entry.sizeText ?? '-', entry.modified ?? '-'];
        });
        const body = [
          `Kew release ${RELEASE} 基因树：目录共 ${geneFiles.length} 个，本层命中 ${matched.length} 个${keyword ? `（keyword=${keyword}；目录名与 exemplar 字段的本地子串）` : ''}`,
          keyword && matched.length === 0 ? '本层 0 条匹配：这只说明 keyword 没命中目录/exemplar 字段，不等于该基因不在 release 里。' : '',
          'gene_id 是 Angiosperms353 的泛物种基因概念；exemplar 多为拟南芥 UniProt 记录，不是物种基因模型 ID。',
        ].filter(Boolean).join('\n');
        const aux = `｜gene_manifest GET ${GENE_MANIFEST_URL}｜HTTP ${geneRows.stamp.status}｜${geneRows.stamp.bodyBytes ?? '?'} B`;
        return finishResult({
          table: {
            label: 'gene-trees', headers: ['gene_id', 'exemplar', 'exemplar 物种', 'In_tree', 'Size', '修改'],
            rows, maxCell: 26, rootDir: ctx.spillDir,
            meta: { keyword, limit, geneManifestSha256: geneRows.stamp.bodySha256 },
          },
          maxBytes: ctx.maxBytes,
          body,
          res: {
            data: null,
            url: listing.prepared.url,
            status: listing.stamp.status,
            durationMs: listing.stamp.durationMs,
            attempts: 1,
            bodyBytes: listing.stamp.bodyBytes,
            dataState: 'DATA',
            dataStateEvidence: {
              state: 'DATA',
              url: listing.prepared.url,
              status: listing.stamp.status,
              bodyBytes: listing.stamp.bodyBytes ?? 0,
              ...(listing.stamp.bodySha256 === undefined ? {} : { bodySha256: listing.stamp.bodySha256 }),
              shape: 'plain_text',
            },
          },
          prepared: listing.prepared,
          sourceId: manifest.id,
          raw: {
            level,
            catalog: geneFiles.length,
            matched: matched.length,
            returned: selected.length,
            gene_manifest_sha256: geneRows.stamp.bodySha256,
            genes: selected.map((entry) => {
              const geneId = entry.name.replace(/\.tree$/, '');
              const row = byId.get(geneId);
              return { gene_id: geneId, exemplar: row?.exemplarGene, species: row?.exemplarSpecies, in_tree: row?.inTree };
            }),
          },
          extra: `release ${RELEASE}｜目录取数 ${listing.stamp.at}｜目录 bytes=${listing.stamp.bodyBytes ?? '?'}｜Size 列为目录列出值${aux}`,
        });
      }

      const listing = await loadListing(ctx, SPECIES_DIR_URL);
      const wanted = level;
      const matched = listing.entries.filter((entry) => entry.name.endsWith('.tree')
        && !entry.name.includes('.current.')
        && kindOf(entry.name) === wanted
        && (keyword === undefined || entry.name.toLowerCase().includes(keyword)));
      matched.sort((a, b) => a.name.localeCompare(b.name));
      const selected = matched.slice(0, limit);
      const rows = selected.map((entry) => [
        entry.name,
        kindOf(entry.name),
        entry.sizeText ?? '-',
        entry.modified ?? '-',
      ]);
      const body = [
        `Kew release ${RELEASE} ${wanted} 级树文件：目录共 ${matched.length} 个${keyword ? `（keyword=${keyword}）` : ''}`,
        rows.length > 0 ? renderTable(['文件', '层级', 'Size', '修改'], rows, { maxCell: 40, maxRows: limit }) : '',
        matched.length === 0 ? '本层 0 条匹配：不等于上游没有该层级的树。' : '',
        wanted === 'species'
          ? 'species 级含主树 treeoflife.4.0.tree、全支持值树与 wastral 树；current 符号链接未单列。'
          : '',
      ].filter(Boolean).join('\n');
      return finishResult({
        body,
        res: {
          data: null,
          url: listing.prepared.url,
          status: listing.stamp.status,
          durationMs: listing.stamp.durationMs,
          attempts: 1,
          bodyBytes: listing.stamp.bodyBytes,
          dataState: 'DATA',
          dataStateEvidence: {
            state: 'DATA',
            url: listing.prepared.url,
            status: listing.stamp.status,
            bodyBytes: listing.stamp.bodyBytes ?? 0,
            ...(listing.stamp.bodySha256 === undefined ? {} : { bodySha256: listing.stamp.bodySha256 }),
            shape: 'plain_text',
          },
        },
        prepared: listing.prepared,
        sourceId: manifest.id,
        raw: { level, matched: matched.length, returned: selected.length, files: selected.map((entry) => entry.name) },
        extra: `release ${RELEASE}｜目录取数 ${listing.stamp.at}｜bytes=${listing.stamp.bodyBytes ?? '?'}${listing.stamp.bodySha256 ? `｜body_sha256=${listing.stamp.bodySha256}` : ''}｜Size 列为目录列出值，不是 Content-Length`,
      });
    },
  };

  const treeGet: ToolDefinition = {
    name: 'kewpaftol_tree_get',
    description:
      '取 Kew PAFTOL release 4.0 的一棵树（species / family / order / gene）到本地文件并返回摘要：tip 数、物种数、'
      + 'order/family 数、支持值个数与范围、tip 样例；可选 contains 在 tip 标签里做本地子串定位（如 Triticum_aestivum）。'
      + '树正文不进入上下文，只落盘（默认 ~/.cache/plantomics/kewpaftol/）并写 manifest（URL、HTTP 状态、字节、sha256、取数时刻、许可、引用）。'
      + 'species 级 variant 可选 main / support_values / wastral；gene 级必须给 Angiosperms353 gene_id。'
      + 'tip 标签是 <Order>_<Family>_<Genus>_<Species>_<Sequence_ID>，Sequence_ID 不是 taxon ID。'
      + '不提供子树裁剪、Newick 导出、序列、比对或分歧时间。',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['species', 'family', 'order', 'gene'], default: 'species', description: '要取的树层级' },
        variant: {
          type: 'string',
          enum: ['main', 'support_values', 'wastral'],
          default: 'main',
          description: '仅 level=species：main=主树；support_values=全支持值树；wastral=wastral 树',
        },
        gene_id: { type: 'string', description: 'level=gene 时必填：Angiosperms353 gene ID（1–6 位数字，如 4471）' },
        contains: { type: 'string', description: '可选：在 tip 标签里做本地子串匹配（不区分大小写；空格自动换下划线），只影响摘要里的命中列表' },
        refresh: { type: 'boolean', default: false, description: 'true = 忽略本地缓存，强制重新下载并覆盖 manifest' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['level', 'variant', 'gene_id', 'contains', 'refresh']);
      const level = normalizeLevel(args.level);
      const variant = normalizeVariant(args.variant);
      if (level !== 'species' && args.variant !== undefined) {
        throw new InvalidArgumentError('variant 只对 level=species 有效（尚未联网）');
      }
      const geneId = level === 'gene' ? normalizeGeneId(args.gene_id) : (args.gene_id === undefined ? undefined : (() => {
        throw new InvalidArgumentError('只有 level=gene 才接受 gene_id（尚未联网）');
      })());
      const contains = normalizeContains(args.contains);
      const refresh = optionalBoolean(args, 'refresh', false);
      const spec = treeSpec(level, variant, geneId);
      const stored = await ensureTree(ctx, spec, refresh, root);
      const { tips, stats } = summarizeTree(stored.text, spec.url);

      let containsLines: string[] = [];
      if (contains !== undefined) {
        const needle = contains.replace(/\s+/g, '_').toLowerCase();
        const matches = tips.filter((tip) => tip.toLowerCase().includes(needle));
        const samples = matches.slice(0, 5).map((tip) => {
          const taxonomy = parseTipLabel(tip);
          return taxonomy.species
            ? `${tip}（${taxonomy.order}/${taxonomy.family}/${taxonomy.genus} ${taxonomy.species}）`
            : tip;
        });
        containsLines = [
          `contains=${contains}：命中 ${matches.length} 个 tip${samples.length > 0 ? `｜${samples.join('；')}` : ''}`,
          matches.length === 0
            ? '本次 0 命中：只说明该子串没出现在这棵树的 tip 里，不等于该物种/序列在 Kew 数据里不存在。'
            : '',
        ].filter(Boolean);
      }

      let geneLine = '';
      if (level === 'gene' && geneId !== undefined) {
        try {
          const record = await loadGeneManifest(ctx);
          const row = record.rows.find((item) => item.geneId === geneId);
          geneLine = row
            ? `基因：${geneId}｜exemplar ${row.exemplarGene ?? '-'}（${row.exemplarSpecies ?? '-'}）｜${row.database ?? '-'} ${row.recordId ?? '-'}｜In_tree=${row.inTree ? 'Y' : 'N'}｜Angiosperms353 泛物种基因概念，不是物种基因模型 ID`
            : `基因：${geneId} 不在本次 gene_manifest 的 ${record.rows.length} 行里；不据此判定该基因树不存在。`;
        } catch (error) {
          geneLine = `基因注释：gene_manifest 取数失败（${error instanceof Error ? error.message : String(error)}），本次只给树摘要。`;
        }
      }

      const body = [
        `Kew release ${RELEASE} · ${spec.label}`,
        `文件：${stored.manifest.local_file}（${stored.manifest.body_bytes} B，sha256 ${stored.manifest.body_sha256}）`,
        `tips=${stats.tips}｜物种(genus_species)=${stats.species}｜order=${stats.orders}｜family=${stats.families}`
          + `｜支持值=${stats.supportCount}${stats.supportMin === undefined ? '' : `（${stats.supportMin}…${stats.supportMax}）`}`,
        `tip 样例：${tips.slice(0, 3).join('；')}`,
        ...containsLines,
        geneLine,
        stored.cache === 'hit' ? '本次命中本地缓存，未重新联网；取数时刻/字节/sha 见 manifest 与尾注。' : '',
      ].filter(Boolean).join('\n');

      return finishResult({
        body,
        res: syntheticResult(stored.manifest, stored.prepared),
        prepared: stored.prepared,
        sourceId: manifest.id,
        raw: {
          level,
          file: stored.manifest.local_file,
          body_bytes: stored.manifest.body_bytes,
          body_sha256: stored.manifest.body_sha256,
          tips: stats.tips,
          species: stats.species,
          orders: stats.orders,
          families: stats.families,
          support_values: stats.supportCount,
          cache: stored.cache,
          ...(contains === undefined ? {} : { contains, contains_matches: tips.filter((tip) => tip.toLowerCase().includes(contains.replace(/\s+/g, '_').toLowerCase())).length }),
        },
        extra: `release ${RELEASE}｜tip 标签 ${TIP_LABEL_SCHEME}｜取数 ${stored.manifest.retrieved_at}｜缓存 ${stored.cache === 'hit' ? '命中（下列耗时/字节为原始取数）' : '未命中'}`,
      });
    },
  };

  const treeAnnotate: ToolDefinition = {
    name: 'kewpaftol_tree_annotate',
    description:
      '读 Kew PAFTOL release 4.0 的 release notes，给出这棵/这批树的口径注释：release 号与依据、发布日期是否声明、'
      + '许可（CC BY 4.0）与署名要求（Baker et al. 2022 + release 编号）、tip 标签体系、支持值口径。'
      + '可选指定 level/gene_id，再给该文件在目录索引里的 Size 与 Last modified（注意那是文件时间，不是发布日期）。'
      + '只做注释，不下载树正文（要树用 kewpaftol_tree_get）；不给分歧时间，也不把支持值解释成置信区间。',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['species', 'family', 'order', 'gene'], description: '可选：要锚定的树层级' },
        gene_id: { type: 'string', description: 'level=gene 时必填' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['level', 'gene_id']);
      const level = args.level === undefined ? undefined : normalizeLevel(args.level);
      const geneId = level === 'gene'
        ? normalizeGeneId(args.gene_id)
        : (args.gene_id === undefined ? undefined : (() => {
          throw new InvalidArgumentError('只有 level=gene 才接受 gene_id（尚未联网）');
        })());
      if (level === 'gene' && geneId === undefined) throw new InvalidArgumentError('level=gene 时必须给 gene_id（尚未联网）');

      const prepared = prepareRequest({ url: RELEASE_NOTES_URL, sourceName: manifest.displayName });
      const res = await ctx.http<string>(prepared.url, {
        signal: ctx.signal,
        expectText: true,
        timeoutMs: 60_000,
        maxTotalMs: 120_000,
        retries: 1,
      });
      const notes = res.data;
      const flatNotes = notes.replace(/\s+/g, ' ');
      const releaseMatched = /Release\s+(\d+\.\d+)/.exec(flatNotes);
      const release = releaseMatched?.[1];
      if (!release) throw new UpstreamShapeError('release notes 里读不到 “Release X.Y” 版本号（结构已漂移）', { url: prepared.url });
      if (!/Creative Commons Attribution 4\.0 International \(CC BY 4\.0\)/.test(flatNotes)) {
        throw new UpstreamShapeError('release notes 的 Licensing 段不再声明 CC BY 4.0（许可口径已变，停止自动署名）', { url: prepared.url });
      }
      const citingStart = flatNotes.indexOf('Citing us');
      const contactStart = flatNotes.indexOf('Contact us');
      const citationBlock = citingStart >= 0 && contactStart > citingStart
        ? flatNotes.slice(citingStart, contactStart).replace(/Citing us\s*=+/, '').trim()
        : '';
      if (!/Baker et al\.\s*2022/.test(citationBlock)) {
        throw new UpstreamShapeError('release notes 的 Citing us 段读不到 Baker et al. 2022（署名口径已变）', { url: prepared.url });
      }

      let fileLine = '';
      if (level !== undefined) {
        const spec = treeSpec(level, 'main', geneId);
        const listing = await loadListing(ctx, spec.dirUrl);
        const entry = listing.entries.find((item) => item.name === spec.fileName);
        fileLine = entry
          ? `文件：${spec.fileName}｜目录 Size ${entry.sizeText ?? '-'}｜Last modified ${entry.modified ?? '未给'}（文件时间，不是发布日期）`
          : `文件：${spec.fileName} 不在本次目录索引里；不据此判定该文件不存在。`;
      }

      const body = [
        `Kew Tree of Life：release ${release}（依据 release notes 标题；物种树文件名含 ${release}）`,
        '发布日期：未声明——release notes 没有给发布日期；目录 Last modified 是文件时间，不能当发布日期。',
        `许可：${LICENSE}（release notes 的 Licensing 段原文）；需署名并引用 release ${release}。`,
        `署名：${citationBlock}`,
        `tip 标签：${TIP_LABEL_SCHEME}（基因树与物种树同构）；Sequence_ID 不是 taxon ID。`,
        '支持值：主树节点标签是支持值；完整 q1/q2/q3/f1/f2/f3/pp1/pp2/pp3/QC/EN 只在 all_support_values 树。支持值不是置信区间，也没有分歧时间。',
        fileLine,
      ].filter(Boolean).join('\n');

      return finishResult({
        body,
        res: {
          data: null,
          url: prepared.url,
          status: res.status,
          durationMs: res.durationMs,
          attempts: 1,
          bodyBytes: res.bodyBytes,
          ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
          dataState: 'DATA',
          dataStateEvidence: {
            state: 'DATA',
            url: prepared.url,
            status: res.status,
            bodyBytes: res.bodyBytes ?? 0,
            ...(res.dataStateEvidence?.bodySha256 === undefined ? {} : { bodySha256: res.dataStateEvidence.bodySha256 }),
            shape: 'plain_text',
          },
        },
        prepared,
        sourceId: manifest.id,
        raw: {
          release,
          release_declared_date: null,
          license: LICENSE,
          citation: citationBlock,
          tip_label_scheme: TIP_LABEL_SCHEME,
          ...(fileLine ? { file_anchor: fileLine } : {}),
        },
        extra: `release ${release}｜release notes ${res.bodyBytes ?? '?'} B${res.dataStateEvidence?.bodySha256 ? `｜body_sha256=${res.dataStateEvidence.bodySha256}` : ''}｜发布日期上游未声明`,
      });
    },
  };

  const taxonOverlap: ToolDefinition = {
    name: 'kewpaftol_tree_taxon_overlap',
    description:
      '把一棵 Kew 基因树（Angiosperms353 gene_id）与 release 4.0 物种树按**完整 tip 标签**对齐：'
      + '给出两棵树的 tip 数/物种数/order/family 数、matched / gene_only / species_only 计数、'
      + '指定物种（默认小麦 Triticum aestivum）在两侧的 tip 数，以及 ≤5 个只在基因树里出现的标签。'
      + '这是「基因树-物种树对照」的入口：tip 标签同为 <Order>_<Family>_<Genus>_<Species>_<Sequence_ID>，'
      + '所以能按标本/序列级对齐，但**不是**基因模型级对齐。两棵树都落盘并给 sha256，正文不含 Newick。'
      + '不做拓扑比较（RF/ quartet）、不给分歧时间、不裁剪子树。',
    parameters: {
      type: 'object',
      properties: {
        gene_id: { type: 'string', description: 'Angiosperms353 gene ID（1–6 位数字，如 4471）' },
        species_label: {
          type: 'string',
          default: 'Poales_Poaceae_Triticum_aestivum',
          description: '可选：要单独计数的 tip 标签前缀（默认小麦 Poales_Poaceae_Triticum_aestivum）',
        },
      },
      required: ['gene_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['gene_id', 'species_label']);
      const geneId = normalizeGeneId(args.gene_id);
      const speciesLabel = args.species_label === undefined
        ? 'Poales_Poaceae_Triticum_aestivum'
        : requireString(args, 'species_label', 120);
      const needle = speciesLabel.replace(/\s+/g, '_');
      if (!/^[A-Za-z]+_[A-Za-z]+_[A-Za-z]+_[A-Za-z]+$/.test(needle)) {
        throw new InvalidArgumentError('species_label 必须是 Order_Family_Genus_Species 四段下划线写法（如 Poales_Poaceae_Triticum_aestivum；尚未联网）');
      }

      const geneStored = await ensureTree(ctx, treeSpec('gene', 'main', geneId), false, root);
      const speciesStored = await ensureTree(ctx, treeSpec('species', 'main'), false, root);
      const gene = summarizeTree(geneStored.text, `${GENE_DIR_URL}${geneId}.tree`);
      const speciesTree = summarizeTree(speciesStored.text, `${SPECIES_DIR_URL}${SPECIES_FILES.main}`);
      const speciesSet = new Set(speciesTree.tips);
      const geneOnly = gene.tips.filter((tip) => !speciesSet.has(tip));
      const matched = gene.tips.length - geneOnly.length;
      const speciesOnly = speciesTree.tips.length - matched;
      const geneLabel = gene.tips.filter((tip) => tip.startsWith(`${needle}_`)).length;
      const speciesLabelCount = speciesTree.tips.filter((tip) => tip.startsWith(`${needle}_`)).length;

      const body = [
        `Kew 基因树 ${geneId} ↔ release ${RELEASE} 物种树（按完整 tip 标签对齐）`,
        `基因树：tips=${gene.stats.tips}｜物种=${gene.stats.species}｜order=${gene.stats.orders}｜family=${gene.stats.families}｜${geneStored.manifest.local_file}（sha256 ${geneStored.manifest.body_sha256}）`,
        `物种树：tips=${speciesTree.stats.tips}｜物种=${speciesTree.stats.species}｜order=${speciesTree.stats.orders}｜family=${speciesTree.stats.families}｜${speciesStored.manifest.local_file}（sha256 ${speciesStored.manifest.body_sha256}）`,
        `matched=${matched}｜gene_only=${geneOnly.length}｜species_only=${speciesOnly}`,
        `${needle}：基因树 ${geneLabel}｜物种树 ${speciesLabelCount}`,
        geneOnly.length > 0
          ? `只在基因树的样例：${geneOnly.slice(0, 5).join('；')}（共 ${geneOnly.length} 个）`
          : '只在基因树的样例：无（本次基因树的 tip 全部能在物种树里按标签找到）。',
        '口径：tip 标签按标本/序列级对齐，不代表基因模型级对应；species_only 表示该基因树没覆盖那些采样，不是物种树缺物种。',
        geneStored.cache === 'hit' || speciesStored.cache === 'hit' ? '本次至少一棵树命中本地缓存；取数时刻/字节/sha 见两份 manifest 与尾注。' : '',
      ].filter(Boolean).join('\n');

      return finishResult({
        body,
        res: syntheticResult(geneStored.manifest, geneStored.prepared),
        prepared: geneStored.prepared,
        sourceId: manifest.id,
        raw: {
          gene_id: geneId,
          gene_tips: gene.stats.tips,
          gene_species: gene.stats.species,
          species_tips: speciesTree.stats.tips,
          species_species: speciesTree.stats.species,
          matched,
          gene_only: geneOnly.length,
          species_only: speciesOnly,
          label_prefix: needle,
          label_in_gene_tree: geneLabel,
          label_in_species_tree: speciesLabelCount,
          gene_file: geneStored.manifest.local_file,
          gene_sha256: geneStored.manifest.body_sha256,
          species_file: speciesStored.manifest.local_file,
          species_sha256: speciesStored.manifest.body_sha256,
          gene_only_samples: geneOnly.slice(0, 5),
        },
        extra: `release ${RELEASE}｜基因树 GET ${GENE_DIR_URL}${geneId}.tree｜HTTP ${geneStored.manifest.http_status}｜${geneStored.manifest.body_bytes} B｜物种树 GET ${SPECIES_DIR_URL}${SPECIES_FILES.main}｜HTTP ${speciesStored.manifest.http_status}｜${speciesStored.manifest.body_bytes} B｜两份 manifest 在缓存目录`,
      });
    },
  };

  return [treeList, treeGet, treeAnnotate, taxonOverlap];
}

export const tools: ToolDefinition[] = createKewTools();
