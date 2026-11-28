/**
 * PlantCyc / PMN 三个查询级出口：database 目录 / 通路检索 / 单通路详情。
 *
 * 上游事实（2026-11-24 本机匿名实测，证据见 fixtures/README.md 与 runs/plantcyc/）：
 *   - 桶根列表 `https://plantcyc-ftp.storage.googleapis.com/?prefix=pmn/Pathways/Data_dumps/&delimiter=/`
 *       200 / 2,487 B / 1.07 s；当前 release = `PMN17_December2025`。
 *   - `.../PMN17_December2025/pathways/` 200 / 184,171 B / 1.37 s；
 *       582 个 Contents = 581 个 `*_pathways.<yyyymmdd>` 文件 + 1 个零字节目录占位。
 *   - `.../pathways/aracyc_pathways.20261021` 200 / 1,285,793 B / 1.87 s；
 *       8 列 TSV / 9,567 数据行 / 574 条 pathway。
 *   - `ftp.plantcyc.org` 的 TLS 证书 2026-11-22 过期；`pmn.plantcyc.org` 是 Incapsula 拦截页。
 *     工具用 PMN 文件页自己声明的 GCS 后端，不关闭 TLS 校验。
 *
 * 只做**查询级**：不请求 `Complete Databases` 注册包，不批量拉全部 database 文件。
 * 单物种 tab 文件（目录登记最大 14.9 MB）在首次查询时下载并落盘缓存，manifest 写
 * URL / HTTP / 字节 / sha256 / 许可 / release；后续命中原文件不联网。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest } from '../../core/request.js';
import type { PreparedRequest } from '../../core/request.js';
import type { HttpResult, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const BASE = manifest.apiBase;
const ROOT_LIST_URL = `${BASE}/?prefix=pmn/Pathways/Data_dumps/&delimiter=/`;
const RELEASE_PREFIX = 'pmn/Pathways/Data_dumps/';
const LICENSE_NOTE = '许可：PMN Open Database License（royalty-free；再分发/衍生需署名来源、保留版权与作者列表、说明修改；'
  + 'https://plantcyc.org/terms-and-conditions/）';
const CITATION = 'Plant Metabolic Network / PlantCyc, https://plantcyc.org/';

const PATHWAY_HEADER = [
  'Pathway-id', 'Pathway-name', 'Reaction-id', 'EC',
  'Protein-id', 'Protein-name', 'Gene-id', 'Gene-name',
] as const;

const CORE_DATABASES: Readonly<Record<string, readonly string[]>> = {
  aracyc: ['arabidopsis', 'arabidopsis thaliana', '拟南芥', 'thale cress'],
  oryzacyc: ['rice', 'oryza sativa', '水稻'],
  corncyc: ['maize', 'corn', 'zea mays', '玉米'],
  wheatacyc: ['wheat', 'triticum aestivum', '小麦'],
};

const CORE_LABEL: Readonly<Record<string, string>> = {
  aracyc: '拟南芥',
  oryzacyc: '水稻',
  corncyc: '玉米',
  wheatacyc: '小麦',
};

// ── 参数校验（全部在联网前） ─────────────────────────────────────────────

function only(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`不认识的参数：${unknown.join(', ')}；允许：${allowed.join(', ')}（尚未联网）`);
  }
}

function optionalText(args: Obj, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if (text.length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  if (/[\u0000-\u001F\u007F]/.test(text)) {
    throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未联网）`);
  }
  return text;
}

function integerArg(args: Obj, key: string, minimum: number, maximum: number, fallback: number): number {
  const value = args[key] === undefined ? fallback : args[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 ${minimum}–${maximum} 的整数（尚未联网）`);
  }
  return value;
}

function booleanArg(args: Obj, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new InvalidArgumentError(`参数 ${key} 必须是布尔值（尚未联网）`);
  return value;
}

// ── XML / TSV 解析 ──────────────────────────────────────────────────────

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

function assertBucketXml(xml: string, url: string): void {
  if (!/^\s*(?:<\?xml[^>]*>\s*)?<ListBucketResult\b/i.test(xml)) {
    const head = xml.replace(/\s+/g, ' ').slice(0, 120);
    throw new UpstreamShapeError(
      `响应不是 GCS 桶列表 XML（开头：${head}）；可能是 WAF/HTML 拦截页或端点改版`,
      { url },
    );
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  if (truncated) {
    throw new UpstreamShapeError(
      'GCS 桶列表 IsTruncated=true：本次列表不完整，不能据此判断有没有某个 database / 文件',
      { url },
    );
  }
}

export interface ReleaseInfo {
  readonly release: string;
  readonly releaseCount: number;
}

/** 从桶根列表挑 PMN 编号最大的 release。按编号挑，不按字符串/时间排序。 */
export function parseRootListing(xml: string, url: string): ReleaseInfo {
  assertBucketXml(xml, url);
  const releases: Array<{ name: string; ordinal: number }> = [];
  const re = /<CommonPrefixes>\s*<Prefix>([\s\S]*?)<\/Prefix>\s*<\/CommonPrefixes>/gi;
  for (const match of xml.matchAll(re)) {
    const prefix = decodeXml((match[1] ?? '').trim());
    const sub = /^pmn\/Pathways\/Data_dumps\/(PMN([\d.]+)_[A-Za-z]+\d{4})\/$/.exec(prefix);
    if (!sub) continue;
    const ordinal = Number(sub[2]);
    if (!Number.isFinite(ordinal)) continue;
    releases.push({ name: sub[1] as string, ordinal });
  }
  if (releases.length === 0) {
    throw new UpstreamShapeError(
      '桶根列表里没有 pmn/Pathways/Data_dumps/PMN<n>_<Month><Year>/ 形式的 release 前缀',
      { url },
    );
  }
  releases.sort((a, b) => b.ordinal - a.ordinal || a.name.localeCompare(b.name));
  const top = releases[0];
  if (!top) throw new UpstreamShapeError('release 排序后为空', { url });
  const tied = releases.filter((item) => item.ordinal === top.ordinal);
  if (tied.length > 1) {
    throw new UpstreamShapeError(
      `PMN 编号 ${top.ordinal} 对应多个 release 目录（${tied.map((item) => item.name).join(' / ')}），无法唯一确定当前版本`,
      { url },
    );
  }
  return { release: top.name, releaseCount: releases.length };
}

