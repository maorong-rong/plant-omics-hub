/**
 * AlphaFold DB 三个出口：模型元数据 / 逐残基 pLDDT 分段 / 结构文件落盘。
 *
 * 上游事实（2026-11-23 本机匿名实测，证据见 fixtures/README.md 与 runs/alphafold/）：
 *   - API 按 UniProt accession 或模型 ID（`AF-<accession>-F<n>`）返回**数组**；单条记录含
 *     `latestVersion`、`sequenceStart/sequenceEnd`、`globalMetricValue`、四个 pLDDT 分数段占比、
 *     PDB/mmCIF/bcif/PAE/MSA/confidence 文件 URL。
 *   - 合法格式但未收录：404 + 正文 `{}`（不是 200 空数组）；非法格式：400 +
 *     `{"error":"Invalid identifier format…"}`。
 *   - 逐残基 pLDDT 文件：`{"residueNumber":[…],"confidenceScore":[…]}`，JSON 正文但
 *     content-type 是 `application/octet-stream`。
 *   - 文件主机不带 UA 会 403；本仓统一走 core/http（固定 UA）。
 *
 * 口径（写死在工具描述与本文件）：
 *   预测结构 ≠ 实验结构；pLDDT 是模型置信度，不是结构正确性；
 *   fragment 不是全长；没有 UniProt 条目 ≠ 无结构；isoform 未实测可用（只取 canonical）。
 */

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { InvalidArgumentError, PlantOmicsError, UpstreamError, UpstreamShapeError } from '../../core/errors.js';
import { renderTable, utf8Bytes } from '../../core/format.js';
import { fetchPrepared, finishResult, prepareRequest } from '../../core/request.js';
import type { HttpResult, JsonSchema, ToolContext, ToolDefinition } from '../../core/types.js';
import { manifest } from './manifest.js';

type Obj = Record<string, unknown>;

const API_BASE = manifest.apiBase;
const TOOL_VERSION = '1.0.0';

/** 单文件默认上限 100 MB（硬上限，`max_bytes` 只能调小）。 */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/** 与 uniprot 源同一套严格 accession 形态；基因名/isoform 在本地就挡掉。 */
const ACCESSION_PATTERN = /^(?:[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2})$/;
const MODEL_ID_PATTERN = /^AF-([A-Z0-9]+)-F([1-9][0-9]*)$/;

/** pLDDT 分层：Jumper et al. 2021（Nature 596:583–589）常用口径；半开区间让 90/70/50 确定。 */
const PLDDT_BANDS = [
  { label: '很高', min: 90, max: Number.POSITIVE_INFINITY },
  { label: '可', min: 70, max: 90 },
  { label: '低', min: 50, max: 70 },
  { label: '很低', min: Number.NEGATIVE_INFINITY, max: 50 },
] as const;

const LICENSE_NOTE = '许可 CC BY 4.0（AlphaFold DB / Google DeepMind / EMBL-EBI）；需署名并保留模型版本';

function assertKnownArgs(args: Obj, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new InvalidArgumentError(
      `未知参数：${unknown.join(', ')}。本工具接受的参数：${allowed.join(', ')}（尚未联网）`,
    );
  }
}

function requireString(args: Obj, key: string, max = 120): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidArgumentError(`参数 ${key} 必须是非空字符串（尚未联网）`);
  }
  const text = value.trim();
  if ([...text].length > max) throw new InvalidArgumentError(`参数 ${key} 超过 ${max} 字符（尚未联网）`);
  return text;
}

function optionalInteger(args: Obj, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidArgumentError(`参数 ${key} 必须是 ${min}–${max} 的整数（尚未联网）`);
  }
  return value;
}

function optionalBoolean(args: Obj, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new InvalidArgumentError(`参数 ${key} 必须是布尔值（尚未联网）`);
  return value;
}

/** 输入标识符的本地解析结果；`modelId` 存在时 `fragment` 也一定存在。 */
interface Identifier {
  readonly input: string;
  readonly accession: string;
  readonly modelId?: string;
  readonly fragment?: string;
}

/**
 * 只接受 UniProt accession 或 AlphaFold 模型 ID。
 *
 * 不接受的形态都在本地挡掉并说明原因：基因名、isoform 后缀、其它数据库 ID。
 * 这样不会把「本地参数错」伪装成「上游查无」。
 */
