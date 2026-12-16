/**
 * Phytozome（JGI 植物基因组与基因结构库）三个查询级出口：
 * 基因组目录检索 / 单 genome 摘要 / 文件目录（GFF3、FASTA 等下载路径）。
 *
 * 上游事实（2026-11-23 本机匿名实测，证据见 fixtures/README.md）：
 *   - Phytozome 自有 BioMart/PhytoMine 停服（89,418 B 维护页）；
 *   - 可用数据面是 JGI Data Portal 的 `/phytozome_file_list/?api_version=2&d=asc`，
 *     返回 `{total,file_total,hits_total,organisms:[{agg_id,name,files:[…]}]}`；
 *   - genome 记录字段：`agg_id` / `name` / `file_total` / `data_utilization_status` /
 *     `files[]`；文件字段：`_id` / `file_name` / `file_type` / `file_size` /
 *     `file_status` / `md5sum` / `metadata.phytozome.*`。
 *
 * 口径红线：这是**文件目录**，不是基因记录；不解析 GFF3、不返回序列本体；
 * 非 RESTORED 不是“文件不存在”；0 条不等于物种不存在。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import { validateArgs } from '../../core/invoke.js';
import {
  fetchPrepared,
  finishResult,
  prefitBudget,
  prepareRequest,
  withRequestEvidence,
  type PreparedRequest,
} from '../../core/request.js';
import { classifyResponse } from '../../core/state.js';
import type { DataState } from '../../core/state.js';
import type { HttpResult, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_PATH = '/phytozome_file_list/';
const DOWNLOAD_BASE = 'https://files-download.jgi.doe.gov';
/** finishResult 的正文预算（总 4 KB 里扣掉出处尾注后约 0.9 KB）。 */
const BODY_BUDGET = 900;
const EXTRA = 'JGI Data Portal 目录；BioMart/PhytoMine 2026-11-23 停服';

// ── 本地校验（全部在联网之前）───────────────────────────────────────────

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
  if (value.trim().length > max) {
    throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  }
  if (/[\u0000-\u001F\u007F]/.test(value)) {
    throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未联网）`);
  }
  return value.trim();
}

function normalizeLimit(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    throw new InvalidArgumentError(`参数 limit 必须是 1–${max} 的整数（尚未联网）`);
  }
  return raw;
}

function normalizeGenomeId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 10_000_000) {
    throw new InvalidArgumentError('参数 genome_id 必须是 1–10000000 的整数（JGI phytozome_genome_id，如 323；尚未联网）');
  }
  return raw;
}

function normalizeFileType(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const value = requireString({ file_type: raw }, 'file_type', 30).toLowerCase();
  if (!/^[a-z][a-z0-9_]{0,29}$/.test(value)) {
    throw new InvalidArgumentError('参数 file_type 只接受目录类型名（如 gff / fasta / text / tsv；尚未联网）');
  }
  return value;
}

function normalizeNameContains(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  return requireString({ name_contains: raw }, 'name_contains', 80);
}

// ── 请求 ────────────────────────────────────────────────────────────────

function listUrl(params: Record<string, string | number>): string {
  const url = new URL(manifest.apiBase + API_PATH);
  url.searchParams.set('api_version', '2');
  url.searchParams.set('d', 'asc');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url.href;
}

async function getJson(
  ctx: ToolContext,
  url: string,
): Promise<{ prepared: PreparedRequest; res: HttpResult }> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, { timeoutMs: 45_000, maxTotalMs: 90_000, retries: 1 });
  if (res.bodyKind === 'empty' || (res.bodyBytes ?? 1) === 0) {
    throw new UpstreamError(
      `上游 HTTP ${res.status} 但正文为空（0 字节）；同形态也可能由代理/维护页产生，不能据此判定数据缺失`,
      {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
        dataState: 'AMBIGUOUS_NO_DATA',
        dataStateEvidence: res.dataStateEvidence as unknown as Record<string, unknown>,
      },
    );
  }
  return { prepared, res };
}

// ── 解析 ────────────────────────────────────────────────────────────────

function object(value: unknown, url: string, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}不是对象`, { url });
  }
  return value as Obj;
}

