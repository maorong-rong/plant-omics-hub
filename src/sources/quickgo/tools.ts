/**
 * QuickGO 三个出口：按基因产物/物种查注释、单 GO term 本体、按 GO term + 物种列基因产物。
 *
 * 上游事实（2026-11-23 本机匿名直连，证据见 fixtures/README.md 与 docs/quickgo-probe-2026-11-23/）：
 *   - /annotation/search?taxonId=3702&limit=2          200 / 1,037 B（QGO3-01）
 *   - /annotation/search?taxonId=3702&limit=1          200 / 560 B（QGO2-01）
 *   - /annotation/search?taxonId=4565&limit=2          200 / 1,095 B（小麦）
 *   - /annotation/search?taxonId=4577&limit=2          200 / 1,416 B（玉米）
 *   - /annotation/search?geneProductId=Q10MG9&limit=5  200 / 3,066 B（水稻 PHYB；taxonId 39947）
 *   - /annotation/search?goId=GO:0003677&taxonId=3702&limit=100 200 / 51,952 B（7,897 条 / 79 页）
 *   - /ontology/go/terms/GO:0003677                    200 / 1,407 B
 *   - /ontology/go/terms/GO:0003677/complete           200 / 20,180 B
 *   - /ontology/go/terms/graph?startIds=…             200 / 449 B（直接父级边）
 *   - /ontology/go/about                               200 / 122 B（GO release 2026-11-21）
 *
 * 口径（与此前的变更的「写死」一致）：
 *   - 注释 ≠ 富集：本文件只读注释，不做超几何/BH/背景集或 p 值；
 *   - evidence code 原样保留并分列实验/电子推断/其它计算/作者声明，IEA 绝不写成实验证据；
 *   - qualifier 原样保留（enables / involved_in / located_in / contributes_to / NOT …）；
 *   - aspect 三类分列；geneProductId 用 UniProt accession，不做隐式跨库映射。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, truncateToBytes, utf8Bytes } from '../../core/format.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest, withRequestEvidence } from '../../core/request.js';
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const TOOL_VERSION = '1.0.0';
const LICENSE = 'CC BY 4.0（署名：GO Consortium / EMBL-EBI QuickGO；标注 GO release + 访问日期）';
const CITATION = 'Ashburner et al. (2000) Nat Genet 25:25-29, doi:10.1038/75556；'
  + 'The Gene Ontology Consortium (2026) Nucleic Acids Res, doi:10.1093/nar/gkaf1292';
const MAX_LIMIT = 100;
const MAX_ROWS_SHOWN = 20;
const MAX_GENES_SHOWN = 18;
const MAX_TERM_CHILDREN = 10;

const ASPECT_SHORT: Readonly<Record<string, string>> = {
  biological_process: 'BP',
  molecular_function: 'MF',
  cellular_component: 'CC',
};
const ASPECT_ROOT: Readonly<Record<string, string>> = {
  biological_process: 'GO:0008150',
  molecular_function: 'GO:0003674',
  cellular_component: 'GO:0005575',
};

/** 实验类证据码（GO evidence code，2026-11-23 口径；不含计算推断）。 */
const EXPERIMENTAL_CODES = new Set(['EXP', 'IDA', 'IPI', 'IMP', 'IGI', 'IEP', 'HDA', 'HMP', 'HEP']);
/** 电子推断单独一类，不和任何实验码合并。 */
const IEA_CODE = 'IEA';
/** 其它计算推断（不是实验）。 */
const COMPUTATIONAL_CODES = new Set(['ISS', 'ISO', 'ISA', 'ISM', 'IGC', 'RCA', 'IBA']);
/** 作者/策展声明。 */
const AUTHOR_CODES = new Set(['TAS', 'NAS', 'IC', 'ND']);

type EvidenceClass = 'experimental' | 'iea' | 'computational' | 'author' | 'unknown';

function evidenceClass(code: string): EvidenceClass {
  if (EXPERIMENTAL_CODES.has(code)) return 'experimental';
  if (code === IEA_CODE) return 'iea';
  if (COMPUTATIONAL_CODES.has(code)) return 'computational';
  if (AUTHOR_CODES.has(code)) return 'author';
  return 'unknown';
}

const stringSchema = (description: string): JsonSchema => ({ type: 'string', description });
const integerSchema = (description: string, minimum: number, maximum: number, fallback: number): JsonSchema => ({
  type: 'integer', minimum, maximum, default: fallback, description,
});

// ── 严格取值 ────────────────────────────────────────────────────────────

function fail(url: string, message: string): never {
  throw new UpstreamShapeError(message, { url });
}

function obj(value: unknown, url: string, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(url, `${what}不是对象`);
  return value as Obj;
}

function arrayOf(value: unknown, url: string, what: string): unknown[] {
  if (!Array.isArray(value)) fail(url, `${what}不是数组`);
  return value;
}

function text(value: unknown, url: string, what: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(url, `${what}缺失或不是非空字符串`);
  return value.trim();
}

function goTermId(value: unknown, url: string, what: string): string {
  const id = text(value, url, what);
  if (!/^GO:\d{7}$/.test(id)) fail(url, `${what} 不是 GO:xxxxxxx：${id}`);
  return id;
}

function optText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function numberField(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(url, `${what}不是有限数字`);
  return value;
}

function countLike(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d{1,9}$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** 上游文本进入正文前只做长度裁剪；不改写、不翻译。 */
function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return truncateToBytes(flat, max).text + (utf8Bytes(flat) > max ? '…' : '');
}

// ── 请求 ────────────────────────────────────────────────────────────────

function preparedFor(url: string) {
  return prepareRequest({ url, sourceName: manifest.displayName });
}

/**
 * 统一取 JSON。
 *
 * QuickGO 没有「有文档的 not-found 哨兵」：无效 GO id 实测是 200 + 空 results，
 * 未登记路由是 404（HTML 或 0 字节）。因此 400/404 都只能按 AMBIGUOUS_NO_DATA 处理，
 * 文案由本地生成，不拼上游 messages（注入面）。
 */
