/**
 * JASPAR（转录因子结合矩阵库）三个出口：motif 检索 / 单 motif 矩阵 / TF 家族成员。
 *
 * 上游事实（2026-11-23 本机匿名实测，证据见 fixtures/README.md 与 runs/jaspar/）：
 *   - 矩阵列表：GET https://jaspar.elixir.no/api/v1/matrix/?tax_group=plants
 *       200 / 2,335 B（默认 10 条/页）；`count=1745` = **植物组全部矩阵版本**；
 *       加 `version=latest` 后 `count=1100`（每个 base_id 只留最新版）。
 *   - 矩阵详情：GET https://jaspar.elixir.no/api/v1/matrix/MA0570.3/
 *       200 / 849 B；含 `pfm`（A/C/G/T 计数）、`class`/`family`、`species`、
 *       `pubmed_ids`、`uniprot_ids`、`collection`、`type`；base ID（MA0570）也接受，
 *       返回该 base 的最新版本。
 *   - 不存在的矩阵：404 / 23 B / `{"detail":"Not found."}`。这是 DRF 的通用 404，
 *       与「路径写错」同形，**不能据此写「不存在」**（六态按 AMBIGUOUS_NO_DATA 处理）。
 *   - 版本锚：GET /api/v1/releases/ → release 11（year 2026，
 *       release_date 2025-12-31，pubmed 41325984，doi 10.1093/nar/gkaf1209）。
 *   - 许可：https://jaspar.elixir.no/about/ 原文 “license CC BY 4.0”（JAS4-02）。
 *
 * 口径（写进工具描述，防止把 motif 说成调控关系）：
 *   JASPAR 给的是 **TF 结合矩阵（PFM/PWM）**，不是「某个 TF 调控某个基因」的实测关系；
 *   矩阵按 TF 名称/家族组织，**不携带任何基因模型 ID**（TraesCS… / Os… / AT…），
 *   本仓不做物种基因 ID 的隐式映射。
 *
 * 不接：按序列扫描（SCAN/PWM 打分）、TF 靶基因预测、调控网络、差异结合分析。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest } from '../../core/request.js';
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const MATRIX_LIST_URL = `${API_BASE}/matrix/`;
const RELEASE_URL = `${API_BASE}/releases/`;
const MATRIX_DETAIL_URL = (matrixId: string) => `${API_BASE}/matrix/${matrixId}/`;
/** Matrix ID 形状：`MA0570` / `MA0570.3`，UNVALIDATED 集合是 `UN1280.1`。仅形状校验，不判断是否存在。 */
const MATRIX_ID_PATTERN = /^(?:MA|UN)\d{4,6}(?:\.\d{1,4})?$/;
/** 上游 page_size 实测可到 1000，但单页 226 KB / 21.5 s；工具本地硬上限 100。 */
const MAX_PAGE_SIZE = 100;
const MAX_MOTIF_LENGTH = 100;
const DEFAULT_PAGE_SIZE = 10;
/** 家族聚合默认抓 300 条（3 页 × 100），避免宽家族把一次调用拖到 45 s 上限。 */
const DEFAULT_FAMILY_LIMIT = 300;
const MAX_FAMILY_LIMIT = 500;
const TOOL_VERSION = '1.0.0';

/**
 * JASPAR 植物组里的物种（2026-11-23 逐个 `tax_group=plants&tax_id=<id>` 实测，
 * 只列实测有矩阵的物种；`count` 是**全部版本**的矩阵数，见 runs/jaspar/plant-species.tsv）。
 *
 * 为什么不动态拉 /species/：该端点返回 59 个物种但**不带分类组**（传 tax_group 也被忽略），
 * 动态换算要把 59 个物种逐个问一遍；这里冻结实测表，新物种仍可传 tax_id。
 */
export const PLANT_SPECIES: Readonly<Record<string, { taxId: number; species: string; matrices: number }>> = Object.freeze({
  'antirrhinum majus': { taxId: 4151, species: 'Antirrhinum majus', matrices: 4 },
  'arabidopsis lyrata subsp. lyrata': { taxId: 81972, species: 'Arabidopsis lyrata subsp. lyrata', matrices: 6 },
  'arabidopsis thaliana': { taxId: 3702, species: 'Arabidopsis thaliana', matrices: 1236 },
  'cannabis sativa': { taxId: 3483, species: 'Cannabis sativa', matrices: 73 },
  'fragaria x ananassa': { taxId: 3747, species: 'Fragaria x ananassa', matrices: 2 },
  'glycine max': { taxId: 3847, species: 'Glycine max', matrices: 91 },
  'hordeum vulgare': { taxId: 4513, species: 'Hordeum vulgare', matrices: 2 },
  'lotus japonicus': { taxId: 34305, species: 'Lotus japonicus', matrices: 2 },
  'malus domestica': { taxId: 3750, species: 'Malus domestica', matrices: 1 },
  'manihot esculenta': { taxId: 3983, species: 'Manihot esculenta', matrices: 1 },
  'medicago truncatula': { taxId: 3880, species: 'Medicago truncatula', matrices: 4 },
  'nicotiana sp.': { taxId: 4094, species: 'Nicotiana sp.', matrices: 1 },
  'nicotiana tabacum': { taxId: 4097, species: 'Nicotiana tabacum', matrices: 1 },
  'oryza sativa': { taxId: 4530, species: 'Oryza sativa', matrices: 30 },
  'oryza sativa indica group': { taxId: 39946, species: 'Oryza sativa Indica Group', matrices: 1 },
  'oryza sativa japonica group': { taxId: 39947, species: 'Oryza sativa Japonica Group', matrices: 10 },
  'ostreococcus tauri': { taxId: 70448, species: 'Ostreococcus tauri', matrices: 2 },
  'petroselinum crispum': { taxId: 4043, species: 'Petroselinum crispum', matrices: 1 },
  'petunia x hybrida': { taxId: 4102, species: 'Petunia x hybrida', matrices: 1 },
  'physcomitrium patens': { taxId: 3218, species: 'Physcomitrium patens', matrices: 31 },
  'populus trichocarpa': { taxId: 3694, species: 'Populus trichocarpa', matrices: 2 },
  'prunus persica': { taxId: 3760, species: 'Prunus persica', matrices: 1 },
  'solanum lycopersicum': { taxId: 4081, species: 'Solanum lycopersicum', matrices: 51 },
  'triticum aestivum': { taxId: 4565, species: 'Triticum aestivum', matrices: 58 },
  'vitis vinifera': { taxId: 29760, species: 'Vitis vinifera', matrices: 2 },
  'zea mays': { taxId: 4577, species: 'Zea mays', matrices: 131 },
});

