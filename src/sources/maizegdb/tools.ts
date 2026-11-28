/**
 * MaizeGDB 三个查询级出口：基因模型结构/位置、表达、locus 关联。
 *
 * 数据全部来自**本地索引**（官方 `download.maizegdb.org` 批量文件的派生），
 * 运行时**不联网**：主站 / REST / qTeller / MaizeMine 仍被 Cloudflare 403。
 *
 * 口径（写进工具正文）：
 *   - 基因结构/坐标：B73 NAM v5（Zm00001eb.1）主 GFF + 非编码 GFF；
 *   - 表达：Walley et al. 2016 Science 353:814（B73 **v4**，FPKM，23 个组织/条件）；
 *   - v5 ↔ v4 通过 MaizeGDB 的 locus 名映射，一对多时不自动合并/平均；
 *   - 许可：主站 terms/data policy 页 403，**未核实**；缓存仅本地研究用途、不再分发。
 */

import { InvalidArgumentError } from '../../core/errors.js';
import { provenance, renderTable, truncateToBytes, utf8Bytes } from '../../core/format.js';
import { MAX_BODY_BYTES } from '../../core/request.js';
import type { DataState } from '../../core/state.js';
import type { ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import {
  cacheForDir,
  cacheIsComplete,
  MAIZEGDB_VERSION,
  MaizegdbCacheNotReadyError,
  readIndexedRecord,
  readMaizegdbIndex,
  readMaizegdbMeta,
  resolveMaizegdbCache,
  type MaizegdbCache,
  type MaizegdbSourceHashes,
} from './cache.js';
import { manifest } from './manifest.js';
import type { ExpressionRecord, GeneRecord, LocusRecord, StructureRecord } from './index-build.js';

type Obj = Record<string, unknown>;

const LICENSE_NOTE = '许可：主站 terms/data policy 页 Cloudflare 403，**未核实**；本缓存仅本地研究用途、不再分发，不声称已获再分发许可';
const EXPRESSION_NOTE = 'FPKM 不是 raw counts、也不是 TPM；仅 B73 v4；不是跨物种结论';
const STRUCTURE_NOTE = '坐标 1-based（GFF3）；结构来自 B73 NAM v5 GFF，不提供序列、变异或表型';
const LOCUS_NOTE = 'locus 名是 MaizeGDB 的关联单位（数字或 symbol），不是跨库通用基因 ID；同 locus 可有多个 gene model';
const V5_RE = /^Zm00001eb\d{6}$/;
const V4_RE = /^Zm00001d\d{6}$/;

// ── 参数校验（全部在读缓存之前）────────────────────────────────────────

function only(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`不认识的参数：${unknown.join(', ')}；允许：${allowed.join(', ')}（尚未读取缓存）`);
  }
}

