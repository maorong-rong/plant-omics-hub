/**
 * NCBI BLAST 三个查询级出口：提交比对 / 查 RID 状态 / 取比对结果。
 *
 * 为什么是三个工具而不是一个「自动等结果」的工具：
 *   NCBI 原文要求「Do not poll for any single RID more often than once a minute」
 *   「Do not contact the server more often than once every 10 seconds」。
 *   一次工具调用若在内部 sleep + 轮询，会把限流藏进工具、让模型以为「调用一次就出结果」，
 *   实际上既违反上游节奏、又把最长等待压进单次调用预算。拆成三步后：
 *   - 每次调用**只发一个 HTTP 请求**，不自动重试、不 sleep；
 *   - 等待由调用方按 RTOE ≥ 60 s 自己决定，工具正文把这条规则写死；
 *   - 结果只保留有限时间，过期后 `Status=UNKNOWN`，本仓按 AMBIGUOUS_NO_DATA 呈现，不写「没有命中」。
 *
 * 上游事实（2026-11-24 本机匿名直连，证据见 fixtures/README.md）：
 *   - `CMD=Put` 提交 → HTML 回执里有 `RID = …` / `RTOE = …`；
 *   - `CMD=Get&FORMAT_OBJECT=SearchInfo&RID=…` → HTML 注释块 `Status=READY|WAITING|UNKNOWN`，
 *     READY 时另有 `ThereAreHits=yes|no`；
 *   - `CMD=Get&RID=…&FORMAT_TYPE=Text` → `<PRE>` 里的纯文本报告（命中表 + 比对）；
 *     未完成时返回的是 HTML 结果页（仍是 200），所以必须先看 `Status=`。
 */

import { InvalidArgumentError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { utf8Bytes } from '../../core/format.js';
import { validateArgs } from '../../core/invoke.js';
import { fetchPrepared, finishResult, MAX_BODY_BYTES, prepareRequest } from '../../core/request.js';
import { classifyResponse } from '../../core/state.js';
import type { DataState } from '../../core/state.js';
import type { HttpResult, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const BODY_BUDGET = MAX_BODY_BYTES;
const MAX_QUERY_RESIDUES = 1000;
const MAX_HITS = 50;
const DEFAULT_HITS = 10;
const DEFAULT_EVALUE = 10;
const MAX_TAXID = 3_000_000;
const PLANT_TAXID = 33090;
/**
 * NCBI 要求自动化访问带 `tool` 与 `email`，便于限流/故障时联系。
 * 邮箱取本仓 package.json 里公开的作者联系地址（仓库本身是公开的），不是个人隐私地址。
 */
const NCBI_TOOL = 'plantomics';
const NCBI_EMAIL = '299401268+maorong-rong@users.noreply.github.com';

const RID_PATTERN = /^[A-Z0-9]{6,24}$/;
const PROGRAM_NAMES = ['blastn', 'blastp', 'blastx', 'tblastn', 'tblastx'] as const;
type Program = (typeof PROGRAM_NAMES)[number];

/**
 * 数据库名来自 NCBI 官方 `https://ftp.ncbi.nlm.nih.gov/blast/db/` 列表（2026-11-24 实测 200 / 342,210 B，
 * 目录里以 `*-nucl-metadata.json` / `*-prot-metadata.json` 标注类型），不是猜的。
 *
 * 只收查询级常用库，不把全部 40 多个库铺进 enum：每多一个名字就多一份「上游某天改名」的维护面。
 * 本单真实跑过的是 `core_nt`（blastn）与 `swissprot`（blastp）。
 */
const NUCLEOTIDE_DATABASES = [
  'core_nt',
  'nt',
  'refseq_rna',
  'refseq_select_rna',
  'ref_euk_rep_genomes',
  'pdbnt',
  'tsa_nt',
] as const;
const PROTEIN_DATABASES = [
  'nr',
  'refseq_protein',
  'refseq_select_prot',
  'swissprot',
  'pdbaa',
  'tsa_nr',
] as const;
const ALL_DATABASES = [...NUCLEOTIDE_DATABASES, ...PROTEIN_DATABASES] as const;

/** 程序 → 该程序该连哪一类库（blastx 是「核酸查询 vs 蛋白库」，所以归蛋白库）。 */
const PROGRAM_DATABASE_KIND: Readonly<Record<Program, 'nucl' | 'prot'>> = {
  blastn: 'nucl',
  blastp: 'prot',
  blastx: 'prot',
  tblastn: 'nucl',
  tblastx: 'nucl',
};
const DEFAULT_DATABASE: Readonly<Record<Program, string>> = {
  blastn: 'core_nt',
  blastp: 'nr',
  blastx: 'nr',
  tblastn: 'core_nt',
  tblastx: 'core_nt',
};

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
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) {
    throw new InvalidArgumentError(`参数 ${key} 含控制字符（尚未联网）`);
  }
  return value.trim();
}

