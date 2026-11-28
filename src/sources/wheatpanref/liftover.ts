import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import {
  fetchPrepared,
  finishResult,
  MAX_BODY_BYTES,
  prepareRequest,
  withRequestEvidence,
} from '../../core/request.js';
import type { HttpResult, ToolDefinition, ToolResult } from '../../core/types.js';
import { manifest } from './manifest.js';
import { asArray, asObject, asString, asStringArray, translate422 } from './shared.js';

/**
 * `wheatpanref_liftover` —— 41 个组装 ↔ WheatPanRef v1.3 的**单跳**坐标转换。
 *
 * 探测事实见 docs/wheatpanref-probe-2026-11-17/README.md §1.2：
 *   - liftover 的 source/target 是小写下划线标识（`iwgsc_refseq_v1`），与基因 ID 工具的
 *     `IWGSC_v1` 不是一套；两组装互转、source==target 都会 422 `unsupported_direction`；
 *   - 入参与返回 `start/end` 都是 1-based closed；`bed_*` 是 0-based half-open；
 *   - `mappings[]` 没有输入子区间，**不能计算输入覆盖率**；
 *   - `status=unmapped` 是 200 正常结果，`unmapped[]` 是整次输入的原因码，不是逐段缺口。
 *
 * meta 359 KB / 冷 13 s、热 0.7–0.9 s：进程内 TTL 5 分钟缓存 + `refresh=true` 强制重取（D3=A2-a）。
 */

const INTERVAL_PATH = '/liftover/interval';
const META_PATH = '/liftover/meta';
const MAX_SPAN = 1_000_000;
const META_TTL_MS = 5 * 60 * 1000;
const EXCLUDED = new Set(['Mt', 'Pt']);

interface Chromosome {
  readonly id: string;
  readonly source_length: number;
  readonly target_length?: number;
  readonly target_sequences?: readonly { readonly id: string; readonly length: number }[];
}

interface Direction {
  readonly source: string;
  readonly target: string;
  readonly chromosomes: readonly Chromosome[];
}

interface Assembly {
  readonly id: string;
  readonly label: string;
  readonly short_label?: string;
  readonly chain_prefix?: string;
}

interface LiftoverMeta {
  readonly assemblies: readonly Assembly[];
  readonly directions: readonly Direction[];
  readonly excluded_chromosomes: readonly string[];
  readonly manifest_id: string;
  readonly reference: string;
  readonly coordinate_systems: Readonly<Record<string, string>>;
  readonly limits?: Readonly<Record<string, unknown>>;
}

interface MetaSnapshot {
  readonly meta: LiftoverMeta;
  readonly fetchedAt: string;
  readonly fetchedMs: number;
  readonly url: string;
  readonly request: string;
  readonly cached: boolean;
}

let metaCache: { snapshot: MetaSnapshot; expiresAt: number } | null = null;

/** 测试用：清掉进程内 meta 缓存。 */
export function clearLiftoverMetaCache(): void {
  metaCache = null;
}

function metaUrl(): string {
  return `${manifest.apiBase}${META_PATH}`;
}

function intervalUrl(): string {
  return `${manifest.apiBase}${INTERVAL_PATH}`;
}

