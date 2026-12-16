/**
 * 大结果统一落盘助手（薄文件层，不内置查询引擎）。
 *
 * 设计分工：
 *   - 装得下正文预算的小/中等结果 → 直接返回模型上下文，零磁盘 I/O；
 *   - 装不下预算的大表/多序列 → 原子写入标准无损 `.tsv` / `.json` / `.fasta`，
 *     正文只返摘要 + 预览行 + 文件绝对路径与 sha256，后续筛选/统计/绘图交由宿主环境
 *     （如 DSH 自带的 Python / Shell）直接读文件完成。
 *
 * 安全与跨平台约束：
 *   - `sourceId` 与 `label` 严格校验/清洗，杜绝路径穿越（`..`、斜杠、控制字符）；
 *   - 文件名含内容 SHA-256 前缀（内容寻址，重复查询幂等不堆积）；
 *   - 原子落盘（写同目录临时文件 `mode 0o600` 后原子发布，已存在则校验复用），全路径走 `node:path`。
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { InvalidArgumentError } from './errors.js';
import { renderTable, truncateToBytes, utf8Bytes } from './format.js';
import { currentSpillDir } from './render-budget.js';

export const SPILL_DIR_ENV = 'PLANTOMICS_SPILL_DIR';
export type SpillExt = 'tsv' | 'json' | 'fasta' | 'txt';

const SOURCE_ID_RE = /^[a-z][a-z0-9]*$/;
const ALLOWED_EXTS: ReadonlySet<string> = new Set(['tsv', 'json', 'fasta', 'txt']);

export interface SpilledFile {
  /** 落盘数据文件的绝对路径。 */
  readonly path: string;
  /** 可选伴随元数据文件（`.meta.json`）的绝对路径。 */
  readonly metaPath?: string;
  /** 实际写入字节数（UTF-8）。 */
  readonly bytes: number;
  /** 完整 SHA-256（小写 hex）。 */
  readonly sha256: string;
  /** 数据行数（不含表头；表格类提供）。 */
  readonly rows?: number;
  /** 表头列名（表格类提供）。 */
  readonly columns?: readonly string[];
}

export interface WriteResultFileInput {
  readonly sourceId: string;
  /** 文件名前缀标签，如 `expression-PPRD_Soybean`；会自动清洗掉非法字符。 */
  readonly label: string;
  readonly ext: SpillExt;
  readonly content: string;
  readonly rows?: number;
  readonly columns?: readonly string[];
  /** 可选伴随溯源元信息（按格式和元数据摘要区分的 `.meta.json`）。 */
  readonly meta?: Record<string, unknown>;
  /** 覆盖默认根目录（通常透传 `ctx.spillDir`；测试注入临时目录）。 */
  readonly rootDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** 解析大结果落盘根目录：显式参数 > `PLANTOMICS_SPILL_DIR` > `~/.cache/plantomics/results`。 */
export function resolveSpillRoot(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = overrideDir?.trim() || currentSpillDir() || env[SPILL_DIR_ENV]?.trim() || '';
  if (candidate !== '') return path.resolve(candidate);
  return path.resolve(path.join(homedir(), '.cache', 'plantomics', 'results'));
}

const DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function digest(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** 保留安全的 ASCII 片段；纯非 ASCII 名称采用可复现的短标签。 */
export function sanitizeLabel(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.').replace(/^[-.]+/g, '');
  const safe = (DEVICE.test(cleaned) ? '_' + cleaned : cleaned).slice(0, 64).replace(/[-.]+$/g, '');
  if (safe) return safe;
  if (/\p{L}|\p{N}/u.test(raw)) return 'result-' + digest(raw).slice(0, 12);
  throw new InvalidArgumentError('落盘文件 label 不合法：' + JSON.stringify(raw));
}

function sanitizeTsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((item) => sanitizeTsvCell(item)).join(';');
  return String(value).replace(/[\t\r\n]+/g, ' ').trim();
}

/** 生成规范化 TSV（带表头与末尾换行；单元格中的制表符与换行规范化为空格）。 */
export function formatTsv(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const lines = [
    headers.map((header) => sanitizeTsvCell(header)).join('\t'),
    ...rows.map((row) => headers.map((_, index) => sanitizeTsvCell(row[index])).join('\t')),
  ];
  return `${lines.join('\n')}\n`;
}

function reuseFile(target: string, sha256: string): boolean {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || digest(readFileSync(target)) !== sha256) {
    throw new Error('落盘文件已存在但内容不符，拒绝覆盖：' + target);
  }
  return true;
}

