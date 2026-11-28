/**
 * AraGWAS Catalog 三个查询级出口：全局搜索 / 单 study 的 top associations /
 * 单基因的关联。**没有整包下载工具**——bulk HDF5、基因型、KO 全量都不在本仓。
 *
 * 上游事实（2026-11-23 本机匿名实测，证据见 fixtures/README.md 与 runs/aragwas/）：
 *   - `/api/search/search_results/{query}/`：study / phenotype / gene 三组结果；
 *     `results` 里是 `studySearchResults` / `phenotypeSearchResults` / `geneSearchResults`；
 *     无命中时三组都是 `[]`（HTTP 200，不是 404）。
 *   - `/api/studies/{id}/`：单 study 元数据（表型、样本数、阈值、DataCite DOI）。
 *   - `/api/studies/{id}/associations/?limit=&page=&significant=&chr=&maf=&annotation=&type=`
 *     分页信封 `{links,count,pageCount,currentPage,results}`；`significant` 取 p/b/0。
 *   - `/api/genes/{id}/`：AGI 基因详情（isoforms / 坐标 / 描述 / aliases）。
 *   - `/api/genes/{id}/associations/?limit=&offset=&significant=&maf=&annotation=&type=`
 *     信封 `{links,count,results}`（没有 pageCount/currentPage）；`offset` 是记录偏移。
 *   - 不存在的 study = 404 + DRF 通用 `{"detail":"Not found."}`；不存在的 AGI 实测 500 HTML。
 *     两者都不注册 not-found 哨兵，不能写成“该对象不存在”。
 *
 * 口径：GWAS 关联是统计关联，不是因果；score = -log10(p)；阈值按 study 各自算。
 * 只做查询级摘要，不整包下载/不再分发数据。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable } from '../../core/format.js';
import {
  fetchPrepared,
  finishResult,
  prepareRequest,
} from '../../core/request.js';
import type { PreparedRequest } from '../../core/request.js';
import type { HttpResult, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const LICENSE_NOTE = '许可：代码 MIT（1001genomes/AraGWAS）+ 2020 论文 CC BY 4.0；'
  + '数据条目无单独许可，仅查询级、不整包下载/不再分发；引用 AraGWAS + 原始研究（study DOI）';
const VERSION_NOTE = '版本：/api/version/ build=3 / 2024-02-29 / githash fec7da4；'
  + '研究级锚点用 study 的 DataCite DOI（10.21958/gwas:<pk>）';
/** 单请求正文上限；associations 一页最多 25 条，正常 < 10 KB。 */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const GENE_ID_PATTERN = /^AT[1-5CM]G\d{5}$/;
const SIGNIFICANT_VALUES = ['p', 'b', '0'] as const;
const MAF_VALUES = ['1', '1-5', '5-10', '10'] as const;
const ANNOTATION_VALUES = ['ns', 's', 'in', 'i'] as const;
const TYPE_VALUES = ['genic', 'non-genic'] as const;

// ── 本地参数校验（全部在联网之前）───────────────────────────────────────

function assertKnownArgs(args: Obj, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new InvalidArgumentError(`未知参数 ${key}（允许：${allowed.join(' / ')}；尚未联网）`);
    }
  }
}

function requireString(args: Obj, key: string, max = 120): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if ([...text].length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  if (/[\u0000-\u001F\u007F]/.test(text)) {
    throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未联网）`);
  }
  return text;
}

function optionalInteger(args: Obj, key: string, min: number, max: number, fallback?: number): number | undefined {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 ${min}–${max} 的整数（尚未联网）`);
  }
  return value;
}

function optionalEnum<T extends string>(args: Obj, key: string, allowed: readonly T[], fallback?: T): T | undefined {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new InvalidArgumentError(`参数 ${key} 只能是 ${allowed.join(' / ')}（尚未联网）`);
  }
  return value as T;
}

