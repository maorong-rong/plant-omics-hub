/**
 * OrthoDB 三个查询级出口：OG 搜索 / 单个 OG 的成员与物种分布 / 物种目录与版本。
 *
 * 上游事实（2026-11-23 本机匿名实测，证据见 fixtures/README.md 与 runs/orthodb/）：
 *   - `GET /v13/search?query=Arabidopsis&level=33090&take=5`
 *       200 / 1,094 B / 948 ms；`count=23357`，5 条 `bigdata` 全是 `at33090`。
 *   - `GET /v13/group?id=1000254at33090` 200 / 1,202 B；
 *       `phyletic_profile.present_in=3`、`species_count=413`（层级的**总物种数**）。
 *   - `GET /v13/tab?id=1000254at33090` 200 / 409 B / `text/plain`，7 列 TSV；
 *       大组实测 5,986 行 / 648,497 B，所以正文只给摘要、完整表落盘。
 *   - `GET /v13/species?clade=33090` 200 / 61,686 B / 413 个物种。
 *   - `GET /{v12,v13}/download/` 403 / 153 B（nginx）；本工具不做 bulk，
 *       403 也不当「没有数据」。
 *   - `/v13/og?id=…` 404 是**端点不存在**（api.og(id) 未实现）；`/group?id=<不存在>`
 *       是 200 + `null`。两种都不判成 `NO_DATA_CONFIRMED`。
 *
 * 工具命名 `orthodb_<动作>`，不照搬第三方 MCP 的命名或 schema。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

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
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const API_VERSION = 'v13';
/** 版本/许可尾注；每条成功返回都带，正文预算不够时也不截掉。 */
const EXTRA = '许可：CC BY 4.0（OrthoDB；Kuznetsov et al. NAR 2023, 51(D1):D445–D451, PMID 36350662）；'
  + '版本：v13 API；仅查询级，无整包镜像';

const OG_ID_PATTERN = /^\d{1,12}at\d{1,10}$/;

// ── 参数与结构校验（全部在联网前完成） ──────────────────────────────────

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
  return text;
}