async function getJson(
  ctx: ToolContext,
  url: string,
  options: { timeoutMs?: number; maxTotalMs?: number; retries?: number } = {},
): Promise<{ res: HttpResult; prepared: ReturnType<typeof preparedFor> }> {
  const prepared = preparedFor(url);
  try {
    const res = await fetchPrepared(ctx, prepared, options);
    return { res, prepared };
  } catch (error) {
    if (error instanceof UpstreamError) {
      const status = error.meta.status;
      const message = status === 400
        ? 'QuickGO 拒绝了这个参数组合（HTTP 400）；上游 400 也可能来自路由/参数问题，不能据此判定“没有注释”'
        : status === 404
          ? 'QuickGO 返回 HTTP 404（未命中本源有文档的 not-found 哨兵）；不能据此判定“注释不存在”'
          : error.message;
      throw new UpstreamError(message, {
        ...error.meta,
        url: prepared.url,
        request: prepared.request,
      });
    }
    throw error;
  }
}

// ── 版本锚 ──────────────────────────────────────────────────────────────

interface VersionInfo {
  readonly label: string;
  readonly note?: string;
}

/**
 * GO release 从 `/ontology/go/about` 取（2026-11-23 实测 200 / 122 B）。
 * 注释/term 响应本身不带版本字段，所以每个工具都单独取一次；取不到就如实写「未取到」。
 */
async function fetchVersion(ctx: ToolContext): Promise<VersionInfo> {
  const url = `${API_BASE}/ontology/go/about`;
  try {
    const { res } = await getJson(ctx, url, { timeoutMs: 15_000, retries: 0 });
    const root = obj(res.data, url, 'go/about');
    const go = obj(root.go, url, 'go/about.go');
    const version = text(go.version, url, 'go.version');
    const timestamp = text(go.timestamp, url, 'go.timestamp');
    return {
      label: `GO release ${timestamp}（/ontology/go/about 200；version=${version}）`,
      note: `about.status=${res.status}`,
    };
  } catch (error) {
    const why = error instanceof UpstreamError ? error.message : '请求失败';
    return { label: 'GO release 未取到（响应未带版本）', note: `about 未取到：${why}` };
  }
}

function versionExtra(version: VersionInfo): string {
  return `${version.label}；许可 ${LICENSE}`;
}

// ── 落盘 ────────────────────────────────────────────────────────────────

function sha256(textValue: string): string {
  return createHash('sha256').update(textValue, 'utf8').digest('hex');
}

function cacheRoot(override?: string): string {
  if (override) return override;
  const configured = process.env.PLANTOMICS_CACHE_DIR?.trim();
  const base = configured || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'quickgo');
}

function writeCacheFile(directory: string, name: string, textValue: string): { file: string; bytes: number; sha256: string } {
  const file = path.join(directory, name);
  const partial = `${file}.part`;
  writeFileSync(partial, textValue, 'utf8');
  renameSync(partial, file);
  return { file, bytes: utf8Bytes(textValue), sha256: sha256(textValue) };
}

interface StoredFile {
  readonly name: string;
  readonly bytes: number;
  readonly sha256: string;
}

interface PersistInput {
  readonly files: ReadonlyArray<{ name: string; text: string }>;
  readonly meta: Obj;
}

function persist(directory: string, input: PersistInput): { directory: string; files: StoredFile[] } {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const files: StoredFile[] = [];
  for (const item of input.files) {
    const written = writeCacheFile(directory, item.name, item.text);
    files.push({ name: item.name, bytes: written.bytes, sha256: written.sha256 });
  }
  const manifestRecord = {
    schemaVersion: 1,
    source: manifest.id,
    license: LICENSE,
    citation: CITATION,
    ...input.meta,
    files,
  };
  const manifestText = `${JSON.stringify(manifestRecord, null, 2)}\n`;
  const manifestWritten = writeCacheFile(directory, 'manifest.json', manifestText);
  files.push({ name: 'manifest.json', bytes: manifestWritten.bytes, sha256: manifestWritten.sha256 });
  return { directory, files };
}

function fileSummary(files: readonly StoredFile[]): string {
  return files.map((file) => `${file.name} ${file.bytes} B sha256=${file.sha256.slice(0, 12)}…`).join('；');
}

// ── 参数 ────────────────────────────────────────────────────────────────

function only(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`收到未开放的参数：${unknown.join(', ')}（尚未联网）`);
  }
}

function stringArg(args: Obj, key: string, maxLength = 120): string {
  const raw = args[key];
  if (typeof raw !== 'string' || !raw.trim()) throw new InvalidArgumentError(`缺少必填参数 ${key}（尚未联网）`);
  const value = raw.trim();
  if (value.length > maxLength) throw new InvalidArgumentError(`参数 ${key} 过长（上限 ${maxLength} 字符，尚未联网）`);
  return value;
}

function optionalInt(args: Obj, key: string, fallback: number, min: number, max: number): number {
  const raw = args[key];
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new InvalidArgumentError(`参数 ${key} 须为 ${min}–${max} 的整数（尚未联网）`);
  }
  return raw;
}

function optionalString(args: Obj, key: string, maxLength: number): string | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new InvalidArgumentError(`参数 ${key} 须为字符串（尚未联网）`);
  const value = raw.trim();
  if (!value) return undefined;
  if (value.length > maxLength) throw new InvalidArgumentError(`参数 ${key} 过长（上限 ${maxLength} 字符，尚未联网）`);
  return value;
}

/** GO term id：固定 GO: + 7 位数字。 */
function goIdArg(value: string, key: string): string {
  const upper = value.toUpperCase();
  if (!/^GO:\d{7}$/.test(upper)) {
    throw new InvalidArgumentError(`参数 ${key} 须形如 GO:0003677（GO: + 7 位数字，尚未联网）`);
  }
  return upper;
}

/** UniProt accession（可带 UniProtKB: 前缀）：只做字符白名单，不做存在性/跨库映射。 */
function geneProductArg(args: Obj): string | undefined {
  const value = optionalString(args, 'geneProductId', 64);
  if (value === undefined) return undefined;
  if (/[\u0000-\u001f]/.test(value) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{1,63}$/.test(value)) {
    throw new InvalidArgumentError('参数 geneProductId 只接受 UniProt accession（可带 UniProtKB: 前缀；不含控制字符，尚未联网）');
  }
  return value;
}

function taxonArg(args: Obj): number | undefined {
  const raw = args.taxonId;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > 10_000_000) {
    throw new InvalidArgumentError('参数 taxonId 须为 1–10,000,000 的 NCBI taxid 整数（尚未联网）');
  }
  return raw;
}

