import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { InvalidArgumentError } from '../../core/errors.js';
import { remoteFile, VERSION_DIR, type RemoteFile, type RemoteFileKey } from './constants.js';

/**
 * WheatPanRef B 组下载的**状态机**（与传输分离）。
 *
 * 传输与断点续传交给 `src/download/`（curl `-C -`），这里只做：
 * 固定文件表核对、磁盘检查、detached worker 拉起、状态文件、进度统计、取消、MD5 校验、清理。
 * **不在 Node 里手写分块/续传**：`.part` 的续传由 curl 负责；本文件只读写状态与统计 `.part` 大小。
 *
 * 状态文件（0600，原子写 tmp+rename）放在 `<cache>/downloads/<file>.json`；
 * worker 是独立进程，宿主 MCP 进程重启不影响下载。
 */

const GIB = 1024 ** 3;
const DEFAULT_RATE = '20M';

export type DownloadStateName = 'queued' | 'running' | 'completed' | 'paused' | 'failed' | 'version_changed';

export interface DownloadState {
  schema_version: 1;
  file: RemoteFileKey;
  url: string;
  dest: string;
  part: string;
  state_path: string;
  state: DownloadStateName;
  total_bytes: number;
  downloaded_bytes: number;
  expected_md5: string;
  actual_md5: string | null;
  md5_ok: boolean | null;
  sha256: string | null;
  etag: string | null;
  last_modified: string | null;
  range_supported: boolean | null;
  rate_limit: string;
  started_at: string;
  updated_at: string;
  completed_at: string | null;
  pid: number | null;
  attempts: number;
  last_error: string | null;
}

export interface FilePaths {
  readonly root: string;
  readonly dir: string;
  readonly dest: string;
  readonly part: string;
  readonly stateDir: string;
  readonly statePath: string;
  readonly cancelPath: string;
  readonly specPath: string;
  readonly manifestPath: string;
}

export interface DownloadStatus {
  readonly file: RemoteFile;
  readonly state: DownloadState | null;
  readonly worker_alive: boolean;
  readonly downloaded_bytes: number;
  readonly percent: number;
  readonly disk_free_bytes: number | null;
  readonly manifest_path: string;
  readonly paths: FilePaths;
}

export interface RemoteHead {
  readonly status: number;
  readonly contentLength: number | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly acceptRanges: string | null;
}

export interface StartOptions {
  readonly force?: boolean;
  readonly rateLimit?: string;
  readonly root?: string;
  /** 测试注入：覆盖 worker 路径。 */
  readonly workerPath?: string;
  /** 测试注入：替换 detached spawn。 */
  readonly spawnImpl?: (command: string, args: readonly string[], options: { detached: boolean; stdio: 'ignore'; env: NodeJS.ProcessEnv }) => { pid?: number; unref?: () => void };
  /** 测试注入：替换 HEAD 探测。 */
  readonly probeImpl?: (url: string) => Promise<RemoteHead>;
}

/** 缓存根：`$PLANTOMICS_WHEATPANREF_CACHE` > `$XDG_CACHE_HOME/plantomics/wheatpanref` > `~/.cache/plantomics/wheatpanref`。 */
export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PLANTOMICS_WHEATPANREF_CACHE?.trim();
  if (explicit) return path.resolve(explicit);
  const base = env.XDG_CACHE_HOME?.trim() ? path.resolve(env.XDG_CACHE_HOME) : path.join(homedir(), '.cache');
  return path.join(base, 'plantomics', 'wheatpanref');
}

export function pathsFor(file: RemoteFile, root: string): FilePaths {
  const dir = path.join(root, VERSION_DIR);
  const dest = path.join(dir, file.fileName);
  const stateDir = path.join(root, 'downloads');
  return {
    root,
    dir,
    dest,
    part: `${dest}.part`,
    stateDir,
    statePath: path.join(stateDir, `${file.key}.json`),
    cancelPath: path.join(stateDir, `${file.key}.cancel`),
    specPath: path.join(stateDir, `${file.key}.worker.json`),
    manifestPath: path.join(dir, 'manifest.json'),
  };
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
}