function integerArg(args: Obj, key: string, minimum: number, maximum: number, fallback?: number): number {
  const value = args[key] === undefined ? fallback : args[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 ${minimum}–${maximum} 的整数（尚未联网）`);
  }
  return value;
}

/** 上游计数常用数字字符串（`"5986"`），也接受 number；缺失/非数字一律抛，不 `?? 0`。 */
function upstreamInt(value: unknown, url: string, what: string): number {
  const number = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new UpstreamShapeError(`${what} 不是非负安全整数（收到 ${JSON.stringify(value)}）`, { url });
  }
  return number;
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

function text(value: unknown, url: string, what: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UpstreamShapeError(`${what}缺失或不是非空字符串`, { url });
  }
  const flat = value.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function optText(value: unknown, max = 200): string | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = String(value).trim();
  if (!raw) return undefined;
  const chars = [...raw];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

/** OG ID 只接受 v10+ 的 `<cluster>at<taxid>`；EOG 旧编号不静默映射。 */
export function normalizeOgId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 og_id 必须是非空字符串（尚未联网）');
  }
  const id = raw.trim().toLowerCase();
  if (!OG_ID_PATTERN.test(id)) {
    const legacy = id.startsWith('eog')
      ? '；EOG… 是 v10 之前的编号，v12/v13 不保证沿用，本工具不做旧 ID 映射'
      : '';
    throw new InvalidArgumentError(
      `og_id 需为 v10+ 形式 <cluster>at<taxid>（如 389263at33090）${legacy}（尚未联网）`,
    );
  }
  return id;
}

// ── HTTP 与信封 ────────────────────────────────────────────────────────

interface PreparedCall {
  readonly res: HttpResult;
  readonly prepared: PreparedRequest;
}

async function call(
  ctx: ToolContext,
  pathname: string,
  params: Record<string, string | number> = {},
  options: { expectText?: boolean } = {},
): Promise<PreparedCall> {
  const url = new URL(`${API_BASE}${pathname}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const prepared = prepareRequest({ url: url.href, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, options.expectText ? { expectText: true } : {});
  if (res.status !== 200) {
    throw new UpstreamError(`OrthoDB 返回 HTTP ${res.status}，不能当作查无结果`, {
      url: prepared.url,
      request: prepared.request,
      status: res.status,
    });
  }
  return { res, prepared };
}

/** 统一信封 `{data,status,message}`；status 不是 ok 时抛业务错误，不当空结果。 */
function envelope(payload: unknown, url: string): Obj {
  const root = obj(payload, url, 'OrthoDB 响应');
  if (root.status !== 'ok') {
    throw new UpstreamError('OrthoDB 业务状态不是 ok，不能当作查无结果', { url });
  }
  return root;
}

/**
 * 200 + 空正文 / 空对象：共享层判 `AMBIGUOUS_NO_DATA`，源层必须在解析前拦住，
 * 否则会变成「缺字段的结构漂移」而丢掉六态证据。空正文不是「0 条」。
 */
function assertReadable(res: HttpResult, prepared: PreparedRequest, what: string): void {
  const emptyPayload = res.data === undefined || res.data === null
    || (typeof res.data === 'object' && !Array.isArray(res.data) && Object.keys(res.data as object).length === 0);
  if (res.bodyKind === 'empty' || (res.dataState === 'AMBIGUOUS_NO_DATA' && emptyPayload)) {
    throw new UpstreamError(
      `OrthoDB ${what}在 HTTP 200 下没有可判定的数据载荷（空正文/空对象），不能当作查无结果`,
      {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        dataState: res.dataState ?? 'AMBIGUOUS_NO_DATA',
      },
    );
  }
}

// ── search ─────────────────────────────────────────────────────────────

interface OgHit {
  readonly id: string;
  readonly name: string;
  readonly levelName: string;
  readonly geneCount: number;
  readonly presentIn: number;
}

interface SearchPage {
  readonly total: number;
  readonly returned: number;
  readonly pageEmpty: boolean;
  readonly hits: readonly OgHit[];
}

/** 解析 `/search`；`data:null + count:"0"` 是空命中，`count>0 + data:null` 是本页越过末尾。 */
export function parseSearch(payload: unknown, url: string): SearchPage {
  const root = envelope(payload, url);
  const total = upstreamInt(root.count, url, 'search.count');
  const data = root.data;
  const bigdata = root.bigdata;

  if (total === 0) {
    if (data !== null && !(Array.isArray(data) && data.length === 0)) {
      throw new UpstreamShapeError('search.count=0 但 data 不是 null/空数组', { url });
    }
    return { total, returned: 0, pageEmpty: false, hits: [] };
  }

  if (data === null) {
    if (bigdata !== null) throw new UpstreamShapeError('search.data=null 但 bigdata 不是 null', { url });
    return { total, returned: 0, pageEmpty: true, hits: [] };
  }

  const ids = arr(data, url, 'search.data');
  if (ids.length === 0) {
    if (bigdata !== null && bigdata !== undefined && (!Array.isArray(bigdata) || bigdata.length > 0)) {
      throw new UpstreamShapeError('search.data 为空但 bigdata 非空', { url });
    }
    return { total, returned: 0, pageEmpty: true, hits: [] };
  }
  if (bigdata === null || bigdata === undefined) {
    throw new UpstreamShapeError('search.data 非空但 bigdata 缺失', { url });
  }
  const records = arr(bigdata, url, 'search.bigdata');
  if (records.length !== ids.length) {
    throw new UpstreamShapeError(
      `search.bigdata 长度 ${records.length} 与 data 长度 ${ids.length} 不一致`,
      { url },
    );
  }

  const hits = records.map((raw, index) => {
    const record = obj(raw, url, `search.bigdata[${index}]`);
    const id = text(record.id, url, `search.bigdata[${index}].id`, 60).toLowerCase();
    if (!OG_ID_PATTERN.test(id)) {
      throw new UpstreamShapeError(`search.bigdata[${index}].id=${id} 不是当前 OG ID 形式`, { url });
    }
    if (String(ids[index]).toLowerCase() !== id) {
      throw new UpstreamShapeError(`search.bigdata[${index}] 与 data 的顺序/身份不一致`, { url });
    }
    return {
      id,
      name: text(record.name, url, `search.bigdata[${index}].name`, 120),
      levelName: text(record.level_name, url, `search.bigdata[${index}].level_name`, 60),
      geneCount: upstreamInt(record.gene_count, url, `search.bigdata[${index}].gene_count`),
      presentIn: upstreamInt(record.present_in, url, `search.bigdata[${index}].present_in`),
    };
  });
  return { total, returned: hits.length, pageEmpty: false, hits };
}

// ── group / tab ────────────────────────────────────────────────────────

interface GroupInfo {
  readonly id: string;
  readonly name: string;
  readonly taxId: number;
  readonly levelName: string;
  readonly geneCount: number;
  readonly presentIn: number;
  readonly speciesCount: number;
  readonly singleCopy: number;
  readonly multiCopy: number;
  readonly interpro: readonly { id: string; description: string; count: number }[];
  readonly evolutionaryRate?: number;
}

export function parseGroup(payload: unknown, ogId: string, url: string): GroupInfo {
  if (payload === null) {
    const error = new UpstreamShapeError(
      'OrthoDB /group 对该 OG 返回 HTTP 200 + JSON null：上游没有给出可判定的 OG 记录；'
        + '不把它判成「OG 不存在」（跨版本 ID 也可能这样）',
      { url, status: 200, dataState: 'AMBIGUOUS_NO_DATA' },
    );
    error.dataState = 'AMBIGUOUS_NO_DATA';
    throw error;
  }
  const root = envelope(payload, url);
  if (root.data === null) {
    const error = new UpstreamShapeError(
      'OrthoDB /group 对该 OG 返回 HTTP 200 + JSON null：上游没有给出可判定的 OG 记录；'
        + '不把它判成「OG 不存在」（跨版本 ID 也可能这样）',
      { url, status: 200, dataState: 'AMBIGUOUS_NO_DATA' },
    );
    error.dataState = 'AMBIGUOUS_NO_DATA';
    throw error;
  }
  const data = obj(root.data, url, '/group 的 data');
  const id = text(data.id, url, '/group data.id', 60).toLowerCase();
  if (id !== ogId) {
    throw new UpstreamShapeError(`/group 返回 id=${id}，与请求的 ${ogId} 不一致`, { url });
  }
  const profile = obj(data.phyletic_profile, url, '/group data.phyletic_profile');
  const interproRaw = data.interpro_domains;
  const interpro = Array.isArray(interproRaw)
    ? interproRaw.slice(0, 5).map((raw, index) => {
      const item = obj(raw, url, `/group data.interpro_domains[${index}]`);
      return {
        id: text(item.id, url, `interpro_domains[${index}].id`, 40),
        description: optText(item.description, 120) ?? '',
        count: upstreamInt(item.count, url, `interpro_domains[${index}].count`),
      };
    })
    : [];
  return {
    id,
    name: text(data.name, url, '/group data.name', 120),
    taxId: upstreamInt(data.tax_id, url, '/group data.tax_id'),
    levelName: text(data.level_name, url, '/group data.level_name', 60),
    geneCount: upstreamInt(profile.gene_count, url, '/group phyletic_profile.gene_count'),
    presentIn: upstreamInt(profile.present_in, url, '/group phyletic_profile.present_in'),
    speciesCount: upstreamInt(profile.species_count, url, '/group phyletic_profile.species_count'),
    singleCopy: upstreamInt(profile.single_copy, url, '/group phyletic_profile.single_copy'),
    multiCopy: upstreamInt(profile.multi_copy, url, '/group phyletic_profile.multi_copy'),
    interpro,
    ...(typeof data.evolutionary_rate === 'number' && Number.isFinite(data.evolutionary_rate)
      ? { evolutionaryRate: data.evolutionary_rate }
      : {}),
  };
}

interface TabRow {
  readonly organismTaxId: string;
  readonly organismName: string;
  readonly geneId: string;
  readonly description: string;
}

interface TabTable {
  readonly rows: readonly TabRow[];
  readonly species: readonly { taxid: string; name: string; count: number; genes: readonly string[] }[];
  /** 同一物种内 `pub_gene_id` 重复的行数；它是符号/公共编号，不是唯一键。 */
  readonly repeatedGeneIdRows: number;
}

const TAB_HEADER = [
  'pub_og_id', 'og_name', 'level_taxid', 'organism_taxid', 'organism_name', 'pub_gene_id', 'description',
] as const;

/** 严格解析 `/tab` 的 7 列 TSV；表头不对/行数不满/身份不符一律抛，不降级成空表。 */
export function parseTab(textBody: string, ogId: string, url: string): TabTable {
  const textValue = textBody.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd();
  if (!textValue) throw new UpstreamShapeError('OrthoDB /tab 返回空正文（0 字节）', { url });
  const lines = textValue.split('\n');
  if (lines.length < 2) throw new UpstreamShapeError('OrthoDB /tab 只有表头、没有成员行', { url });
  const header = lines[0]!.split('\t');
  if (header.length !== TAB_HEADER.length || header.some((name, index) => name !== TAB_HEADER[index])) {
    throw new UpstreamShapeError(
      `OrthoDB /tab 表头不是约定的 7 列（收到 ${header.join('|').slice(0, 120)}）`,
      { url },
    );
  }

  const seen = new Set<string>();
  let repeatedGeneIdRows = 0;
  const species = new Map<string, { taxid: string; name: string; count: number; genes: string[] }>();
  const rows: TabRow[] = [];
  for (const [index, line] of lines.entries()) {
    if (index === 0) continue;
    const fields = line.split('\t');
    if (fields.length !== TAB_HEADER.length) {
      throw new UpstreamShapeError(`/tab 第 ${index + 1} 行不是 7 列`, { url });
    }
    const rowOg = fields[0]!;
    const levelTaxId = fields[2]!;
    const organismTaxId = fields[3]!;
    const organismName = fields[4]!;
    const geneId = fields[5]!;
    if (rowOg !== ogId) {
      throw new UpstreamShapeError(`/tab 第 ${index + 1} 行 OG=${rowOg}，与请求 ${ogId} 不一致`, { url });
    }
    if (!/^\d+$/.test(levelTaxId ?? '')) {
      throw new UpstreamShapeError(`/tab 第 ${index + 1} 行 level_taxid 不是数字`, { url });
    }
    if (!/^\d+_\d+$/.test(organismTaxId ?? '')) {
      throw new UpstreamShapeError(`/tab 第 ${index + 1} 行 organism_taxid 不是 taxid_version`, { url });
    }
    if (!organismName || !geneId) {
      throw new UpstreamShapeError(`/tab 第 ${index + 1} 行缺少物种名或基因 ID`, { url });
    }
    /**
     * `pub_gene_id` **不是唯一键**：389263at33090 实测 5,986 行里 `(39946_0, LRIT1)` 出现多次，
     * 因为 LRIT1 是基因符号，不同组装/描述的记录共用它。不能按它去重或判重复，
     * 只能计数并在正文提示；真正区分靠 organism_taxid + pub_gene_id + description。
     */
    const key = `${organismTaxId}\t${geneId}`;
    if (seen.has(key)) repeatedGeneIdRows += 1;
    else seen.add(key);
    const row: TabRow = {
      organismTaxId,
      organismName,
      geneId,
      description: optText(fields[6], 160) ?? '',
    };
    rows.push(row);
    const entry = species.get(organismTaxId);
    if (entry) entry.count += 1;
    else species.set(organismTaxId, { taxid: organismTaxId, name: organismName, count: 1, genes: [] });
    if (species.get(organismTaxId)!.genes.length < 3) species.get(organismTaxId)!.genes.push(geneId);
  }

  if (rows.length === 0) throw new UpstreamShapeError('OrthoDB /tab 没有成员行', { url });
  return {
    rows,
    species: [...species.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    repeatedGeneIdRows,
  };
}

// ── 输出与落盘 ─────────────────────────────────────────────────────────

/** 在正文字节上限内逐步减少展示行；返回实际展示数。 */
function fit(render: (shown: number) => string, maximum: number): { body: string; shown: number } {
  let shown = maximum;
  while (shown > 0 && utf8Bytes(render(shown)) > MAX_BODY_BYTES) shown -= 1;
  return { body: render(shown), shown };
}

function cacheRoot(override?: string): string {
  if (override) return override;
  const configured = process.env.PLANTOMICS_CACHE_DIR?.trim();
  const base = configured
    || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'orthodb');
}

function writeAtomically(target: string, content: string): void {
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, content, 'utf8');
  renameSync(temporary, target);
}

interface CacheWrite {
  readonly tsvPath: string;
  readonly manifestPath: string;
  readonly sha256: string;
  readonly bytes: number;
}

function writeMembers(
  root: string,
  ogId: string,
  tabText: string,
  details: Obj,
): CacheWrite {
  mkdirSync(root, { recursive: true });
  const tsvPath = path.join(root, `${ogId}.tsv`);
  const manifestPath = path.join(root, `${ogId}.manifest.json`);
  const sha256 = createHash('sha256').update(tabText, 'utf8').digest('hex');
  writeAtomically(tsvPath, tabText);
  writeAtomically(manifestPath, `${JSON.stringify({
    source: 'orthodb',
    og_id: ogId,
    format: 'tsv',
    tab_separated_columns: TAB_HEADER,
    file: tsvPath,
    sha256,
    body_bytes: utf8Bytes(tabText),
    ...details,
    license: 'CC BY 4.0',
    citation: 'Kuznetsov et al., Nucleic Acids Res 2023;51(D1):D445–D451; PMID 36350662; doi:10.1093/nar/gkac998',
    api_version: API_VERSION,
  }, null, 2)}\n`);
  return { tsvPath, manifestPath, sha256, bytes: utf8Bytes(tabText) };
}

// ── 工具：createOrthodbTools ───────────────────────────────────────────

export interface OrthodbToolOptions {
  /** 成员表落盘目录；测试注入临时目录，生产默认 `$XDG_CACHE_HOME/plantomics/orthodb`。 */
  cacheRoot?: string;
  now?: () => number;
}

export function createOrthodbTools(options: OrthodbToolOptions = {}): ToolDefinition[] {
  const now = options.now ?? (() => Date.now());

  const searchTool: ToolDefinition = {
    name: 'orthodb_search',
    description:
      '在 OrthoDB（v13）按关键词、基因 ID 或物种搜索直系同源组（OG），返回 OG ID、层级、基因数与物种数。'
      + '要 Viridiplantae 的 OG 必须传 level=33090；只给 query 会混入 Eukaryota 等更高层级的 OG。'
      + 'OG 是直系同源组，不等于 Pfam/InterPro 结构域家族，也不等于 MADS-box 这类基因家族。'
      + '只查询级，不提供整包下载/全库镜像。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '文本查询：基因/蛋白名、关键词、外部 ID 或 OG ID；与 species/level 至少给一个',
        },
        species: {
          type: 'string',
          description: '物种过滤：NCBI taxid、clade taxid，或 OrthoDB leaf taxon（如 3702_0）；可逗号分隔',
        },
        level: {
          type: 'integer',
          minimum: 1,
          description: 'orthology level 的 NCBI taxid；Viridiplantae=33090。不同 level 的 OG 不能直接比',
        },
        take: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 10,
          description: '本页最多返回几个 OG（本地上限 50；上游默认 100）',
        },
        skip: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          default: 0,
          description: '跳过多少条命中，用于翻页；skip 越过末尾时正文会单独说明',
        },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['query', 'species', 'level', 'take', 'skip']);
      const query = optionalText(args, 'query', 200);
      const species = optionalText(args, 'species', 200);
      const level = args.level === undefined ? undefined : integerArg(args, 'level', 1, Number.MAX_SAFE_INTEGER);
      if (query === undefined && species === undefined && level === undefined) {
        throw new InvalidArgumentError('query / species / level 至少要给一个（尚未联网）');
      }
      const take = integerArg(args, 'take', 1, 50, 10);
      const skip = integerArg(args, 'skip', 0, Number.MAX_SAFE_INTEGER, 0);

      return withRequestEvidence(ctx, async (scoped) => {
        const params: Record<string, string | number> = { take, skip };
        if (query !== undefined) params.query = query;
        if (species !== undefined) params.species = species;
        if (level !== undefined) params.level = level;
        const { res, prepared } = await call(scoped, `/${API_VERSION}/search`, params);
        assertReadable(res, prepared, 'search 响应');
        const page = parseSearch(res.data, prepared.url);
        if (page.returned > take) {
          throw new UpstreamShapeError(`search 返回 ${page.returned} 条，超过请求的 take=${take}`, {
            url: prepared.url,
          });
        }

        const levelLine = level === undefined
          ? '未限定 level：结果可能含 Eukaryota（2759）等更高层级的 OG；要 Viridiplantae 请传 level=33090。'
          : `level=${level}${level === 33090 ? '（Viridiplantae）' : ''}。`;
        const warning = 'OG 是直系同源组（共同祖先基因的全部后代），不等于 Pfam/InterPro 结构域家族，也不等于 MADS-box 等基因家族。';

        let prefix: string;
        if (page.total === 0) {
          prefix = [
            `OrthoDB v13 搜索：上游 status=ok、count=0；本次查询没有匹配的 OG。${levelLine}`,
            '0 条不等于该关键词在 OrthoDB 全库没有记录：可能被 species/level 过滤掉，或关键词没有命中 OG 名称/注释。',
            warning,
          ].join('\n');
        } else if (page.pageEmpty) {
          prefix = [
            `OrthoDB v13 搜索：上游 count=${page.total}；skip=${skip} 已越过本页末尾，本页 0 条（不是 0 条命中）。${levelLine}`,
            warning,
          ].join('\n');
        } else {
          prefix = [
            `OrthoDB v13 搜索：上游 count=${page.total}；本页 ${page.returned} 条（skip=${skip}，take=${take}）。${levelLine}`,
            warning,
          ].join('\n');
        }

        const render = (shown: number) => {
          if (page.hits.length === 0) return prefix;
          const table = renderTable(
            ['OG ID', '名称', '层级', '基因数', '物种数'],
            page.hits.map((hit) => [hit.id, hit.name, hit.levelName, hit.geneCount, hit.presentIn]),
            { maxRows: shown, maxCell: 44 },
          );
          return `${prefix}\n${table}`;
        };
        const { body, shown } = fit(render, page.hits.length);
        return finishResult({
          body,
          res,
          prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: {
            api_version: API_VERSION,
            total: page.total,
            returned: page.returned,
            shown,
            skipped: skip,
            take,
            page_empty: page.pageEmpty,
            hits: page.hits,
          },
        });
      });
    },
  };

  const ogTool: ToolDefinition = {
    name: 'orthodb_og',
    description:
      '取 OrthoDB（v13）单个直系同源组（OG）的注释、成员与物种分布；完整成员 TSV 落盘，正文只给摘要。'
      + 'OG 是直系同源组，不等于 Pfam/InterPro 结构域家族；成员 pub_gene_id 是物种内公共编号/符号（不保证唯一），不能跨物种当模型 ID。'
      + '只接受 v10+ 的 <cluster>at<taxid>；不提供整包下载/全库镜像。',
    parameters: {
      type: 'object',
      properties: {
        og_id: {
          type: 'string',
          description: 'OrthoDB OG ID，v10+ 形式 <cluster>at<taxid>，如 389263at33090',
        },
      },
      required: ['og_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['og_id']);
      const ogId = normalizeOgId(args.og_id);

      return withRequestEvidence(ctx, async (scoped) => {
        const groupCall = await call(scoped, `/${API_VERSION}/group`, { id: ogId });
        assertReadable(groupCall.res, groupCall.prepared, '/group 响应');
        const info = parseGroup(groupCall.res.data, ogId, groupCall.prepared.url);

        const tabCall = await call(scoped, `/${API_VERSION}/tab`, { id: ogId }, { expectText: true });
        assertReadable(tabCall.res, tabCall.prepared, '/tab 响应');
        if (typeof tabCall.res.data !== 'string') {
          throw new UpstreamShapeError('/tab 响应不是文本', { url: tabCall.prepared.url });
        }
        const table = parseTab(tabCall.res.data, ogId, tabCall.prepared.url);
        const retrievedAt = new Date(now()).toISOString();
        const written = writeMembers(options.cacheRoot === undefined ? cacheRoot() : cacheRoot(options.cacheRoot), ogId, tabCall.res.data, {
          group_url: groupCall.prepared.url,
          group_request: groupCall.prepared.request,
          tab_url: tabCall.prepared.url,
          tab_request: tabCall.prepared.request,
          retrieved_at: retrievedAt,
          level_name: info.levelName,
          og_name: info.name,
          group_gene_count: info.geneCount,
          group_present_in: info.presentIn,
          level_species_count: info.speciesCount,
          row_count: table.rows.length,
          species_count: table.species.length,
        });

        const geneMismatch = table.rows.length !== info.geneCount
          ? `（⚠ group 报 gene_count=${info.geneCount}，与成员行数不一致；已原样落盘，不当作完整成员表）`
          : '';
        const speciesMismatch = table.species.length !== info.presentIn
          ? `（⚠ group 报 present_in=${info.presentIn}，与成员表物种数不一致）`
          : '';
        const interproLine = info.interpro.length > 0
          ? `InterPro 注释：${info.interpro.map((item) => `${item.id}${item.description ? ` ${item.description}` : ''}（${item.count}）`).join('；')}`
          : 'InterPro 注释：上游未给';
        const repeated = table.repeatedGeneIdRows > 0
          ? `（其中 ${table.repeatedGeneIdRows} 行 pub_gene_id 在同一物种内重复，它是符号/公共编号、不是唯一键）`
          : '';
        const prefix = [
          `OrthoDB OG ${ogId}（${info.name}）`,
          `层级：${info.levelName}（taxid ${info.taxId}）；基因 ${info.geneCount}；` +
            `组内物种 ${info.presentIn}（层级总物种 ${info.speciesCount}）；单拷贝 ${info.singleCopy} / 多拷贝 ${info.multiCopy}。`,
          interproLine,
          `成员表已落盘：${written.tsvPath}（${written.bytes} B；sha256 ${written.sha256.slice(0, 16)}…；` +
            `${table.rows.length} 行 / ${table.species.length} 个物种）${repeated}${geneMismatch}${speciesMismatch}`,
          '口径：OG 是直系同源组，不等于 Pfam/InterPro 结构域家族；pub_gene_id 是上游给的物种内公共编号/符号（可能是组装 ID，也可能是 LRIT1 这类基因符号），**不保证唯一**，也不能跨物种当模型 ID；v12/v13 的 OG ID 不保证继承。',
        ].join('\n');

        const render = (shownSpecies: number, shownMembers: number) => {
          const parts = [prefix];
          if (shownSpecies > 0) {
            parts.push(renderTable(
              ['物种', 'taxon_id', '基因数'],
              table.species.map((item) => [item.name, item.taxid, item.count]),
              { maxRows: shownSpecies, maxCell: 36 },
            ));
          }
          if (shownMembers > 0) {
            parts.push(renderTable(
              ['物种', '基因 ID'],
              table.rows.map((row) => [row.organismName, row.geneId]),
              { maxRows: shownMembers, maxCell: 40 },
            ));
          }
          return parts.join('\n');
        };

        const maximumSpecies = Math.min(table.species.length, 5);
        const maximumMembers = Math.min(table.rows.length, 5);
        let speciesShown = maximumSpecies;
        let membersShown = maximumMembers;
        while (
          speciesShown > 0 || membersShown > 0
            ? utf8Bytes(render(speciesShown, membersShown)) > MAX_BODY_BYTES
            : false
        ) {
          if (membersShown >= speciesShown && membersShown > 0) membersShown -= 1;
          else if (speciesShown > 0) speciesShown -= 1;
          else break;
        }
        const body = render(speciesShown, membersShown);

        return finishResult({
          body,
          res: tabCall.res,
          prepared: tabCall.prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: {
            api_version: API_VERSION,
            og_id: ogId,
            name: info.name,
            level_name: info.levelName,
            tax_id: info.taxId,
            gene_count: info.geneCount,
            present_in: info.presentIn,
            level_species_count: info.speciesCount,
            single_copy: info.singleCopy,
            multi_copy: info.multiCopy,
            interpro: info.interpro,
            member_rows: table.rows.length,
            member_species: table.species.length,
            repeated_pub_gene_id_rows: table.repeatedGeneIdRows,
            species_distribution: table.species,
            members: table.rows.slice(0, 50),
            cache: {
              tsv: written.tsvPath,
              manifest: written.manifestPath,
              sha256: written.sha256,
              bytes: written.bytes,
            },
          },
        });
      });
    },
  };

  const speciesTool: ToolDefinition = {
    name: 'orthodb_species',
    description:
      '列 OrthoDB（v13）Viridiplantae 等 clade 下的可用物种（taxon_id = taxid_version）并报版本口径：'
      + '当前默认 release 与 v12 旧版是否仍提供。物种目录不等于本仓已逐物种验证；'
      + '也不返回基因、序列或整包下载。',
    parameters: {
      type: 'object',
      properties: {
        clade: {
          type: 'integer',
          minimum: 1,
          default: 33090,
          description: 'NCBI clade taxid；默认 33090（Viridiplantae）。目录可能很大，正文只展示前 take 条',
        },
        keyword: {
          type: 'string',
          description: '按学名做本地子串过滤（不区分大小写）；空/不传 = 整个 clade',
        },
        take: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 15,
          description: '正文最多展示几个物种；完整目录计数照实报',
        },
        include_legacy: {
          type: 'boolean',
          default: true,
          description: '是否顺带查 v12 旧版 release_id（只查版本串，不查 v12 物种目录）',
        },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['clade', 'keyword', 'take', 'include_legacy']);
      const clade = integerArg(args, 'clade', 1, Number.MAX_SAFE_INTEGER, 33090);
      const keyword = optionalText(args, 'keyword', 80);
      const take = integerArg(args, 'take', 1, 50, 15);
      const includeLegacy = args.include_legacy === undefined
        ? true
        : typeof args.include_legacy === 'boolean'
          ? args.include_legacy
          : (() => { throw new InvalidArgumentError('参数 include_legacy 必须是布尔值（尚未联网）'); })();

      return withRequestEvidence(ctx, async (scoped) => {
        const releaseLine: string[] = [];
        let current: string | undefined;
        let v13: string | undefined;
        let v12: string | undefined;
        let legacyReason: string | undefined;

        const release = async (version: 'v12' | 'v13' | 'current', required: boolean) => {
          try {
            const { res, prepared } = await call(scoped, `/${version}/orthodb_release_id`);
            assertReadable(res, prepared, `${version} release_id 响应`);
            if (typeof res.data !== 'string' || !/^v\d+\.\d+/.test(res.data.trim())) {
              throw new UpstreamShapeError(`${version} release_id 不是版本串`, { url: prepared.url });
            }
            return res.data.trim();
          } catch (error) {
            if (required) throw error;
            legacyReason = error instanceof UpstreamError
              ? `HTTP ${error.meta.status ?? '传输失败'}`
              : error instanceof Error ? error.message : '未知错误';
            return undefined;
          }
        };

        v13 = await release('v13', true);
        current = await release('current', false);
        if (includeLegacy) v12 = await release('v12', false);
        releaseLine.push(
          current === undefined
            ? `当前默认：本次未取到 /current release_id；v13 路径 = ${v13}。`
            : `当前默认：${current}（/current）；v13 路径 = ${v13}。`,
        );
        if (includeLegacy) {
          releaseLine.push(
            v12 === undefined
              ? `v12 旧版：本次未取到 release_id（${legacyReason ?? '请求失败'}），不能据此说 v12 不存在。`
              : `v12 旧版：${v12}（仍可访问；本工具只查 v13 物种目录，不把 v12 ID 映射到 v13）。`,
          );
        }

        const { res, prepared } = await call(scoped, `/${API_VERSION}/species`, { clade });
        assertReadable(res, prepared, 'species 响应');
        const root = envelope(res.data, prepared.url);
        const rawSpecies = root.data === null ? [] : arr(root.data, prepared.url, 'species.data');
        const species = rawSpecies.map((item, index) => {
          const record = obj(item, prepared.url, `species.data[${index}]`);
          const taxonId = text(record.taxon_id, prepared.url, `species.data[${index}].taxon_id`, 40);
          if (!/^\d+_\d+$/.test(taxonId)) {
            throw new UpstreamShapeError(`species.data[${index}].taxon_id 不是 taxid_version`, { url: prepared.url });
          }
          return {
            name: text(record.sciname, prepared.url, `species.data[${index}].sciname`, 100),
            taxonId,
            assembly: optText(record.organism_id, 80),
          };
        });
        const matched = keyword === undefined
          ? species
          : species.filter((item) => item.name.toLowerCase().includes(keyword.toLowerCase()));
        const cladeLine = clade === 33090
          ? 'Viridiplantae（clade=33090）'
          : `clade=${clade}`;
        const prefix = [
          `OrthoDB 版本：${releaseLine.join(' ')}`,
          `物种目录（${API_VERSION}，${cladeLine}）：共 ${species.length} 个 OrthoDB 物种；taxon_id 是 taxid_version（如 3702_0），不是裸 NCBI taxid，也不是基因 ID。`,
          ...(keyword === undefined
            ? []
            : [`关键词「${keyword}」本地匹配 ${matched.length} 个。`]),
          '上游没有给发布日期：release_id 只有版本串；本仓不推断日期，也不按目录规模声称已逐物种验证。',
        ].join('\n');

        const render = (shown: number) => {
          if (matched.length === 0) return prefix;
          return `${prefix}\n${renderTable(
            ['学名', 'taxon_id', '组装'],
            matched.map((item) => [item.name, item.taxonId, item.assembly]),
            { maxRows: shown, maxCell: 48 },
          )}`;
        };
        const { body, shown } = fit(render, Math.min(matched.length, take));

        return finishResult({
          body,
          res,
          prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: {
            api_version: API_VERSION,
            releases: { current, v13, v12: includeLegacy ? v12 : undefined },
            clade,
            total: species.length,
            matched: matched.length,
            shown,
            take,
            species: matched.slice(0, 50),
          },
        });
      });
    },
  };

  return [searchTool, ogTool, speciesTool];
}

export const tools: ToolDefinition[] = createOrthodbTools();
