import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { utf8Bytes } from '../../core/format.js';
import { fetchPrepared, finishResult, prefitBudget, MAX_TAIL_BYTES, prepareRequest } from '../../core/request.js';
import type { PreparedRequest } from '../../core/request.js';
import type { DataStateEvidence } from '../../core/state.js';
import type { HttpResult, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

/**
 * OrthoFinder 直系同源组出口（WheatOmics `/api/orthofinder/*`）。
 *
 * 设计约束全部来自 2026-11-16 的只读探测（`docs/orthofinder-probe-2026-11-16/`）：
 *   - 最大组 OG0000001 的 `search` 是 31.8 MB / 62,867 个成员，整树 2.16 MB；
 *     **不能把这种响应交给调用方**，所以 tree/alignment 先数成员，超 max_genes 直接拒绝。
 *   - `members` 不带 `sub` 时只回 `Other`（OG0000001：1,385 / 62,867）；
 *     本工具在内部循环 A/B/D/Other 四次再合并。
 *   - 目录 106 项与树/成员标签没有官方映射；本文件集中做归一化，映射不出的原样保留并标 unmapped。
 *   - 200 也可能是错误（`{"error":"Orthogroup was not found."}`）；必须与「查无数据」分开。
 *   - 上游没有 ortholog/paralog 分类字段；`neighborhood` 只给查询基因所在基因组的 ±5 邻居，
 *     **不是**跨 106 个装配的全基因组锚点表，不能补 P-05。
 */

const DEFAULT_MAX_GENES = 200;
const MAX_GENES = 1000;
const MAX_QUERY_CHARS = 100;
const INCLUDES = ['summary', 'members', 'tree', 'alignment'] as const;
const SUBS = ['A', 'B', 'D', 'Other'] as const;

type Include = (typeof INCLUDES)[number];
type Sub = (typeof SUBS)[number];

interface ResolvedArgs {
  query: string;
  include: Include;
  sub?: Sub;
  maxGenes: number;
  cluster?: number;
  isOg: boolean;
}

interface Coverage {
  species_count: number;
  catalog_total: number;
  genome_type_count: number;
  species: string[];
  unmapped: boolean;
  unmapped_genome_types: string[];
}

interface Exchange {
  prepared: PreparedRequest;
  res: HttpResult;
}

interface RequestLog {
  requests: string[];
}

function endpoint(path: string, query: Record<string, string | number | undefined>): string {
  const url = new URL(`${manifest.apiBase}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function positiveIntIn(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

/** 参数校验：本地失败、未发请求 → invoke 会标 PARAM_ERROR。 */
function resolveArgs(args: Record<string, unknown>): ResolvedArgs {
  const rawQuery = args.query;
  if (typeof rawQuery !== 'string') throw new InvalidArgumentError('query 必须是基因 ID 或 OG 编号（字符串）');
  const query = rawQuery.trim();
  if (!query) throw new InvalidArgumentError('query 不能为空');
  if ([...query].length > MAX_QUERY_CHARS) {
    throw new InvalidArgumentError(`query 过长（${[...query].length} 字符，上限 ${MAX_QUERY_CHARS}）`);
  }
  // 允许 106 个装配里的各种 ID 形式（大小写、点、下划线、连字符），但不允许空白/控制字符。
  if (!/^[^\s\u0000-\u001f\u007f]+$/u.test(query)) {
    throw new InvalidArgumentError('query 不能包含空白或控制字符；请传单个基因 ID 或 OG 编号');
  }

  const include = (args.include ?? 'summary') as Include;
  if (!INCLUDES.includes(include)) {
    throw new InvalidArgumentError(`include 只接受 ${INCLUDES.join(' / ')}，收到「${String(args.include)}」`);
  }

  let sub: Sub | undefined;
  if (args.sub !== undefined && args.sub !== null && args.sub !== '') {
    if (typeof args.sub !== 'string' || !SUBS.includes(args.sub as Sub)) {
      throw new InvalidArgumentError(`sub 只接受 ${SUBS.join(' / ')}，收到「${String(args.sub)}」`);
    }
    sub = args.sub as Sub;
  }
  if (sub !== undefined && include !== 'members') {
    throw new InvalidArgumentError('sub 只在 include=members 时有效；summary/tree/alignment 不接受 sub');
  }

  let maxGenes = DEFAULT_MAX_GENES;
  const rawMax = args.max_genes;
  if (rawMax !== undefined && rawMax !== null && !(typeof rawMax === 'string' && rawMax.trim() === '')) {
    const value = Number(rawMax);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new InvalidArgumentError(`max_genes 须为 1–${MAX_GENES} 的整数，收到「${String(rawMax)}」`);
    }
    if (value > MAX_GENES) {
      throw new InvalidArgumentError(
        `max_genes=${value} 超过上限 ${MAX_GENES}；本仓不放宽到 ${MAX_GENES} 以上，请改用 include=summary/members 或分批查询`,
      );
    }
    maxGenes = value;
  }

  let cluster: number | undefined;
  const rawCluster = args.cluster;
  if (rawCluster !== undefined && rawCluster !== null && !(typeof rawCluster === 'string' && rawCluster.trim() === '')) {
    const value = Number(rawCluster);
    if (!Number.isSafeInteger(value) || value < 1 || value > 7) {
      throw new InvalidArgumentError(`cluster 须为 1–7 的整数（不传表示全 OG），收到「${String(rawCluster)}」`);
    }
    cluster = value;
  }
  if (cluster !== undefined && include !== 'tree' && include !== 'alignment') {
    throw new InvalidArgumentError('cluster 只在 include=tree/alignment 时有效');
  }

  const isOg = /^OG\d+$/.test(query.toUpperCase());
  if (/^OG/i.test(query) && !isOg) {
    throw new InvalidArgumentError('query 以 OG 开头时必须是 OG + 数字（例如 OG0022445）');
  }
  return { query: isOg ? query.toUpperCase() : query, include, sub, maxGenes, cluster, isOg };
}

// ── 请求与错误分支 ────────────────────────────────────────────────────────

async function getJson(
  ctx: ToolContext,
  url: string,
  presentation: Record<string, unknown>,
  log: RequestLog,
): Promise<Exchange> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName, presentation });
  const res = await fetchPrepared(ctx, prepared);
  log.requests.push(prepared.request);
  return { prepared, res };
}

async function getText(
  ctx: ToolContext,
  url: string,
  presentation: Record<string, unknown>,
  log: RequestLog,
): Promise<Exchange> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName, presentation });
  const res = await fetchPrepared(ctx, prepared, { expectText: true });
  log.requests.push(prepared.request);
  return { prepared, res };
}

function shape(message: string, res: HttpResult): UpstreamShapeError {
  return new UpstreamShapeError(message, { url: res.url, status: res.status, attempts: res.attempts });
}

function sentinelError(message: string, res: HttpResult, proseError: string): UpstreamError {
  const evidence: DataStateEvidence = {
    state: 'NO_DATA_SENTINEL',
    url: res.url,
    status: res.status,
    bodyBytes: res.bodyBytes ?? 0,
    shape: 'error_envelope',
    sentinel: `WheatOmics OrthoFinder 200 error="${proseError.slice(0, 120)}"`,
    proseError: proseError.slice(0, 200),
  };
  return new UpstreamError(message, {
    url: res.url,
    status: res.status,
    attempts: res.attempts,
    contentType: res.contentType,
    dataState: 'NO_DATA_SENTINEL',
    dataStateEvidence: evidence as unknown as Record<string, unknown>,
  });
}

/** 成员数超过本地 max_genes：不是上游无数据，是参数上限拒绝；用 PARAM_ERROR 让调用方看清。 */
function overLimitError(count: number, maxGenes: number): InvalidArgumentError {
  const error = new InvalidArgumentError(
    `这个组有 ${count} 个成员，超过上限 M=${maxGenes}；请改用 include=summary 或 include=members，`
    + `或把 max_genes 调大（上限 ${MAX_GENES}）。tree/alignment 不返回大组全文。`,
  );
  error.dataState = 'PARAM_ERROR';
  return error;
}

/**
 * 上游 `search` / `members` 的 200 也可能是错误对象。必须按输入类型说清是「基因不在索引」
 * 还是「OG 不存在」，不能统一报「查询失败」，也不能当成空数据。
 */
function assertNoBusinessError(res: HttpResult, args: ResolvedArgs): void {
  const data = res.data;
  if (!isPlainObject(data)) throw shape('上游响应不是 JSON 对象——契约可能已变', res);
  if (!('error' in data)) return;
  const raw = data.error;
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw shape('上游响应含空的 error 字段——无法判断是查无还是改版', res);

  if (args.isOg) {
    throw sentinelError(
      `OG 编号 ${args.query.toUpperCase()} 在 OrthoFinder 索引里不存在（上游 200 + error="${text}"）；`
      + '请检查 OG 编号；这不代表上游整个库不可用。',
      res,
      text,
    );
  }
  throw sentinelError(
    `该基因 ID 在 OrthoFinder 索引里不存在（上游 200 + error="${text}"）；`
    + '**这不代表该基因不存在**——OrthoFinder 只索引已纳入的 106 个装配，ID 形式/后缀或装配覆盖都可能不同。',
    res,
    text,
  );
}

// ── 物种名归一化 ──────────────────────────────────────────────────────────

/**
 * 目录名 ↔ 树/成员标签的已知别名。
 *
 * 这些不是猜测：2026-11-16 实测目录 `jagger_PGSBv2` 在树/成员里写作 `jagger`，
 * `norin61_PGSBv2.1` 写作 `norin61`，其余 PGSB 装配同理；`Renan` 在目录里只登记为 `Renan_v2`。
 * 规则同时写进工具描述，调用方不必读源码。
 */
const ASSEMBLY_ALIASES: Readonly<Record<string, string>> = {
  jagger: 'jagger_PGSBv2',
  norin61: 'norin61_PGSBv2.1',
  arinalrfor: 'arinalrfor.PGSBv2.1',
  julius: 'julius.PGSBv2',
  lancer: 'lancer_PGSBv2',
  landmark: 'landmark_PGSBv2.1',
  mace: 'mace_PGSBv2',
  mattis: 'mattis_PGSBv2',
  stanley: 'stanley_PGSBv2',
  spelta: 'spelta_PGSBv2',
  Renan: 'Renan_v2',
};

const SUBGENOME_SUFFIX = /^(.*)_([A-Za-z]{1,3})_subgenome$/;
const LEYMUS_HAP = /^Leymus_chinensis_hap([12])_(Ns|Xm)$/;

export class SpeciesNormalizer {
  readonly #catalog: readonly string[];
  readonly #known: ReadonlySet<string>;

  constructor(catalog: readonly string[]) {
    this.#catalog = catalog;
    this.#known = new Set(catalog);
  }

  get catalogTotal(): number {
    return this.#catalog.length;
  }

  /** 返回目录里的物种名；映射不出返回 undefined（调用方必须保留原标签并标 unmapped）。 */
  normalize(genomeType: string): string | undefined {
    const raw = genomeType.trim();
    if (this.#known.has(raw)) return raw;
    const match = SUBGENOME_SUFFIX.exec(raw);
    if (!match) {
      const direct = ASSEMBLY_ALIASES[raw];
      return direct !== undefined && this.#known.has(direct) ? direct : undefined;
    }
    const base = match[1]!;
    const sub = match[2]!;
    for (const candidate of [base, `${base}_${sub}`]) {
      if (this.#known.has(candidate)) return candidate;
    }
    const alias = ASSEMBLY_ALIASES[base];
    if (alias !== undefined && this.#known.has(alias)) return alias;
    // 目录写作 `Leymus_chinensis_Ns_hap1`，树/成员标签写作 `Leymus_chinensis_hap1_Ns_subgenome`：
    // 后缀剥离后 base 只有 `Leymus_chinensis_hap1`，亚基因组字母在 sub 里，必须拼回去再换词序。
    const leymus = LEYMUS_HAP.exec(`${base}_${sub}`) ?? LEYMUS_HAP.exec(base);
    if (leymus) {
      const swapped = `Leymus_chinensis_${leymus[2]}_hap${leymus[1]}`;
      if (this.#known.has(swapped)) return swapped;
    }
    return undefined;
  }

  coverage(genomeTypes: Iterable<string>): Coverage {
    const unique = [...new Set([...genomeTypes].map((value) => value.trim()).filter(Boolean))].sort();
    const species = new Set<string>();
    const unmapped: string[] = [];
    for (const genomeType of unique) {
      const mapped = this.normalize(genomeType);
      if (mapped === undefined) unmapped.push(genomeType);
      else species.add(mapped);
    }
    return {
      species_count: species.size,
      catalog_total: this.catalogTotal,
      genome_type_count: unique.length,
      species: [...species].sort((a, b) => a.localeCompare(b)),
      unmapped: unmapped.length > 0,
      unmapped_genome_types: unmapped,
    };
  }
}

async function fetchCatalog(ctx: ToolContext, log: RequestLog): Promise<SpeciesNormalizer> {
  const url = endpoint('/orthofinder/search', { action: 'species_catalog' });
  const { res } = await getJson(ctx, url, { action: 'species_catalog' }, log);
  if (res.status !== 200 || !isPlainObject(res.data)) {
    throw shape('物种目录响应不是 200 JSON 对象', res);
  }
  const species = res.data.species;
  if (!Array.isArray(species) || species.length === 0) {
    throw shape('物种目录缺少非空 species 数组——无法判断目录规模与名称映射', res);
  }
  for (const [index, value] of species.entries()) {
    if (typeof value !== 'string' || !value.trim()) {
      throw shape(`物种目录第 ${index + 1} 项不是非空字符串——上游契约可能已变`, res);
    }
  }
  return new SpeciesNormalizer(species as string[]);
}

// ── 上游结构 ──────────────────────────────────────────────────────────────

interface SearchPayload {
  orthogroup: string;
  gene_count: number;
  sub_counts: Record<Sub, number>;
  query_cluster: number | null;
  tree?: string;
  genomeTypes: string[];
  cluster_gene_count?: number;
  cluster_sub_counts?: Record<string, number>;
}

function parseSubCounts(value: unknown, geneCount: number, res: HttpResult): Record<Sub, number> {
  if (!isPlainObject(value)) throw shape('search 响应缺少 sub_counts 对象——无法给出亚基因组计数', res);
  const out = {} as Record<Sub, number>;
  let sum = 0;
  for (const sub of SUBS) {
    const count = nonNegativeInt(value[sub]);
    if (count === undefined) throw shape(`search 的 sub_counts.${sub} 不是非负整数——上游契约可能已变`, res);
    out[sub] = count;
    sum += count;
  }
  if (sum !== geneCount) {
    throw shape(`上游自相矛盾：sub_counts 合计 ${sum}，但 gene_count=${geneCount}；不挑一个当真值`, res);
  }
  return out;
}

function parseSearch(res: HttpResult): SearchPayload {
  const data = res.data;
  if (!isPlainObject(data)) throw shape('search 响应不是 JSON 对象', res);
  const orthogroupRaw = data.orthogroup;
  if (typeof orthogroupRaw !== 'string' || !/^OG\d+$/.test(orthogroupRaw.trim())) {
    throw shape('search 响应缺少合法的 orthogroup——上游契约可能已变', res);
  }
  const orthogroup = orthogroupRaw.trim();
  const geneCount = nonNegativeInt(data.gene_count);
  if (geneCount === undefined) throw shape('search 响应缺少非负整数 gene_count——无法判断组成员数', res);
  const subCounts = parseSubCounts(data.sub_counts, geneCount, res);

  let queryCluster: number | null = null;
  if (data.query_cluster !== undefined && data.query_cluster !== null) {
    const value = positiveIntIn(data.query_cluster, 1, 7);
    if (value === undefined) throw shape('search 的 query_cluster 既不是 1–7 整数也不是 null——上游契约可能已变', res);
    queryCluster = value;
  }

  const labelMap = data.tree_label_map;
  if (!isPlainObject(labelMap)) throw shape('search 响应缺少 tree_label_map——无法计算该组的物种覆盖', res);
  const genomeTypes: string[] = [];
  for (const [key, value] of Object.entries(labelMap)) {
    if (!isPlainObject(value)) throw shape(`tree_label_map[${key}] 不是对象——上游契约可能已变`, res);
    const genomeType = value.genome_type;
    if (typeof genomeType !== 'string' || !genomeType.trim()) {
      throw shape(`tree_label_map[${key}] 缺少 genome_type——无法计算物种覆盖`, res);
    }
    genomeTypes.push(genomeType);
  }

  const tree = typeof data.tree === 'string' && data.tree.trim() ? data.tree : undefined;
  const clusterGeneCount = nonNegativeInt(data.cluster_gene_count);
  let clusterSubCounts: Record<string, number> | undefined;
  if (isPlainObject(data.cluster_sub_counts)) {
    const parsed: Record<string, number> = {};
    for (const [key, value] of Object.entries(data.cluster_sub_counts)) {
      const count = nonNegativeInt(value);
      if (count === undefined) throw shape(`cluster_sub_counts.${key} 不是非负整数`, res);
      parsed[key] = count;
    }
    clusterSubCounts = parsed;
  }
  return {
    orthogroup,
    gene_count: geneCount,
    sub_counts: subCounts,
    query_cluster: queryCluster,
    tree,
    genomeTypes,
    cluster_gene_count: clusterGeneCount,
    cluster_sub_counts: clusterSubCounts,
  };
}

interface MemberSet {
  items: Record<string, string[]>;
  count: number;
}

function parseMembers(res: HttpResult): MemberSet {
  const data = res.data;
  if (!isPlainObject(data)) throw shape('members 响应不是 JSON 对象', res);
  const items = data.items;
  if (!isPlainObject(items)) throw shape('members 响应缺少 items 对象——上游契约可能已变', res);
  const out: Record<string, string[]> = {};
  let count = 0;
  for (const [genomeType, genes] of Object.entries(items)) {
    if (!Array.isArray(genes)) throw shape(`members.items[${genomeType}] 不是数组——上游契约可能已变`, res);
    const clean: string[] = [];
    for (const [index, gene] of genes.entries()) {
      if (typeof gene !== 'string' || !gene.trim()) {
        throw shape(`members.items[${genomeType}][${index}] 不是非空字符串——不能静默丢弃`, res);
      }
      clean.push(gene.trim());
    }
    out[genomeType] = clean;
    count += clean.length;
  }
  return { items: out, count };
}

async function fetchMembers(
  ctx: ToolContext,
  og: string,
  sub: Sub,
  log: RequestLog,
): Promise<{ members: MemberSet; exchange: Exchange }> {
  const url = endpoint('/orthofinder/search', { action: 'members', og, sub });
  const exchange = await getJson(ctx, url, { action: 'members', og, sub }, log);
  if (exchange.res.status !== 200) throw shape(`members 返回 HTTP ${exchange.res.status}，不是成功响应`, exchange.res);
  assertNoBusinessError(exchange.res, { query: og, include: 'members', maxGenes: DEFAULT_MAX_GENES, isOg: true });
  return { members: parseMembers(exchange.res), exchange };
}

interface AllMembers {
  merged: Record<string, string[]>;
  subCounts: Record<Sub, number>;
  total: number;
  bodyBytes: number;
  first: Exchange;
}

/** 不给 sub 时内部循环 A/B/D/Other 四次；上游默认只回 Other，不能沿用。 */
async function fetchAllMembers(ctx: ToolContext, og: string, log: RequestLog): Promise<AllMembers> {
  const merged: Record<string, string[]> = {};
  const subCounts = {} as Record<Sub, number>;
  let total = 0;
  let bodyBytes = 0;
  let first: Exchange | undefined;
  for (const sub of SUBS) {
    const { members, exchange } = await fetchMembers(ctx, og, sub, log);
    first ??= exchange;
    subCounts[sub] = members.count;
    total += members.count;
    bodyBytes += exchange.res.bodyBytes ?? 0;
    for (const [genomeType, genes] of Object.entries(members.items)) {
      const bucket = merged[genomeType];
      if (bucket) bucket.push(...genes);
      else merged[genomeType] = [...genes];
    }
  }
  if (!first) throw new UpstreamShapeError('members 请求一次都没有发出（内部错误）', { url: `${manifest.apiBase}/orthofinder/search` });
  return { merged, subCounts, total, bodyBytes, first };
}

async function resolveGene(
  parsed: ResolvedArgs,
  ctx: ToolContext,
  log: RequestLog,
): Promise<{ search: SearchPayload; exchange: Exchange }> {
  const url = endpoint('/orthofinder/search', { action: 'search', q: parsed.query });
  const exchange = await getJson(ctx, url, { action: 'search', q: parsed.query }, log);
  if (exchange.res.status !== 200) throw shape(`search 返回 HTTP ${exchange.res.status}，不是成功响应`, exchange.res);
  assertNoBusinessError(exchange.res, parsed);
  return { search: parseSearch(exchange.res), exchange };
}

async function download(
  ctx: ToolContext,
  og: string,
  type: 'tree' | 'alignment',
  cluster: number | undefined,
  log: RequestLog,
): Promise<Exchange> {
  const url = endpoint('/orthofinder/download', { og, type, cluster });
  const exchange = await getText(ctx, url, { og, type, cluster }, log);
  if (exchange.res.status !== 200) throw shape(`download 返回 HTTP ${exchange.res.status}，不是成功响应`, exchange.res);
  if (typeof exchange.res.data !== 'string') throw shape('download 响应不是文本', exchange.res);
  return exchange;
}

// ──输出预算与格式化 ──────────────────────────────────────────────────────

const BODY_BUDGET = 1380;

function fitBody(lines: string[]): string {
  let shown = lines.length;
  let text = lines.join('\n');
  while (shown > 0 && utf8Bytes(text) > prefitBudget(BODY_BUDGET)) {
    shown -= 1;
    text = lines.slice(0, shown).join('\n');
  }
  if (shown < lines.length) text += '\n…（正文预算所限，完整内容见 structuredContent）';
  return text;
}

function clipSpeciesLine(label: string, names: readonly string[], budget = 700): string {
  const suffix = `（共 ${names.length} 个，完整见 structuredContent）`;
  let kept = names.length;
  let text = `${label}：${names.join('、')}`;
  while (kept > 0 && utf8Bytes(text) > budget) {
    kept -= 1;
    text = `${label}：${names.slice(0, kept).join('、')}…${suffix}`;
  }
  return kept === 0 ? `${label}：${suffix}` : text;
}

function buildExtra(log: RequestLog, note: string): string {
  let requests = [...log.requests];
  const build = (): string => [manifest.versionNote, note, `requests=${log.requests.length}：${requests.join('；')}`]
    .filter(Boolean)
    .join('；');
  let extra = build();
  while (requests.length > 1 && utf8Bytes(extra) > MAX_TAIL_BYTES) {
    requests = requests.slice(0, -1);
    extra = build();
  }
  if (utf8Bytes(extra) > MAX_TAIL_BYTES) {
    throw new UpstreamShapeError('出处证据超出 2560 字节上限，拒绝返回不完整成功结果', { url: log.requests[0] ?? '' });
  }
  return extra;
}

function summaryLines(
  parsed: ResolvedArgs,
  orthogroup: string,
  geneCount: number,
  subCounts: Record<Sub, number>,
  queryCluster: number | null,
  coverage: Coverage,
  clusterGeneCount?: number,
  clusterSubCounts?: Record<string, number>,
): string[] {
  const cluster = clusterGeneCount === undefined
    ? ''
    : `；cluster ${queryCluster ?? '?'} 有 ${clusterGeneCount} 个基因（A ${clusterSubCounts?.A ?? '?'} / B ${clusterSubCounts?.B ?? '?'} / D ${clusterSubCounts?.D ?? '?'} / Other ${clusterSubCounts?.Other ?? '?'}）`;
  const lines = [
    `「${parsed.query}」→ ${orthogroup}｜${geneCount} 个成员（A ${subCounts.A} / B ${subCounts.B} / D ${subCounts.D} / Other ${subCounts.Other}）`,
    `物种覆盖：${coverage.species_count}/${coverage.catalog_total} 个目录物种；亚基因组标签 ${coverage.genome_type_count} 个${coverage.unmapped ? `；未映射 ${coverage.unmapped_genome_types.length} 个` : ''}`,
    queryCluster === null
      ? 'query_cluster：null（OG 查询上游不返回；基因查询才给）'
      : `query_cluster：${queryCluster}${cluster}`,
    clipSpeciesLine('物种名单', coverage.species),
    '说明：物种计数是本 OG 实际覆盖，不是目录总数；上游无 ortholog/paralog 分类字段。',
  ];
  if (coverage.unmapped) {
    const preview = coverage.unmapped_genome_types.slice(0, 6).join('、');
    lines.push(`未映射标签（原样保留）：${preview}${coverage.unmapped_genome_types.length > 6 ? '…' : ''}`);
  }
  return lines;
}

function summaryStructured(
  parsed: ResolvedArgs,
  orthogroup: string,
  geneCount: number,
  subCounts: Record<Sub, number>,
  queryCluster: number | null,
  coverage: Coverage,
  clusterGeneCount?: number,
  clusterSubCounts?: Record<string, number>,
): Record<string, unknown> {
  return {
    query: parsed.query,
    query_type: parsed.isOg ? 'orthogroup' : 'gene',
    orthogroup,
    gene_count: geneCount,
    sub_counts: subCounts,
    query_cluster: queryCluster,
    ...(clusterGeneCount === undefined ? {} : { cluster_gene_count: clusterGeneCount }),
    ...(clusterSubCounts === undefined ? {} : { cluster_sub_counts: clusterSubCounts }),
    species_coverage: coverage,
    note: 'species_count 是本 OG 实际覆盖的目录物种数，不是目录总数；上游无 ortholog/paralog 分类字段；members 每键基因数不代表直系/旁系判定',
  };
}

function finishOne(
  body: string,
  exchange: Exchange,
  structured: Record<string, unknown>,
  log: RequestLog,
  note: string,
) {
  return finishResult({
    body,
    res: exchange.res,
    prepared: exchange.prepared,
    sourceId: manifest.id,
    raw: structured,
    structured,
    extra: buildExtra(log, note),
  });
}

// ── 各 include 分支 ───────────────────────────────────────────────────────

async function runSummary(
  parsed: ResolvedArgs,
  ctx: ToolContext,
  log: RequestLog,
  normalizer: SpeciesNormalizer,
) {
  if (parsed.isOg) {
    const og = parsed.query.toUpperCase();
    const all = await fetchAllMembers(ctx, og, log);
    const coverage = normalizer.coverage(Object.keys(all.merged));
    const structured = summaryStructured(parsed, og, all.total, all.subCounts, null, coverage);
    const mergedRes: HttpResult = {
      ...all.first.res,
      data: { items: all.merged },
      bodyBytes: all.bodyBytes,
      dataState: 'DATA',
      dataStateEvidence: undefined,
    };
    const exchange: Exchange = { prepared: all.first.prepared, res: mergedRes };
    return finishOne(
      fitBody(summaryLines(parsed, og, all.total, all.subCounts, null, coverage)),
      exchange,
      structured,
      log,
      `orthogroup=${og};gene_count=${all.total};members_subs=${SUBS.join('/')}`,
    );
  }

  const resolved = await resolveGene(parsed, ctx, log);
  const search = resolved.search;
  const coverage = normalizer.coverage(search.genomeTypes);
  const structured = summaryStructured(
    parsed,
    search.orthogroup,
    search.gene_count,
    search.sub_counts,
    search.query_cluster,
    coverage,
    search.cluster_gene_count,
    search.cluster_sub_counts,
  );
  return finishOne(
    fitBody(summaryLines(
      parsed,
      search.orthogroup,
      search.gene_count,
      search.sub_counts,
      search.query_cluster,
      coverage,
      search.cluster_gene_count,
      search.cluster_sub_counts,
    )),
    resolved.exchange,
    structured,
    log,
    `orthogroup=${search.orthogroup};gene_count=${search.gene_count}`,
  );
}

interface MembersResult {
  og: string;
  subCounts: Record<string, number>;
  subCountsComplete: boolean;
  geneCount: number | null;
  merged: Record<string, string[]>;
  total: number;
  exchange: Exchange;
  bodyBytes: number;
  memberSubs: string;
}

async function collectMembersFor(
  parsed: ResolvedArgs,
  ctx: ToolContext,
  log: RequestLog,
): Promise<MembersResult> {
  let og: string;
  let search: SearchPayload | undefined;
  if (parsed.isOg) {
    og = parsed.query.toUpperCase();
  } else {
    const resolved = await resolveGene(parsed, ctx, log);
    og = resolved.search.orthogroup;
    search = resolved.search;
  }

  if (parsed.sub !== undefined) {
    const { members, exchange } = await fetchMembers(ctx, og, parsed.sub, log);
    const subCounts: Record<string, number> = search
      ? { ...search.sub_counts }
      : { [parsed.sub]: members.count };
    return {
      og,
      subCounts,
      subCountsComplete: search !== undefined,
      geneCount: search?.gene_count ?? null,
      merged: members.items,
      total: members.count,
      exchange,
      bodyBytes: exchange.res.bodyBytes ?? 0,
      memberSubs: parsed.sub,
    };
  }

  const all = await fetchAllMembers(ctx, og, log);
  return {
    og,
    subCounts: all.subCounts,
    subCountsComplete: true,
    geneCount: all.total,
    merged: all.merged,
    total: all.total,
    exchange: all.first,
    bodyBytes: all.bodyBytes,
    memberSubs: SUBS.join('/'),
  };
}

function truncateMembers(items: Record<string, string[]>, maxGenes: number) {
  const out: Record<string, string[]> = {};
  let returned = 0;
  for (const [genomeType, genes] of Object.entries(items)) {
    if (returned >= maxGenes) break;
    const take = genes.slice(0, maxGenes - returned);
    if (take.length > 0) {
      out[genomeType] = take;
      returned += take.length;
    }
  }
  return { members: out, returned };
}

async function runMembers(
  parsed: ResolvedArgs,
  ctx: ToolContext,
  log: RequestLog,
  normalizer: SpeciesNormalizer,
) {
  const collected = await collectMembersFor(parsed, ctx, log);
  const truncated = collected.total > parsed.maxGenes;
  const { members, returned } = truncateMembers(collected.merged, parsed.maxGenes);
  const coverage = normalizer.coverage(Object.keys(collected.merged));
  const coverageLine = `物种覆盖：${coverage.species_count}/${coverage.catalog_total} 个目录物种；亚基因组标签 ${coverage.genome_type_count} 个${coverage.unmapped ? `；未映射 ${coverage.unmapped_genome_types.length} 个（原样保留）` : ''}`;
  const lines: string[] = [
    `${collected.og}｜成员 ${collected.geneCount === null ? `未知（本次只查 sub=${collected.memberSubs}）` : collected.geneCount}${parsed.sub === undefined ? '' : `（本次只返回 sub=${parsed.sub}）`}｜本次返回 ${returned} 条，truncated=${truncated}`,
  ];
  if (collected.subCountsComplete) {
    lines.push(`亚基因组计数：${Object.entries(collected.subCounts).map(([key, value]) => `${key} ${value}`).join(' / ')}`);
  } else {
    lines.push(`亚基因组计数：仅 ${collected.memberSubs} = ${collected.total}；其余三个未请求，不能当成 0`);
  }
  lines.push(coverageLine);
  lines.push(`成员（按 genome_type；正文受预算所限只列前几条，完整见 structuredContent.members）：`);
  let genesShown = 0;
  for (const [genomeType, genes] of Object.entries(members)) {
    if (genesShown >= 12) break;
    const shownGenes = genes.slice(0, Math.max(1, 12 - genesShown));
    lines.push(`${genomeType}: ${shownGenes.join(', ')}${shownGenes.length < genes.length ? '…' : ''}`);
    genesShown += shownGenes.length;
  }
  if (truncated) {
    lines.push(`已按 max_genes=${parsed.maxGenes} 截断：完整成员数 ${collected.total}；调大 max_genes（上限 ${MAX_GENES}）或按 sub 分开查。`);
  }

  const structured: Record<string, unknown> = {
    query: parsed.query,
    query_type: parsed.isOg ? 'orthogroup' : 'gene',
    orthogroup: collected.og,
    gene_count: collected.geneCount,
    requested_sub: parsed.sub ?? null,
    sub_counts: collected.subCounts,
    sub_counts_complete: collected.subCountsComplete,
    total_returned: returned,
    truncated,
    members,
    species_coverage: coverage,
    note: truncated
      ? `members 已按 max_genes=${parsed.maxGenes} 截断；truncated=true 表示调用方看到的不是全部成员`
      : 'truncated=false 表示本次返回的就是该 OG（或该 sub）的全部成员',
  };

  const mergedRes: HttpResult = {
    ...collected.exchange.res,
    data: { items: collected.merged },
    bodyBytes: collected.bodyBytes,
    dataState: 'DATA',
    dataStateEvidence: undefined,
  };
  const exchange: Exchange = { prepared: collected.exchange.prepared, res: mergedRes };
  return finishOne(
    fitBody(lines),
    exchange,
    structured,
    log,
    `orthogroup=${collected.og};subs=${collected.memberSubs};returned=${returned};truncated=${truncated}`,
  );
}

function assertNewick(text: string, res: HttpResult): void {
  const trimmed = text.trim();
  if (!trimmed) throw shape('tree 响应为空文本', res);
  if (trimmed.startsWith('{') || trimmed.startsWith('<')) {
    throw shape('tree 响应不是 Newick（看起来是 JSON/HTML 错误页）', res);
  }
  if (!trimmed.startsWith('(') || !trimmed.endsWith(';')) {
    throw shape('tree 响应不是以 ( 开头、; 结尾的 Newick 文本——上游契约可能已变', res);
  }
  let depth = 0;
  for (const ch of trimmed) {
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) throw shape('tree 响应括号不平衡——不是可解析的 Newick', res);
    }
  }
  if (depth !== 0) throw shape('tree 响应括号不平衡——不是可解析的 Newick', res);
}

function parseFasta(text: string, res: HttpResult): { records: number; columns: number } {
  const lines = text.split(/\r?\n/);
  let records = 0;
  let currentLength = 0;
  let columns: number | undefined;

  /**
   * FASTA 允许按固定宽度折行：同一记录的各行长度不必相等，**记录的序列总长**才是比对列数。
   * 因此按记录累计长度，再要求所有记录长度一致；不能逐行比较行宽。
   */
  const finishRecord = (index: number): void => {
    if (records === 0) return;
    if (currentLength === 0) throw shape(`alignment 第 ${index + 1} 条记录没有序列`, res);
    if (columns === undefined) columns = currentLength;
    else if (currentLength !== columns) throw shape('alignment 各序列长度不一致——不是已比对的 MSA', res);
    currentLength = 0;
  };

  for (const [index, line] of lines.entries()) {
    if (line.startsWith('>')) {
      finishRecord(index);
      records += 1;
      continue;
    }
    if (!line.trim()) continue;
    if (records === 0) throw shape(`alignment 第 ${index + 1} 行在 FASTA 头之前出现序列——不是合法 FASTA`, res);
    if (!/^[A-Za-z*.-]+$/.test(line)) throw shape(`alignment 第 ${index + 1} 行含非法字符——不是蛋白 MSA`, res);
    currentLength += line.length;
  }
  finishRecord(lines.length);
  if (records === 0 || columns === undefined) throw shape('alignment 没有序列记录或序列为空', res);
  return { records, columns };
}

async function runTreeOrAlignment(
  parsed: ResolvedArgs,
  ctx: ToolContext,
  log: RequestLog,
  normalizer: SpeciesNormalizer,
) {
  let og: string;
  let geneCount: number;
  let searchExchange: Exchange | undefined;
  let searchPayload: SearchPayload | undefined;
  let coverage: Coverage;

  if (parsed.isOg) {
    og = parsed.query.toUpperCase();
    const all = await fetchAllMembers(ctx, og, log);
    geneCount = all.total;
    coverage = normalizer.coverage(Object.keys(all.merged));
  } else {
    const resolved = await resolveGene(parsed, ctx, log);
    og = resolved.search.orthogroup;
    geneCount = resolved.search.gene_count;
    searchExchange = resolved.exchange;
    searchPayload = resolved.search;
    coverage = normalizer.coverage(resolved.search.genomeTypes);
  }

  if (geneCount > parsed.maxGenes) throw overLimitError(geneCount, parsed.maxGenes);

  const type = parsed.include === 'tree' ? 'tree' : 'alignment';
  const cluster = parsed.cluster ?? 0;
  let exchange: Exchange;
  let text: string;
  let treeSource: 'search' | 'download' = 'download';

  if (type === 'tree' && parsed.cluster === undefined && searchPayload?.tree !== undefined && searchExchange !== undefined) {
    text = searchPayload.tree;
    assertNewick(text, searchExchange.res);
    exchange = searchExchange;
    treeSource = 'search';
  } else {
    exchange = await download(ctx, og, type, parsed.cluster, log);
    text = exchange.res.data as string;
    if (type === 'tree') assertNewick(text, exchange.res);
  }

  const bytes = utf8Bytes(text);
  let structured: Record<string, unknown>;
  let bodyLines: string[];
  if (type === 'tree') {
    structured = {
      query: parsed.query,
      query_type: parsed.isOg ? 'orthogroup' : 'gene',
      orthogroup: og,
      gene_count: geneCount,
      cluster,
      format: 'newick',
      bytes,
      source: treeSource,
      tree: text,
      species_coverage: coverage,
      note: 'Newick 全文在 tree 字段；正文只给摘要。成员数超过 max_genes 的组在请求树之前就被拒绝。',
    };
    bodyLines = [
      `${og}｜Newick 基因树｜成员 ${geneCount} ≤ max_genes=${parsed.maxGenes}｜cluster=${cluster}`,
      `全文 ${bytes} 字节在 structuredContent.tree；Newick 截断后不可解析，所以不在正文里放半截树。`,
      `物种覆盖：${coverage.species_count}/${coverage.catalog_total} 个目录物种；亚基因组标签 ${coverage.genome_type_count} 个${coverage.unmapped ? `；未映射 ${coverage.unmapped_genome_types.length} 个` : ''}`,
      '本工具不补 P-05：neighborhood 只给 ±5 邻居，不是全基因组锚点表。',
    ];
  } else {
    const fasta = parseFasta(text, exchange.res);
    if (parsed.cluster === undefined && fasta.records !== geneCount) {
      throw shape(`alignment 有 ${fasta.records} 条序列，但该 OG 的 gene_count=${geneCount}；不把不一致的比对当完整结果`, exchange.res);
    }
    structured = {
      query: parsed.query,
      query_type: parsed.isOg ? 'orthogroup' : 'gene',
      orthogroup: og,
      gene_count: geneCount,
      cluster,
      format: 'fasta',
      bytes,
      alignment_records: fasta.records,
      alignment_columns: fasta.columns,
      alignment: text,
      species_coverage: coverage,
      note: 'FASTA 全文在 alignment 字段；正文只给摘要。records 与 gene_count 不一致时按结构漂移拒绝（cluster 子集除外）。',
    };
    bodyLines = [
      `${og}｜蛋白 MSA（FASTA）｜成员 ${geneCount} ≤ max_genes=${parsed.maxGenes}｜cluster=${cluster}｜${fasta.records} 条序列 × ${fasta.columns} 列`,
      `全文 ${bytes} 字节在 structuredContent.alignment；不截断 FASTA（截断后不可用）。`,
      `物种覆盖：${coverage.species_count}/${coverage.catalog_total} 个目录物种；亚基因组标签 ${coverage.genome_type_count} 个${coverage.unmapped ? `；未映射 ${coverage.unmapped_genome_types.length} 个` : ''}`,
      '上游没有 ortholog/paralog 分类字段；比对只代表该 OG 的多序列比对。',
    ];
  }

  return finishOne(
    fitBody(bodyLines),
    exchange,
    structured,
    log,
    `orthogroup=${og};type=${type};cluster=${cluster};bytes=${bytes};gene_count=${geneCount}`,
  );
}

// ── 工具定义 ──────────────────────────────────────────────────────────────

const DESCRIPTION = [
  '按基因 ID 或 OG 编号查 WheatOmics OrthoFinder 直系同源组（106 个装配）。一次请求按 include 取：summary（默认；OG、成员数、A/B/D/Other 计数、query_cluster、物种覆盖计数与名单）、members（分亚基因组取全后合并；上游默认只回 Other，本工具内部循环 A/B/D/Other 四次）、tree（Newick）、alignment（蛋白 MSA FASTA）。',
  'tree/alignment 仅在成员数 ≤ max_genes 时返回；超过时直接拒绝并提示改用 summary/members。上游最大组 OG0000001 有 62,867 个成员（整树 2.16 MB、search 31.8 MB），本工具不会把这类响应交给调用方。Newick/FASTA 全文在 structuredContent.tree / structuredContent.alignment，正文只给摘要。',
  '物种归一化规则：成员/树标签形如 <目录名>_<亚基因组>_subgenome 时，先试 <目录名>，再试 <目录名>_<亚基因组>；已知装配别名 jagger→jagger_PGSBv2、norin61→norin61_PGSBv2.1、arinalrfor→arinalrfor.PGSBv2.1、julius→julius.PGSBv2、lancer→lancer_PGSBv2、landmark→landmark_PGSBv2.1、mace→mace_PGSBv2、mattis→mattis_PGSBv2、stanley→stanley_PGSBv2、spelta→spelta_PGSBv2、Renan→Renan_v2，以及 Leymus_chinensis_hap1/2 的 Ns/Xm 词序互换。映射不出的标签原样保留并标 unmapped=true，不静默丢弃。',
  '上游没有 ortholog/paralog 分类字段，本工具不区分直系/旁系；members 的每键基因数只能说明该物种有几个成员。',
  '本工具不补 P-05：上游 neighborhood 只给查询基因所在基因组的 ±5 邻居，不是跨 106 个装配的全基因组锚点表；Figure 3b 的 ±100 kb 窗口不会因此升级。',
].join('');

const orthofinderLookup: ToolDefinition = {
  name: 'wheatomics_orthofinder_lookup',
  description: DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: '基因 ID（任意已纳入装配的 ID，如 TraesCS1A02G013100，可带 .1 后缀）或 OG 编号（如 OG0022445）',
      },
      include: {
        type: 'string',
        enum: [...INCLUDES],
        default: 'summary',
        description: 'summary=默认摘要；members=成员清单（不给 sub 时取全四个亚基因组）；tree=Newick 基因树；alignment=蛋白 MSA FASTA',
      },
      sub: {
        type: 'string',
        enum: [...SUBS],
        description: '仅 include=members 时有效；给了只取该亚基因组，不给则 A/B/D/Other 四次取全再合并',
      },
      max_genes: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_GENES,
        default: DEFAULT_MAX_GENES,
        description: `成员数上限（默认 ${DEFAULT_MAX_GENES}，上限 ${MAX_GENES}）；tree/alignment 超过就直接拒绝；members 超过则截断并置 truncated=true`,
      },
      cluster: {
        type: 'integer',
        minimum: 1,
        maximum: 7,
        description: '仅 include=tree/alignment 时有效：取该 cluster（1–7）的子树/比对；不传表示全 OG（上游 cluster=0）',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    const parsed = resolveArgs(args);
    const log: RequestLog = { requests: [] };
    const normalizer = await fetchCatalog(ctx, log);

    if (parsed.include === 'summary') return runSummary(parsed, ctx, log, normalizer);
    if (parsed.include === 'members') return runMembers(parsed, ctx, log, normalizer);
    return runTreeOrAlignment(parsed, ctx, log, normalizer);
  },
};

export const tools: ToolDefinition[] = [orthofinderLookup];

export default orthofinderLookup;
export { orthofinderLookup };