export function normalizeIdentifier(value: unknown): Identifier {
  if (typeof value !== 'string') throw new InvalidArgumentError('accession 必须是字符串（尚未联网）');
  const input = value.trim();
  if (input === '') throw new InvalidArgumentError('accession 不能为空（尚未联网）');
  if ([...input].length > 40) throw new InvalidArgumentError('accession 过长（尚未联网）');

  const model = MODEL_ID_PATTERN.exec(input.toUpperCase());
  if (model) {
    const accession = model[1] as string;
    if (!ACCESSION_PATTERN.test(accession)) {
      throw new InvalidArgumentError(
        `模型 ID「${input}」里的 ${accession} 不是 UniProt accession 形态（尚未联网）`,
      );
    }
    return { input, accession, modelId: `AF-${accession}-F${model[2]}`, fragment: `F${model[2]}` };
  }

  const upper = input.toUpperCase();
  if (/^[A-Z0-9]+-[0-9]+$/.test(upper) && ACCESSION_PATTERN.test(upper.split('-')[0] as string)) {
    throw new InvalidArgumentError(
      `isoform「${input}」未实测可用：P46290-2 于 2026-11-23 实测返回 404 + {}；`
        + '本仓只取 canonical UniProt accession（尚未联网）',
    );
  }
  if (!ACCESSION_PATTERN.test(upper)) {
    throw new InvalidArgumentError(
      `「${input}」不是 UniProt accession（形如 P17839 / A0A0P0UX28）或 AlphaFold 模型 ID（AF-P17839-F1）。`
        + '基因名（如 AT1G65480）不是 accession；先用 uniprot_search_proteins 换成 accession（尚未联网）',
    );
  }
  return { input, accession: upper };
}

// ── 模型元数据 ──────────────────────────────────────────────────────────

interface ModelRecord {
  readonly raw: Obj;
  readonly modelEntityId: string;
  readonly accession: string;
  readonly fragment: string;
  readonly latestVersion: number;
  /** 上游 `allVersions`（历史模型版本）；缺失时只在正文写当前版本。 */
  readonly allVersions?: readonly number[];
  readonly sequenceStart: number;
  readonly sequenceEnd: number;
  readonly globalMetricValue: number;
  readonly organism: string;
  readonly gene?: string;
  readonly uniprotId?: string;
  readonly description?: string;
  readonly pdbUrl: string;
  readonly cifUrl: string;
  readonly plddtUrl: string;
  readonly fractions?: Readonly<Record<'veryHigh' | 'confident' | 'low' | 'veryLow', number>>;
  readonly reviewed?: boolean;
  readonly referenceProteome?: boolean;
  readonly modelCreatedDate?: string;
}

function obj(value: unknown, url: string, what: string): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new UpstreamShapeError(`${what}不是对象`, { url });
  }
  return value as Obj;
}

function numField(record: Obj, key: string, url: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UpstreamShapeError(`模型元数据字段 ${key} 不是有限数字，结构可能已漂移`, { url });
  }
  return value;
}

function strField(record: Obj, key: string, url: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UpstreamShapeError(`模型元数据字段 ${key} 缺失/为空，结构可能已漂移`, { url });
  }
  return value.trim();
}

function optNumber(record: Obj, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseModel(value: unknown, url: string): ModelRecord {
  const record = obj(value, url, '模型记录');
  const modelEntityId = strField(record, 'modelEntityId', url);
  const frag = /-F([1-9][0-9]*)$/.exec(modelEntityId);
  if (!frag) throw new UpstreamShapeError(`modelEntityId「${modelEntityId}」没有 -F<n> 后缀`, { url });
  const fractionKeys = {
    veryHigh: 'fractionPlddtVeryHigh',
    confident: 'fractionPlddtConfident',
    low: 'fractionPlddtLow',
    veryLow: 'fractionPlddtVeryLow',
  } as const;
  const fractions: Record<string, number> = {};
  for (const [key, field] of Object.entries(fractionKeys)) {
    const value = optNumber(record, field);
    if (value !== undefined) fractions[key] = value;
  }
  return {
    raw: record,
    modelEntityId,
    accession: strField(record, 'uniprotAccession', url).toUpperCase(),
    fragment: `F${frag[1]}`,
    latestVersion: numField(record, 'latestVersion', url),
    ...(Array.isArray(record.allVersions)
      ? {
        allVersions: (record.allVersions as unknown[])
          .filter((value): value is number => typeof value === 'number' && Number.isInteger(value)),
      }
      : {}),
    sequenceStart: numField(record, 'sequenceStart', url),
    sequenceEnd: numField(record, 'sequenceEnd', url),
    globalMetricValue: numField(record, 'globalMetricValue', url),
    organism: strField(record, 'organismScientificName', url),
    ...(typeof record.gene === 'string' && record.gene.trim() ? { gene: record.gene.trim() } : {}),
    ...(typeof record.uniprotId === 'string' && record.uniprotId.trim() ? { uniprotId: record.uniprotId.trim() } : {}),
    ...(typeof record.uniprotDescription === 'string' && record.uniprotDescription.trim()
      ? { description: record.uniprotDescription.trim() }
      : {}),
    pdbUrl: strField(record, 'pdbUrl', url),
    cifUrl: strField(record, 'cifUrl', url),
    plddtUrl: strField(record, 'plddtDocUrl', url),
    ...(Object.keys(fractions).length === 4
      ? { fractions: fractions as unknown as ModelRecord['fractions'] }
      : {}),
    ...(typeof record.isReviewed === 'boolean' ? { reviewed: record.isReviewed } : {}),
    ...(typeof record.isReferenceProteome === 'boolean' ? { referenceProteome: record.isReferenceProteome } : {}),
    ...(typeof record.modelCreatedDate === 'string' ? { modelCreatedDate: record.modelCreatedDate } : {}),
  };
}

/** 只允许从 AlphaFold 官方主机取文件，避免把上游给的任意 URL 当下载地址。 */
function assertAlphaFoldUrl(raw: string, url: string, what: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UpstreamShapeError(`${what} 不是合法 URL：「${raw.slice(0, 80)}」`, { url });
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'alphafold.ebi.ac.uk' || !parsed.pathname.startsWith('/files/')) {
    throw new UpstreamShapeError(`${what} 不在 AlphaFold 官方文件主机/路径下，拒绝下载：「${parsed.href.slice(0, 120)}」`, { url });
  }
  return parsed.href;
}

