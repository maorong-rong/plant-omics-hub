import { InvalidArgumentError } from '../../core/errors.js';
import type { ToolDefinition, ToolResult } from '../../core/types.js';
import { REMOTE_FILES, remoteFile, type RemoteFileKey } from './constants.js';
import {
  cancelDownload,
  cleanupDownload,
  statusDownload,
  startDownload,
  verifyDownload,
  type DownloadStatus,
} from './download-state.js';

/**
 * `wheatpanref_bulk_download` —— 一个工具 + action 状态机（D4=B1）。
 *
 * 为什么不在 A 组里顺手下载：三个文件 38.6 MB / 5.47 GB / 4.30 GB，同步工具装不下；
 * 传输交给 `src/download/`（curl `-C -`，断点续传），本工具只 start/status/cancel/verify/cleanup。
 * 默认 `file=gff3`、`action=status`；两个 FASTA 需要显式指定，不会自动整库下载。
 */

const ACTIONS = ['start', 'status', 'verify', 'cancel', 'cleanup'] as const;
type Action = (typeof ACTIONS)[number];
const RATE_RE = /^(?:\d+(?:\.\d+)?[KMG]?|off)$/;

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '未知';
  if (Math.abs(bytes) < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 'B';
  for (const candidate of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = candidate;
  }
  return `${value.toFixed(1)} ${unit}（${bytes} B）`;
}

function render(status: DownloadStatus, action: Action, extra: { cancel_requested?: boolean; freed_bytes?: number; removed?: readonly string[] } = {}): string {
  const { file, state, worker_alive, downloaded_bytes, percent, disk_free_bytes } = status;
  const lines = [
    `WheatPanRef 下载：${file.label}`,
    `文件：${file.fileName}；URL：${file.url}`,
    `action=${action}；state=${state?.state ?? '无记录'}${extra.cancel_requested ? '（已请求取消，worker 会在当前传输边界停止）' : ''}`,
  ];
  if (state === null) {
    lines.push('尚无该文件的下载状态；action=start 开始（默认 file=gff3，38.6 MB）。');
  } else {
    lines.push(`进度：${formatBytes(downloaded_bytes)} / ${formatBytes(state.total_bytes)}（${percent}%）`);
    if (state.state === 'running') {
      lines.push(`worker：pid ${state.pid ?? '未知'}（${worker_alive ? '存活' : '不在；可用 action=start 从 .part 续传'}）`);
    }
    if (state.state === 'version_changed') {
      lines.push('远端与常量表不一致：未自动下载。请人工确认版本后再 force=true 从头下载（本仓不静默按新文件下载）。');
    }
    if (state.state === 'paused') lines.push('已暂停：.part 保留，action=start 从断点续传。');
    lines.push(`落盘：${status.paths.dest}（临时文件 ${status.paths.part}）`);
    lines.push(`状态文件：${status.paths.statePath}；下载交账：${status.manifest_path}`);
    lines.push(`版本：etag=${state.etag ?? '未知'}；last_modified=${state.last_modified ?? '未知'}；Range=${state.range_supported === true ? '支持' : state.range_supported === false ? '不支持' : '未探测'}`);
    lines.push(`校验：expected_md5=${state.expected_md5}；actual_md5=${state.actual_md5 ?? '未核对'}；md5_ok=${state.md5_ok === null ? '未知' : String(state.md5_ok)}`);
    if (state.last_error) lines.push(`最近错误：${state.last_error}`);
    lines.push(`磁盘：可用 ${formatBytes(disk_free_bytes)}；本文件 ${formatBytes(file.bytes)}；两个 FASTA 合计约 9.77 GB（不默认下载）`);
    lines.push('清理责任：默认保留归档与 .part；action=cleanup 清 .part/状态，purge=true 才删已完成归档。站点未找到 licence/terms 声明，大流量下载前请先确认。');
  }
  // 能力边界对每个 action 都要显式说明：用户拿不到 6B 子集时要能立刻看到「原因 + 替代路径」，
  // 而不是以为差一个没传的参数（D033 的失败形态）。
  lines.push('范围：整文件下载，不支持按染色体/6B 子集（上游无该端点）；6B 区间坐标用 wheatpanref_liftover，6B 序列需整库下载后本地切分。');
  if (extra.freed_bytes !== undefined) {
    lines.push(`本次清理：释放 ${formatBytes(extra.freed_bytes)}；删除 ${extra.removed?.length ?? 0} 个文件${extra.removed && extra.removed.length > 0 ? `（${extra.removed.join('、')}）` : ''}`);
  }
  return lines.join('\n');
}