function numberField(value: unknown, url: string, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UpstreamShapeError(`${what}不是有限数字`, { url });
  }
  return value;
}

function optionalString(value: unknown, url: string, what: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') throw new UpstreamShapeError(`${what}不是字符串`, { url });
  const text = value.trim();
  return text === '' ? undefined : text;
}



interface FileRec {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly size?: number;
  readonly status?: string;
  readonly md5?: string;
  readonly dataUse?: string;
  readonly annotationVersion?: string;
  readonly assemblyVersion?: string;
}

interface GenomeRec {
  readonly id: number;
  readonly name: string;
  readonly fileTotal: number;
  readonly dataUse?: string;
  readonly annotationVersion?: string;
  readonly assemblyVersion?: string;
  readonly files: FileRec[];
}

function parseFile(raw: unknown, url: string): FileRec {
  const file = object(raw, url, '文件记录');
  const id = optionalString(file._id, url, '文件 _id');
  const name = optionalString(file.file_name, url, '文件 file_name');
  if (id === undefined || name === undefined) {
    throw new UpstreamShapeError('文件记录缺少 _id / file_name', { url });
  }
  const metadata = file.metadata === undefined ? undefined : object(file.metadata, url, '文件 metadata');
  const phyto = metadata?.phytozome === undefined ? undefined : object(metadata.phytozome, url, 'metadata.phytozome');
  const size = file.file_size === undefined ? undefined : numberField(file.file_size, url, '文件 file_size');
  const status = optionalString(file.file_status, url, '文件 file_status');
  const md5 = optionalString(file.md5sum, url, '文件 md5sum');
  const dataUse = metadata === undefined
    ? undefined
    : optionalString(metadata.data_utilization_status, url, '文件 data_utilization_status');
  const annotationVersion = phyto === undefined
    ? undefined
    : optionalString(phyto.annotation_version, url, 'metadata.phytozome.annotation_version');
  const assemblyVersion = phyto === undefined
    ? undefined
    : optionalString(phyto.assembly_version, url, 'metadata.phytozome.assembly_version');
  return {
    id,
    name,
    type: optionalString(file.file_type, url, '文件 file_type')?.toLowerCase() ?? 'unknown',
    ...(size === undefined ? {} : { size }),
    ...(status === undefined ? {} : { status }),
    ...(md5 === undefined ? {} : { md5 }),
    ...(dataUse === undefined ? {} : { dataUse }),
    ...(annotationVersion === undefined ? {} : { annotationVersion }),
    ...(assemblyVersion === undefined ? {} : { assemblyVersion }),
  };
}

function parseGenome(raw: unknown, url: string): GenomeRec {
  const genome = object(raw, url, 'genome 记录');
  const id = numberField(genome.agg_id, url, 'genome agg_id');
  const name = optionalString(genome.name, url, 'genome name')
    ?? optionalString(genome.title, url, 'genome title')
    ?? `genome_id ${id}`;
  const fileTotal = genome.file_total === undefined
    ? (Array.isArray(genome.files) ? genome.files.length : 0)
    : numberField(genome.file_total, url, 'genome file_total');
  const files = Array.isArray(genome.files)
    ? genome.files.map((item) => parseFile(item, url))
    : [];
  const annotationVersions = new Set(files.flatMap((file) => (file.annotationVersion === undefined ? [] : [file.annotationVersion])));
  const assemblyVersions = new Set(files.flatMap((file) => (file.assemblyVersion === undefined ? [] : [file.assemblyVersion])));
  const dataUse = optionalString(genome.data_utilization_status, url, 'genome data_utilization_status');
  return {
    id,
    name,
    fileTotal,
    files,
    ...(dataUse === undefined ? {} : { dataUse }),
    ...(annotationVersions.size === 0 ? {} : { annotationVersion: [...annotationVersions].join(' / ') }),
    ...(assemblyVersions.size === 0 ? {} : { assemblyVersion: [...assemblyVersions].join(' / ') }),
  };
}