interface PredictionFetch {
  readonly records: readonly ModelRecord[];
  readonly res: HttpResult;
  readonly prepared: ReturnType<typeof prepareRequest>;
}

async function fetchPredictions(ctx: ToolContext, identifier: Identifier): Promise<PredictionFetch> {
  const url = `${API_BASE}/prediction/${encodeURIComponent(identifier.modelId ?? identifier.accession)}`;
  const prepared = prepareRequest({ url, sourceName: manifest.displayName });
  let res: HttpResult;
  try {
    res = await fetchPrepared(ctx, prepared, { timeoutMs: 30_000, retries: 1 });
  } catch (error) {
    if (error instanceof UpstreamError && error.meta.status === 404 && error.meta.dataState === 'NO_DATA_CONFIRMED') {
      throw new UpstreamError(
        `AlphaFold DB 没有「${identifier.input}」的预测模型：上游 404 + 空对象 {}（已实测的 not-found 语义）。`
          + '合法格式但未收录并不等于“该蛋白没有结构”；请确认是 canonical UniProt accession，'
          + '不是基因名、isoform 或其它数据库 ID。',
        { ...error.meta, url: prepared.url, request: prepared.request },
      );
    }
    throw error;
  }
  if (!Array.isArray(res.data)) {
    throw new UpstreamShapeError('AlphaFold 预测接口应返回数组', {
      url: prepared.url, status: res.status, request: prepared.request,
    });
  }
  if (res.data.length === 0) {
    throw new UpstreamError('AlphaFold 预测接口返回 200 + 空数组：同形态也可能由上游改版/参数问题产生，不能据此判定“没有预测”', {
      url: prepared.url, status: res.status, request: prepared.request, dataState: 'AMBIGUOUS_NO_DATA',
    });
  }
  return { records: res.data.map((item) => parseModel(item, prepared.url)), res, prepared };
}

function selectRecord(records: readonly ModelRecord[], fragment: string | undefined, what: string): ModelRecord {
  if (records.length === 1) {
    const only = records[0] as ModelRecord;
    if (fragment && fragment !== only.fragment) {
      throw new InvalidArgumentError(
        `${what}只有 1 条模型（${only.fragment}），不能指定 fragment=${fragment}（尚未联网）`,
      );
    }
    return only;
  }
  if (!fragment) {
    throw new InvalidArgumentError(
      `上游对 ${what} 返回 ${records.length} 个 fragment（${records.map((r) => r.fragment).join('、')}）；`
        + '请用 fragment 参数指定一个，本仓不把单个 fragment 当全长（尚未联网）',
    );
  }
  const hit = records.find((record) => record.fragment === fragment);
  if (!hit) {
    throw new InvalidArgumentError(
      `fragment「${fragment}」不在上游返回的 ${records.length} 条里（${records.map((r) => r.fragment).join('、')}）（尚未联网）`,
    );
  }
  return hit;
}