export function pathwaysListingUrl(release: string): string {
  return `${BASE}/?prefix=${RELEASE_PREFIX}${release}/pathways/`;
}

export function pathwayFileUrl(key: string): string {
  return `${BASE}/${key}`;
}

export interface DatabaseFile {
  readonly id: string;
  readonly key: string;
  readonly size: number;
  readonly fileDate: string;
  readonly lastModified: string;
}

/** 解析某 release 的 `pathways/` 目录；只收 `*_pathways.<8位日期>` 文件。 */
export function parsePathwaysListing(xml: string, release: string, url: string): DatabaseFile[] {
  assertBucketXml(xml, url);
  const expectedPrefix = `${RELEASE_PREFIX}${release}/pathways/`;
  const prefixMatch = /<Prefix>([\s\S]*?)<\/Prefix>/i.exec(xml);
  if (!prefixMatch || decodeXml(prefixMatch[1]?.trim() ?? '') !== expectedPrefix) {
    throw new UpstreamShapeError(
      `桶列表 Prefix 不是 ${expectedPrefix}（收到 ${prefixMatch ? decodeXml(prefixMatch[1]?.trim() ?? '') : '缺失'}）`,
      { url },
    );
  }
  const pattern = new RegExp(
    `^pmn/Pathways/Data_dumps/${release.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pathways/([A-Za-z0-9_-]+)_pathways\\.(\\d{8})$`,
  );
  const databases: DatabaseFile[] = [];
  const seen = new Set<string>();
  const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/gi;
  for (const block of xml.matchAll(contentsRe)) {
    const body = block[1] ?? '';
    const keyRaw = /<Key>([\s\S]*?)<\/Key>/i.exec(body);
    const sizeRaw = /<Size>(\d+)<\/Size>/i.exec(body);
    const modifiedRaw = /<LastModified>([\s\S]*?)<\/LastModified>/i.exec(body);
    if (!keyRaw || !sizeRaw) {
      throw new UpstreamShapeError('Contents 缺 Key 或 Size', { url });
    }
    const key = decodeXml((keyRaw[1] ?? '').trim());
    const size = Number(sizeRaw[1]);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new UpstreamShapeError(`文件 ${key} 的 Size 不是非负安全整数`, { url });
    }
    const match = pattern.exec(key);
    if (!match) continue;
    const id = (match[1] as string).toLowerCase();
    if (seen.has(id)) {
      throw new UpstreamShapeError(`同一 database id ${id} 在目录里出现多次`, { url });
    }
    seen.add(id);
    databases.push({
      id,
      key,
      size,
      fileDate: match[2] as string,
      lastModified: decodeXml((modifiedRaw?.[1] ?? '').trim()),
    });
  }
  if (databases.length === 0) {
    throw new UpstreamShapeError(
      `release ${release} 的 pathways/ 目录里没有 *_pathways.<yyyymmdd> 文件；不能当作“该 release 没有数据”`,
      { url },
    );
  }
  databases.sort((a, b) => a.id.localeCompare(b.id));
  return databases;
}