interface Envelope {
  readonly total: number;
  readonly fileTotal: number;
  readonly hitsTotal: number;
  readonly genomes: GenomeRec[];
}

function parseEnvelope(value: unknown, url: string): Envelope {
  const root = object(value, url, '响应');
  const total = root.total === undefined ? 0 : numberField(root.total, url, 'total');
  const fileTotal = root.file_total === undefined ? 0 : numberField(root.file_total, url, 'file_total');
  const hitsTotal = root.hits_total === undefined ? 0 : numberField(root.hits_total, url, 'hits_total');
  const rawGenomes = root.organisms;
  if (rawGenomes !== undefined && !Array.isArray(rawGenomes)) {
    throw new UpstreamShapeError('organisms 不是数组', { url });
  }
  const genomes = (rawGenomes ?? []).map((item) => parseGenome(item, url));
  return { total, fileTotal, hitsTotal, genomes };
}

function evidenceWith(res: HttpResult, state: DataState, caveat: string): HttpResult {
  const base = res.dataStateEvidence ?? classifyResponse({
    url: res.url,
    status: res.status,
    parsed: res.data,
    ...(res.bodyKind === undefined ? {} : { bodyKind: res.bodyKind }),
    ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }),
    ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
  });
  return { ...res, dataState: state, dataStateEvidence: { ...base, state, caveat } };
}

// ── 呈现 ────────────────────────────────────────────────────────────────

function humanBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '-';
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

function useLabel(status: string | undefined): string {
  const value = status?.trim();
  if (value === undefined || value === '') return '未知';
  if (value.toLowerCase() === 'unrestricted') return `${value}（允许使用）`;
  if (/restrict/i.test(value)) return `${value}（受限：只给链接，发表/再分发需 PI 许可）`;
  return value;
}

function useShort(status: string | undefined): string {
  const value = status?.trim();
  if (value === undefined || value === '') return '-';
  if (value.toLowerCase() === 'unrestricted') return 'Unrestricted（允许使用）';
  if (/restrict/i.test(value)) return '受限（仅链接）';
  return value;
}

function annotationVersionOf(genome: GenomeRec): string {
  return genome.annotationVersion ?? '-';
}