/** 写完再发布。硬链接以独占方式发布，避免替换下游已打开的文件。 */
function publish(target: string, content: string, sha256: string): void {
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (reuseFile(target, sha256)) return;
  const tmp = path.join(dir, '.' + randomBytes(16).toString('hex') + '.tmp');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, content); } finally { closeSync(fd); }
    try {
      linkSync(tmp, target);
    } catch (error) {
      // 另一进程可能已先发布；只有完整哈希一致才视为成功。
      if (!reuseFile(target, sha256)) throw error;
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* 保留原始写入错误 */ }
  }
}

/** 先规划路径，摘要放不下时不产生文件。 */
function planResultFile(input: WriteResultFileInput): SpilledFile {
  if (!SOURCE_ID_RE.test(input.sourceId) || DEVICE.test(input.sourceId)) {
    throw new InvalidArgumentError('落盘 sourceId 不合法：' + JSON.stringify(input.sourceId));
  }
  if (!ALLOWED_EXTS.has(input.ext)) {
    throw new InvalidArgumentError('不支持的落盘扩展名：' + JSON.stringify(input.ext));
  }
  const label = sanitizeLabel(input.label);
  const root = resolveSpillRoot(input.rootDir, input.env);
  const sha256 = digest(input.content);
  return {
    path: path.join(root, input.sourceId, label + '-' + sha256.slice(0, 24) + '.' + input.ext),
    bytes: Buffer.byteLength(input.content),
    sha256,
    ...(input.rows === undefined ? {} : { rows: input.rows }),
    ...(input.columns === undefined ? {} : { columns: [...input.columns] }),
  };
}

function publishResult(input: WriteResultFileInput, file: SpilledFile): SpilledFile {
  if (input.meta === undefined) {
    publish(file.path, input.content, file.sha256);
    return file;
  }
  const reserved = new Set(['sourceId', 'label', 'ext', 'path', 'metaPath', 'sha256', 'bytes', 'rows', 'columns', 'toJSON']);
  const extra = Object.fromEntries(Object.entries(input.meta).filter(([key]) => !reserved.has(key)));
  const doc = JSON.stringify({
    ...extra, sourceId: input.sourceId, label: sanitizeLabel(input.label), ext: input.ext, ...file,
  }, null, 2) + '\n';
  const hash = digest(doc);
  const metaPath = file.path + '.' + hash.slice(0, 24) + '.meta.json';
  publish(file.path, input.content, file.sha256);
  publish(metaPath, doc, hash);
  return { ...file, metaPath };
}

export function writeResultFile(input: WriteResultFileInput): SpilledFile {
  return publishResult(input, planResultFile(input));
}

/** 生成给模型看的落盘提示块（路径、大小、行数、sha256、表头列名）。 */
export function formatSpillSummary(
  file: SpilledFile,
  options: { shownRows?: number; totalRows?: number } = {},
): string {
  const rowCount = options.totalRows ?? file.rows;
  const rowPart = rowCount === undefined
    ? ''
    : options.shownRows === undefined
      ? `；共 ${rowCount} 行`
      : `；共 ${rowCount} 行，正文只展示前 ${options.shownRows} 行`;
  const lines = [
    `完整结果已落盘：${file.path}（${file.bytes} B${rowPart}；sha256 ${file.sha256}）`,
  ];
  if (file.columns && file.columns.length > 0) {
    lines.push(`表头列：${file.columns.join(', ')}（可用 Python/Shell 直接读取该文件做筛选、统计或绘图）`);
  }
  return lines.join('\n');
}

