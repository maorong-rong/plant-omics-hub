/**
 * 1001 Genomes 三个查询级出口：
 *   1. `onekg_variants`：按染色体区间或 TAIR10 基因 ID 查 imputed SNP 位点与 value=1 计数；
 *   2. `onekg_accessions`：按生态型名 / admixture group / collector / 测序方筛选 accession 集合；
 *   3. `onekg_accession`：按 ID 或名称取单个 accession 元数据。
 *
 * 三个工具都**只读本地索引**（`~/.cache/plantomics/downloads/1001g/<日期>/`），不联网。
 * 数据许可：MPI Data Usage Policy（https://1001genomes.org/policy）明确要求未经 MPI 许可
 * 不得再分发/重打包；本仓只本地研究使用，不做镜像、不转售、不随仓库分发。
 *
 * 与 AraGWAS 的关系：两者同属拟南芥群体遗传，**不是互相独立的证据**。
 */

import { InvalidArgumentError } from '../../core/errors.js';
import { provenance, renderTable, truncateToBytes, utf8Bytes } from '../../core/format.js';
import { MAX_BODY_BYTES } from '../../core/request.js';
import type { DataState } from '../../core/state.js';
import type { ToolDefinition, ToolResult } from '../../core/types.js';
import {
  lowerBound,
  ONEKG_RELEASE,
  OnekgCacheNotReadyError,
  readAccessions,
  readGenes,
  readOnekgIndex,
  readVariantRows,
  resolveOnekgCache,
  upperBound,
  type OnekgAccession,
  type OnekgGene,
  type OnekgIndex,
} from './cache.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const LICENSE_NOTE = '许可：MPI Data Usage Policy（仅本地研究，不再分发/重打包；不声称已获再分发许可）';
const ARA_GWAS_NOTE = '与 AraGWAS 同属拟南芥群体遗传，不是互相独立的证据';
const MAX_ROWS = 200;
/** 正文 4 KB 预算内实际能排下的表行数（超出部分仍在 raw 里，不进模型上下文）。 */
const MAX_RENDER_ROWS = 30;

function only(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`不认识的参数：${unknown.join(', ')}；允许：${allowed.join(', ')}（尚未读缓存）`);
  }
}

function textArg(args: Obj, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未读缓存）`);
  }
  const text = value.trim();
  if (text.length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未读缓存）`);
  if (/[\u0000-\u001F\u007F]/.test(text)) throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未读缓存）`);
  return text;
}

function optionalText(args: Obj, key: string, max: number): string | undefined {
  if (args[key] === undefined) return undefined;
  return textArg(args, key, max);
}

function intArg(args: Obj, key: string, minimum: number, maximum: number): number {
  const raw = args[key];
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < minimum || raw > maximum) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 ${minimum}–${maximum} 的整数（尚未读缓存）`);
  }
  return raw;
}

function limitArg(args: Obj): number {
  const raw = args.limit;
  if (raw === undefined) return 20;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_ROWS) {
    throw new InvalidArgumentError(`参数 limit 必须是 1–${MAX_ROWS} 的整数（尚未读缓存）`);
  }
  return raw;
}

export function normalizeChrom(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 chrom 必须是非空字符串（1–5 或 Chr1–Chr5；尚未读缓存）');
  }
  const match = /^(?:chr)?([1-5])$/i.exec(raw.trim());
  if (!match) throw new InvalidArgumentError(`chrom 只支持拟南芥 Chr1–Chr5（收到 ${raw.slice(0, 20)}；尚未读缓存）`);
  return match[1] as string;
}