function typeCounts(files: FileRec[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const file of files) counts.set(file.type, (counts.get(file.type) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function downloadPath(file: FileRec): string {
  return `/filedownload/${file.id}/${file.name}`;
}

/** 在正文预算内尽量多放行；放不下就递减。 */
function fit(render: (shown: number) => string, total: number, budget = prefitBudget(BODY_BUDGET)): { body: string; shown: number } {
  for (let shown = Math.min(total, 20); shown >= 1; shown -= 1) {
    const body = render(shown);
    if (utf8Bytes(body) <= budget) return { body, shown };
  }
  return { body: render(0), shown: 0 };
}

// ── 工具 1：基因组目录检索 ──────────────────────────────────────────────

const searchTool: ToolDefinition = {
  name: 'phytozome_search_genomes',
  description:
    '在 Phytozome（JGI）的基因组文件目录里按关键词检索 genome（物种/组装/注释名），返回 '
    + 'JGI genome_id、名称、注释版本、文件数与数据使用状态。'
    + '这是**文件目录的文本检索**，不是精确物种名匹配，也不返回基因记录/序列；一次可能带出同物种多个组装。'
    + 'genome_id 是 JGI phytozome_genome_id（不是 NCBI taxid）。0 条不等于该物种不存在。'
    + 'BioMart/PhytoMine 2026-11-23 停服，本工具走 JGI Data Portal 目录。',
  parameters: {
    type: 'object',
    properties: {
      q: { type: 'string', description: '检索词（物种名、组装名或文件名片段，如 Triticum aestivum）；必填' },
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 5, description: '最多返回多少个 genome（默认 5）' },
    },
    required: ['q'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['q', 'limit']);
    const q = requireString(args, 'q', 120);
    const limit = normalizeLimit(args.limit, 5, 20);
    return withRequestEvidence(ctx, async (scoped) => {
      const { prepared, res } = await getJson(scoped, listUrl({ q, x: limit }));
      const page = parseEnvelope(res.data, prepared.url);

      if (page.total === 0 || page.genomes.length === 0) {
        const body = [
          `Phytozome 基因组目录检索：q=${q}｜上游 total=0`,
          '本次没有命中；可能是关键词写法、该物种/组装未收录或索引变化。0 条不等于该物种不存在。',
        ].join('\n');
        return finishResult({
          body,
          res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + total=0：同形态也可能由关键词写法/未收录/索引变化产生'),
          prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: { q, total: 0, returned: 0, genomes: [] },
        });
      }

      const render = (shown: number) => {
        const header = `Phytozome 基因组目录检索：q=${q}｜上游 total=${page.total} 个 genome；本次 ${shown} 个\n`
          + 'q 是文件目录文本检索（非精确物种名）；genome_id 是 JGI phytozome_genome_id。';
        if (shown === 0) return header;
        const table = renderTable(
          ['genome_id', '名称', '注释', '文件数', '数据使用'],
          page.genomes.slice(0, shown).map((genome) => [
            genome.id,
            genome.name,
            annotationVersionOf(genome),
            genome.fileTotal,
            useShort(genome.dataUse),
          ]),
          { maxRows: shown, maxCell: 34 },
        );
        return `${header}\n${table}`;
      };

      const { body, shown } = fit(render, page.genomes.length);
      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        extra: EXTRA,
        raw: {
          q,
          total: page.total,
          returned: page.genomes.length,
          shown,
          genomes: page.genomes.slice(0, shown).map((genome) => ({
            genome_id: genome.id,
            name: genome.name,
            annotation_version: genome.annotationVersion ?? null,
            file_total: genome.fileTotal,
            data_utilization_status: genome.dataUse ?? null,
          })),
        },
      });
    });
  },
};

// ── 工具 2：单 genome 摘要 ──────────────────────────────────────────────