export interface PathwaySummary {
  readonly id: string;
  readonly name: string;
  readonly rows: number;
  readonly reactions: number;
  readonly ecs: number;
  readonly proteins: number;
  readonly genes: number;
}

export interface PathwayTable {
  readonly pathways: PathwaySummary[];
  readonly rowCount: number;
}

function splitTsvLine(line: string): string[] {
  return line.split('\t');
}

/** 严格解析 8 列 pathway TSV；表头/列数/关键字段不符一律抛，不降级成空表。 */
export function parsePathwaysTsv(text: string, url: string): PathwayTable {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd();
  if (!normalized) throw new UpstreamShapeError('PlantCyc pathways 文件为空（0 字节或只有空白）', { url });
  const lines = normalized.split('\n');
  const header = splitTsvLine(lines[0] ?? '');
  if (header.length !== PATHWAY_HEADER.length || header.some((name, index) => name !== PATHWAY_HEADER[index])) {
    throw new UpstreamShapeError(
      `pathways 表头不是约定的 8 列（收到 ${header.join('|').slice(0, 140)}）`,
      { url },
    );
  }

  interface Bucket { id: string; name: string; rows: number; reactions: Set<string>; ecs: Set<string>; proteins: Set<string>; genes: Set<string> }
  const buckets = new Map<string, Bucket>();
  let rowCount = 0;
  for (const [index, line] of lines.entries()) {
    if (index === 0) continue;
    if (line === '') {
      throw new UpstreamShapeError(`pathways 第 ${index + 1} 行是空行（文件可能被截断或重排）`, { url });
    }
    const fields = splitTsvLine(line);
    if (fields.length !== PATHWAY_HEADER.length) {
      throw new UpstreamShapeError(`pathways 第 ${index + 1} 行不是 8 列`, { url });
    }
    const id = (fields[0] ?? '').trim();
    const name = (fields[1] ?? '').trim();
    if (!id || !name) {
      throw new UpstreamShapeError(`pathways 第 ${index + 1} 行缺 pathway id 或名称`, { url });
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) {
      throw new UpstreamShapeError(`pathways 第 ${index + 1} 行的 pathway id 含意外字符：${id.slice(0, 60)}`, { url });
    }
    const reaction = (fields[2] ?? '').trim();
    const ec = (fields[3] ?? '').trim();
    const protein = (fields[4] ?? '').trim();
    const gene = (fields[6] ?? '').trim();
    const bucket = buckets.get(id);
    if (bucket) {
      bucket.rows += 1;
    } else {
      buckets.set(id, {
        id,
        name,
        rows: 1,
        reactions: new Set<string>(),
        ecs: new Set<string>(),
        proteins: new Set<string>(),
        genes: new Set<string>(),
      });
    }
    const target = buckets.get(id)!;
    if (reaction && reaction !== 'NIL') target.reactions.add(reaction);
    if (ec && ec !== 'NIL') target.ecs.add(ec);
    if (protein && protein !== 'NIL') target.proteins.add(protein);
    if (gene && gene !== 'NIL') target.genes.add(gene);
    rowCount += 1;
  }
  if (rowCount === 0) throw new UpstreamShapeError('PlantCyc pathways 文件只有表头、没有数据行', { url });
  const pathways = [...buckets.values()].map((bucket) => ({
    id: bucket.id,
    name: bucket.name,
    rows: bucket.rows,
    reactions: bucket.reactions.size,
    ecs: bucket.ecs.size,
    proteins: bucket.proteins.size,
    genes: bucket.genes.size,
  }));
  return { pathways, rowCount };
}

// ── 文件缓存 ────────────────────────────────────────────────────────────

interface CachedUpstream {
  readonly status: number;
  readonly contentType?: string;
  readonly fetchedAt: string;
  readonly bodyBytes: number;
  readonly sha256: string;
}

interface FileCacheManifest {
  version: 1;
  source: string;
  release: string;
  database: string;
  url: string;
  format: 'tsv';
  columns: readonly string[];
  license: string;
  citation: string;
  upstream: CachedUpstream;
}

export interface LoadedFile {
  readonly res: HttpResult;
  readonly prepared: PreparedRequest;
  readonly text: string;
  readonly cache: 'hit' | 'download';
  readonly filePath: string;
  readonly manifestPath: string;
  readonly sha256: string;
}

function cacheRoot(override?: string): string {
  if (override) return override;
  const configured = process.env.PLANTOMICS_CACHE_DIR?.trim();
  const base = configured
    || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'plantcyc');
}