function textArg(args: Obj, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未读取缓存）`);
  }
  const text = value.trim();
  if (text.length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未读取缓存）`);
  if (/[\u0000-\u001F\u007F]/.test(text)) throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未读取缓存）`);
  return text;
}

function optionalText(args: Obj, key: string, max: number): string | undefined {
  if (args[key] === undefined) return undefined;
  return textArg(args, key, max);
}

function limitArg(args: Obj, fallback: number, maximum: number): number {
  const raw = args.limit;
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > maximum) {
    throw new InvalidArgumentError(`参数 limit 必须是 1–${maximum} 的整数（尚未读取缓存）`);
  }
  return raw;
}

export function normalizeGeneId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 gene_id 必须是非空字符串（尚未读取缓存）');
  }
  const id = raw.trim();
  if (!V5_RE.test(id) && !V4_RE.test(id)) {
    throw new InvalidArgumentError(
      '参数 gene_id 的 ID 空间是 MaizeGDB **gene model ID**（B73 v5 形如 Zm00001eb000010；v4 形如 Zm00001d000001）。'
        + `收到「${id.slice(0, 40)}」不是该空间；如果手里是 locus 名（数字或 symbol，如 109939982 / zyp1），请用 maizegdb_locus（尚未读取缓存）`,
    );
  }
  return id;
}

/** B73 v3 的旧 gene model ID 前缀：GRMZM2G… / AC… / GRMZM5G…。本仓索引没有 v3。 */
const V3_GENE_RE = /^(?:GRMZM\d*G\d+|AC\d{6}\.\d+)/i;

export function normalizeLocus(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 locus 必须是非空字符串（尚未读取缓存）');
  }
  const text = raw.trim();
  if (text.length > 60) throw new InvalidArgumentError('参数 locus 超过 60 字符（尚未读取缓存）');
  if (!/^[A-Za-z0-9_.:-]+$/.test(text)) {
    throw new InvalidArgumentError('locus 只允许字母、数字、下划线、点、冒号、连字符（尚未读取缓存）');
  }
  /**
   * ID 空间要说清并校验：locus 名（数字/symbol）或 v5/v4 gene model ID 都接受，
   * 但 B73 **v3** 的 GRMZM/AC… 不在本仓索引里，必须直接报 ID 空间不符，
   * 不能把它当 locus 名去查、再回一句「本索引没有该 locus」（那是假阴性）。
   */
  if (V3_GENE_RE.test(text)) {
    throw new InvalidArgumentError(
      `参数 locus 收到 B73 v3 gene model ID「${text.slice(0, 40)}」；本仓索引只含 v5（Zm00001eb…）/ v4（Zm00001d…）`
        + '与 locus 名（数字或 symbol）。v3 ID 请先用 MaizeGDB 官方转换得到 v4/v5 或 locus（尚未读取缓存）',
    );
  }
  return text;
}

function isGeneId(text: string): boolean {
  return V5_RE.test(text) || V4_RE.test(text);
}

// ── 本地结果（不经过 HTTP，因此不套 finishResult）──────────────────────

function localResult(input: {
  body: string;
  raw: unknown;
  request: string;
  url: string;
  at: string;
  durationMs: number;
  dataState?: DataState;
  extra?: string;
}): ToolResult {
  const tail = provenance({
    sourceName: manifest.displayName,
    request: input.request,
    status: 200,
    durationMs: input.durationMs,
    at: input.at,
    ...(input.dataState === undefined ? {} : { dataState: input.dataState }),
    ...(input.extra === undefined ? {} : { extra: input.extra }),
  });
  const budget = Math.min(MAX_BODY_BYTES, 4096 - utf8Bytes(tail) - 24);
  const clipped = truncateToBytes(input.body, budget);
  const text = clipped.text + (clipped.truncated ? '\n…（正文已按 4 KB 上限截断；请缩小 limit）' : '') + tail;
  return {
    text,
    raw: input.raw,
    meta: {
      sourceId: manifest.id,
      request: input.request,
      url: input.url,
      status: 200,
      durationMs: input.durationMs,
      at: input.at,
      ...(input.dataState === undefined ? {} : { dataState: input.dataState }),
    },
  };
}

function atNow(now: () => number): string {
  return new Date(now()).toISOString();
}

function formatValue(value: number | null): string {
  if (value === null) return 'NA';
  if (value === 0) return '0';
  if (Math.abs(value) >= 1000) return value.toFixed(1);
  if (Math.abs(value) >= 1) return value.toFixed(3);
  return value.toPrecision(3);
}

function transcriptsTable(structure: StructureRecord | undefined, limit: number): string[] {
  if (!structure || structure.transcripts.length === 0) {
    return ['GFF 中没有该 gene model 的转录本/外显子结构（可能是非编码或新增模型）；坐标仍来自 GO 注释。'];
  }
  const rows = structure.transcripts
    .slice()
    .sort((a, b) => Number(b.canonical) - Number(a.canonical) || a.start - b.start)
    .map((transcript) => [
      transcript.id,
      transcript.type,
      `${transcript.start}-${transcript.end}`,
      transcript.exons.length,
      transcript.cds.length,
      transcript.canonical ? '是' : '',
    ]);
  return [
    renderTable(['转录本', '类型', '起止', '外显子', 'CDS 段', 'canonical'], rows, { maxRows: limit, maxCell: 36 }),
    structure.transcripts.length > limit
      ? `只列前 ${limit} / ${structure.transcripts.length} 个转录本；用 limit 调整。`
      : '',
  ].filter(Boolean);
}

function goLine(go: readonly string[], limit = 12): string {
  if (go.length === 0) return 'GO：0 个（本注释文件没有该基因的 GO；不等于没有功能）';
  const shown = go.slice(0, limit).join('、');
  return `GO：${go.length} 个（前 ${Math.min(limit, go.length)} 个：${shown}${go.length > limit ? ' …' : ''}）`;
}

// ── 缓存读取 ────────────────────────────────────────────────────────────

async function openCache(options: MaizegdbToolOptions): Promise<MaizegdbCache> {
  if (options.cacheRoot) {
    const cache = cacheForDir(options.cacheRoot);
    if (!(await cacheIsComplete(cache))) {
      throw new MaizegdbCacheNotReadyError(
        'MaizeGDB 本地索引未就位；这是缓存缺失，不是「这个基因/位点不存在」。'
          + `缓存目录：${cache.dir}；先运行 npm run download 与 npm run maizegdb:index。`,
        cache.dir,
      );
    }
    return cache;
  }
  return resolveMaizegdbCache();
}

async function readGene(cache: MaizegdbCache, id: string): Promise<GeneRecord | undefined> {
  const index = await readMaizegdbIndex(cache, 'genes');
  return readIndexedRecord<GeneRecord>(cache, 'genes', index, id);
}

async function readGenes(cache: MaizegdbCache, ids: readonly string[]): Promise<Array<GeneRecord | undefined>> {
  const index = await readMaizegdbIndex(cache, 'genes');
  return Promise.all(ids.map((id) => readIndexedRecord<GeneRecord>(cache, 'genes', index, id)));
}

async function readStructure(cache: MaizegdbCache, id: string): Promise<StructureRecord | undefined> {
  const index = await readMaizegdbIndex(cache, 'structures');
  return readIndexedRecord<StructureRecord>(cache, 'structures', index, id);
}

async function readLocus(cache: MaizegdbCache, id: string): Promise<LocusRecord | undefined> {
  const index = await readMaizegdbIndex(cache, 'loci');
  return readIndexedRecord<LocusRecord>(cache, 'loci', index, id);
}

async function readExpression(cache: MaizegdbCache, id: string): Promise<ExpressionRecord | undefined> {
  const index = await readMaizegdbIndex(cache, 'expression');
  return readIndexedRecord<ExpressionRecord>(cache, 'expression', index, id);
}

/** v4 gene → v5 gene（经 locus；0/多 都如实返回，不自动挑一个）。 */
async function v4ToV5(cache: MaizegdbCache, v4: string): Promise<{ loci: string[]; genes: string[] }> {
  const expression = await readExpression(cache, v4);
  const loci = [...(expression?.loci ?? [])];
  const genes = new Set<string>();
  for (const locus of loci) {
    const record = await readLocus(cache, locus);
    for (const gene of record?.genes ?? []) genes.add(gene);
  }
  return { loci, genes: [...genes].sort() };
}

/** v5 gene → locus → v4 expression gene(s)。 */
async function v5ExpressionCandidates(
  cache: MaizegdbCache,
  gene: GeneRecord,
): Promise<{ loci: LocusRecord[]; v4Genes: string[] }> {
  const loci: LocusRecord[] = [];
  const v4 = new Set<string>();
  for (const locusId of gene.loci) {
    const locus = await readLocus(cache, locusId);
    if (!locus) continue;
    loci.push(locus);
    for (const geneId of locus.v4_genes) v4.add(geneId);
  }
  return { loci, v4Genes: [...v4].sort() };
}

export interface MaizegdbToolOptions {
  /** 覆盖默认缓存目录（测试用）；默认 `~/.cache/plantomics/downloads/maizegdb/<最新日期>`。 */
  cacheRoot?: string;
  /** 覆盖期望源哈希（测试用）；默认用代码登记常量；null 表示不校验。 */
  expectedSources?: MaizegdbSourceHashes | null;
  /** 测试注入时钟。 */
  now?: () => number;
}

// ── 工具工厂 ────────────────────────────────────────────────────────────

export function createMaizegdbTools(options: MaizegdbToolOptions = {}): ToolDefinition[] {
  const now = options.now ?? (() => Date.now());

  const geneTool: ToolDefinition = {
    name: 'maizegdb_gene',
    description:
      'ID 空间：只收 MaizeGDB **gene model ID**（B73 v5 Zm00001eb… / v4 Zm00001d…），locus 名走 maizegdb_locus。\n'
      + '按 MaizeGDB gene model ID 取**基因结构/位置**：B73 NAM v5（Zm00001eb…）的染色体、起止、链、'
      + 'biotype、转录本/外显子/CDS 段、canonical transcript、locus、symbol 与 GO（来自官方 B73 v5 GFF3 + '
      + 'GM-GOTerms）。输入也接受 B73 v4 ID（Zm00001d…）：工具会经 locus 映射到 v5 gene，一对多时列出候选、'
      + '不自动挑一个。**不返回序列、变异、表型或表达量**；表达用 maizegdb_expression。'
      + '数据来自本地索引；索引未就位会明确报缓存缺失，不返回空结果。',
    parameters: {
      type: 'object',
      properties: {
        gene_id: { type: 'string', description: 'gene model ID：v5 如 Zm00001eb000010；v4 如 Zm00001d000001' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 5, description: '最多返回多少个转录本（默认 5）' },
      },
      required: ['gene_id'],
      additionalProperties: false,
    },
    async run(args, _ctx: ToolContext) {
      only(args, ['gene_id', 'limit']);
      const input = normalizeGeneId(args.gene_id);
      const limit = limitArg(args, 5, 20);
      const cache = await openCache(options);
      const meta = await readMaizegdbMeta(cache, options.expectedSources);
      const started = now();
      const at = atNow(now);

      let geneId = input;
      let mappedNote = '';
      if (V4_RE.test(input)) {
        const mapped = await v4ToV5(cache, input);
        if (mapped.genes.length === 0) {
          return localResult({
            body: [
              `MaizeGDB gene：${input} 是 B73 v4 gene model；本索引可查到它的表达（如果 Walley 矩阵有），`
                + '但 v4 GFF 结构没有落入本索引。',
              `v4 → v5 locus 映射：${mapped.loci.length > 0 ? mapped.loci.join('、') : '没有 locus 映射'}；`
                + '没有可用的 v5 结构目标。',
              '请改用 v5 ID（Zm00001eb…），或用 maizegdb_expression 按 v4 ID 查表达。',
            ].join('\n'),
            raw: { input, mapped_loci: mapped.loci, mapped_v5: mapped.genes, found: false },
            request: `local://maizegdb/gene/${input}`,
            url: `local://maizegdb/genes/${input}`,
            at,
            durationMs: now() - started,
            dataState: 'NO_DATA_CONFIRMED',
            extra: `${meta.version_note}｜${LICENSE_NOTE}`,
          });
        }
        if (mapped.genes.length > 1) {
          return localResult({
            body: [
              `MaizeGDB gene：v4 ID ${input} 经 locus ${mapped.loci.join('、')} 映射到 ${mapped.genes.length} 个 v5 gene，`
                + '未自动挑一个：',
              mapped.genes.map((id) => `- ${id}`).join('\n'),
              '请改用其中一个 v5 ID 查结构；v4 GFF 结构不在本索引内。',
            ].join('\n'),
            raw: { input, mapped_loci: mapped.loci, mapped_v5: mapped.genes, ambiguous: true },
            request: `local://maizegdb/gene/${input}`,
            url: `local://maizegdb/genes/${input}`,
            at,
            durationMs: now() - started,
            dataState: 'AMBIGUOUS_NO_DATA',
            extra: `${meta.version_note}｜${LICENSE_NOTE}`,
          });
        }
        geneId = mapped.genes[0] as string;
        mappedNote = `输入是 B73 v4 ID ${input}；经 locus ${mapped.loci.join('、')} 映射到 v5 ${geneId}。`;
      }

      const gene = await readGene(cache, geneId);
      if (!gene) {
        return localResult({
          body: [
            `MaizeGDB gene：B73 v5 索引（${meta.counts.genes} 个 gene model）里没有 ${geneId}。`,
            '这是「本索引没有该 ID」，不是「该基因在任何版本/任何物种都不存在」；请核对 ID 或版本。',
          ].join('\n'),
          raw: { input, resolved: geneId, found: false },
          request: `local://maizegdb/gene/${geneId}`,
          url: `local://maizegdb/genes/${geneId}`,
          at,
          durationMs: now() - started,
          dataState: 'NO_DATA_CONFIRMED',
          extra: `${meta.version_note}｜${LICENSE_NOTE}`,
        });
      }

      const structure = await readStructure(cache, gene.id);
      const rows = transcriptsTable(structure, limit);
      const body = [
        `MaizeGDB gene：${gene.id}（B73 NAM v5 / Zm00001eb.1）`,
        mappedNote,
        `- 位置：${gene.chr}:${gene.start}-${gene.end}（${gene.strand}，${gene.end - gene.start + 1} bp）`,
        `- 类型：${gene.biotype}｜转录本 ${gene.transcripts}｜canonical ${gene.canonical ?? '—'}`,
        `- locus：${gene.loci.length > 0 ? gene.loci.join('、') : '—'}｜symbol：${gene.symbol ?? '—'}`,
        goLine(gene.go),
        '',
        ...rows,
        '',
        `口径：${STRUCTURE_NOTE}。`,
      ].filter((line) => line !== '').join('\n');

      return localResult({
        body,
        raw: {
          input,
          gene,
          structure: structure ?? null,
          cache_date: cache.date,
        },
        request: `local://maizegdb/gene/${gene.id}`,
        url: `local://maizegdb/genes/${gene.id}`,
        at,
        durationMs: now() - started,
        extra: `${meta.version_note}｜${STRUCTURE_NOTE}｜${LICENSE_NOTE}`,
      });
    },
  };

  const expressionTool: ToolDefinition = {
    name: 'maizegdb_expression',
    description:
      '按 MaizeGDB gene model ID 取**表达值**：Walley et al. 2016 Science 发育图谱的 FPKM，'
      + 'B73 **v4**（Zm00001d…）23 个组织/条件（6-7 internode、embryo、endosperm、leaf zones、root zones、'
      + 'pollen、silk 等）。输入 v5 ID（Zm00001eb…）时经 locus 映射到 v4；一个 locus 对应多个 v4 基因时'
      + '列出候选、**不自动合并/平均**。FPKM 不是 raw counts/TPM；只代表 B73 v4 这批实验，'
      + '不是跨物种通用结论。可用 tissue 做子串过滤。',
    parameters: {
      type: 'object',
      properties: {
        gene_id: { type: 'string', description: 'gene model ID：v5 如 Zm00001eb000010；v4 如 Zm00001d000001' },
        tissue: { type: 'string', description: '可选：按组织/条件名做不区分大小写的子串过滤（如 endosperm、root）' },
        limit: { type: 'integer', minimum: 1, maximum: 23, default: 23, description: '最多返回多少个组织/条件（默认 23）' },
      },
      required: ['gene_id'],
      additionalProperties: false,
    },
    async run(args, _ctx: ToolContext) {
      only(args, ['gene_id', 'tissue', 'limit']);
      const input = normalizeGeneId(args.gene_id);
      const tissue = optionalText(args, 'tissue', 80);
      const limit = limitArg(args, 23, 23);
      const cache = await openCache(options);
      const meta = await readMaizegdbMeta(cache, options.expectedSources);
      const started = now();
      const at = atNow(now);

      let expressionRecord: ExpressionRecord | undefined;
      let contextNote = '';
      if (V5_RE.test(input)) {
        const gene = await readGene(cache, input);
        if (!gene) {
          return localResult({
            body: [
              `MaizeGDB expression：B73 v5 索引里没有 ${input}；无法接表达矩阵。`,
              '这是「本索引没有该 ID」，不是「该基因不表达」；请核对 v5 gene model ID。',
            ].join('\n'),
            raw: { input, found: false },
            request: `local://maizegdb/expression/${input}`,
            url: `local://maizegdb/expression/${input}`,
            at,
            durationMs: now() - started,
            dataState: 'NO_DATA_CONFIRMED',
            extra: `${meta.version_note}｜${EXPRESSION_NOTE}｜${LICENSE_NOTE}`,
          });
        }
        const { loci, v4Genes } = await v5ExpressionCandidates(cache, gene);
        const locusLabel = gene.loci.length > 0 ? gene.loci.join('、') : '—';
        if (gene.loci.length === 0) {
          return localResult({
            body: [
              `MaizeGDB expression：${gene.id} 没有 locus 关联，无法映射到 B73 v4 表达矩阵。`,
              '这是「没有 locus 映射」，不是「该基因不表达」；v4 表达矩阵的键是 v4 gene model，需经 locus 转换。',
            ].join('\n'),
            raw: { input, gene, loci: [], found: false },
            request: `local://maizegdb/expression/${input}`,
            url: `local://maizegdb/expression/${input}`,
            at,
            durationMs: now() - started,
            dataState: 'NO_DATA_CONFIRMED',
            extra: `${meta.version_note}｜${EXPRESSION_NOTE}｜${LICENSE_NOTE}`,
          });
        }
        if (v4Genes.length === 0) {
          return localResult({
            body: [
              `MaizeGDB expression：${gene.id}（locus ${locusLabel}）没有落在 Walley 2016 v4 表达矩阵的 v4 基因。`,
              '这是「该 locus 没有 v4 表达记录」，不是「该基因不表达」；也可能是 v5/v4 locus 名不一致。',
            ].join('\n'),
            raw: { input, gene, loci: loci.map((item) => item.id), v4_genes: [], found: false },
            request: `local://maizegdb/expression/${input}`,
            url: `local://maizegdb/expression/${input}`,
            at,
            durationMs: now() - started,
            dataState: 'NO_DATA_CONFIRMED',
            extra: `${meta.version_note}｜${EXPRESSION_NOTE}｜${LICENSE_NOTE}`,
          });
        }
        if (v4Genes.length > 1) {
          return localResult({
            body: [
              `MaizeGDB expression：${gene.id}（locus ${locusLabel}）对应 ${v4Genes.length} 个 v4 基因，`
                + '未自动合并/平均：',
              v4Genes.map((id) => `- ${id}`).join('\n'),
              '请用其中一个 v4 ID 明确查询；一个 locus 的多个 v4 gene model 表达值不应被静默平均。',
            ].join('\n'),
            raw: { input, gene, loci: loci.map((item) => item.id), v4_genes: v4Genes, ambiguous: true },
            request: `local://maizegdb/expression/${input}`,
            url: `local://maizegdb/expression/${input}`,
            at,
            durationMs: now() - started,
            dataState: 'AMBIGUOUS_NO_DATA',
            extra: `${meta.version_note}｜${EXPRESSION_NOTE}｜${LICENSE_NOTE}`,
          });
        }
        const v4 = v4Genes[0] as string;
        expressionRecord = await readExpression(cache, v4);
        contextNote = `输入 ${gene.id}（locus ${locusLabel}）→ v4 ${v4}；v5/v4 通过 locus 映射。`;
      } else {
        expressionRecord = await readExpression(cache, input);
        if (!expressionRecord) {
          return localResult({
            body: [
              `MaizeGDB expression：Walley 2016 B73 v4 矩阵（${meta.counts.expression} 个 v4 基因）里没有 ${input}。`,
              '这是「该 v4 gene model 不在矩阵里」，不是「该基因不表达」。',
            ].join('\n'),
            raw: { input, found: false },
            request: `local://maizegdb/expression/${input}`,
            url: `local://maizegdb/expression/${input}`,
            at,
            durationMs: now() - started,
            dataState: 'NO_DATA_CONFIRMED',
            extra: `${meta.version_note}｜${EXPRESSION_NOTE}｜${LICENSE_NOTE}`,
          });
        }
        contextNote = `输入是 B73 v4 gene model ${input}；矩阵直接以 v4 ID 为键。`;
      }

      const record = expressionRecord as ExpressionRecord;
      const tissues = record.tissues;
      const selected = tissue === undefined
        ? tissues.map((name, index) => ({ name, index }))
        : tissues
          .map((name, index) => ({ name, index }))
          .filter((item) => item.name.toLowerCase().includes(tissue.toLowerCase()));
      if (selected.length === 0) {
        return localResult({
          body: [
            `MaizeGDB expression：tissue 过滤 “${tissue ?? ''}” 没有命中。`,
            `可用组织/条件（${tissues.length}）：${tissues.join('、')}。`,
            '这是过滤条件未命中，不是该基因在这些组织里表达为 0。',
          ].join('\n'),
          raw: { input, v4_gene: record.gene, tissue: tissue ?? null, tissues, found: false },
          request: `local://maizegdb/expression/${record.gene}`,
          url: `local://maizegdb/expression/${record.gene}`,
          at,
          durationMs: now() - started,
          dataState: 'NO_DATA_SENTINEL',
          extra: `${meta.version_note}｜${EXPRESSION_NOTE}｜${LICENSE_NOTE}`,
        });
      }

      const shown = selected.slice(0, limit);
      const study = meta.expression_study;
      const valueLine = shown
        .map((item) => `${item.name}=${formatValue(record.values[item.index] ?? null)}`)
        .join('；');
      const body = [
        `MaizeGDB expression：${record.gene}（${study.citation}；DOI ${study.doi}；${study.annotation}；FPKM）`,
        contextNote,
        `${tissues.length} 个组织/条件${tissue ? `；过滤 “${tissue}” 命中 ${selected.length} 个` : ''}：${valueLine}`,
        selected.length > shown.length ? `（只列前 ${shown.length} / ${selected.length} 个；用 limit 调整）` : '',
        `口径：${EXPRESSION_NOTE}；表达值来自 MaizeGDB 托管的 Walley 2016 数据集，不是 MaizeGDB 自产实验，`
          + '不得把 maize 的表达当作跨物种通用结论。',
      ].filter((line) => line !== '').join('\n');

      return localResult({
        body,
        raw: {
          input,
          v4_gene: record.gene,
          loci: record.loci,
          tissues,
          selected_tissues: selected.map((item) => item.name),
          values: record.values,
          citation: study.citation,
          doi: study.doi,
          cache_date: cache.date,
        },
        request: `local://maizegdb/expression/${record.gene}${tissue ? `?tissue=${tissue}` : ''}`,
        url: `local://maizegdb/expression/${record.gene}`,
        at,
        durationMs: now() - started,
        extra: `${meta.version_note}｜${EXPRESSION_NOTE}｜${LICENSE_NOTE}`,
      });
    },
  };

  const locusTool: ToolDefinition = {
    name: 'maizegdb_locus',
    description:
      'ID 空间：locus 名（数字或 symbol，如 109939982 / zyp1）或 B73 v5/v4 gene model ID；不接受 v3 GRMZM/AC…。\n'
      + '按 MaizeGDB locus 名（数字或 symbol，如 109939982 / zyp1）或任一 gene model ID 查**locus 关联**：'
      + 'locus 坐标范围、包含的 B73 v5 gene model、symbol、GO 并集，以及可接 Walley 2016 v4 表达矩阵的 '
      + 'v4 基因。一个 locus 可以有多个 gene model；locus 名是 MaizeGDB 的关联单位，不是跨库通用基因 ID。'
      + '数据来自本地索引；索引未就位会明确报缓存缺失。',
    parameters: {
      type: 'object',
      properties: {
        locus: { type: 'string', description: 'locus 名（如 109939982、zyp1）或 gene model ID（v5/v4）' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '最多返回多少个 gene model（默认 20）' },
      },
      required: ['locus'],
      additionalProperties: false,
    },
    async run(args, _ctx: ToolContext) {
      only(args, ['locus', 'limit']);
      const input = normalizeLocus(args.locus);
      const limit = limitArg(args, 20, 50);
      const cache = await openCache(options);
      const meta = await readMaizegdbMeta(cache, options.expectedSources);
      const started = now();
      const at = atNow(now);

      let locusId: string | null = null;
      let viaGene: string | null = null;
      if (isGeneId(input)) {
        if (V5_RE.test(input)) {
          const gene = await readGene(cache, input);
          if (!gene) {
            return localResult({
              body: [
                `MaizeGDB locus：B73 v5 索引里没有 gene model ${input}；无法查 locus。`,
                '这是「本索引没有该 ID」，不是「该基因没有 locus」。',
              ].join('\n'),
              raw: { input, found: false },
              request: `local://maizegdb/locus/${input}`,
              url: `local://maizegdb/locus/${input}`,
              at,
              durationMs: now() - started,
              dataState: 'NO_DATA_CONFIRMED',
              extra: `${meta.version_note}｜${LOCUS_NOTE}｜${LICENSE_NOTE}`,
            });
          }
          if (gene.loci.length === 0) {
            return localResult({
              body: [
                `MaizeGDB locus：gene model ${gene.id} 没有 locus 关联。`,
                '这是「没有 locus 关联」，不是「该基因没有功能」；可用 maizegdb_gene 直接看结构/位置。',
              ].join('\n'),
              raw: { input, gene, loci: [], found: false },
              request: `local://maizegdb/locus/${input}`,
              url: `local://maizegdb/locus/${input}`,
              at,
              durationMs: now() - started,
              dataState: 'NO_DATA_CONFIRMED',
              extra: `${meta.version_note}｜${LOCUS_NOTE}｜${LICENSE_NOTE}`,
            });
          }
          if (gene.loci.length > 1) {
            return localResult({
              body: [
                `MaizeGDB locus：gene model ${gene.id} 关联 ${gene.loci.length} 个 locus，未自动挑一个：`,
                gene.loci.map((id) => `- ${id}`).join('\n'),
                '请直接用其中一个 locus 名查询。',
              ].join('\n'),
              raw: { input, gene, loci: gene.loci, ambiguous: true },
              request: `local://maizegdb/locus/${input}`,
              url: `local://maizegdb/locus/${input}`,
              at,
              durationMs: now() - started,
              dataState: 'AMBIGUOUS_NO_DATA',
              extra: `${meta.version_note}｜${LOCUS_NOTE}｜${LICENSE_NOTE}`,
            });
          }
          locusId = gene.loci[0] as string;
          viaGene = gene.id;
        } else {
          const mapped = await v4ToV5(cache, input);
          if (mapped.loci.length === 0) {
            return localResult({
              body: [
                `MaizeGDB locus：v4 gene model ${input} 没有 locus 映射；无法定位 locus。`,
                '这是「没有 locus 映射」，不是「该基因不存在」。',
              ].join('\n'),
              raw: { input, found: false },
              request: `local://maizegdb/locus/${input}`,
              url: `local://maizegdb/locus/${input}`,
              at,
              durationMs: now() - started,
              dataState: 'NO_DATA_CONFIRMED',
              extra: `${meta.version_note}｜${LOCUS_NOTE}｜${LICENSE_NOTE}`,
            });
          }
          if (mapped.loci.length > 1) {
            return localResult({
              body: [
                `MaizeGDB locus：v4 gene model ${input} 映射到多个 locus，未自动挑一个：`,
                mapped.loci.map((id) => `- ${id}`).join('\n'),
                '请直接用 locus 名查询。',
              ].join('\n'),
              raw: { input, loci: mapped.loci, ambiguous: true },
              request: `local://maizegdb/locus/${input}`,
              url: `local://maizegdb/locus/${input}`,
              at,
              durationMs: now() - started,
              dataState: 'AMBIGUOUS_NO_DATA',
              extra: `${meta.version_note}｜${LOCUS_NOTE}｜${LICENSE_NOTE}`,
            });
          }
          locusId = mapped.loci[0] as string;
          viaGene = input;
        }
        if (!locusId) {
          return localResult({
            body: [
              `MaizeGDB locus：gene model ${input} 没有 locus 关联。`,
              '这是「没有 locus 关联」，不是「该基因没有功能」；可用 maizegdb_gene 直接看结构/位置。',
            ].join('\n'),
            raw: { input, found: false },
            request: `local://maizegdb/locus/${input}`,
            url: `local://maizegdb/locus/${input}`,
            at,
            durationMs: now() - started,
            dataState: 'NO_DATA_CONFIRMED',
            extra: `${meta.version_note}｜${LOCUS_NOTE}｜${LICENSE_NOTE}`,
          });
        }
      } else {
        locusId = input;
      }

      const locus = await readLocus(cache, locusId);
      if (!locus) {
        return localResult({
          body: [
            `MaizeGDB locus：B73 v5 索引（${meta.counts.loci} 个 locus）里没有 ${locusId}。`,
            '这是「本索引没有该 locus」，不是「该 locus 不存在」；请核对 locus 名或改用 gene model ID。',
          ].join('\n'),
          raw: { input, resolved_locus: locusId, found: false },
          request: `local://maizegdb/locus/${locusId}`,
          url: `local://maizegdb/locus/${locusId}`,
          at,
          durationMs: now() - started,
          dataState: 'NO_DATA_CONFIRMED',
          extra: `${meta.version_note}｜${LOCUS_NOTE}｜${LICENSE_NOTE}`,
        });
      }

      const genes = await readGenes(cache, locus.genes.slice(0, limit));
      const rows = genes
        .filter((gene): gene is GeneRecord => gene !== undefined)
        .map((gene) => [
          gene.id,
          `${gene.chr}:${gene.start}-${gene.end}`,
          gene.biotype,
          gene.symbol ?? '—',
          gene.transcripts,
          gene.go.length,
        ]);
      const span = locus.chromosomes.length === 1
        ? `${locus.chromosomes[0]}:${locus.start}-${locus.end}`
        : `跨 ${locus.chromosomes.length} 条染色体（${locus.chromosomes.join('、')}）`;
      const body = [
        `MaizeGDB locus：${locus.id}（${span}，${locus.genes.length} 个 v5 gene model）`,
        viaGene ? `输入 ${viaGene} 解析到 locus ${locus.id}。` : '',
        locus.symbols.length > 0 ? `- symbol：${locus.symbols.join('、')}` : '',
        `- v4 表达基因：${locus.v4_genes.length > 0 ? locus.v4_genes.join('、') : '无（该 locus 没有落在 Walley 2016 矩阵）'}`,
        '',
        rows.length > 0
          ? renderTable(['gene model', '位置', '类型', 'symbol', '转录本', 'GO'], rows, { maxRows: limit, maxCell: 40 })
          : '该 locus 没有可用的 v5 gene model 摘要。',
        locus.genes.length > limit ? `只列前 ${limit} / ${locus.genes.length} 个；用 limit 调整。` : '',
        '',
        goLine(locus.go),
        '',
        `口径：${LOCUS_NOTE}。表达需用 maizegdb_expression 按 v4 基因或 v5 ID 查；本工具不返回表达值。`,
      ].filter((line) => line !== '').join('\n');

      return localResult({
        body,
        raw: {
          input,
          resolved_locus: locus.id,
          locus,
          genes: rows.length,
          cache_date: cache.date,
        },
        request: `local://maizegdb/locus/${locus.id}`,
        url: `local://maizegdb/loci/${locus.id}`,
        at,
        durationMs: now() - started,
        extra: `${meta.version_note}｜${LOCUS_NOTE}｜${LICENSE_NOTE}`,
      });
    },
  };

  return [geneTool, expressionTool, locusTool];
}

export const tools: ToolDefinition[] = createMaizegdbTools();