/** 拟南芥 AGI 基因模型 ID；`.1` isoform 后缀在本地挡掉，不静默去掉。 */
export function normalizeGeneId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new InvalidArgumentError('参数 gene_id 必须是非空字符串（尚未联网）');
  }
  const id = raw.trim().toUpperCase();
  if (!GENE_ID_PATTERN.test(id)) {
    const isoform = /^AT[1-5CM]G\d{5}\.\d+$/.test(id)
      ? '；本工具只接受基因模型 ID，不接受 .1/.2 isoform 后缀'
      : '';
    throw new InvalidArgumentError(
      `gene_id 需为 AGI 基因模型 ID（如 AT1G01010 / AT5G10140）${isoform}（尚未联网）`,
    );
  }
  return id;
}

function normalizeStudyId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > 1_000_000) {
    throw new InvalidArgumentError('参数 study_id 必须是 1–1000000 的整数（尚未联网）');
  }
  return raw;
}

function normalizeSearchQuery(raw: unknown): string {
  const query = requireString({ query: raw }, 'query', 80);
  // 搜索词作为 URL 路径段；拒绝会让 new URL 归一化出界或改变路径的字符。
  if (/[/\\?#]/.test(query) || query.includes('..')) {
    throw new InvalidArgumentError('query 不能包含 / \\ ? # 或 ..（搜索词按路径段拼接；尚未联网）');
  }
  return query;
}

// ── HTTP 与信封 ─────────────────────────────────────────────────────────

async function getJson(
  ctx: ToolContext,
  pathname: string,
  params: Record<string, string | number> = {},
): Promise<{ prepared: PreparedRequest; res: HttpResult }> {
  const url = new URL(`${API_BASE}${pathname}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const prepared = prepareRequest({ url: url.href, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, {
    timeoutMs: 45_000,
    maxTotalMs: 90_000,
    retries: 1,
  });
  if (res.bodyBytes !== undefined && res.bodyBytes > MAX_RESPONSE_BYTES) {
    throw new UpstreamError(
      `AraGWAS 响应 ${res.bodyBytes} B 超过本源 ${MAX_RESPONSE_BYTES} B 上限；拒绝把大响应塞进工具正文`,
      { url: prepared.url, request: prepared.request, status: res.status },
    );
  }
  if (res.bodyKind === 'empty' || (res.bodyBytes ?? 1) === 0) {
    throw new UpstreamError(
      `上游 HTTP ${res.status} 但正文为空（0 字节）；同形态也可能由代理/改版产生，不能据此判定数据缺失`,
      {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
        dataState: 'AMBIGUOUS_NO_DATA',
      },
    );
  }
  return { prepared, res };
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

function num(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UpstreamShapeError(`${what}不是有限数字`, { url });
  }
  return value;
}

function optNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown, url: string, what: string, max = 160): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UpstreamShapeError(`${what}缺失或不是非空字符串`, { url });
  }
  const flat = value.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function optText(value: unknown, max = 160): string | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = String(value).replace(/\s+/g, ' ').trim();
  if (!raw) return undefined;
  const chars = [...raw];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function optBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** 上游 study.name 是 Python tuple 字符串（如 `('FLC_raw_...',)`）；展示时去掉外壳。 */
function cleanStudyName(value: unknown, max = 60): string | undefined {
  const raw = optText(value, max + 10);
  if (raw === undefined) return undefined;
  const match = /^\('(.*)',\)$/.exec(raw);
  const clean = (match?.[1] ?? raw).replace(/\\'/g, "'");
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

/** 2xx 之外的状态统一带出处抛出；404/400 不写成“不存在”。 */
function requireOk(res: HttpResult, prepared: PreparedRequest, what: string): void {
  if (res.status >= 200 && res.status < 300) return;
  const ambiguous = res.status === 404 || res.status === 400 || res.status === 422;
  throw new UpstreamError(
    ambiguous
      ? `AraGWAS ${what}返回 HTTP ${res.status}；该源没有有文档的 not-found 哨兵，不能据此判定对象不存在`
      : `AraGWAS ${what}返回 HTTP ${res.status}，不能当作查无结果`,
    {
      url: prepared.url,
      request: prepared.request,
      status: res.status,
      ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
      ...(res.dataState === undefined ? {} : { dataState: res.dataState }),
    },
  );
}

// ── 共享记录解析 ────────────────────────────────────────────────────────

interface AssociationHit {
  readonly score: number;
  readonly chr: string;
  readonly position: number;
  readonly ref?: string;
  readonly alt?: string;
  readonly maf?: number;
  readonly mac?: number;
  readonly phenotype: string;
  readonly studyName?: string;
  readonly overBonferroni?: boolean;
  readonly overPermutation?: boolean;
  readonly overFDR?: boolean;
  readonly annotation?: string;
}

function annotationSummary(raw: unknown): string | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const first = raw[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) return undefined;
  const record = first as Obj;
  const gene = optText(record.geneName, 20);
  const effect = optText(record.effect, 24);
  const impact = optText(record.impact, 16);
  const head = [gene, effect, impact].filter((x) => x !== undefined).join('·');
  return raw.length > 1 ? `${head}（+${raw.length - 1}）` : head || undefined;
}

function parseHit(value: unknown, url: string): AssociationHit {
  const hit = obj(value, url, 'association');
  const snp = obj(hit.snp, url, 'association.snp');
  const study = obj(hit.study, url, 'association.study');
  const phenotype = obj(study.phenotype, url, 'association.study.phenotype');
  return {
    score: num(hit.score, url, 'association.score'),
    chr: text(snp.chr, url, 'association.snp.chr', 8),
    position: num(snp.position, url, 'association.snp.position'),
    ...(typeof snp.anc === 'string' ? { ref: snp.anc } : {}),
    ...(typeof snp.alt === 'string' ? { alt: snp.alt } : {}),
    ...(optNum(hit.maf) === undefined ? {} : { maf: optNum(hit.maf) }),
    ...(optNum(hit.mac) === undefined ? {} : { mac: optNum(hit.mac) }),
    phenotype: text(phenotype.name, url, 'association.study.phenotype.name', 80),
    ...(typeof phenotype.studyName === 'string' && phenotype.studyName.trim() !== ''
      ? { studyName: optText(phenotype.studyName, 60) }
      : {}),
    ...(optBool(hit.overBonferroni) === undefined ? {} : { overBonferroni: optBool(hit.overBonferroni) }),
    ...(optBool(hit.overPermutation) === undefined ? {} : { overPermutation: optBool(hit.overPermutation) }),
    ...(optBool(hit.overFDR) === undefined ? {} : { overFDR: optBool(hit.overFDR) }),
    ...(annotationSummary(snp.annotations) === undefined ? {} : { annotation: annotationSummary(snp.annotations) }),
  };
}

function significantLabel(value: string): string {
  if (value === 'p') return 'permutation 阈值（p）';
  if (value === 'b') return 'Bonferroni 阈值（b）';
  return '不做显著性过滤（0）';
}

function hitRows(hits: readonly AssociationHit[], withStudy: boolean): unknown[][] {
  return hits.map((hit, index) => {
    const allele = `${hit.ref ?? '?'}>${hit.alt ?? '?'}`;
    const frequency = hit.maf === undefined
      ? (hit.mac === undefined ? '-' : `MAC ${hit.mac}`)
      : `MAF ${(hit.maf * 100).toFixed(1)}%${hit.mac === undefined ? '' : ` / MAC ${hit.mac}`}`;
    const flags = [hit.overBonferroni ? 'Bonf' : '', hit.overPermutation ? 'Perm' : '', hit.overFDR ? 'FDR' : '']
      .filter(Boolean).join('/') || '-';
    const base = [index + 1, hit.score.toFixed(2), `${hit.chr}:${hit.position}`, allele, frequency, hit.phenotype];
    return withStudy
      ? [...base, hit.studyName ?? '-', hit.annotation ?? '-', flags]
      : [...base, hit.annotation ?? '-', flags];
  });
}

function hitHeaders(withStudy: boolean): string[] {
  return withStudy
    ? ['#', '-log10 p', 'SNP', '等位基因', '频率', '表型', '研究', '注释', '阈值']
    : ['#', '-log10 p', 'SNP', '等位基因', '频率', '表型', '注释', '阈值'];
}

// ── 工具 1：search ──────────────────────────────────────────────────────

interface SearchPayload {
  readonly studies: Obj[];
  readonly phenotypes: Obj[];
  readonly genes: Obj[];
  readonly counts?: unknown[];
  readonly pageCounts?: unknown[];
  readonly currentPage?: number;
}

function parseSearch(data: unknown, url: string): SearchPayload {
  const root = obj(data, url, '搜索响应');
  const results = obj(root.results, url, '搜索响应 results');
  const asObjects = (value: unknown, what: string): Obj[] => {
    if (value === undefined) return [];
    return arr(value, url, what).map((item) => obj(item, url, what));
  };
  return {
    studies: asObjects(results.studySearchResults, 'results.studySearchResults'),
    phenotypes: asObjects(results.phenotypeSearchResults, 'results.phenotypeSearchResults'),
    genes: asObjects(results.geneSearchResults, 'results.geneSearchResults'),
    ...(Array.isArray(root.count) ? { counts: root.count } : {}),
    ...(Array.isArray(root.pageCount) ? { pageCounts: root.pageCount } : {}),
    ...(typeof root.currentPage === 'number' ? { currentPage: root.currentPage } : {}),
  };
}

const searchTool: ToolDefinition = {
  name: 'aragwas_search',
  description:
    '在 AraGWAS Catalog（拟南芥单一物种）里按关键词搜 GWAS study / 表型 / 基因。'
    + '用于：已知表型或基因名，先找 study 与 AGI 基因 ID，再取关联。'
    + '返回三组结果与上游计数；不返回关联记录本身，不下载数据。GWAS 关联是统计关联，不是因果。',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: '关键词：表型名（如 FLC / flowering）、AGI 基因 ID（AT1G01010）、基因名或 SNP 位点（≤80 字符）',
      },
      limit: {
        type: 'integer',
        description: '每组最多返回几条（1–10，默认 5）',
        minimum: 1,
        maximum: 10,
        default: 5,
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['query', 'limit']);
    const query = normalizeSearchQuery(args.query);
    const limit = optionalInteger(args, 'limit', 1, 10, 5) as number;
    const { prepared, res } = await getJson(ctx, `/search/search_results/${encodeURIComponent(query)}/`);
    requireOk(res, prepared, '搜索');
    const parsed = parseSearch(res.data, prepared.url);

    const shownStudies = parsed.studies.slice(0, limit);
    const shownPhenotypes = parsed.phenotypes.slice(0, limit);
    const shownGenes = parsed.genes.slice(0, limit);
    const countLine = parsed.counts === undefined
      ? ''
      : `；上游 count=[${parsed.counts.join(',')}]，本页返回 study ${parsed.studies.length} / `
        + `phenotype ${parsed.phenotypes.length} / gene ${parsed.genes.length}`;
    const lines: string[] = [
      `AraGWAS 搜索「${query}」：study ${parsed.studies.length} / phenotype ${parsed.phenotypes.length} / `
        + `gene ${parsed.genes.length}（本页；显示每类前 ${limit} 条${countLine}）`,
    ];

    if (shownStudies.length > 0) {
      lines.push('', '### Study（GWAS 研究）');
      lines.push(renderTable(
        ['study', 'ID', 'phenotype', '样本', '命中(Bonf/Perm)', 'DOI'],
        shownStudies.map((study) => [
          cleanStudyName(study.name) ?? '-',
          optNum(study.pk) ?? '-',
          optText(study.phenotype, 30) ?? '-',
          optNum(study.numberSamples) ?? '-',
          `${optNum(study.nHitsBonf) ?? '-'} / ${optNum(study.nHitsPerm) ?? '-'}`,
          optText(study.doi, 40) ?? '-',
        ]),
        { maxRows: limit, maxCell: 40 },
      ));
    }
    if (shownPhenotypes.length > 0) {
      lines.push('', '### Phenotype（表型）');
      lines.push(renderTable(
        ['phenotype', 'pk', '性状本体', '关联 study 数'],
        shownPhenotypes.map((phenotype) => [
          optText(phenotype.name, 30) ?? '-',
          optNum(phenotype.pk) ?? '-',
          `${optText(phenotype.traitOntologyId, 16) ?? '-'} ${optText(phenotype.traitOntologyName, 30) ?? ''}`.trim(),
          Array.isArray(phenotype.studySet) ? phenotype.studySet.length : '-',
        ]),
        { maxRows: limit, maxCell: 40 },
      ));
    }
    if (shownGenes.length > 0) {
      lines.push('', '### Gene（AGI 基因）');
      lines.push(renderTable(
        ['gene', 'aliases', '描述'],
        shownGenes.map((gene) => {
          const aliases = Array.isArray(gene.aliases)
            ? gene.aliases
              .map((item) => (item && typeof item === 'object' ? optText((item as Obj).symbol, 16) : undefined))
              .filter((item): item is string => item !== undefined)
            : [];
          const isoforms = Array.isArray(gene.isoforms) ? gene.isoforms : [];
          const first = isoforms[0] && typeof isoforms[0] === 'object' ? isoforms[0] as Obj : undefined;
          return [
            optText(gene.name, 16) ?? '-',
            aliases.slice(0, 3).join('/') || '-',
            optText(first?.shortDescription, 50) ?? '-',
          ];
        }),
        { maxRows: limit, maxCell: 50 },
      ));
    }
    if (parsed.studies.length + parsed.phenotypes.length + parsed.genes.length === 0) {
      lines.push('', '本次搜索没有命中 study / phenotype / gene；0 条不等于该对象不存在，换关键词或直接用 AGI/study ID 查。');
    }
    lines.push('', '口径：GWAS 关联是统计关联，不是因果；本工具只返回搜索命中，关联记录请用 study/gene 工具。');
    const body = lines.join('\n');
    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      extra: `许可：代码 MIT + 论文 CC BY 4.0；数据条目无单独许可，仅查询级、不整包下载；${VERSION_NOTE}`,
    });
  },
};

// ── 工具 2：study associations ──────────────────────────────────────────

interface StudyDetail {
  readonly pk: number;
  readonly phenotype: string;
  readonly phenotypePk?: number;
  readonly publication?: string;
  readonly doi?: string;
  readonly samples?: number;
  readonly countries?: number;
  readonly bonferroni?: number;
  readonly permutation?: number;
  readonly bh?: number;
  readonly nHitsBonf?: number;
  readonly nHitsPerm?: number;
  readonly nHitsFdr?: number;
  readonly genotype?: string;
}

function parseStudy(data: unknown, url: string): StudyDetail {
  const study = obj(data, url, 'study');
  return {
    pk: num(study.pk, url, 'study.pk'),
    phenotype: text(study.phenotype, url, 'study.phenotype', 80),
    ...(optNum(study.phenotypePk) === undefined ? {} : { phenotypePk: optNum(study.phenotypePk) }),
    ...(optText(study.publication, 80) === undefined ? {} : { publication: optText(study.publication, 80) }),
    ...(optText(study.doi, 60) === undefined ? {} : { doi: optText(study.doi, 60) }),
    ...(optNum(study.numberSamples) === undefined ? {} : { samples: optNum(study.numberSamples) }),
    ...(optNum(study.numberCountries) === undefined ? {} : { countries: optNum(study.numberCountries) }),
    ...(optNum(study.bonferroniThreshold) === undefined ? {} : { bonferroni: optNum(study.bonferroniThreshold) }),
    ...(optNum(study.permutationThreshold) === undefined ? {} : { permutation: optNum(study.permutationThreshold) }),
    ...(optNum(study.bhThreshold) === undefined ? {} : { bh: optNum(study.bhThreshold) }),
    ...(optNum(study.nHitsBonf) === undefined ? {} : { nHitsBonf: optNum(study.nHitsBonf) }),
    ...(optNum(study.nHitsPerm) === undefined ? {} : { nHitsPerm: optNum(study.nHitsPerm) }),
    ...(optNum(study.nHitsFdr) === undefined ? {} : { nHitsFdr: optNum(study.nHitsFdr) }),
    ...(optText(study.genotype, 60) === undefined ? {} : { genotype: optText(study.genotype, 60) }),
  };
}

function parseAssociationPage(data: unknown, url: string): { count: number; hits: AssociationHit[]; page?: number; pageCount?: number } {
  const root = obj(data, url, 'associations 响应');
  const count = num(root.count, url, 'associations.count');
  const hits = arr(root.results, url, 'associations.results').map((item) => parseHit(item, url));
  return {
    count,
    hits,
    ...(optNum(root.currentPage) === undefined ? {} : { page: optNum(root.currentPage) }),
    ...(optNum(root.pageCount) === undefined ? {} : { pageCount: optNum(root.pageCount) }),
  };
}

const studyTool: ToolDefinition = {
  name: 'aragwas_study_associations',
  description:
    '取 AraGWAS（拟南芥）单个 GWAS study 的元数据与 top 关联。'
    + '用于：已知 study ID，想看该表型的显著 SNP、阈值、样本量与 DOI；'
    + '可按 permutation/Bonferroni/不过滤、染色体、MAF、注释类型过滤。'
    + '不返回整包，不下载基因型；association 是统计关联，不是因果。',
  parameters: {
    type: 'object',
    properties: {
      study_id: { type: 'integer', description: 'AraGWAS study 主键（正整数；来自 aragwas_search）', minimum: 1, maximum: 1000000 },
      significant: {
        type: 'string',
        description: '显著性过滤：p=permutation 阈值（默认）/ b=Bonferroni / 0=全部',
        enum: ['p', 'b', '0'],
        default: 'p',
      },
      limit: { type: 'integer', description: '返回前几条关联（1–25，默认 5）', minimum: 1, maximum: 25, default: 5 },
      page: { type: 'integer', description: '分页页码（从 1 起；默认 1）', minimum: 1, maximum: 100, default: 1 },
      chr: { type: 'integer', description: '染色体（1–5；不传=全部）', minimum: 1, maximum: 5 },
      maf: { type: 'string', description: 'MAF 过滤：1=<1% / 1-5 / 5-10 / 10=>10%', enum: ['1', '1-5', '5-10', '10'] },
      annotation: { type: 'string', description: 'SNP 注释：ns=非同义 / s=同义 / in=内含子 / i=基因间', enum: ['ns', 's', 'in', 'i'] },
      type: { type: 'string', description: 'SNP 类型：genic / non-genic', enum: ['genic', 'non-genic'] },
    },
    required: ['study_id'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['study_id', 'significant', 'limit', 'page', 'chr', 'maf', 'annotation', 'type']);
    const studyId = normalizeStudyId(args.study_id);
    const significant = optionalEnum(args, 'significant', SIGNIFICANT_VALUES, 'p') as string;
    const limit = optionalInteger(args, 'limit', 1, 25, 5) as number;
    const page = optionalInteger(args, 'page', 1, 100, 1) as number;
    const chr = optionalInteger(args, 'chr', 1, 5);
    const maf = optionalEnum(args, 'maf', MAF_VALUES);
    const annotation = optionalEnum(args, 'annotation', ANNOTATION_VALUES);
    const type = optionalEnum(args, 'type', TYPE_VALUES);

    const detailCall = await getJson(ctx, `/studies/${studyId}/`);
    requireOk(detailCall.res, detailCall.prepared, `study ${studyId}`);
    const detail = parseStudy(detailCall.res.data, detailCall.prepared.url);

    const params: Record<string, string | number> = { limit, page, significant };
    if (chr !== undefined) params.chr = chr;
    if (maf !== undefined) params.maf = maf;
    if (annotation !== undefined) params.annotation = annotation;
    if (type !== undefined) params.type = type;
    const assocCall = await getJson(ctx, `/studies/${studyId}/associations/`, params);
    requireOk(assocCall.res, assocCall.prepared, `study ${studyId} associations`);
    const parsed = parseAssociationPage(assocCall.res.data, assocCall.prepared.url);

    const threshold = (value: number | undefined): string => (value === undefined ? '-' : value.toFixed(3));
    const header = [
      `AraGWAS study #${detail.pk}：${detail.phenotype}`,
      `样本 ${detail.samples ?? '-'}${detail.countries === undefined ? '' : ` / ${detail.countries} 国`}`
        + ` · 阈值 Bonferroni ${threshold(detail.bonferroni)} / permutation ${threshold(detail.permutation)} / BH ${threshold(detail.bh)}（-log10 p）`,
      `显著命中：Bonferroni ${detail.nHitsBonf ?? '-'} / permutation ${detail.nHitsPerm ?? '-'} / FDR ${detail.nHitsFdr ?? '-'}`
        + ` · 本次筛选关联数 ${parsed.count}（significant=0 可看未过滤 top associations）`,
      `${detail.publication === undefined ? '' : `研究：${detail.publication} · `}`
        + `${detail.doi === undefined ? '' : `DOI ${detail.doi} · `}`
        + `${detail.genotype === undefined ? '' : `基因型 ${detail.genotype}`}`,
      `筛选：${significantLabel(significant)}${chr === undefined ? '' : `；chr=${chr}`}`
        + `${maf === undefined ? '' : `；MAF=${maf}`}${annotation === undefined ? '' : `；annotation=${annotation}`}`
        + `${type === undefined ? '' : `；type=${type}`}；第 ${page} 页 · 本次 ${parsed.hits.length} 条`,
    ].filter((line) => line !== '');

    const lines = [...header];
    if (parsed.hits.length > 0) {
      lines.push('', renderTable(hitHeaders(false), hitRows(parsed.hits, false), { maxRows: limit, maxCell: 36 }));
    } else {
      lines.push('', '本次筛选下 0 条关联；0 条不等于该 study/表型没有关联，可放宽 chr/maf/annotation，或用 significant=0 看全部 top associations。');
    }
    lines.push('', '口径：score=-log10(p)，显著性阈值按 study 各自算；association 是统计关联，不是因果或实验验证。');
    return finishResult({
      body: lines.join('\n'),
      res: assocCall.res,
      prepared: assocCall.prepared,
      sourceId: manifest.id,
      extra: `${LICENSE_NOTE}；${VERSION_NOTE}`,
    });
  },
};