const SPECIES_BY_TAX_ID = new Map(Object.values(PLANT_SPECIES).map((entry) => [entry.taxId, entry]));

/** IUPAC 简并码：把「并列最高」的碱基集合写成单字母。 */
const IUPAC: Readonly<Record<string, string>> = Object.freeze({
  A: 'A', C: 'C', G: 'G', T: 'T',
  AC: 'M', AG: 'R', AT: 'W', CG: 'S', CT: 'Y', GT: 'K',
  ACG: 'V', ACT: 'H', AGT: 'D', CGT: 'B',
  ACGT: 'N',
});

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

function textOf(value: unknown, url: string, what: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UpstreamShapeError(`${what}缺失或不是非空字符串`, { url });
  }
  const chars = [...value.trim()];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function optText(value: unknown, max = 200): string | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = typeof value === 'string' ? value.trim() : String(value);
  if (!raw) return undefined;
  const chars = [...raw];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function nonNegativeInt(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new UpstreamShapeError(`${what}不是非负安全整数`, { url });
  }
  return value;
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

function optionalString(args: Obj, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new InvalidArgumentError(`参数 ${key} 必须是字符串（尚未联网）`);
  const text = value.trim();
  if (!text) throw new InvalidArgumentError(`参数 ${key} 不能为空字符串（尚未联网）`);
  if ([...text].length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  return text;
}

function integerArg(args: Obj, key: string, minimum: number, maximum: number, fallback?: number): number {
  const value = args[key] === undefined ? fallback : args[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new InvalidArgumentError(`参数 ${key} 须为 ${minimum}–${maximum} 的整数（尚未联网）`);
  }
  return value;
}

function optionalBoolean(args: Obj, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new InvalidArgumentError(`参数 ${key} 必须是布尔值（尚未联网）`);
  return value;
}

/**
 * Matrix ID 归一化：只接受 `MA0570` / `MA0570.3` 形状，统一大写。
 *
 * 为什么不接受 `MA0570 .3`、`ma0570` 之外的写法：矩阵 ID 是上游主键，宽正则会把
 * `TraesCS…` 这类基因 ID 放进来再让上游 404，用户看到的会像「矩阵不存在」。
 */
export function normalizeMatrixId(raw: unknown): string {
  if (typeof raw !== 'string') throw new InvalidArgumentError('参数 matrix_id 必须是字符串（尚未联网）');
  const value = raw.trim().toUpperCase();
  if (!MATRIX_ID_PATTERN.test(value)) {
    throw new InvalidArgumentError(
      `参数 matrix_id 必须是 JASPAR 矩阵编号（形如 MA0570、MA0570.3 或 UN1280.1），收到「${String(raw).slice(0, 40)}」`
      + '（尚未联网）',
    );
  }
  return value;
}

/**
 * 物种参数：接受植物组物种的拉丁名（大小写不敏感）或 tax_id（纯数字）。
 * 只认实测有矩阵的物种；未知物种要求直接给 tax_id，不去猜。
 */
export function resolveSpecies(raw: unknown): { taxId: number; species: string; matrices: number } {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 species 必须是非空字符串（拉丁名或 tax_id；尚未联网）');
  }
  const value = raw.trim();
  if (/^\d{3,8}$/.test(value)) {
    const hit = SPECIES_BY_TAX_ID.get(Number(value));
    if (!hit) {
      throw new InvalidArgumentError(
        `tax_id=${value} 不在 JASPAR 植物组实测物种里（${Object.values(PLANT_SPECIES).length} 个）；`
        + '若确认该物种属于植物组，请用 tax_id 前先核对 /api/v1/species/（尚未联网）',
      );
    }
    return hit;
  }
  const key = value.toLowerCase();
  const hit = PLANT_SPECIES[key];
  if (!hit) {
    const examples = Object.values(PLANT_SPECIES).slice(0, 8).map((entry) => `${entry.species}(${entry.taxId})`);
    throw new InvalidArgumentError(
      `species 未在 JASPAR 植物组实测清单内，收到「${value.slice(0, 40)}」。可用拉丁名示例：${examples.join('、')}`
      + '；也可直接传 tax_id（尚未联网）',
    );
  }
  return hit;
}

// ── 请求与解析 ──────────────────────────────────────────────────────────

interface FetchOutcome {
  res: HttpResult;
  url: string;
  prepared: ReturnType<typeof prepareRequest>;
}