// ── 注释信封 ────────────────────────────────────────────────────────────

interface AnnotationRow {
  readonly geneProductId: string;
  readonly goId: string;
  readonly evidence: string;
  readonly eco?: string;
  readonly aspect: string;
  readonly qualifier: string;
  readonly reference: string;
  readonly taxonId: string;
  readonly assignedBy: string;
  readonly symbol?: string;
  readonly date?: string;
}

interface AnnotationPage {
  readonly rows: AnnotationRow[];
  readonly hits: number;
  readonly totalPages: number;
  readonly current: number;
  readonly perPage: number;
}

function parseAnnotationRow(value: unknown, url: string): AnnotationRow {
  const record = obj(value, url, 'annotation/search.results 成员');
  const geneProductId = text(record.geneProductId, url, 'results.geneProductId');
  const goId = text(record.goId, url, 'results.goId');
  if (!/^GO:\d{7}$/.test(goId)) fail(url, `results.goId 不是 GO:xxxxxxx：${goId}`);
  const evidence = text(record.goEvidence, url, 'results.goEvidence');
  const aspect = text(record.goAspect, url, 'results.goAspect');
  const reference = text(record.reference, url, 'results.reference');
  const assignedBy = text(record.assignedBy, url, 'results.assignedBy');
  const taxonValue = record.taxonId;
  const taxonId = typeof taxonValue === 'number' && Number.isFinite(taxonValue)
    ? String(taxonValue)
    : typeof taxonValue === 'string' && /^\d{1,9}$/.test(taxonValue.trim())
      ? taxonValue.trim()
      : fail(url, 'results.taxonId 不是数字或数字字符串');
  return {
    geneProductId,
    goId,
    evidence,
    ...(optText(record.evidenceCode) === undefined ? {} : { eco: optText(record.evidenceCode) as string }),
    aspect,
    qualifier: optText(record.qualifier) ?? '',
    reference,
    taxonId,
    assignedBy,
    ...(optText(record.symbol) === undefined ? {} : { symbol: optText(record.symbol) as string }),
    ...(optText(record.date) === undefined ? {} : { date: optText(record.date) as string }),
  };
}

function parseAnnotationPage(data: unknown, url: string): AnnotationPage {
  const envelope = obj(data, url, 'annotation/search');
  const rowsRaw = arrayOf(envelope.results, url, 'annotation/search.results');
  const hits = numberField(envelope.numberOfHits, url, 'annotation/search.numberOfHits');
  const pageInfo = obj(envelope.pageInfo, url, 'annotation/search.pageInfo');
  return {
    rows: rowsRaw.map((row) => parseAnnotationRow(row, url)),
    hits,
    totalPages: numberField(pageInfo.total, url, 'pageInfo.total'),
    current: numberField(pageInfo.current, url, 'pageInfo.current'),
    perPage: numberField(pageInfo.resultsPerPage, url, 'pageInfo.resultsPerPage'),
  };
}

function countEvidence(rows: readonly AnnotationRow[]): Record<EvidenceClass, number> {
  const counts: Record<EvidenceClass, number> = {
    experimental: 0, iea: 0, computational: 0, author: 0, unknown: 0,
  };
  for (const row of rows) counts[evidenceClass(row.evidence)] += 1;
  return counts;
}

function countAspects(rows: readonly AnnotationRow[]): { BP: number; MF: number; CC: number; other: number } {
  const counts = { BP: 0, MF: 0, CC: 0, other: 0 };
  for (const row of rows) {
    if (row.aspect === 'biological_process') counts.BP += 1;
    else if (row.aspect === 'molecular_function') counts.MF += 1;
    else if (row.aspect === 'cellular_component') counts.CC += 1;
    else counts.other += 1;
  }
  return counts;
}

function evidenceCountText(rows: readonly AnnotationRow[]): string {
  const counts = countEvidence(rows);
  const unknown = [...new Set(rows.filter((row) => evidenceClass(row.evidence) === 'unknown').map((row) => row.evidence))];
  return [
    `实验 ${counts.experimental}`,
    `电子推断 IEA ${counts.iea}`,
    `其它计算 ${counts.computational}`,
    `作者/策展 ${counts.author}`,
    `未归类 ${counts.unknown}${unknown.length > 0 ? `（${unknown.slice(0, 4).join('/')}）` : ''}`,
  ].join('；');
}

function aspectCountText(counts: { BP: number; MF: number; CC: number; other: number }): string {
  return `MF ${counts.MF} / BP ${counts.BP} / CC ${counts.CC}${counts.other > 0 ? ` / 其它 ${counts.other}` : ''}`;
}

// ── GO term 名称补取 ────────────────────────────────────────────────────

interface TermNames {
  readonly names: ReadonlyMap<string, string>;
  readonly note?: string;
}

/**
 * annotation/search 的 goName 实测为 null；这里按 GO id 批量补名称（最多 25 个/次）。
 * 补不到名字不是失败：正文只显示 GO id，并写明「名称未取到」。
 */
async function termNames(ctx: ToolContext, ids: readonly string[]): Promise<TermNames> {
  const unique = [...new Set(ids)].filter((id) => /^GO:\d{7}$/.test(id));
  if (unique.length === 0) return { names: new Map() };
  const names = new Map<string, string>();
  let note: string | undefined;
  for (let start = 0; start < unique.length; start += 25) {
    const batch = unique.slice(start, start + 25);
    const url = `${API_BASE}/ontology/go/terms/${encodeURIComponent(batch.join(','))}`;
    try {
      const { res } = await getJson(ctx, url, { timeoutMs: 20_000, retries: 0 });
      const envelope = obj(res.data, url, 'ontology/go/terms');
      for (const item of arrayOf(envelope.results, url, 'terms.results')) {
        const record = obj(item, url, 'terms.results 成员');
        const id = optText(record.id);
        const name = optText(record.name);
        if (id && name) names.set(id, name);
      }
    } catch (error) {
      note = error instanceof UpstreamError
        ? `GO 名称补取失败（HTTP ${error.meta.status ?? '—'}）`
        : 'GO 名称补取失败';
    }
  }
  return { names, ...(note === undefined ? {} : { note }) };
}

