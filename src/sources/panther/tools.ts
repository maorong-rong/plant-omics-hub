/**
 * PANTHER 三个查询级出口：基因→家族/亚家族、家族→成员、家族→GO 注释。
 *
 * 数据来源与口径（详见 manifest.ts 的实测记录）：
 *   - `geneinfo`（REST）：基因 → family_id / sf_id / 名称；GO 只有 id/name，**无证据码**；
 *   - `treeinfo`（REST）：family → 树，叶节点即成员；`taxonFltr` 可把 7 MB 收到 70 KB；
 *   - PAINT 家族注释（本地缓存）：family:ANn → GO/PC；文件不逐行给证据码，按 PAINT 方法记 IBA。
 *
 * 许可：数据层未核实；本地研究用途、不再分发。不要写成「已获再分发许可」。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { provenance, renderTable, truncateToBytes, utf8Bytes } from '../../core/format.js';
import { validateArgs } from '../../core/invoke.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest, withRequestEvidence } from '../../core/request.js';
import type { DataState } from '../../core/state.js';
import type { HttpResult, ToolContext, ToolDefinition, ToolResult } from '../../core/types.js';
import { failureText } from '../outcome.js';
import {
  PantherCacheNotReadyError,
  PANTHER_PAINT,
  readFamilyAnnotations,
  readManifestTask,
  resolvePantherCache,
} from './cache.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const PANTHER_VERSION = 'PANTHER 19.0';
const LICENSE_NOTE = '许可：数据层**未核实**；本项目仅本地研究用途缓存、不再分发，不声称已获再分发许可';
const GO_EVIDENCE_NOTE = 'IBA（PAINT 祖先节点注释；家族注释文件不逐行带证据码，按 PAINT 方法记；不是实验验证）';
const MAX_GENES = 10;

// ── 参数校验（全部在联网/读缓存之前）────────────────────────────────────

function only(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`不认识的参数：${unknown.join(', ')}；允许：${allowed.join(', ')}（尚未联网）`);
  }
}

function textArg(args: Obj, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if (text.length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  if (/[\u0000-\u001F\u007F]/.test(text)) throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未联网）`);
  return text;
}

function optionalText(args: Obj, key: string, max: number): string | undefined {
  if (args[key] === undefined) return undefined;
  return textArg(args, key, max);
}

function taxonArg(args: Obj, key: string, required: boolean): string | undefined {
  const raw = required ? textArg(args, key, 7) : optionalText(args, key, 7);
  if (raw === undefined) return undefined;
  if (!/^\d{1,7}$/.test(raw) || Number(raw) <= 0) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 NCBI taxon ID（1–7 位数字，如拟南芥 3702；尚未联网）`);
  }
  return raw;
}

function limitArg(args: Obj, fallback: number, maximum: number): number {
  const raw = args.limit;
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > maximum) {
    throw new InvalidArgumentError(`参数 limit 必须是 1–${maximum} 的整数（尚未联网）`);
  }
  return raw;
}

export function normalizeFamilyId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 family_id 必须是非空字符串（尚未联网）');
  }
  const id = raw.trim().toUpperCase();
  if (!/^PTHR\d{5}$/.test(id)) {
    throw new InvalidArgumentError(
      `family_id 需为 PANTHER 家族 ID（PTHR + 5 位数字，如 PTHR31989）；亚家族请用 subfamily 参数（尚未联网）`,
    );
  }
  return id;
}

function normalizeGeneList(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 gene_id 必须是非空字符串（可用逗号分隔多个；尚未联网）');
  }
  const genes = raw.split(',').map((item) => item.trim()).filter(Boolean);
  if (genes.length === 0) throw new InvalidArgumentError('参数 gene_id 没有有效值（尚未联网）');
  if (genes.length > MAX_GENES) {
    throw new InvalidArgumentError(`一次最多 ${MAX_GENES} 个基因（收到 ${genes.length} 个；尚未联网）`);
  }
  for (const gene of genes) {
    if (!/^[A-Za-z0-9_.:|=/+-]{1,80}$/.test(gene)) {
      throw new InvalidArgumentError(`基因 ID 含不允许字符：${gene.slice(0, 40)}（尚未联网）`);
    }
  }
  return genes;
}

// ── 共享解析 ────────────────────────────────────────────────────────────

function obj(value: unknown, what: string, url = API_BASE): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}不是对象`, { url });
  }
  return value as Obj;
}

function optString(value: unknown, max = 200): string | undefined {
  if (value === null || value === undefined) return undefined;
  // 规范名只做空白归一：折叠连续空白、去掉首尾，不改写上游拼写。
  const raw = String(value).replace(/\s+/g, ' ').trim();
  if (!raw) return undefined;
  const chars = [...raw];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

async function callJson(
  ctx: ToolContext,
  pathname: string,
  params: Record<string, string>,
  options: { timeoutMs?: number; maxTotalMs?: number } = {},
): Promise<{ res: HttpResult; prepared: ReturnType<typeof prepareRequest> }> {
  const url = new URL(`${API_BASE}${pathname}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const prepared = prepareRequest({ url: url.href, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, {
    timeoutMs: options.timeoutMs ?? 25_000,
    retries: 1,
    maxTotalMs: options.maxTotalMs ?? 45_000,
  });
  if (res.status !== 200) {
    throw new UpstreamError(`PANTHER 返回 HTTP ${res.status}，不能当作查无结果`, {
      url: prepared.url,
      request: prepared.request,
      status: res.status,
    });
  }
  return { res, prepared };
}

// ── panther_classify ────────────────────────────────────────────────────

interface GeneRow {
  readonly gene: string;
  readonly familyId: string;
  readonly familyName: string;
  readonly sfId: string;
  readonly sfName: string;
  readonly mappedId: string;
  readonly accession: string;
  readonly goTerms: readonly string[];
}

function parseGeneInfo(payload: unknown, requested: readonly string[]): { rows: GeneRow[]; unmapped: string[] } {
  const root = obj(payload, 'PANTHER geneinfo 响应');
  const search = obj(root.search, 'search');
  if (typeof search.error === 'string' && search.error.trim()) {
    throw new UpstreamError(`PANTHER geneinfo 业务错误：${search.error.trim()}`, { url: API_BASE });
  }
  const mapped = search.mapped_genes;
  const unmappedRaw = search.unmapped_list === undefined ? undefined : obj(search.unmapped_list, 'unmapped_list');
  const unmappedValue = unmappedRaw?.unmapped;
  const unmapped = (Array.isArray(unmappedValue) ? unmappedValue : typeof unmappedValue === 'string' ? unmappedValue.split(',') : [])
    .map((item) => String(item).trim())
    .filter(Boolean);
  if (mapped === undefined || mapped === null) return { rows: [], unmapped };
  const mappedObj = obj(mapped, 'mapped_genes');
  const genes = asArray(mappedObj.gene);
  const rows = genes.map((raw, index) => {
    const gene = obj(raw, `mapped_genes.gene[${index}]`);
    const familyId = optString(gene.family_id, 20);
    if (!familyId || !/^PTHR\d{5}$/.test(familyId)) {
      throw new UpstreamShapeError(`mapped_genes.gene[${index}].family_id 不是 PTHR 家族 ID`, { url: API_BASE });
    }
    const sfId = optString(gene.sf_id, 30) ?? '';
    if (sfId && !/^PTHR\d{5}:SF\d+$/.test(sfId)) {
      throw new UpstreamShapeError(`mapped_genes.gene[${index}].sf_id 不是 PTHR:SF 形式`, { url: API_BASE });
    }
    const annotations = gene.annotation_type_list === undefined
      ? []
      : asArray(obj(gene.annotation_type_list, 'annotation_type_list').annotation_data_type);
    const go = new Set<string>();
    for (const rawType of annotations) {
      const type = obj(rawType, 'annotation_data_type');
      const list = type.annotation_list;
      if (list === undefined || list === null) continue;
      for (const rawAnnotation of asArray(obj(list, 'annotation_list').annotation)) {
        const annotation = obj(rawAnnotation, 'annotation');
        const id = optString(annotation.id, 20);
        if (id && /^GO:\d{7}$/.test(id)) go.add(id);
      }
    }
    return {
      gene: optString(gene.mapped_id_list, 120) ?? requested[index] ?? '—',
      familyId,
      familyName: optString(gene.family_name, 300) ?? '—',
      sfId: sfId || '—',
      sfName: optString(gene.sf_name, 300) ?? '—',
      mappedId: optString(gene.mapped_id_list, 120) ?? '—',
      accession: optString(gene.accession, 200) ?? '—',
      goTerms: [...go].sort(),
    };
  });
  return { rows, unmapped };
}

// ── panther_family ──────────────────────────────────────────────────────

interface Leaf {
  readonly organism: string;
  readonly symbol: string;
  readonly geneId: string;
  readonly definition: string;
  readonly sfId: string;
  readonly sfName: string;
  readonly node: string;
}

function collectLeaves(node: Obj): Leaf[] {
  const type = optString(node.tree_node_type, 20);
  const children = node.children === undefined ? [] : asArray(obj(node.children, 'children').annotation_node);
  if (type === 'LEAF' || children.length === 0) {
    return [{
      organism: optString(node.organism, 120) ?? '—',
      symbol: optString(node.gene_symbol, 80) ?? '—',
      geneId: optString(node.gene_id, 120) ?? '—',
      definition: optString(node.definition, 160) ?? '—',
      sfId: optString(node.prop_sf_id, 30) ?? '—',
      sfName: optString(node.sf_name, 120) ?? '—',
      node: optString(node.persistent_id, 30) ?? '—',
    }];
  }
  const leaves: Leaf[] = [];
  for (const child of children) leaves.push(...collectLeaves(obj(child, 'children.annotation_node')));
  return leaves;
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

// ── 工具工厂 ────────────────────────────────────────────────────────────

export interface PantherToolOptions {
  /** 覆盖默认缓存目录（测试用）；默认 `~/.cache/plantomics/downloads/panther/<最新日期>`。 */
  cacheRoot?: string;
  /** 覆盖 PAINT 文件的期望 sha256（测试用）；默认用代码登记的常量。 */
  expectedSha256?: string;
  /** 测试注入时钟。 */
  now?: () => number;
}

