/**
 * PDBe（EMBL-EBI）三个查询级出口：实验结构检索 / 单条目摘要+实验 / UniProt→实验结构映射。
 *
 * 上游事实（2026-11-23 本机匿名直连；证据见 fixtures/README.md 与 runs/pdbe/）：
 *   - 检索 `GET /search/pdb/select?…`：200，正文是 JSON 但 content-type 为 `text/plain;charset=utf-8`；
 *     字段 `pdb_id/title/experimental_method/resolution/organism_scientific_name/release_date/
 *     uniprot_coverage` 可直接 `fl` 取；`numFound` 按实体（entity/链）计，同一条目会重复出现，
 *     `group=true&group.field=pdb_id&group.ngroups=true` 才能得到去重条目数（拟南芥 4,906 → 2,852）。
 *   - 条目摘要 `GET /api/pdb/entry/summary/<id>`：200 / 735 B（1rwt）。
 *   - 条目实验 `GET /api/pdb/entry/experiment/<id>`：200 / 1,305 B（分辨率 / R-work / R-free / 空间群）。
 *   - UniProt 映射 `GET /api/mappings/best_structures/<acc>`：200 / 7,948 B（P78348）。
 *   - 404 有两种：路由错 `{"detail":"Not Found"}`（22 B）与「路由在、该 ID 无数据」
 *     `{"message":"Requested endpoint does not contain any data"}`（58 B）；本文件只把后者当 no-data。
 *
 * 口径（写死在本文件与 manifest.caveats）：
 *   实验结构 ≠ AlphaFold 预测结构；resolution 缺失 ≠ 0；coverage 是序列覆盖比例，不是质量；
 *   检索报「实体文档数」与「去重条目数」两个数，不许混用。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import {
  fetchPrepared,
  finishResult,
  MAX_BODY_BYTES,
  prepareRequest,
  withRequestEvidence,
} from '../../core/request.js';
import type { PreparedRequest } from '../../core/request.js';
import type { DataState } from '../../core/state.js';
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const SEARCH_URL = `${API_BASE}/search/pdb/select`;
const ENTRY_BASE = `${API_BASE}/api/pdb/entry`;
const MAPPING_BASE = `${API_BASE}/api/mappings/best_structures`;

/** 每个成功返回都带的许可/口径尾注（不因正文预算被截掉）。 */
const EXTRA = '许可：EMBL-EBI Terms of Use（B 档，需署名 EMBL-EBI/PDBe）；'
  + '实验结构 ≠ AlphaFold 预测结构；resolution 缺失表示上游未给（NMR/部分 cryo-EM），不是 0';

/** 检索固定字段：只取工具要展示的，避免把 600 KB 的文档塞进上下文。 */
const SEARCH_FIELDS = [
  'pdb_id', 'title', 'experimental_method', 'resolution',
  'organism_scientific_name', 'release_date', 'uniprot_coverage',
].join(',');

const PDB_ID_PATTERN = /^[0-9][A-Za-z0-9]{3}$/;
/** 与 uniprot 源同一套严格 accession 形态；isoform（`-2`）与基因名在本地就挡掉。 */
const ACCESSION_PATTERN = /^(?:[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2})$/;

/**
 * 单页上限。
 *
 * 2026-11-25（此前的变更）：原来是 25，`pdbe_uniprot_structures` 又没有 offset，
 * PDB-Q03 的 P78348 有 46 条链级映射，第 26 条以后根本拿不到。现在上限放到 100，
 * 两个工具都能用 offset/start 翻页；正文仍按 1408 字节预算只展示装得下的行，
 * 完整本页记录在 structuredContent/raw。
 */
const MAX_ROWS = 100;
const MAX_SHOWN = 20;

const stringSchema = (description: string): JsonSchema => ({ type: 'string', description });

// ── 参数与结构校验（全部在联网前完成） ──────────────────────────────────

function only(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`不认识的参数：${unknown.join(', ')}；允许：${allowed.join(', ')}（尚未联网）`);
  }
}