// ── 渲染 ────────────────────────────────────────────────────────────────

function annotationLine(row: AnnotationRow, names: ReadonlyMap<string, string>): string {
  const geneProduct = clip(row.geneProductId.replace(/^UniProtKB:/i, ''), 40);
  const goName = names.get(row.goId);
  const aspect = ASPECT_SHORT[row.aspect] ?? clip(row.aspect, 26);
  const qualifier = row.qualifier ? `qualifier=${clip(row.qualifier, 40)}` : 'qualifier=（未给）';
  return `- ${geneProduct}${row.symbol ? `（${clip(row.symbol, 24)}）` : ''} · ${row.goId}${goName ? ` ${clip(goName, 40)}` : ''}`
    + ` · ${aspect} · ${clip(row.evidence, 12)}${row.eco ? `（${clip(row.eco, 24)}）` : ''} · ${qualifier}`
    + ` · ${clip(row.reference, 32)} · ${clip(row.assignedBy, 24)}`;
}

function fitLines(render: (shown: number) => string, total: number, start = MAX_ROWS_SHOWN): { body: string; shown: number } {
  let shown = Math.min(total, start);
  let body = render(shown);
  while (shown > 0 && utf8Bytes(body) > MAX_BODY_BYTES) {
    shown -= 1;
    body = render(shown);
  }
  return { body, shown };
}

// ── 工具实现 ────────────────────────────────────────────────────────────

export interface QuickGoToolOptions {
  /** 覆盖落盘根目录（测试用临时目录；默认 ~/.cache/plantomics/quickgo）。 */
  cacheRoot?: string;
  /** 可注入时钟（测试用）。 */
  now?: () => number;
}