function parseMeta(payload: unknown, url: string): LiftoverMeta {
  const root = asObject(payload, 'WheatPanRef /liftover/meta 响应', url);
  const manifestId = asString(root.manifest_id, 'manifest_id', url);
  const reference = asString(root.reference, 'reference', url);
  const coordinateSystems = asObject(root.coordinate_systems, 'coordinate_systems', url);
  for (const [key, value] of Object.entries(coordinateSystems)) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new UpstreamShapeError(`coordinate_systems.${key} 必须是非空字符串`, { url });
    }
  }
  const excluded = asStringArray(root.excluded_chromosomes, 'excluded_chromosomes', url);
  const assemblies = asArray(root.assemblies, 'assemblies', url).map((item, index) => {
    const record = asObject(item, `assemblies[${index}]`, url);
    return {
      id: asString(record.id, `assemblies[${index}].id`, url),
      label: asString(record.label, `assemblies[${index}].label`, url),
      ...(typeof record.short_label === 'string' ? { short_label: record.short_label } : {}),
      ...(typeof record.chain_prefix === 'string' ? { chain_prefix: record.chain_prefix } : {}),
    };
  });
  const directions = asArray(root.directions, 'directions', url).map((item, index) => {
    const record = asObject(item, `directions[${index}]`, url);
    const source = asString(record.source, `directions[${index}].source`, url);
    const target = asString(record.target, `directions[${index}].target`, url);
    const chromosomes = asArray(record.chromosomes, `directions[${index}].chromosomes`, url).map((entry, chrIndex) => {
      const chrom = asObject(entry, `directions[${index}].chromosomes[${chrIndex}]`, url);
      const id = asString(chrom.id, `directions[${index}].chromosomes[${chrIndex}].id`, url);
      const sourceLength = chrom.source_length;
      if (typeof sourceLength !== 'number' || !Number.isSafeInteger(sourceLength) || sourceLength < 1) {
        throw new UpstreamShapeError(
          `directions[${index}].chromosomes[${chrIndex}].source_length 必须是正整数`,
          { url },
        );
      }
      return {
        id,
        source_length: sourceLength,
        ...(typeof chrom.target_length === 'number' ? { target_length: chrom.target_length } : {}),
        ...(Array.isArray(chrom.target_sequences)
          ? {
            target_sequences: chrom.target_sequences.map((sequence, seqIndex) => {
              const record2 = asObject(sequence, `directions[${index}].chromosomes[${chrIndex}].target_sequences[${seqIndex}]`, url);
              return {
                id: asString(record2.id, 'target_sequences.id', url),
                length: typeof record2.length === 'number' ? record2.length : 0,
              };
            }),
          }
          : {}),
      };
    });
    return { source, target, chromosomes };
  });
  const limits = root.limits === undefined ? undefined : asObject(root.limits, 'limits', url);
  return {
    assemblies,
    directions,
    excluded_chromosomes: excluded,
    manifest_id: manifestId,
    reference,
    coordinate_systems: coordinateSystems as Record<string, string>,
    ...(limits === undefined ? {} : { limits }),
  };
}

async function loadMeta(ctx: Parameters<ToolDefinition['run']>[1], refresh: boolean): Promise<MetaSnapshot> {
  const now = Date.now();
  if (!refresh && metaCache !== null && now < metaCache.expiresAt) {
    return { ...metaCache.snapshot, cached: true };
  }
  const prepared = prepareRequest({ url: metaUrl(), sourceName: manifest.displayName });
  let res: HttpResult;
  try {
    res = await fetchPrepared(ctx, prepared, { timeoutMs: 30_000, retries: 1 });
  } catch (error) {
    if (error instanceof UpstreamError) {
      throw new UpstreamError(
        `WheatPanRef /liftover/meta 请求失败（HTTP ${error.meta.status ?? '未知'}）；没有拿到方向表与 manifest_id，不能发坐标转换请求`,
        { url: prepared.url, request: prepared.request, status: error.meta.status, attempts: error.meta.attempts },
      );
    }
    throw error;
  }
  if (res.status !== 200) {
    throw new UpstreamError('WheatPanRef /liftover/meta 未返回 HTTP 200，不能继续', {
      url: prepared.url, request: prepared.request, status: res.status,
    });
  }
  const meta = parseMeta(res.data, prepared.url);
  const snapshot: MetaSnapshot = {
    meta,
    fetchedAt: new Date().toISOString(),
    fetchedMs: res.durationMs,
    url: prepared.url,
    request: prepared.request,
    cached: false,
  };
  metaCache = { snapshot, expiresAt: now + META_TTL_MS };
  return snapshot;
}

function parsePosition(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new InvalidArgumentError(`${name} 必须是 ≥1 的整数（1-based closed；浮点/字符串即使上游会截断也本地拒绝；尚未联网）`);
  }
  return value;
}