export function createPantherTools(options: PantherToolOptions = {}): ToolDefinition[] {
  const now = options.now ?? (() => Date.now());

  const classify: ToolDefinition = {
    name: 'panther_classify',
    description:
      '按基因 ID + 物种 taxon ID 查 PANTHER 的**家族/亚家族分类**：返回 family_id、亚家族 sf_id、'
      + '家族名/亚家族名、映射到的 PANTHER 基因记录，以及该基因在 geneinfo 响应里带的 GO 术语数。'
      + '一次最多 10 个基因（逗号分隔）。`unmapped_list` 表示 PANTHER 没有该基因的映射，**不等于基因不存在**。'
      + '这是 PANTHER 的进化分类（HMM + 系统发育树），不是实验验证的基因家族；'
      + 'GO 证据码请用 panther_go 或本仓 QuickGO，geneinfo 本身不返回证据码。'
      + '常见植物 taxon：拟南芥 3702、水稻 39947、小麦 4565、玉米 4577；完整列表用 supportedgenomes。',
    parameters: {
      type: 'object',
      properties: {
        gene_id: { type: 'string', description: '基因 ID，一个或用逗号分隔最多 10 个（如 AT1G01010,AT2G42060）' },
        organism: { type: 'string', description: 'NCBI taxon ID（如拟南芥 3702、水稻 39947、小麦 4565、玉米 4577）' },
      },
      required: ['gene_id', 'organism'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['gene_id', 'organism']);
      const genes = normalizeGeneList(args.gene_id);
      const organism = taxonArg(args, 'organism', true) as string;
      const { res, prepared } = await withRequestEvidence(ctx, (scoped) => callJson(scoped, '/geneinfo', {
        organism,
        geneInputList: genes.join(','),
      }));
      const parsed = parseGeneInfo(res.data, genes);
      const subfamilyCount = new Set(parsed.rows.map((row) => row.sfId)).size;
      const nameTruncated = parsed.rows.some((row) => [...row.familyName].length > 48 || [...row.sfName].length > 48);
      const body = parsed.rows.length === 0
        ? [
          `PANTHER 基因→家族/亚家族：没有映射（taxon ${organism}；请求 ${genes.length} 个基因）。`,
          `未映射：${parsed.unmapped.join(', ') || genes.join(', ')}。`,
          '这是 PANTHER 的 `unmapped_list`：没有该基因的映射，**不等于基因不存在**；'
            + '换基因 ID 体系（TAIR/UniProt/Ensembl）或先确认物种 taxon。',
        ].join('\n')
        : [
          `PANTHER 基因→家族/亚家族：taxon ${organism}；${parsed.rows.length} 个基因，${subfamilyCount} 个亚家族。`,
          renderTable(
            ['基因', '家族', '家族名（规范名）', '亚家族', '亚家族名（规范名）', 'GO 条'],
            parsed.rows.map((row) => [row.gene, row.familyId, row.familyName, row.sfId, row.sfName, row.goTerms.length]),
            { maxRows: 10, maxCell: 48 },
          ),
          nameTruncated
            ? '名称列超过 48 字符处标 …；**完整规范名不截断地放在 structuredContent.canonical_names**（family_id/sf_id 是规范 ID）。'
            : '',
          parsed.unmapped.length > 0 ? `未映射：${parsed.unmapped.join(', ')}（PANTHER 没有映射，不等于基因不存在）。` : '',
          '口径：family/sf 是 PANTHER 的进化分类，不是实验验证的基因家族；geneinfo 不返回 GO 证据码。',
        ].filter(Boolean).join('\n');

      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        raw: {
          organism,
          requested: genes,
          rows: parsed.rows.map((row) => ({
            gene: row.gene, family_id: row.familyId, family_name: row.familyName,
            sf_id: row.sfId, sf_name: row.sfName, mapped_id: row.mappedId, accession: row.accession,
            go_count: row.goTerms.length,
          })),
          unmapped: parsed.unmapped,
        },
        structured: {
          organism,
          requested: genes,
          // 规范名：上游 family_name/sf_name 原值（只做空白归一，不改写）；ID 是规范锚点。
          canonical_names: parsed.rows.map((row) => ({
            gene: row.gene,
            family_id: row.familyId,
            family_name: row.familyName,
            sf_id: row.sfId,
            sf_name: row.sfName,
          })),
          names_truncated_in_text: nameTruncated,
        },
        extra: `${PANTHER_VERSION}｜${LICENSE_NOTE}`,
      });
    },
  };

  const family: ToolDefinition = {
    name: 'panther_family',
    description:
      '按 PANTHER 家族 ID（PTHR + 5 位数字，如 PTHR31989）取该家族的**成员叶节点**：基因符号、物种、'
      + '基因 ID、定义、亚家族 SF。`organism`（taxon ID）会作为 `taxonFltr` 收窄上游树（7 MB → 约 70 KB），'
      + '大家族/全物种查询建议一定给；否则可能顶到 45 s 超时并报错，而不是「没有成员」。'
      + '`treeinfo` **不带家族名**：家族名请用 panther_classify 按成员基因查。'
      + '这是系统发育分类的成员，不是实验验证的基因家族；不返回 HMM 打分、比对或表达。',
    parameters: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'PANTHER 家族 ID，如 PTHR31989（不带 :SF）' },
        organism: { type: 'string', description: '可选 NCBI taxon ID；作为 taxonFltr 只取该物种的叶节点' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30, description: '最多返回多少个成员（默认 30）' },
      },
      required: ['family_id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      only(args, ['family_id', 'organism', 'limit']);
      const familyId = normalizeFamilyId(args.family_id);
      const organism = taxonArg(args, 'organism', false);
      const limit = limitArg(args, 30, 100);
      const params: Record<string, string> = { family: familyId };
      if (organism !== undefined) params.taxonFltr = organism;

      const { res, prepared } = await withRequestEvidence(ctx, (scoped) => callJson(scoped, '/treeinfo', params, {
        timeoutMs: 30_000,
        maxTotalMs: 60_000,
      }));
      const root = obj(res.data, 'PANTHER treeinfo 响应');
      const search = obj(root.search, 'search');
      if (typeof search.error === 'string' && search.error.trim()) {
        const error = new UpstreamShapeError(
          `PANTHER treeinfo 对 family=${familyId} 返回「${search.error.trim()}」：该 family 没有树；`
            + '不把它写成「PANTHER 没有这个家族」',
          { url: prepared.url, request: prepared.request, status: res.status, dataState: 'NO_DATA_CONFIRMED' },
        );
        error.dataState = 'NO_DATA_CONFIRMED';
        throw error;
      }
      const topology = obj(search.tree_topology, 'tree_topology');
      const rootNode = obj(topology.annotation_node, 'tree_topology.annotation_node');
      const leaves = collectLeaves(rootNode);
      const organisms = [...new Set(leaves.map((leaf) => leaf.organism))].filter((item) => item !== '—');
      const sfs = new Map<string, number>();
      for (const leaf of leaves) {
        if (leaf.sfId !== '—') sfs.set(leaf.sfId, (sfs.get(leaf.sfId) ?? 0) + 1);
      }
      const topSfs = [...sfs.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6);
      const shown = leaves.slice(0, limit);
      const body = leaves.length === 0
        ? [
          `PANTHER 家族 ${familyId}${organism ? `（taxon ${organism}）` : ''}：树里没有叶节点。`,
          '这是该 family/taxon 组合在本次树响应里没有叶节点；不写成「家族不存在」。',
        ].join('\n')
        : [
          `PANTHER 家族 ${familyId}${organism ? `（taxon ${organism}）` : ''}：叶节点 ${leaves.length} 个，`
            + `物种 ${organisms.length} 个，亚家族 ${sfs.size} 个。`,
          organism ? `上游用 taxonFltr=${organism} 收窄；成员仅为该 taxon 的叶节点。` : '未给 organism：上游返回全物种树，大家族可能超时。',
          topSfs.length > 0 ? `亚家族分布：${topSfs.map(([id, count]) => `${id}(${count})`).join('、')}` : '',
          renderTable(
            ['基因符号', '物种', '亚家族', '定义'],
            shown.map((leaf) => [leaf.symbol, leaf.organism, leaf.sfId, leaf.definition]),
            { maxRows: limit, maxCell: 32 },
          ),
          leaves.length > shown.length ? `仅显示前 ${shown.length} / ${leaves.length} 个；用 limit 调整。` : '',
          '口径：这是 PANTHER 树上的成员；treeinfo 不带家族名，家族名用 panther_classify 查。不是实验验证的基因家族。',
        ].filter(Boolean).join('\n');

      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        raw: {
          family_id: familyId,
          organism: organism ?? null,
          leaf_count: leaves.length,
          organism_count: organisms.length,
          subfamilies: topSfs.map(([id, count]) => ({ id, count })),
          leaves: shown.map((leaf) => ({
            symbol: leaf.symbol, organism: leaf.organism, gene_id: leaf.geneId,
            definition: leaf.definition, sf_id: leaf.sfId, sf_name: leaf.sfName, node: leaf.node,
          })),
        },
        extra: `${PANTHER_VERSION}｜${LICENSE_NOTE}`,
      });
    },
  };

  const go: ToolDefinition = {
    name: 'panther_go',
    description:
      '按 PANTHER 家族 ID 取该家族的 **GO 注释**（来自本地缓存的 PAINT 祖先节点注释文件）：'
      + '返回 GO 术语 ID、被多少个祖先节点注释、亚家族分布、蛋白分类（PC）与节点样例。'
      + '可选 `subfamily`（SF 号或 PTHR:SF 全名）只看一个亚家族。'
      + '**证据码按 PAINT 方法统一标 IBA**：缓存文件逐行只有 GO/PC 列表、不带 evidence 列，'
      + '因此正文明确写「文件未逐行给证据码」；这不是实验验证，也不把 PANTHER 家族当实验验证的基因家族。'
      + 'GO 名称不在该文件里，用 QuickGO/Planteome 取。'
      + '缓存未就位时工具**明确报错并给下载/建索引命令**，不返回空结果；数据只在本机缓存，不入仓、不再分发。',
    parameters: {
      type: 'object',
      properties: {
        family_id: { type: 'string', description: 'PANTHER 家族 ID，如 PTHR31989' },
        subfamily: { type: 'string', description: '可选：SF 号（如 SF424）或 PTHR31989:SF424' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '最多返回多少个 GO 术语（默认 20）' },
      },
      required: ['family_id'],
      additionalProperties: false,
    },
    async run(args) {
      only(args, ['family_id', 'subfamily', 'limit']);
      const familyId = normalizeFamilyId(args.family_id);
      const subRaw = optionalText(args, 'subfamily', 30);
      let subfamily: string | undefined;
      if (subRaw !== undefined) {
        const text = subRaw.toUpperCase();
        if (/^SF\d+$/.test(text)) subfamily = `${familyId}:${text}`;
        else if (new RegExp(`^${familyId}:SF\\d+$`).test(text)) subfamily = text;
        else throw new InvalidArgumentError('subfamily 只接受 SF 号（如 SF424）或与 family_id 匹配的 PTHR:SF 全名（尚未读缓存）');
      }
      const limit = limitArg(args, 20, 50);
      const started = now();
      let cache: Awaited<ReturnType<typeof resolvePantherCache>>;
      try {
        cache = await resolvePantherCache(options.cacheRoot);
      } catch (error) {
        if (!(error instanceof PantherCacheNotReadyError)) throw error;
        /**
         * 缓存缺失必须**可见且可执行**：返回 `{code:"cache_missing", path, how_to_fill}`，
         * 不是空数组、也不是把整段安装说明甩进上下文。上游/本地失败与「0 条」分开。
         */
        const at = new Date(now()).toISOString();
        const request = `LOCAL panther_go(family=${familyId}${subfamily ? `,subfamily=${subfamily}` : ''})`;
        const pathText = error.cacheDir ?? '~/.cache/plantomics/downloads/panther/<日期>';
        const howToFill = [
          'npm run build',
          `npm run download -- ${PANTHER_PAINT.url} --source panther --expect-sha256 ${PANTHER_PAINT.sha256}`,
          'npm run panther:index',
        ];
        const body = [
          failureText({
            code: 'cache_missing',
            message: 'PANTHER 家族 GO 的本地缓存未就位；这是缓存缺失，不是「该家族没有 GO」。',
            endpoint: pathText,
            tried_at: at,
            alternative: 'panther_classify / panther_family（走 REST，不需要本地 PAINT 缓存）',
            detail: { path: pathText, how_to_fill: howToFill, instructions: error.message },
          }),
          `缓存目录：${pathText}`,
          '补齐步骤（本机执行；约 23 MB 下载 + 283 MB 文本索引，不入仓）：',
          ...howToFill.map((line) => `  ${line}`),
        ].join('\n');
        return localResult({
          body,
          raw: {
            code: 'cache_missing',
            path: pathText,
            how_to_fill: howToFill,
            family_id: familyId,
            subfamily: subfamily ?? null,
          },
          request,
          url: `local://${pathText}`,
          at,
          durationMs: Math.max(0, now() - started),
          extra: `${PANTHER_PAINT.version}；${LICENSE_NOTE}`,
        });
      }
      const expected = options.expectedSha256 ?? PANTHER_PAINT.sha256;
      const task = await readManifestTask(cache, PANTHER_PAINT.url);
      if (task.sha256 !== expected) {
        throw new PantherCacheNotReadyError(
          `PANTHER 下载 manifest 的 sha256=${task.sha256} 与代码登记 ${expected} 不一致；`
            + '上游可能已更新，请重新下载并重建索引',
          cache.dir,
        );
      }
      const annotations = await readFamilyAnnotations(cache, familyId, subfamily, expected);
      const durationMs = Math.max(0, now() - started);
      const at = new Date(now()).toISOString();
      const request = `LOCAL panther_go(family=${familyId}${subfamily ? `,subfamily=${subfamily}` : ''})`;
      const url = `local://${cache.indexPath}`;
      const scopeText = subfamily ? `亚家族 ${subfamily}` : '全家族';
      const extra = `${PANTHER_PAINT.version}；缓存 ${cache.date}；${LICENSE_NOTE}`;

      if (!annotations.found) {
        return localResult({
          body: [
            `PANTHER 家族 GO：${familyId}（${scopeText}）在 PAINT 家族注释缓存里没有记录。`,
            `缓存：${cache.dir}（${PANTHER_PAINT.version}）。`,
            '这是「该缓存文件里没有这个 family/subfamily 的记录」，不是「PANTHER 没有这个家族」；'
              + '也可能是 family ID 与缓存版本不一致。',
          ].join('\n'),
          raw: { family_id: familyId, subfamily: subfamily ?? null, found: false, cache_date: cache.date },
          request,
          url,
          at,
          durationMs,
          dataState: 'NO_DATA_CONFIRMED',
          extra,
        });
      }

      const goRows = annotations.go.slice(0, limit);
      const pcRows = annotations.pc.slice(0, 6);
      const body = [
        `PANTHER 家族 GO：${familyId}（${scopeText}）｜祖先节点 ${annotations.nodes} 个｜GO ${annotations.go.length} 个｜PC ${annotations.pc.length} 个。`,
        `证据码：${GO_EVIDENCE_NOTE}`,
        goRows.length > 0
          ? renderTable(
            ['GO', '节点数'],
            goRows.map((row) => [row.id, row.count]),
            { maxRows: limit, maxCell: 18 },
          )
          : '该 family/subfamily 在这份 PAINT 缓存里没有 GO 注释（不等于该家族没有功能）。',
        annotations.go.length > goRows.length ? `GO 只显示前 ${goRows.length} / ${annotations.go.length} 个；用 limit 调整。` : '',
        pcRows.length > 0 ? `蛋白分类（PC，不是 GO）：${pcRows.map((row) => `${row.id}(${row.count})`).join('、')}` : '',
        annotations.subfamilies.length > 0
          ? `亚家族节点数（前 6）：${annotations.subfamilies.slice(0, 6).map((row) => `${row.id}(${row.count})`).join('、')}`
          : '',
        '口径：家族是进化分类，不是实验验证；GO 名称用 QuickGO/Planteome；数据只在本机缓存、不再分发。',
      ].filter(Boolean).join('\n');

      return localResult({
        body,
        raw: {
          family_id: familyId,
          subfamily: subfamily ?? null,
          nodes: annotations.nodes,
          go: annotations.go,
          protein_class: annotations.pc,
          subfamilies: annotations.subfamilies,
          sample_nodes: annotations.sampleNodes,
          cache_dir: cache.dir,
          cache_date: cache.date,
          version: PANTHER_PAINT.version,
          evidence: 'IBA',
          evidence_note: 'PAINT 家族注释文件不逐行带证据码；按 PAINT 方法记 IBA',
        },
        request,
        url,
        at,
        durationMs,
        extra,
      });
    },
  };

  const checked = (definition: ToolDefinition): ToolDefinition => {
    const run = definition.run;
    definition.run = async (args, ctx) => {
      validateArgs(definition, args);
      return run(args, ctx);
    };
    return definition;
  };
  return [checked(classify), checked(family), checked(go)];
}

export const tools: ToolDefinition[] = createPantherTools();