export function createQuickGoTools(options: QuickGoToolOptions = {}): ToolDefinition[] {
  const root = cacheRoot(options.cacheRoot);
  const now = options.now ?? (() => Date.now());

  /** 按基因产物 / 物种查注释。 */
  const annotations: ToolDefinition = {
    name: 'quickgo_annotations',
    description:
      '按 UniProt geneProductId 和/或 NCBI taxonId（可再按 goId、qualifier）查 QuickGO GO 注释；'
      + '返回每条注释的 GO term、aspect、evidence code（含 ECO）、qualifier、reference、taxon、assignedBy。'
      + '注释 ≠ 富集：本工具不做超几何/BH/背景集，不计算 p 值。IEA 是电子推断，不是实验证据；'
      + 'qualifier 原样保留（含 NOT / contributes_to）。geneProductId 只接受 UniProt accession（可带 UniProtKB: 前缀），'
      + '不把基因名/TAIR/RAP/MSU 号隐式映射成 accession。page 从 1 起，limit 上限 100；完整一页明细落盘。',
    parameters: {
      type: 'object',
      properties: {
        geneProductId: stringSchema('UniProt accession（可带 UniProtKB: 前缀），例如 Q10MG9；不按基因名解析'),
        taxonId: integerSchema('NCBI taxid，例如 3702（拟南芥）/ 39947（水稻）/ 4565（小麦）/ 4577（玉米）', 1, 10_000_000, 3702),
        goId: stringSchema('可选：GO:xxxxxxx，例如 GO:0003677'),
        qualifier: stringSchema('可选：enables / involved_in / located_in / contributes_to / NOT 等，原样传给上游'),
        page: integerSchema('分页，从 1 起（上游 pageInfo.current 同口径）', 1, 1_000, 1),
        limit: integerSchema('每页条数，默认 20，上限 100', 1, MAX_LIMIT, 20),
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['geneProductId', 'taxonId', 'goId', 'qualifier', 'page', 'limit']);
      const geneProductId = geneProductArg(args);
      const taxonId = taxonArg(args);
      const goIdRaw = optionalString(args, 'goId', 12);
      const goId = goIdRaw === undefined ? undefined : goIdArg(goIdRaw, 'goId');
      const qualifier = optionalString(args, 'qualifier', 30);
      if (qualifier !== undefined && !/^(?:NOT|[a-z_]{2,30})$/.test(qualifier)) {
        throw new InvalidArgumentError('参数 qualifier 只接受 NOT 或小写字母/下划线（如 contributes_to，尚未联网）');
      }
      if (geneProductId === undefined && taxonId === undefined) {
        throw new InvalidArgumentError('必须至少给 geneProductId 或 taxonId 一个；只按 GO id 查注释请用 quickgo_term_genes（尚未联网）');
      }
      const page = optionalInt(args, 'page', 1, 1, 1_000);
      const limit = optionalInt(args, 'limit', 20, 1, MAX_LIMIT);

      const url = new URL(`${API_BASE}/annotation/search`);
      url.searchParams.set('limit', String(limit));
      url.searchParams.set('page', String(page));
      if (geneProductId !== undefined) url.searchParams.set('geneProductId', geneProductId);
      if (taxonId !== undefined) url.searchParams.set('taxonId', String(taxonId));
      if (goId !== undefined) url.searchParams.set('goId', goId);
      if (qualifier !== undefined) url.searchParams.set('qualifier', qualifier);

      return withRequestEvidence(ctx, async (scoped) => {
        const { res, prepared } = await getJson(scoped, url.href, { timeoutMs: 30_000 });
        const parsed = parseAnnotationPage(res.data, url.href);
        const names = await termNames(scoped, parsed.rows.slice(0, MAX_ROWS_SHOWN).map((row) => row.goId));
        const version = await fetchVersion(scoped);
        const evidenceCounts = countEvidence(parsed.rows);
        const aspectCounts = countAspects(parsed.rows);
        const uniqueGenes = new Set(parsed.rows.map((row) => row.geneProductId)).size;
        const taxa = [...new Set(parsed.rows.map((row) => row.taxonId))];
        const queryBits = [
          geneProductId === undefined ? undefined : `geneProductId ${geneProductId}`,
          taxonId === undefined ? undefined : `taxon ${taxonId}`,
          goId === undefined ? undefined : `goId ${goId}`,
          qualifier === undefined ? undefined : `qualifier ${qualifier}`,
        ].filter(Boolean).join('；');

        const retrievedAt = new Date(now()).toISOString();
        const directory = path.join(root, `ann-${sha256(prepared.request).slice(0, 12)}`);
        const persisted = persist(directory, {
          files: [{ name: 'response.json', text: JSON.stringify(res.data) }],
          meta: {
            source_version: version.label,
            tool: 'quickgo_annotations',
            tool_version: TOOL_VERSION,
            params: {
              geneProductId: geneProductId ?? null,
              taxonId: taxonId ?? null,
              goId: goId ?? null,
              qualifier: qualifier ?? null,
              page,
              limit,
            },
            request: prepared.request,
            url: prepared.url,
            http_status: res.status,
            ...(res.bodyBytes === undefined ? {} : { body_bytes: res.bodyBytes }),
            ...(res.dataStateEvidence?.bodySha256 === undefined ? {} : { body_sha256: res.dataStateEvidence.bodySha256 }),
            ...(res.contentType === undefined ? {} : { content_type: res.contentType }),
            retrieved_at: retrievedAt,
            note: '完整一页 annotation/search 响应；正文只放摘要与前若干行。',
          },
        });

        const header = [
          `QuickGO 注释：${queryBits}；返回行 taxon ${taxa.join('/') || '未标注'}。`,
          `本页 ${parsed.rows.length} 条注释 / ${uniqueGenes} 个基因产物；上游命中 ${parsed.hits} 条注释，共 ${parsed.totalPages} 页（page=${page}，limit=${limit}）。`,
          `证据码（本页）：${evidenceCountText(parsed.rows)}。IEA 是电子推断，不是实验证据。`,
          `aspect（本页）：${aspectCountText(aspectCounts)}。`,
        ];
        const render = (shown: number): string => {
          const rows = parsed.rows.slice(0, shown);
          const lines = [...header];
          if (rows.length === 0) {
            lines.push(`上游 200 + 本页 0 条（numberOfHits=${parsed.hits}，总页数=${parsed.totalPages}）；`
              + '同形态也可能由参数/索引问题产生，不能据此断言该基因产物没有任何 GO 注释。');
          } else {
            lines.push(...rows.map((row) => annotationLine(row, names.names)));
            if (parsed.rows.length > rows.length) {
              lines.push(`（本页仅展示前 ${rows.length} 条，共 ${parsed.rows.length} 条；完整一页见落盘）`);
            }
          }
          if (parsed.totalPages > 0 && page < parsed.totalPages) lines.push(`下一页 page=${page + 1}。`);
          else lines.push('无下一页。');
          if (names.note) lines.push(`名称补取：${names.note}；未取到名称的行只给 GO id。`);
          lines.push('注释 ≠ 富集：本工具不做超几何/BH/背景集，也不计算 p 值。');
          lines.push(`落盘：${persisted.directory}（${fileSummary(persisted.files)}）`);
          return lines.join('\n');
        };
        const { body } = fitLines(render, parsed.rows.length);
        return finishResult({
          body,
          res,
          prepared,
          sourceId: manifest.id,
          raw: {
            query: { geneProductId: geneProductId ?? null, taxonId: taxonId ?? null, goId: goId ?? null, qualifier: qualifier ?? null, page, limit },
            hits: parsed.hits,
            total_pages: parsed.totalPages,
            rows: parsed.rows,
            go_names: Object.fromEntries(names.names),
            evidence_counts: evidenceCounts,
            aspect_counts: aspectCounts,
            files: persisted.files,
            directory: persisted.directory,
          },
          structured: {
            query: { geneProductId: geneProductId ?? null, taxonId: taxonId ?? null, goId: goId ?? null, qualifier: qualifier ?? null, page, limit },
            rows: parsed.rows,
            hits: parsed.hits,
            total_pages: parsed.totalPages,
            evidence_counts: evidenceCounts,
          },
          extra: versionExtra(version),
        });
      });
    },
  };

  /** 单 GO term：定义 + 直接父子 + 废弃/替代。 */
  const term: ToolDefinition = {
    name: 'quickgo_term',
    description:
      '取单个 GO term 的定义、aspect、直接父级/子级、同义词、secondaryIds 与 obsolete/替代状态。'
      + '父级来自 /ontology/go/terms/graph 的直接边（不是只给传递闭包）；子级来自 complete 的 children。'
      + '只描述 term 本体，不列被注释的基因产物（用 quickgo_term_genes）；obsolete term 会给出 replacements，'
      + '并明确它不是当前可用的功能描述。',
    parameters: {
      type: 'object',
      properties: {
        id: stringSchema('GO term id，形如 GO:0003677'),
      },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['id']);
      const id = goIdArg(stringArg(args, 'id', 12), 'id');
      return withRequestEvidence(ctx, async (scoped) => {
        const completeUrl = `${API_BASE}/ontology/go/terms/${encodeURIComponent(id)}/complete`;
        const complete = await getJson(scoped, completeUrl, { timeoutMs: 30_000 });
        const envelope = obj(complete.res.data, completeUrl, 'ontology/go/terms/complete');
        const results = arrayOf(envelope.results, completeUrl, 'terms.results');
        if (results.length === 0) {
          throw new UpstreamError(
            'QuickGO 对该 GO id 返回 200 + 空 results；无效 id 与参数问题同形，不能据此断言该 term 不存在',
            { url: completeUrl, request: complete.prepared.request, status: complete.res.status, dataState: 'AMBIGUOUS_NO_DATA' },
          );
        }
        const record = obj(results[0], completeUrl, 'terms.results[0]');
        const returnedId = goTermId(record.id, completeUrl, 'term.id');
        if (returnedId !== id) fail(completeUrl, `返回的 GO id（${returnedId}）与请求不一致`);
        const name = text(record.name, completeUrl, 'term.name');
        const isObsolete = typeof record.isObsolete === 'boolean'
          ? record.isObsolete
          : fail(completeUrl, 'term.isObsolete 不是布尔值');
        const aspect = clip(text(record.aspect, completeUrl, 'term.aspect'), 32);
        const definition = record.definition === undefined || record.definition === null
          ? ''
          : optText(obj(record.definition, completeUrl, 'term.definition').text) ?? '';
        const comment = optText(record.comment);
        const usage = optText(record.usage) === undefined ? undefined : clip(optText(record.usage) as string, 60);
        const children = Array.isArray(record.children)
          ? record.children.map((item) => {
            const child = obj(item, completeUrl, 'term.children 成员');
            return { id: goTermId(child.id, completeUrl, 'child.id'), relation: clip(optText(child.relation) ?? 'is_a', 24) };
          })
          : [];
        const replaces = [
          ...(Array.isArray(record.replaces) ? record.replaces : []),
          ...(Array.isArray(record.replacements) ? record.replacements : []),
        ].map((item) => {
          const replacement = obj(item, completeUrl, 'term.replaces 成员');
          return { id: goTermId(replacement.id, completeUrl, 'replaces.id'), type: clip(optText(replacement.type) ?? 'consider', 20) };
        });
        const secondaryIds = Array.isArray(record.secondaryIds)
          ? record.secondaryIds
            .filter((value): value is string => typeof value === 'string')
            .map((value) => goTermId(value, completeUrl, 'term.secondaryIds 成员'))
          : [];
        const synonyms = Array.isArray(record.synonyms)
          ? record.synonyms.map((item) => {
            const syn = obj(item, completeUrl, 'term.synonyms 成员');
            return { name: clip(text(syn.name, completeUrl, 'synonym.name'), 80), type: clip(optText(syn.type) ?? 'related', 20) };
          })
          : [];
        const history = Array.isArray(record.history)
          ? record.history.map((item) => {
            const entry = obj(item, completeUrl, 'term.history 成员');
            return {
              timestamp: optText(entry.timestamp) ?? '',
              action: optText(entry.action) ?? '',
              text: optText(entry.text) === undefined ? '' : clip(optText(entry.text) as string, 160),
            };
          }).filter((entry) => entry.timestamp || entry.action)
          : [];

        // 直接父级：graph 边里 subject=本 term 的 object；失败时退回 ancestors 传递闭包并明确标注。
        const rootId = ASPECT_ROOT[aspect];
        let parentMode: 'direct' | 'ancestors' | 'none' = 'none';
        let parents: Array<{ id: string; relation?: string; name?: string }> = [];
        let lineageNote: string | undefined;
        const extraFiles: Array<{ name: string; text: string }> = [
          { name: 'complete.json', text: JSON.stringify(complete.res.data) },
        ];
        if (!isObsolete && rootId !== undefined && id !== rootId) {
          const graphUrl = `${API_BASE}/ontology/go/terms/graph?startIds=${encodeURIComponent(id)}&stopIds=${encodeURIComponent(rootId)}`;
          try {
            const graph = await getJson(scoped, graphUrl, { timeoutMs: 30_000 });
            extraFiles.push({ name: 'graph.json', text: JSON.stringify(graph.res.data) });
            const graphEnvelope = obj(graph.res.data, graphUrl, 'terms/graph');
            const graphResults = arrayOf(graphEnvelope.results, graphUrl, 'graph.results');
            if (graphResults.length > 0) {
              const graphRecord = obj(graphResults[0], graphUrl, 'graph.results[0]');
              const labels = new Map<string, string>();
              for (const vertexRaw of Array.isArray(graphRecord.vertices) ? graphRecord.vertices : []) {
                const vertex = obj(vertexRaw, graphUrl, 'graph.vertices 成员');
                const vid = optText(vertex.id);
                const label = optText(vertex.label);
                if (vid && label) labels.set(vid, label);
              }
              const seen = new Set<string>();
              for (const edgeRaw of Array.isArray(graphRecord.edges) ? graphRecord.edges : []) {
                const edge = obj(edgeRaw, graphUrl, 'graph.edges 成员');
                if (optText(edge.subject) !== id) continue;
                const parentId = optText(edge.object) === undefined ? undefined : goTermId(edge.object, graphUrl, 'graph.edges.object');
                if (!parentId || seen.has(parentId)) continue;
                seen.add(parentId);
                parents.push({
                  id: parentId,
                  relation: optText(edge.predicate) === undefined ? undefined : clip(optText(edge.predicate) as string, 24),
                  ...(labels.get(parentId) === undefined ? {} : { name: clip(labels.get(parentId) as string, 60) }),
                });
              }
              parentMode = 'direct';
            }
            if (parents.length === 0) lineageNote = 'graph 没有返回直接父级边（可能是根 term 或上游图谱变化）';
          } catch (error) {
            lineageNote = error instanceof UpstreamError
              ? `graph 未取到（HTTP ${error.meta.status ?? '—'}），改读 ancestors 传递闭包`
              : 'graph 未取到，改读 ancestors 传递闭包';
            const ancestorsUrl = `${API_BASE}/ontology/go/terms/${encodeURIComponent(id)}/ancestors`;
            try {
              const ancestors = await getJson(scoped, ancestorsUrl, { timeoutMs: 30_000, retries: 0 });
              extraFiles.push({ name: 'ancestors.json', text: JSON.stringify(ancestors.res.data) });
              const ancEnvelope = obj(ancestors.res.data, ancestorsUrl, 'terms/ancestors');
              const ancResults = arrayOf(ancEnvelope.results, ancestorsUrl, 'ancestors.results');
              if (ancResults.length > 0) {
                const anc = obj(ancResults[0], ancestorsUrl, 'ancestors.results[0]');
                const ids = Array.isArray(anc.ancestors)
                  ? anc.ancestors.filter((value): value is string => typeof value === 'string')
                  : [];
                parents = ids.filter((value) => value !== id && /^GO:\d{7}$/.test(value)).map((parentId) => ({ id: parentId }));
                parentMode = 'ancestors';
              }
            } catch {
              lineageNote = 'graph 与 ancestors 都未取到；父级未展开';
            }
          }
        } else if (isObsolete) {
          lineageNote = 'obsolete term 不展开父级';
        } else if (id === rootId) {
          lineageNote = '这是 aspect 根 term，无父级';
        }

        const version = await fetchVersion(scoped);
        const retrievedAt = new Date(now()).toISOString();
        const directory = path.join(root, `term-${id.replace(':', '_')}`);
        const persisted = persist(directory, {
          files: extraFiles,
          meta: {
            source_version: version.label,
            tool: 'quickgo_term',
            tool_version: TOOL_VERSION,
            params: { id },
            request: complete.prepared.request,
            url: complete.prepared.url,
            http_status: complete.res.status,
            ...(complete.res.bodyBytes === undefined ? {} : { body_bytes: complete.res.bodyBytes }),
            ...(complete.res.dataStateEvidence?.bodySha256 === undefined ? {} : { body_sha256: complete.res.dataStateEvidence.bodySha256 }),
            ...(complete.res.contentType === undefined ? {} : { content_type: complete.res.contentType }),
            retrieved_at: retrievedAt,
            note: `complete + ${extraFiles.map((file) => file.name).filter((name) => name !== 'complete.json').join(' + ') || '无附加请求'}；正文只放摘要。`,
          },
        });

        const header = [
          `GO term：${clip(name, 120)}（${id}）`,
          `aspect：${aspect}；状态：${isObsolete ? '已废弃（isObsolete=true）' : '未废弃（isObsolete=false）'}`
            + `${usage === undefined ? '' : `；usage=${usage}`}。`,
          `定义：${definition ? clip(definition, 700) : '（上游未给 definition）'}`,
        ];
        if (comment) header.push(`废弃说明：${clip(comment, 300)}`);
        if (replaces.length > 0) {
          header.push(`替代/consider（${replaces.length}）：${replaces.slice(0, 8).map((item) => `${item.id}（${item.type}）`).join('；')}`);
        }
        if (secondaryIds.length > 0) header.push(`secondaryIds：${secondaryIds.slice(0, 8).join('；')}`);
        if (synonyms.length > 0) {
          header.push(`同义（${synonyms.length}）：${synonyms.slice(0, 6).map((syn) => `${syn.name}（${syn.type}）`).join('；')}`);
        }
        if (history.length > 0) {
          header.push(`最近历史（${history.length} 条中前 2）：${history.slice(0, 2).map((entry) => `${entry.timestamp} ${entry.action} ${entry.text}`.trim()).join('；')}`);
        }
        header.push(`版本：${version.label}${version.note ? `（${version.note}）` : ''}`);
        header.push(`落盘：${persisted.directory}（${fileSummary(persisted.files)}）`);

        const render = (childrenShown: number, parentsShown: number): string => {
          const lines = [...header];
          if (parentMode !== 'none' && parents.length > 0) {
            const label = parentMode === 'direct' ? '父级（直接）' : '祖先（传递闭包，非直接父级）';
            const shownParents = parents.slice(0, parentsShown)
              .map((parent) => `${parent.id}${parent.name ? ` ${clip(parent.name, 36)}` : ''}${parent.relation ? `（${parent.relation}）` : ''}`)
              .join('；');
            lines.push(`${label}（${parents.length}）：${shownParents}`
              + `${parents.length > parentsShown ? `（仅列前 ${parentsShown} 个，共 ${parents.length} 个）` : ''}`);
          } else if (lineageNote) {
            lines.push(`父级：${lineageNote}`);
          }
          if (children.length > 0) {
            lines.push(`子级（直接，${children.length}）：`);
            lines.push(renderTable(
              ['GO id', '关系'],
              children.slice(0, childrenShown).map((child) => [child.id, child.relation]),
              { maxRows: childrenShown, maxCell: 18 },
            ));
            if (children.length > childrenShown) {
              lines.push(`（仅列前 ${childrenShown} 条，共 ${children.length} 条）`);
            }
          } else {
            lines.push('子级（直接）：0 条（叶子 term，或上游未给 children）');
          }
          return lines.join('\n');
        };
        let childrenShown = Math.min(children.length, MAX_TERM_CHILDREN);
        let parentsShown = Math.min(parents.length, 8);
        let body = render(childrenShown, parentsShown);
        while (utf8Bytes(body) > MAX_BODY_BYTES && (childrenShown > 0 || parentsShown > 0)) {
          if (childrenShown > 0) childrenShown -= 1;
          else parentsShown -= 1;
          body = render(childrenShown, parentsShown);
        }
        return finishResult({
          body,
          res: complete.res,
          prepared: complete.prepared,
          sourceId: manifest.id,
          raw: {
            id,
            name,
            aspect,
            isObsolete,
            parent_mode: parentMode,
            parents,
            children,
            replaces,
            secondaryIds,
            synonyms,
            history: history.slice(0, 5),
            files: persisted.files,
            directory: persisted.directory,
          },
          structured: {
            id, name, aspect, isObsolete, definition,
            parents, children, replaces, secondaryIds,
          },
          extra: versionExtra(version),
        });
      });
    },
  };

  /** GO term + taxon → 被注释的基因产物 + 证据码汇总。 */
  const termGenes: ToolDefinition = {
    name: 'quickgo_term_genes',
    description:
      '给定 GO term 与 NCBI taxid，列出被注释到该 term 的基因产物（UniProt accession），'
      + '并按 evidence code 汇总本页计数（实验 / IEA / 其它计算 / 作者声明分列）。'
      + '只给“谁被标注”，不做富集统计（没有背景集、超几何或 BH p 值）；IEA 不是实验证据；'
      + 'qualifier 原样保留。page 从 1 起、limit 上限 100；0 条不等于该 term 在所有物种都没有注释。',
    parameters: {
      type: 'object',
      properties: {
        goId: stringSchema('GO term id，形如 GO:0003677'),
        taxonId: integerSchema('NCBI taxid，例如 3702（拟南芥）/ 39947（水稻）/ 4565（小麦）/ 4577（玉米）', 1, 10_000_000, 3702),
        page: integerSchema('分页，从 1 起', 1, 1_000, 1),
        limit: integerSchema('每页条数，默认 20，上限 100', 1, MAX_LIMIT, 20),
      },
      required: ['goId', 'taxonId'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['goId', 'taxonId', 'page', 'limit']);
      const goId = goIdArg(stringArg(args, 'goId', 12), 'goId');
      const taxonRaw = args.taxonId;
      if (taxonRaw === undefined || taxonRaw === null) throw new InvalidArgumentError('缺少必填参数 taxonId（尚未联网）');
      const taxonId = taxonArg(args);
      if (taxonId === undefined) throw new InvalidArgumentError('缺少必填参数 taxonId（尚未联网）');
      const page = optionalInt(args, 'page', 1, 1, 1_000);
      const limit = optionalInt(args, 'limit', 20, 1, MAX_LIMIT);

      const url = new URL(`${API_BASE}/annotation/search`);
      url.searchParams.set('goId', goId);
      url.searchParams.set('taxonId', String(taxonId));
      url.searchParams.set('limit', String(limit));
      url.searchParams.set('page', String(page));

      return withRequestEvidence(ctx, async (scoped) => {
        const { res, prepared } = await getJson(scoped, url.href, { timeoutMs: 30_000 });
        const parsed = parseAnnotationPage(res.data, url.href);
        const names = await termNames(scoped, [goId]);
        const version = await fetchVersion(scoped);
        const evidenceCounts = countEvidence(parsed.rows);
        const aspectCounts = countAspects(parsed.rows);

        const genes = new Map<string, {
          geneProductId: string;
          symbol?: string;
          annotations: number;
          evidence: Map<string, number>;
          qualifiers: Set<string>;
          assignedBy: Set<string>;
        }>();
        for (const row of parsed.rows) {
          const current = genes.get(row.geneProductId) ?? {
            geneProductId: row.geneProductId,
            ...(row.symbol === undefined ? {} : { symbol: row.symbol }),
            annotations: 0,
            evidence: new Map<string, number>(),
            qualifiers: new Set<string>(),
            assignedBy: new Set<string>(),
          };
          current.annotations += 1;
          current.evidence.set(row.evidence, (current.evidence.get(row.evidence) ?? 0) + 1);
          if (row.qualifier) current.qualifiers.add(row.qualifier);
          current.assignedBy.add(row.assignedBy);
          genes.set(row.geneProductId, current);
        }
        const geneRows = [...genes.values()].sort((a, b) => b.annotations - a.annotations
          || a.geneProductId.localeCompare(b.geneProductId));

        const retrievedAt = new Date(now()).toISOString();
        const directory = path.join(root, `genes-${goId.replace(':', '_')}-taxon${taxonId}-p${page}-n${limit}`);
        const persisted = persist(directory, {
          files: [{ name: 'response.json', text: JSON.stringify(res.data) }],
          meta: {
            source_version: version.label,
            tool: 'quickgo_term_genes',
            tool_version: TOOL_VERSION,
            params: { goId, taxonId, page, limit },
            request: prepared.request,
            url: prepared.url,
            http_status: res.status,
            ...(res.bodyBytes === undefined ? {} : { body_bytes: res.bodyBytes }),
            ...(res.dataStateEvidence?.bodySha256 === undefined ? {} : { body_sha256: res.dataStateEvidence.bodySha256 }),
            ...(res.contentType === undefined ? {} : { content_type: res.contentType }),
            retrieved_at: retrievedAt,
            note: '完整一页 annotation/search 响应；正文只放摘要与前若干基因产物。',
          },
        });

        const termName = names.names.get(goId);
        const header = [
          `QuickGO term→基因产物：${goId}${termName ? `（${clip(termName, 60)}）` : '（名称未取到）'}｜taxon ${taxonId}`,
          `本页 ${parsed.rows.length} 条注释 / ${geneRows.length} 个基因产物；上游该 term+taxon 命中 ${parsed.hits} 条注释，共 ${parsed.totalPages} 页（page=${page}，limit=${limit}）。`,
          `证据码（本页）：${evidenceCountText(parsed.rows)}。IEA 是电子推断，不是实验证据。`,
          `aspect（本页）：${aspectCountText(aspectCounts)}。`,
        ];
        const render = (shown: number): string => {
          const lines = [...header];
          if (geneRows.length === 0) {
            lines.push(`上游 200 + 本页 0 条（numberOfHits=${parsed.hits}，总页数=${parsed.totalPages}）；`
              + '不能据此断言该 term 在所有物种都没有注释，也不能写成“该 GO term 不存在”。');
          } else {
            for (const gene of geneRows.slice(0, shown)) {
              const evidence = [...gene.evidence.entries()]
                .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
                .map(([code, count]) => `${clip(code, 12)}×${count}`)
                .join('、');
              const qualifiers = [...gene.qualifiers].map((q) => clip(q, 24)).join('/') || '（未给）';
              lines.push(`- ${clip(gene.geneProductId.replace(/^UniProtKB:/i, ''), 40)}${gene.symbol ? `（${clip(gene.symbol, 24)}）` : ''}`
                + ` · ${evidence} · qualifier=${qualifiers} · assignedBy ${[...gene.assignedBy].slice(0, 3).map((a) => clip(a, 24)).join('/')}`);
            }
            if (geneRows.length > shown) lines.push(`（本页仅展示前 ${shown} 个基因产物，共 ${geneRows.length} 个；完整一页见落盘）`);
          }
          if (parsed.totalPages > 0 && page < parsed.totalPages) lines.push(`下一页 page=${page + 1}。`);
          else lines.push('无下一页。');
          if (names.note) lines.push(`名称补取：${names.note}；未取到名称时只给 GO id。`);
          lines.push('注释 ≠ 富集：本工具只列“谁被标注”，不做背景集/超几何/BH 或 p 值。');
          lines.push(`落盘：${persisted.directory}（${fileSummary(persisted.files)}）`);
          return lines.join('\n');
        };
        const { body } = fitLines(render, geneRows.length, MAX_GENES_SHOWN);
        return finishResult({
          body,
          res,
          prepared,
          sourceId: manifest.id,
          raw: {
            goId,
            goName: termName ?? null,
            taxonId,
            page,
            limit,
            hits: parsed.hits,
            total_pages: parsed.totalPages,
            rows: parsed.rows,
            genes: geneRows.map((gene) => ({
              geneProductId: gene.geneProductId,
              ...(gene.symbol === undefined ? {} : { symbol: gene.symbol }),
              annotations: gene.annotations,
              evidence: Object.fromEntries(gene.evidence),
              qualifiers: [...gene.qualifiers],
              assignedBy: [...gene.assignedBy],
            })),
            evidence_counts: evidenceCounts,
            aspect_counts: aspectCounts,
            files: persisted.files,
            directory: persisted.directory,
          },
          structured: {
            goId,
            goName: termName ?? null,
            taxonId,
            hits: parsed.hits,
            total_pages: parsed.totalPages,
            genes: geneRows.map((gene) => ({
              geneProductId: gene.geneProductId,
              annotations: gene.annotations,
              evidence: Object.fromEntries(gene.evidence),
            })),
          },
          extra: versionExtra(version),
        });
      });
    },
  };

  return [annotations, term, termGenes];
}

export const tools: ToolDefinition[] = createQuickGoTools();