function writeAtomically(target: string, content: string): void {
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, content, 'utf8');
  renameSync(temporary, target);
}

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function readCache(
  filePath: string,
  manifestPath: string,
  url: string,
  file: DatabaseFile,
  release: string,
): LoadedFile | null {
  if (!existsSync(filePath) || !existsSync(manifestPath)) return null;
  let cached: FileCacheManifest;
  try {
    cached = JSON.parse(readFileSync(manifestPath, 'utf8')) as FileCacheManifest;
  } catch {
    return null;
  }
  if (cached.source !== manifest.id || cached.release !== release || cached.database !== file.id || cached.url !== url) {
    return null;
  }
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const bytes = utf8Bytes(text);
  const actual = sha256Of(text);
  if (bytes !== cached.upstream.bodyBytes || actual !== cached.upstream.sha256) return null;
  if (bytes !== file.size) return null;
  const res: HttpResult = {
    data: text,
    url,
    status: cached.upstream.status,
    durationMs: 0,
    attempts: 1,
    ...(cached.upstream.contentType === undefined ? {} : { contentType: cached.upstream.contentType }),
    bodyKind: 'text',
    bodyBytes: bytes,
    dataState: 'DATA',
  };
  return { res, prepared: prepareRequest({ url, sourceName: manifest.displayName }), text, cache: 'hit', filePath, manifestPath, sha256: actual };
}

function writeCache(
  filePath: string,
  manifestPath: string,
  text: string,
  res: HttpResult,
  meta: { release: string; database: string; url: string },
): string {
  const sha256 = sha256Of(text);
  const entry: FileCacheManifest = {
    version: 1,
    source: manifest.id,
    release: meta.release,
    database: meta.database,
    url: meta.url,
    format: 'tsv',
    columns: PATHWAY_HEADER,
    license: LICENSE_NOTE,
    citation: CITATION,
    upstream: {
      status: res.status,
      ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
      fetchedAt: new Date().toISOString(),
      bodyBytes: utf8Bytes(text),
      sha256,
    },
  };
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeAtomically(filePath, text);
  writeAtomically(manifestPath, `${JSON.stringify(entry, null, 2)}\n`);
  return sha256;
}

// ── 网络 ────────────────────────────────────────────────────────────────

interface TextCall {
  readonly text: string;
  readonly res: HttpResult;
  readonly prepared: PreparedRequest;
}

async function getText(
  ctx: ToolContext,
  url: string,
  options: { timeoutMs?: number; maxTotalMs?: number; retries?: number } = {},
): Promise<TextCall> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, {
    expectText: true,
    timeoutMs: options.timeoutMs ?? 45_000,
    maxTotalMs: options.maxTotalMs ?? 90_000,
    retries: options.retries ?? 1,
  });
  if (res.status !== 200) {
    throw new UpstreamError(`PlantCyc/PMN 返回 HTTP ${res.status}，不能当作“没有数据”`, {
      url, request: prepared.request, status: res.status,
    });
  }
  const text = typeof res.data === 'string' ? res.data : '';
  if (!text.trim()) {
    throw new UpstreamError(
      `上游 HTTP ${res.status} 但正文为空；这不能当作“没有数据”（可能是代理 / 改版 / 传输中断）`,
      { url, request: prepared.request, status: res.status, dataState: 'AMBIGUOUS_NO_DATA' },
    );
  }
  return { text, res, prepared };
}

async function loadListing(ctx: ToolContext, release: string): Promise<{ files: DatabaseFile[]; call: TextCall }> {
  const url = pathwaysListingUrl(release);
  const call = await getText(ctx, url, { timeoutMs: 45_000, maxTotalMs: 90_000 });
  return { files: parsePathwaysListing(call.text, release, url), call };
}

async function currentRelease(ctx: ToolContext): Promise<{ release: string; releaseCount: number; call: TextCall }> {
  const call = await getText(ctx, ROOT_LIST_URL, { timeoutMs: 30_000, maxTotalMs: 60_000 });
  const info = parseRootListing(call.text, ROOT_LIST_URL);
  return { ...info, call };
}

function resolveDatabase(raw: unknown, files: readonly DatabaseFile[]): DatabaseFile {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 database 必须是非空字符串（如 aracyc / oryzacyc / 拟南芥；尚未联网前先声明）');
  }
  const input = raw.trim().toLowerCase();
  if (input.length > 80) throw new InvalidArgumentError('参数 database 超过 80 字符（尚未联网）');
  let id = input;
  for (const [canonical, aliases] of Object.entries(CORE_DATABASES)) {
    if (aliases.includes(input)) id = canonical;
  }
  const hit = files.find((file) => file.id === id);
  if (hit) return hit;
  const core = Object.entries(CORE_LABEL).map(([key, label]) => `${key}（${label}）`).join(' / ');
  throw new InvalidArgumentError(
    `database「${raw}」不在当前 release 的 pathways 目录里（共 ${files.length} 个）。`
      + `常用：${core}；其它 database id 请先调用 plantcyc_databases 查看（本次只读了目录，尚未请求该 database 的通路文件）`,
  );
}

