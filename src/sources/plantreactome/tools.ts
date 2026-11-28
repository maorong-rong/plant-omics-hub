/**
 * Plant Reactome 四个出口：物种目录 / 通路检索 / 单通路层级与成员 / 基因反查通路。
 *
 * 上游事实（2026-11-23 本机匿名直连，证据见 fixtures/README.md 与 runs/plantreactome/）：
 *   - /data/species/all                    200 / 24,179 B / 145 条
 *   - /data/eventsHierarchy/Oryza sativa   200 / 349,766 B / 2,835 events
 *   - /data/pathways/top/Oryza sativa/     200 / 1,765 B / 6 条 top-level
 *   - /data/schema/Pathway/count           200 / 38,680（全库）；?species=Oryza sativa → 351
 *   - /data/query/R-OSA-8933811            200 / 58,800 B（含 hasEvent / isInferred / literatureReference）
 *   - /data/database/version               200 / 24
 *
 * curated vs projected：水稻是人工 curated（isInferred=false）；其余物种是 orthology 投影
 * （isInferred=true、evidenceType="inferred by electronic annotation"）。本文件所有列表/详情都把
 * 这个判读写进正文；投影通路绝不当实验证据。
 *
 * 错误信封：HTTP 404 的正文是**双层 JSON**（外层 JSON 字符串），形如
 * `"{\"code\":404,\"reason\":\"NOT_FOUND\",...}"`；core/state.ts 的哨兵匹配器负责二次解析。
 * 404 + reason=NOT_FOUND 是明确 not-found；其它 404/HTML 仍是 AMBIGUOUS_NO_DATA。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest, withRequestEvidence } from '../../core/request.js';
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const TOOL_VERSION = '1.0.0';
const LICENSE = 'CC BY 4.0（署名：Plant Reactome；标注版本 + 访问日期；改版不得使用 Plant Reactome 名称/标识符）';
const CITATION = 'Gupta P. et al. (2024) Nucleic Acids Res 52(D1):D1538-D1547, doi:10.1093/nar/gkad1052';
const VERSION_LABEL = 'Version 24（Gramene r68，2025-04）';
const MAX_SPECIES_PAGE = 50;
const MAX_COUNT_SPECIES = 5;
const MAX_SEARCH_ROWS = 50;
const MAX_HIERARCHY_BYTES = 8_000_000;
const MAX_PARTICIPANT_CHILDREN = 40;
const PARTICIPANT_TIMEOUT_MS = 20_000;
/** children/genes 展示条数上限；实际会按 1408 字节正文预算再缩。 */
const DETAIL_CHILDREN_SHOWN = 4;
const DETAIL_GENES_SHOWN = 6;

const stringSchema = (description: string): JsonSchema => ({ type: 'string', description });
const integerSchema = (description: string, minimum: number, maximum: number, fallback: number): JsonSchema => ({
  type: 'integer', minimum, maximum, default: fallback, description,
});
const booleanSchema = (description: string, fallback: boolean): JsonSchema => ({ type: 'boolean', default: fallback, description });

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

function optText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function numberField(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(url, `${what}不是有限数字`);
  return value;
}

function boolField(value: unknown, url: string, what: string): boolean {
  if (typeof value !== 'boolean') fail(url, `${what}不是布尔值`);
  return value;
}