const genomeTool: ToolDefinition = {
  name: 'phytozome_genome',
  description:
    '取 Phytozome（JGI）单个 genome 的摘要：名称/注释版本/组装版本、文件总数与总大小、'
    + '按文件类型的计数、GFF3 基因结构文件数与非 RESTORED（需上游恢复）文件数。'
    + 'genome_id 是 JGI phytozome_genome_id（如 323），不是 NCBI taxid；同物种多个组装有多个 ID。'
    + '这是文件目录摘要，不是基因记录；要取具体文件用 phytozome_files。',
  parameters: {
    type: 'object',
    properties: {
      genome_id: { type: 'integer', minimum: 1, maximum: 10000000, description: 'JGI phytozome_genome_id，如 323（水稻 v7.0）' },
    },
    required: ['genome_id'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['genome_id']);
    const genomeId = normalizeGenomeId(args.genome_id);
    return withRequestEvidence(ctx, async (scoped) => {
      const { prepared, res } = await getJson(scoped, listUrl({ genome_id: genomeId, x: 1 }));
      const page = parseEnvelope(res.data, prepared.url);

      if (page.total === 0 || page.genomes.length === 0) {
        const body = [
          `Phytozome genome_id=${genomeId}｜上游 total=0`,
          '本次没有取到该 ID 的目录记录；可能是 ID 写法/该组装未公开/索引变化。0 条不等于该 genome 不存在。',
        ].join('\n');
        return finishResult({
          body,
          res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + total=0：同形态也可能由 ID 写法/未公开/索引变化产生'),
          prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: { genome_id: genomeId, total: 0 },
        });
      }

      const genome = page.genomes[0] as GenomeRec;
      const counts = typeCounts(genome.files);
      const gff = genome.files.filter((file) => file.type === 'gff');
      const notRestored = genome.files.filter((file) => (file.status ?? '').toUpperCase() !== 'RESTORED');
      const totalBytes = genome.files.reduce((sum, file) => sum + (file.size ?? 0), 0);
      const body = [
        `Phytozome genome_id=${genome.id}：${genome.name}`,
        `- 数据使用：${useLabel(genome.dataUse)}；文件：${genome.fileTotal} 个 / ${humanBytes(totalBytes)}`,
        `- 注释版本：${genome.annotationVersion ?? '未知'}；组装版本：${genome.assemblyVersion ?? '未知'}`,
        `- 文件类型：${counts.map(([type, count]) => `${type} ${count}`).join('、') || '无文件清单'}`,
        `- GFF3 基因结构：${gff.length} 个${gff.length === 0 ? '' : `（${gff.filter((file) => (file.status ?? '').toUpperCase() === 'RESTORED').length} 个 RESTORED）`}`,
        ...(notRestored.length === 0
          ? []
          : [`- 非 RESTORED：${notRestored.length} 个（需先向上游申请恢复，不是文件缺失）`]),
        '用 phytozome_files 取文件名、状态与下载路径。',
      ].join('\n');
      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        extra: EXTRA,
        raw: {
          genome_id: genome.id,
          name: genome.name,
          annotation_version: genome.annotationVersion ?? null,
          assembly_version: genome.assemblyVersion ?? null,
          file_total: genome.fileTotal,
          total_bytes: totalBytes,
          data_utilization_status: genome.dataUse ?? null,
          file_type_counts: Object.fromEntries(counts),
          gff_files: gff.length,
          not_restored: notRestored.length,
        },
      });
    });
  },
};

// ── 工具 3：文件目录 / 基因结构下载路径 ────────────────────────────────