function structuredOf(status: DownloadStatus, action: Action, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...(status.state ?? {}),
    file: status.file.key,
    label: status.file.label,
    file_name: status.file.fileName,
    url: status.file.url,
    expected_bytes: status.file.bytes,
    expected_md5: status.file.md5,
    action,
    state: status.state?.state ?? null,
    worker_alive: status.worker_alive,
    downloaded_bytes: status.downloaded_bytes,
    percent: status.percent,
    disk_free_bytes: status.disk_free_bytes,
    dest: status.paths.dest,
    part: status.paths.part,
    state_path: status.paths.statePath,
    manifest_path: status.manifest_path,
    cleanup: {
      default: '保留归档与 .part',
      cleanup_action: '清 .part/状态/取消标志',
      purge: 'purge=true 时连已完成归档一起删',
    },
    ...extra,
  };
}

export const bulkDownload: ToolDefinition = {
  name: 'wheatpanref_bulk_download',
  description:
    'WheatPanRef v1.3 大文件的异步下载入口：GFF3 注释（38.6 MB，默认）或两个参考 FASTA（5.47 GB / 4.30 GB）。'
    + '一个工具 + action 状态机：start 立即返回、后台 worker 用 curl 断点续传，status 查进度，cancel 停在下个传输边界，'
    + 'verify 重算 MD5，cleanup 清 .part/状态（purge=true 才删归档）。默认不下载两个 FASTA；'
    + '**不支持按染色体 / 6B 子集下载**：上游只提供整文件 tar.gz，没有按染色体 FASTA 端点，'
    + '本工具也不做 HTTP Range 切分（会切坏 gzip）；要 6B 区间坐标请用 wheatpanref_liftover，'
    + '要 6B 序列则需整库下载后本地切分。'
    + '落盘在用户缓存目录，占用与清理责任写进返回。站点未找到 licence/terms 声明，大流量下载前请先确认。',
  parameters: {
    type: 'object',
    properties: {
      file: {
        type: 'string',
        enum: ['gff3', 'wheatpanref_fasta', 'csnp_fasta'],
        default: 'gff3',
        description: 'gff3=WheatPanRef_v1.3.gff3.tar.gz（38.6 MB，默认）；wheatpanref_fasta=5.47 GB；csnp_fasta=4.30 GB',
      },
      action: {
        type: 'string',
        enum: [...ACTIONS],
        default: 'status',
        description: 'start=开始/续传（幂等）；status=只读查进度；verify=重算归档 MD5；cancel=请求停止；cleanup=清理',
      },
      force: { type: 'boolean', default: false, description: 'start 时丢弃 .part 与已完成归档、从头下载；版本变化后需显式 true' },
      purge: { type: 'boolean', default: false, description: '仅 cleanup：连已完成归档一起删；默认保留' },
      rate_limit: {
        type: 'string',
        default: '20M',
        description: 'start 时传给 curl 的限速（如 20M / 500K / off）；站点实测 0.5–0.99 MB/s，限速通常不生效',
      },
    },
    additionalProperties: false,
  },
  async run(args): Promise<ToolResult> {
    for (const key of Object.keys(args)) {
      if (!['file', 'action', 'force', 'purge', 'rate_limit'].includes(key)) {
        throw new InvalidArgumentError(`未知参数：${key}（尚未联网）`);
      }
    }
    const fileKey = (args.file ?? 'gff3') as string;
    if (!REMOTE_FILES.some((file) => file.key === fileKey)) {
      throw new InvalidArgumentError(`file 只接受 ${REMOTE_FILES.map((file) => file.key).join(' / ')}（尚未联网）`);
    }
    const action = (args.action ?? 'status') as string;
    if (!(ACTIONS as readonly string[]).includes(action)) {
      throw new InvalidArgumentError(`action 只接受 ${ACTIONS.join(' / ')}（尚未联网）`);
    }
    if (args.force !== undefined && typeof args.force !== 'boolean') throw new InvalidArgumentError('force 必须是布尔值（尚未联网）');
    if (args.purge !== undefined && typeof args.purge !== 'boolean') throw new InvalidArgumentError('purge 必须是布尔值（尚未联网）');
    if (args.rate_limit !== undefined && (typeof args.rate_limit !== 'string' || !RATE_RE.test(args.rate_limit))) {
      throw new InvalidArgumentError('rate_limit 只接受形如 20M / 500K / off 的值（尚未联网）');
    }
    const force = args.force === true;
    const purge = args.purge === true;
    if (purge && action !== 'cleanup') {
      throw new InvalidArgumentError('purge 只允许配 action=cleanup（尚未联网）');
    }
    if (action === 'cleanup' && force) {
      throw new InvalidArgumentError('cleanup 不接受 force；要重下请先 cleanup 再 start（尚未联网）');
    }
    const key = fileKey as RemoteFileKey;
    if (remoteFile(key) === undefined) throw new InvalidArgumentError(`未知的下载文件：${fileKey}（尚未联网）`);

    if (action === 'start') {
      const status = await startDownload(key, {
        force,
        ...(typeof args.rate_limit === 'string' ? { rateLimit: args.rate_limit } : {}),
      });
      return {
        text: render(status, action),
        raw: status.state,
        structured: structuredOf(status, action),
        meta: {
          sourceId: 'wheatpanref',
          request: `LOCAL wheatpanref_bulk_download(action=start, file=${key}${force ? ', force=true' : ''})`,
          url: status.file.url,
          status: 200,
          durationMs: 1,
          at: new Date().toISOString(),
        },
      };
    }
    if (action === 'cancel') {
      const status = await cancelDownload(key);
      return {
        text: render(status, action, { cancel_requested: true }),
        raw: status.state,
        structured: structuredOf(status, action, { cancel_requested: true }),
        meta: {
          sourceId: 'wheatpanref',
          request: `LOCAL wheatpanref_bulk_download(action=cancel, file=${key})`,
          url: status.file.url,
          status: 200,
          durationMs: 1,
          at: new Date().toISOString(),
        },
      };
    }
    if (action === 'verify') {
      const status = await verifyDownload(key);
      return {
        text: render(status, action),
        raw: status.state,
        structured: structuredOf(status, action),
        meta: {
          sourceId: 'wheatpanref',
          request: `LOCAL wheatpanref_bulk_download(action=verify, file=${key})`,
          url: status.file.url,
          status: 200,
          durationMs: 1,
          at: new Date().toISOString(),
        },
      };
    }
    if (action === 'cleanup') {
      const result = await cleanupDownload(key, undefined, purge);
      return {
        text: render(result.status, action, { freed_bytes: result.freed_bytes, removed: result.removed }),
        raw: { freed_bytes: result.freed_bytes, removed: result.removed, state: result.status.state },
        structured: structuredOf(result.status, action, { freed_bytes: result.freed_bytes, removed: result.removed }),
        meta: {
          sourceId: 'wheatpanref',
          request: `LOCAL wheatpanref_bulk_download(action=cleanup, file=${key}${purge ? ', purge=true' : ''})`,
          url: result.status.file.url,
          status: 200,
          durationMs: 1,
          at: new Date().toISOString(),
        },
      };
    }
    const status = await statusDownload(key);
    const finalAction: Action = 'status';
    return {
      text: render(status, finalAction),
      raw: status.state,
      structured: structuredOf(status, finalAction),
      meta: {
        sourceId: 'wheatpanref',
        request: `LOCAL wheatpanref_bulk_download(action=status, file=${key})`,
        url: status.file.url,
        status: 200,
        durationMs: 1,
        at: new Date().toISOString(),
      },
    };
  },
};