function parseProgram(raw: unknown): Program {
  if (raw === undefined) return 'blastn';
  if (typeof raw !== 'string' || !(PROGRAM_NAMES as readonly string[]).includes(raw)) {
    throw new InvalidArgumentError(`参数 program 只接受 ${PROGRAM_NAMES.join(' / ')}（尚未联网）`);
  }
  return raw as Program;
}

function parseDatabase(raw: unknown, program: Program): string {
  const database = raw === undefined ? DEFAULT_DATABASE[program] : requireString({ database: raw }, 'database', 40);
  const kind = PROGRAM_DATABASE_KIND[program];
  const allowed = kind === 'prot' ? PROTEIN_DATABASES : NUCLEOTIDE_DATABASES;
  if (!(allowed as readonly string[]).includes(database)) {
    throw new InvalidArgumentError(
      `参数 database=${database} 不适用于 ${program}（${program} 只接受 ${allowed.join(' / ')}；尚未联网）`,
    );
  }
  return database;
}

function parseTaxid(raw: unknown): number {
  if (raw === undefined) return PLANT_TAXID;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_TAXID) {
    throw new InvalidArgumentError(`参数 taxid 必须是 0–${MAX_TAXID} 的整数（0 = 不做物种过滤；尚未联网）`);
  }
  return raw;
}

function parseEvalue(raw: unknown): number {
  if (raw === undefined) return DEFAULT_EVALUE;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 10_000) {
    throw new InvalidArgumentError('参数 evalue 必须是 (0, 10000] 的有限数字（尚未联网）');
  }
  return raw;
}