/** 统一取数：200 以外一律带状态与六态抛出，不把 404/HTML 当空结果。 */
async function fetchJson(ctx: ToolContext, url: string, what: string): Promise<FetchOutcome> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  let res: HttpResult;
  try {
    res = await fetchPrepared(ctx, prepared);
  } catch (error) {
    if (error instanceof UpstreamError) {
      if (ctx.signal?.aborted) {
        throw new UpstreamError('JASPAR 调用已取消', { url: prepared.url, request: prepared.request });
      }
      throw new UpstreamError(`${error.message}（JASPAR ${what}；不能当作查无结果）`, {
        url: prepared.url,
        request: prepared.request,
        ...(error.meta.status === undefined ? {} : { status: error.meta.status }),
        ...(error.meta.attempts === undefined ? {} : { attempts: error.meta.attempts }),
        ...(error.meta.retryAfter === undefined ? {} : { retryAfter: error.meta.retryAfter }),
        ...(error.meta.contentType === undefined ? {} : { contentType: error.meta.contentType }),
        ...(error.meta.dataState === undefined ? {} : { dataState: error.meta.dataState }),
      });
    }
    throw new UpstreamError(`JASPAR ${what}请求失败，未得到可验证响应`, {
      url: prepared.url,
      request: prepared.request,
    });
  }
  if (res.status !== 200) {
    const hint = res.status === 404
      ? '上游 404：该 matrix 编号未取到（JASPAR 对不存在的编号也返回通用 404，不能当作「不存在」）；未写入落盘'
      : `JASPAR 未返回 HTTP 200（${res.status}），不能当作查无结果`;
    throw new UpstreamError(hint, {
      url: prepared.url,
      request: prepared.request,
      status: res.status,
      ...(res.dataState === undefined ? {} : { dataState: res.dataState }),
    });
  }
  if (res.bodyKind === 'empty') {
    throw new UpstreamError('JASPAR 上游返回空正文（HTTP 200，0 字节）；不能当作查无结果', {
      url: prepared.url,
      request: prepared.request,
      status: res.status,
      ...(res.dataState === undefined ? {} : { dataState: res.dataState }),
    });
  }
  return { res, url: prepared.url, prepared };
}

interface MatrixRow {
  matrixId: string;
  name: string;
  baseId: string;
  version: string;
  collection: string;
}

function parseMatrixRow(value: unknown, url: string, where: string): MatrixRow {
  const record = obj(value, url, `${where}不是对象`);
  const matrixId = textOf(record.matrix_id, url, `${where}.matrix_id`, 20);
  if (!MATRIX_ID_PATTERN.test(matrixId)) {
    throw new UpstreamShapeError(`${where}.matrix_id 不是 JASPAR 矩阵编号：${matrixId}`, { url });
  }
  const baseId = textOf(record.base_id, url, `${where}.base_id`, 20);
  if (!/^(?:MA|UN)\d{4,6}$/.test(baseId)) {
    throw new UpstreamShapeError(`${where}.base_id 不是 JASPAR base ID：${baseId}`, { url });
  }
  return {
    matrixId,
    name: textOf(record.name, url, `${where}.name`, 80),
    baseId,
    version: optText(record.version, 10) ?? 'unknown',
    collection: optText(record.collection, 20) ?? 'unknown',
  };
}

interface MatrixPage {
  count: number;
  rows: MatrixRow[];
  hasNext: boolean;
  hasPrevious: boolean;
}

function parseMatrixPage(payload: unknown, url: string): MatrixPage {
  const root = obj(payload, url, '矩阵列表响应');
  const count = nonNegativeInt(root.count, url, 'count');
  const results = arr(root.results, url, 'results');
  const rows = results.map((item, index) => parseMatrixRow(item, url, `results[${index}]`));
  if (rows.length > count) {
    throw new UpstreamShapeError(`results 长度 ${rows.length} 大于 count=${count}`, { url });
  }
  return { count, rows, hasNext: root.next !== null && root.next !== undefined, hasPrevious: root.previous !== null && root.previous !== undefined };
}

interface MatrixDetail extends MatrixRow {
  classNames: string[];
  familyNames: string[];
  species: Array<{ taxId: number; name: string }>;
  taxGroup?: string;
  dataType?: string;
  pfm: Record<string, number[]>;
  length: number;
  consensus: string;
  pubmedIds: string[];
  uniprotIds: string[];
  tffm: boolean;
}

function stringList(value: unknown, url: string, what: string): string[] {
  if (value === undefined || value === null) return [];
  return arr(value, url, what).map((item, index) => textOf(item, url, `${what}[${index}]`, 120));
}

function numberList(value: unknown, url: string, what: string): number[] {
  return arr(value, url, what).map((item, index) => {
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) {
      throw new UpstreamShapeError(`${what}[${index}] 不是非负数值`, { url });
    }
    return item;
  });
}

/**
 * 由 PFM 计数矩阵算 IUPAC 共识。
 *
 * 不取上游 HTML/SVG 里的 logo 文本：那是渲染结果，不是可复核数据。
 * 并列最高（含 count 相同）写成简并码；整列全 0 写 `N`（上游确有全 0 的补零位）。
 */
export function consensusFromPfm(pfm: Record<string, number[]>, url = MATRIX_LIST_URL): string {
  const bases = ['A', 'C', 'G', 'T'] as const;
  const lengths = bases.map((base) => pfm[base]?.length);
  if (lengths.some((length) => length === undefined || length === 0)) {
    throw new UpstreamShapeError('PFM 缺少 A/C/G/T 某一列或长度为 0', { url });
  }
  const width = lengths[0] as number;
  if (lengths.some((length) => length !== width)) {
    throw new UpstreamShapeError('PFM 的 A/C/G/T 列长度不一致', { url });
  }
  if (width > MAX_MOTIF_LENGTH) {
    throw new UpstreamShapeError(`PFM 长度 ${width} 超过本地上限 ${MAX_MOTIF_LENGTH}`, { url });
  }
  const out: string[] = [];
  for (let position = 0; position < width; position += 1) {
    const values = bases.map((base) => pfm[base]![position]!);
    const best = Math.max(...values);
    if (best === 0) {
      out.push('N');
      continue;
    }
    const letters = bases.filter((_, index) => values[index] === best).join('');
    out.push(IUPAC[letters] ?? 'N');
  }
  return out.join('');
}