function normalizePathwayId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 pathway_id 必须是非空字符串（如 PWY-6554；尚未联网）');
  }
  const id = raw.trim();
  if (id.length > 80) throw new InvalidArgumentError('参数 pathway_id 超过 80 字符（尚未联网）');
  if (!/^[A-Za-z0-9_.-]+$/.test(id)) {
    throw new InvalidArgumentError('参数 pathway_id 只接受字母、数字、下划线、点、连字符（尚未联网）');
  }
  return id;
}

async function loadDatabaseFile(
  ctx: ToolContext,
  file: DatabaseFile,
  release: string,
  refresh: boolean,
  root: string,
): Promise<LoadedFile> {
  const url = pathwayFileUrl(file.key);
  const filePath = path.join(root, release, path.basename(file.key));
  const manifestPath = `${filePath}.manifest.json`;
  if (!refresh) {
    const cached = readCache(filePath, manifestPath, url, file, release);
    if (cached) return cached;
  }
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, {
    expectText: true,
    timeoutMs: 60_000,
    maxTotalMs: 120_000,
    retries: 1,
  });
  if (res.status !== 200) {
    throw new UpstreamError(`PlantCyc/PMN 的 pathways 文件返回 HTTP ${res.status}，不能当作“这个 database 没有通路”`, {
      url, request: prepared.request, status: res.status,
    });
  }
  const text = typeof res.data === 'string' ? res.data : '';
  if (!text.trim()) {
    throw new UpstreamError(
      `上游 HTTP ${res.status} 但 pathways 文件正文为空；不能当作“这个 database 没有通路”`,
      { url, request: prepared.request, status: res.status, dataState: 'AMBIGUOUS_NO_DATA' },
    );
  }
  const bytes = utf8Bytes(text);
  if (bytes !== file.size) {
    throw new UpstreamShapeError(
      `下载字节数 ${bytes} 与目录登记的 ${file.size} 不符（文件可能被截断或上游已更新）；`
        + '不把不完整文件当完整数据，也不写入缓存',
      { url },
    );
  }
  const sha256 = writeCache(filePath, manifestPath, text, res, { release, database: file.id, url });
  return { res, prepared, text, cache: 'download', filePath, manifestPath, sha256 };
}

// ── 输出辅助 ────────────────────────────────────────────────────────────