function pct(value: number | undefined): string {
  return value === undefined ? '未给' : `${(value * 100).toFixed(1)}%`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isSingleFragment(records: readonly ModelRecord[]): boolean {
  return records.length === 1;
}

/** 模型元数据正文：短、可读、带口径；fragment 多条时给有界表。 */
function renderModel(records: readonly ModelRecord[]): string {
  const first = records[0] as ModelRecord;
  const protein = [first.gene, first.uniprotId, first.description].filter(Boolean).join(' / ') || '未给';
  const reviewed = first.reviewed === true ? '已审' : first.reviewed === false ? '未审' : '未给';
  const refProteome = first.referenceProteome === true ? '，参考蛋白质组' : '';
  const lines: string[] = [];
  lines.push(`AlphaFold DB：${first.modelEntityId} · ${first.accession} · ${protein}`);
  lines.push(`物种：${first.organism}｜UniProt ${reviewed}${refProteome}`);
  if (isSingleFragment(records)) {
    const versions = first.allVersions && first.allVersions.length > 0
      ? `（历史 ${first.allVersions.join(',')}）`
      : '';
    lines.push(
      `覆盖：${first.sequenceStart}–${first.sequenceEnd} aa（单条 ${first.fragment}，无 fragment 拆分）`
        + `｜模型 v${first.latestVersion}${versions}｜平均 pLDDT ${first.globalMetricValue}`,
    );
  } else {
    lines.push(`覆盖：上游返回 ${records.length} 个 fragment（不是全长；每条只覆盖自己的残基区间）`);
    lines.push(renderTable(
      ['fragment', '残基区间', '平均 pLDDT', '模型版本'],
      records.slice(0, 8).map((record) => [
        record.fragment,
        `${record.sequenceStart}–${record.sequenceEnd}`,
        record.globalMetricValue,
        `v${record.latestVersion}`,
      ]),
      { maxRows: 8, maxCell: 40 },
    ));
    if (records.length > 8) lines.push(`（只列前 8 个 fragment，共 ${records.length} 个）`);
  }
  if (first.fractions) {
    lines.push(
      `pLDDT 占比：很高 ${pct(first.fractions.veryHigh)}｜可 ${pct(first.fractions.confident)}`
        + `｜低 ${pct(first.fractions.low)}｜很低 ${pct(first.fractions.veryLow)}`,
    );
  }
  lines.push(`PDB：${first.pdbUrl}`);
  lines.push(`mmCIF：${first.cifUrl}`);
  lines.push(`逐残基 pLDDT：${first.plddtUrl}`);
  lines.push('口径：这是 AlphaFold 计算预测模型，不是 PDB 实验解析结构；pLDDT 是模型置信度，不是结构正确性。');
  return lines.join('\n');
}

// ── 逐残基 pLDDT ────────────────────────────────────────────────────────

interface ConfidenceSeries {
  readonly residues: readonly number[];
  readonly scores: readonly number[];
}

function parseConfidence(payload: unknown, url: string): ConfidenceSeries {
  const root = obj(payload, url, 'pLDDT 文件');
  const residues = root.residueNumber;
  const scores = root.confidenceScore;
  if (!Array.isArray(residues) || !Array.isArray(scores)) {
    throw new UpstreamShapeError('pLDDT 文件缺少 residueNumber/confidenceScore 数组', { url });
  }
  if (residues.length === 0 || residues.length !== scores.length) {
    throw new UpstreamShapeError(
      `pLDDT 文件数组长度异常（residueNumber=${residues.length}，confidenceScore=${scores.length}）`,
      { url },
    );
  }
  for (let i = 0; i < residues.length; i += 1) {
    if (typeof residues[i] !== 'number' || !Number.isInteger(residues[i])) {
      throw new UpstreamShapeError(`pLDDT 文件 residueNumber[${i}] 不是整数`, { url });
    }
    const score = scores[i];
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) {
      throw new UpstreamShapeError(`pLDDT 文件 confidenceScore[${i}] 不在 0–100`, { url });
    }
  }
  return { residues: residues as number[], scores: scores as number[] };
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function bandOf(score: number): (typeof PLDDT_BANDS)[number] {
  return PLDDT_BANDS.find((band) => score >= band.min && score < band.max) ?? PLDDT_BANDS[3];
}

interface WindowStat {
  readonly start: number;
  readonly end: number;
  readonly mean: number;
  readonly min: number;
}

function windowsOf(residues: readonly number[], scores: readonly number[], size: number): WindowStat[] {
  const out: WindowStat[] = [];
  for (let i = 0; i < residues.length; i += size) {
    const chunkScores = scores.slice(i, i + size);
    out.push({
      start: residues[i] as number,
      end: residues[Math.min(i + size, residues.length) - 1] as number,
      mean: round2(mean(chunkScores)),
      min: round2(Math.min(...chunkScores)),
    });
  }
  return out;
}

interface Run {
  readonly start: number;
  readonly end: number;
}

/** 连续残基号 & 同低于阈值才算一段；残基号断档就断开（fragment/裁剪边界）。 */
function runsBelow(residues: readonly number[], scores: readonly number[], threshold: number): Run[] {
  const runs: Run[] = [];
  let start: number | undefined;
  let previous: number | undefined;
  for (let i = 0; i < residues.length; i += 1) {
    const residue = residues[i] as number;
    const low = (scores[i] as number) < threshold;
    if (low && start === undefined) start = residue;
    if (low && start !== undefined && previous !== undefined && residue !== previous + 1) {
      runs.push({ start, end: previous });
      start = residue;
    }
    if (!low && start !== undefined) {
      runs.push({ start, end: previous as number });
      start = undefined;
    }
    previous = residue;
  }
  if (start !== undefined) runs.push({ start, end: previous as number });
  return runs;
}

function renderRun(run: Run): string {
  return run.start === run.end ? `${run.start}` : `${run.start}–${run.end}`;
}

// ── 结构文件落盘 ────────────────────────────────────────────────────────

interface FileStamp {
  schemaVersion: 1;
  source: 'alphafold';
  toolVersion: string;
  accession: string;
  modelEntityId: string;
  format: 'pdb' | 'mmcif';
  modelVersion: number;
  upstream: { url: string; status: number; contentType?: string };
  request: string;
  requestedAt: string;
  retrievedAt: string;
  bodyBytes: number;
  bodySha256: string;
  license: string;
  local: { directory: string; file: string; manifest: string };
}

export interface AlphaFoldToolOptions {
  cacheRoot?: string;
  now?: () => number;
}

function cacheRoot(override?: string): string {
  if (override) return override;
  const configured = process.env.PLANTOMICS_CACHE_DIR?.trim();
  const base = configured || path.join(process.env.XDG_CACHE_HOME?.trim() || path.join(homedir(), '.cache'), 'plantomics');
  return path.join(base, 'alphafold');
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });
  return hash.digest('hex');
}