// ── 工具 3：gene associations ───────────────────────────────────────────

interface GeneDetail {
  readonly name: string;
  readonly strand?: string;
  readonly aliases: string[];
  readonly isoformCount: number;
  readonly firstIsoform?: string;
  readonly firstRange?: string;
  readonly description?: string;
}

function parseGene(data: unknown, url: string): GeneDetail {
  const gene = obj(data, url, 'gene');
  const name = text(gene.name, url, 'gene.name', 20);
  const isoformList = Array.isArray(gene.isoforms) ? gene.isoforms : [];
  const first = isoformList[0] && typeof isoformList[0] === 'object' ? isoformList[0] as Obj : undefined;
  const positions = first?.positions && typeof first.positions === 'object' && !Array.isArray(first.positions)
    ? first.positions as Obj
    : undefined;
  const start = positions === undefined ? undefined : optNum(positions.gte);
  const end = positions === undefined ? undefined : optNum(positions.lte);
  const aliases = Array.isArray(gene.aliases)
    ? gene.aliases
      .map((item) => (item && typeof item === 'object' ? optText((item as Obj).symbol, 20) : undefined))
      .filter((item): item is string => item !== undefined)
    : [];
  return {
    name,
    ...(typeof gene.strand === 'string' ? { strand: gene.strand } : {}),
    aliases,
    isoformCount: isoformList.length,
    ...(first === undefined || typeof first.name !== 'string' ? {} : { firstIsoform: first.name }),
    ...(start === undefined || end === undefined ? {} : { firstRange: `${start}–${end}` }),
    ...(first === undefined ? {} : { description: optText(first.shortDescription, 90) }),
  };
}

