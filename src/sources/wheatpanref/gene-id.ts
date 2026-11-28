import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import {
  fetchPrepared,
  finishResult,
  MAX_BODY_BYTES,
  MAX_REQUEST_BYTES,
  prepareRequest,
  withRequestEvidence,
} from '../../core/request.js';
import type { HttpResult, ToolDefinition, ToolResult } from '../../core/types.js';
import { manifest } from './manifest.js';
import { asArray, asObject, asString, asStringArray, translate422 } from './shared.js';

/**
 * `wheatpanref_gene_id_convert` —— 39 个小麦基因组之间的同行 ID 映射。
 *
 * 关键口径（探测见 docs/wheatpanref-probe-2026-11-17/README.md §1.1）：
 *   - 三态 `mapped/unmapped/not_found` 语义不同，**任何状态都不落 NO_DATA_CONFIRMED**；
 *   - `not_found` 只说明“输入不在所选源基因组索引里”，不是“基因不存在”；
 *   - 200 个 ID 是上游名义上限，但本仓 1536 B 的完整请求证据预算会先卡住长列表；
 *     超预算时本地拒绝并算出本批最多几个（D2=A1-a），不截断证据、不内部拆批伪装单请求。
 */

const CONVERT_PATH = '/gene-id/convert';
const META_PATH = '/gene-id/meta';
const MAX_GENE_IDS = 200;
const MAX_ID_LENGTH = 200;
/** 上游明确拒绝的分隔符/占位符：逗号、分号、空白与 `NA`。 */
const SEPARATOR_RE = /[\s,;|]/;
const STATUS = new Set(['mapped', 'unmapped', 'not_found']);

function argString(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value) {
    throw new InvalidArgumentError(`${key} 必须是非空字符串（尚未联网）`);
  }
  return value;
}

function argArray(value: unknown, key: string): unknown[] {
  if (!Array.isArray(value)) throw new InvalidArgumentError(`${key} 必须是数组（尚未联网）`);
  return value;
}

const STATUS_POLICY: Readonly<Record<'mapped' | 'unmapped' | 'not_found', string>> = {
  mapped: '源与目标都有对应 ID',
  unmapped: '源基因组里有这个 ID，但目标为 NA（panref_ids 仍可能非空）',
  not_found: '输入不在所选源基因组的索引里（不等于“基因不存在”）',
};

interface Genome {
  readonly id: string;
  readonly label: string;
  readonly example: string;
}

interface GeneIdMeta {
  readonly source_file: string;
  readonly built_at: string;
  readonly source_sha256: string;
  readonly genomes: readonly Genome[];
  readonly limits: { readonly max_gene_ids: number; readonly max_id_length?: number };
}

interface GeneIdResult {
  readonly query: string;
  readonly status: 'mapped' | 'unmapped' | 'not_found';
  readonly panref_ids: readonly string[];
  readonly target_ids: readonly string[];
}

function convertUrl(): string {
  return `${manifest.apiBase}${CONVERT_PATH}`;
}

function metaUrl(): string {
  return `${manifest.apiBase}${META_PATH}`;
}

function requestBytes(source: string, target: string, geneIds: readonly string[]): number {
  const body = JSON.stringify({ source, target, gene_ids: geneIds });
  return utf8Bytes(`POST ${convertUrl()}；body=${body}`);
}