function parseHitlist(raw: unknown, key: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_HITS) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 1–${MAX_HITS} 的整数（尚未联网）`);
  }
  return raw;
}

interface NormalizedQuery {
  readonly kind: 'accession' | 'sequence';
  readonly value: string;
  /** accession 为空串（残基数未知）；纯序列/FASTA 给出残基数。 */
  readonly residues: string;
}

/**
 * query 接受三种写法：单条 FASTA、accession、纯序列。
 *
 * 上限 1000 残基同时是两道约束的较小者：
 *   - NCBI 建议短查询合并到「up to 1,000 bases」；
 *   - 共享层要求完整 GET 请求（含全部参数）≤ 1,536 UTF-8 字节，1000 bp 加参数仍在此预算内。
 * 不做「超长就截断」——截断会悄悄改变比对对象，比报错危险。
 */
function normalizeQuery(raw: string): NormalizedQuery {
  const text = raw.trim();
  if (text === '') throw new InvalidArgumentError('参数 query 不能为空（尚未联网）');

  if (text.startsWith('>')) {
    const lines = text.split(/\r?\n/);
    if (lines.filter((line) => line.startsWith('>')).length !== 1) {
      throw new InvalidArgumentError('参数 query 一次只能提交一条 FASTA 记录（尚未联网）');
    }
    const sequence = lines.filter((line) => !line.startsWith('>')).join('').replace(/\s+/g, '');
    return validateResidues(sequence, 'FASTA');
  }

  if (/^[A-Za-z]{1,6}_?\d+(\.\d+)?$/.test(text)) {
    if (text.length > 40) throw new InvalidArgumentError('参数 query 的 accession 超过 40 字符（尚未联网）');
    return { kind: 'accession', value: text, residues: '' };
  }

  return validateResidues(text.replace(/\s+/g, ''), '纯序列');
}

function validateResidues(sequence: string, label: string): NormalizedQuery {
  if (!/^[A-Za-z*.\-]+$/.test(sequence)) {
    throw new InvalidArgumentError(
      `${label} 含不允许的字符：只接受字母、*、.、-（核酸/蛋白序列或单条 FASTA；尚未联网）`,
    );
  }
  if (sequence.length < 10) {
    throw new InvalidArgumentError(`${label} 只有 ${sequence.length} 个残基，少于 10；BLAST 需要更长的查询（尚未联网）`);
  }
  if (sequence.length > MAX_QUERY_RESIDUES) {
    throw new InvalidArgumentError(
      `${label} ${sequence.length} 个残基，超过 ${MAX_QUERY_RESIDUES} 上限；请缩短查询后重试（尚未联网）`,
    );
  }
  return { kind: 'sequence', value: sequence.toUpperCase(), residues: String(sequence.length) };
}

function requireRid(args: Obj): string {
  const rid = requireString(args, 'rid', 24).toUpperCase();
  if (!RID_PATTERN.test(rid)) {
    throw new InvalidArgumentError('参数 rid 只接受 BLAST 的 RID（6–24 位大写字母/数字，如 G9SNMXRK016；尚未联网）');
  }
  return rid;
}

// ── 请求 ────────────────────────────────────────────────────────────────

function buildUrl(params: Record<string, string>): string {
  const search = new URLSearchParams(params);
  search.set('tool', NCBI_TOOL);
  search.set('email', NCBI_EMAIL);
  return `${API_BASE}?${search.toString()}`;
}

async function getText(
  ctx: ToolContext,
  url: string,
  options: { timeoutMs?: number; maxTotalMs?: number } = {},
): Promise<{ prepared: ReturnType<typeof prepareRequest>; res: HttpResult<string> }> {
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  const res = await fetchPrepared(ctx, prepared, {
    expectText: true,
    // 限流比吞吐重要：失败就如实报，本文具不自动重试（重试可能 <10 s 内二次触达同一端点）。
    retries: 0,
    timeoutMs: options.timeoutMs ?? 45_000,
    maxTotalMs: options.maxTotalMs ?? 60_000,
  });
  const text = typeof res.data === 'string' ? res.data : '';
  if (text === '') {
    throw new UpstreamError(`上游 HTTP ${res.status} 但正文为空（0 字节）；不能据此判定比对结果为空`, {
      url: prepared.url,
      request: prepared.request,
      status: res.status,
      ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
      dataState: 'AMBIGUOUS_NO_DATA',
    });
  }
  return { prepared, res: { ...res, data: text } };
}

function evidenceWith(res: HttpResult, state: DataState, caveat: string): HttpResult {
  const text = typeof res.data === 'string' ? res.data : '';
  const base = res.dataStateEvidence ?? classifyResponse({
    url: res.url,
    status: res.status,
    ...(text === '' ? {} : { body: text, bodyKind: res.bodyKind ?? 'text' }),
    ...(res.bodyBytes === undefined ? {} : { bodyBytes: res.bodyBytes }),
    ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
  });
  return { ...res, dataState: state, dataStateEvidence: { ...base, state, caveat } };
}

// ── 响应解析 ────────────────────────────────────────────────────────────

interface SubmitReceipt {
  readonly rid: string;
  readonly rtoe?: number;
}

function readSubmitReceipt(text: string, url: string): SubmitReceipt {
  const rid = /\bRID\s*=\s*([A-Z0-9]+)/.exec(text)?.[1];
  if (!rid) {
    // 不把上游正文拼进错误信息：那是上游可控文本，进模型上下文就是注入面。
    throw new UpstreamShapeError(
      '上游未返回 RID（HTTP 200，正文不是可识别的 BLAST 提交回执）；可能被上游拒绝或页面改版',
      { url },
    );
  }
  const rtoeText = /\bRTOE\s*=\s*(\d+)/.exec(text)?.[1];
  return { rid, ...(rtoeText === undefined ? {} : { rtoe: Number(rtoeText) }) };
}

type BlastStatus = 'READY' | 'WAITING' | 'UNKNOWN' | 'FAILED';

interface StatusView {
  readonly status: BlastStatus;
  readonly thereAreHits?: boolean;
  readonly rtoe?: number;
}

function readStatus(text: string, url: string): StatusView {
  const raw = /Status\s*=\s*([A-Z]+)/.exec(text)?.[1];
  if (raw === undefined) {
    throw new UpstreamShapeError('SearchInfo 响应里没有 Status= 字段；不能据此判断比对是否完成', { url });
  }
  if (!['READY', 'WAITING', 'UNKNOWN', 'FAILED'].includes(raw)) {
    throw new UpstreamShapeError(`SearchInfo 返回了未约定的 Status=${raw}；按结构漂移处理`, { url });
  }
  const hits = /ThereAreHits\s*=\s*(yes|no)/i.exec(text)?.[1]?.toLowerCase();
  const rtoeText = /RTOE\s*=\s*(\d+)/.exec(text)?.[1];
  return {
    status: raw as BlastStatus,
    ...(hits === undefined ? {} : { thereAreHits: hits === 'yes' }),
    ...(rtoeText === undefined ? {} : { rtoe: Number(rtoeText) }),
  };
}

interface HitView {
  readonly accession: string;
  readonly description: string;
  readonly bitscore: number;
  readonly evalue: string;
  readonly identity: number;
}

interface ReportView {
  readonly program?: string;
  readonly rid?: string;
  readonly database?: string;
  readonly databaseStats?: string;
  readonly hits: HitView[];
  readonly noHits: boolean;
}

/** 命中表在 `Sequences producing significant alignments:` 与 `ALIGNMENTS` 之间。 */
function readReport(text: string, url: string): ReportView {
  const program = /^(BLAST[A-Z]*\s+[\d.]+[+]*)/m.exec(text)?.[1]?.trim();
  const rid = /\bRID:\s*([A-Z0-9]+)/.exec(text)?.[1];
  const database = /^Database:\s*(.+)$/m.exec(text)?.[1]?.trim();
  const databaseStats = /^\s*([\d,]+ sequences;\s*[\d,]+ total letters)\s*$/m.exec(text)?.[1]?.trim();
  const noHits = /No hits found|No significant similarity found/i.test(text);

  const hits: HitView[] = [];
  let tableLines = 0;
  const start = text.indexOf('Sequences producing significant alignments:');
  if (start >= 0) {
    const alignmentsAt = text.indexOf('ALIGNMENTS', start);
    const section = text.slice(start, alignmentsAt > start ? alignmentsAt : text.length);
    // 第一行是表头（marker + 列名），其后每一非空行都应是一条命中。
    const rows = section.split(/\r?\n/).slice(1).map((line) => line.trim()).filter(Boolean);
    tableLines = rows.length;
    for (const line of rows) {
      // 列：accession | 描述（上游可能截断为 …） | bits | E 值 | 一致性%
      const match = /^(\S+)\s+(.+?)\s+(\d+)\s+(\S+)\s+(\d+)%\s*$/.exec(line);
      if (!match) continue;
      hits.push({
        accession: match[1] as string,
        description: (match[2] as string).replace(/\s+/g, ' '),
        bitscore: Number(match[3]),
        evalue: match[4] as string,
        identity: Number(match[5]),
      });
    }
  }
  if (!noHits && hits.length === 0) {
    // READY 但既没有命中表也没有 "No hits found" —— 这是结构漂移，不能当成 0 命中。
    throw new UpstreamShapeError(
      'BLAST 结果里既没有命中表也没有 "No hits found"；无法判定是没有命中还是页面结构变了',
      { url },
    );
  }
  if (!noHits && tableLines !== hits.length) {
    // 不许静默少算：命中表里的行数与解析出的记录数不一致，说明列格式变了或描述换行。
    throw new UpstreamShapeError(
      `BLAST 命中表有 ${tableLines} 行，但只解析出 ${hits.length} 条；列格式可能变了，不能静默少算`,
      { url },
    );
  }
  return {
    ...(program === undefined ? {} : { program }),
    ...(rid === undefined ? {} : { rid }),
    ...(database === undefined ? {} : { database }),
    ...(databaseStats === undefined ? {} : { databaseStats }),
    hits,
    noHits,
  };
}

// ── 输出排版 ────────────────────────────────────────────────────────────

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

function tableCell(value: string, max: number): string {
  return clip(value.replace(/\s+/g, ' ').replace(/\|/g, '/').trim(), max);
}

/** 先保表头与前几行，再写「另有 N 行未展示（正文预算）」。 */
function fitBody(header: string, blocks: string[], emptyNote: string): string {
  const footer = (dropped: number) => (dropped > 0 ? `另有 ${dropped} 行本次未展示（正文预算）。` : '');
  let body = header;
  let shown = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const candidate = `${body}\n${blocks[i]}`;
    const suffix = footer(blocks.length - (i + 1));
    if (utf8Bytes(suffix ? `${candidate}\n${suffix}` : candidate) > BODY_BUDGET) break;
    body = candidate;
    shown = i + 1;
  }
  const dropped = blocks.length - shown;
  if (shown === 0) {
    const fallback = utf8Bytes(header) <= BODY_BUDGET ? header : emptyNote;
    return dropped > 0 ? `${fallback}\n${footer(dropped)}` : fallback;
  }
  return dropped > 0 ? `${body}\n${footer(dropped)}` : body;
}

const RATE_NOTE = 'NCBI 限流：请求间隔 ≥10 秒、同一 RID 轮询 ≥60 秒；本工具不自动轮询、不自动重试。';
const LICENSE_NOTE = '只提交单条查询并回比对摘要，不下载/不缓存整库；NCBI 网页的 public domain 不覆盖库内第三方贡献数据的逐条许可。';

// ── 工具 1：提交比对 ────────────────────────────────────────────────────

const submitTool: ToolDefinition = {
  name: 'ncbiblast_submit',
  description:
    '提交一次 NCBI BLAST 序列相似性比对（blastn/blastp/blastx/tblastn/tblastx），返回 RID 与预计等待秒数（RTOE）。'
    + '查询级：一次只提交一条 FASTA / accession / 纯序列（≤1000 残基），不批量、不下载数据库。'
    + '默认 database=core_nt、taxid=33090（Viridiplantae，只搜植物）；taxid=0 取消物种过滤。'
    + '**这是异步任务**：本工具不等结果；至少等 60 秒后调用 ncbiblast_status 查状态，READY 后再用 ncbiblast_results 取结果。'
    + 'NCBI 规定请求间隔 ≥10 秒、同一 RID 轮询 ≥60 秒，100 次/24 小时会进慢队列或被封。',
  parameters: {
    type: 'object',
    properties: {
      program: {
        type: 'string',
        enum: [...PROGRAM_NAMES],
        default: 'blastn',
        description: 'BLAST 程序：blastn（核酸 vs 核酸）/ blastp（蛋白 vs 蛋白）/ blastx / tblastn / tblastx',
      },
      database: {
        type: 'string',
        enum: [...ALL_DATABASES],
        description: 'BLAST 库（默认 blastn→core_nt、blastp/blastx→nr）。须与 program 的库类型匹配；'
          + '植物覆盖取决于库内实际收录，不按库规模声称覆盖全部植物',
      },
      query: {
        type: 'string',
        description: '单条 FASTA（一个 > 头）、accession（如 NM_112764.4）或纯序列；≤1000 残基',
      },
      taxid: {
        type: 'integer',
        minimum: 0,
        maximum: MAX_TAXID,
        default: PLANT_TAXID,
        description: `物种过滤 taxid（默认 ${PLANT_TAXID}=Viridiplantae 绿色植物；0=不过滤）。常用：拟南芥 3702 / 水稻 4530 / 小麦 4565 / 玉米 4577`,
      },
      evalue: {
        type: 'number',
        default: DEFAULT_EVALUE,
        description: '期望值阈值 EXPECT（默认 10，越大越宽松）',
      },
      hitlist_size: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_HITS,
        default: DEFAULT_HITS,
        description: `保留的数据库序列数 HITLIST_SIZE（1–${MAX_HITS}，默认 ${DEFAULT_HITS}）`,
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['program', 'database', 'query', 'taxid', 'evalue', 'hitlist_size']);
    const program = parseProgram(args.program);
    const database = parseDatabase(args.database, program);
    const query = normalizeQuery(requireString(args, 'query', 1200));
    const taxid = parseTaxid(args.taxid);
    const evalue = parseEvalue(args.evalue);
    const hitlist = parseHitlist(args.hitlist_size, 'hitlist_size', DEFAULT_HITS);

    const params: Record<string, string> = {
      CMD: 'Put',
      PROGRAM: program,
      DATABASE: database,
      QUERY: query.value,
      HITLIST_SIZE: String(hitlist),
      EXPECT: String(evalue),
      FORMAT_TYPE: 'Text',
    };
    if (taxid > 0) params.ENTREZ_QUERY = `txid${taxid}[ORGN]`;
    const url = buildUrl(params);
    const { prepared, res } = await getText(ctx, url);
    const receipt = readSubmitReceipt(res.data, prepared.url);

    const scope = taxid > 0 ? `植物过滤 txid${taxid}[ORGN]` : '未做物种过滤（taxid=0，全库）';
    const wait = receipt.rtoe === undefined ? '上游未给 RTOE' : `RTOE=${receipt.rtoe} 秒`;
    const body = [
      `NCBI BLAST 已提交：${program} vs ${database}｜${scope}`,
      `RID：${receipt.rid}｜预计等待：${wait}｜查询：${query.kind === 'accession' ? `accession ${query.value}` : `${query.residues} 残基`}`,
      '下一步：**至少 60 秒后**调用 ncbiblast_status 查这个 RID，READY 后再调用 ncbiblast_results 取结果。',
      RATE_NOTE,
      '说明：RID 的结果只保留有限时间，过期后上游返回 Status=UNKNOWN（不是「没有命中」）。',
    ].join('\n');

    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        rid: receipt.rid,
        rtoe: receipt.rtoe ?? null,
        program,
        database,
        taxid,
        entrez_query: taxid > 0 ? `txid${taxid}[ORGN]` : null,
        query_kind: query.kind,
        query_residues: query.residues === '' ? null : Number(query.residues),
        hitlist_size: hitlist,
        evalue,
      },
      extra: `source: NCBI BLAST｜相似性命中≠直系同源判定｜不下载整库｜${RATE_NOTE}${LICENSE_NOTE}`,
    });
  },
};

// ── 工具 2：查状态 ──────────────────────────────────────────────────────

const statusTool: ToolDefinition = {
  name: 'ncbiblast_status',
  description:
    '查询一个 NCBI BLAST RID 的状态（READY 已完成 / WAITING 排队或运行中 / UNKNOWN 不认识该 RID）。'
    + '返回 Status 与 ThereAreHits（READY 时）或 RTOE（WAITING 且上游给出时）。'
    + '**一次调用只查一次，不自动轮询**；NCBI 要求同一 RID 间隔 ≥60 秒、对服务器请求间隔 ≥10 秒。'
    + 'UNKNOWN 表示结果可能已过期或 RID 写错，不是「没有命中」。完成之后用 ncbiblast_results 取结果。',
  parameters: {
    type: 'object',
    properties: {
      rid: { type: 'string', description: 'ncbiblast_submit 返回的 RID，如 G9SNMXRK016' },
    },
    required: ['rid'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['rid']);
    const rid = requireRid(args);
    const url = buildUrl({ CMD: 'Get', FORMAT_OBJECT: 'SearchInfo', RID: rid });
    const { prepared, res } = await getText(ctx, url);
    const view = readStatus(res.data, prepared.url);

    if (view.status === 'FAILED') {
      throw new UpstreamError('BLAST 搜索在 upstream 标记为 FAILED；本次没有可比对结果', {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        dataState: 'UPSTREAM_UNREACHABLE',
      });
    }

    if (view.status === 'UNKNOWN') {
      const body = [
        `NCBI BLAST 状态：RID ${rid}｜Status=UNKNOWN（上游不认识这个 RID）`,
        '这表示本次取不到该 RID 的结果（可能已过期或 RID 写错），**不是「没有命中」**；不写「该序列不存在」。',
        '若刚提交，请核对 RID；结果只保留有限时间，过期后需重新提交比对。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'AMBIGUOUS_NO_DATA', 'Status=UNKNOWN：RID 过期/写错；不等于没有命中'),
        prepared,
        sourceId: manifest.id,
        raw: { rid, status: view.status, there_are_hits: null, rtoe: null },
        extra: `source: NCBI BLAST｜RID 结果过期≠没有命中｜${RATE_NOTE}`,
      });
    }

    const hitsLine = view.thereAreHits === undefined
      ? '上游未给 ThereAreHits'
      : `ThereAreHits=${view.thereAreHits ? 'yes（有显著命中）' : 'no（无显著命中）'}`;
    const next = view.status === 'READY'
      ? '下一步：调用 ncbiblast_results 取命中表。'
      : `下一步：**至少 60 秒后**再查一次${view.rtoe === undefined ? '' : `（上次 RTOE=${view.rtoe} 秒）`}，不要连续轮询。`;
    const body = [
      `NCBI BLAST 状态：RID ${rid}｜Status=${view.status}${view.status === 'READY' ? '（已完成）' : '（排队/运行中）'}`,
      hitsLine,
      next,
      RATE_NOTE,
    ].join('\n');

    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        rid,
        status: view.status,
        there_are_hits: view.thereAreHits ?? null,
        rtoe: view.rtoe ?? null,
      },
      extra: `source: NCBI BLAST｜${RATE_NOTE}`,
    });
  },
};

// ── 工具 3：取结果 ──────────────────────────────────────────────────────

const resultsTool: ToolDefinition = {
  name: 'ncbiblast_results',
  description:
    '取一个已完成的 NCBI BLAST RID 的比对结果：命中序列 accession、描述、bitscore、E 值、一致性%，'
    + '以及 BLAST 程序版本与数据库规模。READY 后才调用；WAITING 时只回状态、不伪造空结果。'
    + '**结果只回比对摘要，不返回受试序列、不下载数据库**；相似性命中不是直系/旁系同源判定，E 值与一致性原样来自上游。'
    + '同一 RID 的查询间隔必须 ≥60 秒；READY 且 0 命中时工具写「本次 0 条显著命中」，不写「不存在」。',
  parameters: {
    type: 'object',
    properties: {
      rid: { type: 'string', description: 'ncbiblast_submit 返回的 RID，如 G9SNMXRK016' },
      max_hits: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_HITS,
        default: DEFAULT_HITS,
        description: `本次最多返回多少条命中（1–${MAX_HITS}，默认 ${DEFAULT_HITS}）`,
      },
    },
    required: ['rid'],
    additionalProperties: false,
  },
  async run(args, ctx) {
    assertKnownArgs(args, ['rid', 'max_hits']);
    const rid = requireRid(args);
    const maxHits = parseHitlist(args.max_hits, 'max_hits', DEFAULT_HITS);
    const url = buildUrl({
      CMD: 'Get',
      RID: rid,
      FORMAT_TYPE: 'Text',
      DESCRIPTIONS: String(maxHits),
      ALIGNMENTS: '1',
    });
    const { prepared, res } = await getText(ctx, url, { timeoutMs: 60_000, maxTotalMs: 90_000 });
    const view = readStatus(res.data, prepared.url);

    if (view.status === 'FAILED') {
      throw new UpstreamError('BLAST 搜索在 upstream 标记为 FAILED；本次没有可比对结果', {
        url: prepared.url,
        request: prepared.request,
        status: res.status,
        dataState: 'UPSTREAM_UNREACHABLE',
      });
    }

    if (view.status !== 'READY') {
      const body = [
        `NCBI BLAST 结果：RID ${rid}｜Status=${view.status}（尚未完成）`,
        '本次**没有取到命中表**，也没有把「未完成」写成「0 命中」。',
        `下一步：${view.rtoe === undefined ? '' : `上次 RTOE=${view.rtoe} 秒，`}至少等 60 秒后再查；不要连续轮询。`,
        RATE_NOTE,
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(
          res,
          view.status === 'UNKNOWN' ? 'AMBIGUOUS_NO_DATA' : 'DATA',
          view.status === 'UNKNOWN'
            ? 'Status=UNKNOWN：RID 过期/写错；不等于没有命中'
            : 'Status 非 READY：本次未取到结果，不能当作 0 命中',
        ),
        prepared,
        sourceId: manifest.id,
        raw: { rid, status: view.status, returned: 0, hits: [] },
        extra: `source: NCBI BLAST｜未完成≠0 命中｜${RATE_NOTE}`,
      });
    }

    const report = readReport(res.data, prepared.url);
    const base = [
      `NCBI BLAST 结果：RID ${rid}｜Status=READY`,
      `${report.program ?? '程序版本未给'}｜数据库：${report.database ?? '未给'}`
        + `${report.databaseStats ? `（${report.databaseStats}）` : ''}`,
    ].join('\n');

    if (report.noHits || report.hits.length === 0) {
      const body = [
        base,
        '上游明确返回 No hits found：**本次比对 0 条显著命中**。',
        '这只说明本次查询在所选库与过滤条件下没有显著相似；不能外推成「该序列/基因不存在」或「该物种没有同源物」。',
        '相似性命中不是直系/旁系同源判定；E 值与一致性原样来自上游。',
      ].join('\n');
      return finishResult({
        body,
        res: evidenceWith(res, 'NO_DATA_SENTINEL', '上游明确返回 No hits found：本次 0 条显著命中，不是「不存在」'),
        prepared,
        sourceId: manifest.id,
        raw: {
          rid,
          program: report.program ?? null,
          database: report.database ?? null,
          database_stats: report.databaseStats ?? null,
          no_hits: true,
          returned: 0,
          hits: [],
        },
        extra: `source: NCBI BLAST｜0 命中仅限本次查询｜相似性≠同源判定｜不下载整库`,
      });
    }

    const tableHeader = '| # | 序列 | 描述 | bits | E 值 | 一致性 |\n| --- | --- | --- | --- | --- | --- |';
    const rows = report.hits.map((hit, index) => `| ${index + 1} | ${tableCell(hit.accession, 26)} |`
      + ` ${tableCell(hit.description, 46)} | ${hit.bitscore} | ${tableCell(hit.evalue, 12)} | ${hit.identity}% |`);
    const body = fitBody(
      `${base}\n命中 ${report.hits.length} 条（本次请求 DESCRIPTIONS=${maxHits}；相似性命中不是同源判定）`,
      [tableHeader, ...rows],
      base,
    );

    return finishResult({
      body,
      res,
      prepared,
      sourceId: manifest.id,
      raw: {
        rid,
        program: report.program ?? null,
        database: report.database ?? null,
        database_stats: report.databaseStats ?? null,
        no_hits: false,
        returned: report.hits.length,
        hits: report.hits,
      },
      extra: `source: NCBI BLAST｜相似性命中≠同源判定｜E 值/一致性原样来自上游｜不下载整库`,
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

export const tools: ToolDefinition[] = [checked(submitTool), checked(statusTool), checked(resultsTool)];