export async function readState(file: RemoteFile, root: string): Promise<DownloadState | null> {
  const { statePath } = pathsFor(file, root);
  try {
    const parsed: unknown = JSON.parse(await readFile(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const state = parsed as DownloadState;
    return state.schema_version === 1 && state.file === file.key ? state : null;
  } catch {
    return null;
  }
}

export async function writeState(file: RemoteFile, root: string, state: DownloadState): Promise<void> {
  const paths = pathsFor(file, root);
  await ensureDir(paths.stateDir);
  const tmp = `${paths.statePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, paths.statePath);
  await chmod(paths.statePath, 0o600).catch(() => {});
}

function workerAlive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function fileSize(file: string): Promise<number | null> {
  try {
    const info = await stat(file);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

async function diskFree(dir: string): Promise<number | null> {
  try {
    const info = await statfs(dir, { bigint: true });
    return Number(info.bavail * info.bsize);
  } catch {
    return null;
  }
}

export async function md5File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('md5');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function defaultWorkerPath(): string {
  return fileURLToPath(new URL('./download-worker.js', import.meta.url));
}

export async function probeRemoteHead(url: string): Promise<RemoteHead> {
  const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30_000), redirect: 'follow' });
  const lengthText = response.headers.get('content-length');
  const length = lengthText === null ? null : Number.parseInt(lengthText, 10);
  return {
    status: response.status,
    contentLength: Number.isFinite(length) ? length : null,
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
    acceptRanges: response.headers.get('accept-ranges'),
  };
}

export async function statusDownload(fileKey: RemoteFileKey, root = cacheRoot()): Promise<DownloadStatus> {
  const file = remoteFile(fileKey);
  if (!file) throw new InvalidArgumentError(`未知的下载文件：${fileKey}`);
  const paths = pathsFor(file, root);
  const state = await readState(file, root);
  const partBytes = await fileSize(paths.part);
  const finalBytes = await fileSize(paths.dest);
  const downloaded = Math.max(state?.downloaded_bytes ?? 0, partBytes ?? 0, finalBytes ?? 0);
  const total = state?.total_bytes ?? file.bytes;
  return {
    file,
    state,
    worker_alive: workerAlive(state?.pid ?? null),
    downloaded_bytes: downloaded,
    percent: total > 0 ? Math.round((downloaded / total) * 1000) / 10 : 0,
    disk_free_bytes: await diskFree(paths.dir),
    manifest_path: paths.manifestPath,
    paths,
  };
}

async function freshState(file: RemoteFile, paths: FilePaths, rateLimit: string, previous: DownloadState | null): Promise<DownloadState> {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    file: file.key,
    url: file.url,
    dest: paths.dest,
    part: paths.part,
    state_path: paths.statePath,
    state: 'queued',
    total_bytes: file.bytes,
    downloaded_bytes: 0,
    expected_md5: file.md5,
    actual_md5: null,
    md5_ok: null,
    sha256: null,
    etag: file.etag,
    last_modified: file.lastModified,
    range_supported: null,
    rate_limit: rateLimit,
    started_at: previous?.started_at ?? now,
    updated_at: now,
    completed_at: null,
    pid: null,
    attempts: (previous?.attempts ?? 0) + 1,
    last_error: null,
  };
}

/**
 * `action=start`：幂等。同文件已在 running/completed 时直接返回现状；`force` 才清 `.part` 重启。
 * 传输本身不在本函数里做，只拉起 detached worker。
 */
export async function startDownload(fileKey: RemoteFileKey, options: StartOptions = {}): Promise<DownloadStatus> {
  const file = remoteFile(fileKey);
  if (!file) throw new InvalidArgumentError(`未知的下载文件：${fileKey}`);
  const root = options.root ?? cacheRoot();
  const paths = pathsFor(file, root);
  const rateLimit = options.rateLimit ?? DEFAULT_RATE;
  await ensureDir(paths.dir);
  await ensureDir(paths.stateDir);

  const previous = await readState(file, root);
  if (previous?.state === 'completed' && options.force !== true) {
    return statusDownload(fileKey, root);
  }
  if (previous?.state === 'running' && workerAlive(previous.pid)) {
    if (options.force === true) {
      throw new InvalidArgumentError('该文件已有下载 worker 在运行；先 action=cancel，等状态变成 paused 后再 force 重启（未改任何文件）');
    }
    return statusDownload(fileKey, root);
  }

  if (options.force === true) {
    // force = 从头重下：`.part` 与已完成归档都清掉。只清状态会让 downloadAll
    // 把“已存在且大小正确”的旧归档当成跳过（它没有 MD5 可比时无法察觉内容已坏）。
    await rm(paths.part, { force: true });
    await rm(paths.dest, { force: true });
    await rm(paths.cancelPath, { force: true });
    await rm(paths.statePath, { force: true });
  } else if (previous?.state === 'version_changed') {
    // 远端与常量表不一致时，没有显式 force 不重下；直接返回现状让人决定。
    return statusDownload(fileKey, root);
  }

  // 清掉上一次 cancel 留下的标志：否则新 worker 一起来就会立刻自我中止。
  await rm(paths.cancelPath, { force: true });

  const state = await freshState(file, paths, rateLimit, previous);
  const currentPart = (await fileSize(paths.part)) ?? 0;
  const free = await diskFree(paths.dir);
  const need = file.bytes - currentPart + GIB;
  if (free !== null && free < need) {
    state.state = 'failed';
    state.last_error = `磁盘可用 ${free} B < 需要 ${need} B（剩余字节 + 1 GiB 余量）；未创建半截文件`;
    state.downloaded_bytes = currentPart;
    await writeState(file, root, state);
    return statusDownload(fileKey, root);
  }

  const probe = options.probeImpl ?? probeRemoteHead;
  let head: RemoteHead;
  try {
    head = await probe(file.url);
  } catch (error) {
    state.state = 'failed';
    state.last_error = `HEAD 探测失败：${error instanceof Error ? error.message : String(error)}`;
    await writeState(file, root, state);
    return statusDownload(fileKey, root);
  }
  if (head.status !== 200) {
    state.state = 'failed';
    state.last_error = `HEAD 返回 HTTP ${head.status}（不是 200）；未创建下载`;
    await writeState(file, root, state);
    return statusDownload(fileKey, root);
  }
  state.range_supported = (head.acceptRanges ?? '').toLowerCase().includes('bytes');
  const etagChanged = head.etag !== null && head.etag !== file.etag;
  const sizeChanged = head.contentLength !== null && head.contentLength !== file.bytes;
  if ((etagChanged || sizeChanged) && options.force !== true) {
    state.state = 'version_changed';
    state.etag = head.etag;
    state.last_modified = head.lastModified;
    state.last_error = [
      sizeChanged ? `远端 Content-Length=${head.contentLength} ≠ 常量 ${file.bytes}` : null,
      etagChanged ? `远端 ETag=${head.etag} ≠ 常量 ${file.etag}` : null,
      '远端文件可能已换版；确认后需要 force=true 从头下载（本仓不静默按新文件下载）',
    ].filter(Boolean).join('；');
    await writeState(file, root, state);
    return statusDownload(fileKey, root);
  }
  if (head.etag !== null) state.etag = head.etag;
  if (head.lastModified !== null) state.last_modified = head.lastModified;

  const workerPath = options.workerPath ?? defaultWorkerPath();
  const workerExists = await fileSize(workerPath);
  if (workerExists === null) {
    state.state = 'failed';
    state.last_error = `找不到下载 worker：${workerPath}（先 npm run build；未创建下载）`;
    await writeState(file, root, state);
    return statusDownload(fileKey, root);
  }

  await writeFile(paths.specPath, `${JSON.stringify({
    schema_version: 1,
    file: file.key,
    url: file.url,
    dest: paths.dest,
    part: paths.part,
    state_path: paths.statePath,
    cancel_path: paths.cancelPath,
    total_bytes: file.bytes,
    expected_md5: file.md5,
    rate_limit: rateLimit,
    etag: state.etag,
  }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });

  const spawnImpl = options.spawnImpl ?? spawn;
  let child: { pid?: number; unref?: () => void };
  try {
    child = spawnImpl(process.execPath, [workerPath, paths.specPath], { detached: true, stdio: 'ignore', env: process.env });
  } catch (error) {
    state.state = 'failed';
    state.last_error = `拉起下载 worker 失败：${error instanceof Error ? error.message : String(error)}`;
    await writeState(file, root, state);
    return statusDownload(fileKey, root);
  }
  child.unref?.();
  state.state = 'running';
  state.pid = child.pid ?? null;
  state.downloaded_bytes = currentPart;
  state.updated_at = new Date().toISOString();
  await writeState(file, root, state);
  return statusDownload(fileKey, root);
}

export async function cancelDownload(fileKey: RemoteFileKey, root = cacheRoot()): Promise<DownloadStatus> {
  const file = remoteFile(fileKey);
  if (!file) throw new InvalidArgumentError(`未知的下载文件：${fileKey}`);
  const paths = pathsFor(file, root);
  await ensureDir(paths.stateDir);
  await writeFile(paths.cancelPath, `${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o600 });
  return statusDownload(fileKey, root);
}

/** `action=verify`：重算归档 MD5（不重新下载）；通过才把状态置 completed。 */
export async function verifyDownload(fileKey: RemoteFileKey, root = cacheRoot()): Promise<DownloadStatus> {
  const file = remoteFile(fileKey);
  if (!file) throw new InvalidArgumentError(`未知的下载文件：${fileKey}`);
  const paths = pathsFor(file, root);
  let state = await readState(file, root);
  const size = await fileSize(paths.dest);
  if (state === null) state = await freshState(file, paths, DEFAULT_RATE, null);
  if (size === null) {
    state.state = 'failed';
    state.last_error = `归档不存在：${paths.dest}（先 action=start 下载）`;
    state.updated_at = new Date().toISOString();
    await writeState(file, root, state);
    return statusDownload(fileKey, root);
  }
  const actual = await md5File(paths.dest);
  const ok = actual === file.md5;
  state.actual_md5 = actual;
  state.md5_ok = ok;
  state.downloaded_bytes = size;
  state.updated_at = new Date().toISOString();
  if (ok) {
    state.state = 'completed';
    state.completed_at = new Date().toISOString();
    state.last_error = null;
  } else {
    state.state = 'failed';
    state.last_error = `MD5 不匹配：期望 ${file.md5}，实际 ${actual}；文件保留，需 force=true 重下或 cleanup`;
  }
  await writeState(file, root, state);
  return statusDownload(fileKey, root);
}

export interface CleanupResult {
  readonly freed_bytes: number;
  readonly removed: string[];
  readonly status: DownloadStatus;
}

/** `action=cleanup`：清 `.part`/状态/取消标志；`purge=true` 才连已完成归档一起删。 */
export async function cleanupDownload(fileKey: RemoteFileKey, root = cacheRoot(), purge = false): Promise<CleanupResult> {
  const file = remoteFile(fileKey);
  if (!file) throw new InvalidArgumentError(`未知的下载文件：${fileKey}`);
  const paths = pathsFor(file, root);
  const removed: string[] = [];
  let freed = 0;
  for (const target of [paths.part, paths.statePath, paths.cancelPath, paths.specPath]) {
    const size = await fileSize(target);
    if (size !== null) {
      await rm(target, { force: true });
      freed += size;
      removed.push(target);
    }
  }
  if (purge) {
    const size = await fileSize(paths.dest);
    if (size !== null) {
      await rm(paths.dest, { force: true });
      freed += size;
      removed.push(paths.dest);
    }
  }
  return { freed_bytes: freed, removed, status: await statusDownload(fileKey, root) };
}