function readStamp(file: string): FileStamp | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as FileStamp;
    return parsed && parsed.schemaVersion === 1 && parsed.source === 'alphafold' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function assertStructureText(text: string, format: 'pdb' | 'mmcif', url: string, request: string): void {
  if (text.trim() === '') {
    throw new UpstreamError('结构文件正文为空（0 字节或只有空白）；同形态也可能由上游限流/改版产生', {
      url, request, status: 200,
    });
  }
  if (text.trimStart().startsWith('<')) {
    throw new UpstreamError('结构文件端点返回 HTML 而不是 PDB/mmCIF；未落盘', {
      url, request, status: 200, contentType: 'text/html',
    });
  }
  const head = text.slice(0, 2_000);
  const looksPdb = /^(?:HEADER|ATOM|MODEL|REMARK|TITLE)/m.test(head);
  const looksCif = /^data_[A-Za-z0-9_-]+/m.test(head);
  if (format === 'pdb' && !looksPdb) {
    throw new UpstreamShapeError('PDB 文件开头没有 HEADER/ATOM/MODEL/REMARK/TITLE，可能不是 PDB 文本', { url, request });
  }
  if (format === 'mmcif' && !looksCif) {
    throw new UpstreamShapeError('mmCIF 文件开头没有 data_ 块，可能不是 mmCIF 文本', { url, request });
  }
}

// ── 工具工厂 ────────────────────────────────────────────────────────────