function countLike(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d{1,9}$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** 上游检索结果里会插 `<span class="highlighting" >…</span>`；只剥标签，不改字。 */
function stripMarkup(value: string): string {
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .trim();
}

// ── 请求 ────────────────────────────────────────────────────────────────

function preparedFor(url: string) {
  return prepareRequest({ url, sourceName: manifest.displayName });
}

/**
 * 统一取 JSON；404 的 NOT_FOUND 信封是上游**有文档的 not-found 哨兵**。
 * 错误文案只由本地生成，不拼上游 message（注入面）。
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
    if (error instanceof UpstreamError && error.meta.dataState === 'NO_DATA_CONFIRMED') {
      throw new UpstreamError(
        'Plant Reactome 明确返回 not-found（HTTP 404，JSON 信封 code=404 reason=NOT_FOUND）：'
          + '该对象/检索词在源内没有记录；这不是网络失败，也不能推广成“整个源没有这条数据”',
        {
          ...error.meta,
          url: prepared.url,
          request: prepared.request,
          dataState: 'NO_DATA_CONFIRMED',
        },
      );
    }
    throw error;
  }
}

function sha256(textValue: string): string {
  return createHash('sha256').update(textValue, 'utf8').digest('hex');
}

function cacheRoot(override?: string): string {
  if (override) return override;
  const configured = process.env.PLANTOMICS_CACHE_DIR?.trim();
  const base = configured || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'plantreactome');
}

function writeCacheFile(directory: string, name: string, textValue: string): { file: string; bytes: number; sha256: string } {
  const file = path.join(directory, name);
  const partial = `${file}.part`;
  writeFileSync(partial, textValue, 'utf8');
  renameSync(partial, file);
  return { file, bytes: utf8Bytes(textValue), sha256: sha256(textValue) };
}

function versionExtra(): string {
  return `${VERSION_LABEL}；许可 ${LICENSE}`;
}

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

function optionalBool(args: Obj, key: string, fallback: boolean): boolean {
  const raw = args[key];
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'boolean') throw new InvalidArgumentError(`参数 ${key} 须为布尔值（尚未联网）`);
  return raw;
}

// ── 排序与渲染 ──────────────────────────────────────────────────────────

interface SpeciesRow {
  readonly taxId: string;
  readonly name: string;
  readonly abbreviation: string;
  readonly dbId?: number;
  readonly pathwayCount?: number;
}

function speciesRow(value: unknown, url: string): SpeciesRow {
  const record = obj(value, url, 'species/all 成员');
  const names = arrayOf(record.name, url, 'species.all.name');
  const primary = names.length > 0 ? optText(names[0]) : undefined;
  const name = optText(record.displayName) ?? primary;
  if (!name) fail(url, 'species 缺 displayName');
  const taxRaw = record.taxId;
  const taxId = typeof taxRaw === 'number' && Number.isFinite(taxRaw) ? String(taxRaw) : text(taxRaw, url, 'species.taxId');
  const abbreviation = optText(record.abbreviation) ?? '';
  return {
    taxId,
    name,
    abbreviation,
    ...(typeof record.dbId === 'number' ? { dbId: record.dbId } : {}),
  };
}

/** 按总字节预算缩小行数：不截断记录内容，只少展示。 */
function fitRows(render: (shown: number) => string, total: number): { body: string; shown: number } {
  let shown = total;
  let body = render(shown);
  while (shown > 0 && utf8Bytes(body) > MAX_BODY_BYTES) {
    shown -= 1;
    body = render(shown);
  }
  return { body, shown };
}

interface PathwayRow {
  readonly stId: string;
  readonly name: string;
  readonly type: string;
  readonly inferred: boolean | undefined;
  readonly releaseDate?: string;
}

function pathwayRow(value: unknown, url: string, what: string): PathwayRow {
  const record = obj(value, url, what);
  const stId = text(record.stId, url, `${what}.stId`);
  if (!/^R-[A-Z]{3}-\d{1,12}$/.test(stId)) fail(url, `${what}.stId 不是 R-XXX-… 形式：${stId}`);
  const name = stripMarkup(optText(record.displayName) ?? optText(record.name) ?? '');
  if (!name) fail(url, `${what}缺名称`);
  const type = optText(record.schemaClass) ?? optText(record.exactType) ?? optText(record.className) ?? 'Event';
  const inferredRaw = record.isInferred;
  if (inferredRaw !== undefined && typeof inferredRaw !== 'boolean') fail(url, `${what}.isInferred 不是布尔值`);
  return {
    stId,
    name,
    type,
    inferred: inferredRaw as boolean | undefined,
    ...(optText(record.releaseDate) === undefined ? {} : { releaseDate: optText(record.releaseDate) }),
  };
}

function curationLabel(inferred: boolean | undefined): string {
  if (inferred === true) return 'projected（投影，非实验证据）';
  if (inferred === false) return 'curated（人工审编）';
  return '未判定';
}

function dedupeByStId(rows: readonly PathwayRow[]): PathwayRow[] {
  const seen = new Set<string>();
  const out: PathwayRow[] = [];
  for (const row of rows) {
    if (seen.has(row.stId)) continue;
    seen.add(row.stId);
    out.push(row);
  }
  return out;
}

// ── 工具实现 ────────────────────────────────────────────────────────────

export interface PlantReactomeToolOptions {
  /** 覆盖落盘根目录（测试用临时目录；默认 ~/.cache/plantomics/plantreactome）。 */
  cacheRoot?: string;
  /** 可注入时钟（测试用）。 */
  now?: () => number;
}

export function createPlantReactomeTools(options: PlantReactomeToolOptions = {}): ToolDefinition[] {
  const root = cacheRoot(options.cacheRoot);
  const now = options.now ?? (() => Date.now());

  /** 物种目录：145 条一次取回，本地过滤 + 分页。 */
  const species: ToolDefinition = {
    name: 'plantreactome_species',
    description:
      '列出 Plant Reactome 的物种目录（2026-11-23 实测 145 条），按 taxId / 学名 / 缩写确认“这个物种有没有”。'
      + '每物种通路数默认不返回（上游 species/all 没有该字段，逐个扇出会变成 145 次请求）；'
      + '需要时把 include_pathway_counts 设为 true，且筛选结果 ≤5 个物种。'
      + '只给物种存在性与计数，不给通路内容；通路用 plantreactome_pathways。',
    parameters: {
      type: 'object',
      properties: {
        query: stringSchema('可选：按 taxId / 学名 / 缩写做子串过滤，例如 Oryza、4530、OSA'),
        page: integerSchema('本地分页，0 起（不是上游游标）', 0, 1_000, 0),
        size: integerSchema('每页条数，默认 20，上限 50', 1, MAX_SPECIES_PAGE, 20),
        include_pathway_counts: booleanSchema('true = 为筛选后的 ≤5 个物种各取一次 /data/schema/Pathway/count', false),
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['query', 'page', 'size', 'include_pathway_counts']);
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (query.length > 80) throw new InvalidArgumentError('参数 query 过长（上限 80 字符，尚未联网）');
      const page = optionalInt(args, 'page', 0, 0, 1_000);
      const size = optionalInt(args, 'size', 20, 1, MAX_SPECIES_PAGE);
      const withCounts = optionalBool(args, 'include_pathway_counts', false);

      return withRequestEvidence(ctx, async (scoped) => {
        const { res, prepared } = await getJson(scoped, `${API_BASE}/data/species/all`);
        const raw = arrayOf(res.data, prepared.url, 'species/all');
        if (raw.length === 0) {
          throw new UpstreamError('Plant Reactome 物种目录返回 0 条；同形态也可能由上游改版产生，不能据此判定“没有物种”', {
            url: prepared.url, request: prepared.request, status: res.status, dataState: 'AMBIGUOUS_NO_DATA',
          });
        }
        const all = raw.map((entry) => speciesRow(entry, prepared.url));
        const needle = query.toLowerCase();
        const matched = needle
          ? all.filter((row) => row.name.toLowerCase().includes(needle)
            || row.taxId === needle
            || row.abbreviation.toLowerCase() === needle
            || row.taxId.startsWith(needle))
          : all;
        if (withCounts && matched.length > MAX_COUNT_SPECIES) {
          throw new InvalidArgumentError(
            `include_pathway_counts 只对 ≤${MAX_COUNT_SPECIES} 个匹配物种开放（本次匹配 ${matched.length} 个）；`
            + '请先用 query 缩小，避免 145 次扇出（尚未发计数请求）',
          );
        }
        const counted: SpeciesRow[] = [];
        const countUrls: string[] = [];
        for (const row of matched) {
          if (!withCounts) {
            counted.push(row);
            continue;
          }
          const url = `${API_BASE}/data/schema/Pathway/count?species=${encodeURIComponent(row.name)}`;
          countUrls.push(url);
          const countRes = await getJson(scoped, url);
          const value = countLike(countRes.res.data);
          if (value === undefined) fail(url, 'Pathway/count 返回值不是非负整数');
          counted.push({ ...row, pathwayCount: value });
        }
        const start = page * size;
        const pageRows = counted.slice(start, start + size);
        const body = [
          `Plant Reactome 物种目录：上游 ${all.length} 条；${query ? `本地过滤「${query}」后 ${matched.length} 条` : '未过滤'}；`
            + `本页第 ${pageRows.length === 0 ? 0 : start + 1}–${start + pageRows.length} 条。`,
          pageRows.length === 0
            ? (query ? '本地子串没有匹配；这是本地过滤结果，不是上游“查无此物种”。' : '本页越过末尾。')
            : renderTable(
              withCounts ? ['taxId', '学名', '缩写', '通路数'] : ['taxId', '学名', '缩写'],
              pageRows.map((row) => withCounts
                ? [row.taxId, row.name, row.abbreviation, row.pathwayCount ?? '-']
                : [row.taxId, row.name, row.abbreviation]),
              { maxRows: pageRows.length, maxCell: 40 },
            ),
          matched.length > start + pageRows.length ? `还有 ${matched.length - start - pageRows.length} 条：page=${page + 1}。` : '无下一页。',
          withCounts
            ? `计数取数：${countUrls.length} 次 /data/schema/Pathway/count。`
            : '本工具默认不取每物种通路数；要计数请 include_pathway_counts=true（≤5 个物种）或用 plantreactome_pathways 查某物种。',
        ].join('\n');
        return finishResult({
          body,
          res,
          prepared,
          sourceId: manifest.id,
          raw: { total: all.length, matched: matched.length, page, size, withCounts, rows: pageRows },
          extra: versionExtra(),
        });
      });
    },
  };

  /** 通路列表：top-level 或关键词检索；标注 curated / projected。 */
  const pathways: ToolDefinition = {
    name: 'plantreactome_pathways',
    description:
      '按物种列 Plant Reactome 通路：不给 query 时返回该物种的 top-level 通路；给 query 时用上游检索按名称找通路，可分页。'
      + '每行带 curated / projected 判读：水稻是人工 curated，其余物种是 orthology 投影（projected 不是实验证据）。'
      + '同时给出该物种通路总数。只列通路，不展开反应与基因；展开用 plantreactome_pathway。',
    parameters: {
      type: 'object',
      properties: {
        species: stringSchema('学名或 taxId，例如 Oryza sativa / 4530；缩写 OSA 不被上游接受'),
        query: stringSchema('可选：通路名称关键词，例如 photosynthesis；不给则列 top-level'),
        curation: { type: 'string', enum: ['all', 'curated', 'projected'], default: 'all', description: '按 curated/projected 过滤；projected 不是实验证据' },
        page: integerSchema('检索分页，0 起', 0, 1_000, 0),
        size: integerSchema('每页条数，默认 10，上限 50', 1, MAX_SEARCH_ROWS, 10),
      },
      required: ['species'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['species', 'query', 'curation', 'page', 'size']);
      const speciesArg = stringArg(args, 'species', 120);
      if (/[\u0000-\u001f]/.test(speciesArg)) throw new InvalidArgumentError('参数 species 含控制字符（尚未联网）');
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (query.length > 120) throw new InvalidArgumentError('参数 query 过长（上限 120 字符，尚未联网）');
      const curation = args.curation ?? 'all';
      if (curation !== 'all' && curation !== 'curated' && curation !== 'projected') {
        throw new InvalidArgumentError('参数 curation 只接受 all / curated / projected（尚未联网）');
      }
      const page = optionalInt(args, 'page', 0, 0, 1_000);
      const size = optionalInt(args, 'size', 10, 1, MAX_SEARCH_ROWS);
      // upsteam 的 /search/query?species= 只认学名（4530 实测 404）；taxId 只用于 top-level 与 count。
      if (query && /^\d+$/.test(speciesArg)) {
        throw new InvalidArgumentError('关键词检索的 species 只接受学名（如 Oryza sativa）；taxId 只用于不带 query 的 top-level 查询（尚未联网）');
      }

      return withRequestEvidence(ctx, async (scoped) => {
        const speciesPath = encodeURIComponent(speciesArg);
        const topUrl = `${API_BASE}/data/pathways/top/${speciesPath}/`;
        const countUrl = `${API_BASE}/data/schema/Pathway/count?species=${encodeURIComponent(speciesArg)}`;
        const topResult = await getJson(scoped, topUrl);
        const topRaw = arrayOf(topResult.res.data, topUrl, 'pathways/top');
        const topRows = topRaw.map((entry) => pathwayRow(entry, topUrl, 'top-level 通路'));
        if (topRows.length === 0) {
          throw new UpstreamError('Plant Reactome 对该物种返回空 top-level 数组；不能据此判定“该物种没有通路”', {
            url: topUrl, request: topResult.prepared.request, status: topResult.res.status, dataState: 'AMBIGUOUS_NO_DATA',
          });
        }
        const countRes = await getJson(scoped, countUrl);
        const speciesPathways = countLike(countRes.res.data);
        if (speciesPathways === undefined) fail(countUrl, 'Pathway/count 不是非负整数');
        const allInferred = topRows.every((row) => row.inferred === true);
        const allCurated = topRows.every((row) => row.inferred === false);
        const speciesCuration: 'projected' | 'curated' | 'mixed' = allInferred ? 'projected' : allCurated ? 'curated' : 'mixed';

        let rows: PathwayRow[];
        let total: number;
        let mode: string;
        let primary: { res: HttpResult; prepared: ReturnType<typeof preparedFor> };
        if (!query) {
          rows = topRows;
          total = topRows.length;
          mode = 'top-level';
          primary = topResult;
        } else {
          const url = new URL(`${API_BASE}/search/query`);
          url.searchParams.set('query', query);
          url.searchParams.set('species', speciesArg);
          url.searchParams.set('types', 'Pathway');
          url.searchParams.set('Start row', String(page * size));
          url.searchParams.set('Number of rows to include', String(size));
          const search = await getJson(scoped, url.href);
          primary = search;
          const envelope = obj(search.res.data, url.href, 'search/query');
          const groups = arrayOf(envelope.results, url.href, 'search.results');
          const flattened: PathwayRow[] = [];
          for (const group of groups) {
            const groupRecord = obj(group, url.href, 'search.results 成员');
            const typeName = optText(groupRecord.typeName) ?? '';
            if (typeName !== 'Pathway') continue;
            for (const entry of arrayOf(groupRecord.entries, url.href, 'search group.entries')) {
              flattened.push(pathwayRow(entry, url.href, '检索命中'));
            }
          }
          rows = dedupeByStId(flattened);
          const matches = countLike(envelope.numberOfMatches);
          total = matches ?? rows.length;
          mode = `检索「${query}」`;
        }

        if (curation !== 'all') {
          rows = rows.filter((row) => {
            const label = row.inferred === undefined
              ? (speciesCuration === 'projected' ? true : speciesCuration === 'curated' ? false : undefined)
              : row.inferred;
            if (label === undefined) return false;
            return curation === 'projected' ? label : !label;
          });
        }
        const rowOffset = query ? 0 : 0;
        const shown = rows.slice(rowOffset, rowOffset + size);
        if (query && shown.length === 0) {
          // 上游 200 + 空集合（分页越界或过滤后为空）不是“不存在”，保留 data_state 由 res 判定。
        }
        const body = renderPathwaysBody({
          mode,
          speciesArg,
          speciesPathways,
          speciesCuration,
          topRows,
          rows,
          shown,
          page,
          size,
          query,
          curation,
        });
        return finishResult({
          body,
          res: primary.res,
          prepared: primary.prepared,
          sourceId: manifest.id,
          raw: {
            species: speciesArg,
            mode,
            species_pathways: speciesPathways,
            species_curation: speciesCuration,
            matched: total,
            returned: rows.length,
            page,
            size,
            rows: shown,
          },
          extra: versionExtra(),
        });
      });
    },
  };

  /** 单通路：层级摘要 + 直接子事件 + 参与者基因；明细落盘。 */
  const pathway: ToolDefinition = {
    name: 'plantreactome_pathway',
    description:
      '取单个 Plant Reactome 通路的核心字段与层级成员：GO 生物学过程（goBiologicalProcess）、事件类型/深度、直接子事件、参与者基因，并把 query/hierarchy/participants 明细落盘 + 记 sha256。'
      + '明确标注 curated / projected：isInferred=true 的投影通路不能当实验证据。'
      + '直接子事件 >40 的通路不展开参与者（上游 top-level participants 实测极慢）；请改查子通路或实体 stId。',
    parameters: {
      type: 'object',
      properties: {
        st_id: stringSchema('通路/事件的 stId，形如 R-OSA-8933811'),
        include_participants: booleanSchema('true = 取 /data/participants 并汇总参与的基因（子事件 ≤40 时）', true),
      },
      required: ['st_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['st_id', 'include_participants']);
      const stId = stringArg(args, 'st_id', 40);
      if (!/^R-[A-Z]{3}-\d{1,12}$/.test(stId)) {
        throw new InvalidArgumentError('参数 st_id 须形如 R-OSA-8933811（R- + 三字母物种代码 + 数字，尚未联网）');
      }
      const withParticipants = optionalBool(args, 'include_participants', true);

      return withRequestEvidence(ctx, async (scoped) => {
        const queryUrl = `${API_BASE}/data/query/${encodeURIComponent(stId)}`;
        const queryResult = await getJson(scoped, queryUrl);
        const record = obj(queryResult.res.data, queryUrl, 'pathway query');
        if (text(record.stId, queryUrl, 'query.stId') !== stId) fail(queryUrl, '返回的 stId 与请求不一致');
        const name = stripMarkup(text(record.displayName, queryUrl, 'query.displayName'));
        const speciesName = text(record.speciesName, queryUrl, 'query.speciesName');
        const isInferred = boolField(record.isInferred, queryUrl, 'query.isInferred');
        const evidenceType = record.evidenceType === undefined || record.evidenceType === null
          ? undefined
          : stripMarkup(optText(obj(record.evidenceType, queryUrl, 'query.evidenceType').displayName) ?? '');
        /**
         * 此前的变更：上游 `goBiologicalProcess` 是一个 GO 术语对象，
         * 原实现没有解析，答案因此缺 `GO:0007623`。字段是可选的（不是每条通路都有），
         * 缺了照实写“上游未给”，不推断成“没有 GO 注释”。
         */
        const goRaw = record.goBiologicalProcess;
        const goTerm = goRaw === undefined || goRaw === null
          ? undefined
          : obj(goRaw, queryUrl, 'query.goBiologicalProcess');
        const goAccession = goTerm === undefined ? undefined : optText(goTerm.accession);
        const goName = goTerm === undefined ? undefined : stripMarkup(optText(goTerm.displayName) ?? '');
        const goBiologicalProcess = goAccession === undefined && !goName
          ? undefined
          : `${goAccession === undefined ? '' : `GO:${goAccession} `}${goName ?? ''}`.trim();
        const summation = Array.isArray(record.summation)
          ? record.summation.map((entry) => stripMarkup(optText(obj(entry, queryUrl, 'summation 成员').displayName) ?? '')).filter(Boolean).join(' ')
          : '';
        const directChildren = record.hasEvent === undefined || record.hasEvent === null
          ? []
          : arrayOf(record.hasEvent, queryUrl, 'query.hasEvent').map((entry) => pathwayRow(entry, queryUrl, 'hasEvent 成员'));
        const literature = Array.isArray(record.literatureReference) ? record.literatureReference.length : 0;

        // 物种级 hierarchy：一次取回 349,766 B（水稻），再定位子树；超过 8 MB 不解析。
        const hierarchyUrl = `${API_BASE}/data/eventsHierarchy/${encodeURIComponent(speciesName)}`;
        let hierarchy: { counts: Record<string, number>; depth: number; subtreeEvents: number; bytes: number; done: boolean; note?: string } = {
          counts: {}, depth: 0, subtreeEvents: 0, bytes: 0, done: false,
        };
        let hierarchyText: string | undefined;
        try {
          const hierarchyResult = await getJson(scoped, hierarchyUrl, { timeoutMs: 60_000, maxTotalMs: 120_000 });
          const bytes = hierarchyResult.res.bodyBytes ?? utf8Bytes(JSON.stringify(hierarchyResult.res.data));
          if (bytes > MAX_HIERARCHY_BYTES) {
            hierarchy.note = `eventsHierarchy ${bytes} B 超过 ${MAX_HIERARCHY_BYTES} B 上限，未解析`;
          } else {
            const tree = arrayOf(hierarchyResult.res.data, hierarchyUrl, 'eventsHierarchy');
            const found = findSubtree(tree, stId);
            if (found) {
              const stats = countEvents(found.node, 0);
              hierarchy = { ...stats, subtreeEvents: stats.events, bytes, done: true };
              hierarchyText = JSON.stringify(found.node);
            } else {
              hierarchy.note = 'eventsHierarchy 里没有定位到该 stId 的子树';
            }
          }
        } catch (error) {
          // hierarchy 是摘要增强件；取不到时退回 hasEvent，不把整次查询判成失败。
          hierarchy.note = error instanceof UpstreamError
            ? `eventsHierarchy 未取到（${error.message}）`
            : 'eventsHierarchy 未取到';
        }

        const participantGenes: Array<{ identifier: string; name?: string; geneNames: string[] }> = [];
        let participantNote: string | undefined;
        let participantsText: string | undefined;
        if (!withParticipants) {
          participantNote = 'include_participants=false，未展开参与者';
        } else if (directChildren.length > MAX_PARTICIPANT_CHILDREN) {
          participantNote = `直接子事件 ${directChildren.length} > ${MAX_PARTICIPANT_CHILDREN}，未展开参与者（上游 top-level participants 实测 >60 s）`;
        } else {
          const participantsUrl = `${API_BASE}/data/participants/${encodeURIComponent(stId)}`;
          try {
            const participantsResult = await getJson(scoped, participantsUrl, {
              timeoutMs: PARTICIPANT_TIMEOUT_MS,
              maxTotalMs: PARTICIPANT_TIMEOUT_MS + 10_000,
            });
            const participantsRaw = arrayOf(participantsResult.res.data, participantsUrl, 'participants');
            participantsText = JSON.stringify(participantsResult.res.data);
            const seen = new Set<string>();
            for (const item of participantsRaw) {
              const pe = obj(item, participantsUrl, 'participants 成员');
              const refs = pe.refEntities === undefined || pe.refEntities === null
                ? []
                : arrayOf(pe.refEntities, participantsUrl, 'participants.refEntities');
              for (const refRaw of refs) {
                const ref = obj(refRaw, participantsUrl, 'refEntities 成员');
                const identifier = optText(ref.identifier);
                if (!identifier || seen.has(identifier)) continue;
                // 参与者里混有 ChEBI 小分子（ReferenceMolecule，如 ATP/ADP）；
                // 本工具只汇总“基因/蛋白”，不把化合物当基因列出来。
                const schemaClass = optText(ref.schemaClass) ?? '';
                if (!/Gene|Protein/i.test(schemaClass)) continue;
                seen.add(identifier);
                const geneNames = Array.isArray(ref.geneName)
                  ? ref.geneName.filter((value): value is string => typeof value === 'string')
                  : [];
                participantGenes.push({
                  identifier,
                  ...(optText(ref.displayName) === undefined ? {} : { name: optText(ref.displayName) as string }),
                  geneNames,
                });
              }
            }
          } catch (error) {
            participantNote = error instanceof UpstreamError
              ? `参与者未取到：${error.message}（数据状态 ${error.meta.dataState ?? '未知'}）`
              : '参与者未取到';
          }
        }

        const retrievedAt = new Date(now()).toISOString();
        const directory = path.join(root, stId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const files: Array<{ name: string; bytes: number; sha256: string }> = [];
        const queryText = JSON.stringify(queryResult.res.data);
        const queryFile = writeCacheFile(directory, 'query.json', queryText);
        files.push({ name: 'query.json', ...queryFile });
        if (hierarchyText !== undefined) {
          const hierarchyFile = writeCacheFile(directory, 'hierarchy.json', hierarchyText);
          files.push({ name: 'hierarchy.json', ...hierarchyFile });
        }
        if (participantsText !== undefined) {
          const participantsFile = writeCacheFile(directory, 'participants.json', participantsText);
          files.push({ name: 'participants.json', ...participantsFile });
        }
        const storedManifest = {
          schemaVersion: 1,
          source: manifest.id,
          source_version: VERSION_LABEL,
          license: LICENSE,
          citation: CITATION,
          st_id: stId,
          name,
          species: speciesName,
          curation: isInferred ? 'projected' : 'curated',
          ...(evidenceType === undefined ? {} : { evidence_type: evidenceType }),
          request: queryResult.prepared.request,
          url: queryResult.prepared.url,
          http_status: queryResult.res.status,
          ...(queryResult.res.bodyBytes === undefined ? {} : { body_bytes: queryResult.res.bodyBytes }),
          ...(queryResult.res.dataStateEvidence?.bodySha256 === undefined ? {} : { body_sha256: queryResult.res.dataStateEvidence.bodySha256 }),
          retrieved_at: retrievedAt,
          tool_version: TOOL_VERSION,
          files: files.map((file) => ({ name: file.name, bytes: file.bytes, sha256: file.sha256 })),
          notes: {
            hierarchy: hierarchy.done ? 'eventsHierarchy 子树' : hierarchy.note ?? '未取',
            participants: participantNote ?? '已取',
          },
        };
        const manifestFile = writeCacheFile(directory, 'manifest.json', `${JSON.stringify(storedManifest, null, 2)}\n`);
        files.push({ name: 'manifest.json', ...manifestFile });

        const body = renderPathwayBody({
          stId,
          name,
          speciesName,
          isInferred,
          evidenceType,
          ...(goBiologicalProcess === undefined ? {} : { goBiologicalProcess }),
          summation,
          literature,
          directChildren,
          hierarchy,
          participantGenes,
          participantNote,
          directory,
          files,
          queryBytes: queryResult.res.bodyBytes,
        });
        return finishResult({
          body,
          res: queryResult.res,
          prepared: queryResult.prepared,
          sourceId: manifest.id,
          raw: { stId, species: speciesName, curation: isInferred ? 'projected' : 'curated', goBiologicalProcess: goBiologicalProcess ?? null, files, hierarchy, genes: participantGenes.length },
          structured: { st_id: stId, species: speciesName, curation: isInferred ? 'projected' : 'curated', go_biological_process: goBiologicalProcess ?? null, files, hierarchy, participant_genes: participantGenes },
          extra: versionExtra(),
        });
      });
    },
  };

  /** 基因/实体 → 通路。水稻支持多种 ID；其它物种只支持实体 stId。 */
  const genePathways: ToolDefinition = {
    name: 'plantreactome_gene_pathways',
    description:
      '给定基因 ID 反查它在 Plant Reactome 参与的通路。gene_id 只支持水稻（Oryza sativa）索引：'
      + 'UniProt、RAP-DB（Os…g…）、MSU（LOC_Os…g…）或基因名；会回读 referenceEntities 核实，不做隐式 ID 映射。'
      + '其他物种（玉米 Zm00001d…、拟南芥 AT…、小麦 TraesCS…）的基因 ID 实测不被上游检索索引；'
      + '这些物种请从 plantreactome_pathway 的参与者里取实体 stId，用 entity_id 反查。投影物种的通路是 projected，不是实验证据。',
    parameters: {
      type: 'object',
      properties: {
        gene_id: stringSchema('水稻基因 ID 或基因名：UniProt / Os…g… / LOC_Os…g… / 基因名'),
        entity_id: stringSchema('物理实体 stId（R-OSA-… / R-ZMA-…），从参与者或通路工具取得；可与 species 一起用'),
        species: stringSchema('可选：entity_id 模式下按物种过滤；gene_id 模式只接受 Oryza sativa / rice / 4530'),
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['gene_id', 'entity_id', 'species']);
      const geneRaw = typeof args.gene_id === 'string' ? args.gene_id.trim() : '';
      const entityRaw = typeof args.entity_id === 'string' ? args.entity_id.trim() : '';
      if ((geneRaw && entityRaw) || (!geneRaw && !entityRaw)) {
        throw new InvalidArgumentError('必须且只能给 gene_id 或 entity_id 其中一个（尚未联网）');
      }
      const speciesArg = typeof args.species === 'string' ? args.species.trim() : '';

      return withRequestEvidence(ctx, async (scoped) => {
        if (entityRaw) {
          if (!/^R-[A-Z]{3}-\d{1,12}$/.test(entityRaw)) {
            throw new InvalidArgumentError('参数 entity_id 须形如 R-OSA-8933856（R- + 三字母物种代码 + 数字，尚未联网）');
          }
          const url = new URL(`${API_BASE}/data/pathways/low/entity/${encodeURIComponent(entityRaw)}`);
          if (speciesArg) url.searchParams.set('species', speciesArg);
          const result = await getJson(scoped, url.href, { timeoutMs: 30_000 });
          const raw = arrayOf(result.res.data, url.href, 'pathways/low/entity');
          const rows = dedupeByStId(raw.map((entry) => pathwayRow(entry, url.href, '参与的通路')));
          const body = renderGenePathwaysBody({
            input: `实体 ${entityRaw}${speciesArg ? `（${speciesArg}）` : ''}`,
            rows,
            method: '按实体 stId 直接反查 /data/pathways/low/entity',
            verifiedIds: [entityRaw],
          });
          return finishResult({
            body, res: result.res, prepared: result.prepared, sourceId: manifest.id,
            raw: { entity_id: entityRaw, species: speciesArg || null, pathways: rows },
            structured: { entity_id: entityRaw, pathways: rows },
            extra: versionExtra(),
          });
        }

        const geneId = geneRaw;
        if (geneId.length > 64 || /[\u0000-\u001f]/.test(geneId) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{1,63}$/.test(geneId)) {
          throw new InvalidArgumentError('参数 gene_id 只接受字母/数字/_.:- 组成的 2–64 字符标识符（尚未联网）');
        }
        const speciesKey = (speciesArg || 'Oryza sativa').toLowerCase();
        if (!['oryza sativa', 'rice', '4530'].includes(speciesKey)) {
          throw new InvalidArgumentError(
            'gene_id 模式只支持水稻索引（Oryza sativa / rice / 4530）；玉米/拟南芥/小麦的基因 ID 实测不被检索索引，'
            + '请改用 entity_id（尚未联网）',
          );
        }
        const url = new URL(`${API_BASE}/search/query`);
        url.searchParams.set('query', geneId);
        url.searchParams.set('species', 'Oryza sativa');
        const search = await getJson(scoped, url.href);
        const envelope = obj(search.res.data, url.href, 'search/query');
        const groups = arrayOf(envelope.results, url.href, 'search.results');
        const candidates: Array<{ stId: string; name: string }> = [];
        const allowedTypes = new Set(['Protein', 'Genes and Transcripts', 'RNA Sequence', 'Set', 'Complex']);
        for (const group of groups) {
          const groupRecord = obj(group, url.href, 'search.results 成员');
          if (!allowedTypes.has(optText(groupRecord.typeName) ?? '')) continue;
          for (const entryRaw of arrayOf(groupRecord.entries, url.href, 'search group.entries')) {
            const entry = obj(entryRaw, url.href, 'search entry');
            const stId = optText(entry.stId);
            if (!stId || !/^R-[A-Z]{3}-\d{1,12}$/.test(stId)) continue;
            if (candidates.some((candidate) => candidate.stId === stId)) continue;
            candidates.push({ stId, name: stripMarkup(optText(entry.name) ?? stId) });
            if (candidates.length >= 5) break;
          }
          if (candidates.length >= 5) break;
        }
        if (candidates.length === 0) {
          throw new UpstreamError(
            'Plant Reactome 水稻检索没有返回可反查的基因/蛋白条目（同形态也可能由检索索引变化产生，不写成“该基因不存在”）',
            { url: url.href, request: search.prepared.request, status: search.res.status, dataState: 'AMBIGUOUS_NO_DATA' },
          );
        }

        const verified: Array<{ stId: string; identifier: string; geneNames: string[] }> = [];
        for (const candidate of candidates) {
          const refUrl = `${API_BASE}/data/participants/${encodeURIComponent(candidate.stId)}/referenceEntities`;
          const refResult = await getJson(scoped, refUrl);
          const refs = arrayOf(refResult.res.data, refUrl, 'referenceEntities');
          const match = refs.find((refRaw) => {
            const ref = obj(refRaw, refUrl, 'referenceEntities 成员');
            const identifier = optText(ref.identifier) ?? '';
            const geneNames = Array.isArray(ref.geneName)
              ? ref.geneName.filter((value): value is string => typeof value === 'string')
              : [];
            const needle = geneId.toLowerCase();
            return identifier.toLowerCase() === needle
              || geneNames.some((geneName) => geneName.toLowerCase() === needle);
          });
          if (!match) continue;
          const ref = obj(match, refUrl, 'referenceEntities 成员');
          const geneNames = Array.isArray(ref.geneName)
            ? ref.geneName.filter((value): value is string => typeof value === 'string')
            : [];
          verified.push({ stId: candidate.stId, identifier: optText(ref.identifier) ?? geneId, geneNames });
        }
        if (verified.length === 0) {
          throw new UpstreamError(
            '检索命中条目，但 referenceEntities 里没有与输入 ID 相等的 identifier/geneName；拒绝按名称近似做隐式映射',
            { url: url.href, request: search.prepared.request, status: search.res.status, dataState: 'AMBIGUOUS_NO_DATA' },
          );
        }

        const collected: PathwayRow[] = [];
        let primary: { res: HttpResult; prepared: ReturnType<typeof preparedFor> } | undefined;
        let lastNotFound: UpstreamError | undefined;
        for (const entity of verified) {
          const lowUrl = `${API_BASE}/data/pathways/low/entity/${encodeURIComponent(entity.stId)}`;
          try {
            const low = await getJson(scoped, lowUrl, { timeoutMs: 30_000 });
            primary = low;
            for (const entry of arrayOf(low.res.data, lowUrl, 'pathways/low/entity')) {
              collected.push(pathwayRow(entry, lowUrl, '参与的通路'));
            }
          } catch (error) {
            // 单个实体在源内没有通路记录是 404 NOT_FOUND；不能因此中断其它同基因实体的反查。
            if (error instanceof UpstreamError && error.meta.dataState === 'NO_DATA_CONFIRMED') {
              lastNotFound = error;
              continue;
            }
            throw error;
          }
        }
        const rows = dedupeByStId(collected);
        const body = renderGenePathwaysBody({
          input: `水稻基因 ${geneId}`,
          rows,
          method: '检索 → referenceEntities 核实 → /data/pathways/low/entity',
          verifiedIds: verified.map((entity) => `${entity.identifier}（实体 ${entity.stId}）`),
          geneNames: [...new Set(verified.flatMap((entity) => entity.geneNames))],
        });
        if (!primary) {
          throw new UpstreamError(
            '检索核实到实体，但 /data/pathways/low/entity 对每个实体都返回 NOT_FOUND（源内没有这些实体所在通路的记录）；'
              + '不能据此断言“该基因不参与任何通路”',
            { ...(lastNotFound?.meta ?? { url: url.href, request: search.prepared.request }), dataState: 'NO_DATA_CONFIRMED' },
          );
        }
        return finishResult({
          body, res: primary.res, prepared: primary.prepared, sourceId: manifest.id,
          raw: { gene_id: geneId, verified, pathways: rows },
          structured: { gene_id: geneId, entities: verified, pathways: rows },
          extra: versionExtra(),
        });
      });
    },
  };

  return [species, pathways, pathway, genePathways];
}

// ── 子树与计数 ──────────────────────────────────────────────────────────

interface HierarchyNode {
  readonly stId?: string;
  readonly name?: string;
  readonly type?: string;
  readonly children?: unknown[];
}

function findSubtree(nodes: readonly unknown[], stId: string): { node: Obj } | undefined {
  for (const raw of nodes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const node = raw as Obj;
    if (node.stId === stId) return { node };
    if (Array.isArray(node.children)) {
      const found = findSubtree(node.children, stId);
      if (found) return found;
    }
  }
  return undefined;
}

function countEvents(node: unknown, depth: number): { counts: Record<string, number>; depth: number; events: number } {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return { counts: {}, depth, events: 0 };
  const record = node as Obj;
  const type = typeof record.type === 'string' && record.type.trim() ? record.type.trim() : 'Event';
  const counts: Record<string, number> = { [type]: 1 };
  let maxDepth = depth;
  let events = 1;
  if (Array.isArray(record.children)) {
    for (const child of record.children) {
      const sub = countEvents(child, depth + 1);
      for (const [key, value] of Object.entries(sub.counts)) counts[key] = (counts[key] ?? 0) + value;
      maxDepth = Math.max(maxDepth, sub.depth);
      events += sub.events;
    }
  }
  return { counts, depth: maxDepth, events };
}

// ── 正文渲染 ────────────────────────────────────────────────────────────

function renderPathwaysBody(input: {
  mode: string;
  speciesArg: string;
  speciesPathways?: number;
  speciesCuration: 'projected' | 'curated' | 'mixed';
  topRows: readonly PathwayRow[];
  rows: readonly PathwayRow[];
  shown: readonly PathwayRow[];
  page: number;
  size: number;
  query: string;
  curation: string;
}): string {
  const curationText = input.speciesCuration === 'projected'
    ? 'projected（该物种 top-level 全部 isInferred=true；投影不是实验证据）'
    : input.speciesCuration === 'curated'
      ? 'curated（该物种 top-level 全部 isInferred=false）'
      : 'mixed / 未判定';
  const header = [
    `Plant Reactome：物种 ${input.speciesArg}；物种通路总数 ${input.speciesPathways ?? '未知'}；top-level ${input.topRows.length} 条。`,
    `物种级判读：${curationText}。`,
    `本页：${input.mode}，命中 ${input.rows.length} 条，展示 ${input.shown.length} 条（page=${input.page}，size=${input.size}${input.curation !== 'all' ? `，curation=${input.curation}` : ''}）。`,
  ];
  const render = (shown: number): string => {
    const rows = input.shown.slice(0, shown);
    if (rows.length === 0) {
      return [...header, input.curation !== 'all'
        ? `本地 curation=${input.curation} 过滤后为空；这是本地筛选，不是上游“没有通路”。`
        : (input.query ? '本页没有命中；上游 200 空集合不等于“该物种没有通路”。' : '没有可展示行。')].join('\n');
    }
    const table = renderTable(
      ['stId', '名称', '类型', '判读'],
      rows.map((row) => [
        row.stId,
        row.name,
        row.type,
        row.inferred === undefined
          ? (input.speciesCuration === 'mixed' ? '未判定' : input.speciesCuration === 'projected' ? 'projected' : 'curated')
          : (row.inferred ? 'projected' : 'curated'),
      ]),
      { maxRows: shown, maxCell: 26 },
    );
    const next = input.query && (input.page + 1) * input.size < input.rows.length
      ? `下一页 page=${input.page + 1}。`
      : '无下一页。';
    return [...header, table, next].join('\n');
  };
  return fitRows(render, Math.min(input.shown.length, 20)).body;
}

function renderPathwayBody(input: {
  stId: string;
  name: string;
  speciesName: string;
  isInferred: boolean;
  evidenceType?: string;
  goBiologicalProcess?: string;
  summation: string;
  literature: number;
  directChildren: readonly PathwayRow[];
  hierarchy: { counts: Record<string, number>; depth: number; subtreeEvents: number; done: boolean; note?: string; bytes: number };
  participantGenes: ReadonlyArray<{ identifier: string; name?: string; geneNames: string[] }>;
  participantNote?: string;
  directory: string;
  files: ReadonlyArray<{ name: string; bytes: number; sha256: string }>;
  queryBytes?: number;
}): string {
  const curation = input.isInferred ? 'projected（投影，非实验证据）' : 'curated（人工审编）';
  const evidenceBits = [
    input.evidenceType ? `evidenceType=${input.evidenceType}` : undefined,
    input.isInferred && input.summation ? `summation=${input.summation.slice(0, 90)}` : undefined,
  ].filter(Boolean).join('；');
  const hierarchyText = input.hierarchy.done
    ? `事件 ${input.hierarchy.subtreeEvents}（${Object.entries(input.hierarchy.counts).map(([key, value]) => `${key} ${value}`).join(' / ')}），深度 ${input.hierarchy.depth}`
    : input.hierarchy.note ?? 'hierarchy 未取到';
  const children = input.directChildren.slice(0, DETAIL_CHILDREN_SHOWN)
    .map((child) => `${child.stId} ${child.name}`);
  const genes = input.participantGenes.slice(0, DETAIL_GENES_SHOWN)
    .map((gene) => `${gene.identifier}${gene.geneNames.length ? `（${gene.geneNames.slice(0, 3).join('/')}）` : gene.name ? `（${gene.name}）` : ''}`);
  const fileText = input.files.map((file) => `${file.name} ${file.bytes} B sha256=${file.sha256.slice(0, 12)}…`).join('；');
  const render = (childShown: number, geneShown: number): string => {
    const lines = [
      `Plant Reactome 通路：${input.name}（${input.stId}）`,
      `物种：${input.speciesName}；判读：${curation}${evidenceBits ? `；${evidenceBits}` : ''}；文献 ${input.literature} 条。`,
      `GO 生物学过程：${input.goBiologicalProcess ?? '上游未给 goBiologicalProcess（不是“没有 GO 注释”）'}。`,
      `层级：${hierarchyText}。`,
      `直接子事件（${input.directChildren.length}）：${children.slice(0, childShown).join('；') || '无记录（可能是叶子事件）'}`,
      input.participantNote
        ? `参与者：${input.participantNote}`
        : `参与者：去重基因 ${input.participantGenes.length} 个：${genes.slice(0, geneShown).join('；') || '上游未返回带 identifier 的参考实体'}`,
      `落盘：${input.directory}（${fileText}${input.queryBytes === undefined ? '' : `；query 正文 ${input.queryBytes} B`}）`,
    ];
    return lines.join('\n');
  };
  let childShown = Math.min(input.directChildren.length, DETAIL_CHILDREN_SHOWN);
  let geneShown = Math.min(input.participantGenes.length, DETAIL_GENES_SHOWN);
  let body = render(childShown, geneShown);
  while (utf8Bytes(body) > MAX_BODY_BYTES && (childShown > 0 || geneShown > 0)) {
    if (childShown > 0) childShown -= 1;
    else geneShown -= 1;
    body = render(childShown, geneShown);
  }
  return body;
}

function renderGenePathwaysBody(input: {
  input: string;
  rows: readonly PathwayRow[];
  method: string;
  verifiedIds: readonly string[];
  geneNames?: readonly string[];
}): string {
  const header = [
    `Plant Reactome 基因→通路：${input.input}；核实 ${input.verifiedIds.join('、')}${input.geneNames && input.geneNames.length ? `；基因名 ${input.geneNames.slice(0, 6).join('/')}` : ''}。`,
    `取数路径：${input.method}；命中 ${input.rows.length} 条通路。`,
    'projected = orthology 投影，不是实验证据。',
  ];
  const render = (shown: number): string => {
    const rows = input.rows.slice(0, shown);
    if (rows.length === 0) return [...header, '该实体在本次查询中没有返回所在通路；上游 200 空数组不等于“这个基因不参与任何通路”。'].join('\n');
    return [...header, renderTable(
      ['stId', '通路', '类型', '判读'],
      rows.map((row) => [
        row.stId,
        row.name,
        row.type,
        row.inferred === undefined ? '未判定' : row.inferred ? 'projected' : 'curated',
      ]),
      { maxRows: shown, maxCell: 26 },
    )].join('\n');
  };
  return fitRows(render, Math.min(input.rows.length, 12)).body;
}

export const tools: ToolDefinition[] = createPlantReactomeTools();