function bytesLabel(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/**
 * sha256 的正文写法：短 ID 只用于人眼扫读，**同一行必须给完整 64 位**。
 * 2026-11-25 契约单：此前正文只给前 16 位再补「…」，读者以为那就是完整值；
 * 完整值只在 raw/structuredContent，模型拿不到，回答里就会少 manifest.sha256。
 */
function sha256Label(sha256: string): string {
  return `sha256=${sha256.slice(0, 12)}…（完整 64 位：${sha256}）`;
}

function fit(render: (shown: number) => string, maximum: number): { body: string; shown: number } {
  let shown = maximum;
  while (shown > 0 && utf8Bytes(render(shown)) > MAX_BODY_BYTES) shown -= 1;
  return { body: render(shown), shown };
}

function databaseLabel(id: string): string {
  const zh = CORE_LABEL[id];
  return zh ? `${id}（${zh}）` : id;
}

const CACHE_EXTRA = '首次查询按 database 下载 tab 文件并落盘缓存（manifest 写入 URL / HTTP / 字节 / sha256 / 许可），'
  + '后续命中缓存；只做查询级，不提供整库注册包或全部 database 的批量下载';

// ── 工具：createPlantcycTools ──────────────────────────────────────────

export interface PlantcycToolOptions {
  /** 缓存根；测试注入临时目录，生产默认 `$XDG_CACHE_HOME/plantomics/plantcyc`。 */
  cacheRoot?: string;
}

export function createPlantcycTools(options: PlantcycToolOptions = {}): ToolDefinition[] {
  const root = cacheRoot(options.cacheRoot);

  const databasesTool: ToolDefinition = {
    name: 'plantcyc_databases',
    description:
      '列出 PlantCyc / PMN 当前 release 里的 pathway database（物种/组装库）与文件大小、文件日期。'
      + '先用它找到 `database`（如 aracyc / oryzacyc / corncyc / wheatacyc），再查通路。'
      + '只读 PMN 文件服务的目录列表，不下载任何通路文件；不提供整库注册包下载。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '按 database id 子串过滤（如 arab / oryza / wheat）；不传列出全部',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 25,
          description: '本页最多返回几个 database（本地上限 100）',
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolResult> {
      only(args, ['query', 'limit']);
      const query = (optionalText(args, 'query', 80) ?? '').toLowerCase();
      const limit = integerArg(args, 'limit', 1, 100, 25);

      const current = await currentRelease(ctx);
      const listing = await loadListing(ctx, current.release);
      const matched = listing.files.filter((file) => !query || file.id.includes(query));
      const render = (shown: number) => {
        const rows = matched.slice(0, shown).map((file) => [
          databaseLabel(file.id),
          file.fileDate,
          bytesLabel(file.size),
        ]);
        const table = rows.length > 0
          ? `\n${renderTable(['database', '文件日期', '大小'], rows, { maxRows: rows.length, maxCell: 48 })}`
          : '';
        return `PlantCyc/PMN 当前 release：${current.release}（目录共 ${listing.files.length} 个 database）；`
          + `本次匹配 ${matched.length} 个。常用：aracyc（拟南芥）/ oryzacyc（水稻）/ corncyc（玉米）/ wheatacyc（小麦）\n${table}`;
      };
      const { body, shown } = fit(render, Math.min(matched.length, limit));
      return finishResult({
        body,
        res: listing.call.res,
        prepared: listing.call.prepared,
        sourceId: manifest.id,
        extra: `${LICENSE_NOTE}；release=${current.release}；${CACHE_EXTRA}`,
        raw: {
          release: current.release,
          release_count: current.releaseCount,
          total_databases: listing.files.length,
          matched: matched.length,
          shown,
          databases: matched.slice(0, 200).map((file) => ({
            id: file.id,
            file_date: file.fileDate,
            bytes: file.size,
            path: file.key,
          })),
        },
        structured: {
          release: current.release,
          total_databases: listing.files.length,
          matched: matched.length,
          shown,
          databases: matched.slice(0, 200),
        },
      });
    },
  };

  const searchTool: ToolDefinition = {
    name: 'plantcyc_pathways',
    description:
      '在某个 PlantCyc / PMN database 里检索代谢通路（按 pathway 名或 ID 关键词），返回通路 ID、名称、'
      + '反应数/EC 数/蛋白数/基因数。database 先用 plantcyc_databases 查；首次查询会下载该 database 的 '
      + 'tab 分隔 pathways 文件并缓存（目录登记最大 14.9 MB），不是整库注册包。'
      + '计数按 distinct reaction/EC/protein/gene 聚合，NIL 不计入，也不等于“该物种没有基因”。',
    parameters: {
      type: 'object',
      properties: {
        database: {
          type: 'string',
          description: 'database id（aracyc / oryzacyc / corncyc / wheatacyc …），也接受这四物种的拉丁名/中文名',
        },
        query: {
          type: 'string',
          description: '关键词（大小写不敏感，匹配 pathway 名称或 ID）；不传则按 ID 列出前 limit 条',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 10,
          description: '本页最多返回几条通路（本地上限 50）',
        },
        refresh: {
          type: 'boolean',
          default: false,
          description: 'true = 忽略本地缓存，重新下载该 database 的 pathways 文件',
        },
      },
      required: ['database'],
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolResult> {
      only(args, ['database', 'query', 'limit', 'refresh']);
      const query = (optionalText(args, 'query', 120) ?? '').toLowerCase();
      const limit = integerArg(args, 'limit', 1, 50, 10);
      const refresh = booleanArg(args, 'refresh', false);

      const current = await currentRelease(ctx);
      const listing = await loadListing(ctx, current.release);
      const file = resolveDatabase(args.database, listing.files);
      const loaded = await loadDatabaseFile(ctx, file, current.release, refresh, root);
      const table = parsePathwaysTsv(loaded.text, loaded.prepared.url);

      const matched = !query
        ? [...table.pathways].sort((a, b) => a.id.localeCompare(b.id))
        : table.pathways.filter((pathway) => pathway.name.toLowerCase().includes(query)
          || pathway.id.toLowerCase().includes(query));
      const rank = (pathway: PathwaySummary): number => {
        if (!query) return 0;
        const id = pathway.id.toLowerCase();
        const name = pathway.name.toLowerCase();
        if (id === query) return 0;
        if (id.startsWith(query)) return 1;
        if (name.startsWith(query)) return 2;
        return 3;
      };
      matched.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));

      const render = (shown: number) => {
        const rows = matched.slice(0, shown).map((pathway) => [
          pathway.id,
          pathway.name,
          pathway.reactions,
          pathway.genes,
        ]);
        const tableText = rows.length > 0
          ? `\n${renderTable(['pathway', '名称', '反应数', '基因数'], rows, { maxRows: rows.length, maxCell: 42 })}`
          : '';
        const shownNote = rows.length < matched.length
          ? `本次展示 ${rows.length} 条（共命中 ${matched.length} 条；余下用 limit 调大，本工具无 offset——本地全表一次读入）`
          : `本次展示 ${rows.length} 条（= 命中数）`;
        return `PlantCyc ${databaseLabel(file.id)} / ${current.release}：文件里共 ${table.pathways.length} 条通路、`
          + `${table.rowCount} 行；关键词「${query || '（无）'}」命中 ${matched.length} 条；${shownNote}。`
          + `${tableText}\n文件：${loaded.filePath}（${bytesLabel(file.size)}，${sha256Label(loaded.sha256)}）`;
      };
      const { body, shown } = fit(render, Math.min(matched.length, limit));
      return finishResult({
        body,
        res: loaded.res,
        prepared: loaded.prepared,
        sourceId: manifest.id,
        extra: `${LICENSE_NOTE}；release=${current.release}；${CACHE_EXTRA}；本次${loaded.cache === 'hit' ? '命中缓存' : '下载并缓存'}`,
        raw: {
          release: current.release,
          database: file.id,
          file: loaded.filePath,
          cache: loaded.cache,
          sha256: loaded.sha256,
          bytes: file.size,
          total_pathways: table.pathways.length,
          matched: matched.length,
          shown,
          pathways: matched.slice(0, 200),
        },
        structured: {
          release: current.release,
          database: file.id,
          file: loaded.filePath,
          sha256: loaded.sha256,
          bytes: file.size,
          total_pathways: table.pathways.length,
          matched: matched.length,
          shown,
          pathways: matched.slice(0, 200),
        },
      });
    },
  };

  const pathwayTool: ToolDefinition = {
    name: 'plantcyc_pathway',
    description:
      '取 PlantCyc / PMN 单个代谢通路的明细：通路 ID/名称、去重后的反应/EC/蛋白/基因计数，以及 '
      + '(reaction-id, EC, protein-id, protein-name, gene-id, gene-name) 行。'
      + '**不是**化合物表、不是表达量、不是 KEGG/Plant Reactome 的编号；pathway ID 是 Pathway Tools frame ID。'
      + 'database 先用 plantcyc_databases 查；文件按需缓存，不下载整库注册包。',
    parameters: {
      type: 'object',
      properties: {
        database: {
          type: 'string',
          description: 'database id（aracyc / oryzacyc / corncyc / wheatacyc …），也接受这四物种的拉丁名/中文名',
        },
        pathway_id: {
          type: 'string',
          description: 'Pathway Tools 的 pathway ID（如 PWY-6554 / PWYQT-1）',
        },
        max_rows: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: 40,
          description: '正文最多列多少行反应-蛋白-基因记录（本地上限 200；完整行在 structuredContent）',
        },
        refresh: {
          type: 'boolean',
          default: false,
          description: 'true = 忽略本地缓存，重新下载该 database 的 pathways 文件',
        },
      },
      required: ['database', 'pathway_id'],
      additionalProperties: false,
    },
    async run(args, ctx): Promise<ToolResult> {
      only(args, ['database', 'pathway_id', 'max_rows', 'refresh']);
      const pathwayId = normalizePathwayId(args.pathway_id);
      const maxRows = integerArg(args, 'max_rows', 1, 200, 40);
      const refresh = booleanArg(args, 'refresh', false);

      const current = await currentRelease(ctx);
      const listing = await loadListing(ctx, current.release);
      const file = resolveDatabase(args.database, listing.files);
      const loaded = await loadDatabaseFile(ctx, file, current.release, refresh, root);

      // 明细行需要保留原字段，重新按 pathway 分桶，不用聚合后的摘要。
      const normalized = loaded.text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd();
      const lines = normalized.split('\n');
      const found: string[][] = [];
      for (const [index, line] of lines.entries()) {
        if (index === 0 || line === '') continue;
        const fields = line.split('\t');
        if (fields.length !== PATHWAY_HEADER.length) {
          throw new UpstreamShapeError(`pathways 第 ${index + 1} 行不是 8 列`, { url: loaded.prepared.url });
        }
        if ((fields[0] ?? '').trim().toUpperCase() === pathwayId.toUpperCase()) found.push(fields);
      }

      if (found.length === 0) {
        const body = `PlantCyc ${databaseLabel(file.id)} / ${current.release}：本次使用的 ${pathwayId} 不在该 database 的 `
          + `pathways 文件里（文件是完整的 ${file.key}，共 ${lines.length - 1} 行）。`
          + '这不等于该 pathway 在别处也不存在；ID 可能属于另一个 database，或该通路没有可列的酶-基因行。';
        const evidence = {
          state: 'NO_DATA_CONFIRMED' as const,
          url: loaded.prepared.url,
          status: loaded.res.status,
          bodyBytes: loaded.res.bodyBytes ?? utf8Bytes(loaded.text),
          ...(loaded.res.dataStateEvidence?.bodySha256 === undefined ? {} : { bodySha256: loaded.res.dataStateEvidence.bodySha256 }),
          shape: 'records' as const,
          sentinel: `pathway_id ${pathwayId} absent from complete ${file.id} pathways file`,
        };
        return finishResult({
          body,
          res: { ...loaded.res, dataState: 'NO_DATA_CONFIRMED', dataStateEvidence: evidence },
          prepared: loaded.prepared,
          sourceId: manifest.id,
          extra: `${LICENSE_NOTE}；release=${current.release}；文件完整下载后本地检索，未命中也带完整数据状态`,
          raw: { release: current.release, database: file.id, pathway_id: pathwayId, found: false },
        });
      }

      const first = found[0] as string[];
      const canonicalId = (first[0] ?? pathwayId).trim();
      const reactions = new Set<string>();
      const ecs = new Set<string>();
      const proteins = new Set<string>();
      const genes = new Set<string>();
      for (const row of found) {
        const reaction = (row[2] ?? '').trim();
        const ec = (row[3] ?? '').trim();
        const protein = (row[4] ?? '').trim();
        const gene = (row[6] ?? '').trim();
        if (reaction && reaction !== 'NIL') reactions.add(reaction);
        if (ec && ec !== 'NIL') ecs.add(ec);
        if (protein && protein !== 'NIL') proteins.add(protein);
        if (gene && gene !== 'NIL') genes.add(gene);
      }
      const renderRows = (row: string[]): string[] => [
        (row[2] ?? '').trim(),
        (row[3] ?? '').trim(),
        (row[4] ?? '').trim(),
        (row[6] ?? '').trim(),
        (row[7] ?? '').trim(),
      ];
      const render = (shown: number) => {
        const rows = found.slice(0, shown).map(renderRows);
        return `PlantCyc ${databaseLabel(file.id)} / ${current.release}：${canonicalId}（${(first[1] ?? '').trim()}）`
          + `共 ${found.length} 行；distinct 反应 ${reactions.size} / EC ${ecs.size} / 蛋白 ${proteins.size} / 基因 ${genes.size}。`
          + (rows.length > 0
            ? `\n${renderTable(['reaction', 'EC', 'protein', 'gene', 'gene-name'], rows, { maxRows: rows.length, maxCell: 32 })}`
            : '')
          + (found.length > rows.length ? `\n（表中仅列前 ${rows.length} 条，共 ${found.length} 条；完整行在 structuredContent）` : '')
          + `\n文件：${loaded.filePath}（${sha256Label(loaded.sha256)}）`;
      };
      const { body, shown } = fit(render, Math.min(found.length, maxRows));
      return finishResult({
        body,
        res: loaded.res,
        prepared: loaded.prepared,
        sourceId: manifest.id,
        extra: `${LICENSE_NOTE}；release=${current.release}；${CACHE_EXTRA}；本次${loaded.cache === 'hit' ? '命中缓存' : '下载并缓存'}`,
        raw: {
          release: current.release,
          database: file.id,
          pathway_id: canonicalId,
          name: (first[1] ?? '').trim(),
          rows: found.length,
          shown,
          reactions: reactions.size,
          ecs: ecs.size,
          proteins: proteins.size,
          genes: genes.size,
          cache: loaded.cache,
          file: loaded.filePath,
          sha256: loaded.sha256,
        },
        structured: {
          release: current.release,
          database: file.id,
          pathway_id: canonicalId,
          name: (first[1] ?? '').trim(),
          counts: {
            rows: found.length,
            reactions: reactions.size,
            ecs: ecs.size,
            proteins: proteins.size,
            genes: genes.size,
          },
          rows: found.map((row) => ({
            reaction_id: (row[2] ?? '').trim(),
            ec: (row[3] ?? '').trim(),
            protein_id: (row[4] ?? '').trim(),
            protein_name: (row[5] ?? '').trim(),
            gene_id: (row[6] ?? '').trim(),
            gene_name: (row[7] ?? '').trim(),
          })),
          cache: loaded.cache,
          file: loaded.filePath,
          sha256: loaded.sha256,
        },
      });
    },
  };

  return [databasesTool, searchTool, pathwayTool];
}

export const tools: ToolDefinition[] = createPlantcycTools();