const filesTool: ToolDefinition = {
  name: 'phytozome_files',
  description:
    '列 Phytozome（JGI）单个 genome 的文件目录并给出下载路径：GFF3 基因结构、CDS/蛋白/基因组 FASTA 等。'
    + '可按 file_type（gff / fasta / text …）与 name_contains 过滤，返回文件名、类型、大小、'
    + '上游文件状态（RESTORED 可直接下载；BACKUP_COMPLETE 等需申请恢复）与 '
    + 'files-download.jgi.doe.gov 下载路径。'
    + '只返回目录与路径，**不下载、不解析 GFF3**；非 RESTORED 不是文件不存在。'
    + '真要下载请走 plantomics-download（缓存 ~/.cache/plantomics/downloads/phytozome/<日期>/）。',
  parameters: {
    type: 'object',
    properties: {
      genome_id: { type: 'integer', minimum: 1, maximum: 10000000, description: 'JGI phytozome_genome_id，如 323' },
      file_type: { type: 'string', description: '可选：文件类型，如 gff（基因结构）/ fasta / text / tsv' },
      name_contains: { type: 'string', description: '可选：文件名包含的子串（如 gene.gff3）' },
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 8, description: '最多返回多少个文件（默认 8）' },
    },
    required: ['genome_id'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['genome_id', 'file_type', 'name_contains', 'limit']);
    const genomeId = normalizeGenomeId(args.genome_id);
    const fileType = normalizeFileType(args.file_type);
    const nameContains = normalizeNameContains(args.name_contains);
    const limit = normalizeLimit(args.limit, 8, 20);
    return withRequestEvidence(ctx, async (scoped) => {
      const { prepared, res } = await getJson(scoped, listUrl({ genome_id: genomeId, x: 1 }));
      const page = parseEnvelope(res.data, prepared.url);

      if (page.total === 0 || page.genomes.length === 0) {
        const body = [
          `Phytozome genome_id=${genomeId}｜上游 total=0`,
          '本次没有取到该 ID 的目录记录；可能是 ID 写法/该组装未公开/索引变化。0 条不等于该 genome 不存在。',
        ].join('\n');
        return finishResult({
          body,
          res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + total=0：同形态也可能由 ID 写法/未公开/索引变化产生'),
          prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: { genome_id: genomeId, total: 0, matched: 0 },
        });
      }

      const genome = page.genomes[0] as GenomeRec;
      const needle = nameContains?.toLowerCase();
      const matched = genome.files
        .filter((file) => (fileType === undefined ? true : file.type === fileType))
        .filter((file) => (needle === undefined ? true : file.name.toLowerCase().includes(needle)))
        .sort((a, b) => {
          const priority = (type: string): number => (type === 'gff' ? 0 : type === 'fasta' ? 1 : 2);
          return priority(a.type) - priority(b.type) || a.name.localeCompare(b.name);
        });
      const filterText = [fileType === undefined ? undefined : `file_type=${fileType}`, nameContains === undefined ? undefined : `name_contains=${nameContains}`]
        .filter((item): item is string => item !== undefined)
        .join('；') || '无';
      const baseHeader = `Phytozome 文件：${genome.name}（genome_id ${genome.id}）｜筛选 ${filterText}｜`
        + `${genome.fileTotal} 个文件中命中 ${matched.length} 个`;
      const headerFor = (shown: number): string => `${baseHeader}；本次 ${shown} 个\n`
        + `下载前缀 ${DOWNLOAD_BASE}；非 RESTORED 需先申请恢复；Unrestricted 才写“允许使用”，Use-Restriction 只给链接。`;

      if (matched.length === 0) {
        const body = [
          headerFor(0),
          '本次筛选没有匹配；同形态也可能由目录改版产生。0 条不等于该 genome 没有这类文件。',
        ].join('\n');
        return finishResult({
          body,
          res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'HTTP 200 + 本地筛选 0：同形态也可能由目录改版产生'),
          prepared,
          sourceId: manifest.id,
          extra: EXTRA,
          raw: { genome_id: genome.id, matched: 0, returned: 0, files: [] },
        });
      }

      const render = (shown: number) => {
        const header = headerFor(shown);
        if (shown === 0) return header;
        const blocks = matched.slice(0, shown).map((file, index) => [
          `${index + 1}. ${file.name}｜${file.type}｜${humanBytes(file.size)}｜${file.status ?? '-'}｜${useLabel(file.dataUse ?? genome.dataUse)}`,
          `   md5 ${file.md5 ?? '-'}`,
          `   ${DOWNLOAD_BASE}${downloadPath(file)}`,
        ].join('\n'));
        return `${header}\n${blocks.join('\n')}`;
      };

      const { body, shown } = fit(render, Math.min(limit, matched.length));
      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        extra: EXTRA,
        raw: {
          genome_id: genome.id,
          name: genome.name,
          filter: { file_type: fileType ?? null, name_contains: nameContains ?? null },
          file_total: genome.fileTotal,
          matched: matched.length,
          returned: shown,
          files: matched.slice(0, shown).map((file) => ({
            id: file.id,
            name: file.name,
            type: file.type,
            size: file.size ?? null,
            status: file.status ?? null,
            md5: file.md5 ?? null,
            data_utilization_status: file.dataUse ?? genome.dataUse ?? null,
            download_url: `${DOWNLOAD_BASE}${downloadPath(file)}`,
          })),
        },
      });
    });
  },
};

/** 统一做参数校验：未知参数/缺必填在任何请求之前拒绝。 */
const checked = (def: ToolDefinition): ToolDefinition => {
  const run = def.run;
  def.run = async (args, ctx) => {
    validateArgs(def, args);
    return run(args, ctx);
  };
  return def;
};

export const tools: ToolDefinition[] = [checked(searchTool), checked(genomeTool), checked(filesTool)];