function directionError(meta: LiftoverMeta, source: string, target: string): never {
  const assemblies = new Set(meta.assemblies.map((assembly) => assembly.id));
  if (!assemblies.has(source) || !assemblies.has(target)) {
    const unknown = [source, target].filter((value) => !assemblies.has(value));
    const examples = meta.assemblies.slice(0, 6).map((assembly) => assembly.id).join(' / ');
    throw new InvalidArgumentError(
      `${unknown.join(' / ')} 不是 liftover 的组装标识（liftover 用小写下划线名称，如 iwgsc_refseq_v1 / wheatpanref；`
      + `IWGSC_v1 是 gene-id 工具的命名，两套不能互推）。可用示例：${examples}…（共 ${meta.assemblies.length} 个组装；已请求 meta，未发业务请求）`,
    );
  }
  throw new InvalidArgumentError(
    `${source} → ${target} 不是支持的单跳方向：liftover 只支持“41 个组装 ↔ wheatpanref”，`
    + '两组装互转（如 iwgsc_refseq_v1 → iwgsc_refseq_v2）或 source==target 都会被上游 422 拒绝。'
    + '若要做两组装之间的转换，需要先转到 wheatpanref 再转出（已请求 meta，未发业务请求）',
  );
}

export const liftover: ToolDefinition = {
  name: 'wheatpanref_liftover',
  description:
    '在 WheatPanRef v1.3 的 41 个小麦组装之间做**单跳**坐标转换（只支持“组装 ↔ wheatpanref”，'
    + '两组装互转不支持）。source/target 用小写下划线标识（如 iwgsc_refseq_v1 / wheatpanref），'
    + '不是 IWGSC_v1。start/end 为 1-based closed，区间上限 1,000,000 bp。返回目标区间的 mappings '
    + '（含 0-based half-open 的 bed 坐标）或 unmapped 原因码；mappings 不含输入子区间，不能计算输入覆盖率。'
    + 'status=unmapped 是 200 正常结果，不是“目标组装没有该区间”。',
  parameters: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        description: '源组装标识（小写下划线），如 iwgsc_refseq_v1 / wheatpanref；必须与 directions[].source 精确匹配',
      },
      target: {
        type: 'string',
        description: '目标组装标识（小写下划线），如 wheatpanref / iwgsc_refseq_v1；只能与 source 构成单跳方向',
      },
      chromosome: {
        type: 'string',
        description: '染色体名：正向 chr1A…chr7D；反向另有 NCP-chr1A…NCP-chr7D。Mt/Pt 不参与转换（本地拒绝）',
      },
      start: {
        type: 'integer',
        minimum: 1,
        description: '区间起点，1-based closed 的整数；单位点写 start=end',
      },
      end: {
        type: 'integer',
        minimum: 1,
        description: '区间终点，1-based closed 的整数，且 end ≥ start；区间长度 ≤ 1,000,000 bp',
      },
      refresh: {
        type: 'boolean',
        default: false,
        description: '为 true 时强制重取 /liftover/meta（默认用进程内 5 分钟 TTL 缓存的方向表）',
      },
    },
    required: ['source', 'target', 'chromosome', 'start', 'end'],
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    for (const key of Object.keys(args)) {
      if (!['source', 'target', 'chromosome', 'start', 'end', 'refresh'].includes(key)) {
        throw new InvalidArgumentError(`未知参数：${key}（尚未联网）`);
      }
    }
    if (typeof args.source !== 'string' || !args.source.trim()) throw new InvalidArgumentError('source 必须是非空字符串（尚未联网）');
    if (typeof args.target !== 'string' || !args.target.trim()) throw new InvalidArgumentError('target 必须是非空字符串（尚未联网）');
    if (typeof args.chromosome !== 'string' || !args.chromosome.trim()) throw new InvalidArgumentError('chromosome 必须是非空字符串（尚未联网）');
    if (args.refresh !== undefined && typeof args.refresh !== 'boolean') {
      throw new InvalidArgumentError('refresh 必须是布尔值（尚未联网）');
    }
    const source = args.source.trim();
    const target = args.target.trim();
    const chromosome = args.chromosome.trim();
    const refresh = args.refresh === true;
    const start = parsePosition(args.start, 'start');
    const end = parsePosition(args.end, 'end');
    if (source === target) {
      throw new InvalidArgumentError('source 与 target 不能相同：只支持“组装 ↔ wheatpanref”的单跳方向（尚未联网）');
    }
    if (end < start) throw new InvalidArgumentError(`end=${end} 必须 ≥ start=${start}（尚未联网）`);
    if (end - start + 1 > MAX_SPAN) {
      throw new InvalidArgumentError(
        `区间长度 ${end - start + 1} bp 超过本地上限 ${MAX_SPAN} bp；请拆成更小的区间（尚未联网）`,
      );
    }
    if (EXCLUDED.has(chromosome)) {
      throw new InvalidArgumentError(
        `染色体 ${chromosome} 在 meta.excluded_chromosomes 里（Mt/Pt 不参与坐标转换）；请换主染色体（尚未联网）`,
      );
    }

    return withRequestEvidence(ctx, async (scoped) => {
      const snapshot = await loadMeta(scoped, refresh);
      const { meta } = snapshot;
      const direction = meta.directions.find((entry) => entry.source === source && entry.target === target);
      if (direction === undefined) directionError(meta, source, target);
      const chrom = direction.chromosomes.find((entry) => entry.id === chromosome);
      if (chrom === undefined) {
        const valid = direction.chromosomes.map((entry) => entry.id);
        const ncpHint = /^chrNCP-/i.test(chromosome)
          ? '；反向 NCP 染色体写作 NCP-chr1A（不是 chrNCP-chr1A）'
          : '';
        throw new InvalidArgumentError(
          `染色体 ${chromosome} 不在 ${source} → ${target} 的染色体表里（${valid.length} 条：${valid.slice(0, 8).join('/')}…）${ncpHint}；`
          + '上游对未知染色体返回 200 + unsupported_chromosome，本仓在本地先拒（已请求 meta，未发业务请求）',
        );
      }
      if (end > chrom.source_length) {
        throw new InvalidArgumentError(
          `end=${end} 超过源组装 ${source} 的 ${chromosome} 长度 ${chrom.source_length}（1-based closed）；`
          + '上游会以 422 coordinate_out_of_range 拒绝，本仓本地先拒（尚未发业务请求）',
        );
      }

      const prepared = prepareRequest({
        url: intervalUrl(),
        sourceName: manifest.displayName,
        method: 'POST',
        jsonBody: { source, target, chromosome, start, end },
      });
      let res: HttpResult;
      try {
        res = await fetchPrepared(scoped, prepared);
      } catch (error) {
        if (error instanceof UpstreamError) translate422(error, 'liftover');
        throw error;
      }
      if (res.status !== 200) {
        throw new UpstreamError('WheatPanRef 坐标转换未返回 HTTP 200，不能当作无映射', {
          url: prepared.url, request: prepared.request, status: res.status,
        });
      }

      const root = asObject(res.data, 'WheatPanRef /liftover/interval 响应', prepared.url);
      const responseSource = asString(root.source, 'source', prepared.url);
      const responseTarget = asString(root.target, 'target', prepared.url);
      if (responseSource !== source || responseTarget !== target) {
        throw new UpstreamShapeError('响应 source/target 与请求不一致', { url: prepared.url });
      }
      const status = asString(root.status, 'status', prepared.url);
      if (status !== 'mapped' && status !== 'unmapped') {
        throw new UpstreamShapeError(`status=${status} 不是 mapped/unmapped（结构漂移）`, { url: prepared.url });
      }
      const echoed = asObject(root.input, 'input', prepared.url);
      if (echoed.chromosome !== chromosome || echoed.start !== start || echoed.end !== end) {
        throw new UpstreamShapeError('响应 input 与请求区间不一致（不能把别的区间当成这次结果）', { url: prepared.url });
      }
      if (echoed.coordinate_system !== '1-based-closed') {
        throw new UpstreamShapeError(`input.coordinate_system=${String(echoed.coordinate_system)} 不是 1-based-closed`, { url: prepared.url });
      }
      const unmapped = asStringArray(root.unmapped, 'unmapped', prepared.url);
      const mappings = asArray(root.mappings, 'mappings', prepared.url).map((item, index) => {
        const record = asObject(item, `mappings[${index}]`, prepared.url);
        const mappingStart = record.start;
        const mappingEnd = record.end;
        const bedStart = record.bed_start;
        const bedEnd = record.bed_end;
        const segment = record.segment;
        if (
          typeof mappingStart !== 'number' || !Number.isSafeInteger(mappingStart) || mappingStart < 1
          || typeof mappingEnd !== 'number' || !Number.isSafeInteger(mappingEnd) || mappingEnd < mappingStart
        ) {
          throw new UpstreamShapeError(`mappings[${index}] 的目标 start/end 不是合法 1-based closed 区间`, { url: prepared.url });
        }
        if (bedStart !== mappingStart - 1 || bedEnd !== mappingEnd) {
          throw new UpstreamShapeError(`mappings[${index}] 的 bed 坐标与 start/end 不自洽`, { url: prepared.url });
        }
        return {
          chromosome: asString(record.chromosome, `mappings[${index}].chromosome`, prepared.url),
          start: mappingStart,
          end: mappingEnd,
          bed_start: bedStart,
          bed_end: bedEnd,
          segment: typeof segment === 'number' ? segment : index + 1,
        };
      });
      if (status === 'mapped' && mappings.length === 0) {
        throw new UpstreamShapeError('status=mapped 但 mappings 为空（结构漂移）', { url: prepared.url });
      }
      if (status === 'unmapped' && (mappings.length > 0 || unmapped.length === 0)) {
        throw new UpstreamShapeError('status=unmapped 但 mappings/unmapped 组合不自洽（结构漂移）', { url: prepared.url });
      }

      const ageSeconds = Math.max(0, Math.round((Date.now() - Date.parse(snapshot.fetchedAt)) / 1000));
      const ageText = ageSeconds < 60 ? `${ageSeconds} 秒` : `${Math.round(ageSeconds / 60)} 分钟`;
      const headerLines = [
        `WheatPanRef 坐标转换：${source} → ${target}`,
        `输入：${chromosome}:${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')}（1-based closed，长度 ${(end - start + 1).toLocaleString('en-US')} bp）`,
        `status：${status}（${status === 'mapped' ? `mappings ${mappings.length} 段` : `unmapped 原因 ${unmapped.join(', ')}`}）`,
        `版本锚：manifest_id=${meta.manifest_id}；reference=${meta.reference}；方向校验基于 ${ageText}前的 meta 快照（TTL 5 分钟，refresh=true 可强制重取）`,
      ];
      if (status === 'unmapped') {
        headerLines.push('说明：status=unmapped 是 200 正常结果，原因码针对整次输入，不是“目标组装没有该区间”，也不是逐段缺口。');
      }
      headerLines.push('说明：mappings[] 只给目标区间，没有输入子区间，不能计算输入覆盖率；status=mapped 不等于输入全长都已映射。');

      const renderMappings = (count: number): string => renderTable(
        ['#', 'target_chr', 'start', 'end', 'bed_start', 'bed_end'],
        mappings.slice(0, count).map((mapping) => [
          mapping.segment, mapping.chromosome, mapping.start, mapping.end, mapping.bed_start, mapping.bed_end,
        ]),
        { maxRows: count, maxCell: 40 },
      );
      const build = (count: number): string => {
        const parts = [...headerLines, ''];
        if (mappings.length === 0) {
          parts.push('（本次没有目标区间；未映射原因见上）');
        } else {
          parts.push(renderMappings(count));
          if (mappings.length > count) {
            parts.push('', `（表中仅列前 ${count} 段，共 ${mappings.length} 段；完整结果在 structuredContent.mappings）`);
          }
        }
        return parts.join('\n');
      };
      let shown = Math.min(mappings.length, 40);
      while (shown > 0 && utf8Bytes(build(shown)) > MAX_BODY_BYTES) shown -= 1;
      const body = build(shown);

      const extra = [
        `manifest_id=${meta.manifest_id}`,
        `reference=${meta.reference}`,
        `coordinate_systems=form:${meta.coordinate_systems.form ?? '未知'}/bed:${meta.coordinate_systems.bed ?? '未知'}`,
        `meta_fetched_at=${snapshot.fetchedAt}`,
        `meta_cached=${snapshot.cached ? 'true' : 'false'}`,
      ].join('；');

      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        extra,
        structured: {
          source,
          target,
          input: { chromosome, coordinate_system: '1-based-closed', start, end },
          status,
          mappings,
          unmapped,
          version: {
            manifest_id: meta.manifest_id,
            reference: meta.reference,
            coordinate_systems: meta.coordinate_systems,
          },
          coverage: {
            known: false,
            note: 'mappings 只给目标区间，不能计算输入覆盖率；status=mapped 不等于输入全长都已映射',
          },
          meta: {
            url: snapshot.url,
            request: snapshot.request,
            fetched_at: snapshot.fetchedAt,
            fetched_ms: snapshot.fetchedMs,
            cached: snapshot.cached,
            ttl_seconds: META_TTL_MS / 1000,
          },
        },
        raw: { meta: { manifest_id: meta.manifest_id, directions: meta.directions.length }, response: res.data },
      });
    });
  },
};