export function createAlphaFoldTools(options: AlphaFoldToolOptions = {}): ToolDefinition[] {
  const now = options.now ?? (() => Date.now());
  const filesRoot = cacheRoot(options.cacheRoot);

  const model: ToolDefinition = {
    name: 'alphafold_model',
    description:
      '按 UniProt accession（或 AlphaFold 模型 ID AF-<accession>-F<n>）取 AlphaFold DB 的**预测**模型元数据：'
      + '模型版本（latestVersion/allVersions）、覆盖的残基区间、平均 pLDDT、四个 pLDDT 分数段占比、'
      + 'PDB/mmCIF/逐残基 pLDDT 文件 URL。'
      + '本仓实测拟南芥/水稻/小麦/玉米有预测；没有 UniProt accession 的基因查不到，不据此说“该蛋白无结构”。'
      + '**这是计算预测，不是实验解析结构**；不返回 PDB ID/分辨率，也不做序列检索、结构比对、叠合或功能推断。'
      + '多 fragment 时逐条列出覆盖区间（不把单条当全长）。文件请用 alphafold_file，pLDDT 分段用 alphafold_confidence。',
    parameters: {
      type: 'object',
      properties: {
        accession: {
          type: 'string',
          description: 'UniProt accession（如 P17839）或 AlphaFold 模型 ID（如 AF-P17839-F1）；不接受基因名/isoform',
        },
      },
      required: ['accession'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['accession']);
      const identifier = normalizeIdentifier(args.accession);
      const { records, res, prepared } = await fetchPredictions(ctx, identifier);
      const first = records[0] as ModelRecord;
      return finishResult({
        body: renderModel(records),
        res,
        prepared,
        sourceId: manifest.id,
        raw: {
          accession: first.accession,
          model_id: first.modelEntityId,
          fragments: records.map((record) => ({
            fragment: record.fragment,
            start: record.sequenceStart,
            end: record.sequenceEnd,
            version: record.latestVersion,
            mean_plddt: record.globalMetricValue,
          })),
          pdb_url: first.pdbUrl,
          cif_url: first.cifUrl,
          plddt_url: first.plddtUrl,
        },
        extra: `模型 v${first.latestVersion}｜${LICENSE_NOTE}｜引用 Fleming et al. 2025 / Jumper et al. 2021`,
      });
    },
  };

  const confidence: ToolDefinition = {
    name: 'alphafold_confidence',
    description:
      '取 AlphaFold 模型逐残基 pLDDT 并做**分段统计**：整体均值/最小/最大、四档 pLDDT 占比、'
      + '按 window（默认 50 残基）聚合后平均 pLDDT 最低的窗口、以及连续低于 70/50 的残基区段。'
      + '可选 start/end 只看一个残基区间；多 fragment 时必须用 fragment 指定（如 F1）。'
      + 'pLDDT 是**模型置信度**，不是结构正确性：<50 只说明模型对该区段不自信，不等于该区段一定错。'
      + '分层按 Jumper et al. 2021（>90 很高 / 70–90 可 / 50–70 低 / <50 很低；本仓用半开区间）。'
      + '不做结构域自动切分、不做结构叠合或 RMSD/TM-score；这是预测模型，不是实验结构。',
    parameters: {
      type: 'object',
      properties: {
        accession: { type: 'string', description: 'UniProt accession 或 AlphaFold 模型 ID' },
        window: { type: 'integer', minimum: 10, maximum: 500, default: 50, description: '窗口大小（残基），默认 50' },
        start: { type: 'integer', minimum: 1, description: '可选起始残基（1 起）；与 end 一起限定区间' },
        end: { type: 'integer', minimum: 1, description: '可选结束残基（含）；不填则到记录末端' },
        fragment: { type: 'string', description: '多 fragment 时指定，如 F1；单条记录可省略' },
      },
      required: ['accession'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['accession', 'window', 'start', 'end', 'fragment']);
      const identifier = normalizeIdentifier(args.accession);
      const windowSize = optionalInteger(args, 'window', 10, 500) ?? 50;
      const startArg = optionalInteger(args, 'start', 1, 1_000_000);
      const endArg = optionalInteger(args, 'end', 1, 1_000_000);
      if (startArg !== undefined && endArg !== undefined && startArg > endArg) {
        throw new InvalidArgumentError(`start=${startArg} 大于 end=${endArg}（尚未联网）`);
      }
      const fragmentArg = args.fragment === undefined
        ? identifier.fragment
        : requireString(args, 'fragment', 20).toUpperCase().replace(/^([0-9]+)$/, 'F$1');
      if (fragmentArg !== undefined && !/^F[1-9][0-9]*$/.test(fragmentArg)) {
        throw new InvalidArgumentError('fragment 形如 F1（或数字 1）（尚未联网）');
      }

      const { records, prepared: metaPrepared } = await fetchPredictions(ctx, identifier);
      const record = selectRecord(records, fragmentArg, identifier.input);

      const start = startArg ?? record.sequenceStart;
      const end = endArg ?? record.sequenceEnd;
      if (start < record.sequenceStart || end > record.sequenceEnd) {
        throw new InvalidArgumentError(
          `请求区间 ${start}–${end} 超出该模型覆盖 ${record.sequenceStart}–${record.sequenceEnd}（尚未联网）`,
        );
      }
      const plddtUrl = assertAlphaFoldUrl(record.plddtUrl, metaPrepared.url, 'plddtDocUrl');
      const prepared = prepareRequest({ url: plddtUrl, sourceName: manifest.displayName });
      const res = await fetchPrepared(ctx, prepared, { timeoutMs: 30_000, retries: 1 });
      const series = parseConfidence(res.data, prepared.url);

      const selected = series.residues
        .map((residue, index) => ({ residue, score: series.scores[index] as number }))
        .filter((point) => point.residue >= start && point.residue <= end);
      if (selected.length === 0) {
        throw new UpstreamShapeError(
          `pLDDT 文件里没有 ${start}–${end} 的残基（文件覆盖 ${series.residues[0]}–${series.residues[series.residues.length - 1]}）`,
          { url: prepared.url, request: prepared.request },
        );
      }
      const residues = selected.map((point) => point.residue);
      const scores = selected.map((point) => point.score);

      const counts = new Map<string, number>();
      for (const score of scores) counts.set(bandOf(score).label, (counts.get(bandOf(score).label) ?? 0) + 1);
      const overallMean = round2(mean(scores));
      const windows = windowsOf(residues, scores, windowSize).sort((a, b) => a.mean - b.mean).slice(0, 5);
      const low70 = runsBelow(residues, scores, 70);
      const low50 = runsBelow(residues, scores, 50);
      const showRuns = (runs: Run[], max: number) => {
        const shown = runs.slice(0, max).map(renderRun).join('、');
        return runs.length > max ? `${shown}…（共 ${runs.length} 段）` : shown || '无';
      };
      const fragmentNote = isSingleFragment(records)
        ? `单条 ${record.fragment}（${record.sequenceStart}–${record.sequenceEnd} aa，不是 fragment 拼接）`
        : `fragment ${record.fragment}（${record.sequenceStart}–${record.sequenceEnd} aa，只代表该 fragment，不是全长）`;
      const body = [
        `AlphaFold pLDDT：${record.modelEntityId} · ${record.accession} · ${record.organism}`,
        `范围 ${start}–${end}（${scores.length} 残基）｜${fragmentNote}`,
        `整体：均值 ${overallMean}｜最小 ${round2(Math.min(...scores))}｜最大 ${round2(Math.max(...scores))}｜API 全局均值 ${record.globalMetricValue}`,
        `分档：≥90 ${pct((counts.get('很高') ?? 0) / scores.length)}｜70–90 ${pct((counts.get('可') ?? 0) / scores.length)}`
          + `｜50–70 ${pct((counts.get('低') ?? 0) / scores.length)}｜<50 ${pct((counts.get('很低') ?? 0) / scores.length)}`,
        `平均 pLDDT 最低的 ${windows.length} 个 ${windowSize} 残基窗口：`,
        renderTable(['区间', '均值', '最低'], windows.map((item) => [`${item.start}–${item.end}`, item.mean, item.min]), {
          maxRows: 5, maxCell: 24,
        }),
        `连续 pLDDT<70 区段（${low70.length} 段）：${showRuns(low70, 8)}`,
        `连续 pLDDT<50 区段（${low50.length} 段）：${showRuns(low50, 8)}`,
        '口径：pLDDT 是模型置信度，不是结构正确性；低置信区段不等于结构一定错；这是计算预测，不是实验结构。',
      ].join('\n');

      return finishResult({
        body,
        res,
        prepared,
        sourceId: manifest.id,
        raw: {
          accession: record.accession,
          model_id: record.modelEntityId,
          fragment: record.fragment,
          start,
          end,
          overall_mean: overallMean,
          bands: Object.fromEntries(counts),
          lowest_windows: windows,
          runs_below_70: low70,
          runs_below_50: low50,
        },
        extra: `模型 v${record.latestVersion}；元数据 ${metaPrepared.request}｜${LICENSE_NOTE}`,
      });
    },
  };

  const file: ToolDefinition = {
    name: 'alphafold_file',
    description:
      '按 UniProt accession（或模型 ID）把 AlphaFold 的**预测**结构文件（PDB/mmCIF）落到本地：'
      + '返回文件路径、字节数、sha256 与模型版本，正文只给摘要，不把结构正文塞进上下文。'
      + '默认缓存到 ~/.cache/plantomics/alphafold/，命中且 sha256 复核通过则不重新下载；refresh=true 强制重下。'
      + '单文件上限默认/最大 100 MB，超限拒绝且不落盘。文件是预测模型，不是实验结构；'
      + 'pLDDT 请用 alphafold_confidence，不做叠合/RMSD/TM-score。'
      + '多 fragment 时必须用 fragment 指定；没有 UniProt 条目就没有文件。',
    parameters: {
      type: 'object',
      properties: {
        accession: { type: 'string', description: 'UniProt accession 或 AlphaFold 模型 ID' },
        format: { type: 'string', enum: ['pdb', 'mmcif'], default: 'pdb', description: 'pdb 或 mmcif；不支持 bcif' },
        fragment: { type: 'string', description: '多 fragment 时指定，如 F1；单条记录可省略' },
        refresh: { type: 'boolean', default: false, description: 'true = 忽略本地缓存，强制重新下载' },
        max_bytes: {
          type: 'integer', minimum: 1_024, maximum: MAX_FILE_BYTES, default: MAX_FILE_BYTES,
          description: '单文件上限（字节），默认与硬上限 100 MB',
        },
      },
      required: ['accession'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      assertKnownArgs(args, ['accession', 'format', 'fragment', 'refresh', 'max_bytes']);
      const identifier = normalizeIdentifier(args.accession);
      const formatRaw = args.format ?? 'pdb';
      if (formatRaw !== 'pdb' && formatRaw !== 'mmcif') {
        throw new InvalidArgumentError('参数 format 只接受 pdb / mmcif（尚未联网）');
      }
      const format = formatRaw;
      const fragmentArg = args.fragment === undefined
        ? identifier.fragment
        : requireString(args, 'fragment', 20).toUpperCase().replace(/^([0-9]+)$/, 'F$1');
      if (fragmentArg !== undefined && !/^F[1-9][0-9]*$/.test(fragmentArg)) {
        throw new InvalidArgumentError('fragment 形如 F1（或数字 1）（尚未联网）');
      }
      const refresh = optionalBoolean(args, 'refresh', false);
      const maxBytes = optionalInteger(args, 'max_bytes', 1_024, MAX_FILE_BYTES) ?? MAX_FILE_BYTES;

      const { records, prepared: metaPrepared } = await fetchPredictions(ctx, identifier);
      const record = selectRecord(records, fragmentArg, identifier.input);
      const rawUrl = format === 'pdb' ? record.pdbUrl : record.cifUrl;
      const url = assertAlphaFoldUrl(rawUrl, metaPrepared.url, format === 'pdb' ? 'pdbUrl' : 'cifUrl');
      const prepared = prepareRequest({ url, sourceName: manifest.displayName });

      const extension = format === 'pdb' ? 'pdb' : 'cif';
      const directory = path.join(filesRoot, record.accession);
      const fileName = `${record.modelEntityId}-model_v${record.latestVersion}.${extension}`;
      const filePath = path.join(directory, fileName);
      const manifestPath = path.join(directory, `${record.modelEntityId}-model_v${record.latestVersion}.manifest.json`);

      if (!refresh) {
        const stamp = readStamp(manifestPath);
        if (stamp && stamp.bodySha256 && stamp.upstream.url === url && existsSync(filePath)) {
          const actual = await sha256File(filePath);
          if (actual === stamp.bodySha256) {
            const cachedRes: HttpResult = {
              data: null,
              url: prepared.url,
              status: stamp.upstream.status,
              durationMs: 0,
              attempts: 1,
              bodyBytes: stamp.bodyBytes,
              dataState: 'DATA',
              ...(stamp.upstream.contentType ? { contentType: stamp.upstream.contentType } : {}),
            };
            return finishResult({
              body: fileBody(record, format, stamp.bodyBytes, stamp.bodySha256, filePath, manifestPath, '缓存命中（sha256 复核通过）'),
              res: cachedRes,
              prepared,
              sourceId: manifest.id,
              raw: {
                accession: record.accession, model_id: record.modelEntityId, format,
                cache: 'hit', file: filePath, bytes: stamp.bodyBytes, sha256: stamp.bodySha256,
              },
              extra: `本地缓存取数 ${stamp.retrievedAt}｜模型 v${record.latestVersion}｜元数据 ${metaPrepared.request}`,
            });
          }
        }
      }

      if (refresh) {
        rmSync(filePath, { force: true });
        rmSync(manifestPath, { force: true });
      }
      const requestedAt = new Date(now()).toISOString();
      const res = await fetchPrepared(ctx, prepared, {
        timeoutMs: 60_000,
        maxTotalMs: 120_000,
        retries: 1,
        expectText: true,
      });
      const text = typeof res.data === 'string' ? res.data : '';
      const bytes = utf8Bytes(text);
      if (bytes > maxBytes) {
        throw new UpstreamError(
          `结构文件 ${bytes} B 超过上限 ${maxBytes} B（默认硬上限 100 MB），已拒绝且未落盘；`
            + '请调小查询范围/换格式，或确认这是不是预期的超大模型',
          { url: prepared.url, request: prepared.request, status: res.status, bodySnippet: `bytes=${bytes}` },
        );
      }
      assertStructureText(text, format, prepared.url, prepared.request);

      const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const token = `${process.pid}-${randomUUID().slice(0, 8)}`;
      const partPath = path.join(directory, `.${fileName}.part-${token}`);
      const stampPath = path.join(directory, `.${fileName}.manifest.part-${token}`);
      const entry: FileStamp = {
        schemaVersion: 1,
        source: 'alphafold',
        toolVersion: TOOL_VERSION,
        accession: record.accession,
        modelEntityId: record.modelEntityId,
        format,
        modelVersion: record.latestVersion,
        upstream: {
          url: prepared.url,
          status: res.status,
          ...(res.contentType ? { contentType: res.contentType } : {}),
        },
        request: prepared.request,
        requestedAt,
        retrievedAt: new Date(now()).toISOString(),
        bodyBytes: bytes,
        bodySha256: sha256,
        license: LICENSE_NOTE,
        local: { directory, file: filePath, manifest: manifestPath },
      };
      try {
        writeFileSync(partPath, text, 'utf8');
        writeFileSync(stampPath, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
        renameSync(partPath, filePath);
        renameSync(stampPath, manifestPath);
      } catch (error) {
        rmSync(partPath, { force: true });
        rmSync(stampPath, { force: true });
        throw new PlantOmicsError(
          `结构文件落盘失败：${error instanceof Error ? error.message : String(error)}（目录 ${directory}）`,
        );
      }

      return finishResult({
        body: fileBody(record, format, bytes, sha256, filePath, manifestPath, '本次下载'),
        res,
        prepared,
        sourceId: manifest.id,
        raw: {
          accession: record.accession, model_id: record.modelEntityId, format,
          cache: 'download', file: filePath, bytes, sha256, model_version: record.latestVersion,
        },
        extra: `模型 v${record.latestVersion}；元数据 ${metaPrepared.request}｜${LICENSE_NOTE}`,
      });
    },
  };

  return [model, confidence, file];
}

function fileBody(
  record: ModelRecord,
  format: 'pdb' | 'mmcif',
  bytes: number,
  sha256: string,
  filePath: string,
  manifestPath: string,
  how: string,
): string {
  return [
    `AlphaFold 结构文件（预测模型，不是实验结构）：${record.modelEntityId} v${record.latestVersion}`,
    `覆盖 ${record.sequenceStart}–${record.sequenceEnd} aa｜格式 ${format}｜${bytes} B｜${how}`,
    `sha256：${sha256}`,
    `落盘：${filePath}`,
    `清单：${manifestPath}`,
    '正文不展开结构文件；pLDDT 置信度用 alphafold_confidence；预测≠实验。',
  ].join('\n');
}

/** 注册表入口；测试用 `createAlphaFoldTools({ cacheRoot })` 注入临时目录。 */
export const tools: ToolDefinition[] = createAlphaFoldTools();