export function parseMatrixDetail(payload: unknown, url: string): MatrixDetail {
  const root = obj(payload, url, '矩阵详情响应');
  const row = parseMatrixRow(root, url, '矩阵详情');
  const pfmRaw = obj(root.pfm, url, 'pfm');
  const pfm: Record<string, number[]> = {
    A: numberList(pfmRaw.A, url, 'pfm.A'),
    C: numberList(pfmRaw.C, url, 'pfm.C'),
    G: numberList(pfmRaw.G, url, 'pfm.G'),
    T: numberList(pfmRaw.T, url, 'pfm.T'),
  };
  const consensus = consensusFromPfm(pfm, url);
  const speciesRaw = root.species === undefined || root.species === null ? [] : arr(root.species, url, 'species');
  const species = speciesRaw.map((item, index) => {
    const record = obj(item, url, `species[${index}]`);
    const taxId = record.tax_id;
    if (typeof taxId !== 'number' || !Number.isSafeInteger(taxId) || taxId <= 0) {
      throw new UpstreamShapeError(`species[${index}].tax_id 不是正整数`, { url });
    }
    return { taxId, name: textOf(record.name, url, `species[${index}].name`, 80) };
  });
  if (species.length === 0) {
    throw new UpstreamShapeError('矩阵详情没有 species（JASPAR 条目至少有一个物种）', { url });
  }
  return {
    ...row,
    classNames: stringList(root.class, url, 'class'),
    familyNames: stringList(root.family, url, 'family'),
    species,
    taxGroup: optText(root.tax_group, 40),
    dataType: optText(root.type, 40),
    pfm,
    length: consensus.length,
    consensus,
    pubmedIds: stringList(root.pubmed_ids, url, 'pubmed_ids'),
    uniprotIds: stringList(root.uniprot_ids, url, 'uniprot_ids'),
    tffm: root.tffm !== null && root.tffm !== undefined,
  };
}

/**
 * 当前 release 锚点：`/api/v1/releases/` 的第一条（按 release_number 降序）。
 * 用于结果尾注与 manifest；取不到时返回 undefined，不编版本号。
 */
export async function latestRelease(ctx: ToolContext): Promise<{ release: number; year: string; releaseDate?: string; citation: string } | undefined> {
  const { res, url } = await fetchJson(ctx, RELEASE_URL, 'release 目录');
  const root = obj(res.data, url, 'release 目录响应');
  const results = arr(root.results, url, 'results');
  if (results.length === 0) return undefined;
  const first = obj(results[0], url, 'results[0]');
  const release = positiveInt(Number(first.release_number), url, 'release_number');
  return {
    release,
    year: optText(first.year, 10) ?? 'unknown',
    releaseDate: optText(first.release_date, 20),
    citation: optText(first.citation, 400) ?? 'JASPAR',
  };
}

// ── 落盘（AC-15：正文摘要，明细落盘） ──────────────────────────────────

function cacheRoot(override?: string): string {
  if (override) return override;
  const configured = process.env.PLANTOMICS_CACHE_DIR?.trim();
  const base = configured || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'jaspar');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

interface DumpedMatrix {
  path: string;
  bytes: number;
  sha256: string;
}

/**
 * 把上游详情（解析后的 `payload`）与请求 / 上游正文 sha256 落成**溯源信封**。
 *
 * 说明：落盘的是解析后的响应内容，不是上游原始字节。JSON 数字经 `JSON.parse` 后
 * `593.0` 会归一为 `593`（语义无损）；上游原体的字节数与 sha256 一并记在信封里，
 * **复核应比对 `upstream_body_sha256`，不是落盘文件的 sha256**（后者含 `retrieved_at`，每次抓取必变）。
 * 不直接存原体还因为共享层成功路径只回解析结果；原体样本另见 fixtures（同一 URL 的 verbatim 采集件）。
 */