export interface RenderOrSpillTableInput {
  readonly sourceId: string;
  readonly label: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  /** 正文可用 UTF-8 字节预算（包含标题，不含出处尾注）。 */
  readonly budgetBytes: number;
  /** 表格上方附带的固定标题/统计行（会计入同一预算）。 */
  readonly lead?: string;
  readonly maxCell?: number;
  /** 触发落盘时正文最多预览多少行，默认 10。 */
  readonly previewRows?: number;
  readonly rootDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly meta?: Record<string, unknown>;
}

export interface RenderOrSpillTableResult {
  readonly text: string;
  readonly spilled?: SpilledFile;
  readonly shownRows: number;
  readonly totalRows: number;
}

// 仅用 TSV 写可按原值保存的矩形表，含制表符等特殊内容的表用 JSON。
function plainCell(value: unknown): boolean {
  return (typeof value === 'number' && Number.isFinite(value))
    || typeof value === 'boolean'
    || (typeof value === 'string' && !/[\r\n\t"]/.test(value) && value.trim() === value);
}

/** 按完整表判断是否可直接显示；maxCell 只作用于落盘后的预览。 */
export function renderOrSpillTable(input: RenderOrSpillTableInput): RenderOrSpillTableResult {
  const { rows, headers, budgetBytes } = input;
  const totalRows = rows.length;
  const lead = input.lead?.trim() ? input.lead.trim() + '\n' : '';
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 0) {
    throw new InvalidArgumentError('正文预算必须是非负整数字节数');
  }
  if (totalRows === 0) {
    const text = lead + renderTable(headers, []);
    return { text: truncateToBytes(text, budgetBytes).text, shownRows: 0, totalRows };
  }
  if (!headers.length || rows.some(row => row.length !== headers.length)) {
    throw new InvalidArgumentError('表头与数据列数不一致，拒绝丢弃或补齐单元格');
  }
  // 行分隔符已经超限时，不构造一份完整的大表 Markdown。
  const minRowBytes = headers.length * 3 + 2;
  if (totalRows * minRowBytes <= budgetBytes) {
    const full = lead + renderTable(headers, rows, { maxRows: totalRows, maxCell: Infinity });
    if (utf8Bytes(full) <= budgetBytes) return { text: full, shownRows: totalRows, totalRows };
  }
  const tsv = headers.every(plainCell) && rows.every(row => row.every(plainCell));
  const fileInput: WriteResultFileInput = {
    sourceId: input.sourceId, label: input.label, rows: totalRows, columns: headers,
    ext: tsv ? 'tsv' : 'json',
    content: tsv ? formatTsv(headers, rows) : JSON.stringify({ headers, rows }) + '\n',
    rootDir: input.rootDir, env: input.env, meta: input.meta,
  };
  const file = planResultFile(fileInput);
  const minimal = file.path + '\nsha256 ' + file.sha256.slice(0, 16) + '…';
  if (utf8Bytes(minimal) > budgetBytes) {
    throw new InvalidArgumentError('正文预算不足以展示完整文件路径和 sha256，请增加 maxRenderBytes 或缩短 spillDir');
  }
  const complete = (text: string, shownRows: number): RenderOrSpillTableResult =>
    ({ text, shownRows, totalRows, spilled: publishResult(fileInput, file) });
  const maxPreview = Math.min(totalRows, Math.max(0, Math.floor(input.previewRows ?? 10)));
  const preview = (shown: number) => {
    const notice = formatSpillSummary(file, { shownRows: shown, totalRows });
    return lead + notice + (shown === 0 ? '' : '\n' + renderTable(headers, rows.slice(0, shown),
      { maxRows: shown, maxCell: input.maxCell ?? 60 }));
  };
  let low = 0;
  let high = Math.min(maxPreview, Math.floor(budgetBytes / minRowBytes));
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Bytes(preview(mid)) <= budgetBytes) low = mid;
    else high = mid - 1;
  }
  const text = preview(low);
  if (utf8Bytes(text) <= budgetBytes) return complete(text, low);
  const summary = formatSpillSummary({ ...file, columns: undefined }, { shownRows: 0, totalRows });
  const compact = [lead + summary, summary, lead + minimal].find(part => utf8Bytes(part) <= budgetBytes);
  return complete(compact ?? minimal, 0);
}