function maxIdsWithinBudget(source: string, target: string, geneIds: readonly string[]): number {
  const fits = (count: number): boolean => {
    try {
      prepareRequest({
        url: convertUrl(),
        sourceName: manifest.displayName,
        method: 'POST',
        jsonBody: { source, target, gene_ids: geneIds.slice(0, count) },
      });
      return true;
    } catch (error) {
      if (error instanceof InvalidArgumentError) return false;
      throw error;
    }
  };
  let low = 0;
  let high = geneIds.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

function parseMeta(payload: unknown, url: string): GeneIdMeta {
  const root = asObject(payload, 'WheatPanRef /gene-id/meta 响应', url);
  const sourceFile = asString(root.source_file, 'source_file', url);
  const builtAt = asString(root.built_at, 'built_at', url);
  const sha = asString(root.source_sha256, 'source_sha256', url);
  if (!/^[a-f0-9]{64}$/i.test(sha)) {
    throw new UpstreamShapeError('source_sha256 不是 64 位十六进制（版本锚不可用）', { url });
  }
  const limits = asObject(root.limits, 'limits', url);
  const maxGeneIds = limits.max_gene_ids;
  if (typeof maxGeneIds !== 'number' || !Number.isSafeInteger(maxGeneIds) || maxGeneIds < 1) {
    throw new UpstreamShapeError('limits.max_gene_ids 不是正整数', { url });
  }
  const rawGenomes = asArray(root.genomes, 'genomes', url);
  const genomes = rawGenomes.map((item, index) => {
    const record = asObject(item, `genomes[${index}]`, url);
    return {
      id: asString(record.id, `genomes[${index}].id`, url),
      label: asString(record.label, `genomes[${index}].label`, url),
      example: asString(record.example, `genomes[${index}].example`, url),
    };
  });
  return {
    source_file: sourceFile,
    built_at: builtAt,
    source_sha256: sha,
    genomes,
    limits: {
      max_gene_ids: maxGeneIds,
      ...(typeof limits.max_id_length === 'number' ? { max_id_length: limits.max_id_length } : {}),
    },
  };
}

function validateGeneIds(value: unknown): string[] {
  const ids = argArray(value, 'gene_ids');
  if (ids.length === 0) throw new InvalidArgumentError('gene_ids 不能为空（尚未联网）');
  if (ids.length > MAX_GENE_IDS) {
    throw new InvalidArgumentError(`gene_ids 最多 ${MAX_GENE_IDS} 个，收到 ${ids.length} 个（尚未联网）`);
  }
  return ids.map((item, index) => {
    if (typeof item !== 'string') {
      throw new InvalidArgumentError(`gene_ids[${index}] 必须是字符串（尚未联网）`);
    }
    // 不 trim：Gene ID 含前后空白时上游会当成另一个 ID，静默 trim 会把“查了 A”写成“查了 B”。
    if (!item) throw new InvalidArgumentError(`gene_ids[${index}] 不能为空（尚未联网）`);
    if (item !== item.trim()) {
      throw new InvalidArgumentError(`gene_ids[${index}]「${item}」含前后空白；请传完整 ID 本身（尚未联网）`);
    }
    const text = item;
    if (text.length > MAX_ID_LENGTH) {
      throw new InvalidArgumentError(`gene_ids[${index}] 超过 ${MAX_ID_LENGTH} 字符（尚未联网）`);
    }
    if (text === 'NA' || SEPARATOR_RE.test(text)) {
      throw new InvalidArgumentError(
        `gene_ids[${index}]「${text}」含分隔符/空白或是 NA；上游要求完整 ID 单条传入（尚未联网）`,
      );
    }
    return text;
  });
}

function parseResult(item: unknown, index: number, expectedQuery: string, url: string): GeneIdResult {
  const record = asObject(item, `results[${index}]`, url);
  const query = asString(record.query, `results[${index}].query`, url);
  if (query !== expectedQuery) {
    throw new UpstreamShapeError(
      `results[${index}].query 与请求不一致（回显漂移，不能按顺序对账）`,
      { url },
    );
  }
  const status = asString(record.status, `results[${index}].status`, url);
  if (!STATUS.has(status)) {
    throw new UpstreamShapeError(`results[${index}].status=${status} 不是三态之一（结构漂移）`, { url });
  }
  return {
    query,
    status: status as GeneIdResult['status'],
    panref_ids: asStringArray(record.panref_ids, `results[${index}].panref_ids`, url),
    target_ids: asStringArray(record.target_ids, `results[${index}].target_ids`, url),
  };
}

function buildBody(input: {
  source: string;
  target: string;
  dataset: string;
  genomeCount: number;
  results: readonly GeneIdResult[];
  anchorDrift: boolean;
  shown: number;
}): string {
  const counts = { mapped: 0, unmapped: 0, not_found: 0 };
  for (const result of input.results) counts[result.status] += 1;
  const lines = [
    `WheatPanRef 基因 ID 同行映射：${input.source} → ${input.target}`,
    `数据集：${input.dataset}（${input.genomeCount} 个基因 ID 基因组）`,
    `计数：mapped ${counts.mapped} / unmapped ${counts.unmapped} / not_found ${counts.not_found}（共 ${input.results.length} 条，按输入顺序逐条返回）`,
    '状态口径：mapped=源与目标都有；unmapped=源基因组有此 ID 但目标为 NA（panref_ids 可能仍非空）；not_found=输入不在所选源基因组索引里，不是“基因不存在”。',
  ];
  if (input.anchorDrift) {
    lines.push('版本锚提示：响应 source_sha256 与 meta 快照不一致（anchor_drift），以响应为准。');
  }
  lines.push('');
  lines.push(renderTable(
    ['#', 'query', 'status', 'panref_ids', 'target_ids'],
    input.results.map((result, index) => [
      index + 1,
      result.query,
      result.status,
      result.panref_ids,
      result.target_ids,
    ]),
    { maxRows: input.shown, maxCell: 64 },
  ));
  if (input.results.length > input.shown) {
    lines.push('');
    lines.push(`（表中仅列前 ${input.shown} 条，共 ${input.results.length} 条；完整结果在 structuredContent.results）`);
  }
  return lines.join('\n');
}

export const geneIdConvert: ToolDefinition = {
  name: 'wheatpanref_gene_id_convert',
  description:
    '把小麦基因 ID 在 WheatPanRef 的 39 个基因组之间做同行映射（同一基因在不同基因组里的编号），'
    + '返回逐条 mapped/unmapped/not_found 三态与目标 ID，并带 built_at/source_sha256 版本锚。'
    + '不是跨物种同源、不是按基因名模糊查、也不返回序列。not_found 只表示输入不在所选源基因组索引里，'
    + '不等于基因不存在。单次 1–200 个 ID，但受 1536 B 请求证据预算限制（约 60 个小麦 ID/次），超了要拆批。',
  parameters: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        description: '源基因组标识，必须精确匹配 meta.genomes[].id，如 IWGSC_v1 / IWGSC_v2 / WheatPanRef_ID / CS_CAU；大小写敏感',
      },
      target: {
        type: 'string',
        description: '目标基因组标识，取值同上，且不能与 source 相同',
      },
      gene_ids: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_GENE_IDS,
        description: '完整基因 ID 列表（1–200 个名义上限）；逐条按输入顺序回显，重复 ID 不去重。完整 ID、无分隔符/空白、不含 NA，单条 ≤200 字符',
      },
    },
    required: ['source', 'target', 'gene_ids'],
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    for (const key of Object.keys(args)) {
      if (!['source', 'target', 'gene_ids'].includes(key)) {
        throw new InvalidArgumentError(`未知参数：${key}（尚未联网）`);
      }
    }
    const source = argString(args.source, 'source');
    const target = argString(args.target, 'target');
    if (source === target) {
      throw new InvalidArgumentError('source 与 target 不能是同一个基因组（上游也会以 422 same_genome 拒绝；尚未联网）');
    }
    const geneIds = validateGeneIds(args.gene_ids);

    // D2=A1-a：完整请求证据超 1536 B 时本地拒绝，并算出本批最多几个、提示拆批（零请求）。
    try {
      prepareRequest({
        url: convertUrl(),
        sourceName: manifest.displayName,
        method: 'POST',
        jsonBody: { source, target, gene_ids: geneIds },
      });
    } catch (error) {
      if (!(error instanceof InvalidArgumentError)) throw error;
      const max = maxIdsWithinBudget(source, target, geneIds);
      const batches = Math.max(1, Math.ceil(geneIds.length / Math.max(1, max)));
      throw new InvalidArgumentError(
        `完整请求证据 ${requestBytes(source, target, geneIds)} UTF-8字节，超过 ${MAX_REQUEST_BYTES} 字节上限；`
        + `按当前 ID 长度本批最多 ${max} 个，请拆成约 ${batches} 批重试（尚未联网，未截断证据、未省略参数）`,
      );
    }

    return withRequestEvidence(ctx, async (scoped) => {
      // 1) meta：版本锚 + 可用基因组清单 + 运行时校验 source/target（串行，最多 2 个请求）。
      const metaPrepared = prepareRequest({ url: metaUrl(), sourceName: manifest.displayName });
      let metaRes: HttpResult;
      try {
        metaRes = await fetchPrepared(scoped, metaPrepared);
      } catch (error) {
        if (error instanceof UpstreamError) {
          throw new UpstreamError(
            `WheatPanRef 元数据请求失败（HTTP ${error.meta.status ?? '未知'}）；没有拿到版本锚与基因组清单，不能把本次结果当作查无数据`,
            { url: metaPrepared.url, request: metaPrepared.request, status: error.meta.status, attempts: error.meta.attempts },
          );
        }
        throw error;
      }
      if (metaRes.status !== 200) {
        throw new UpstreamError('WheatPanRef 元数据端点未返回 HTTP 200，不能继续', {
          url: metaPrepared.url, request: metaPrepared.request, status: metaRes.status,
        });
      }
      const meta = parseMeta(metaRes.data, metaPrepared.url);
      const known = new Map(meta.genomes.map((genome) => [genome.id, genome]));
      for (const [role, value] of [['source', source], ['target', target]] as const) {
        if (!known.has(value)) {
          const examples = meta.genomes.slice(0, 6).map((genome) => genome.id).join(' / ');
          throw new InvalidArgumentError(
            `${role}「${value}」不是 WheatPanRef 基因 ID 工具的基因组标识（大小写敏感）。`
            + `可用示例：${examples}…（共 ${meta.genomes.length} 个，完整清单见 structuredContent.meta.genomes）；`
            + 'liftover 用的是另一套小写下划线名称（如 iwgsc_refseq_v1），两套不能互推（已请求 meta，未发业务请求）',
          );
        }
      }
      if (geneIds.length > meta.limits.max_gene_ids) {
        throw new InvalidArgumentError(
          `上游 limits.max_gene_ids=${meta.limits.max_gene_ids}，本批 ${geneIds.length} 个超限（尚未发业务请求）`,
        );
      }

      // 2) 业务请求。
      const prepared = prepareRequest({
        url: convertUrl(),
        sourceName: manifest.displayName,
        method: 'POST',
        jsonBody: { source, target, gene_ids: geneIds },
      });
      let res: HttpResult;
      try {
        res = await fetchPrepared(scoped, prepared);
      } catch (error) {
        if (error instanceof UpstreamError) translate422(error, 'gene-id');
        throw error;
      }
      if (res.status !== 200) {
        throw new UpstreamError('WheatPanRef 基因 ID 转换未返回 HTTP 200，不能当作查无数据', {
          url: prepared.url, request: prepared.request, status: res.status,
        });
      }

      const root = asObject(res.data, 'WheatPanRef /gene-id/convert 响应', prepared.url);
      const dataset = asString(root.dataset, 'dataset', prepared.url);
      const responseSource = asString(root.source, 'source', prepared.url);
      const responseTarget = asString(root.target, 'target', prepared.url);
      if (responseSource !== source || responseTarget !== target) {
        throw new UpstreamShapeError('响应 source/target 与请求不一致（不能按请求解释结果）', {
          url: prepared.url,
        });
      }
      const responseSha = asString(root.source_sha256, 'source_sha256', prepared.url);
      if (!/^[a-f0-9]{64}$/i.test(responseSha)) {
        throw new UpstreamShapeError('响应 source_sha256 不是 64 位十六进制（版本锚不可用）', {
          url: prepared.url,
        });
      }
      const rawResults = asArray(root.results, 'results', prepared.url);
      if (rawResults.length !== geneIds.length) {
        throw new UpstreamShapeError(
          `results 条数 ${rawResults.length} ≠ 请求条数 ${geneIds.length}（上游回显漂移，拒绝静默截断）`,
          { url: prepared.url },
        );
      }
      const results = rawResults.map((item, index) => parseResult(item, index, geneIds[index] as string, prepared.url));
      const anchorDrift = responseSha.toLowerCase() !== meta.source_sha256.toLowerCase();

      const extra = [
        `WheatPanRef v1.3；dataset=${dataset}`,
        `built_at=${meta.built_at}`,
        `source_sha256=${responseSha}`,
        `meta=GET ${metaPrepared.url}`,
        ...(anchorDrift ? ['anchor_drift=响应 source_sha256 与 meta 快照不一致（以响应为准）'] : []),
      ].join('；');

      let shown = Math.min(results.length, 20);
      while (shown > 0 && utf8Bytes(buildBody({
        source, target, dataset, genomeCount: meta.genomes.length, results, anchorDrift, shown,
      })) > MAX_BODY_BYTES) shown -= 1;
      const body = buildBody({
        source, target, dataset, genomeCount: meta.genomes.length, results, anchorDrift, shown,
      });
      const counts = { mapped: 0, unmapped: 0, not_found: 0 };
      for (const result of results) counts[result.status] += 1;

      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        extra,
        structured: {
          dataset,
          source,
          target,
          built_at: meta.built_at,
          source_sha256: responseSha,
          meta_source_sha256: meta.source_sha256,
          anchor_drift: anchorDrift,
          counts,
          results,
          status_policy: STATUS_POLICY,
          meta: {
            url: metaPrepared.url,
            request: metaPrepared.request,
            built_at: meta.built_at,
            source_sha256: meta.source_sha256,
            source_file: meta.source_file,
            genomes: meta.genomes,
            limits: meta.limits,
          },
        },
        raw: { meta, response: res.data },
      });
    });
  },
};