function optionalText(args: Obj, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if ([...text].length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  return text;
}

function integerArg(args: Obj, key: string, minimum: number, maximum: number, fallback: number): number {
  const value = args[key] === undefined ? fallback : args[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 ${minimum}–${maximum} 的整数（尚未联网）`);
  }
  return value;
}

/** PDB ID：4 字符、首位数字；统一小写（PDBe 的响应键是 `1rwt` 这种小写形式）。 */
export function normalizePdbId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 pdb_id 必须是非空字符串（尚未联网）');
  }
  const id = raw.trim();
  if (!PDB_ID_PATTERN.test(id)) {
    throw new InvalidArgumentError(
      `pdb_id 需为 4 字符 PDB ID（首位数字，如 1rwt / 4hhb），不是 UniProt accession 或条目名（尚未联网）`,
    );
  }
  return id.toLowerCase();
}

/** 只接受 canonical UniProt accession；isoform 与基因名在联网前挡掉。 */
export function normalizeAccession(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 uniprot_accession 必须是非空字符串（尚未联网）');
  }
  const accession = raw.trim().toUpperCase();
  if (!ACCESSION_PATTERN.test(accession)) {
    throw new InvalidArgumentError(
      `uniprot_accession 需为 canonical UniProt accession（如 P17839 / Q10MG9）；`
        + '不接受基因名、PDB ID 或 isoform 后缀（P17839-2）（尚未联网）',
    );
  }
  return accession;
}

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

function intField(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new UpstreamShapeError(`${what} 不是非负安全整数（收到 ${JSON.stringify(value)}）`, { url });
  }
  return value;
}

function numberField(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UpstreamShapeError(`${what} 不是有限数字（收到 ${JSON.stringify(value)}）`, { url });
  }
  return value;
}

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown, url: string, what: string, max = 220): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UpstreamShapeError(`${what} 缺失或不是非空字符串`, { url });
  }
  const flat = value.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function optText(value: unknown, max = 120): string | undefined {
  if (typeof value !== 'string') return undefined;
  const flat = value.replace(/\s+/g, ' ').trim();
  if (!flat) return undefined;
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function textArray(value: unknown, max = 3): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
    .slice(0, max);
}

function joinList(items: readonly string[], empty = '未给', maxItems = 3, maxCell = 48): string {
  if (items.length === 0) return empty;
  const shown = items.slice(0, maxItems).map((item) => ([...item].length > maxCell ? `${[...item].slice(0, maxCell).join('')}…` : item));
  return shown.join('; ');
}

function fmtResolution(value: number | undefined): string {
  return value === undefined ? '未给' : `${value} Å`;
}

function fmtDate(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '未给';
  // summary 的日期是 YYYYMMDD；Solr 的 release_date 是 ISO（2025-10-22T01:00:00Z）。原样给，不重排。
  return raw;
}

function fmtCoverage(value: number | undefined): string {
  return value === undefined ? '未给' : `${(value * 100).toFixed(1)}%`;
}

// ── 请求 ───────────────────────────────────────────────────────────────

interface PreparedCall {
  readonly res: HttpResult;
  readonly prepared: PreparedRequest;
}

const NO_DATA_MARKER = 'Requested endpoint does not contain any data';

/**
 * 发一次 GET，并把 PDBe 的两种 404 分开：
 *   - 路由错 `{"detail":"Not Found"}` → 源/版本问题，**不**说成「没有这个条目」；
 *   - 无数据 `{"message":"Requested endpoint does not contain any data"}` → 该 ID 本次没有数据。
 * 无数据形态先由 `src/core/state.ts` 的 pdbe 哨兵判成 NO_DATA_CONFIRMED，这里再翻译成可读错误。
 * 真实 HTTP 层对非 200 抛错，离线回放 fetcher 直接返回结果，两条路径共用同一个 `failStatus`。
 */
function failStatus(status: number, dataState: DataState | undefined, prepared: PreparedRequest, what: string): never {
  if (status === 404 && dataState === 'NO_DATA_CONFIRMED') {
    throw new UpstreamError(
      `PDBe ${what} 本次没有数据：上游 404 + {"message":"${NO_DATA_MARKER}"}（已实测的 no-data 语义）。`
        + '这是「该 ID 没有对应数据」，不是「PDB 从未收录过该对象」；'
        + '请核对 ID 形态（PDB ID 4 字符 / UniProt canonical accession）。',
      {
        url: prepared.url, request: prepared.request, status,
        ...(dataState === undefined ? {} : { dataState }),
      },
    );
  }
  if (status === 404) {
    throw new UpstreamError(
      `PDBe ${what} 的请求路径不存在（404 + {"detail":"Not Found"}），不能据此判断条目是否存在；`
        + '这是本仓的端点/版本问题，请报告。',
      {
        url: prepared.url, request: prepared.request, status,
        ...(dataState === undefined ? {} : { dataState }),
      },
    );
  }
  throw new UpstreamError(`PDBe ${what} 请求失败：上游 HTTP ${status}，不能当作查无结果`, {
    url: prepared.url, request: prepared.request, status,
    ...(dataState === undefined ? {} : { dataState }),
  });
}

async function call(ctx: ToolContext, url: string, what: string): Promise<PreparedCall> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  let res: HttpResult | undefined;
  try {
    res = await fetchPrepared(ctx, prepared, { timeoutMs: 30_000, retries: 1 });
  } catch (error) {
    if (error instanceof UpstreamError && typeof error.meta.status === 'number') {
      failStatus(error.meta.status, error.meta.dataState, prepared, what);
    }
    throw error;
  }
  if (res.status !== 200) failStatus(res.status, res.dataState, prepared, what);
  return { res, prepared };
}

function fit(render: (shown: number) => string, maximum: number): { body: string; shown: number } {
  let shown = maximum;
  while (shown > 0 && utf8Bytes(render(shown)) > MAX_BODY_BYTES) shown -= 1;
  return { body: render(shown), shown };
}

// ── 检索（Solr /search/pdb/select，按 pdb_id 分组） ─────────────────────

interface SearchHit {
  readonly pdbId: string;
  readonly title: string;
  readonly methods: readonly string[];
  readonly resolution: number | undefined;
  readonly organisms: readonly string[];
  readonly releaseDate: string;
  readonly uniprotCoverage: readonly number[];
}

interface SearchPage {
  /** 上游实体文档数（同一条目的多条链重复计数）。 */
  readonly matches: number;
  /** 去重后的条目数（group.ngroups）。 */
  readonly ngroups: number;
  readonly hits: readonly SearchHit[];
}

export function parseSearch(payload: unknown, url: string): SearchPage {
  const root = obj(payload, url, 'PDBe 检索响应');
  const header = obj(root.responseHeader, url, 'responseHeader');
  if (header.status !== 0) {
    throw new UpstreamShapeError(`PDBe 检索返回 Solr status=${JSON.stringify(header.status)}，不是 0`, { url });
  }
  const grouped = obj(root.grouped, url, 'grouped');
  const holder = obj(grouped.pdb_id, url, 'grouped.pdb_id');
  const matches = intField(holder.matches, url, 'grouped.pdb_id.matches');
  const ngroups = intField(holder.ngroups, url, 'grouped.pdb_id.ngroups');
  const groups = holder.groups === undefined ? [] : arr(holder.groups, url, 'grouped.pdb_id.groups');
  const hits = groups.map((raw, index) => {
    const group = obj(raw, url, `grouped.pdb_id.groups[${index}]`);
    const doclist = obj(group.doclist, url, `grouped.pdb_id.groups[${index}].doclist`);
    const docs = arr(doclist.docs, url, `grouped.pdb_id.groups[${index}].doclist.docs`);
    if (docs.length === 0) {
      throw new UpstreamShapeError(`grouped.pdb_id.groups[${index}] 的 doclist.docs 为空`, { url });
    }
    const doc = obj(docs[0], url, `grouped.pdb_id.groups[${index}].doclist.docs[0]`);
    const pdbId = text(doc.pdb_id, url, 'doc.pdb_id', 8).toLowerCase();
    if (group.groupValue !== undefined && String(group.groupValue).toLowerCase() !== pdbId) {
      throw new UpstreamShapeError(`分组键 ${String(group.groupValue)} 与文档 pdb_id ${pdbId} 不一致`, { url });
    }
    return {
      pdbId,
      title: text(doc.title, url, 'doc.title', 200),
      methods: textArray(doc.experimental_method, 2),
      resolution: optNumber(doc.resolution),
      organisms: textArray(doc.organism_scientific_name, 2),
      releaseDate: optText(doc.release_date, 40) ?? '未给',
      uniprotCoverage: Array.isArray(doc.uniprot_coverage)
        ? doc.uniprot_coverage.filter((item): item is number => typeof item === 'number' && Number.isFinite(item)).slice(0, 3)
        : [],
    };
  });
  if (hits.length > ngroups) {
    throw new UpstreamShapeError(`本页分组数 ${hits.length} 超过 ngroups=${ngroups}`, { url });
  }
  return { matches, ngroups, hits };
}

// ── 单条目（summary + experiment） ─────────────────────────────────────

interface EntrySummary {
  readonly title: string;
  readonly methods: readonly string[];
  readonly methodClasses: readonly string[];
  readonly depositionDate: string;
  readonly releaseDate: string;
  readonly revisionDate: string;
  readonly authors: readonly string[];
  readonly entities: readonly (readonly [string, number])[];
  readonly assemblies: readonly string[];
}

interface EntryExperiment {
  readonly method: string | undefined;
  readonly resolution: number | undefined;
  readonly resolutionLow: number | undefined;
  readonly rWork: number | undefined;
  readonly rFree: number | undefined;
  readonly spacegroup: string | undefined;
  readonly determination: string | undefined;
}

function firstEntry(payload: unknown, id: string, url: string, what: string): Obj {
  const root = obj(payload, url, what);
  const records = arr(root[id], url, `${what}.${id}`);
  if (records.length === 0) throw new UpstreamShapeError(`${what}.${id} 是空数组`, { url });
  return obj(records[0], url, `${what}.${id}[0]`);
}

function parseSummary(payload: unknown, id: string, url: string): EntrySummary {
  const entry = firstEntry(payload, id, url, '条目摘要');
  const counts = obj(entry.number_of_entities, url, 'summary.number_of_entities');
  const entities: Array<readonly [string, number]> = [];
  for (const [key, value] of Object.entries(counts)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) entities.push([key, value]);
  }
  const assemblies = Array.isArray(entry.assemblies)
    ? entry.assemblies.map((item, index) => {
      const assembly = obj(item, url, `summary.assemblies[${index}]`);
      const name = optText(assembly.name, 60) ?? '未命名';
      const form = optText(assembly.form, 20) ?? '未给';
      const preferred = assembly.preferred === true ? '，首选' : '';
      return `${optText(assembly.assembly_id, 12) ?? '?'}（${name}，${form}${preferred}）`;
    })
    : [];
  return {
    title: text(entry.title, url, 'summary.title', 220),
    methods: textArray(entry.experimental_method, 3),
    methodClasses: textArray(entry.experimental_method_class, 3),
    depositionDate: fmtDate(entry.deposition_date),
    releaseDate: fmtDate(entry.release_date),
    revisionDate: fmtDate(entry.revision_date),
    authors: textArray(entry.entry_authors, 5),
    entities,
    assemblies,
  };
}

function parseExperiment(payload: unknown, id: string, url: string): EntryExperiment {
  const entry = firstEntry(payload, id, url, '条目实验');
  return {
    method: optText(entry.experimental_method, 80),
    resolution: optNumber(entry.resolution) ?? optNumber(entry.resolution_high),
    resolutionLow: optNumber(entry.resolution_low),
    rWork: optNumber(entry.r_work),
    rFree: optNumber(entry.r_free),
    spacegroup: optText(entry.spacegroup, 40),
    determination: optText(entry.structure_determination_method, 120),
  };
}

// ── UniProt → 实验结构（best_structures） ───────────────────────────────

interface StructureLink {
  readonly pdbId: string;
  readonly chain: string;
  readonly method: string;
  readonly resolution: number | undefined;
  readonly coverage: number | undefined;
  readonly unpStart: number | undefined;
  readonly unpEnd: number | undefined;
  readonly start: number | undefined;
  readonly end: number | undefined;
  readonly taxId: number | undefined;
}

function parseBestStructures(payload: unknown, accession: string, url: string): StructureLink[] {
  const root = obj(payload, url, 'PDBe best_structures 响应');
  const records = arr(root[accession], url, `best_structures.${accession}`);
  return records.map((raw, index) => {
    const record = obj(raw, url, `best_structures.${accession}[${index}]`);
    return {
      pdbId: text(record.pdb_id, url, `best_structures[${index}].pdb_id`, 8).toLowerCase(),
      chain: optText(record.chain_id, 8) ?? '未给',
      method: optText(record.experimental_method, 60) ?? '未给',
      resolution: optNumber(record.resolution),
      coverage: optNumber(record.coverage),
      unpStart: optNumber(record.unp_start),
      unpEnd: optNumber(record.unp_end),
      start: optNumber(record.start),
      end: optNumber(record.end),
      taxId: optNumber(record.tax_id),
    };
  });
}

// ── 工具：createPdbeTools ──────────────────────────────────────────────

export function createPdbeTools(): ToolDefinition[] {
  const searchTool: ToolDefinition = {
    name: 'pdbe_search_structures',
    description:
      '在 PDBe（EMBL-EBI）检索**实验解析**的 PDB 结构条目：按关键词、物种拉丁名或 UniProt accession，'
      + '可按实验方法与最高分辨率过滤，返回 PDB ID、方法、分辨率、物种与标题。'
      + '这是发现「这个蛋白/物种有没有实验结构」的入口；实验结构 ≠ AlphaFold 预测结构，'
      + '两库按 UniProt accession 可以对上但不能互相替代。计数按 PDB 条目去重（上游 Solr 按链计数，'
      + '本工具同时报实体文档数与去重条目数）。只做查询级，不下载坐标文件。',
    parameters: {
      type: 'object',
      properties: {
        query: stringSchema('自由文本：蛋白名、基因名、结构标题关键词（如 photosystem II）；与 organism/uniprot_accession 至少给一个'),
        organism: stringSchema('物种拉丁名精确匹配（如 Arabidopsis thaliana / Pisum sativum）；不支持俗名或中文名'),
        uniprot_accession: stringSchema('UniProt canonical accession（如 P17839）；不接受 isoform 后缀或基因名'),
        method: stringSchema('实验方法精确匹配（如 X-ray diffraction / Electron Microscopy / Solution NMR）'),
        max_resolution: {
          type: 'number',
          minimum: 0.1,
          maximum: 60,
          description: '只要分辨率不低于此值的条目（Å，越小越清晰）；NMR 等无分辨率条目会被该过滤排除',
        },
        sort: {
          type: 'string',
          enum: ['relevance', 'resolution'],
          default: 'relevance',
          description: '排序：relevance（上游默认相关度）或 resolution（分辨率升序，越清晰越前）',
        },
        rows: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ROWS,
          default: 10,
          description: `本页最多返回几个条目（1–${MAX_ROWS}；上游 Solr 用 rows 限制分组数）`,
        },
        start: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          default: 0,
          description: '跳过多少个条目，用于翻页',
        },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['query', 'organism', 'uniprot_accession', 'method', 'max_resolution', 'sort', 'rows', 'start']);
      const query = optionalText(args, 'query', 200);
      const organism = optionalText(args, 'organism', 120);
      const uniprot = args.uniprot_accession === undefined ? undefined : normalizeAccession(args.uniprot_accession);
      const method = optionalText(args, 'method', 80);
      const maxResolution = args.max_resolution === undefined ? undefined : (() => {
        const value = args.max_resolution;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.1 || value > 60) {
          throw new InvalidArgumentError('参数 max_resolution 必须是 0.1–60 的数字（Å）（尚未联网）');
        }
        return value;
      })();
      const sort = args.sort === undefined ? 'relevance' : args.sort;
      if (sort !== 'relevance' && sort !== 'resolution') {
        throw new InvalidArgumentError('参数 sort 只能是 relevance 或 resolution（尚未联网）');
      }
      if (query === undefined && organism === undefined && uniprot === undefined) {
        throw new InvalidArgumentError('query / organism / uniprot_accession 至少要给一个（尚未联网）');
      }
      const rows = integerArg(args, 'rows', 1, MAX_ROWS, 10);
      const start = integerArg(args, 'start', 0, Number.MAX_SAFE_INTEGER, 0);

      return withRequestEvidence(ctx, async (scoped) => {
        const terms: string[] = [];
        if (query !== undefined) terms.push(`(${query})`);
        if (organism !== undefined) terms.push(`organism_scientific_name:"${organism.replace(/"/g, '')}"`);
        if (uniprot !== undefined) terms.push(`uniprot_accession:${uniprot}`);
        const url = new URL(SEARCH_URL);
        url.searchParams.set('q', terms.join(' AND '));
        url.searchParams.set('wt', 'json');
        url.searchParams.set('rows', String(rows));
        url.searchParams.set('start', String(start));
        url.searchParams.set('group', 'true');
        url.searchParams.set('group.field', 'pdb_id');
        url.searchParams.set('group.limit', '1');
        url.searchParams.set('group.ngroups', 'true');
        url.searchParams.set('fl', SEARCH_FIELDS);
        if (sort === 'resolution') url.searchParams.set('sort', 'resolution asc');
        if (method !== undefined) url.searchParams.append('fq', `experimental_method:"${method.replace(/"/g, '')}"`);
        if (maxResolution !== undefined) url.searchParams.append('fq', `resolution:[0 TO ${maxResolution}]`);

        const { res, prepared } = await call(scoped, url.href, '检索');
        const page = parseSearch(res.data, prepared.url);

        const filters: string[] = [];
        if (query !== undefined) filters.push(`关键词=${query}`);
        if (organism !== undefined) filters.push(`物种=${organism}`);
        if (uniprot !== undefined) filters.push(`UniProt=${uniprot}`);
        if (method !== undefined) filters.push(`方法=${method}`);
        if (maxResolution !== undefined) filters.push(`分辨率≤${maxResolution} Å`);
        filters.push(`排序=${sort}`);

        const prefixLines: string[] = [];
        if (page.ngroups === 0) {
          prefixLines.push(
            `PDBe 实验结构检索：本次查询 0 个条目（上游 Solr matches=${page.matches}、ngroups=${page.ngroups}）。`,
            `过滤：${filters.join('；')}。`,
            '0 条不等于「PDB 里没有这个蛋白/物种」：可能被 organism/uniprot/method/分辨率过滤掉，'
              + '或关键词没有命中标题与注释；可放宽过滤后重试。',
          );
        } else if (page.hits.length === 0) {
          prefixLines.push(
            `PDBe 实验结构检索：命中 ${page.ngroups} 个条目，但 start=${start} 已越过本页末尾，本页 0 条（不是 0 条命中）。`,
            `过滤：${filters.join('；')}。`,
          );
        } else {
          prefixLines.push(
            `PDBe 实验结构检索：命中 ${page.ngroups} 个条目（去重后）；上游实体文档 ${page.matches} 条`
              + `（同一条目的多条链会重复计数，两个数不是一回事）。本页 ${page.hits.length} 个条目`
              + `（start=${start}，rows=${rows}）。`,
            `过滤：${filters.join('；')}。`,
          );
        }
        prefixLines.push(
          '口径：PDBe 是实验解析结构（X-ray / cryo-EM / NMR）；预测结构请用 AlphaFold 源。'
            + '「分辨率 未给」是上游没有值（NMR/部分 cryo-EM），不是 0 也不代表质量差。',
        );
        const prefix = prefixLines.join('\n');

        const render = (shown: number) => {
          if (page.hits.length === 0) return prefix;
          const table = renderTable(
            ['PDB', '方法', '分辨率', '物种', '标题'],
            page.hits.map((hit) => [
              hit.pdbId,
              joinList(hit.methods, '未给', 2, 30),
              fmtResolution(hit.resolution),
              joinList(hit.organisms, '未给', 2, 30),
              hit.title,
            ]),
            { maxRows: shown, maxCell: 52 },
          );
          return `${prefix}\n${table}`;
        };
        const { body: fittedBody, shown } = fit(render, Math.min(page.hits.length, MAX_SHOWN));
        const omission = shown < page.hits.length
          ? `\n…本页另有 ${page.hits.length - shown} 个条目未在正文展示（完整本页记录在 structuredContent；可增大 start 或用更小 rows 翻页）`
          : '';
        const body = utf8Bytes(`${fittedBody}${omission}`) <= MAX_BODY_BYTES ? `${fittedBody}${omission}` : fittedBody;

        return finishResult({
          body,
          res,
          prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: {
            matches: page.matches,
            ngroups: page.ngroups,
            start,
            rows,
            returned: page.hits.length,
            shown,
            hits: page.hits,
          },
          structured: {
            matches: page.matches,
            ngroups: page.ngroups,
            start,
            rows,
            returned: page.hits.length,
            shown,
            hits: page.hits,
          },
        });
      });
    },
  };

  const entryTool: ToolDefinition = {
    name: 'pdbe_entry_details',
    description:
      '按 PDB ID（4 字符，如 1rwt / 4hhb）取 PDBe 单条目详情：标题、实验方法、分辨率、R-work/R-free、'
      + '空间群与定相方法、沉积/发布/修订日期、作者、实体组分（蛋白/配体/水等）与生物学组装。'
      + '返回的是实验解析条目，不是 AlphaFold 预测模型；NMR 等条目上游没有分辨率/R-free 时原样标「未给」。'
      + '只读取元数据，不下载 PDB/mmCIF 坐标文件。',
    parameters: {
      type: 'object',
      properties: {
        pdb_id: stringSchema('4 字符 PDB ID（首位数字，如 1rwt）；大小写不敏感，不接受 UniProt accession'),
      },
      required: ['pdb_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['pdb_id']);
      const id = normalizePdbId(args.pdb_id);

      return withRequestEvidence(ctx, async (scoped) => {
        const summaryCall = await call(scoped, `${ENTRY_BASE}/summary/${id}`, `条目摘要 ${id}`);
        const summary = parseSummary(summaryCall.res.data, id, summaryCall.prepared.url);
        const experimentCall = await call(scoped, `${ENTRY_BASE}/experiment/${id}`, `条目实验 ${id}`);
        const experiment = parseExperiment(experimentCall.res.data, id, experimentCall.prepared.url);

        const lines: string[] = [
          `PDB 条目 ${id}（PDBe）：${summary.title}`,
          `- 方法：${joinList(summary.methods, '未给', 3, 40)}`
            + (summary.methodClasses.length > 0 ? `（${joinList(summary.methodClasses, '未给', 3, 20)}）` : ''),
          `- 分辨率：${fmtResolution(experiment.resolution)}`
            + (experiment.resolutionLow !== undefined ? `（低分辨率限 ${experiment.resolutionLow} Å）` : ''),
          `- R-work / R-free：${experiment.rWork === undefined ? '未给' : experiment.rWork}`
            + ` / ${experiment.rFree === undefined ? '未给' : experiment.rFree}`
            + '（仅 X-ray 条目有；不是模型置信度）',
          `- 空间群：${experiment.spacegroup ?? '未给'}`,
        ];
        if (experiment.determination !== undefined) lines.push(`- 定相/测定方法：${experiment.determination}`);
        lines.push(
          `- 沉积 / 发布 / 修订：${summary.depositionDate} / ${summary.releaseDate} / ${summary.revisionDate}`,
          `- 作者：${joinList(summary.authors, '未给', 5, 40)}`,
          `- 实体组分：${summary.entities.length === 0 ? '未给' : summary.entities.map(([key, count]) => `${key}=${count}`).join(' / ')}`,
          `- 生物学组装：${joinList(summary.assemblies, '未给', 3, 60)}`,
          `- 条目页：https://www.ebi.ac.uk/pdbe/entry/pdb/${id}`,
          '口径：resolution 未给表示上游没有该值（NMR/部分 cryo-EM），不是 0；R-free 低只说明模型与数据吻合，'
            + '不等于结构一定正确。',
        );
        const body = lines.join('\n');
        if (utf8Bytes(body) > MAX_BODY_BYTES) {
          throw new UpstreamShapeError('PDB 条目详情正文超出预算（不应发生：字段已裁剪）', {
            url: summaryCall.prepared.url,
            status: summaryCall.res.status,
            request: summaryCall.prepared.request,
          });
        }

        return finishResult({
          body,
          res: experimentCall.res,
          prepared: experimentCall.prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: {
            pdb_id: id,
            summary,
            experiment,
            summary_request: summaryCall.prepared.request,
            summary_status: summaryCall.res.status,
            summary_bytes: summaryCall.res.bodyBytes,
          },
        });
      });
    },
  };

  const uniprotTool: ToolDefinition = {
    name: 'pdbe_uniprot_structures',
    description:
      '按 UniProt canonical accession 列出 PDBe 里对应的**实验解析** PDB 条目（best_structures 映射）：'
      + '每条给出 PDB ID、链、实验方法、分辨率、该链覆盖 UniProt 序列的比例与残基区间。'
      + '用来回答「这个蛋白有没有实验结构、解析了哪一段」；coverage 是序列覆盖比例，不是结构质量或置信度。'
      + '链级映射超过一页时用 limit（1–100）+ offset 翻页，完整本页记录在 structuredContent。'
      + '与 AlphaFold 源互补：AlphaFold 给预测模型与 pLDDT，本源给实验条目与分辨率。'
      + 'accession 合法但 PDB 无对应条目时，上游 404 + 明确 no-data 消息，本工具如实报「本次没有数据」。',
    parameters: {
      type: 'object',
      properties: {
        uniprot_accession: stringSchema('UniProt canonical accession（如 P17839）；不接受基因名、PDB ID 或 isoform 后缀'),
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ROWS,
          default: 10,
          description: `本页最多展示几条链级映射（1–${MAX_ROWS}）`,
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          default: 0,
          description: '跳过多少条链级映射，用于翻页（0 起）',
        },
      },
      required: ['uniprot_accession'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['uniprot_accession', 'limit', 'offset']);
      const accession = normalizeAccession(args.uniprot_accession);
      const limit = integerArg(args, 'limit', 1, MAX_ROWS, 10);
      const offset = integerArg(args, 'offset', 0, Number.MAX_SAFE_INTEGER, 0);

      return withRequestEvidence(ctx, async (scoped) => {
        const { res, prepared } = await call(scoped, `${MAPPING_BASE}/${accession}`, `UniProt 映射 ${accession}`);
        const links = parseBestStructures(res.data, accession, prepared.url);
        const entries = new Set(links.map((link) => link.pdbId));
        const page = links.slice(offset, offset + limit);

        const pageRange = page.length === 0
          ? `offset=${offset} 已越过末尾，本页 0 条（不是 0 条映射）`
          : `取到第 ${offset + 1}–${offset + page.length} 条`;
        const prefix = links.length === 0
          ? `UniProt ${accession} 在 PDBe 本次没有实验结构映射（上游返回空数组）。`
          : `UniProt ${accession} 的实验结构：上游返回 ${links.length} 条链级映射，去重后 ${entries.size} 个 PDB 条目；`
            + `本页 offset=${offset}、limit=${limit}，${pageRange}（共 ${links.length} 条，可用 offset 翻页）。`;
        const caveat = 'coverage 是该链覆盖 UniProt 序列的比例（0–100%），不是结构质量/置信度；'
          + '低 coverage 只说明只解析了片段。分辨率「未给」是上游没有值（NMR/部分 cryo-EM），不是 0。'
          + '这些是实验解析结构；预测模型见 AlphaFold 源。';

        const render = (shown: number) => {
          if (page.length === 0) return `${prefix}\n${caveat}`;
          const table = renderTable(
            ['PDB', '链', '方法', '分辨率', '覆盖', 'UniProt 区间', '结构区间', 'tax_id'],
            page.map((link) => [
              link.pdbId,
              link.chain,
              link.method,
              fmtResolution(link.resolution),
              fmtCoverage(link.coverage),
              link.unpStart === undefined || link.unpEnd === undefined ? '未给' : `${link.unpStart}–${link.unpEnd}`,
              link.start === undefined || link.end === undefined ? '未给' : `${link.start}–${link.end}`,
              link.taxId === undefined ? '未给' : String(link.taxId),
            ]),
            { maxRows: shown, maxCell: 30 },
          );
          return `${prefix}\n${caveat}\n${table}`;
        };
        const fitted = fit(render, Math.min(page.length, limit));
        const omission = fitted.shown < page.length
          ? `\n…本页另有 ${page.length - fitted.shown} 条未在正文展示（完整本页记录在 structuredContent，可用 limit/offset 缩小页）`
          : '';
        const body = utf8Bytes(`${fitted.body}${omission}`) <= MAX_BODY_BYTES ? `${fitted.body}${omission}` : fitted.body;

        return finishResult({
          body,
          res,
          prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: {
            accession,
            links: links.length,
            entries: entries.size,
            offset,
            limit,
            shown: fitted.shown,
            page_size: page.length,
            links_detail: page,
          },
          structured: {
            accession,
            total_links: links.length,
            entries: entries.size,
            offset,
            limit,
            shown: fitted.shown,
            page_size: page.length,
            links_detail: page,
          },
        });
      });
    },
  };

  return [searchTool, entryTool, uniprotTool];
}

export const tools: ToolDefinition[] = createPdbeTools();