export function normalizeGeneId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidArgumentError('参数 gene 必须是非空字符串（TAIR10 基因 ID，如 AT1G01010；尚未读缓存）');
  }
  const id = raw.trim().toUpperCase();
  if (!/^AT[1-5]G\d{5}$/.test(id)) {
    throw new InvalidArgumentError(`gene 需为 TAIR10 基因 ID（AT + 染色体号 + G + 5 位数字，如 AT1G01010；尚未读缓存）`);
  }
  return id;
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
}): ToolResult {
  const tail = provenance({
    sourceName: manifest.displayName,
    request: input.request,
    status: 200,
    durationMs: input.durationMs,
    at: input.at,
    ...(input.dataState === undefined ? {} : { dataState: input.dataState }),
    extra: `${ONEKG_RELEASE.version}｜${LICENSE_NOTE}`,
  });
  const budget = Math.min(MAX_BODY_BYTES, 4096 - utf8Bytes(tail) - 24);
  const clipped = truncateToBytes(input.body, budget);
  const text = clipped.text + (clipped.truncated ? '\n…（正文已按 4 KB 上限截断；请缩小 limit 或区间）' : '') + tail;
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

function formatFrequency(count: number, total: number): string {
  if (total <= 0) return '—';
  return `${((count / total) * 100).toFixed(2)}%`;
}

function accessionRow(row: OnekgAccession): Array<string | number> {
  return [
    row.id,
    row.name,
    row.cs_number ?? '—',
    row.latitude === null ? '—' : row.latitude,
    row.longitude === null ? '—' : row.longitude,
    row.admixture_group ?? '—',
    row.seq_by ?? '—',
  ];
}

function resolveRegion(cacheGenes: Map<string, OnekgGene> | null, geneId: string): OnekgGene | null {
  if (!cacheGenes) return null;
  return cacheGenes.get(geneId) ?? null;
}

// ── 工具工厂 ────────────────────────────────────────────────────────────

export interface OnekgToolOptions {
  /** 覆盖默认缓存目录（测试用）；默认 `~/.cache/plantomics/downloads/1001g/<最新日期>`。 */
  cacheRoot?: string;
  /** 覆盖矩阵 tar 的期望 sha256（测试用）；默认用代码登记的常量。 */
  expectedSha256?: string | null;
  /** 测试注入时钟。 */
  now?: () => number;
}

export function createOnekgTools(options: OnekgToolOptions = {}): ToolDefinition[] {
  const now = options.now ?? (() => Date.now());

  const variants: ToolDefinition = {
    name: 'onekg_variants',
    description:
      '在 1001 Genomes v3.1 的本地 imputed SNP 矩阵（10,709,949 个位点 × 1,135 个拟南芥 accession）里，'
      + '按染色体区间或 TAIR10 基因 ID 查位点及 value=1 的 accession 计数/频率。'
      + '只覆盖二值 imputed SNP：不返回 REF/ALT 碱基、不含 indel/SV/结构变异，也不返回逐个 accession 的基因型或 GWAS 结果；'
      + '需要全量 VCF（19.2 GB）或 indel 请走官方 release。基因坐标来自 Ensembl Plants release 57 的 TAIR10 GFF3（不是 1001G 发布物）。'
      + '与 AraGWAS 同属拟南芥群体遗传，不能当互相独立证据。',
    parameters: {
      type: 'object',
      properties: {
        chrom: { type: 'string', description: '染色体：1–5 或 Chr1–Chr5（与 gene 二选一）' },
        start: { type: 'integer', minimum: 1, maximum: 30_427_671, description: '区间起点（1-based，含）' },
        end: { type: 'integer', minimum: 1, maximum: 30_427_671, description: '区间终点（1-based，含）' },
        gene: { type: 'string', description: 'TAIR10 基因 ID（如 AT1G01010）；给 gene 时不要给 chrom/start/end' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS, default: 20, description: '最多读取多少个位点（默认 20；正文按 4 KB 预算最多展示 30 行，完整行在 raw）' },
      },
      additionalProperties: false,
    },
    async run(args) {
      only(args, ['chrom', 'start', 'end', 'gene', 'limit']);
      const limit = limitArg(args);
      const geneRaw = optionalText(args, 'gene', 20);
      const started = now();
      let gene: OnekgGene | null = null;
      let chrom: string;
      let start: number;
      let end: number;

      if (geneRaw !== undefined) {
        if (args.chrom !== undefined || args.start !== undefined || args.end !== undefined) {
          throw new InvalidArgumentError('gene 与 chrom/start/end 只能二选一（尚未读缓存）');
        }
        const geneId = normalizeGeneId(geneRaw);
        const cache = await resolveOnekgCache(options.cacheRoot);
        const index = await readOnekgIndex(cache, options.expectedSha256);
        const genes = await readGenes(cache, index);
        gene = resolveRegion(genes, geneId);
        if (!gene) {
          const at = new Date(now()).toISOString();
          const request = `local://${cache.indexPath}?gene=${geneId}`;
          return localResult({
            body: [
              `1001 Genomes v3.1：TAIR10 基因表里没有 ${geneId}。`,
              '这是「不在 Ensembl Plants release 57 的 27,655 个 TAIR10 gene 记录里」，不是「该基因不存在」；'
                + '请确认是 TAIR10 的 AT#G##### 编号（不是 Araport11 转录本或别名）。',
            ].join('\n'),
            raw: { gene: geneId, found: false, n_genes: index.n_genes },
            request,
            url: `file://${cache.genesPath}`,
            at,
            durationMs: now() - started,
            dataState: 'NO_DATA_CONFIRMED',
          });
        }
        chrom = gene.chrom;
        start = gene.start;
        end = gene.end;
      } else {
        if (args.start === undefined || args.end === undefined) {
          throw new InvalidArgumentError('查询区间时必须同时给 chrom、start、end；或改用 gene（尚未读缓存）');
        }
        chrom = normalizeChrom(args.chrom);
        start = intArg(args, 'start', 1, 30_427_671);
        end = intArg(args, 'end', 1, 30_427_671);
        if (end < start) throw new InvalidArgumentError('end 必须大于或等于 start（尚未读缓存）');
      }

      const cache = await resolveOnekgCache(options.cacheRoot);
      const index = await readOnekgIndex(cache, options.expectedSha256);
      const chr = index.chr_regions.find((region) => region.chrom === chrom);
      if (!chr) throw new OnekgCacheNotReadyError(`1001G 索引里没有 Chr${chrom}`, cache.dir);
      const lo = await lowerBound(cache, chr.start, chr.end, start);
      const hi = await upperBound(cache, chr.start, chr.end, end);
      const total = hi - lo;
      const shown = Math.min(total, limit);
      const renderRows = Math.min(shown, MAX_RENDER_ROWS);
      const { positions, altCounts } = await readVariantRows(cache, lo, shown);

      const where = gene
        ? `Chr${chrom}:${start}-${end}（${gene.id}${gene.name ? ` / ${gene.name}` : ''}）`
        : `Chr${chrom}:${start}-${end}`;
      const rows = positions.map((position, offset) => {
        const count = altCounts[offset] as number;
        return [position, count, formatFrequency(count, index.n_accessions)];
      });
      const bodyParts = [
        `1001 Genomes v3.1｜${where}｜区间内 ${total.toLocaleString('en-US')} 个 imputed SNP（矩阵 ${index.n_accessions} 个 accession）。`,
      ];
      if (total === 0) {
        bodyParts.push('该区间在 v3.1 imputed SNP 矩阵中没有位点。矩阵只含 imputed SNP，'
          + '**不等于**该区间没有任何变异（indel/SV/未 impute 的位点不在内）。');
      } else {
        if (total > shown) {
          bodyParts.push(`（命中 ${total.toLocaleString('en-US')} 个；limit=${limit} 只读取前 ${shown} 个。）`);
        }
        if (shown > renderRows) {
          bodyParts.push(`（正文按 4 KB 预算只展示前 ${renderRows} 行；完整 ${shown} 行在 raw/structured 里，`
            + '请减小 limit 或缩小区间。）');
        }
        bodyParts.push(renderTable(
          ['位置', 'value=1 计数', '频率'],
          rows.slice(0, renderRows),
          { maxRows: renderRows, maxCell: 40 },
        ));
        bodyParts.push('口径：矩阵是 0/1 二值；「value=1 计数」是该位点 value=1 的 accession 数，不是经 REF/ALT 验证的 ALT 计数；'
          + `分母 ${index.n_accessions}。不含 indel/SV，不返回逐 accession 基因型。`);
      }
      const at = new Date(now()).toISOString();
      const request = gene
        ? `local://${cache.indexPath}?gene=${gene.id}&limit=${limit}`
        : `local://${cache.indexPath}?chrom=${chrom}&start=${start}&end=${end}&limit=${limit}`;
      return localResult({
        body: bodyParts.join('\n'),
        raw: {
          chrom,
          start,
          end,
          gene: gene ? { id: gene.id, name: gene.name, strand: gene.strand } : null,
          total,
          n_accessions: index.n_accessions,
          rows: positions.map((position, offset) => ({
            position,
            value1_count: altCounts[offset],
            frequency: Number(((altCounts[offset] as number) / index.n_accessions).toFixed(6)),
          })),
        },
        request,
        url: `file://${cache.positionsPath}`,
        at,
        durationMs: now() - started,
        dataState: total === 0 ? 'AMBIGUOUS_NO_DATA' : 'DATA',
      });
    },
  };

  const accessions: ToolDefinition = {
    name: 'onekg_accessions',
    description:
      '在 1001 Genomes 的 1,135 个拟南芥 accession 表里按生态型名（子串）、admixture group（精确）、'
      + 'collector（子串）或测序方（子串）取一个 accession 集合；返回 ID、名称、CS 编号、经纬度、admixture group、Seq By。'
      + '这是**样本/生态型元数据**，不含基因型、表型或 GWAS 结果；表里没有国家字段，别把 admixture group 当国家。'
      + '与 AraGWAS 同属拟南芥群体遗传，不是互相独立证据。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '生态型名称子串（不区分大小写，如 Col、IP-）' },
        admixture_group: { type: 'string', description: 'admixture group 精确匹配（如 Western Europe、Admixed）' },
        collector: { type: 'string', description: 'collector 子串（不区分大小写）' },
        seq_by: { type: 'string', description: '测序方子串（不区分大小写，如 Monsanto）' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS, default: 20, description: '最多返回多少个 accession（默认 20）' },
      },
      additionalProperties: false,
    },
    async run(args) {
      only(args, ['name', 'admixture_group', 'collector', 'seq_by', 'limit']);
      const limit = limitArg(args);
      const name = optionalText(args, 'name', 80)?.toLowerCase();
      const group = optionalText(args, 'admixture_group', 80)?.toLowerCase();
      const collector = optionalText(args, 'collector', 120)?.toLowerCase();
      const seqBy = optionalText(args, 'seq_by', 80)?.toLowerCase();
      const started = now();
      const cache = await resolveOnekgCache(options.cacheRoot);
      const index = await readOnekgIndex(cache, options.expectedSha256);
      const all = await readAccessions(cache, index);
      const matched = all.filter((row) => (
        (name === undefined || row.name.toLowerCase().includes(name))
        && (group === undefined || (row.admixture_group ?? '').toLowerCase() === group)
        && (collector === undefined || (row.collector ?? '').toLowerCase().includes(collector))
        && (seqBy === undefined || (row.seq_by ?? '').toLowerCase().includes(seqBy))
      ));
      const shown = matched.slice(0, limit);
      const filters = [
        name === undefined ? '' : `name~"${name}"`,
        group === undefined ? '' : `admixture_group="${group}"`,
        collector === undefined ? '' : `collector~"${collector}"`,
        seqBy === undefined ? '' : `seq_by~"${seqBy}"`,
      ].filter(Boolean);
      const bodyParts = [
        `1001 Genomes 1,135 accessions｜${filters.length > 0 ? `筛选：${filters.join('、')}` : '未给筛选条件'}｜命中 ${matched.length} 个。`,
      ];
      if (matched.length === 0) {
        bodyParts.push('这 1,135 条 accession 表里没有匹配项；这是筛选无命中，不是「该生态型不存在」。');
      } else {
        bodyParts.push(renderTable(
          ['ID', 'Name', 'CS', 'Lat', 'Lon', 'Admixture', 'Seq By'],
          shown.map(accessionRow),
          { maxRows: limit, maxCell: 30 },
        ));
        if (matched.length > shown.length) {
          bodyParts.push(`（只列前 ${shown.length} 个，共 ${matched.length} 个；请缩小筛选或增大 limit，上限 ${MAX_ROWS}。）`);
        }
        bodyParts.push('口径：这是 accession 元数据，不含基因型/表型；表里没有国家字段，admixture group 不是国家。');
      }
      const at = new Date(now()).toISOString();
      const request = `local://${cache.accessionsPath}?${filters.map((item) => item.replace(/"/g, '')).join('&') || 'all'}&limit=${limit}`;
      return localResult({
        body: bodyParts.join('\n'),
        raw: {
          filters: { name: name ?? null, admixture_group: group ?? null, collector: collector ?? null, seq_by: seqBy ?? null },
          total_matches: matched.length,
          accessions: shown.map((row) => ({
            id: row.id,
            name: row.name,
            cs_number: row.cs_number,
            latitude: row.latitude,
            longitude: row.longitude,
            admixture_group: row.admixture_group,
            seq_by: row.seq_by,
          })),
        },
        request,
        url: `file://${cache.accessionsPath}`,
        at,
        durationMs: now() - started,
        dataState: matched.length === 0 ? 'NO_DATA_CONFIRMED' : 'DATA',
      });
    },
  };

  const accession: ToolDefinition = {
    name: 'onekg_accession',
    description:
      '按 1001 Genomes accession ID（1,135 个编号，与 VCF 样本列/SNP 矩阵 accessions 一致）或生态型名称，'
      + '取单个 accession 的完整元数据：名称、CS 编号、经纬度、collector、admixture group、测序方。'
      + '只返回元数据，不返回该生态型的基因型序列、表型或变异集合；未收录的 accession 会明确说「不在 1,135 表里」。'
      + '与 AraGWAS 同属拟南芥群体遗传，不是互相独立证据。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'accession ID（数字字符串，如 "88"）；与 name 二选一' },
        name: { type: 'string', description: '生态型名称精确匹配（不区分大小写，如 Col-0）；与 id 二选一' },
      },
      additionalProperties: false,
    },
    async run(args) {
      only(args, ['id', 'name']);
      const idRaw = optionalText(args, 'id', 10);
      const nameRaw = optionalText(args, 'name', 80);
      if ((idRaw === undefined) === (nameRaw === undefined)) {
        throw new InvalidArgumentError('id 与 name 必须二选一（尚未读缓存）');
      }
      const started = now();
      const cache = await resolveOnekgCache(options.cacheRoot);
      const index = await readOnekgIndex(cache, options.expectedSha256);
      const all = await readAccessions(cache, index);
      let row: OnekgAccession | undefined;
      let query: string;
      if (idRaw !== undefined) {
        if (!/^\d+$/.test(idRaw)) throw new InvalidArgumentError('id 必须是纯数字字符串（如 "88"；尚未读缓存）');
        const id = Number.parseInt(idRaw, 10);
        row = all.find((item) => item.id === id);
        query = `id=${id}`;
      } else {
        const wanted = (nameRaw as string).toLowerCase();
        const matches = all.filter((item) => item.name.toLowerCase() === wanted);
        if (matches.length > 1) {
          throw new InvalidArgumentError(
            `名称 ${nameRaw} 在表里有 ${matches.length} 个匹配（${matches.map((item) => item.id).join(', ')}）；请改用 id`,
          );
        }
        row = matches[0];
        query = `name=${nameRaw}`;
      }
      const at = new Date(now()).toISOString();
      const request = `local://${cache.accessionsPath}?${query}`;
      if (!row) {
        return localResult({
          body: [
            `1001 Genomes：${query} 不在 1,135 个 accession 表里。`,
            '这是「不在本表」，不是「该生态型不存在」；它可能没有纳入 1001G，或 ID/名称写法不同。'
              + '可用 onekg_accessions 按名称子串/admixture group 先查集合。',
          ].join('\n'),
          raw: { query, found: false, n_accessions: index.n_accessions },
          request,
          url: `file://${cache.accessionsPath}`,
          at,
          durationMs: now() - started,
          dataState: 'NO_DATA_CONFIRMED',
        });
      }
      const fields = [
        ['ID', row.id],
        ['Name', row.name],
        ['CS Number', row.cs_number],
        ['Latitude', row.latitude],
        ['Longitude', row.longitude],
        ['Collector', row.collector],
        ['Admixture Group', row.admixture_group],
        ['Seq By', row.seq_by],
      ] as const;
      const body = [
        `1001 Genomes v3.1｜accession ${row.id}（${row.name}）`,
        fields.map(([label, value]) => `- ${label}：${value === null ? '—' : value}`).join('\n'),
        `口径：ID 与 VCF 样本列 / SNP 矩阵 accessions 一致；这是元数据，不含基因型、表型或变异集合。${ARA_GWAS_NOTE}。`,
      ].join('\n');
      return localResult({
        body,
        raw: {
          id: row.id,
          name: row.name,
          cs_number: row.cs_number,
          latitude: row.latitude,
          longitude: row.longitude,
          collector: row.collector,
          admixture_group: row.admixture_group,
          seq_by: row.seq_by,
        },
        request,
        url: `file://${cache.accessionsPath}`,
        at,
        durationMs: now() - started,
        dataState: 'DATA',
      });
    },
  };

  return [variants, accessions, accession];
}