function dumpMatrix(root: string, detail: MatrixDetail, res: HttpResult, requestUrl: string): DumpedMatrix {
  const dir = path.join(root, 'matrix');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${detail.matrixId}.json`);
  const record = {
    source: 'jaspar',
    matrix_id: detail.matrixId,
    request: requestUrl,
    retrieved_at: new Date().toISOString(),
    http_status: res.status,
    upstream_body_bytes: res.bodyBytes ?? null,
    upstream_body_sha256: res.dataStateEvidence?.bodySha256 ?? null,
    payload_relation: 'parsed-json',
    note: 'payload 是上游 JSON 的解析结果（PFM 计数 593.0 归一为 593，语义无损）；复核请比对 upstream_body_sha256，不是本文件 sha256',
    payload: res.data,
  };
  const text = `${JSON.stringify(record, null, 2)}\n`;
  writeFileSync(file, text, 'utf8');
  return { path: file, bytes: utf8Bytes(text), sha256: sha256Hex(text) };
}

// ── 输出行裁剪 ──────────────────────────────────────────────────────────

/**
 * 按 UTF-8 字节预算从尾部删行，直到正文 ≤ MAX_BODY_BYTES - reserve；不静默丢整页。
 *
 * `reserve` 是调用方在 fit 之后还要追加的固定尾行（下一页提示、工具版本行、落盘说明），
 * 不扣掉它们，`finishResult` 会在尾部截断——先被切掉的恰好就是"还有下一页"这种操作提示。
 */
function fitRows<T>(rows: T[], render: (rows: T[]) => string, reserve = 0): { text: string; shown: number } {
  const budget = MAX_BODY_BYTES - reserve;
  let shown = rows.length;
  for (;;) {
    const text = render(rows.slice(0, shown));
    if (utf8Bytes(text) <= budget) return { text, shown };
    if (shown === 0) {
      throw new InvalidArgumentError('JASPAR 输出在 1408 字节内放不下表头，请减小 page_size（未联网重试）');
    }
    shown -= 1;
  }
}

function listUrl(params: Record<string, string | number | undefined>): string {
  const url = new URL(MATRIX_LIST_URL);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    url.searchParams.set(key, String(value));
  }
  return url.href;
}

const VERSION_SCHEMA: JsonSchema = {
  type: 'string',
  enum: ['latest', 'all'],
  description: 'latest（默认）= 每个 base_id 只留最新版本；all = 连历史版本一起列（同一 TF 可能多条）',
  default: 'latest',
};

const PAGE_SCHEMA: JsonSchema = {
  type: 'integer',
  minimum: 1,
  maximum: 10_000,
  description: '页号，1 起；与 page_size 一起决定取哪一段',
  default: 1,
};

const PAGE_SIZE_SCHEMA: JsonSchema = {
  type: 'integer',
  minimum: 1,
  maximum: MAX_PAGE_SIZE,
  description: `每页条数，默认 ${DEFAULT_PAGE_SIZE}，本地上限 ${MAX_PAGE_SIZE}（上游允许更大，但单页 226 KB / 21.5 s，会撞总时长上限）`,
  default: DEFAULT_PAGE_SIZE,
};

export interface JasparToolOptions {
  /** 矩阵落盘根目录；测试注入临时目录。默认 `~/.cache/plantomics/jaspar`。 */
  cacheRoot?: string;
}

export function createJasparTools(options: JasparToolOptions = {}): ToolDefinition[] {
  const dumpRoot = cacheRoot(options.cacheRoot);
  /** release 锚点在进程内缓存 10 分钟：详情工具不必每次都多打一次 /releases/。 */
  let releaseCache: { at: number; value: Awaited<ReturnType<typeof latestRelease>> } | undefined;
  const releaseFor = async (ctx: ToolContext) => {
    if (releaseCache !== undefined && Date.now() - releaseCache.at < 10 * 60 * 1000) return releaseCache.value;
    const value = await latestRelease(ctx).catch(() => undefined);
    releaseCache = { at: Date.now(), value };
    return value;
  };

  /**
   * motif 列表：按物种 / TF 名称 / class / family 过滤。
   *
   * 列表端点只回 matrix_id/name/collection/version/base_id，**不含物种、家族、长度**；
   * `include_details=true` 时对当页每条再取一次详情（最多 10 条），把家族/物种/长度补齐。
   * 这是明确的额外请求，默认关，避免列一页就发 10 个请求。
   */
  const motifs: ToolDefinition = {
    name: 'jaspar_motifs',
    description:
      '在 JASPAR 植物组里按物种、TF 名称、TF class/family 列转录因子结合矩阵（PFM），给出 matrix_id、名称、集合、版本与总数，支持分页。'
      + 'motif 是 TF 结合矩阵，不是「某个 TF 调控某个基因」的实测关系；矩阵不带物种基因模型 ID。'
      + '列表端点本身不含家族/物种/长度，需要时用 include_details=true（当页最多 10 条）或 jaspar_motif 取单条详情。'
      + '1,745 是植物组全部矩阵版本数，version=latest 时为 1,100，不要用总数暗示覆盖所有植物。',
    parameters: {
      type: 'object',
      properties: {
        species: { type: 'string', description: '植物物种拉丁名（如 Triticum aestivum）或 tax_id（如 4565）；不填 = 整个植物组' },
        name: { type: 'string', description: 'TF 名称（上游按大小写敏感的精确匹配，如 ABF1）；不是基因 ID' },
        tf_class: { type: 'string', description: 'TF class 子串匹配，如 MADS box factors / bZIP' },
        tf_family: { type: 'string', description: 'TF family 子串匹配，如 Type II / Group A' },
        collection: { type: 'string', enum: ['CORE', 'UNVALIDATED'], description: 'JASPAR 集合：CORE（默认收录）/ UNVALIDATED' },
        version: VERSION_SCHEMA,
        page: PAGE_SCHEMA,
        page_size: PAGE_SIZE_SCHEMA,
        include_details: { type: 'boolean', default: false, description: 'true = 对当页每条再取详情补家族/物种/长度（当页最多 10 条，额外请求）' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['species', 'name', 'tf_class', 'tf_family', 'collection', 'version', 'page', 'page_size', 'include_details']);
      const species = args.species === undefined ? undefined : resolveSpecies(args.species);
      const name = optionalString(args, 'name', 80);
      const tfClass = optionalString(args, 'tf_class', 80);
      const tfFamily = optionalString(args, 'tf_family', 80);
      const collection = optionalString(args, 'collection', 20);
      if (collection !== undefined && !['CORE', 'UNVALIDATED'].includes(collection)) {
        throw new InvalidArgumentError('参数 collection 只接受 CORE / UNVALIDATED（尚未联网）');
      }
      const version = args.version === undefined ? 'latest' : args.version;
      if (version !== 'latest' && version !== 'all') {
        throw new InvalidArgumentError('参数 version 只接受 latest / all（尚未联网）');
      }
      const page = integerArg(args, 'page', 1, 10_000, 1);
      const pageSize = integerArg(args, 'page_size', 1, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE);
      const includeDetails = optionalBoolean(args, 'include_details', false);
      if (includeDetails && pageSize > 10) {
        throw new InvalidArgumentError('include_details=true 时 page_size 最多 10（每条要额外取一次详情；尚未联网）');
      }

      const url = listUrl({
        tax_group: 'plants',
        ...(species === undefined ? {} : { tax_id: species.taxId }),
        ...(name === undefined ? {} : { name }),
        ...(tfClass === undefined ? {} : { tf_class: tfClass }),
        ...(tfFamily === undefined ? {} : { tf_family: tfFamily }),
        ...(collection === undefined ? {} : { collection }),
        ...(version === 'latest' ? { version: 'latest' } : {}),
        page,
        page_size: pageSize,
      });
      const { res, prepared: listPrepared } = await fetchJson(ctx, url, '矩阵列表');
      const listing = parseMatrixPage(res.data, url);

      const details = new Map<string, MatrixDetail>();
      if (includeDetails) {
        for (const row of listing.rows) {
          const detailUrl = MATRIX_DETAIL_URL(row.matrixId);
          const fetched = await fetchJson(ctx, detailUrl, `矩阵 ${row.matrixId}`);
          details.set(row.matrixId, parseMatrixDetail(fetched.res.data, detailUrl));
        }
        if (details.size !== listing.rows.length) {
          throw new UpstreamShapeError('include_details 的详情条数与当页列表不一致', { url });
        }
      }

      const scope = [
        species === undefined ? '植物组全部物种' : `${species.species}（tax_id ${species.taxId}；实测 ${species.matrices} 条矩阵，含历史版本）`,
        name === undefined ? '' : `TF 名=${name}`,
        tfClass === undefined ? '' : `class≈${tfClass}`,
        tfFamily === undefined ? '' : `family≈${tfFamily}`,
        collection === undefined ? '' : `集合=${collection}`,
        version === 'latest' ? '仅最新版本' : '含历史版本',
      ].filter(Boolean).join('｜');

      const header = `JASPAR 植物组：命中 ${listing.count} 条（${scope}）；第 ${page} 页，每页 ${pageSize} 条。`
        + (version === 'latest' ? '' : ' 注：含历史版本时同一 TF 可能有多条，计数不是「不同 TF 数」。');

      const fixedTail = [
        listing.hasNext ? `下一页 page=${page + 1}，page_size=${pageSize}。` : '无下一页。',
        `JASPAR=${manifest.displayName}｜工具 ${TOOL_VERSION}`,
      ].join('\n');
      const reserve = utf8Bytes(`\n${fixedTail}`);
      const render = (rows: MatrixRow[]) => {
        const omitted = rows.length < listing.rows.length
          ? `（正文预算限制：本页 ${listing.rows.length} 条只展示前 ${rows.length} 条；缩小 page_size 取完整一页）`
          : '';
        if (rows.length === 0) {
          return `${header}\n列表为空（上游返回 count=${listing.count}、本页 0 条）。`
            + '空页不等于「这个物种/家族没有 motif」：可能只是页码越界或筛选词与上游 class/family 写法不一致；'
            + '请回第 1 页或换更短的筛选词再试。';
        }
        if (!includeDetails) {
          return [
            header,
            renderTable(['matrix_id', '名称', '集合', '版本'], rows.map((row) => [row.matrixId, row.name, row.collection, row.version]), { maxRows: rows.length, maxCell: 40 }),
            '家族/物种/长度不在列表端点里；要这三列请开 include_details=true（当页最多 10 条）或对单条用 jaspar_motif。',
            'motif ≠ 已验证的调控关系：这里没有「某 TF → 某靶基因」的对应。',
            omitted,
          ].filter(Boolean).join('\n');
        }
        return [
          header,
          renderTable(
            ['matrix_id', '名称', 'class', 'family', '物种', '长度', '共识'],
            rows.map((row) => {
              const detail = details.get(row.matrixId);
              if (!detail) throw new UpstreamShapeError(`详情缺失：${row.matrixId}`, { url });
              return [
                row.matrixId,
                row.name,
                detail.classNames.join('; ') || '-',
                detail.familyNames.join('; ') || '-',
                detail.species.map((item) => item.name).join('; '),
                `${detail.length} bp`,
                detail.consensus,
              ];
            }),
            { maxRows: rows.length, maxCell: 32 },
          ),
          'motif ≠ 已验证的调控关系：这里没有「某 TF → 某靶基因」的对应；矩阵不带物种基因模型 ID。',
          omitted,
        ].filter(Boolean).join('\n');
      };

      const { text, shown } = fitRows(listing.rows, render, reserve);
      const hasNext = listing.hasNext;

      return finishResult({
        body: `${text}\n${fixedTail}`,
        res,
        prepared: listPrepared,
        sourceId: manifest.id,
        raw: {
          count: listing.count,
          page,
          page_size: pageSize,
          returned: listing.rows.length,
          shown,
          has_next: hasNext,
          ...(species === undefined ? {} : { species: species.species, tax_id: species.taxId }),
          version,
          matrices: listing.rows.map((row) => ({
            matrix_id: row.matrixId,
            name: row.name,
            collection: row.collection,
            version: row.version,
            ...(details.has(row.matrixId)
              ? {
                class: details.get(row.matrixId)!.classNames,
                family: details.get(row.matrixId)!.familyNames,
                species: details.get(row.matrixId)!.species,
                length: details.get(row.matrixId)!.length,
                consensus: details.get(row.matrixId)!.consensus,
              }
              : {}),
          })),
        },
        extra: version === 'latest'
          ? '矩阵版本=latest（每个 base_id 一条）；合计 1,745 是含历史版本的计数'
          : '矩阵版本=all（含历史版本）',
      });
    },
  };

  /**
   * 单 motif 详情：PFM 计数、IUPAC 共识、class/family、物种、PubMed、版本。
   * 正文只给摘要 + 共识；完整上游 JSON 落盘并给路径/sha256（AC-15）。
   */
  const motif: ToolDefinition = {
    name: 'jaspar_motif',
    description:
      '取 JASPAR 单个转录因子结合矩阵的详情：PFM 计数、IUPAC 共识、长度、TF class/family、物种、PubMed、矩阵版本。'
      + '完整响应内容（解析后的 JSON，PFM 计数归一）与请求/上游 body sha256 落成溯源信封，正文只给摘要。'
      + 'matrix_id 用 MA0570（base，返回最新版）或 MA0570.3（指定版本）。'
      + 'motif 是 TF 结合矩阵，不是已验证的调控关系；矩阵不带物种基因模型 ID（TraesCS…/Os…/AT…）。',
    parameters: {
      type: 'object',
      properties: {
        matrix_id: { type: 'string', description: 'JASPAR 矩阵编号：MA0570（base，取最新版）或 MA0570.3（指定版本）' },
      },
      required: ['matrix_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['matrix_id']);
      const matrixId = normalizeMatrixId(args.matrix_id);
      const url = MATRIX_DETAIL_URL(matrixId);
      const { res, prepared } = await fetchJson(ctx, url, `矩阵 ${matrixId}`);
      const detail = parseMatrixDetail(res.data, url);
      const dumped = dumpMatrix(dumpRoot, detail, res, url);
      const release = await releaseFor(ctx);

      const body = [
        `JASPAR motif ${detail.matrixId}（${detail.name}）`,
        [
          `集合=${detail.collection}`,
          `类型=${detail.dataType ?? '未提供'}`,
          `版本=${detail.version}（base ${detail.baseId}）`,
          detail.taxGroup === undefined ? '' : `分类组=${detail.taxGroup}`,
        ].filter(Boolean).join('｜'),
        `TF class：${detail.classNames.join('; ') || '未提供'}｜family：${detail.familyNames.join('; ') || '未提供'}`,
        `物种：${detail.species.map((item) => `${item.name} (tax_id ${item.taxId})`).join('; ')}`,
        `长度：${detail.length} bp｜IUPAC 共识：${detail.consensus}`,
        detail.pubmedIds.length > 0 ? `上游 PubMed：${detail.pubmedIds.join(', ')}` : '上游 PubMed：未提供',
        detail.uniprotIds.length > 0 ? `UniProt：${detail.uniprotIds.join(', ')}` : 'UniProt：未提供',
        detail.tffm ? '上游另提供 TFFM（本仓只登记存在，不返回文本）' : '上游无 TFFM',
        `PFM 已落盘：${dumped.path}（${dumped.bytes} B，sha256 ${dumped.sha256}）`,
        release === undefined ? '版本锚：未取到 /api/v1/releases/（按单矩阵 version 字段）'
          : `版本锚：JASPAR release ${release.release}（${release.year}${release.releaseDate === undefined ? '' : `，release_date ${release.releaseDate}`}）`,
        '口径：motif 是 TF 结合矩阵（PFM/PWM），不是「某 TF 调控某基因」的实测关系；不做靶基因预测，也不把 TF 名映射成物种基因 ID。',
        `JASPAR=${manifest.displayName}｜工具 ${TOOL_VERSION}｜矩阵版本=${detail.version}`,
      ].join('\n');

      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        raw: {
          matrix_id: detail.matrixId,
          name: detail.name,
          base_id: detail.baseId,
          version: detail.version,
          collection: detail.collection,
          class: detail.classNames,
          family: detail.familyNames,
          species: detail.species,
          tax_group: detail.taxGroup,
          data_type: detail.dataType,
          length: detail.length,
          consensus: detail.consensus,
          pubmed_ids: detail.pubmedIds,
          uniprot_ids: detail.uniprotIds,
          tffm: detail.tffm,
          pfm: detail.pfm,
          file: dumped,
          release: release ?? null,
        },
        extra: `矩阵落实路径=${dumped.path}｜PFM ${detail.length} 列`,
      });
    },
  };

  /**
   * TF 家族：按 class / family（至少一个）列「有矩阵的 TF 成员」。
   *
   * 上游过滤是子串匹配，`count` 是矩阵数（同一 TF 可能多条版本/物种），
   * 所以输出分两件事：矩阵条数 与 不同 TF 名数——不能拿前者当成员数。
   */
  const tfFamily: ToolDefinition = {
    name: 'jaspar_tf_family',
    description:
      '按 TF class 或 family 列 JASPAR 植物组里有结合矩阵的成员（TF 名）与对应 matrix_id，用于家族级 motif 注释。'
      + 'tf_class / tf_family 至少给一个，上游按子串匹配（如 MADS box factors、bZIP、Type II）。'
      + '返回命中矩阵数与不同 TF 名数；成员 = 有矩阵的 TF 名，不代表该家族全部基因。'
      + 'motif 是结合矩阵，不是调控关系；家族名与任何物种的基因家族编号没有映射关系。',
    parameters: {
      type: 'object',
      properties: {
        tf_class: { type: 'string', description: 'TF class 子串，如 MADS box factors / bZIP；与 tf_family 至少给一个' },
        tf_family: { type: 'string', description: 'TF family 子串，如 Type II / Group A；与 tf_class 至少给一个' },
        species: { type: 'string', description: '可选的植物物种拉丁名或 tax_id；不填 = 整个植物组' },
        collection: { type: 'string', enum: ['CORE', 'UNVALIDATED'], description: 'JASPAR 集合过滤' },
        version: VERSION_SCHEMA,
        max_matrices: { type: 'integer', minimum: 50, maximum: MAX_FAMILY_LIMIT, default: DEFAULT_FAMILY_LIMIT, description: `最多聚合多少个矩阵（默认 ${DEFAULT_FAMILY_LIMIT}；超过只统计已取部分）` },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['tf_class', 'tf_family', 'species', 'collection', 'version', 'max_matrices']);
      const tfClass = optionalString(args, 'tf_class', 80);
      const tfFamily = optionalString(args, 'tf_family', 80);
      if (tfClass === undefined && tfFamily === undefined) {
        throw new InvalidArgumentError('tf_class 与 tf_family 至少给一个（尚未联网）');
      }
      const species = args.species === undefined ? undefined : resolveSpecies(args.species);
      const collection = optionalString(args, 'collection', 20);
      if (collection !== undefined && !['CORE', 'UNVALIDATED'].includes(collection)) {
        throw new InvalidArgumentError('参数 collection 只接受 CORE / UNVALIDATED（尚未联网）');
      }
      const version = args.version === undefined ? 'latest' : args.version;
      if (version !== 'latest' && version !== 'all') {
        throw new InvalidArgumentError('参数 version 只接受 latest / all（尚未联网）');
      }
      const maxMatrices = integerArg(args, 'max_matrices', 50, MAX_FAMILY_LIMIT, DEFAULT_FAMILY_LIMIT);

      const pageSize = MAX_PAGE_SIZE;
      const rows: MatrixRow[] = [];
      let total = 0;
      let page = 1;
      let lastRes: HttpResult | undefined;
      let lastUrl = '';
      let lastPrepared: ReturnType<typeof prepareRequest> | undefined;
      for (;;) {
        const url = listUrl({
          tax_group: 'plants',
          ...(species === undefined ? {} : { tax_id: species.taxId }),
          ...(tfClass === undefined ? {} : { tf_class: tfClass }),
          ...(tfFamily === undefined ? {} : { tf_family: tfFamily }),
          ...(collection === undefined ? {} : { collection }),
          ...(version === 'latest' ? { version: 'latest' } : {}),
          page,
          page_size: pageSize,
        });
        const { res, prepared } = await fetchJson(ctx, url, 'TF 家族列表');
        const listing = parseMatrixPage(res.data, url);
        lastRes = res;
        lastUrl = url;
        lastPrepared = prepared;
        total = listing.count;
        rows.push(...listing.rows);
        if (!listing.hasNext || rows.length >= maxMatrices) break;
        page += 1;
      }

      const byName = new Map<string, MatrixRow[]>();
      for (const row of rows) {
        const bucket = byName.get(row.name);
        if (bucket) bucket.push(row);
        else byName.set(row.name, [row]);
      }
      const capped = rows.length < total;
      const scope = [
        tfClass === undefined ? '' : `class≈${tfClass}`,
        tfFamily === undefined ? '' : `family≈${tfFamily}`,
        species === undefined ? '植物组全部物种' : species.species,
        collection === undefined ? '' : `集合=${collection}`,
        version === 'latest' ? '仅最新版本' : '含历史版本',
      ].filter(Boolean).join('｜');

      const header = `JASPAR 家族检索：${scope}；命中 ${total} 个矩阵${capped ? `（本次只聚合前 ${rows.length} 个，达 max_matrices=${maxMatrices} 或分页上限）` : ''}。`;
      const names = [...byName.keys()].sort((a, b) => a.localeCompare(b));
      const render = (shownNames: string[]) => [
        header,
        `不同 TF 名：${names.length} 个${capped ? '（仅统计已取部分）' : ''}；同一 TF 可能对应多个 matrix_id（物种/版本不同）。`,
        renderTable(
          ['TF 名', '矩阵数', 'matrix_id'],
          shownNames.map((name) => [name, byName.get(name)!.length, byName.get(name)!.map((row) => row.matrixId).join(', ')]),
          { maxRows: shownNames.length, maxCell: 48 },
        ),
        '成员 = 有矩阵的 TF 名，不代表该家族全部基因；JASPAR 不带物种基因模型 ID，家族名也不能直接换成基因家族编号。',
        'motif 是结合矩阵，不是已验证的调控关系；要单条共识/长度/物种用 jaspar_motif。',
        `JASPAR=${manifest.displayName}｜工具 ${TOOL_VERSION}`,
        shownNames.length < names.length
          ? `（正文预算限制：${names.length} 个 TF 名只展示前 ${shownNames.length} 个；减小 max_matrices 或加 species 收窄）`
          : '',
      ].filter(Boolean).join('\n');
      const { text, shown } = fitRows(names, render);

      if (lastRes === undefined) {
        throw new UpstreamError('JASPAR 家族检索没有取到任何响应', { url: lastUrl });
      }
      return finishResult({
        body: text,
        res: lastRes,
        prepared: lastPrepared!,
        sourceId: manifest.id,
        raw: {
          total_matrices: total,
          aggregated_matrices: rows.length,
          capped,
          distinct_names: names.length,
          shown_names: shown,
          members: names.map((name) => ({ name, matrices: byName.get(name)!.map((row) => row.matrixId) })),
        },
        extra: capped ? `家族聚合上限 ${maxMatrices}` : `家族聚合完整（${rows.length} 个矩阵）`,
      });
    },
  };

  return [motifs, motif, tfFamily];
}

export const tools: ToolDefinition[] = createJasparTools();