const geneTool: ToolDefinition = {
  name: 'aragwas_gene_associations',
  description:
    '取 AraGWAS（拟南芥）单个 AGI 基因的注释摘要与基因区 GWAS 关联。'
    + '用于：已知 AT1G01010 这类 AGI ID，想看该基因附近/基因内的显著 SNP 与表型；'
    + '可按 permutation/Bonferroni/不过滤、MAF、注释类型过滤。'
    + '只返回关联摘要，不返回序列/表达；association 是统计关联，不是因果。',
  parameters: {
    type: 'object',
    properties: {
      gene_id: { type: 'string', description: 'AGI 基因模型 ID（如 AT1G01010 / AT5G10140；不接受 .1 isoform 后缀）' },
      significant: {
        type: 'string',
        description: '显著性过滤：p=permutation 阈值（默认）/ b=Bonferroni / 0=全部',
        enum: ['p', 'b', '0'],
        default: 'p',
      },
      limit: { type: 'integer', description: '返回前几条关联（1–25，默认 5）', minimum: 1, maximum: 25, default: 5 },
      offset: { type: 'integer', description: '关联记录偏移（从 0 起；默认 0）', minimum: 0, maximum: 10000, default: 0 },
      maf: { type: 'string', description: 'MAF 过滤：1=<1% / 1-5 / 5-10 / 10=>10%', enum: ['1', '1-5', '5-10', '10'] },
      annotation: { type: 'string', description: 'SNP 注释：ns=非同义 / s=同义 / in=内含子 / i=基因间', enum: ['ns', 's', 'in', 'i'] },
      type: { type: 'string', description: 'SNP 类型：genic / non-genic', enum: ['genic', 'non-genic'] },
    },
    required: ['gene_id'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['gene_id', 'significant', 'limit', 'offset', 'maf', 'annotation', 'type']);
    const geneId = normalizeGeneId(args.gene_id);
    const significant = optionalEnum(args, 'significant', SIGNIFICANT_VALUES, 'p') as string;
    const limit = optionalInteger(args, 'limit', 1, 25, 5) as number;
    const offset = optionalInteger(args, 'offset', 0, 10000, 0) as number;
    const maf = optionalEnum(args, 'maf', MAF_VALUES);
    const annotation = optionalEnum(args, 'annotation', ANNOTATION_VALUES);
    const type = optionalEnum(args, 'type', TYPE_VALUES);

    const detailCall = await getJson(ctx, `/genes/${geneId}/`);
    requireOk(detailCall.res, detailCall.prepared, `gene ${geneId}`);
    const detail = parseGene(detailCall.res.data, detailCall.prepared.url);

    const params: Record<string, string | number> = { limit, offset, significant };
    if (maf !== undefined) params.maf = maf;
    if (annotation !== undefined) params.annotation = annotation;
    if (type !== undefined) params.type = type;
    const assocCall = await getJson(ctx, `/genes/${geneId}/associations/`, params);
    requireOk(assocCall.res, assocCall.prepared, `gene ${geneId} associations`);
    const parsed = parseAssociationPage(assocCall.res.data, assocCall.prepared.url);
    const aliasText = detail.aliases.length === 0 ? '' : `（${detail.aliases.slice(0, 3).join(' / ')}）`;
    const isoformText = detail.firstIsoform === undefined
      ? `${detail.isoformCount} 个 isoform`
      : `${detail.firstIsoform} ${detail.firstRange ?? ''}（共 ${detail.isoformCount} 个 isoform）`;
    const lines = [
      `AraGWAS 基因 ${detail.name}${aliasText}${detail.strand === undefined ? '' : ` · ${detail.strand} 链`}`,
      `${isoformText}${detail.description === undefined ? '' : `：${detail.description}`}`,
      `筛选：${significantLabel(significant)}${maf === undefined ? '' : `；MAF=${maf}`}`
        + `${annotation === undefined ? '' : `；annotation=${annotation}`}${type === undefined ? '' : `；type=${type}`}`
        + `；offset ${offset} · 本次 ${parsed.hits.length} 条 / 筛选后共 ${parsed.count} 条`,
    ];
    if (parsed.hits.length > 0) {
      lines.push('', renderTable(hitHeaders(false), hitRows(parsed.hits, false), { maxRows: limit, maxCell: 36 }));
    } else {
      lines.push('', '本次筛选下 0 条关联；0 条不等于该基因没有关联，可放宽 maf/annotation，或用 significant=0 看全部关联。');
    }
    lines.push('', '口径：score=-log10(p)，阈值按 study 各自算；association 是统计关联，不是因果；不返回序列或表达量。');
    return finishResult({
      body: lines.join('\n'),
      res: assocCall.res,
      prepared: assocCall.prepared,
      sourceId: manifest.id,
      extra: `${LICENSE_NOTE}；${VERSION_NOTE}`,
    });
  },
};

export const tools: ToolDefinition[] = [searchTool, studyTool, geneTool];
